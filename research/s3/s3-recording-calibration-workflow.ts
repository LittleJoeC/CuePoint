import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { discoverS3RecordingWav } from './s3-recording-wav-discovery';
import { estimateS3RecordingOffset, S3OffsetEstimate } from './s3-recording-offset-estimator';
import { saveS3RecordingSync, readS3RecordingSync, S3RecordingSync } from './s3-recording-sync-contract';

// F9C8C3B: explicit, local, offline calibration. Never run on a replay tick.
// Input files must be finished and left unchanged throughout preview/save.
// A confirmation token binds the exact bytes and the estimated calibration.
// No automatic playback, manual override or existing sync replacement.
const MAX_TELEMETRY = 256 * 1024 * 1024;
const MAX_WAV = 0xffffffff + 8;
type Identity = Readonly<{ filename: string; bytes: number; sha256: string }>;
export type S3CalibrationPreview = Readonly<{
    status: 'proposed' | 'existing' | 'missing' | 'ambiguous' | 'insufficient' | 'refused';
    reason: string | null;
    estimate: S3OffsetEstimate | null;
    telemetry: Identity | null;
    wav: Identity | null;
    confirmationToken: string | null;
}>;
function outcome(status: S3CalibrationPreview['status'], reason: string | null,
    estimate: S3OffsetEstimate | null = null): S3CalibrationPreview {
    return Object.freeze({ status, reason, estimate, telemetry: null, wav: null, confirmationToken: null });
}
function same(a: fs.Stats, b: fs.Stats): boolean {
    return b.isFile() && !b.isSymbolicLink() && a.dev === b.dev && a.ino === b.ino &&
        a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
function present(file: string): boolean {
    try { fs.lstatSync(file); return true; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e; }
}
function identity(file: string, before: fs.Stats, maximum: number): Identity {
    assert.ok(before.isFile() && !before.isSymbolicLink() && before.size > 0 && before.size <= maximum);
    const fd = fs.openSync(file, 'r');
    try {
        assert.ok(same(before, fs.fstatSync(fd)));
        const hash = crypto.createHash('sha256'), bytes = Buffer.alloc(1024 * 1024);
        let pos = 0;
        while (pos < before.size) {
            const n = fs.readSync(fd, bytes, 0, Math.min(bytes.length, before.size - pos), pos);
            assert.ok(n > 0); hash.update(bytes.subarray(0, n)); pos += n;
        }
        assert.ok(same(before, fs.fstatSync(fd)) && same(before, fs.lstatSync(file)));
        return Object.freeze({ filename: path.basename(file), bytes: pos, sha256: hash.digest('hex') });
    } finally { fs.closeSync(fd); }
}
export function previewS3Calibration(root: string, recording: string, choice?: string): S3CalibrationPreview {
    try {
        const found = discoverS3RecordingWav(root, recording, choice);
        if (found.status !== 'available' || found.selectedPath === null || found.selected === null)
            return outcome(found.status === 'available' ? 'refused' : found.status, found.reason ?? 'wav_unavailable');
        if (present(path.join(path.dirname(recording), 'sync.json'))) return outcome('existing', 'sync_already_exists');
        const wavPath = found.selectedPath, tStat = fs.lstatSync(recording), wStat = fs.lstatSync(wavPath);
        const telemetry = identity(recording, tStat, MAX_TELEMETRY), wav = identity(wavPath, wStat, MAX_WAV);
        assert.equal(wav.bytes, found.selected.bytes);
        const estimate = estimateS3RecordingOffset(root, recording, choice);
        assert.ok(same(tStat, fs.lstatSync(recording)) && same(wStat, fs.lstatSync(wavPath)));
        const again = discoverS3RecordingWav(root, recording, choice);
        assert.ok(again.status === 'available' && again.selectedPath === wavPath && again.selected?.bytes === wav.bytes);
        if (estimate.status !== 'estimated' || estimate.calibration === null)
            return outcome(estimate.status === 'estimated' ? 'refused' : estimate.status, estimate.reason, estimate);
        assert.equal(estimate.calibration.method, 'fader_transition_estimate');
        assert.equal(estimate.calibration.rateCorrectionPpb, 0);
        if (present(path.join(path.dirname(recording), 'sync.json'))) return outcome('existing', 'sync_already_exists');
        const confirmationToken = crypto.createHash('sha256').update(JSON.stringify({
            version: 1, telemetry, wav, estimate
        })).digest('hex');
        return Object.freeze({ status: 'proposed', reason: null, estimate, telemetry, wav, confirmationToken });
    } catch { return outcome('refused', 'calibration_inputs_changed_or_unavailable'); }
}
function matchesIdentity(expected: Identity, actual: Identity): boolean {
    return expected.filename === actual.filename && expected.bytes === actual.bytes && expected.sha256 === actual.sha256;
}
export function acceptS3Calibration(root: string, recording: string, confirmationToken: string, choice?: string): S3RecordingSync {
    assert.ok(/^[a-f0-9]{64}$/.test(confirmationToken), 'Invalid confirmation token.');
    const preview = previewS3Calibration(root, recording, choice);
    assert.ok(preview.status === 'proposed' && preview.estimate?.calibration && preview.telemetry && preview.wav,
        preview.reason ?? 'No acceptable calibration proposal.');
    assert.equal(preview.confirmationToken, confirmationToken, 'Calibration proposal changed; preview again.');
    // The contract performs a separate validation and full file hash and creates
    // sync.json exclusively. Detect an input change between preview and creation.
    const sync = saveS3RecordingSync(root, recording, preview.estimate.calibration, choice);
    if (!matchesIdentity(preview.telemetry, sync.telemetry) || !matchesIdentity(preview.wav, sync.wav)) {
        // Only remove the exact just-created contents if still unchanged.
        // Never touch a different or subsequently edited calibration.
        const file = path.join(path.dirname(recording), 'sync.json');
        try {
            const stat = fs.lstatSync(file);
            const expected = Buffer.from(JSON.stringify(sync, null, 2) + '\n');
            if (stat.isFile() && !stat.isSymbolicLink() && stat.size === expected.length &&
                fs.readFileSync(file).equals(expected) && same(stat, fs.lstatSync(file))) fs.unlinkSync(file);
        } catch { /* Refuse; caller must inspect the session before reuse. */ }
        throw new Error('Inputs changed during save. Calibration refused; inspect sync.json before reuse.');
    }
    return sync;
}

function test(): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-calibration-'));
    try {
        const name = 'StageS3-2001-02-03T04-05-06-007Z-ab0001';
        const dir = path.join(root, name); fs.mkdirSync(dir);
        const recording = path.join(dir, name + '.jsonl'), wav = path.join(dir, 'Unrenamed recording.WAV');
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
        const text = rows.map(x => JSON.stringify(x)).join('\n') + '\n'; fs.writeFileSync(recording, text);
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
        const preview = previewS3Calibration(root, recording);
        assert.equal(preview.status, 'proposed'); assert.equal(preview.estimate?.calibration?.offsetNs, '2770000000');
        assert.ok(preview.confirmationToken && !present(destination));
        assert.equal(previewS3Calibration(root, recording).confirmationToken, preview.confirmationToken);
        assert.throws(() => acceptS3Calibration(root, recording, '0'.repeat(64)));
        // Changed bytes that leave the detected markers unchanged still invalidate acceptance.
        const changed = Buffer.from(original); changed.writeInt16LE(1, 44); fs.writeFileSync(wav, changed);
        assert.throws(() => acceptS3Calibration(root, recording, preview.confirmationToken!)); assert.ok(!present(destination));
        fs.writeFileSync(wav, original);
        fs.appendFileSync(recording, '\n');
        assert.throws(() => acceptS3Calibration(root, recording, preview.confirmationToken!)); assert.ok(!present(destination));
        fs.writeFileSync(recording, text);
        const second = path.join(dir, 'Other.wav'); fs.copyFileSync(wav, second);
        assert.equal(previewS3Calibration(root, recording).status, 'ambiguous');
        assert.throws(() => acceptS3Calibration(root, recording, preview.confirmationToken!));
        const chosen = previewS3Calibration(root, recording, path.basename(wav));
        assert.equal(chosen.confirmationToken, preview.confirmationToken); fs.unlinkSync(second);
        fs.writeFileSync(wav, Buffer.concat([h, Buffer.alloc(data.length)]));
        assert.equal(previewS3Calibration(root, recording).status, 'insufficient'); assert.ok(!present(destination));
        fs.writeFileSync(wav, original);
        const saved = acceptS3Calibration(root, recording, preview.confirmationToken!);
        assert.equal(saved.calibration.offsetNs, '2770000000'); assert.equal(saved.calibration.rateCorrectionPpb, 0);
        assert.deepEqual(readS3RecordingSync(root, recording).sync, saved);
        const syncBytes = fs.readFileSync(destination);
        assert.equal(previewS3Calibration(root, recording).status, 'existing');
        assert.throws(() => acceptS3Calibration(root, recording, preview.confirmationToken!));
        assert.deepEqual(fs.readFileSync(destination), syncBytes);
        assert.deepEqual(fs.readFileSync(wav), original); assert.equal(fs.readFileSync(recording, 'utf8'), text);
        console.log('F9C8C3B read-only preview, exact confirmation, changed evidence and ambiguity refusal: PASS');
        console.log('F9C8C3B explicit save, contract readback, no overwrite and original file preservation: PASS (hardware NONE)');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
function main(args: string[]): void {
    if (args.length === 0) { test(); return; }
    const [mode, file, third, fourth] = args;
    assert.ok(file && ((mode === '--preview' && args.length <= 3) ||
        (mode === '--save' && args.length >= 3 && args.length <= 4)),
        'Usage: --preview <session JSONL> [WAV basename] OR --save <session JSONL> <confirmationToken> [WAV basename]');
    const recording = path.resolve(file), root = path.dirname(path.dirname(recording));
    if (mode === '--preview') {
        const result = previewS3Calibration(root, recording, third);
        console.log(JSON.stringify(result, null, 2));
        if (result.status !== 'proposed') process.exitCode = 1;
    } else {
        const saved = acceptS3Calibration(root, recording, third, fourth);
        console.log(JSON.stringify(saved, null, 2));
        console.log('F9C8C3B sync.json saved (explicit acceptance).');
    }
}
if (require.main === module) {
    try { main(process.argv.slice(2)); }
    catch (error) { console.error(error); process.exitCode = 1; }
}
