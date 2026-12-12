import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { TextDecoder } from 'node:util';
import { StageS2RecordedReplay } from '../s2/s2-recorded-replay';
import type { ReplayObservation } from '../s2/s2-recorded-replay';
import { scanS3ReplayRecording, S3_REPLAY_SCAN_MAX_LINE_BYTES }
    from './s3-streaming-replay-reader';
import type { S3StreamingReplayObservation, S3StreamingReplaySummary } from './s3-streaming-replay-reader';
import { S3_MAX_TELEMETRY_EVENTS, S3_TELEMETRY_SIZE_ERROR, isS3TelemetrySizeSupported } from './s3-recording-capacity';

// R3C: compact in-memory byte-offset index over the immutable original JSONL.
// No persistent index, reducer changes, hardware access or recording writes.
// R4A: shared byte and event capacity. Uint32 offsets remain sufficient.
export const S3_REPLAY_INDEX_MAX_EVENTS = S3_MAX_TELEMETRY_EVENTS;
const PAGE_EVENTS = 4096;
const WORDS_PER_EVENT = 3;
const PAGE_BYTES = PAGE_EVENTS * WORDS_PER_EVENT * Uint32Array.BYTES_PER_ELEMENT;
const READ_WINDOW_BYTES = 512 * 1024;
const UINT32_MAX = 0xffffffff;

type ReadObservation = (order: number) => S3StreamingReplayObservation;

function sameSnapshot(a: fs.BigIntStats, b: fs.BigIntStats, checkTimes=true): boolean {
    return a.isFile() && b.isFile() && !a.isSymbolicLink() && !b.isSymbolicLink() &&
        a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
        a.mode === b.mode && (!checkTimes || (a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs));
}
function snapshot(file: string): fs.BigIntStats {
    return fs.lstatSync(file, { bigint: true });
}
function uint32(value: number): boolean {
    return Number.isSafeInteger(value) && value >= 0 && value <= UINT32_MAX;
}

export class StageS3IndexedReplayRecording {
    private readonly file: string;
    private readonly admitted: fs.BigIntStats;
    private readonly pages: Uint32Array[] = [];
    // R3E2: one raw-byte window per index, reused across playback batches.
    // No parsed event objects or descriptor retained between batches.
    private readonly window = Buffer.allocUnsafe(READ_WINDOW_BYTES);
    private readonly decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    private windowStart = -1;
    private windowEnd = -1;
    private reading = false;
    private windowLoads = 0;
    private cacheHits = 0;
    private fileOpens = 0;
    public readonly summary: S3StreamingReplaySummary;

    // Optional consumer permits R3D to build reducer checkpoints during the
    // SAME validated scan. It must discard its partial state if this throws.
    public constructor(filePath: string,
        consume: (observation: S3StreamingReplayObservation) => void = () => {}) {
        this.file = path.resolve(filePath);
        this.admitted = snapshot(this.file);
        assert.ok(this.admitted.isFile() && !this.admitted.isSymbolicLink() &&
            isS3TelemetrySizeSupported(this.admitted.size), S3_TELEMETRY_SIZE_ERROR);
        let count = 0, previousEnd = 0, previousLine = 0;
        this.summary = scanS3ReplayRecording(this.file, o => {
            assert.ok(count < S3_REPLAY_INDEX_MAX_EVENTS, 'Replay index event limit.');
            assert.equal(o.order, count);
            const length = o.endOffset - o.startOffset;
            assert.ok(uint32(o.startOffset) && uint32(length) && uint32(o.lineNumber) &&
                o.startOffset >= previousEnd && o.lineNumber > previousLine &&
                length > 0 && length <= S3_REPLAY_SCAN_MAX_LINE_BYTES + 1 &&
                o.endOffset <= Number(this.admitted.size), 'Invalid replay index location.');
            const slot = count % PAGE_EVENTS;
            if (slot === 0) this.pages.push(new Uint32Array(PAGE_EVENTS * WORDS_PER_EVENT));
            const page = this.pages[this.pages.length - 1], at = slot * WORDS_PER_EVENT;
            page[at] = o.startOffset;
            page[at + 1] = length;
            page[at + 2] = o.lineNumber;
            count++;
            previousEnd = o.endOffset;
            previousLine = o.lineNumber;
            consume(o);
        });
        assert.equal(this.summary.eventCount, count);
        assert.equal(this.summary.fileBytes, Number(this.admitted.size));
        this.assertUnchanged();
    }

    public get eventCount(): number { return this.summary.eventCount; }
    // Allocated bytes, including spare slots in the final fixed-size page.
    public get indexBytes(): number { return this.pages.length * PAGE_BYTES; }
    public get durationNs(): bigint { return this.summary.durationNs; }
    public get hasFinalFinishMarker(): boolean { return this.summary.hasFinalFinishMarker; }

    public get cacheDiagnostics(): Readonly<{ windowBytes: number; windowLoads: number; cacheHits: number; fileOpens: number }> {
        return Object.freeze({ windowBytes: this.window.length, windowLoads: this.windowLoads,
            cacheHits: this.cacheHits, fileOpens: this.fileOpens });
    }

    private invalidateWindow(): void {
        this.windowStart = -1;
        this.windowEnd = -1;
    }

    public assertUnchanged(): void {
        try {
            assert.ok(sameSnapshot(this.admitted, snapshot(this.file)), 'Indexed recording changed.');
        } catch (error) {
            this.invalidateWindow();
            throw error;
        }
    }

    // Read a batch from the reused window; open a verified descriptor only
    // when the requested bytes are absent. Cache hits still require before
    // and after path snapshot checks, even when no descriptor was opened.
    // No descriptor remains open after the callback, including on exceptions.
    // Accessor is synchronous and cannot escape the callback. Like the scan,
    // callers must discard partial derived state if this operation throws.
    // Stat identity/size/time checks are not a cryptographic per-read proof;
    // the SHA-256 in summary describes the exact initial validated scan.
    public withReader<T>(consume: (read: ReadObservation) => T): T {
        assert.ok(!this.reading, 'Nested replay reader scope is not supported.');
        this.reading = true;
        let fd: number | null = null;
        let openedSnapshot:fs.BigIntStats|null=null;
        let active = true;
        let readFailed = false;
        try {
            this.assertUnchanged();
            const open = (): number => {
                if (fd === null) {
                    fd = fs.openSync(this.file, 'r');
                    this.fileOpens++;
                    const opened = fs.fstatSync(fd, { bigint: true });
                    assert.ok(sameSnapshot(this.admitted, opened, false), 'Indexed recording changed during open.');
                    openedSnapshot=opened;
                }
                return fd;
            };
            const readOne: ReadObservation = order => {
                assert.ok(active, 'Replay reader scope has ended.');
                assert.ok(Number.isSafeInteger(order) && order >= 0 && order < this.eventCount,
                    'Replay event index outside recording.');
                const page = this.pages[Math.floor(order / PAGE_EVENTS)];
                const at = (order % PAGE_EVENTS) * WORDS_PER_EVENT;
                const startOffset = page[at], length = page[at + 1], lineNumber = page[at + 2];
                const endOffset = startOffset + length;
                if (startOffset < this.windowStart || endOffset > this.windowEnd) {
                    // Do not publish partially refilled bytes if a read fails.
                    this.invalidateWindow();
                    const descriptor = open();
                    const target = Math.min(this.window.length, this.summary.fileBytes - startOffset);
                    let pos = 0;
                    while (pos < target) {
                        const n = fs.readSync(descriptor, this.window, pos, target - pos, startOffset + pos);
                        assert.ok(n > 0, 'Indexed recording truncated during read.');
                        pos += n;
                    }
                    this.windowStart = startOffset;
                    this.windowEnd = startOffset + target;
                    this.windowLoads++;
                } else this.cacheHits++;
                assert.ok(endOffset <= this.windowEnd, 'Indexed event exceeds read window.');
                const bytes = this.window.subarray(startOffset - this.windowStart, endOffset - this.windowStart);
                const lf = bytes.indexOf(10);
                assert.ok(lf === bytes.length - 1 || (lf === -1 && endOffset === this.summary.fileBytes),
                    'Indexed event line boundary changed.');
                const parsed: unknown = JSON.parse(this.decoder.decode(bytes).trim());
                assert.ok(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed),
                    'Invalid indexed replay record.');
                const record = parsed as Record<string, unknown>;
                assert.ok(typeof record.kind === 'string' && typeof record.localElapsedNs === 'string' &&
                    /^\d+$/.test(record.localElapsedNs), 'Invalid indexed replay fields.');
                const time = BigInt(record.localElapsedNs);
                const virtualTimeNs = time - this.summary.firstRecordedElapsedNs;
                assert.ok(virtualTimeNs >= 0n && virtualTimeNs <= this.durationNs, 'Indexed replay timestamp outside recording.');
                return { order, lineNumber, recordedElapsedNs: time, virtualTimeNs, record, startOffset, endOffset };
            };
            const read: ReadObservation = order => {
                assert.ok(active, 'Replay reader scope has ended.');
                assert.ok(!readFailed, 'Replay reader batch already failed.');
                try { return readOne(order); }
                catch (error) {
                    readFailed = true;
                    this.invalidateWindow();
                    throw error;
                }
            };
            const result = consume(read);
            active = false;
            assert.ok(!readFailed, 'Replay reader batch failed.');
            if (fd !== null) {
                assert.ok(openedSnapshot&&sameSnapshot(openedSnapshot, fs.fstatSync(fd, { bigint: true })), 'Indexed recording changed during read.');
            }
            this.assertUnchanged();
            return result;
        } catch (error) {
            this.invalidateWindow();
            throw error;
        } finally {
            active = false;
            this.reading = false;
            if (fd !== null) {
                try { fs.closeSync(fd); }
                catch (error) { this.invalidateWindow(); throw error; }
            }
        }
    }

    public readAt(order: number): S3StreamingReplayObservation {
        return this.withReader(read => read(order));
    }
}

function selfTest(): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3-r3c-index-'));
    const file = path.join(dir, 'recording.jsonl');
    const event = (i: number, kind = 'stateMap', extra: Record<string, unknown> = {}) =>
        JSON.stringify({ kind, localElapsedNs: String(9000 + Math.floor(i / 3)), generation: 1, ...extra });
    const strip = (o: S3StreamingReplayObservation): ReplayObservation => {
        const { startOffset, endOffset, ...row } = o;
        assert.ok(endOffset > startOffset);
        return row;
    };
    try {
        const lines = ['\ufeff' + event(0, 'recordingStarted'), ' \t'];
        for (let i = 1; i < PAGE_EVENTS + 7; i++) {
            lines.push(event(i, 'stateMap', { raw: i === 10 ? 'x'.repeat(S3_REPLAY_SCAN_MAX_LINE_BYTES - 150) + '🎵' : `Deck ${i} — Ü` }));
            if (i % 97 === 0) lines.push('', '\t ');
        }
        lines.push(event(PAGE_EVENTS + 7, 'finished'));
        const data = Buffer.from(lines.join('\r\n')); // final valid line lacks LF
        fs.writeFileSync(file, data);
        const eager = new StageS2RecordedReplay(file), expected: ReplayObservation[] = [];
        eager.replayAll(o => expected.push(o));
        let seen = 0;
        const index = new StageS3IndexedReplayRecording(file, o => assert.deepEqual(strip(o), expected[seen++]));
        assert.equal(seen, expected.length);
        assert.equal(index.eventCount, eager.eventCount);
        assert.equal(index.durationNs, eager.durationNs);
        assert.equal(index.summary.firstRecordedElapsedNs, 9000n);
        assert.equal(index.hasFinalFinishMarker, true);
        assert.equal(index.indexBytes, 2 * PAGE_BYTES);
        index.withReader(read => {
            for (let i = 0; i < expected.length; i++) {
                const row = read(i);
                assert.deepEqual(strip(row), expected[i]);
                assert.deepEqual(JSON.parse(data.subarray(row.startOffset, row.endOffset).toString('utf8').trim()), row.record);
            }
            for (const i of [expected.length - 1, PAGE_EVENTS - 1, PAGE_EVENTS, 10, 0, 11, 0])
                assert.deepEqual(strip(read(i)), expected[i]);
        });
        assert.deepEqual(fs.readFileSync(file), data);
        console.log('R3C indexed event parity, page boundaries, forward and backward reads: PASS');

        let escaped: ReadObservation | null = null;
        index.withReader(read => { escaped = read; });
        assert.throws(() => escaped!(0), /scope has ended/);
        for (const bad of [-1, 0.5, NaN, index.eventCount]) assert.throws(() => index.readAt(bad), /outside recording/);
        assert.throws(() => index.withReader(() => { throw new Error('consumer failure'); }), /consumer failure/);
        const row = index.readAt(1);
        (row.record as Record<string, unknown>).kind = 'mutated';
        assert.deepEqual(strip(index.readAt(1)), expected[1]);
        assert.deepEqual(strip(index.readAt(0)), expected[0]);
        fs.writeFileSync(file, event(0, 'recordingStarted') + '\n' + event(3, 'beatInfo') + '\n');
        assert.throws(() => index.readAt(0), /changed/);
        const interrupted = new StageS3IndexedReplayRecording(file);
        assert.equal(interrupted.hasFinalFinishMarker, false);
        assert.equal(interrupted.durationNs, 1n);
        assert.throws(() => interrupted.withReader(read => {
            read(0); fs.appendFileSync(file, '\n'); read(1);
        }), /changed/);
        assert.throws(() => interrupted.readAt(0), /changed/);
        fs.writeFileSync(file, event(0) + '\n{');
        assert.throws(() => new StageS3IndexedReplayRecording(file), /Invalid JSON/);
        fs.writeFileSync(file, event(0));
        assert.throws(() => new StageS3IndexedReplayRecording(file, () => { throw new Error('index consumer failure'); }), /index consumer failure/);
        assert.equal(new StageS3IndexedReplayRecording(file).eventCount, 1);
        console.log('R3C accessor lifetime, independent records, interrupted input and stale index refusal: PASS (hardware NONE)');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function cacheTests(): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3-r3e2-cache-'));
    const file = path.join(dir, 'recording.jsonl');
    try {
        const rows = Array.from({ length: 40 }, (_, i) => JSON.stringify({
            kind: 'fixture', localElapsedNs: String(i), raw: 'x'.repeat(32768), title: `Track ${i} 🎵`
        }));
        const original = rows.join('\n') + '\n';
        fs.writeFileSync(file, original);
        const index = new StageS3IndexedReplayRecording(file);
        assert.equal(index.cacheDiagnostics.windowBytes, READ_WINDOW_BYTES);
        assert.equal(index.cacheDiagnostics.fileOpens, 0);
        assert.equal(index.readAt(0).record.title, 'Track 0 🎵');
        const first = index.cacheDiagnostics;
        assert.equal(first.windowLoads, 1); assert.equal(first.fileOpens, 1);
        for (let i = 1; i < 10; i++) assert.deepEqual(index.readAt(i).record, JSON.parse(rows[i]));
        assert.equal(index.cacheDiagnostics.windowLoads, first.windowLoads);
        assert.equal(index.cacheDiagnostics.fileOpens, first.fileOpens);
        assert.equal(index.cacheDiagnostics.cacheHits, first.cacheHits + 9);
        index.withReader(read => {
            assert.deepEqual(read(20).record, JSON.parse(rows[20]));
            assert.deepEqual(read(21).record, JSON.parse(rows[21]));
            assert.deepEqual(read(39).record, JSON.parse(rows[39]));
        });
        assert.equal(index.cacheDiagnostics.fileOpens, first.fileOpens + 1);
        assert.equal(index.cacheDiagnostics.windowLoads, first.windowLoads + 2);
        assert.deepEqual(index.readAt(0).record, JSON.parse(rows[0]));
        assert.equal(index.cacheDiagnostics.fileOpens, first.fileOpens + 2);
        assert.throws(() => index.withReader(() => index.readAt(0)), /Nested replay reader/);
        const opens = index.cacheDiagnostics.fileOpens;
        assert.deepEqual(index.readAt(0).record, JSON.parse(rows[0]));
        assert.equal(index.cacheDiagnostics.fileOpens, opens + 1); // failed batch discarded cache
        assert.throws(() => index.withReader(read => {
            try { read(-1); } catch { /* a swallowed read failure must still refuse the batch */ }
        }), /batch failed/);
        assert.deepEqual(index.readAt(0).record, JSON.parse(rows[0]));
        console.log('R3E2 cross-batch cache hits, bounded refills, backward reads and failed-batch isolation: PASS');

        const warm = index.cacheDiagnostics.fileOpens;
        assert.throws(() => index.withReader(read => {
            assert.deepEqual(read(0).record, JSON.parse(rows[0]));
            fs.appendFileSync(file, '\n');
            assert.deepEqual(read(1).record, JSON.parse(rows[1]));
        }), /changed/);
        assert.equal(index.cacheDiagnostics.fileOpens, warm); // cached-only batch detected change
        assert.throws(() => index.readAt(0), /changed/);
        const fresh = new StageS3IndexedReplayRecording(file);
        assert.deepEqual(fresh.readAt(1).record, JSON.parse(rows[1]));
        // Change a byte without changing file length; ensure the metadata
        // change is observable even on filesystems with coarse timestamps.
        fs.writeFileSync(file, (original + '\n').replace('Track 1 🎵', 'Track X 🎵'));
        const old = new Date(Date.now() - 60_000);
        fs.utimesSync(file, old, old);
        assert.throws(() => fresh.readAt(1), /changed/);
        assert.deepEqual(new StageS3IndexedReplayRecording(file).readAt(1).record.title, 'Track X 🎵');
        console.log('R3E2 warm-cache mutation refusal and independent reload: PASS (hardware NONE)');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function memoryMiB(): { rss: number; heapUsed: number; external: number; arrayBuffers: number } {
    const m = process.memoryUsage(), mib = (v: number) => +(v / 1048576).toFixed(2);
    return { rss: mib(m.rss), heapUsed: mib(m.heapUsed), external: mib(m.external), arrayBuffers: mib(m.arrayBuffers) };
}

if (require.main === module) {
    try {
        if (process.argv.length === 2) { selfTest(); cacheTests(); }
        else {
            assert.equal(process.argv.length, 3, 'Usage: <recording JSONL path>');
            global.gc?.();
            const beforeMiB = memoryMiB(), start = performance.now();
            const index = new StageS3IndexedReplayRecording(process.argv[2]);
            const buildMs = performance.now() - start;
            global.gc?.();
            const afterMiB = memoryMiB();
            const samples = [0, 25, 75, 10, 100, 50, 0].map(percent => {
                const order = Math.floor((index.eventCount - 1) * percent / 100);
                const startRead = performance.now(), row = index.readAt(order);
                return { percent, order, lineNumber: row.lineNumber, offset: row.startOffset,
                    kind: row.record.kind, virtualTimeNs: row.virtualTimeNs.toString(), readMs: +(performance.now() - startRead).toFixed(3) };
            });
            console.log(JSON.stringify({ ...index.summary,
                firstRecordedElapsedNs: index.summary.firstRecordedElapsedNs.toString(), durationNs: index.durationNs.toString(),
                durationSeconds: Number(index.durationNs) / 1e9, indexBytes: index.indexBytes, buildMs, beforeMiB, afterMiB,
                peakRssMiB: process.resourceUsage().maxRSS / 1024, cacheDiagnostics: index.cacheDiagnostics, samples }, null, 2));
        }
    } catch (e) { console.error('R3C indexed replay recording failed:', e); process.exitCode = 1; }
}
