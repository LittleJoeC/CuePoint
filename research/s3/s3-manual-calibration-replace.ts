import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { assertS3CalibrationWriteClear } from './s3-calibration-write-admission';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { discoverS3RecordingWav } from './s3-recording-wav-discovery';
import { previewS3RecordingSync, saveS3RecordingSync, readS3RecordingSync } from './s3-recording-sync-contract';
import type { S3RecordingSync } from './s3-recording-sync-contract';

// F9C8D4D3A: explicit replacement of a previously validated calibration.
// No UI or replay changes. The caller must serialize session/preview commands.
// Preserve the original bytes, stage the replacement in the same directory,
// and publish with rename (never truncate the active calibration in place).
type InputStamp = Readonly<{ file: string; stamp: string }>;
export type S3SavedCalibrationIdentity = Readonly<{
    sync: S3RecordingSync; stamp: string; sha256: string;
}>;
export type S3CalibrationReplacement = Readonly<{
    sync: S3RecordingSync; backupFilename: string;
}>;
type Job = Readonly<{
    root: string; recording: string; original: S3SavedCalibrationIdentity;
    expected: S3RecordingSync; inputs: readonly InputStamp[];
}>;
type Reply = { ok: true; value: S3CalibrationReplacement } | { ok: false; error: string };
const MAX_SYNC = 16 * 1024;
function stampOf(st: fs.BigIntStats): string {
    assert.ok(st.isFile() && !st.isSymbolicLink(), 'Not a regular calibration input.');
    return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
}
function stamp(file: string): string { return stampOf(fs.lstatSync(file, { bigint: true })); }
function digest(bytes: Buffer): string { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function readOriginal(file: string): { bytes: Buffer; stamp: string; sha256: string } {
    const stat = fs.lstatSync(file, { bigint: true });
    const identity = stampOf(stat);
    assert.ok(stat.size > 0n && stat.size <= BigInt(MAX_SYNC), 'Invalid saved calibration size.');
    const fd = fs.openSync(file, 'r');
    try {
        assert.equal(stampOf(fs.fstatSync(fd, { bigint: true })), identity, 'Saved calibration changed during open.');
        const bytes = Buffer.alloc(Number(stat.size));
        for (let i = 0; i < bytes.length;) {
            const n = fs.readSync(fd, bytes, i, bytes.length - i, i);
            assert.ok(n > 0, 'Incomplete calibration read.'); i += n;
        }
        assert.equal(stampOf(fs.fstatSync(fd, { bigint: true })), identity);
        assert.equal(stamp(file), identity);
        return { bytes, stamp: identity, sha256: digest(bytes) };
    } finally { fs.closeSync(fd); }
}
// Call only with an existing validated binding and its original file stamp.
// Small metadata read; full input verification is repeated by the save worker.
export function captureS3SavedCalibration(recording: string, sync: S3RecordingSync,
    expectedStamp: string): S3SavedCalibrationIdentity {
    assert.equal(path.basename(recording), sync.telemetry.filename);
    const old = readOriginal(path.join(path.dirname(recording), 'sync.json'));
    assert.equal(old.stamp, expectedStamp, 'Saved calibration changed; reload.');
    assert.deepEqual(JSON.parse(old.bytes.toString('utf8')), sync, 'Saved calibration differs from validated binding.');
    return Object.freeze({ sync, stamp: old.stamp, sha256: old.sha256 });
}
function checkInputs(j: Job): void {
    const found = discoverS3RecordingWav(j.root, j.recording);
    assert.ok(found.status === 'available' && found.selectedPath && found.selected, found.reason ?? 'WAV unavailable.');
    assert.equal(path.basename(j.recording), j.expected.telemetry.filename);
    assert.equal(found.selected.filename, j.expected.wav.filename);
    assert.deepEqual(j.inputs, [j.recording, found.selectedPath].map(file => ({ file, stamp: stamp(file) })),
        'Recording inputs changed; reload.');
    assert.deepEqual(j.expected.telemetry, j.original.sync.telemetry, 'Telemetry identity differs from original.');
    assert.deepEqual(j.expected.wav, j.original.sync.wav, 'WAV identity differs from original.');
    assert.equal(j.expected.calibration.method, 'manual_offset');
    assert.equal(j.expected.calibration.rateCorrectionPpb, 0);
    // Current visual editor supports offset only. Do not silently remove drift.
    assert.equal(j.original.sync.calibration.rateCorrectionPpb, 0, 'Drift-corrected calibration requires a separate workflow.');
}
function checkOriginal(j: Job, destination: string): Buffer {
    const old = readOriginal(destination);
    assert.equal(old.stamp, j.original.stamp, 'Saved calibration changed; reload.');
    assert.equal(old.sha256, j.original.sha256, 'Saved calibration bytes changed; reload.');
    assert.deepEqual(JSON.parse(old.bytes.toString('utf8')), j.original.sync);
    return old.bytes;
}
function writeExclusive(file: string, bytes: Buffer): void {
    const fd = fs.openSync(file, 'wx', 0o600);
    let complete = false;
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); complete = true; }
    finally {
        try { fs.closeSync(fd); }
        finally { if (!complete) { try { fs.unlinkSync(file); } catch { /* preserve failure */ } } }
    }
}
function perform(j: Job): S3CalibrationReplacement {
    checkInputs(j);
    const dir = path.dirname(j.recording), destination = path.join(dir, 'sync.json');
    // Cooperating replacement workers cannot run concurrently. Existing locks
    // are refused, not deleted or stolen; external file editors do not honor it.
    const lock = path.join(dir, 'sync.replace.lock');
    assertS3CalibrationWriteClear(dir);
    const lockFd = fs.openSync(lock, 'wx', 0o600);
    const nonce = crypto.randomUUID();
    const backupFilename = `sync.backup-${nonce}.json`;
    const backup = path.join(dir, backupFilename);
    const temp = path.join(dir, `sync.pending-${nonce}.tmp`);
    let tempOwned = false;
    try {
        const oldBytes = checkOriginal(j, destination);
        const old = readS3RecordingSync(j.root, j.recording);
        assert.equal(old.status, 'available', old.reason ?? 'Saved calibration invalid.');
        assert.deepEqual(old.sync, j.original.sync);
        const next = previewS3RecordingSync(j.root, j.recording, j.expected.calibration);
        assert.deepEqual(next, j.expected, 'Accepted preview identity or calibration changed.');
        checkInputs(j); checkOriginal(j, destination);
        assertS3CalibrationWriteClear(dir, [path.basename(lock)]);
        writeExclusive(temp, Buffer.from(JSON.stringify(next, null, 2) + '\n')); tempOwned = true;
        writeExclusive(backup, oldBytes);
        assert.deepEqual(fs.readFileSync(backup), oldBytes, 'Backup verification failed.');
        // Final metadata/byte checks immediately before publication. If rename
        // fails, the original remains active and the verified backup is kept.
        checkInputs(j); checkOriginal(j, destination);
        assertS3CalibrationWriteClear(dir, [path.basename(lock),path.basename(temp)]);
        fs.renameSync(temp, destination); tempOwned = false;
        return Object.freeze({ sync: next, backupFilename });
    } finally {
        if (tempOwned) { try { fs.unlinkSync(temp); } catch { /* never remove active sync */ } }
        try { fs.closeSync(lockFd); } finally { fs.unlinkSync(lock); }
    }
}
export function replaceS3ManualCalibration(root: string, recording: string,
    original: S3SavedCalibrationIdentity, expected: S3RecordingSync,
    inputs: readonly InputStamp[]): Promise<S3CalibrationReplacement> {
    const job: Job = { root, recording, original, expected, inputs };
    return new Promise((resolve, reject) => {
        const worker = new Worker(__filename, { workerData: job });
        let reply: Reply | null = null;
        let failure: Error | null = null;
        worker.once('message', (value: Reply) => { reply = value; });
        worker.once('error', error => { failure = error instanceof Error ? error : new Error(String(error)); });
        worker.once('exit', code => {
            if (failure !== null) reject(failure);
            else if (code !== 0 || reply === null) reject(new Error('Replacement worker failed.'));
            else if (reply.ok === true) resolve(reply.value);
            else reject(new Error(reply.error));
        });
    });
}

async function test(): Promise<void> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-manual-replace-'));
    const name = 'StageS3-2000-01-01T00-00-00-000Z-a00001';
    const dir = path.join(root, name), recording = path.join(dir, name + '.jsonl');
    const wav = path.join(dir, 'Original mix.wav'), destination = path.join(dir, 'sync.json');
    const lock = path.join(dir, 'sync.replace.lock');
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
        const c = (offsetNs: string) => ({ method: 'manual_offset' as const, offsetNs, rateCorrectionPpb: 0 });
        const initial = saveS3RecordingSync(root, recording, c('500000000'));
        const originalBytes = fs.readFileSync(destination);
        const original = captureS3SavedCalibration(recording, initial, stamp(destination));
        const next = previewS3RecordingSync(root, recording, c('-125000001'));
        assert.deepEqual(fs.readFileSync(destination), originalBytes);
        fs.writeFileSync(lock, 'existing lock', { flag: 'wx' });
        await assert.rejects(replaceS3ManualCalibration(root, recording, original, next, inputs()));
        assert.equal(fs.readFileSync(lock, 'utf8'), 'existing lock'); fs.unlinkSync(lock);
        const stale = inputs(); const changed = Buffer.from(pcm); changed[44] = 1; fs.writeFileSync(wav, changed);
        await assert.rejects(replaceS3ManualCalibration(root, recording, original, next, stale));
        await assert.rejects(replaceS3ManualCalibration(root, recording, original, next, inputs()));
        assert.deepEqual(fs.readFileSync(destination), originalBytes); fs.writeFileSync(wav, pcm);
        const extra = path.join(dir, 'ambiguous.wav'); fs.writeFileSync(extra, pcm);
        await assert.rejects(replaceS3ManualCalibration(root, recording, original, next, inputs())); fs.unlinkSync(extra);
        assert.deepEqual(fs.readFileSync(destination), originalBytes);
        assert.equal(fs.readdirSync(dir).filter(x => x.startsWith('sync.backup-')).length, 0);
        console.log('F9C8D4D3A changed inputs, ambiguous WAV and concurrent lock refusal: PASS');
        const result = await replaceS3ManualCalibration(root, recording, original, next, inputs());
        assert.deepEqual(result.sync, next);
        assert.deepEqual(fs.readFileSync(path.join(dir, result.backupFilename)), originalBytes);
        assert.deepEqual(readS3RecordingSync(root, recording).sync, next);
        const saved = fs.readFileSync(destination);
        await assert.rejects(replaceS3ManualCalibration(root, recording, original, next, inputs()));
        assert.deepEqual(fs.readFileSync(destination), saved);
        const secondOriginal = captureS3SavedCalibration(recording, next, stamp(destination));
        const third = previewS3RecordingSync(root, recording, c('10000001'));
        const second = await replaceS3ManualCalibration(root, recording, secondOriginal, third, inputs());
        assert.notEqual(second.backupFilename, result.backupFilename);
        assert.deepEqual(fs.readFileSync(path.join(dir, second.backupFilename)), saved);
        assert.deepEqual(fs.readFileSync(path.join(dir, result.backupFilename)), originalBytes);
        assert.deepEqual(readS3RecordingSync(root, recording).sync, third);
        assert.equal(fs.readFileSync(recording, 'utf8'), telemetry);
        assert.deepEqual(fs.readFileSync(wav), pcm);
        assert.ok(!fs.existsSync(lock)); assert.ok(!fs.readdirSync(dir).some(x => x.startsWith('sync.pending-')));
        console.log('F9C8D4D3A exact replacement, original backup, stale revision refusal and repeated replacement: PASS (hardware NONE)');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
if (!isMainThread && require.main === module) {
    try { parentPort!.postMessage({ ok: true, value: perform(workerData as Job) } as Reply); }
    catch (error) { parentPort!.postMessage({ ok: false, error: String(error) } as Reply); }
} else if (require.main === module) {
    void test().catch(error => { console.error('F9C8D4D3A replacement worker FAILED:', error); process.exitCode = 1; });
}
