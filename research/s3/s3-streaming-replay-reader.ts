import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { StageS2RecordedReplay } from '../s2/s2-recorded-replay';
import type { ReplayObservation } from '../s2/s2-recorded-replay';
import { S3_MAX_TELEMETRY_BYTES, S3_MAX_TELEMETRY_EVENTS, S3_MAX_RECORDING_DURATION_NS,
    S3_TELEMETRY_SIZE_ERROR, isS3TelemetrySizeSupported } from './s3-recording-capacity';

// R3B: bounded, synchronous sequential scan. No retained event array, no
// reducer, checkpoint, persistent index, hardware or recording writes.
// The consumer owns any state it chooses to retain. A failed scan returns
// no summary; callers must discard any partial derived state on failure.
// R4A: adopt shared large-recording limits without growing read buffers.
export const S3_REPLAY_SCAN_MAX_BYTES = S3_MAX_TELEMETRY_BYTES;
export const S3_REPLAY_SCAN_MAX_LINE_BYTES = 256 * 1024;
const CHUNK_BYTES = 64 * 1024;

export type S3StreamingReplayObservation = Readonly<ReplayObservation & {
    // Byte positions in the ORIGINAL file, including a possible CRLF.
    // endOffset is exclusive; includes LF if the line has one.
    startOffset: number;
    endOffset: number;
}>;
export type S3StreamingReplaySummary = Readonly<{
    fileBytes: number;
    sha256: string;
    eventCount: number;
    firstRecordedElapsedNs: bigint;
    durationNs: bigint;
    hasFinalFinishMarker: boolean;
}>;

function sameFile(a: fs.BigIntStats, b: fs.BigIntStats, checkTimes=true): boolean {
    return a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino &&
        a.mode === b.mode && a.size === b.size && (checkTimes ? a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs : true);
}

// Preserve S2's order, physical line numbers, time rebasing, blank-line
// skipping, equal timestamps and acceptance of a complete final line without LF.
// Safety admission is deliberately stronger: refuse invalid UTF-8, symbolic
// links, oversized physical lines, and files that change during the scan.
export function scanS3ReplayRecording(filePath: string,
    consume: (observation: S3StreamingReplayObservation) => void = () => {}): S3StreamingReplaySummary {
    const file = path.resolve(filePath);
    const initial = fs.lstatSync(file, { bigint: true });
    assert.ok(initial.isFile() && !initial.isSymbolicLink() &&
        isS3TelemetrySizeSupported(initial.size), S3_TELEMETRY_SIZE_ERROR);
    const fd = fs.openSync(file, 'r');
    try {
        const opened = fs.fstatSync(fd, { bigint: true });
        assert.ok(sameFile(initial, opened, false) && sameFile(opened, fs.lstatSync(file, { bigint: true }), false),
            'Recording changed during open.');
        const size = Number(opened.size);
        const hash = createHash('sha256');
        const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
        const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
        const scratch = Buffer.allocUnsafe(S3_REPLAY_SCAN_MAX_LINE_BYTES);
        let pos = 0, pending = 0, startOffset = 0, lineNumber = 0, eventCount = 0;
        let first: bigint | null = null, previous: bigint | null = null;
        let lastKind: string | null = null;
        const emit = (bytes: Buffer, endOffset: number): void => {
            lineNumber++;
            let text: string;
            try { text = decoder.decode(bytes).trim(); }
            catch { throw new Error(`Invalid UTF-8 at line ${lineNumber}`); }
            const start = startOffset;
            startOffset = endOffset;
            if (text.length === 0) return;
            let parsed: unknown;
            try { parsed = JSON.parse(text); }
            catch { throw new Error(`Invalid JSON at line ${lineNumber}`); }
            if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
                throw new Error(`Invalid record at line ${lineNumber}`);
            const record = parsed as Record<string, unknown>;
            if (typeof record.kind !== 'string' || typeof record.localElapsedNs !== 'string' ||
                !/^\d+$/.test(record.localElapsedNs))
                throw new Error(`Missing or invalid replay fields at line ${lineNumber}`);
            const time = BigInt(record.localElapsedNs);
            if (previous !== null && time < previous)
                throw new Error(`Out-of-order timestamp at line ${lineNumber}`);
            if (first === null) first = time;
            assert.ok(time - first <= S3_MAX_RECORDING_DURATION_NS, 'Replay recording duration exceeds six hours.');
            assert.ok(eventCount < S3_MAX_TELEMETRY_EVENTS, 'Replay recording event limit.');
            // Update scanner bookkeeping before invoking user code, without
            // depending on consumer-owned mutation of the parsed record.
            previous = time;
            lastKind = record.kind;
            const order = eventCount++;
            consume({ order, lineNumber, recordedElapsedNs: time, virtualTimeNs: time - first,
                record, startOffset: start, endOffset });
        };
        const append = (part: Buffer): void => {
            assert.ok(pending + part.length <= S3_REPLAY_SCAN_MAX_LINE_BYTES,
                `Recording line limit at line ${lineNumber + 1}`);
            part.copy(scratch, pending);
            pending += part.length;
        };
        while (pos < size) {
            const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, size - pos), pos);
            assert.ok(n > 0, 'Recording truncated during scan.');
            const data = chunk.subarray(0, n);
            hash.update(data);
            let begin = 0;
            while (begin < n) {
                const lf = data.indexOf(10, begin);
                if (lf === -1) { append(data.subarray(begin)); break; }
                const part = data.subarray(begin, lf);
                if (pending === 0) {
                    emit(part, pos + lf + 1);
                } else {
                    append(part);
                    emit(scratch.subarray(0, pending), pos + lf + 1);
                    pending = 0;
                }
                begin = lf + 1;
            }
            pos += n;
        }
        if (pending > 0) emit(scratch.subarray(0, pending), size);
        assert.ok(sameFile(opened, fs.fstatSync(fd, { bigint: true })) &&
            sameFile(opened, fs.lstatSync(file, { bigint: true }), false), 'Recording changed during scan.');
        assert.ok(first !== null && previous !== null && eventCount > 0, 'Recording contains no events.');
        // No fabricated finish marker: this is file-level evidence, not proof
        // that calibration or stricter session validation will admit the file.
        return Object.freeze({ fileBytes: size, sha256: hash.digest('hex'), eventCount,
            firstRecordedElapsedNs: first, durationNs: previous - first, hasFinalFinishMarker: lastKind === 'finished' });
    } finally { fs.closeSync(fd); }
}

function selfTest(): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3-r3b-stream-'));
    const file = path.join(dir, 'recording.jsonl');
    const event = (kind: string, time: string, extra: Record<string, unknown> = {}) =>
        JSON.stringify({ kind, localElapsedNs: time, ...extra });
    try {
        const a = event('recordingStarted', '9000');
        // Put the first byte of a multibyte UTF-8 character at the last byte
        // of a read chunk. The scanner must decode only complete lines.
        const prefix = '\ufeff' + a + '\r\n \t\n';
        const empty = event('trackLoaded', '9000', { title: '' });
        const titleStart = Buffer.byteLength(prefix) + Buffer.byteLength(empty.slice(0, -2));
        const padding = CHUNK_BYTES - 1 - titleStart;
        assert.ok(padding > 0);
        const b = event('trackLoaded', '9000', { title: 'x'.repeat(padding) + '🎵\ufeffÜ' });
        const c = event('beatInfo', '10000', { raw: 'z'.repeat(CHUNK_BYTES * 2) });
        const finish = event('finished', '10000');
        const data = Buffer.from(prefix + b + '\r\n\n' + c + '\n' + finish + '\r\n \t\n');
        assert.equal(data[CHUNK_BYTES - 1], 0xf0);
        fs.writeFileSync(file, data);
        const old = new StageS2RecordedReplay(file);
        const expected: ReplayObservation[] = [];
        old.replayAll(o => expected.push(o));
        const scanned: ReplayObservation[] = [];
        const result = scanS3ReplayRecording(file, o => {
            const { startOffset, endOffset, ...row } = o;
            scanned.push(row);
            assert.deepEqual(JSON.parse(data.subarray(startOffset, endOffset).toString('utf8').trim()), row.record);
            assert.equal(data.subarray(0, startOffset).filter(x => x === 10).length + 1, row.lineNumber);
        });
        assert.deepEqual(scanned, expected);
        assert.deepEqual(scanned.map(o => o.lineNumber), [1, 3, 5, 6]);
        assert.equal(result.eventCount, old.eventCount);
        assert.equal(result.durationNs, old.durationNs);
        assert.equal(result.firstRecordedElapsedNs, 9000n);
        assert.equal(result.hasFinalFinishMarker, true);
        assert.equal(result.fileBytes, data.length);
        assert.equal(result.sha256, createHash('sha256').update(data).digest('hex'));
        assert.deepEqual(fs.readFileSync(file), data);
        console.log('R3B S2 event parity, physical byte offsets, CRLF and split UTF-8: PASS');

        for (const ending of ['', '\n', '\r\n', '\n \t']) {
            const interrupted = Buffer.from(a + '\n' + c + ending);
            fs.writeFileSync(file, interrupted);
            const rows: S3StreamingReplayObservation[] = [];
            const r = scanS3ReplayRecording(file, row => rows.push(row));
            assert.equal(r.eventCount, 2); assert.equal(r.hasFinalFinishMarker, false);
            assert.equal(r.durationNs, 1000n);
            assert.deepEqual(JSON.parse(interrupted.subarray(rows[1].startOffset, rows[1].endOffset).toString('utf8').trim()), rows[1].record);
        }
        fs.writeFileSync(file, a + '\n' + finish);
        assert.equal(scanS3ReplayRecording(file).hasFinalFinishMarker, true);
        const exact = event('fixture', '1', { raw: '' });
        const exactLine = event('fixture', '1', { raw: 'x'.repeat(S3_REPLAY_SCAN_MAX_LINE_BYTES - Buffer.byteLength(exact)) });
        assert.equal(Buffer.byteLength(exactLine), S3_REPLAY_SCAN_MAX_LINE_BYTES);
        fs.writeFileSync(file, exactLine + '\n');
        assert.equal(scanS3ReplayRecording(file).eventCount, 1);
        console.log('R3B interrupted and final unterminated line, exact line limit: PASS');

        const refuse = (input: string | Buffer, message: RegExp): void => {
            fs.writeFileSync(file, input);
            assert.throws(() => scanS3ReplayRecording(file), message);
        };
        refuse(' \n\t\n', /no events/);
        refuse(a + '\n{', /Invalid JSON at line 2/);
        refuse(a + '\n[]', /Invalid record at line 2/);
        refuse(a + '\n' + event('bad', '-1'), /Missing or invalid replay fields at line 2/);
        refuse(a + '\n' + event('bad', '8999'), /Out-of-order timestamp at line 2/);
        refuse(Buffer.concat([Buffer.from(a + '\n'), Buffer.from([0xff])]), /Invalid UTF-8 at line 2/);
        refuse(exactLine + ' ', /Recording line limit/);
        // Exercise the shared exact size predicate without allocating a
        // multi-GiB fixture during every routine regression run.
        assert.ok(!isS3TelemetrySizeSupported(BigInt(S3_REPLAY_SCAN_MAX_BYTES) + 1n));
        refuse('', /at most 2 GiB/);
        fs.writeFileSync(file, a + '\n' + c);
        assert.throws(() => scanS3ReplayRecording(file, () => { throw new Error('consumer failure'); }), /consumer failure/);
        assert.equal(scanS3ReplayRecording(file).eventCount, 2);
        fs.writeFileSync(file, a + '\n' + c);
        let changed = false;
        assert.throws(() => scanS3ReplayRecording(file, () => {
            if (!changed) { changed = true; fs.appendFileSync(file, '\n'); }
        }), /changed during scan/);
        assert.equal(scanS3ReplayRecording(file).eventCount, 2);
        console.log('R3B malformed input, size bounds, changed file and consumer failure: PASS (hardware NONE)');
        // Nonzero origin, exact duration boundary, equal timestamps and
        // interruption evidence remain valid at six hours.
        const last = 9000n + S3_MAX_RECORDING_DURATION_NS;
        fs.writeFileSync(file, a + '\n' + event('beatInfo', last.toString()) + '\n');
        const six = scanS3ReplayRecording(file);
        assert.equal(six.durationNs, S3_MAX_RECORDING_DURATION_NS);
        assert.equal(six.eventCount, 2);
        assert.equal(six.hasFinalFinishMarker, false);
        fs.appendFileSync(file, event('finished', last.toString()) + '\n');
        assert.equal(scanS3ReplayRecording(file).hasFinalFinishMarker, true);
        refuse(a + '\n' + event('finished', (last + 1n).toString()), /duration exceeds six hours/);
        console.log('R4A streaming six-hour boundary and over-duration refusal: PASS (hardware NONE)');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

if (require.main === module) {
    try {
        if (process.argv.length === 2) selfTest();
        else {
            assert.equal(process.argv.length, 3, 'Usage: <recording JSONL path>');
            const start = performance.now();
            const result = scanS3ReplayRecording(process.argv[2]);
            console.log(JSON.stringify({ ...result, firstRecordedElapsedNs: result.firstRecordedElapsedNs.toString(),
                durationNs: result.durationNs.toString(), durationSeconds: Number(result.durationNs) / 1e9,
                scanMs: performance.now() - start }, null, 2));
        }
    } catch (e) { console.error('R3B streaming replay scan failed:', e); process.exitCode = 1; }
}
