import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { discoverS3RecordingWav } from './s3-recording-wav-discovery';
import { previewS3RecordingSync, saveS3RecordingSync, readS3RecordingSync } from './s3-recording-sync-contract';
import type { S3RecordingSync } from './s3-recording-sync-contract';

// F9C8D4D2: explicit acceptance of an already verified manual draft.
// The caller owns session/preview/revision admission and serialization.
// Full hashing occurs on a worker, not the replay server event loop.
type InputStamp = Readonly<{ file: string; stamp: string }>;
type Job = Readonly<{
    root: string; recording: string; expected: S3RecordingSync;
    inputs: readonly InputStamp[];
}>;
type Reply = { ok: true; sync: S3RecordingSync } | { ok: false; error: string };

function stamp(file: string): string {
    const st = fs.lstatSync(file, { bigint: true });
    assert.ok(st.isFile() && !st.isSymbolicLink(), 'Recording input is not a regular file.');
    return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
}
function check(job: Job): void {
    const candidate = discoverS3RecordingWav(job.root, job.recording);
    assert.ok(candidate.status === 'available' && candidate.selectedPath && candidate.selected,
        candidate.reason ?? 'WAV unavailable.');
    assert.equal(path.basename(job.recording), job.expected.telemetry.filename);
    assert.equal(candidate.selected.filename, job.expected.wav.filename);
    assert.deepEqual(job.inputs, [job.recording, candidate.selectedPath].map(file => ({ file, stamp: stamp(file) })),
        'Recording inputs changed; reload before accepting.');
    assert.equal(job.expected.calibration.method, 'manual_offset');
    assert.equal(job.expected.calibration.rateCorrectionPpb, 0);
}
function perform(job: Job): S3RecordingSync {
    check(job);
    // Rebuild the complete file identities and compare to the exact accepted
    // preview BEFORE the existing exclusive sync writer can create a file.
    // The guard also rechecks both input stamps immediately before creation.
    const saved = saveS3RecordingSync(job.root, job.recording, job.expected.calibration,
        undefined, { sync: job.expected, beforeWrite: () => check(job) });
    // If external mutation occurs after creation, the server must not bind
    // the result. A subsequent ordinary validation will also reject it.
    check(job);
    assert.deepEqual(saved, job.expected);
    return saved;
}
export function saveS3ManualCalibration(root: string, recording: string,
    expected: S3RecordingSync, inputs: readonly InputStamp[]): Promise<S3RecordingSync> {
    const job: Job = { root, recording, expected, inputs };
    return new Promise((resolve, reject) => {
        const worker = new Worker(__filename, { workerData: job });
        let reply: Reply | null = null;
        let failure: Error | null = null;
        worker.once('message', (value: Reply) => { reply = value; });
        worker.once('error', error => { failure = error instanceof Error ? error : new Error(String(error)); });
        // Await exit so the caller's write lock covers the entire operation.
        worker.once('exit', code => {
            if (failure !== null) reject(failure);
            else if (code !== 0 || reply === null) reject(new Error('Manual calibration save worker failed.'));
            else if (reply.ok === true) resolve(reply.sync);
            else reject(new Error(reply.error));
        });
    });
}

async function test(): Promise<void> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-manual-save-'));
    const name = 'StageS3-2000-01-01T00-00-00-000Z-a00001';
    const dir = path.join(root, name), recording = path.join(dir, name + '.jsonl');
    const wav = path.join(dir, 'Original mix.wav'), destination = path.join(dir, 'sync.json');
    try {
        fs.mkdirSync(dir);
        const telemetry = [
            { generation: 1, kind: 'recordingStarted', format: 'StageS1-compatible-telemetry', localElapsedNs: '0' },
            { generation: 1, kind: 'finished', localElapsedNs: '4000000000', recordsBeforeFinish: 1 }
        ].map(x => JSON.stringify(x)).join('\n') + '\n';
        fs.writeFileSync(recording, telemetry);
        const rate = 8000, frames = rate * 3, pcm = Buffer.alloc(44 + frames * 2);
        pcm.write('RIFF'); pcm.writeUInt32LE(pcm.length - 8, 4); pcm.write('WAVEfmt ', 8);
        pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22);
        pcm.writeUInt32LE(rate, 24); pcm.writeUInt32LE(rate * 2, 28);
        pcm.writeUInt16LE(2, 32); pcm.writeUInt16LE(16, 34); pcm.write('data', 36);
        pcm.writeUInt32LE(frames * 2, 40); fs.writeFileSync(wav, pcm);
        const inputs = () => [recording, wav].map(file => ({ file, stamp: stamp(file) }));
        const c = { method: 'manual_offset' as const, offsetNs: '-125000001', rateCorrectionPpb: 0 };
        const preview = previewS3RecordingSync(root, recording, c);
        const oldInputs = inputs();
        assert.ok(!fs.existsSync(destination));
        // Same-size byte change: stale metadata and changed hash are each refused.
        const changed = Buffer.from(pcm); changed[44] = 1; fs.writeFileSync(wav, changed);
        await assert.rejects(saveS3ManualCalibration(root, recording, preview, oldInputs));
        await assert.rejects(saveS3ManualCalibration(root, recording, preview, inputs()));
        assert.ok(!fs.existsSync(destination));
        fs.writeFileSync(wav, pcm);
        const second = path.join(dir, 'ambiguous.wav'); fs.writeFileSync(second, pcm);
        await assert.rejects(saveS3ManualCalibration(root, recording, preview, inputs()));
        assert.ok(!fs.existsSync(destination)); fs.unlinkSync(second);
        console.log('F9C8D4D2 changed preview bytes, stale input stamps and ambiguous WAV refusal: PASS');
        const saved = await saveS3ManualCalibration(root, recording, preview, inputs());
        assert.deepEqual(saved, preview);
        const original = fs.readFileSync(destination);
        const validated = readS3RecordingSync(root, recording);
        assert.equal(validated.status, 'available'); assert.deepEqual(validated.sync, preview);
        await assert.rejects(saveS3ManualCalibration(root, recording, preview, inputs()));
        assert.deepEqual(fs.readFileSync(destination), original);
        assert.equal(fs.readFileSync(recording, 'utf8'), telemetry);
        assert.deepEqual(fs.readFileSync(wav), pcm);
        console.log('F9C8D4D2 exact signed offset persistence, reload validation, exclusive creation and unchanged inputs: PASS (hardware NONE)');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
if (!isMainThread) {
    try { parentPort!.postMessage({ ok: true, sync: perform(workerData as Job) } as Reply); }
    catch (error) { parentPort!.postMessage({ ok: false, error: String(error) } as Reply); }
} else if (require.main === module) {
    void test().catch(error => { console.error('F9C8D4D2 save worker FAILED:', error); process.exitCode = 1; });
}
