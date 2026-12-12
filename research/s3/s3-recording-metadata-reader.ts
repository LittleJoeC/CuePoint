import { admitsS3LegacyPath, parseS3LegacyCompatibility, S3_PROCESS_LEGACY_CONTEXT } from './s3-legacy-compatibility';
import type { S3LegacyCompatibility } from './s3-legacy-compatibility';
import { fixtureLegacyContext } from './s3-legacy-compatibility-fixture';
import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { S3RecordingMetadataCompanion } from './s3-recording-metadata-companion';
import { S3_MAX_TELEMETRY_BYTES } from './s3-recording-capacity';

// F9C6B4A: read-only validation of the existing v1 recording companion.
// No hardware, local Engine DB, replay clock promotion, or file modifications.
const NAME = /^StageS3-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{6}\.jsonl$/;
const HASH = /^[a-f0-9]{64}$/;
const MAX_METADATA = 16 * 1024 * 1024;
const MAX_TELEMETRY = S3_MAX_TELEMETRY_BYTES;
const PREFIX_LIMIT = 3 * 256 * 1024;
type Track = S3RecordingMetadataCompanion['tracks'][number];
type Obj = Record<string, unknown>;
export type S3RecordingMetadataReadResult = Readonly<{
    status: 'available' | 'missing' | 'refused';
    reason: string | null;
    metadataSha256: string | null;
    companion: S3RecordingMetadataCompanion | null;
}>;
function object(v: unknown): Obj {
    assert.ok(v !== null && typeof v === 'object' && !Array.isArray(v));
    return v as Obj;
}
function string(v: unknown): v is string {
    return typeof v === 'string' && v.trim().length > 0 && v.length <= 2048 && !/[\x00-\x1f\x7f]/.test(v);
}
function hash(v: unknown): v is string { return typeof v === 'string' && HASH.test(v); }
function integer(v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): v is number {
    return typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
}
function finite(v: unknown, min: number, max: number): v is number {
    return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
}
function digest(b: Buffer): string { return crypto.createHash('sha256').update(b).digest('hex'); }
function regularRead(file: string, limit: number, prefix = false): Buffer {
    const before = fs.lstatSync(file);
    assert.ok(before.isFile() && !before.isSymbolicLink() && before.size > 0);
    assert.ok(before.size <= (prefix ? MAX_TELEMETRY : limit));
    const fd = fs.openSync(file, 'r');
    try {
        const s = fs.fstatSync(fd);
        assert.ok(s.isFile() && s.size === before.size && s.ino === before.ino && s.dev === before.dev);
        const bytes = Buffer.alloc(Math.min(s.size, limit));
        let offset = 0;
        while (offset < bytes.length) {
            const n = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
            assert.ok(n > 0); offset += n;
        }
        const after = fs.fstatSync(fd);
        assert.ok(after.size === s.size && after.mtimeMs === s.mtimeMs);
        return bytes;
    } finally { fs.closeSync(fd); }
}
function unavailable(status: 'missing' | 'refused', reason: string): S3RecordingMetadataReadResult {
    return Object.freeze({ status, reason, metadataSha256: null, companion: null });
}
function unavailableField(status: unknown, reason: unknown, value: unknown): void {
    assert.ok(status === 'missing' || status === 'refused');
    assert.ok(string(reason) && value === null);
}
function validateBank(value: unknown, timing: { sampleRate: number; sampleCount: number } | null, loop: boolean): void {
    const b = object(value);
    if (b.status !== 'available') { unavailableField(b.status, b.reason, b.markers); return; }
    assert.ok(timing && b.reason === null && Array.isArray(b.markers) && b.markers.length <= 8);
    const slots = new Set<number>();
    for (const entry of b.markers) {
        const m = object(entry);
        assert.ok(integer(m.slot, 1, 8) && !slots.has(m.slot)); slots.add(m.slot);
        assert.ok(typeof m.label === 'string' && Buffer.byteLength(m.label, 'utf8') <= 1024);
        assert.ok(typeof m.colorHex === 'string' && /^#[0-9a-f]{6}$/i.test(m.colorHex));
        assert.ok(integer(m.alpha, 0, 255));
        assert.ok(finite(m.startSamples, 0, timing.sampleCount));
        assert.equal(m.startSeconds, m.startSamples / timing.sampleRate);
        if (loop) {
            assert.ok(finite(m.endSamples, 0, timing.sampleCount) && m.endSamples > m.startSamples);
            assert.equal(m.endSeconds, m.endSamples / timing.sampleRate);
        } else { assert.equal(m.endSamples, null); assert.equal(m.endSeconds, null); }
        Object.freeze(m);
    }
    Object.freeze(b.markers);
}
function validateTrack(value: unknown, paths: Set<string>, ids: Set<number>, legacy: S3LegacyCompatibility): Track {
    const t = object(value);
    assert.ok(integer(t.sdTrackId, 0) && !ids.has(t.sdTrackId)); ids.add(t.sdTrackId);
    assert.ok(admitsS3LegacyPath(t.networkPath, legacy));
    const key = t.networkPath.normalize('NFC').toLowerCase();
    assert.ok(!paths.has(key)); paths.add(key);
    assert.ok(string(t.title) && string(t.artist) && (t.album === null || string(t.album)));
    assert.ok(t.performanceStatus === 'unique' || t.performanceStatus === 'missing' || t.performanceStatus === 'ambiguous');
    let timing: { sampleRate: number; sampleCount: number } | null = null;
    if (t.timingStatus === 'available') {
        const v = object(t.timing);
        assert.ok(t.timingReason === null && integer(v.sampleRate, 8000, 384000) && integer(v.sampleCount, 1));
        assert.equal(v.durationSeconds, v.sampleCount / v.sampleRate);
        timing = { sampleRate: v.sampleRate, sampleCount: v.sampleCount };
        Object.freeze(v);
    } else unavailableField(t.timingStatus, t.timingReason, t.timing);
    validateBank(t.cues, timing, false); validateBank(t.loops, timing, true);
    if (t.performanceStatus !== 'unique') {
        const status = t.performanceStatus === 'missing' ? 'missing' : 'refused';
        const reason = `performance_${t.performanceStatus}`;
        assert.equal(t.timingStatus, status); assert.equal(t.timingReason, reason);
        for (const bank of [object(t.cues), object(t.loops)]) {
            assert.equal(bank.status, status); assert.equal(bank.reason, reason);
        }
    }
    Object.freeze(t.cues); Object.freeze(t.loops);
    return Object.freeze(t) as unknown as Track;
}
export function readS3RecordingMetadata(recordingPath: string, legacy = S3_PROCESS_LEGACY_CONTEXT): S3RecordingMetadataReadResult {
    try {
        const name = path.basename(recordingPath);
        if (!NAME.test(name)) return unavailable('missing', 'legacy_recording_name');
        const prefix = regularRead(recordingPath, PREFIX_LIMIT, true);
        // Live writer emits recordingStarted, connected, bootstrapSnapshot in this order.
        // Never accept a receipt from an arbitrary later event or another session.
        const lines: string[] = [];
        let begin = 0;
        for (let i = 0; i < 3; i++) {
            const end = prefix.indexOf(10, begin);
            if (end < 0 || end - begin > 256 * 1024) break;
            lines.push(prefix.subarray(begin, end).toString('utf8')); begin = end + 1;
        }
        if (lines.length < 3) return unavailable('missing', 'no_startup_receipt');
        const [start, connected, boot] = lines.map(line => object(JSON.parse(line)));
        if (start.kind !== 'recordingStarted' || connected.kind !== 'connected' || boot.kind !== 'bootstrapSnapshot')
            return unavailable('missing', 'no_startup_receipt');
        if (boot.recordingMetadata === undefined) return unavailable('missing', 'no_metadata_receipt');
        assert.ok(integer(start.sourceSessionToken, 1) && start.format === 'StageS1-compatible-telemetry');
        if (legacy.status !== 'configured') return unavailable('refused', legacy.reason);
        assert.ok(connected.deviceToken === legacy.identity.deviceToken && boot.sourceDeviceToken === legacy.identity.deviceToken);
        assert.equal(boot.sourceSessionToken, start.sourceSessionToken);
        assert.equal(start.generation, 1); assert.equal(connected.generation, 1); assert.equal(boot.generation, 1);
        assert.equal(boot.bootstrapSnapshot, true); assert.equal(connected.bootstrapSnapshot, true);
        assert.equal(boot.schema, 'StageS3-F9C4A3-bootstrap-v1');
        const receipt = object(boot.recordingMetadata);
        if (receipt.status === 'missing' || receipt.status === 'refused') {
            assert.equal(receipt.filename, null); assert.equal(receipt.sha256, null);
            assert.equal(receipt.bytes, 0); assert.ok(string(receipt.reason));
            return unavailable(receipt.status, 'writer_' + receipt.reason);
        }
        assert.equal(receipt.status, 'saved'); assert.equal(receipt.reason, null);
        const expected = name.replace(/\.jsonl$/, '.metadata.json');
        assert.equal(receipt.filename, expected);
        assert.ok(hash(receipt.sha256) && integer(receipt.bytes, 1, MAX_METADATA));
        const file = path.join(path.dirname(recordingPath), expected);
        const data = regularRead(file, MAX_METADATA);
        assert.equal(data.length, receipt.bytes); assert.equal(digest(data), receipt.sha256);
        const m = object(JSON.parse(data.toString('utf8')));
        assert.equal(m.format, 'StageS3-recording-metadata'); assert.equal(m.version, 1);
        assert.equal(m.provenance, 'SD_IMAGE_DISPLAY_ONLY'); assert.equal(m.recordingFilename, name);
        assert.equal(m.sourceSessionToken, start.sourceSessionToken); assert.ok(hash(m.imageSha256));
        assert.ok(Array.isArray(m.tracks) && m.tracks.length <= 50000);
        const paths = new Set<string>(); const ids = new Set<number>();
        const tracks = Object.freeze(m.tracks.map(t => validateTrack(t, paths, ids, legacy)));
        const companion: S3RecordingMetadataCompanion = Object.freeze({
            format: 'StageS3-recording-metadata', version: 1,
            provenance: 'SD_IMAGE_DISPLAY_ONLY', recordingFilename: name, sourceSessionToken: start.sourceSessionToken,
            imageSha256: m.imageSha256, tracks
        });
        return Object.freeze({ status: 'available', reason: null, metadataSha256: receipt.sha256, companion });
    } catch { return unavailable('refused', 'companion_binding_or_validation_failed'); }
}

function test(): void {
    const legacy = fixtureLegacyContext();
    const readFixture = (file: string) => readS3RecordingMetadata(file, legacy);
    const TOKEN = legacy.identity.deviceToken, ROOT = legacy.root;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3-metadata-reader-'));
    const name = 'StageS3-2001-02-03T02-03-04-005Z-ab0007.jsonl';
    const file = path.join(dir, name); const meta = name.replace(/\.jsonl$/, '.metadata.json');
    const m = {
        format: 'StageS3-recording-metadata', version: 1, provenance: 'SD_IMAGE_DISPLAY_ONLY',
        recordingFilename: name, sourceSessionToken: 2, imageSha256: 'a'.repeat(64), tracks: [{
            sdTrackId: 1,
            networkPath: ROOT + 'Fixture.flac', title: 'Fixture', artist: 'Test', album: null as null, performanceStatus: 'unique',
            timingStatus: 'available', timingReason: null as null, timing: { sampleRate: 48000, sampleCount: 480000, durationSeconds: 10 },
            cues: {
                status: 'available', reason: null as null, markers: [{
                    slot: 1, label: 'Cue', colorHex: '#abcdef', alpha: 255,
                    startSamples: 48000, startSeconds: 1, endSamples: null as null, endSeconds: null as null
                }]
            },
            loops: { status: 'refused', reason: 'invalid_bank_structure_or_range', markers: null as null }
        }]
    };
    const write = (value: unknown, overrides: Obj = {}): void => {
        const bytes = Buffer.from(JSON.stringify(value) + '\n'); fs.writeFileSync(path.join(dir, meta), bytes);
        const events = [{ kind: 'recordingStarted', generation: 1, sourceSessionToken: 2, format: 'StageS1-compatible-telemetry' },
        { kind: 'connected', generation: 1, deviceToken: TOKEN, bootstrapSnapshot: true },
        {
            kind: 'bootstrapSnapshot', generation: 1, sourceSessionToken: 2, sourceDeviceToken: TOKEN,
            bootstrapSnapshot: true, schema: 'StageS3-F9C4A3-bootstrap-v1', recordingMetadata: {
                status: 'saved', filename: meta, bytes: bytes.length, sha256: digest(bytes), reason: null as null, ...overrides
            }
        }];
        fs.writeFileSync(file, events.map(x => JSON.stringify(x)).join('\n') + '\n');
    };
    try {
        write(m); const good = readFixture(file);
        assert.equal(readS3RecordingMetadata(file, {status:'missing', reason:'legacy_configuration_missing'}).status, 'refused');
        assert.equal(readS3RecordingMetadata(file, {status:'invalid', reason:'legacy_configuration_invalid'}).status, 'refused');
        assert.equal(readS3RecordingMetadata(file, parseS3LegacyCompatibility(JSON.stringify({...legacy.identity, deviceToken:'abcdefab-1234-4567-89ab-123456789abc'}))).status, 'refused');
        assert.equal(readS3RecordingMetadata(file, parseS3LegacyCompatibility(JSON.stringify({...legacy.identity, sourceName:'Other Library'}))).status, 'refused');
        write({...m, tracks:[{...m.tracks[0], networkPath:ROOT+'../escape.flac'}]}); assert.equal(readFixture(file).status,'refused');
        write({...m, tracks:[m.tracks[0], {...m.tracks[0],sdTrackId:2,networkPath:ROOT.replace('Fixture Library','Other Library')+'Other.flac'}]}); assert.equal(readFixture(file).status,'refused');
        write(m);
        assert.equal(good.status, 'available'); assert.equal(good.companion?.tracks[0].cues.markers?.[0].startSeconds, 1);
        assert.equal(good.companion?.tracks[0].loops.markers, null);
        assert.ok(Object.isFrozen(good.companion?.tracks[0].cues.markers?.[0]));
        fs.appendFileSync(path.join(dir, meta), ' '); assert.equal(readFixture(file).status, 'refused');
        write(m, { filename: '../other.json' }); assert.equal(readFixture(file).status, 'refused');
        write({ ...m, sourceSessionToken: 3 }); assert.equal(readFixture(file).status, 'refused');
        write({ ...m, tracks: [m.tracks[0], { ...m.tracks[0], sdTrackId: 2 }] }); assert.equal(readFixture(file).status, 'refused');
        write({ ...m, tracks: [{ ...m.tracks[0], cues: { ...m.tracks[0].cues, markers: [{ ...m.tracks[0].cues.markers[0], startSeconds: 2 }] } }] });
        assert.equal(readFixture(file).status, 'refused');
        write(m); fs.unlinkSync(path.join(dir, meta)); assert.equal(readFixture(file).status, 'refused');
        fs.writeFileSync(file, '{}\n{}\n{}\n'); assert.equal(readFixture(file).status, 'missing');
        console.log('F9C6B4A receipt binding, metadata validation and corruption refusal: PASS (hardware NONE)');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
if (require.main === module) {
    try {
        test();
        if (process.argv[2]) {
            const result = readS3RecordingMetadata(process.argv[2]);
            console.log(JSON.stringify({ status: result.status, reason: result.reason, tracks: result.companion?.tracks.length ?? 0 }));
            if (result.status !== 'available') process.exitCode = 1;
        }
    } catch (error) { console.error('F9C6B4A metadata reader FAILED:', error); process.exitCode = 1; }
}
