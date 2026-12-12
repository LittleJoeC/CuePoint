import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { discoverS3RecordingWav } from './s3-recording-wav-discovery';
import { extractS3RecordingActionTimeline } from './s3-recording-action-timeline';
import { buildS3RecordingAnalysisWaveform } from './s3-recording-waveform';
import { evaluateS3MasterActivity } from './s3-recording-master-activity-audit';
import { evaluateS3TransportEvidence, evaluateS3FaderEvidence } from './s3-recording-sync-evidence-audit';
import { estimateS3RecordingOffset } from './s3-recording-offset-estimator';
import { readS3RecordingSync } from './s3-recording-sync-contract';

// F9C8D5E1: read-only, combined automatic OFFSET proposal, not calibration.
// No saved reference is used by the estimator. A future worker will feed this
// into the existing visual manual draft; only explicit acceptance may save.
// Run offline / off the HTTP and replay thread. Never perform on a replay tick.
const MAX_OFFSET_SECONDS = 120;
const MAX_DISAGREEMENT_MS = 100;
type Method = 'transport' | 'fader' | 'master_start' | 'master_stop';
export type S3AutoSyncEvidence = Readonly<{
    status: 'candidate' | 'provisional' | 'insufficient' | 'ambiguous' | 'refused';
    reason: string; offsetSeconds: number | null;
}>;
export type S3AutoSyncInputs = Readonly<Record<Method, S3AutoSyncEvidence>>;
export type S3AutoSyncProposal = Readonly<{
    status: 'proposed' | 'insufficient' | 'ambiguous' | 'refused';
    reason: string; method: Method | null; offsetNs: string | null;
    offsetSeconds: number | null; maxDisagreementMs: number | null;
    evidence: S3AutoSyncInputs;
    requiresVisualAcceptance: true;
}>;
const METHODS: readonly Method[] = ['transport', 'fader', 'master_start', 'master_stop'];

export function selectS3AutoSyncProposal(evidence: S3AutoSyncInputs,
    telemetrySeconds: number, wavSeconds: number): S3AutoSyncProposal {
    const result = (status: S3AutoSyncProposal['status'], reason: string,
        method: Method | null = null, disagreement: number | null = null): S3AutoSyncProposal => {
        const offsetNs = method === null ? null : String(Math.round(evidence[method].offsetSeconds! * 1e9));
        return { status, reason, method, offsetNs,
            offsetSeconds: offsetNs === null ? null : Number(offsetNs) / 1e9,
            maxDisagreementMs: disagreement, evidence, requiresVisualAcceptance: true };
    };
    if (!Number.isFinite(telemetrySeconds) || !Number.isFinite(wavSeconds) || telemetrySeconds <= 0 || wavSeconds <= 0)
        return result('refused', 'invalid_recording_duration');
    const positive: Method[] = [];
    for (const method of METHODS) {
        const e = evidence[method];
        if (e.status === 'refused') return result('refused', `${method}_refused`);
        const usable = method === 'transport' || method === 'fader' ? e.status === 'candidate' : e.status === 'provisional';
        if (usable) {
            const x = e.offsetSeconds;
            if (x === null || !Number.isFinite(x) || Math.abs(x) > MAX_OFFSET_SECONDS ||
                x >= telemetrySeconds || x + wavSeconds <= 0)
                return result('refused', `${method}_invalid_offset_or_overlap`);
            positive.push(method);
        } else if ((e.status !== 'insufficient' && e.status !== 'ambiguous') || e.offsetSeconds !== null)
            return result('refused', `${method}_invalid_evidence`);
    }
    // Keep the original D5B refusal on ambiguous transport/fader evidence.
    // A master boundary ambiguity is not a positive conflicting offset:
    // especially a trailing fade, or many deliberate fader transitions.
    if (evidence.transport.status === 'ambiguous' || evidence.fader.status === 'ambiguous')
        return result('ambiguous', 'established_method_ambiguous');
    if (!positive.length) return result(METHODS.some(m => evidence[m].status === 'ambiguous') ?
        'ambiguous' : 'insufficient', 'no_usable_offset');
    const values = positive.map(m => evidence[m].offsetSeconds!);
    const disagreement = values.length > 1 ? (Math.max(...values) - Math.min(...values)) * 1000 : null;
    if (disagreement !== null && disagreement > MAX_DISAGREEMENT_MS)
        return result('ambiguous', 'usable_offsets_disagree', null, disagreement);
    // Retain the D5B transport priority when corroborated; do not average
    // differently biased methods. The fader estimator is best for its own test.
    // Otherwise prefer a quiet-to-active boundary. A stop-only hypothesis is
    // intentionally allowed ONLY if the start was insufficient (not ambiguous).
    const selected = positive[0];
    if (selected === 'master_stop' && evidence.master_start.status !== 'insufficient')
        return result('ambiguous', 'stop_only_with_ambiguous_start');
    return result('proposed', positive.length > 1 ? 'usable_offsets_agree_preview_required' :
        'single_method_preview_required', selected, disagreement);
}

function stamp(file: string): string {
    const st = fs.lstatSync(file, { bigint: true });
    assert.ok(st.isFile() && !st.isSymbolicLink() && st.size > 0n, 'Not a regular recording input.');
    return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
}
function compact(e: S3AutoSyncEvidence): S3AutoSyncEvidence {
    return { status: e.status, reason: e.reason, offsetSeconds: e.offsetSeconds };
}
export type S3AutoSyncEvaluation = Readonly<{
    recording: string; wav: string; telemetryStamp: string; wavStamp: string;
    telemetrySeconds: number; wavSeconds: number; proposal: S3AutoSyncProposal;
}>;
// Caller supplies an admitted path. Keep input identity with the result so
// future preview integration can revalidate it before creating a manual draft.
export function evaluateS3AutoSync(root: string, recording: string): S3AutoSyncEvaluation {
    const found = discoverS3RecordingWav(root, recording);
    assert.ok(found.status === 'available' && found.selectedPath && found.selected, found.reason ?? 'WAV unavailable.');
    const wav = found.selectedPath;
    const telemetryStamp = stamp(recording), wavStamp = stamp(wav);
    const timeline = extractS3RecordingActionTimeline(recording, 'compact');
    const wave = buildS3RecordingAnalysisWaveform(root, recording);
    const master = evaluateS3MasterActivity(timeline, wave);
    const transport = evaluateS3TransportEvidence(timeline, wave).transport;
    const fader = evaluateS3FaderEvidence(estimateS3RecordingOffset(root, recording));
    const telemetrySeconds = Number(timeline.durationNs) / 1e9, wavSeconds = wave.format.durationSeconds;
    const proposal = selectS3AutoSyncProposal({ transport: compact(transport), fader: compact(fader),
        master_start: compact(master.start), master_stop: compact(master.stop) }, telemetrySeconds, wavSeconds);
    const after = discoverS3RecordingWav(root, recording);
    assert.ok(after.status === 'available' && after.selectedPath === wav && after.selected?.bytes === found.selected.bytes &&
        stamp(recording) === telemetryStamp && stamp(wav) === wavStamp, 'Recording inputs changed during evaluation.');
    return { recording: path.basename(recording), wav: wave.filename, telemetryStamp, wavStamp,
        telemetrySeconds, wavSeconds, proposal };
}

function test(): void {
    const none: S3AutoSyncEvidence = { status: 'insufficient', reason: 'test', offsetSeconds: null };
    const ambiguous: S3AutoSyncEvidence = { ...none, status: 'ambiguous' };
    const refused: S3AutoSyncEvidence = { ...none, status: 'refused' };
    const estimate = (x: number): S3AutoSyncEvidence => ({ status: 'candidate', reason: 'test', offsetSeconds: x });
    const boundary = (x: number): S3AutoSyncEvidence => ({ ...estimate(x), status: 'provisional' });
    const run = (e: Partial<S3AutoSyncInputs> = {}) => selectS3AutoSyncProposal({
        transport: none, fader: none, master_start: none, master_stop: none, ...e
    }, 90, 100);
    assert.equal(run().status, 'insufficient');
    assert.equal(run({ master_start: boundary(28.31409127936508), master_stop: ambiguous }).offsetNs, '28314091279');
    assert.equal(run({ transport: estimate(6.655013076190477), master_start: boundary(6.656565860544218), master_stop: ambiguous }).method, 'transport');
    assert.equal(run({ fader: estimate(2.75609935), master_start: ambiguous, master_stop: ambiguous }).offsetNs, '2756099350');
    assert.equal(run({ master_start: boundary(-2.5) }).offsetNs, '-2500000000');
    assert.equal(run({ master_stop: boundary(3) }).method, 'master_stop');
    assert.equal(run({ master_stop: boundary(3), master_start: ambiguous }).status, 'ambiguous');
    assert.equal(run({ master_start: boundary(2), master_stop: boundary(3) }).status, 'ambiguous');
    assert.equal(run({ transport: estimate(2), fader: estimate(2.2), master_start: boundary(2.01) }).offsetNs, null);
    assert.equal(run({ transport: ambiguous, master_start: boundary(2) }).status, 'ambiguous');
    assert.equal(run({ fader: refused, master_start: boundary(2) }).status, 'refused');
    assert.equal(run({ master_stop: refused, transport: estimate(2) }).status, 'refused');
    assert.equal(run({ master_start: boundary(90) }).status, 'refused');
    assert.equal(run({ master_start: boundary(-100) }).status, 'refused');
    assert.equal(run({ master_start: boundary(121) }).status, 'refused');
    assert.equal(run({ master_start: boundary(NaN) }).status, 'refused');
    assert.equal(run({ master_start: estimate(1) }).status, 'refused');
    assert.equal(run({ master_start: { ...none, offsetSeconds: 2 } }).status, 'refused');
    assert.equal(run({ master_start: boundary(2) }).requiresVisualAcceptance, true);
    console.log('F9C8D5E1 combined proposal: priority, provisional starts, fader fallback, conflict, signed overlap and refusal controls PASS (hardware NONE)');
}
if (require.main === module) {
    try {
        test();
        for (const arg of process.argv.slice(2)) {
            const recording = path.resolve(arg), root = path.dirname(path.dirname(recording));
            const evaluated = evaluateS3AutoSync(root, recording);
            // Reference comparison is STRICTLY retrospective; not used in selection.
            const saved = readS3RecordingSync(root, recording);
            const found = discoverS3RecordingWav(root, recording);
            assert.ok(found.status === 'available' && found.selectedPath && found.selected &&
                found.selected.filename === evaluated.wav && stamp(recording) === evaluated.telemetryStamp &&
                stamp(found.selectedPath) === evaluated.wavStamp, 'Recording inputs changed during reference comparison.');
            const ref = saved.status === 'available' ? saved.sync?.calibration ?? null : null;
            const referenceErrorMs = evaluated.proposal.offsetNs !== null && ref?.rateCorrectionPpb === 0 ?
                Number(BigInt(evaluated.proposal.offsetNs) - BigInt(ref.offsetNs)) / 1e6 : null;
            console.log(JSON.stringify({ recording: evaluated.recording, wav: evaluated.wav,
                telemetrySeconds: evaluated.telemetrySeconds, wavSeconds: evaluated.wavSeconds,
                proposal: evaluated.proposal, reference: { status: saved.status, reason: saved.reason, calibration: ref },
                referenceErrorMs, decision: 'proposal_only_no_calibration_written' }, null, 2));
        }
    } catch (error) { console.error('F9C8D5E1 proposal audit FAILED:', error); process.exitCode = 1; }
}
