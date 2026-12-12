import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { assertS3CalibrationWriteClear } from './s3-calibration-write-admission';
import { discoverS3RecordingWav } from './s3-recording-wav-discovery';
import { inspectS3WavFile } from './s3-recording-wav-validator';
import type { S3WavFormat } from './s3-recording-wav-validator';
import { S3_MAX_RECORDING_DURATION_NS, S3_MAX_TELEMETRY_BYTES, S3_MAX_TELEMETRY_EVENTS }
    from './s3-recording-capacity';

// F9C8C2: portable, explicit calibration contract. No automatic calibration,
// playback, clock promotion, or modifications to audio/telemetry. Hashing is
// bounded-memory synchronous offline work; do NOT call on a transport tick.
const BILLION = 1_000_000_000n;
const MAX_TIME = S3_MAX_RECORDING_DURATION_NS;
const MAX_TELEMETRY = S3_MAX_TELEMETRY_BYTES;
const MAX_WAV = 0xffffffff + 8;
const MAX_LINE = 256 * 1024;
const MAX_SYNC = 16 * 1024;
const MAX_CORRECTION_PPB = 5_000_000; // +/- 5000 ppm; admission, not expected drift.
type Obj = Record<string, unknown>;
type FileIdentity = Readonly<{ filename: string; bytes: number; sha256: string }>;
export type S3SyncCalibration = Readonly<{
    method: 'manual_offset' | 'manual_two_point' | 'fader_transition_estimate';
    // telemetry elapsed ns at audio time zero; can be negative.
    offsetNs: string;
    // Telemetry ns per audio ns = (1e9 + rateCorrectionPpb) / 1e9.
    rateCorrectionPpb: number;
}>;
export type S3RecordingSync = Readonly<{
    format: 'StageS3-recording-sync'; version: 1;
    // Completed legacy v1 bindings keep their exact serialized shape.
    // Only a validated, unfinalized prefix carries this additional marker.
    telemetry: FileIdentity & Readonly<{ durationNs: string; events: number; completion?: 'interrupted' }>;
    wav: FileIdentity & Readonly<{ sampleRate: number; sampleFrames: number }>;
    calibration: S3SyncCalibration;
}>;
export type S3SyncReadResult = Readonly<{
    status: 'available' | 'missing' | 'ambiguous' | 'refused';
    reason: string | null; sync: S3RecordingSync | null;
}>;
function obj(v: unknown): Obj {
    assert.ok(v !== null && typeof v === 'object' && !Array.isArray(v));
    return v as Obj;
}
function same(a: fs.Stats, b: fs.Stats, checkTimes=true): boolean {
    return b.isFile() && !b.isSymbolicLink() && a.dev === b.dev && a.ino === b.ino &&
        a.mode === b.mode && a.size === b.size && (!checkTimes || (a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs));
}
function decimal(v: unknown, signed = false): bigint {
    assert.ok(typeof v === 'string' && v.length <= 18 && (signed ? /^(0|-?[1-9]\d*)$/ : /^(0|[1-9]\d*)$/).test(v));
    return BigInt(v);
}
export function validateCalibration(value: unknown): S3SyncCalibration {
    const c = obj(value);
    assert.ok(c.method === 'manual_offset' || c.method === 'manual_two_point' || c.method === 'fader_transition_estimate');
    const offset = decimal(c.offsetNs, true);
    assert.ok(offset >= -MAX_TIME && offset <= MAX_TIME);
    assert.ok(typeof c.rateCorrectionPpb === 'number' && Number.isSafeInteger(c.rateCorrectionPpb) &&
        Math.abs(c.rateCorrectionPpb) <= MAX_CORRECTION_PPB);
    assert.ok(c.method !== 'manual_offset' || c.rateCorrectionPpb === 0);
    return Object.freeze({ method: c.method, offsetNs: offset.toString(), rateCorrectionPpb: c.rateCorrectionPpb });
}
// Integer arithmetic; round to nearest ns, ties away from zero. Conversion
// deliberately does not clamp: callers must enforce the overlapping interval.
function nearest(n: bigint, d: bigint): bigint {
    return n < 0n ? -((-n + d / 2n) / d) : (n + d / 2n) / d;
}
export function audioToTelemetryNs(audioNs: bigint, calibration: S3SyncCalibration): bigint {
    const c = validateCalibration(calibration);
    assert.ok(typeof audioNs === 'bigint');
    return BigInt(c.offsetNs) + nearest(audioNs * (BILLION + BigInt(c.rateCorrectionPpb)), BILLION);
}
export function telemetryToAudioNs(telemetryNs: bigint, calibration: S3SyncCalibration): bigint {
    const c = validateCalibration(calibration);
    assert.ok(typeof telemetryNs === 'bigint');
    return nearest((telemetryNs - BigInt(c.offsetNs)) * BILLION, BILLION + BigInt(c.rateCorrectionPpb));
}
// The same descriptor supplies bytes to both the hash and optional parser.
// Reject changed files, symlinks, partial reads and unexpected growth.
export function hashFile(file: string, max: number, consume?: (b: Buffer) => void): FileIdentity {
    const before = fs.lstatSync(file);
    assert.ok(before.isFile() && !before.isSymbolicLink() && before.size > 0 && before.size <= max);
    const fd = fs.openSync(file, 'r');
    try {
        const opened=fs.fstatSync(fd);
        assert.ok(same(before, opened, false));
        const hash = crypto.createHash('sha256');
        const buffer = Buffer.alloc(1024 * 1024);
        let pos = 0;
        while (pos < before.size) {
            const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, before.size - pos), pos);
            assert.ok(n > 0);
            const bytes = buffer.subarray(0, n);
            hash.update(bytes); consume?.(bytes); pos += n;
        }
        assert.ok(same(opened, fs.fstatSync(fd)) && same(opened, fs.lstatSync(file), false));
        return Object.freeze({ filename: path.basename(file), bytes: pos, sha256: hash.digest('hex') });
    } finally { fs.closeSync(fd); }
}
export function telemetryIdentity(file: string): S3RecordingSync['telemetry'] {
    let rest: Buffer = Buffer.alloc(0);
    let first = 0n, last = 0n, count = 0, finished = false;
    let connectedToken: string | null = null, observedTelemetry = false;
    const row = (line: Buffer): void => {
        assert.ok(line.length <= MAX_LINE);
        const text = line.toString('utf8').trim();
        if (!text) return;
        assert.ok(!finished && count < S3_MAX_TELEMETRY_EVENTS, 'Event limit or data after finish.');
        const r = obj(JSON.parse(text));
        const time = decimal(r.localElapsedNs);
        assert.ok(typeof r.kind === 'string' && r.generation === 1);
        if (count === 0) {
            assert.equal(r.kind, 'recordingStarted');
            assert.equal(r.format, 'StageS1-compatible-telemetry');
            first = time;
        } else {
            assert.ok(time >= last && r.kind !== 'recordingStarted');
        }
        assert.ok(time - first <= MAX_TIME);
        if (r.kind === 'finished') {
            assert.equal(r.recordsBeforeFinish, count);
            finished = true;
        } else if (r.kind === 'connected') {
            connectedToken = typeof r.deviceToken === 'string' && r.deviceToken.length > 0 &&
                r.deviceToken.length <= 4096 ? r.deviceToken : null;
        } else if (connectedToken !== null && r.deviceToken === connectedToken &&
            (r.kind === 'beatInfo' || r.kind === 'stateMap')) {
            observedTelemetry = true;
        }
        last = time; count++;
    };
    const identity = hashFile(file, MAX_TELEMETRY, b => {
        const chunk = Buffer.concat([rest, b]);
        let begin = 0;
        for (; ;) {
            const end = chunk.indexOf(10, begin);
            if (end < 0) break;
            row(chunk.subarray(begin, end)); begin = end + 1;
        }
        rest = Buffer.from(chunk.subarray(begin));
        assert.ok(rest.length <= MAX_LINE);
    });
    // Preserve legacy support for a fully valid finish without a final LF.
    // Interrupted sessions must end on an actual newline boundary. Never
    // discard a malformed tail, synthesize a finish or extend the duration.
    const newlineTerminated = rest.length === 0;
    if (rest.length) row(rest);
    assert.ok(count >= 2 && last > first, 'Nonzero telemetry required.');
    if (!finished) {
        assert.ok(newlineTerminated && first === 0n && observedTelemetry,
            'Interrupted recording must end on a complete line and contain connected telemetry.');
        return Object.freeze({ ...identity, durationNs: (last - first).toString(), events: count,
            completion: 'interrupted' as const });
    }
    return Object.freeze({ ...identity, durationNs: (last - first).toString(), events: count });
}
function verifyOverlap(t: S3RecordingSync['telemetry'], wav: S3WavFormat, c: S3SyncCalibration): void {
    const audioEnd = BigInt(wav.sampleFrames) * BILLION / BigInt(wav.sampleRate);
    const start = audioToTelemetryNs(0n, c);
    const end = audioToTelemetryNs(audioEnd, c);
    assert.ok(start < BigInt(t.durationNs) && end > 0n && end > start, 'Audio and telemetry do not overlap.');
}
function build(root: string, recording: string, c: S3SyncCalibration, choice?: string): S3RecordingSync {
    const calibration = validateCalibration(c);
    const selected = discoverS3RecordingWav(root, recording, choice);
    assert.ok(selected.status === 'available' && selected.selectedPath !== null && selected.selected !== null,
        selected.reason ?? 'No admitted WAV.');
    const wavPath = selected.selectedPath;
    const before = fs.lstatSync(wavPath);
    const validation = inspectS3WavFile(wavPath, selected.selected.bytes);
    assert.ok(validation.status === 'available' && validation.format !== null);
    const format = validation.format;
    const audio = hashFile(wavPath, MAX_WAV);
    assert.ok(same(before, fs.lstatSync(wavPath)) && audio.bytes === format.fileBytes);
    const telemetry = telemetryIdentity(recording);
    // R1B: only an explicit manual offset is supported for an unfinalized
    // prefix. No inferred end-of-set marker or automatic calibration method.
    assert.ok(telemetry.completion !== 'interrupted' || calibration.method === 'manual_offset',
        'Interrupted recording requires a manual offset.');
    verifyOverlap(telemetry, format, calibration);
    return Object.freeze({
        format: 'StageS3-recording-sync', version: 1, telemetry,
        wav: Object.freeze({ ...audio, sampleRate: format.sampleRate, sampleFrames: format.sampleFrames }), calibration
    });
}

export function previewS3RecordingSync(
    root: string,
    recording: string,
    calibration: S3SyncCalibration,
    choice?: string
): S3RecordingSync {
    return build(root, recording, calibration, choice);
}
// Explicit creation only. Exclusive file creation prevents silently replacing
// a prior calibration. Future UI may add a separately approved recalibration.
export function saveS3RecordingSync(root: string, recording: string,
    calibration: S3SyncCalibration, choice?: string,
    expected?: Readonly<{
        sync: S3RecordingSync;
        beforeWrite: () => void;
    }>): S3RecordingSync {
    const sync = build(root, recording, calibration, choice);
    if (expected !== undefined) {
        assert.deepEqual(sync, expected.sync,
            'Recording identity or calibration changed since preview.');
        expected.beforeWrite();
    }
    const destination = path.join(path.dirname(recording), 'sync.json');
    assertS3CalibrationWriteClear(path.dirname(destination));
    const fd = fs.openSync(destination, 'wx', 0o600);
    try {
        fs.writeFileSync(fd, JSON.stringify(sync, null, 2) + '\n'); fs.fsyncSync(fd);
    } catch (error) {
        try { fs.closeSync(fd); } finally { try { fs.unlinkSync(destination); } catch { /* preserve refusal */ } }
        throw error;
    }
    fs.closeSync(fd);
    return sync;
}
function unavailable(status: Exclude<S3SyncReadResult['status'], 'available'>, reason: string): S3SyncReadResult {
    return Object.freeze({ status, reason, sync: null });
}
export function readS3RecordingSync(root: string, recording: string, choice?: string): S3SyncReadResult {
    try {
        const candidate = discoverS3RecordingWav(root, recording, choice);
        if (candidate.status !== 'available') return unavailable(candidate.status, candidate.reason ?? 'wav_unavailable');
        const file = path.join(path.dirname(recording), 'sync.json');
        let stat: fs.Stats;
        try { stat = fs.lstatSync(file); }
        catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return unavailable('missing', 'no_calibration'); throw e; }
        assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 && stat.size <= MAX_SYNC);
        const fd = fs.openSync(file, 'r');
        let text: string;
        try {
            const opened=fs.fstatSync(fd);
            assert.ok(same(stat, opened, false));
            const b = Buffer.alloc(stat.size);
            let pos = 0;
            while (pos < b.length) { const n = fs.readSync(fd, b, pos, b.length - pos, pos); assert.ok(n > 0); pos += n; }
            assert.ok(same(opened, fs.fstatSync(fd)) && same(opened, fs.lstatSync(file), false));
            text = b.toString('utf8');
        } finally { fs.closeSync(fd); }
        const raw = obj(JSON.parse(text));
        assert.equal(raw.format, 'StageS3-recording-sync'); assert.equal(raw.version, 1);
        // Rebuild from actual selected bytes. Reject any stale/tampered identity,
        // sample count or duration; do not trust stored filenames as paths.
        const expected = build(root, recording, validateCalibration(raw.calibration), choice);
        assert.deepEqual(raw, expected);
        return Object.freeze({ status: 'available', reason: null, sync: expected });
    } catch { return unavailable('refused', 'sync_binding_or_validation_failed'); }
}

function test(): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-sync-'));
    const name = 'StageS3-2001-02-03T04-05-06-007Z-ab0001';
    const dir = path.join(root, name), recording = path.join(dir, name + '.jsonl');
    const audio = path.join(dir, 'Original Denon recording.WAV');
    const syncPath = path.join(dir, 'sync.json');
    const calibration: S3SyncCalibration = { method: 'manual_offset', offsetNs: '2770000000', rateCorrectionPpb: 0 };
    const drift: S3SyncCalibration = { method: 'manual_two_point', offsetNs: '-500000000', rateCorrectionPpb: 100000 };
    try {
        fs.mkdirSync(dir);
        const events = [
            { kind: 'recordingStarted', generation: 1, format: 'StageS1-compatible-telemetry', localElapsedNs: '0' },
            { kind: 'finished', generation: 1, recordsBeforeFinish: 1, localElapsedNs: '10000000000' }
        ];
        const telemetry = events.map(e => JSON.stringify(e)).join('\n') + '\n';
        fs.writeFileSync(recording, telemetry);
        const pcm = Buffer.alloc(44 + 8000 * 2 * 10);
        pcm.write('RIFF', 0); pcm.writeUInt32LE(pcm.length - 8, 4); pcm.write('WAVEfmt ', 8);
        pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22);
        pcm.writeUInt32LE(8000, 24); pcm.writeUInt32LE(16000, 28); pcm.writeUInt16LE(2, 32);
        pcm.writeUInt16LE(16, 34); pcm.write('data', 36); pcm.writeUInt32LE(pcm.length - 44, 40);
        assert.equal(readS3RecordingSync(root, recording).status, 'missing');
        fs.writeFileSync(audio, pcm);
        assert.equal(readS3RecordingSync(root, recording).reason, 'no_calibration');
        assert.equal(audioToTelemetryNs(30n * BILLION, calibration), 32_770_000_000n);
        assert.equal(telemetryToAudioNs(32_770_000_000n, calibration), 30n * BILLION);
        assert.equal(audioToTelemetryNs(0n, drift), -500_000_000n);
        assert.equal(audioToTelemetryNs(10n * BILLION, drift), 9_501_000_000n);
        assert.equal(telemetryToAudioNs(9_501_000_000n, drift), 10n * BILLION);
        assert.throws(() => saveS3RecordingSync(root, recording, { ...calibration, offsetNs: '11000000000' }));
        assert.throws(() => saveS3RecordingSync(root, recording, { ...calibration, rateCorrectionPpb: 1 }));
        const saved = saveS3RecordingSync(root, recording, calibration);
        assert.equal(saved.wav.filename, path.basename(audio));
        assert.deepEqual(readS3RecordingSync(root, recording).sync, saved);
        assert.throws(() => saveS3RecordingSync(root, recording, drift));
        console.log('F9C8C2 portable sync binding, signed offset and drift mapping: PASS');
        const altered = Buffer.from(pcm); altered[45] = 1; fs.writeFileSync(audio, altered);
        assert.equal(readS3RecordingSync(root, recording).status, 'refused');
        fs.writeFileSync(audio, pcm); fs.appendFileSync(recording, '\n');
        assert.equal(readS3RecordingSync(root, recording).status, 'refused');
        fs.writeFileSync(recording, telemetry);
        fs.writeFileSync(path.join(dir, 'Other.wav'), pcm);
        assert.equal(readS3RecordingSync(root, recording).status, 'ambiguous');
        assert.equal(readS3RecordingSync(root, recording, path.basename(audio)).status, 'available');
        assert.equal(readS3RecordingSync(root, recording, 'Other.wav').status, 'refused');
        fs.unlinkSync(path.join(dir, 'Other.wav'));
        fs.writeFileSync(syncPath, JSON.stringify({ ...saved, wav: { ...saved.wav, sampleFrames: 1 } }));
        assert.equal(readS3RecordingSync(root, recording).status, 'refused');
        fs.unlinkSync(syncPath); fs.writeFileSync(recording, telemetry.split('\n')[0] + '\n');
        assert.throws(() => saveS3RecordingSync(root, recording, calibration));
        console.log('F9C8C2 changed files, ambiguity, overwrite and startup-only recording refusal: PASS (hardware NONE)');

        // R1B: a real clean prefix with no finish marker, and WAV extending
        // beyond telemetry. Calibration must not invent the lost interval.
        const prefixRows: Obj[] = [events[0],
            { kind: 'connected', generation: 1, deviceToken: 'fixture', localElapsedNs: '100' },
            { kind: 'beatInfo', generation: 1, deviceToken: 'fixture', deck: 'A',
                beat: 1, bpm: 128, samplesRaw: 44100, verifiedLive: true, localElapsedNs: '4000000000' }];
        const encode = (rows: readonly Obj[]): string => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
        const prefix = encode(prefixRows);
        fs.writeFileSync(recording, prefix);
        const manual: S3SyncCalibration = { method: 'manual_offset', offsetNs: '0', rateCorrectionPpb: 0 };
        const recovered = previewS3RecordingSync(root, recording, manual);
        assert.equal(recovered.telemetry.completion, 'interrupted');
        assert.equal(recovered.telemetry.durationNs, '4000000000');
        assert.equal(recovered.telemetry.events, 3);
        assert.equal(recovered.telemetry.bytes, Buffer.byteLength(prefix));
        assert.equal(recovered.telemetry.sha256, crypto.createHash('sha256').update(prefix).digest('hex'));
        assert.equal(recovered.wav.sampleFrames, 80000);
        assert.throws(() => previewS3RecordingSync(root, recording, drift));
        assert.throws(() => previewS3RecordingSync(root, recording, { ...manual, offsetNs: '4000000000' }));
        assert.deepEqual(saveS3RecordingSync(root, recording, manual), recovered);
        assert.deepEqual(readS3RecordingSync(root, recording).sync, recovered);
        assert.equal(fs.readFileSync(recording, 'utf8'), prefix);
        assert.deepEqual(fs.readFileSync(audio), pcm);
        assert.throws(() => saveS3RecordingSync(root, recording, manual));
        // A changed prefix or false completion claim cannot reuse calibration.
        fs.appendFileSync(recording, '\n');
        assert.equal(readS3RecordingSync(root, recording).status, 'refused');
        fs.writeFileSync(recording, prefix);
        const { completion: _completion, ...withoutCompletion } = recovered.telemetry;
        fs.writeFileSync(syncPath, JSON.stringify({ ...recovered, telemetry: withoutCompletion }));
        assert.equal(readS3RecordingSync(root, recording).status, 'refused');
        fs.unlinkSync(syncPath);
        console.log('R1B clean interrupted prefix, actual duration, manual sync and immutable input binding: PASS');
        for (const invalid of [prefix.trimEnd(), prefix + '{bad', prefix + '{bad}\n',
            encode(prefixRows.slice(0, 2)),
            encode([prefixRows[0], prefixRows[1], { ...prefixRows[2], deviceToken: 'foreign' }]),
            encode([prefixRows[0], prefixRows[1], { ...prefixRows[2], localElapsedNs: '1' }]),
            encode([prefixRows[0], prefixRows[1], { ...prefixRows[2], generation: 2 }]),
            encode([...prefixRows, { kind: 'finished', generation: 1, localElapsedNs: '5000000000', recordsBeforeFinish: 2 }]),
            encode([...prefixRows, { kind: 'finished', generation: 1, localElapsedNs: '5000000000', recordsBeforeFinish: 3 }, prefixRows[2]])]) {
            fs.writeFileSync(recording, invalid);
            assert.throws(() => previewS3RecordingSync(root, recording, manual));
            assert.equal(fs.existsSync(syncPath), false);
        }
        fs.writeFileSync(recording, telemetry.trimEnd());
        const complete = previewS3RecordingSync(root, recording, manual);
        assert.equal('completion' in complete.telemetry, false);
        console.log('R1B truncated, malformed, unordered, foreign-only and invalid finish refusal; legacy compatibility: PASS (hardware NONE)');
        // The short PCM fixture overlaps the start of a six-hour telemetry
        // recording. A sync must preserve the actual independent durations.
        for (const completed of [true, false]) {
            const sixHourRows = [...prefixRows.slice(0, 2),
                { ...prefixRows[2], localElapsedNs: MAX_TIME.toString() }];
            const rows = completed ? [...sixHourRows, { kind: 'finished', generation: 1,
                localElapsedNs: MAX_TIME.toString(), recordsBeforeFinish: sixHourRows.length }] : sixHourRows;
            fs.writeFileSync(recording, encode(rows));
            const long = previewS3RecordingSync(root, recording, manual);
            assert.equal(long.telemetry.durationNs, MAX_TIME.toString());
            assert.equal(long.telemetry.completion, completed ? undefined : 'interrupted');
            assert.equal(long.wav.sampleFrames, 80000);
            fs.writeFileSync(recording, encode([...rows.slice(0, -1),
                { ...rows[rows.length - 1], localElapsedNs: (MAX_TIME + 1n).toString() }]));
            assert.throws(() => previewS3RecordingSync(root, recording, manual));
        }
        assert.equal(audioToTelemetryNs(0n, { ...manual, offsetNs: MAX_TIME.toString() }), MAX_TIME);
        assert.throws(() => audioToTelemetryNs(0n, { ...manual, offsetNs: (MAX_TIME + 1n).toString() }));
        console.log('R4B2A six-hour sync, interrupted prefix and duration boundary: PASS (hardware NONE)');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
if (require.main === module) {
    try { test(); }
    catch (error) { console.error('F9C8C2 sync contract FAILED:', error); process.exitCode = 1; }
}
