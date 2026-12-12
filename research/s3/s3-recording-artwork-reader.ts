import { S3_PROCESS_LEGACY_CONTEXT } from './s3-legacy-compatibility';
import { fixtureLegacyContext } from './s3-legacy-compatibility-fixture';
import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readS3RecordingMetadata } from './s3-recording-metadata-reader';
import { isS3RecordingJpeg, saveS3RecordingArtwork } from './s3-recording-artwork-store';
import type { S3RecordingArtworkInput } from './s3-recording-artwork-store';

// F9C6B4B: offline display-only artwork. No hardware, DB access or writes
// (except ephemeral fixtures in test()). The v1 manifest has no independent
// authenticated digest in telemetry; its binding and image integrity are
// checked, not treated as proof of remote origin or timeline authority.
const NAME = /^StageS3-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{6}\.jsonl$/;
const ART_NAME = /^[A-Za-z0-9_-]{27}\.jpg$/;
const HASH = /^[a-f0-9]{64}$/;
const MAX_TRACKS = 512;
const MAX_MANIFEST = 8 * 1024 * 1024;
const MAX_JPEG = 2 * 1024 * 1024;
const MAX_TOTAL = 64 * 1024 * 1024;
type Obj = Record<string, unknown>;
export type S3OfflineArtworkEntry = Readonly<{
    networkPath: string;
    status: 'saved' | 'missing' | 'refused';
    artworkName: string | null;
    sha256: string | null;
    bytes: number;
    reason: string | null;
}>;
export type S3RecordingArtworkReadResult = Readonly<{
    status: 'available' | 'missing' | 'refused';
    reason: string | null;
    manifestSha256: string | null;
    metadataSha256: string | null;
    tracks: number;
    savedTracks: number;
    missingTracks: number;
    refusedTracks: number;
    uniqueImages: number;
    imageBytes: number;
    lookup(networkPath: string | null): S3OfflineArtworkEntry | null;
    artworkBytes(name: string): Buffer | null;
}>;
function obj(v: unknown): Obj {
    assert.ok(v !== null && typeof v === 'object' && !Array.isArray(v));
    return v as Obj;
}
function hash(v: unknown): v is string { return typeof v === 'string' && HASH.test(v); }
function artName(v: unknown): v is string { return typeof v === 'string' && ART_NAME.test(v); }
function integer(v: unknown, min: number, max: number): v is number {
    return typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
}
function digest(bytes: Buffer): string { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function absent(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === 'ENOENT'; }
function regularRead(file: string, limit: number): Buffer {
    const before = fs.lstatSync(file);
    assert.ok(before.isFile() && !before.isSymbolicLink() && before.size > 0 && before.size <= limit);
    const fd = fs.openSync(file, 'r');
    try {
        const stat = fs.fstatSync(fd);
        assert.ok(stat.isFile() && stat.size === before.size && stat.ino === before.ino && stat.dev === before.dev);
        const data = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < data.length) {
            const n = fs.readSync(fd, data, offset, data.length - offset, offset);
            assert.ok(n > 0); offset += n;
        }
        const after = fs.fstatSync(fd);
        assert.ok(after.size === stat.size && after.mtimeMs === stat.mtimeMs);
        return data;
    } finally { fs.closeSync(fd); }
}
function empty(status: 'missing' | 'refused', reason: string): S3RecordingArtworkReadResult {
    return Object.freeze({
        status, reason, manifestSha256: null as null,
        metadataSha256: null as null, tracks: 0, savedTracks: 0, missingTracks: 0,
        refusedTracks: 0, uniqueImages: 0, imageBytes: 0,
        lookup: (): null => null, artworkBytes: (): null => null
    });
}
function unavailableEntry(key: string, status: 'missing' | 'refused', reason: string): S3OfflineArtworkEntry {
    return Object.freeze({
        networkPath: key, status, artworkName: null as null,
        sha256: null as null, bytes: 0, reason
    });
}

export function readS3RecordingArtwork(recordingPath: string, legacy = S3_PROCESS_LEGACY_CONTEXT): S3RecordingArtworkReadResult {
    try {
        const name = path.basename(recordingPath);
        if (!NAME.test(name)) return empty('missing', 'legacy_recording_name');
        const metadata = readS3RecordingMetadata(recordingPath, legacy);
        if (metadata.status !== 'available' || metadata.companion === null || metadata.metadataSha256 === null)
            return empty(metadata.status === 'missing' ? 'missing' : 'refused', 'metadata_not_admitted');
        const companion = metadata.companion;
        const folder = path.join(path.dirname(recordingPath), name.replace(/\.jsonl$/, '.artwork'));
        let data: Buffer;
        try {
            const stat = fs.lstatSync(folder);
            assert.ok(stat.isDirectory() && !stat.isSymbolicLink());
            data = regularRead(path.join(folder, 'manifest.json'), MAX_MANIFEST);
        } catch (error) {
            if (absent(error)) return empty('missing', 'artwork_manifest_missing');
            throw error;
        }
        const m = obj(JSON.parse(data.toString('utf8')));
        assert.equal(m.format, 'StageS3-recording-artwork'); assert.equal(m.version, 1);
        assert.equal(m.provenance, 'SD_IMAGE_DISPLAY_ONLY');
        assert.equal(m.recordingFilename, companion.recordingFilename);
        assert.equal(m.sourceSessionToken, companion.sourceSessionToken);
        assert.equal(m.imageSha256, companion.imageSha256);
        assert.equal(m.metadataSha256, metadata.metadataSha256);
        assert.ok(Array.isArray(m.tracks) && m.tracks.length <= MAX_TRACKS);
        const keys = new Set(companion.tracks.map(t => t.networkPath));
        const entries = new Map<string, S3OfflineArtworkEntry>();
        const declared = new Map<string, { sha256: string; bytes: number }>();
        let declaredBytes = 0;
        // Validate the entire manifest before reading any image. Duplicate
        // identities and inconsistent shared image declarations refuse it.
        for (const row of m.tracks) {
            const t = obj(row);
            assert.ok(typeof t.networkPath === 'string' && keys.has(t.networkPath) && !entries.has(t.networkPath));
            const key = t.networkPath;
            if (t.status === 'missing' || t.status === 'refused') {
                assert.equal(t.artworkName, null); assert.equal(t.sha256, null); assert.equal(t.bytes, 0);
                assert.ok(typeof t.reason === 'string' && t.reason.trim().length > 0 && t.reason.length <= 2048 && !/[\x00-\x1f\x7f]/.test(t.reason));
                entries.set(key, unavailableEntry(key, t.status, t.reason));
                continue;
            }
            assert.equal(t.status, 'saved'); assert.equal(t.reason, null);
            assert.ok(artName(t.artworkName) && hash(t.sha256) && integer(t.bytes, 32, MAX_JPEG));
            const prev = declared.get(t.artworkName);
            if (prev) { assert.equal(prev.sha256, t.sha256); assert.equal(prev.bytes, t.bytes); }
            else {
                declaredBytes += t.bytes; assert.ok(declaredBytes <= MAX_TOTAL);
                declared.set(t.artworkName, { sha256: t.sha256, bytes: t.bytes });
            }
            entries.set(key, Object.freeze({
                networkPath: key, status: 'saved', artworkName: t.artworkName,
                sha256: t.sha256, bytes: t.bytes, reason: null as null
            }));
        }
        // Each unique file is read only once. No arbitrary image paths; a
        // missing or corrupt file affects only the tracks referring to it.
        const images = new Map<string, Buffer>();
        const failures = new Map<string, 'missing' | 'refused'>();
        let imageBytes = 0;
        for (const [image, expected] of declared) {
            try {
                const bytes = regularRead(path.join(folder, image), expected.bytes);
                assert.equal(bytes.length, expected.bytes);
                assert.equal(digest(bytes), expected.sha256);
                assert.ok(isS3RecordingJpeg(bytes));
                images.set(image, bytes); imageBytes += bytes.length;
            } catch (error) { failures.set(image, absent(error) ? 'missing' : 'refused'); }
        }
        let savedTracks = 0; let missingTracks = 0; let refusedTracks = 0;
        for (const [key, entry] of entries) {
            const failure = entry.artworkName === null ? undefined : failures.get(entry.artworkName);
            const current = failure === undefined ? entry : unavailableEntry(key, failure,
                failure === 'missing' ? 'image_file_missing' : 'image_validation_failed');
            entries.set(key, current);
            if (current.status === 'saved') savedTracks++;
            else if (current.status === 'missing') missingTracks++;
            else refusedTracks++;
        }
        return Object.freeze({
            status: 'available' as const, reason: null as null,
            manifestSha256: digest(data), metadataSha256: metadata.metadataSha256,
            tracks: entries.size, savedTracks, missingTracks, refusedTracks,
            uniqueImages: images.size, imageBytes,
            lookup: (key: string | null): S3OfflineArtworkEntry | null => key === null ? null : entries.get(key) ?? null,
            artworkBytes: (image: string): Buffer | null => {
                const bytes = images.get(image);
                return bytes === undefined ? null : Buffer.from(bytes);
            }
        });
    } catch { return empty('refused', 'artwork_manifest_binding_or_validation_failed'); }
}

function test(): void {
    const legacy = fixtureLegacyContext();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3-artwork-reader-'));
    const name = 'StageS3-2001-02-03T02-03-04-005Z-ab0007.jsonl';
    const file = path.join(dir, name); const meta = name.replace(/\.jsonl$/, '.metadata.json');
    const token = legacy.identity.deviceToken;
    const keys = ['A', 'B', 'C', 'D', 'E'].map(k => legacy.root + k + '.flac');
    const binding = { recordingFilename: name, sourceSessionToken: 2, imageSha256: 'a'.repeat(64) };
    const tracks = keys.map((networkPath, i) => ({
        sdTrackId: i + 1, networkPath, title: 'Fixture', artist: 'Test',
        album: null as null, performanceStatus: 'missing', timingStatus: 'missing', timingReason: 'performance_missing',
        timing: null as null, cues: { status: 'missing', reason: 'performance_missing', markers: null as null },
        loops: { status: 'missing', reason: 'performance_missing', markers: null as null }
    }));
    const bytes = Buffer.from(JSON.stringify({
        format: 'StageS3-recording-metadata', version: 1,
        provenance: 'SD_IMAGE_DISPLAY_ONLY', ...binding, tracks
    }) + '\n');
    const metadataSha256 = digest(bytes);
    const folder = path.join(dir, name.replace(/\.jsonl$/, '.artwork'));
    const manifestPath = path.join(folder, 'manifest.json');
    const firstName = 'A'.repeat(27) + '.jpg'; const secondName = 'B'.repeat(27) + '.jpg';
    const jpg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAEAAQDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwCnRRRXYch//9k=', 'base64');
    const events = [{ kind: 'recordingStarted', generation: 1, sourceSessionToken: 2, format: 'StageS1-compatible-telemetry' },
    { kind: 'connected', generation: 1, deviceToken: token, bootstrapSnapshot: true },
    {
        kind: 'bootstrapSnapshot', generation: 1, sourceSessionToken: 2, sourceDeviceToken: token,
        bootstrapSnapshot: true, schema: 'StageS3-F9C4A3-bootstrap-v1', recordingMetadata: {
            status: 'saved', filename: meta, bytes: bytes.length, sha256: metadataSha256, reason: null as null
        }
    }];
    try {
        fs.writeFileSync(file, events.map(x => JSON.stringify(x)).join('\n') + '\n');
        fs.writeFileSync(path.join(dir, meta), bytes);
        assert.equal(readS3RecordingArtwork(file, legacy).status, 'missing');
        const inputs: S3RecordingArtworkInput[] = [
            { networkPath: keys[0], artworkName: firstName, bytes: jpg },
            { networkPath: keys[1], artworkName: firstName, bytes: jpg },
            { networkPath: keys[2], artworkName: secondName, bytes: jpg },
            { networkPath: keys[3], artworkName: null, bytes: null },
            { networkPath: keys[4], artworkName: secondName, bytes: Buffer.alloc(32) }
        ];
        const receipt = saveS3RecordingArtwork(dir, { ...binding, metadataSha256 }, inputs, legacy);
        const manifestBytes = fs.readFileSync(manifestPath);
        const parsed = JSON.parse(manifestBytes.toString('utf8'));
        const good = readS3RecordingArtwork(file, legacy);
        const withoutLegacy = readS3RecordingArtwork(file, {status:'missing', reason:'legacy_configuration_missing'});
        assert.equal(withoutLegacy.status, 'refused');
        assert.equal(withoutLegacy.savedTracks, 0);
        assert.equal(good.status, 'available'); assert.equal(good.manifestSha256, receipt.manifestSha256);
        assert.equal(good.savedTracks, 3); assert.equal(good.uniqueImages, 2); assert.equal(good.imageBytes, jpg.length * 2);
        assert.equal(good.missingTracks, 1); assert.equal(good.refusedTracks, 1);
        assert.equal(good.lookup(keys[0])?.artworkName, firstName); assert.equal(good.lookup(keys[1])?.artworkName, firstName);
        assert.equal(good.lookup(keys[0].toUpperCase()), null); assert.equal(good.artworkBytes('../' + firstName), null);
        assert.deepEqual(good.artworkBytes(firstName), jpg);
        good.artworkBytes(firstName)!.fill(0); assert.deepEqual(good.artworkBytes(firstName), jpg);
        assert.ok(Object.isFrozen(good.lookup(keys[0])));
        const changed = Buffer.from(jpg); changed[13] ^= 1;
        fs.writeFileSync(path.join(folder, firstName), changed);
        const partial = readS3RecordingArtwork(file, legacy);
        assert.equal(partial.status, 'available'); assert.equal(partial.savedTracks, 1); assert.equal(partial.refusedTracks, 3);
        assert.equal(partial.artworkBytes(firstName), null); assert.deepEqual(partial.artworkBytes(secondName), jpg);
        fs.unlinkSync(path.join(folder, firstName));
        const missing = readS3RecordingArtwork(file, legacy);
        assert.equal(missing.missingTracks, 3); assert.equal(missing.savedTracks, 1);
        fs.writeFileSync(path.join(folder, firstName), jpg);
        const verifyRefused = (value: unknown): void => {
            fs.writeFileSync(manifestPath, JSON.stringify(value));
            const result = readS3RecordingArtwork(file, legacy);
            assert.equal(result.status, 'refused'); assert.equal(result.artworkBytes(firstName), null);
        };
        verifyRefused({ ...parsed, sourceSessionToken: 3 });
        verifyRefused({ ...parsed, metadataSha256: 'b'.repeat(64) });
        verifyRefused({ ...parsed, tracks: [...parsed.tracks, parsed.tracks[0]] });
        verifyRefused({ ...parsed, tracks: [{ ...parsed.tracks[0], networkPath: 'net://foreign' }] });
        verifyRefused({ ...parsed, tracks: [{ ...parsed.tracks[0], artworkName: '../escape.jpg' }] });
        verifyRefused({ ...parsed, tracks: [parsed.tracks[0], { ...parsed.tracks[1], sha256: 'b'.repeat(64) }] });
        verifyRefused({ ...parsed, tracks: [{ ...parsed.tracks[0], bytes: MAX_JPEG + 1 }] });
        fs.writeFileSync(manifestPath, manifestBytes);
        fs.appendFileSync(path.join(dir, meta), ' ');
        assert.equal(readS3RecordingArtwork(file, legacy).status, 'refused');
        console.log('F9C6B4B artwork binding, shared-image validation and copy isolation: PASS');
        console.log('F9C6B4B missing/corrupt image isolation and invalid manifest refusal: PASS (hardware NONE)');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
if (require.main === module) {
    try {
        test();
        if (process.argv[2]) {
            const r = readS3RecordingArtwork(process.argv[2]);
            console.log(JSON.stringify({
                status: r.status, reason: r.reason, tracks: r.tracks,
                savedTracks: r.savedTracks, missingTracks: r.missingTracks, refusedTracks: r.refusedTracks,
                uniqueImages: r.uniqueImages, imageBytes: r.imageBytes
            }));
            if (r.status !== 'available') process.exitCode = 1;
        }
    } catch (error) { console.error('F9C6B4B artwork reader FAILED:', error); process.exitCode = 1; }
}
