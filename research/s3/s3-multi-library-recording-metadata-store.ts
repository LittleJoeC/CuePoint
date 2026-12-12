import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { StageS3LiveEventRecorder } from './s3-live-event-recorder';
import {
    MAX_S3_MULTI_LIBRARY_METADATA_BYTES, serializeS3MultiLibraryRecordingMetadata,
    parseS3MultiLibraryRecordingMetadata
} from './s3-multi-library-recording-metadata';
import type { S3MultiLibraryRecordingMetadata, S3MultiLibraryRecordingBinding } from './s3-multi-library-recording-metadata';
import type { S3PreparedRecordingLibraries } from './s3-recording-library-metadata-acquisition';
import type { S3LibraryHandle } from './s3-multi-library-manager';
import type { S3SdDisplayPadEntry } from './s3-sd-display-types';
import { S3_MAX_TELEMETRY_BYTES } from './s3-recording-capacity';

// F10D2B: local v2 companion persistence and independent read-back validation.
// No live connection, Engine DB writes, clock changes, artwork or v1 changes.
// The caller owns the recorder and must supply the exact prepared catalog's
// current-inventory predicate. A digest binds bytes, not hardware authenticity.
const NAME = /^StageS3-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{6}\.jsonl$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
const REASON = /^[a-z0-9_]{1,128}$/;
const MAX_EVENT = 256 * 1024;
const MAX_TELEMETRY = S3_MAX_TELEMETRY_BYTES; const PREFIX = 3 * MAX_EVENT;
const META_LIMIT = MAX_S3_MULTI_LIBRARY_METADATA_BYTES;
type Prepared = Extract<S3PreparedRecordingLibraries, { status: 'ready' }>;
type Obj = Record<string, unknown>;
export type S3MultiLibraryRecordingReceipt = Readonly<
    {
        version: 2; status: 'saved'; filename: string; sha256: string; bytes: number;
        reason: null; librarySessionId: string
    } |
    {
        version: 2; status: 'missing' | 'refused'; filename: null; sha256: null; bytes: 0;
        reason: string; librarySessionId: null
    }
>;
export type S3MultiLibraryRecordingReadResult = Readonly<
    {
        status: 'available'; reason: null; metadataSha256: string;
        companion: S3MultiLibraryRecordingMetadata; timingAuthorized: false
    } |
    {
        status: 'missing' | 'refused'; reason: string; metadataSha256: null;
        companion: null; timingAuthorized: false
    }
>;
function receiptUnavailable(status: 'missing' | 'refused', reason: string): S3MultiLibraryRecordingReceipt {
    return Object.freeze({ version: 2, status, filename: null, sha256: null, bytes: 0, reason, librarySessionId: null });
}
function unavailable(status: 'missing' | 'refused', reason: string): S3MultiLibraryRecordingReadResult {
    return Object.freeze({ status, reason, metadataSha256: null, companion: null, timingAuthorized: false });
}
function uuid(v: unknown): v is string { return typeof v === 'string' && UUID.test(v); }
function integer(v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): v is number {
    return typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
}
function digest(bytes: Buffer): string { return createHash('sha256').update(bytes).digest('hex'); }
function decode(bytes: Buffer): string { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
function obj(v: unknown): Obj {
    assert.ok(v !== null && typeof v === 'object' && !Array.isArray(v)); return v as Obj;
}
function sameFile(a: fs.Stats, b: fs.Stats): boolean {
    return a.dev === b.dev && a.ino === b.ino && a.isFile() && b.isFile();
}
function sameSnapshot(a: fs.Stats, b: fs.Stats): boolean {
    return sameFile(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
// A changed snapshot is distinct from a replaced or invalid file. Retrying
// must reopen and validate the entire original receipt and companion.
class MetadataSnapshotChanged extends Error {}
function requireSameSnapshot(a: fs.Stats, b: fs.Stats): void {
    assert.ok(sameFile(a, b), 'Recording input replaced');
    if (!sameSnapshot(a, b)) throw new MetadataSnapshotChanged('Recording input snapshot changed');
}
function readFailureReason(error: unknown, phase: string): string {
    if (phase === 'telemetry_read' || phase === 'companion_read') {
        if (error instanceof MetadataSnapshotChanged) return phase + '_transient_snapshot_changed';
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code && ['EBUSY', 'EAGAIN', 'EINTR', 'EACCES', 'EPERM', 'ETIMEDOUT'].includes(code))
            return phase + '_transient_' + code.toLowerCase();
        if (code === 'ENOENT') return phase + '_file_missing';
        return phase + '_failed';
    }
    return phase + '_validation_failed';
}
export function isS3MetadataReadRetryable(reason: string | null): boolean {
    return reason !== null && /^(telemetry|companion)_read_transient_(snapshot_changed|ebusy|eagain|eintr|eacces|eperm|etimedout)$/.test(reason);
}
function regularRead(file: string, maxSize: number, prefixLimit = maxSize): Buffer {
    const before = fs.lstatSync(file);
    assert.ok(before.isFile() && !before.isSymbolicLink() && before.size > 0 && before.size <= maxSize);
    const fd = fs.openSync(file, 'r');
    try {
        const stat = fs.fstatSync(fd);
        requireSameSnapshot(before, stat);
        const result = Buffer.alloc(Math.min(stat.size, prefixLimit));
        let offset = 0;
        while (offset < result.length) {
            const n = fs.readSync(fd, result, offset, result.length - offset, offset);
            assert.ok(n > 0); offset += n;
        }
        const after = fs.fstatSync(fd);
        requireSameSnapshot(stat, after);
        requireSameSnapshot(after, fs.lstatSync(file));
        return result;
    } finally { fs.closeSync(fd); }
}

// Call synchronously after recorder.start() and BEFORE emitting connected /
// bootstrapSnapshot, so live events cannot interleave with the startup receipt.
// A zero-length telemetry file is legitimate here: the recorder may not yet
// have flushed its first buffered JSONL event. The reader checks real events.
export function saveS3MultiLibraryRecordingMetadata(directory: string, recordingFilename: string | null,
    sourceSessionToken: number, deviceToken: string, prepared: S3PreparedRecordingLibraries | null,
    isCurrent: (value: Prepared) => boolean): S3MultiLibraryRecordingReceipt {
    if (typeof recordingFilename !== 'string' || !NAME.test(recordingFilename) ||
        !integer(sourceSessionToken, 1) || !uuid(deviceToken)) return receiptUnavailable('refused', 'invalid_recording_binding');
    if (prepared === null || prepared.status === 'missing') return receiptUnavailable('missing', 'current_library_catalog_unavailable');
    if (prepared.status !== 'ready') return receiptUnavailable('refused', 'library_catalog_preparation_refused');
    if (prepared.sourceSessionToken !== sourceSessionToken || prepared.context.deviceToken !== deviceToken ||
        !uuid(prepared.context.sessionId) || prepared.timingAuthorized !== false) return receiptUnavailable('refused', 'source_session_mismatch');
    const binding: S3MultiLibraryRecordingBinding = {
        recordingFilename, sourceSessionToken,
        deviceToken, librarySessionId: prepared.context.sessionId
    };
    const filename = recordingFilename.replace(/\.jsonl$/, '.metadata.json');
    const telemetry = path.join(directory, recordingFilename), destination = path.join(directory, filename);
    let fd: number | null = null, created: fs.Stats | null = null;
    try {
        if (!isCurrent(prepared)) return receiptUnavailable('refused', 'library_catalog_retired');
        const folder = fs.lstatSync(directory);
        assert.ok(folder.isDirectory() && !folder.isSymbolicLink(), 'Invalid recording directory');
        const before = fs.lstatSync(telemetry);
        assert.ok(before.isFile() && !before.isSymbolicLink() && before.size <= MAX_TELEMETRY);
        const bytes = Buffer.from(serializeS3MultiLibraryRecordingMetadata(binding, prepared.inputs), 'utf8');
        const sha256 = digest(bytes);
        if (!isCurrent(prepared)) return receiptUnavailable('refused', 'library_catalog_retired');
        assert.ok(sameFile(before, fs.lstatSync(telemetry)), 'Telemetry file replaced');
        fd = fs.openSync(destination, 'wx', 0o600);
        created = fs.fstatSync(fd);
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
        fs.closeSync(fd); fd = null;
        assert.ok(sameFile(created, fs.lstatSync(destination)));
        assert.equal(digest(regularRead(destination, META_LIMIT)), sha256, 'Companion verification failed');
        assert.ok(sameFile(before, fs.lstatSync(telemetry)), 'Telemetry file replaced');
        if (!isCurrent(prepared)) throw new Error('library_catalog_retired');
        return Object.freeze({
            version: 2, status: 'saved', filename, sha256,
            bytes: bytes.length, reason: null, librarySessionId: binding.librarySessionId
        });
    } catch (error) {
        if (fd !== null) { try { fs.closeSync(fd); } catch { /* no receipt */ } }
        // Remove only our own newly-created file, never an existing companion
        // or a replacement installed by another process. No receipt on failure.
        if (created !== null) {
            try { if (sameFile(created, fs.lstatSync(destination))) fs.unlinkSync(destination); }
            catch { /* an unreceipted file is never admitted */ }
        }
        const code = (error as NodeJS.ErrnoException)?.code;
        const reason = code === 'EEXIST' ? 'companion_already_exists' :
            error instanceof Error && error.message === 'library_catalog_retired' ? 'library_catalog_retired' :
                'companion_validation_or_write_failed';
        return receiptUnavailable('refused', reason);
    }
}

// Read only the first three bounded JSONL events. Later events cannot supply
// or replace a receipt. Legacy callers use the unchanged v1 reader; a v2
// refusal MUST NOT be retried as v1 by the future replay dispatcher.
export function readS3MultiLibraryRecordingMetadata(recordingPath: string): S3MultiLibraryRecordingReadResult {
    return readMetadata(recordingPath);
}
function readMetadata(recordingPath: string, read = regularRead): S3MultiLibraryRecordingReadResult {
    let phase = 'telemetry_read';
    try {
        const name = path.basename(recordingPath);
        if (!NAME.test(name)) return unavailable('missing', 'legacy_recording_name');
        const prefix = read(recordingPath, MAX_TELEMETRY, PREFIX);
        phase = 'startup_receipt';
        const lines: string[] = [];
        let begin = 0;
        for (let i = 0; i < 3; i++) {
            const end = prefix.indexOf(10, begin);
            if (end < 0) return unavailable('missing', 'no_startup_receipt');
            assert.ok(end - begin + 1 <= MAX_EVENT);
            lines.push(decode(prefix.subarray(begin, end))); begin = end + 1;
        }
        const [start, connected, boot] = lines.map(line => obj(JSON.parse(line)));
        if (start.kind !== 'recordingStarted' || connected.kind !== 'connected' || boot.kind !== 'bootstrapSnapshot')
            return unavailable('missing', 'no_startup_receipt');
        if (boot.recordingMetadata === undefined) return unavailable('missing', 'no_metadata_receipt');
        const receipt = obj(boot.recordingMetadata);
        // Only an unversioned receipt of the legacy shape is a v1 candidate.
        if (!Object.prototype.hasOwnProperty.call(receipt, 'version')) {
            const keys = ['status', 'filename', 'sha256', 'bytes', 'reason'];
            assert.ok(Object.keys(receipt).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(receipt, k)));
            return unavailable('missing', 'legacy_metadata_receipt');
        }
        assert.equal(receipt.version, 2);
        const keys = ['version', 'status', 'filename', 'sha256', 'bytes', 'reason', 'librarySessionId'];
        assert.ok(Object.keys(receipt).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(receipt, k)));
        assert.ok(integer(start.sourceSessionToken, 1) && start.format === 'StageS1-compatible-telemetry');
        assert.ok(uuid(connected.deviceToken)); assert.equal(boot.sourceDeviceToken, connected.deviceToken);
        assert.equal(boot.sourceSessionToken, start.sourceSessionToken);
        assert.equal(start.generation, 1); assert.equal(connected.generation, 1); assert.equal(boot.generation, 1);
        assert.equal(boot.bootstrapSnapshot, true); assert.equal(connected.bootstrapSnapshot, true);
        assert.equal(boot.schema, 'StageS3-F9C4A3-bootstrap-v1');
        if (receipt.status === 'missing' || receipt.status === 'refused') {
            assert.equal(receipt.filename, null); assert.equal(receipt.sha256, null);
            assert.equal(receipt.bytes, 0); assert.equal(receipt.librarySessionId, null);
            assert.ok(typeof receipt.reason === 'string' && REASON.test(receipt.reason));
            return unavailable(receipt.status, 'writer_' + receipt.reason);
        }
        assert.equal(receipt.status, 'saved'); assert.equal(receipt.reason, null);
        const expected = name.replace(/\.jsonl$/, '.metadata.json');
        assert.equal(receipt.filename, expected);
        assert.ok(typeof receipt.sha256 === 'string' && HASH.test(receipt.sha256) && integer(receipt.bytes, 1, META_LIMIT));
        assert.ok(uuid(receipt.librarySessionId));
        const binding: S3MultiLibraryRecordingBinding = {
            recordingFilename: name, sourceSessionToken: start.sourceSessionToken,
            deviceToken: connected.deviceToken, librarySessionId: receipt.librarySessionId
        };
        phase = 'companion_read';
        const data = read(path.join(path.dirname(recordingPath), expected), META_LIMIT);
        phase = 'companion_integrity';
        assert.equal(data.length, receipt.bytes); assert.equal(digest(data), receipt.sha256);
        phase = 'companion_binding';
        const companion = parseS3MultiLibraryRecordingMetadata(decode(data), binding);
        return Object.freeze({ status: 'available', reason: null, metadataSha256: receipt.sha256, companion, timingAuthorized: false });
    } catch (error) { return unavailable('refused', readFailureReason(error, phase)); }
}

async function selfTest(): Promise<void> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-v2-metadata-store-'));
    const recorder = new StageS3LiveEventRecorder(root, 'session');
    const deviceToken = randomUUID(), sessionId = randomUUID(), informationUuid = randomUUID(), token = 17;
    const context = { deviceToken, sessionId };
    const sources = ['Library A (SD)', 'Library B (SD)'];
    const inputs = sources.map((sourceName, i) => {
        const handle: S3LibraryHandle = Object.freeze({
            scope: Object.freeze({ kind: 'remote' as const, ...context, sourceName }),
            revision: randomUUID(), informationUuid, imageBytes: 4096, sha256: 'a'.repeat(64), timingAuthorized: false
        });
        const entry: S3SdDisplayPadEntry = {
            metadata: {
                sdTrackId: 1,
                networkPath: `net://${deviceToken}/${sourceName}/Engine Library/Music/Same.flac`,
                title: `Track ${i}`, artist: 'Fixture', album: null, performanceStatus: 'missing',
                hasTrackData: false, hasQuickCues: false, hasLoops: false, provenance: 'SD_IMAGE_DISPLAY_ONLY'
            }, pads: null
        };
        return { handle, entries: [entry] };
    });
    const prepared: Prepared = Object.freeze({
        status: 'ready', context, sourceSessionToken: token,
        inputs, summaries: inputs.map((x, i) => ({
            sourceName: sources[i], revision: x.handle.revision,
            admittedTracks: 1, excludedIndexPaths: 0, skippedIndexRows: 0, refusedTracks: 0
        })),
        refusedLibraries: 0, timingAuthorized: false
    });
    const write = (name: string, directory: string, current: (v: Prepared) => boolean = v => v === prepared,
        catalog: S3PreparedRecordingLibraries | null = prepared, sessionToken = token) =>
        saveS3MultiLibraryRecordingMetadata(directory, name, sessionToken, deviceToken, catalog, current);
    const startup = (receipt: unknown, sessionToken = token): void => {
        assert.ok(recorder.record('connected', { deviceToken, bootstrapSnapshot: true }));
        assert.ok(recorder.record('bootstrapSnapshot', {
            sourceDeviceToken: deviceToken, sourceSessionToken: sessionToken,
            bootstrapSnapshot: true, schema: 'StageS3-F9C4A3-bootstrap-v1', recordingMetadata: receipt
        }));
    };
    try {
        const started = recorder.start(token), directory = recorder.recordingDirectory!, name = started.filename!;
        const telemetry = path.join(directory, name), metadata = telemetry.replace(/\.jsonl$/, '.metadata.json');
        const receipt = write(name, directory);
        assert.equal(receipt.status, 'saved'); assert.equal(receipt.version, 2);
        const bytes = fs.readFileSync(metadata);
        assert.equal(receipt.bytes, bytes.length); assert.equal(receipt.sha256, digest(bytes));
        assert.equal(write(name, directory).reason, 'companion_already_exists');
        assert.deepEqual(fs.readFileSync(metadata), bytes);
        startup(receipt); assert.equal((await recorder.stop()).state, 'idle');
        const originalTelemetry = fs.readFileSync(telemetry);
        const read = readS3MultiLibraryRecordingMetadata(telemetry);
        assert.ok(read.status === 'available'); assert.equal(read.metadataSha256, receipt.sha256);
        assert.equal(read.companion.librarySessionId, sessionId); assert.equal(read.timingAuthorized, false);
        assert.deepEqual(read.companion.libraries.map(l => l.sourceName), sources);
        const [a, b] = read.companion.libraries;
        assert.equal(a.imageSha256, b.imageSha256); assert.equal(a.informationUuid, b.informationUuid);
        assert.equal(a.tracks[0].sdTrackId, b.tracks[0].sdTrackId);
        assert.notEqual(a.tracks[0].networkPath, b.tracks[0].networkPath);
        assert.deepEqual(fs.readFileSync(telemetry), originalTelemetry); assert.deepEqual(fs.readFileSync(metadata), bytes);
        console.log('Real recorder startup receipt, exclusive v2 persistence and independent library round-trip: PASS');
        for (const target of [telemetry, metadata]) {
            const phase = target === telemetry ? 'telemetry_read' : 'companion_read';
            const injected = (failure: Error) => readMetadata(telemetry, (file, max, prefix) => {
                if (file === target) throw failure;
                return regularRead(file, max, prefix);
            });
            const busy = injected(Object.assign(new Error('fixture sharing violation'), { code: 'EBUSY' }));
            assert.equal(busy.reason, phase + '_transient_ebusy');
            assert.ok(isS3MetadataReadRetryable(busy.reason));
            const changed = injected(new MetadataSnapshotChanged('fixture timestamp change'));
            assert.equal(changed.reason, phase + '_transient_snapshot_changed');
            assert.ok(isS3MetadataReadRetryable(changed.reason));
            const absentFile = injected(Object.assign(new Error('fixture absent'), { code: 'ENOENT' }));
            assert.equal(absentFile.reason, phase + '_file_missing');
            assert.equal(isS3MetadataReadRetryable(absentFile.reason), false);
            assert.equal(isS3MetadataReadRetryable(injected(new Error('fixture invalid identity')).reason), false);
        }
        assert.equal(readS3MultiLibraryRecordingMetadata(telemetry).status, 'available');
        console.log('R5B2 transient metadata read diagnostics and fail-closed classification: PASS (hardware NONE)');

        const events = originalTelemetry.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line));
        const mutate = (change: (rows: any[]) => void): void => {
            const copy = JSON.parse(JSON.stringify(events)); change(copy);
            fs.writeFileSync(telemetry, copy.map((row: unknown) => JSON.stringify(row)).join('\n') + '\n');
        };
        const refuses = (change: (rows: any[]) => void): void => {
            mutate(change); assert.equal(readS3MultiLibraryRecordingMetadata(telemetry).status, 'refused');
        };
        refuses(rows => { rows[2].recordingMetadata.sha256 = 'b'.repeat(64); });
        assert.equal(readS3MultiLibraryRecordingMetadata(telemetry).reason, 'companion_integrity_validation_failed');
        assert.equal(isS3MetadataReadRetryable(readS3MultiLibraryRecordingMetadata(telemetry).reason), false);
        refuses(rows => { rows[2].recordingMetadata.bytes++; });
        refuses(rows => { rows[2].recordingMetadata.filename = '../' + receipt.filename; });
        refuses(rows => { rows[2].recordingMetadata.librarySessionId = randomUUID(); });
        refuses(rows => { rows[2].sourceSessionToken++; });
        refuses(rows => { rows[1].deviceToken = randomUUID(); });
        refuses(rows => { rows[2].generation++; });
        refuses(rows => { rows[2].recordingMetadata.version = 99; });
        refuses(rows => { rows[2].recordingMetadata.version = undefined; });
        mutate(rows => { const boot = rows.splice(2, 1)[0]; rows.push(boot); });
        assert.equal(readS3MultiLibraryRecordingMetadata(telemetry).reason, 'no_startup_receipt');
        mutate(rows => { rows[2].recordingMetadata = { status: 'saved', filename: receipt.filename, sha256: receipt.sha256, bytes: receipt.bytes, reason: null }; });
        assert.equal(readS3MultiLibraryRecordingMetadata(telemetry).reason, 'legacy_metadata_receipt');
        fs.writeFileSync(telemetry, originalTelemetry);
        fs.appendFileSync(metadata, ' '); assert.equal(readS3MultiLibraryRecordingMetadata(telemetry).status, 'refused');
        fs.writeFileSync(metadata, bytes);
        const invalid = JSON.parse(bytes.toString('utf8')); invalid.timingAuthorized = true;
        const bad = Buffer.from(JSON.stringify(invalid)); fs.writeFileSync(metadata, bad);
        refuses(rows => { rows[2].recordingMetadata.sha256 = digest(bad); rows[2].recordingMetadata.bytes = bad.length; });
        fs.writeFileSync(telemetry, originalTelemetry); fs.writeFileSync(metadata, bytes);
        fs.truncateSync(metadata, META_LIMIT + 1); assert.equal(readS3MultiLibraryRecordingMetadata(telemetry).status, 'refused');
        fs.writeFileSync(metadata, bytes);
        fs.unlinkSync(metadata); assert.equal(readS3MultiLibraryRecordingMetadata(telemetry).status, 'refused');
        fs.writeFileSync(metadata, bytes);
        assert.equal(readS3MultiLibraryRecordingMetadata(telemetry).status, 'available');
        console.log('Startup order, legacy dispatch marker, tampering, scope and byte-budget refusal: PASS');

        const second = recorder.start(token + 1), dir2 = recorder.recordingDirectory!, name2 = second.filename!;
        assert.equal(write(name2, dir2, () => true, prepared, token + 1).reason, 'source_session_mismatch');
        const absent = write(name2, dir2, () => true, null, token + 1);
        assert.equal(absent.status, 'missing'); startup(absent, token + 1); await recorder.stop();
        const file2 = path.join(dir2, name2);
        assert.equal(readS3MultiLibraryRecordingMetadata(file2).reason, 'writer_current_library_catalog_unavailable');
        assert.deepEqual(fs.readdirSync(dir2), [name2]);
        const third = recorder.start(token), dir3 = recorder.recordingDirectory!, name3 = third.filename!;
        assert.equal(write(name3, dir3, () => false).reason, 'library_catalog_retired');
        let guards = 0;
        const retired = write(name3, dir3, () => ++guards < 3);
        assert.equal(retired.reason, 'library_catalog_retired'); assert.equal(guards, 3);
        assert.deepEqual(fs.readdirSync(dir3), [name3]);
        assert.equal(write('../escape.jsonl', dir3).reason, 'invalid_recording_binding');
        startup(retired); await recorder.stop();
        assert.equal(readS3MultiLibraryRecordingMetadata(path.join(dir3, name3)).reason, 'writer_library_catalog_retired');
        assert.deepEqual(fs.readFileSync(metadata), bytes);
        assert.deepEqual(fs.readFileSync(telemetry), originalTelemetry);
        console.log('Session isolation, retired catalog cleanup and telemetry-only fallback: PASS');
    } finally { await recorder.stop(); fs.rmSync(root, { recursive: true, force: true }); }
    console.log('S3-F10D2B multi-library recording metadata persistence: PASS (hardware NONE)');
}
if (require.main === module) void selfTest().catch(error => { console.error(error); process.exitCode = 1; });
