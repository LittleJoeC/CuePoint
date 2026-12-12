import { S3_PROCESS_LEGACY_CONTEXT } from './s3-legacy-compatibility';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { scanS3ReplayRecording } from './s3-streaming-replay-reader';
import { telemetryIdentity } from './s3-recording-sync-contract';
import type { S3RecordingSync } from './s3-recording-sync-contract';
import { StageS3OfflineRecordingDisplayCatalog } from './s3-offline-recording-display-catalog';
import type { S3RecordedDisplaySummary } from './s3-offline-recording-display-catalog';
import { discoverS3RecordingAudio } from './s3-recording-audio-discovery';
import type { S3AudioDiscovery } from './s3-recording-audio-discovery';
import { resolveS3RecordingSession } from './s3-recording-session-resolver';

// R7B1: explicit inspection of ONE selected recording, not catalog discovery,
// playback admission, a persistent identity, or permission to repair. This
// synchronous, bounded inspection belongs in a diagnostic/background worker,
// never an ordinary catalog refresh or a rendering/HTTP event loop.
// R7C2B1: explicit inspection uses the root-wide session resolver.

type ScanEvidence = Readonly<{
    bytes: number; sha256: string; events: number; durationNs: string;
    firstElapsedNs: string; hasFinalFinishMarker: boolean;
}>;
type StrictEvidence = Readonly<{
    status: 'available' | 'refused'; reason: string | null;
    completion: 'completed' | 'interrupted' | 'unverified';
    identity: S3RecordingSync['telemetry'] | null;
}>;
type CompanionEvidence = Readonly<{
    status: 'inspected' | 'refused'; reason: string | null;
    summary: S3RecordedDisplaySummary | null;
}>;
type AudioEvidence = Readonly<Pick<S3AudioDiscovery, 'status' | 'reason' | 'candidates' | 'selected'>>;
export type S3RecordingHealthInspection = Readonly<{
    status: 'inspected'; recordingFilename: string; layout: 'grouped' | 'legacy_flat';
    telemetry: ScanEvidence; strictTelemetry: StrictEvidence;
    companions: CompanionEvidence; audioDiscovery: AudioEvidence;
    audioValidation: 'not_inspected'; calibration: 'not_inspected';
}> | Readonly<{
    status: 'refused'; reason: string;
}>;

function refuse(reason: string): S3RecordingHealthInspection {
    return Object.freeze({ status: 'refused', reason });
}
function directoryIdentity(file: string): string {
    const s = fs.lstatSync(file, { bigint: true });
    if (!s.isDirectory() || s.isSymbolicLink()) throw new Error('invalid_directory');
    return [s.dev, s.ino, s.mode].join(':');
}
function telemetryStamp(file: string): string {
    const s = fs.lstatSync(file, { bigint: true });
    if (!s.isFile() || s.isSymbolicLink() || s.size <= 0n) throw new Error('invalid_telemetry');
    return [s.dev, s.ino, s.mode, s.size, s.mtimeNs, s.ctimeNs].join(':');
}

// Trusted local caller supplies an explicit root and absolute recording path.
// The resolver checks the full inventory before inspection, and the existing
// streaming and strict scans verify a managed identity against actual bytes.
export function inspectS3RecordingHealth(root: string, recording: string, choice?: string, legacy = S3_PROCESS_LEGACY_CONTEXT): S3RecordingHealthInspection {
    if (!path.isAbsolute(root) || !path.isAbsolute(recording)) return refuse('absolute_paths_required');
    root = path.resolve(root); recording = path.resolve(recording);
    const dir = path.dirname(recording), name = path.basename(recording);
    const flat = dir === root;
    if (!flat && path.dirname(dir) !== root) return refuse('invalid_session_path');
    const admission = resolveS3RecordingSession(root, {name});
    if (admission.status !== 'available' || admission.session.fullPath !== recording)
        return refuse('recording_not_admissible');
    const admitted = admission.session;
    const verifyAdmission = (): boolean => {
        const again = resolveS3RecordingSession(root, {name});
        return again.status === 'available' && JSON.stringify(again.session) === JSON.stringify(admitted);
    };
    const capture = () => [directoryIdentity(root), directoryIdentity(dir), telemetryStamp(recording)].join('|');
    let before: string;
    try { before = capture(); } catch { return refuse('recording_access_or_type_failed'); }
    try {
        // The streaming reader validates UTF-8, JSON, timestamp order and limits.
        // Its last-kind marker alone does NOT establish a valid interruption.
        const scan = scanS3ReplayRecording(recording);
        const telemetry: ScanEvidence = Object.freeze({ bytes: scan.fileBytes, sha256: scan.sha256,
            events: scan.eventCount, durationNs: scan.durationNs.toString(),
            firstElapsedNs: scan.firstRecordedElapsedNs.toString(), hasFinalFinishMarker: scan.hasFinalFinishMarker });
        let strictTelemetry: StrictEvidence;
        let identity: S3RecordingSync['telemetry'] | null = null;
        try { identity = telemetryIdentity(recording); } catch { /* distinct stricter admission result */ }
        if (identity !== null) {
            if (identity.bytes !== telemetry.bytes || identity.sha256 !== telemetry.sha256 ||
                identity.events !== telemetry.events || identity.durationNs !== telemetry.durationNs ||
                (identity.completion !== 'interrupted') !== telemetry.hasFinalFinishMarker)
                return refuse('telemetry_evidence_changed');
            strictTelemetry = Object.freeze({ status: 'available', reason: null,
                completion: identity.completion === 'interrupted' ? 'interrupted' : 'completed', identity });
        } else strictTelemetry = Object.freeze({ status: 'refused', reason: 'strict_telemetry_validation_failed',
            completion: 'unverified', identity: null });
        if (admitted.identity && (identity === null || identity.filename !== admitted.identity.telemetry.filename ||
            identity.bytes !== admitted.identity.telemetry.bytes || identity.sha256 !== admitted.identity.telemetry.sha256))
            return refuse('identity_binding_or_validation_failed');
        if (capture() !== before) return refuse('recording_changed_during_inspection');
        let companions: CompanionEvidence;
        try {
            // Reuse the exact v1/v2 dispatch, binding checks and captured vs
            // recovered artwork policy already used by offline replay.
            const catalog = new StageS3OfflineRecordingDisplayCatalog(recording, true, legacy);
            companions = Object.freeze({ status: 'inspected', reason: null, summary: catalog.summary });
        } catch { companions = Object.freeze({ status: 'refused', reason: 'companion_inspection_failed', summary: null }); }
        const audio = discoverS3RecordingAudio(root, recording, choice);
        const audioDiscovery: AudioEvidence = Object.freeze({ status: audio.status, reason: audio.reason,
            candidates: audio.candidates, selected: audio.selected });
        if (capture() !== before || !verifyAdmission()) return refuse('recording_changed_during_inspection');
        // Individual companion/audio readers guard their own reads. This is
        // historical evidence, not an atomic snapshot of every companion.
        return Object.freeze({ status: 'inspected', recordingFilename: name, layout: flat ? 'legacy_flat' : 'grouped',
            telemetry, strictTelemetry, companions, audioDiscovery,
            audioValidation: 'not_inspected', calibration: 'not_inspected' });
    } catch {
        try { if (capture() !== before) return refuse('recording_changed_during_inspection'); }
        catch { return refuse('recording_changed_during_inspection'); }
        return refuse('telemetry_inspection_failed');
    }
}
