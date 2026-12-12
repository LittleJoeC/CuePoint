import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { discoverS3RecordingWav } from './s3-recording-wav-discovery';
import { previewS3RecordingSync, readS3RecordingSync, saveS3RecordingSync } from './s3-recording-sync-contract';
import { captureS3SavedCalibration } from './s3-manual-calibration-replace';
import type { S3SavedCalibrationIdentity } from './s3-manual-calibration-replace';
import type { S3RecordingSync } from './s3-recording-sync-contract';
import { createS3ManualOffsetDraft, parseS3ManualOffsetSeconds, nudgeS3ManualOffset, formatS3ManualOffsetSeconds } from './s3-manual-offset-draft';
import type { S3ManualOffsetDraft } from './s3-manual-offset-draft';
import { planS3ReplayAudio } from './s3-offline-replay-audio-clock';
import type { S3ReplayAudioPlan } from './s3-offline-replay-audio-clock';
import { StageS3ReplayAudioSource } from './s3-offline-replay-audio-source';
import type { S3ReplayAudioStatus } from './s3-offline-replay-audio-source';
import type { S3ReplayTransportSnapshot } from './s3-offline-replay-transport';

// F9C8D4B1: read-only manual playback audition. Never saves sync.json.
// F9C8D4D3B: a separate recalibration entry point admits an existing
// validated, zero-drift calibration. All preview operations remain read-only.
// Caller must provide the admitted recording path and its current session token.
type Inputs = Readonly<{
    root: string; recording: string; wav: string;
    telemetryStamp: string; wavStamp: string;
    original: S3SavedCalibrationIdentity | null
}>;
type Job = Readonly<{ inputs: Inputs; offsetNs: string }>;
type WorkerReply = { ok: true; sync: S3RecordingSync } | { ok: false; error: string };
export type S3ManualReplayPreview = Readonly<{
    sessionToken: number; revision: number;
    draft: S3ManualOffsetDraft; sync: S3RecordingSync
}>;
export type S3ManualReplayPlan = Readonly<{
    mode: 'preview_only'; revision: number | null;
    audioPlan: S3ReplayAudioPlan
}>;

function stamp(file: string): string {
    const st = fs.lstatSync(file, { bigint: true });
    assert.ok(st.isFile() && !st.isSymbolicLink(), 'Not a regular recording input.');
    return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
}
function requireMissingSync(recording: string): void {
    try { fs.lstatSync(path.join(path.dirname(recording), 'sync.json')); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
    }
    throw new Error('Existing calibration must be preserved.');
}
function capture(root: string, recording: string, original: S3SavedCalibrationIdentity | null): Inputs {
    const found = discoverS3RecordingWav(root, recording);
    assert.ok(found.status === 'available' && found.selectedPath !== null, found.reason ?? 'WAV unavailable.');
    if (original === null) requireMissingSync(recording);
    else {
        assert.equal(original.sync.calibration.rateCorrectionPpb, 0, 'Drift-corrected calibration requires a separate workflow.');
        const observed = captureS3SavedCalibration(recording, original.sync, original.stamp);
        assert.deepEqual(observed, original, 'Saved calibration changed; reload.');
    }
    return Object.freeze({
        root, recording, wav: found.selectedPath,
        telemetryStamp: stamp(recording), wavStamp: stamp(found.selectedPath), original
    });
}
function verify(i: Inputs): void {
    assert.deepEqual(capture(i.root, i.recording, i.original), i, 'Recording inputs changed; reload.');
}
function runJob(job: Job): S3RecordingSync {
    verify(job.inputs);
    const original = job.inputs.original;
    if (original !== null) {
        const validated = readS3RecordingSync(job.inputs.root, job.inputs.recording);
        assert.equal(validated.status, 'available', validated.reason ?? 'Saved calibration invalid.');
        assert.deepEqual(validated.sync, original.sync);
    }
    const sync = previewS3RecordingSync(job.inputs.root, job.inputs.recording, {
        method: 'manual_offset', offsetNs: job.offsetNs, rateCorrectionPpb: 0
    });
    if (original !== null) {
        assert.deepEqual(sync.telemetry, original.sync.telemetry);
        assert.deepEqual(sync.wav, original.sync.wav);
    }
    verify(job.inputs);
    return sync;
}
function inWorker(job: Job): Promise<S3RecordingSync> {
    return new Promise((resolve, reject) => {
        const worker = new Worker(__filename, { workerData: job });
        let reply: WorkerReply | null = null;
        let failure: Error | null = null;
        worker.once('message', (message: WorkerReply) => { reply = message; });
        worker.once('error', error => { failure = error instanceof Error ? error : new Error(String(error)); });
        worker.once('exit', code => {
            if (failure !== null) reject(failure);
            else if (code !== 0 || reply === null) reject(new Error('Manual preview worker failed.'));
            else if (reply.ok === true) resolve(reply.sync);
            else reject(new Error(reply.error));
        });
    });
}
function withOffset(sync: S3RecordingSync, draft: S3ManualOffsetDraft): S3RecordingSync {
    return Object.freeze({
        format: sync.format, version: sync.version,
        telemetry: Object.freeze({ ...sync.telemetry }), wav: Object.freeze({ ...sync.wav }),
        calibration: draft.calibration
    });
}
function bounds(sync: S3RecordingSync) {
    return {
        telemetryDurationNs: sync.telemetry.durationNs,
        sampleFrames: sync.wav.sampleFrames, sampleRate: sync.wav.sampleRate
    };
}

export class StageS3ManualReplayPreview {
    private epoch = 0;
    private busy = false;
    private inputs: Inputs | null = null;
    private current: S3ManualReplayPreview | null = null;

    // Clear on source change, cancellation, or a conflicting calibration action.
    // A worker already in flight may finish reading but cannot publish its result.
    clear(): void { this.epoch++; this.inputs = null; this.current = null; }

    async begin(root: string, recording: string, sessionToken: number,
        offsetSeconds: string): Promise<S3ManualReplayPreview> {
        return this.beginInternal(root, recording, sessionToken, offsetSeconds, null);
    }

    // Caller must supply the server-owned saved identity from its validated
    // binding, not a browser-supplied sync object. Start at the saved offset.
    async beginRecalibration(root: string, recording: string, sessionToken: number,
        original: S3SavedCalibrationIdentity): Promise<S3ManualReplayPreview> {
        assert.ok(original && original.sync, 'Validated saved calibration required.');
        assert.equal(original.sync.calibration.rateCorrectionPpb, 0, 'Drift-corrected calibration requires a separate workflow.');
        // Snapshot the identity; later caller mutations cannot alter the draft.
        const identity = structuredClone(original);
        Object.freeze(identity.sync.telemetry); Object.freeze(identity.sync.wav);
        Object.freeze(identity.sync.calibration); Object.freeze(identity.sync); Object.freeze(identity);
        return this.beginInternal(root, recording, sessionToken,
            formatS3ManualOffsetSeconds(BigInt(identity.sync.calibration.offsetNs)), identity);
    }

    // Returns the original identity only for a currently valid recalibration.
    getOriginal(sessionToken: number): S3SavedCalibrationIdentity | null {
        return this.get(sessionToken) ? this.inputs?.original ?? null : null;
    }

    private async beginInternal(root: string, recording: string, sessionToken: number,
        offsetSeconds: string, original: S3SavedCalibrationIdentity | null): Promise<S3ManualReplayPreview> {
        assert.ok(Number.isSafeInteger(sessionToken) && sessionToken > 0, 'Invalid replay session.');
        assert.ok(!this.busy, 'Manual preview validation already in progress.');
        const offset = parseS3ManualOffsetSeconds(offsetSeconds);
        this.clear();
        const epoch = this.epoch;
        const inputs = capture(root, recording, original);
        this.busy = true;
        try {
            const sync = await inWorker({ inputs, offsetNs: offset.toString() });
            assert.equal(epoch, this.epoch, 'Manual preview cancelled or session changed.');
            verify(inputs);
            const draft = createS3ManualOffsetDraft(bounds(sync), offset);
            this.inputs = inputs;
            this.current = Object.freeze({ sessionToken, revision: 1, draft, sync: withOffset(sync, draft) });
            return this.current;
        } finally { this.busy = false; }
    }

    // Metadata-only check: no full hashing. Call on explicit commands and at
    // bounded status intervals, not at 240 Hz or on a telemetry transport tick.
    get(sessionToken: number): S3ManualReplayPreview | null {
        if (!this.current || !this.inputs || this.current.sessionToken !== sessionToken) return null;
        try { verify(this.inputs); return this.current; }
        catch { this.clear(); return null; }
    }
    private requireCurrent(sessionToken: number, revision: number): S3ManualReplayPreview {
        const p = this.get(sessionToken);
        assert.ok(p && p.revision === revision, 'No current manual preview or stale revision.');
        return p;
    }
    private update(p: S3ManualReplayPreview, draft: S3ManualOffsetDraft): S3ManualReplayPreview {
        assert.ok(p.revision < Number.MAX_SAFE_INTEGER);
        this.current = Object.freeze({
            sessionToken: p.sessionToken, revision: p.revision + 1,
            draft, sync: withOffset(p.sync, draft)
        });
        return this.current;
    }
    setOffset(sessionToken: number, revision: number, seconds: string): S3ManualReplayPreview {
        const p = this.requireCurrent(sessionToken, revision);
        return this.update(p, createS3ManualOffsetDraft(bounds(p.sync), parseS3ManualOffsetSeconds(seconds)));
    }
    nudge(sessionToken: number, revision: number, deltaMs: number): S3ManualReplayPreview {
        const p = this.requireCurrent(sessionToken, revision);
        return this.update(p, nudgeS3ManualOffset(bounds(p.sync), BigInt(p.draft.calibration.offsetNs), deltaMs));
    }
    // The ordinary audio-clock projection is reused only after a read-only
    // integrity validation. The outer result explicitly labels this as an
    // audition, never as accepted or persisted calibration.
    plan(sessionToken: number, filename: string | null, transport: S3ReplayTransportSnapshot | null,
        audio: S3ReplayAudioStatus | null): S3ManualReplayPlan {
        const p = this.get(sessionToken);
        const audioPlan = planS3ReplayAudio(sessionToken, filename, transport, audio,
            p ? { sessionToken, sync: p.sync } : null);
        return Object.freeze({ mode: 'preview_only', revision: p?.revision ?? null, audioPlan });
    }
}

async function test(): Promise<void> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-manual-preview-'));
    const name = 'StageS3-2000-01-01T00-00-00-000Z-a00001';
    const dir = path.join(root, name), recording = path.join(dir, name + '.jsonl');
    const wav = path.join(dir, 'Original mix.wav'), syncFile = path.join(dir, 'sync.json');
    const service = new StageS3ManualReplayPreview();
    try {
        fs.mkdirSync(dir);
        const telemetry = [
            { generation: 1, kind: 'recordingStarted', format: 'StageS1-compatible-telemetry', localElapsedNs: '0' },
            { generation: 1, kind: 'finished', localElapsedNs: '4000000000', recordsBeforeFinish: 1 }
        ].map(row => JSON.stringify(row)).join('\n') + '\n';
        fs.writeFileSync(recording, telemetry);
        const rate = 8000, frames = rate * 3, pcm = Buffer.alloc(44 + frames * 2);
        pcm.write('RIFF'); pcm.writeUInt32LE(pcm.length - 8, 4); pcm.write('WAVEfmt ', 8);
        pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22);
        pcm.writeUInt32LE(rate, 24); pcm.writeUInt32LE(rate * 2, 28);
        pcm.writeUInt16LE(2, 32); pcm.writeUInt16LE(16, 34); pcm.write('data', 36);
        pcm.writeUInt32LE(frames * 2, 40); fs.writeFileSync(wav, pcm);
        const audio = StageS3ReplayAudioSource.load(root, recording, 7);
        assert.equal(audio.status.status, 'available');
        const snap: S3ReplayTransportSnapshot = {
            state: 'playing', speed: 1,
            elapsedNs: 2000000000n, durationNs: 4000000000n
        };
        let p = await service.begin(root, recording, 7, '0.5');
        assert.equal(p.draft.status, 'preview_only'); assert.equal(p.sync.wav.filename, 'Original mix.wav');
        assert.match(p.sync.wav.sha256, /^[a-f0-9]{64}$/);
        assert.equal(service.plan(7, name + '.jsonl', snap, audio.status).audioPlan.targetSeconds, 1.5);
        assert.ok(!fs.existsSync(syncFile));
        p = service.nudge(7, p.revision, 100);
        assert.equal(p.draft.calibration.offsetNs, '600000000');
        assert.equal(service.plan(7, name + '.jsonl', snap, audio.status).audioPlan.targetSeconds, 1.4);
        assert.throws(() => service.nudge(7, 1, 100));
        assert.throws(() => service.setOffset(7, p.revision, '4'));
        assert.equal(service.get(7)?.revision, p.revision);
        p = service.setOffset(7, p.revision, '-0.25');
        assert.equal(service.plan(7, name + '.jsonl', snap, audio.status).audioPlan.targetSeconds, 2.25);
        assert.equal(service.plan(8, name + '.jsonl', snap, audio.status).audioPlan.state, 'unavailable');
        assert.equal(service.plan(7, 'Other.jsonl', snap, audio.status).audioPlan.state, 'unavailable');
        assert.ok(!fs.existsSync(syncFile));
        console.log('F9C8D4B1 verified read-only preview, signed nudges, audio projection and stale revision refusal: PASS');
        service.clear();
        const pending = service.begin(root, recording, 7, '0');
        const cancelled = assert.rejects(pending, /cancelled|session changed/);
        await assert.rejects(service.begin(root, recording, 8, '0'), /already in progress/);
        service.clear(); await cancelled;
        assert.equal(service.get(7), null);
        await service.begin(root, recording, 7, '0');
        fs.appendFileSync(wav, Buffer.from([0]));
        assert.equal(service.get(7), null);
        assert.equal(service.plan(7, name + '.jsonl', snap, audio.status).audioPlan.state, 'unavailable');
        fs.writeFileSync(wav, pcm);
        await service.begin(root, recording, 7, '0');
        const extra = path.join(dir, 'Other.wav'); fs.writeFileSync(extra, pcm);
        assert.equal(service.get(7), null);
        await assert.rejects(service.begin(root, recording, 7, '0'));
        fs.unlinkSync(extra);
        await service.begin(root, recording, 7, '0');
        fs.writeFileSync(syncFile, 'preserve this existing calibration');
        assert.equal(service.get(7), null);
        await assert.rejects(service.begin(root, recording, 7, '0'), /Existing calibration/);
        assert.equal(fs.readFileSync(syncFile, 'utf8'), 'preserve this existing calibration');
        assert.equal(fs.readFileSync(recording, 'utf8'), telemetry);
        assert.deepEqual(fs.readFileSync(wav), pcm);
        audio.dispose();
        console.log('F9C8D4B1 cancellation, concurrent work, changed inputs, ambiguity and existing calibration preservation: PASS (hardware NONE)');
        fs.unlinkSync(syncFile);
        const saved = saveS3RecordingSync(root, recording, { method: 'manual_offset', offsetNs: '-125000001', rateCorrectionPpb: 0 });
        const originalBytes = fs.readFileSync(syncFile);
        const original = captureS3SavedCalibration(recording, saved, stamp(syncFile));
        let draft = await service.beginRecalibration(root, recording, 9, original);
        assert.deepEqual(draft.sync, saved);
        assert.deepEqual(service.getOriginal(9), original);
        assert.equal(service.getOriginal(10), null);
        assert.equal(draft.draft.calibration.offsetNs, '-125000001');
        draft = service.setOffset(9, draft.revision, '0.125000001');
        assert.equal(draft.sync.calibration.offsetNs, '125000001');
        assert.deepEqual(service.getOriginal(9), original);
        assert.deepEqual(fs.readFileSync(syncFile), originalBytes);
        assert.throws(() => service.nudge(9, 1, 10));
        service.clear();
        assert.equal(service.getOriginal(9), null);
        assert.deepEqual(readS3RecordingSync(root, recording).sync, saved);
        console.log('F9C8D4D3B saved-offset initialization, temporary edits, stale revision and discard preservation: PASS');
        await assert.rejects(service.begin(root, recording, 9, '0'), /Existing calibration/);
        await assert.rejects(service.beginRecalibration(root, recording, 9, {
            ...original, sync: { ...saved, calibration: { method: 'manual_two_point', offsetNs: saved.calibration.offsetNs, rateCorrectionPpb: 1 } }
        }), /Drift-corrected/);
        await service.beginRecalibration(root, recording, 9, original);
        fs.appendFileSync(syncFile, '\n');
        assert.equal(service.get(9), null);
        assert.equal(service.getOriginal(9), null);
        await assert.rejects(service.beginRecalibration(root, recording, 9, original));
        fs.writeFileSync(syncFile, originalBytes);
        const current = captureS3SavedCalibration(recording, saved, stamp(syncFile));
        const pendingRecal = service.beginRecalibration(root, recording, 9, current);
        const refused = assert.rejects(pendingRecal, /cancelled|session changed/);
        service.clear(); await refused;
        assert.equal(service.get(9), null);
        await service.beginRecalibration(root, recording, 9, current);
        const modified = Buffer.from(pcm); modified[44] = 1; fs.writeFileSync(wav, modified);
        assert.equal(service.get(9), null);
        await assert.rejects(service.beginRecalibration(root, recording, 9, current));
        assert.deepEqual(fs.readFileSync(syncFile), originalBytes);
        assert.equal(fs.readFileSync(recording, 'utf8'), telemetry);
        fs.writeFileSync(wav, pcm);
        console.log('F9C8D4D3B changed saved calibration, changed audio, cancellation and drift refusal: PASS (hardware NONE)');
    } finally { service.clear(); fs.rmSync(root, { recursive: true, force: true }); }
}

if (!isMainThread) {
    let reply: WorkerReply;
    try { reply = { ok: true, sync: runJob(workerData as Job) }; }
    catch (error) { reply = { ok: false, error: String(error) }; }
    parentPort?.postMessage(reply);
} else if (require.main === module) {
    void test().catch(error => { console.error('F9C8D4B1 manual preview FAILED:', error); process.exitCode = 1; });
}
