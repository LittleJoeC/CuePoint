import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { StageS3ReplayAudioSource } from './s3-offline-replay-audio-source';
import { previewS3Calibration, acceptS3Calibration } from './s3-recording-calibration-workflow';
import type { S3CalibrationPreview } from './s3-recording-calibration-workflow';
import { readS3RecordingSync } from './s3-recording-sync-contract';
import type { S3SyncReadResult, S3RecordingSync } from './s3-recording-sync-contract';

// F9C8D2A: one explicit calibration operation at a time. The existing
// workflow owns estimation, full hashes, confirmation and exclusive writes.
// A worker keeps synchronous file analysis off the replay server event loop.
export const CALIBRATION_PATHS = new Set([
    '/api/replay/calibration/validate',
    '/api/replay/calibration/preview',
    '/api/replay/calibration/accept'
]);
type Action = 'validate' | 'preview' | 'accept';
type Binding = Readonly<{
    root: string; recording: string; sessionToken: number;
    wav: string; telemetryStamp: string; wavStamp: string;
}>;
type Job = Readonly<{ binding: Binding; action: Action; confirmationToken?: string }>;
type Result =
    | { action: 'validate'; result: S3SyncReadResult }
    | { action: 'preview'; result: S3CalibrationPreview }
    | { action: 'accept'; result: S3RecordingSync };
type Reply = Result & { sessionToken: number };
type WorkerReply = { ok: true; value: Result } | { ok: false; error: string };

function stamp(file: string): string {
    const stat = fs.lstatSync(file, { bigint: true });
    assert.ok(stat.isFile() && !stat.isSymbolicLink(), 'Recording input is not a regular file.');
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}
function checkBinding(b: Binding): void {
    assert.ok(stamp(b.recording) === b.telemetryStamp && stamp(b.wav) === b.wavStamp,
        'Recording inputs changed; reload the recording.');
}
function perform(job: Job): Result {
    const b = job.binding;
    checkBinding(b);
    let result: Result;
    // No explicit WAV choice here: D1 does not yet expose a selection UI.
    // The existing workflow refuses ambiguous WAVs instead of guessing.
    switch (job.action) {
        case 'validate':
            result = { action: 'validate', result: readS3RecordingSync(b.root, b.recording) }; break;
        case 'preview':
            result = { action: 'preview', result: previewS3Calibration(b.root, b.recording) }; break;
        case 'accept':
            assert.ok(job.confirmationToken, 'Confirmation token required.');
            result = { action: 'accept', result: acceptS3Calibration(b.root, b.recording, job.confirmationToken) }; break;
        default: throw new Error('Unknown calibration operation.');
    }
    checkBinding(b);
    return result;
}
function runWorker(job: Job): Promise<Result> {
    return new Promise((resolve, reject) => {
        const worker = new Worker(__filename, { workerData: job });
        // Settle only after the worker exits so a session switch cannot race
        // with an in-progress calibration write.
        let reply: WorkerReply | null = null;
        worker.once('message', (message: WorkerReply) => { reply = message; });
        let failure: Error | null = null;
        worker.once('error', error => { failure = error; });
        worker.once('exit', code => {
            if (failure !== null) reject(failure);
            else if (code !== 0 || reply === null) reject(new Error('Calibration worker failed.'));
            else if (reply.ok === true) resolve(reply.value);
            else reject(new Error(reply.error));
        });
    });
}

export class StageS3DashboardCalibration {
    private binding: Binding | null = null;
    private busy = false;
    private proposedToken: string | null = null;

    // Called at the same point the server commits a new audio source.
    // If calibration is running, keep the old session active until it ends.
    loadAudio(root: string, recording: string, sessionToken: number): StageS3ReplayAudioSource {
        assert.ok(!this.busy, 'Calibration in progress; wait before loading another recording.');
        const audio = StageS3ReplayAudioSource.load(root, recording, sessionToken);
        this.binding = null;
        this.proposedToken = null;
        if (audio.status.status === 'available' && audio.status.filename !== null) {
            try {
                const wav = path.join(path.dirname(recording), audio.status.filename);
                this.binding = Object.freeze({
                    root, recording, sessionToken, wav,
                    telemetryStamp: stamp(recording), wavStamp: stamp(wav)
                });
            } catch { /* Optional calibration must not prevent telemetry replay. */ }
        }
        return audio;
    }

    // Only the drained dashboard lifecycle clears a saved-calibration owner.
    clear(): void {
        assert.ok(!this.busy, 'Calibration still active.');
        this.binding = null;
        this.proposedToken = null;
    }

    async execute(pathname: string, body: Record<string, unknown>): Promise<Reply> {
        assert.ok(CALIBRATION_PATHS.has(pathname), 'Unknown calibration operation.');
        const b = this.binding;
        assert.ok(b !== null && body.sessionToken === b.sessionToken,
            'No available WAV or stale replay session.');
        assert.ok(!this.busy, 'Calibration already in progress.');
        checkBinding(b);
        const action = pathname.slice(pathname.lastIndexOf('/') + 1) as Action;
        let confirmationToken: string | undefined;
        if (action === 'accept') {
            assert.ok(typeof body.confirmationToken === 'string' && this.proposedToken !== null &&
                body.confirmationToken === this.proposedToken, 'Preview and explicitly confirm the current proposal first.');
            confirmationToken = this.proposedToken;
            this.proposedToken = null; // Single-use even if the write is refused.
        } else if (action === 'preview') {
            this.proposedToken = null;
        }
        this.busy = true;
        try {
            const value = await runWorker({ binding: b, action, confirmationToken });
            if (value.action === 'preview' && value.result.status === 'proposed') {
                this.proposedToken = value.result.confirmationToken;
            }
            return { ...value, sessionToken: b.sessionToken };
        } finally { this.busy = false; }
    }
}

// Independent hardware-free fixture using the established fader-gating model.
async function test(): Promise<void> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-dashboard-calibration-'));
    const sources: StageS3ReplayAudioSource[] = [];
    try {
        const name = 'StageS3-2001-02-03T04-05-06-007Z-ab0001';
        const dir = path.join(root, name); fs.mkdirSync(dir);
        const recording = path.join(dir, name + '.jsonl');
        const wav = path.join(dir, 'Original recording.WAV');
        const destination = path.join(dir, 'sync.json');
        const rows: Record<string, unknown>[] = [];
        const row = (seconds: number, kind: string, fields: Record<string, unknown> = {}): void => {
            rows.push({ generation: 1, kind, localElapsedNs: String(Math.round(seconds * 1e9)), ...fields });
        };
        row(0, 'recordingStarted', { format: 'StageS1-compatible-telemetry' });
        row(0, 'connected', { bootstrapSnapshot: true, deviceToken: 'test' });
        row(0, 'bootstrapSnapshot', { sourceDeviceToken: 'test', mixerMapping: 'default_sc_live4' });
        for (let i = 1; i <= 4; i++) row(0, 'stateMap', { path: `/Mixer/CH${i}faderPosition`, raw: { value: 0 }, deviceToken: 'test', bootstrapSnapshot: true });
        const times = [2, 5, 9, 13, 18, 24, 30, 36];
        times.forEach((s, i) => row(s + 2.77, 'stateMap', { path: '/Mixer/CH1faderPosition', raw: { value: i % 2 === 0 ? 1.27 : 0 }, deviceToken: 'test' }));
        row(45, 'finished', { recordsBeforeFinish: rows.length });
        const telemetry = rows.map(x => JSON.stringify(x)).join('\n') + '\n';
        fs.writeFileSync(recording, telemetry);
        const rate = 8000, frames = rate * 45, data = Buffer.alloc(frames * 2), h = Buffer.alloc(44);
        h.write('RIFF'); h.writeUInt32LE(data.length + 36, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16);
        h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28);
        h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
        let on = false, i = 0;
        for (let f = 0; f < frames; f++) {
            if (i < times.length && f >= times[i] * rate) { on = i % 2 === 0; i++; }
            if (on) data.writeInt16LE(f % 2 ? 2000 : -2000, f * 2);
        }
        const original = Buffer.concat([h, data]); fs.writeFileSync(wav, original);
        const service = new StageS3DashboardCalibration();
        const prefix = '/api/replay/calibration/';
        const request = (action: Action, sessionToken: number, confirmationToken?: string) =>
            service.execute(prefix + action, { sessionToken, confirmationToken });
        sources.push(service.loadAudio(root, recording, 2));
        assert.equal(sources[0].status.status, 'available');
        await assert.rejects(request('preview', 1), /stale/);
        await assert.rejects(request('accept', 2, '0'.repeat(64)), /Preview/);
        const missing = await request('validate', 2);
        assert.ok(missing.action === 'validate' && missing.result.status === 'missing');
        const pending = request('preview', 2);
        await assert.rejects(request('preview', 2), /progress/);
        assert.throws(() => service.loadAudio(root, recording, 3), /progress/);
        const proposal = await pending;
        assert.ok(proposal.action === 'preview' && proposal.result.status === 'proposed');
        assert.equal(proposal.result.estimate?.calibration?.offsetNs, '2770000000');
        assert.ok(proposal.result.confirmationToken && !fs.existsSync(destination));
        const token = proposal.result.confirmationToken!;
        await assert.rejects(request('accept', 2, '0'.repeat(64)), /Preview/);
        sources.push(service.loadAudio(root, recording, 3));
        await assert.rejects(request('accept', 2, token), /stale/);
        await assert.rejects(request('accept', 3, token), /Preview/);
        const next = await request('preview', 3);
        assert.ok(next.action === 'preview' && next.result.confirmationToken === token);
        const saved = await request('accept', 3, token);
        assert.ok(saved.action === 'accept' && saved.result.calibration.offsetNs === '2770000000');
        const syncBytes = fs.readFileSync(destination);
        const verified = await request('validate', 3);
        assert.ok(verified.action === 'validate' && verified.result.status === 'available');
        await assert.rejects(request('accept', 3, token), /Preview/);
        assert.deepEqual(fs.readFileSync(destination), syncBytes);
        assert.deepEqual(fs.readFileSync(wav), original);
        assert.equal(fs.readFileSync(recording, 'utf8'), telemetry);
        console.log('F9C8D2A worker preview, session isolation, single-flight and explicit acceptance: PASS');
        fs.appendFileSync(wav, Buffer.from([1]));
        await assert.rejects(request('validate', 3), /changed/);
        fs.writeFileSync(wav, original);
        fs.copyFileSync(wav, path.join(dir, 'Second.wav'));
        sources.push(service.loadAudio(root, recording, 4));
        assert.equal(sources[2].status.status, 'ambiguous');
        await assert.rejects(request('preview', 4), /No available WAV/);
        assert.deepEqual(fs.readFileSync(destination), syncBytes);
        console.log('F9C8D2A changed input, ambiguous WAV and original calibration preservation: PASS (hardware NONE)');
    } finally {
        for (const source of sources) source.dispose();
        fs.rmSync(root, { recursive: true, force: true });
    }
}

if (require.main === module) {
    if (isMainThread) {
        void test().catch(error => { console.error(error); process.exitCode = 1; });
    } else {
        const port = parentPort!;
        try { port.postMessage({ ok: true, value: perform(workerData as Job) } satisfies WorkerReply); }
        catch (error) { port.postMessage({ ok: false, error: String(error) } satisfies WorkerReply); }
        finally { port.close(); }
    }
}
