import { admitsS3LegacyPath, S3_PROCESS_LEGACY_CONTEXT } from './s3-legacy-compatibility';
import type { S3LegacyCompatibility } from './s3-legacy-compatibility';
import { fixtureLegacyContext } from './s3-legacy-compatibility-fixture';
import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// F9C6B3A: persist bounded artwork already obtained by the pinned live
// display service. No StageLinQ calls, database writes, or timing authority.
// The integration caller must supply only identities and bytes from the
// same recording/source epoch and SD image. This writer verifies the
// metadata companion binding and exact membership, not remote provenance.
const NAME = /^StageS3-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{6}\.jsonl$/;
const ART_NAME = /^[A-Za-z0-9_-]{27}\.jpg$/;
const HASH = /^[a-f0-9]{64}$/;
const MIN_JPEG_BYTES = 32;
const MAX_JPEG_BYTES = 2 * 1024 * 1024;
const MAX_METADATA_BYTES = 16 * 1024 * 1024;
const MAX_TRACKS = 512;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;

export type S3RecordingArtworkBinding = Readonly<{
    recordingFilename: string;
    sourceSessionToken: number;
    imageSha256: string;
    metadataSha256: string;
}>;
export type S3RecordingArtworkInput = Readonly<{
    networkPath: string;
    artworkName: string | null;
    bytes: Buffer | null;
}>;
type ArtworkEntry = Readonly<{
    networkPath: string;
    status: 'saved' | 'missing' | 'refused';
    artworkName: string | null;
    sha256: string | null;
    bytes: number;
    reason: string | null;
}>;
export type S3RecordingArtworkReceipt = Readonly<{
    directory: string;
    manifestSha256: string;
    tracks: number;
    savedTracks: number;
    uniqueImages: number;
    imageBytes: number;
}>;
function digest(bytes: Buffer): string {
    return crypto.createHash('sha256').update(bytes).digest('hex');
}
// Same bounded structural JPEG admission used by the existing live service.
// This is not full pixel decoding or proof of an image's remote origin.
export function isS3RecordingJpeg(bytes: Buffer): boolean {
    if (bytes.length < MIN_JPEG_BYTES || bytes.length > MAX_JPEG_BYTES ||
        bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff ||
        bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) {
        return false;
    }
    // The browser is responsible for pixel decoding. Require bounded JPEG
    // segment lengths, a valid SOF, a scan segment, and a terminal EOI.
    let p = 2;
    let sof = false;
    let sos = false;
    for (let count = 0; count < 128 && p < bytes.length - 2; count++) {
        if (bytes[p++] !== 0xff) return false;
        while (p < bytes.length - 2 && bytes[p] === 0xff) p++;
        const marker = bytes[p++];
        if (marker === undefined || marker === 0x00 || marker === 0xd9 ||
            marker === 0xd8 || marker === 0x01 ||
            (marker >= 0xd0 && marker <= 0xd7)) return false;
        if (p + 2 > bytes.length - 2) return false;
        const len = bytes.readUInt16BE(p);
        if (len < 2 || p + len > bytes.length - 2) return false;
        if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7,
            0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
            if (sof || len < 8) return false;
            const h = bytes.readUInt16BE(p + 3);
            const w = bytes.readUInt16BE(p + 5);
            if (w < 1 || h < 1 || w > 16384 || h > 16384 ||
                w * h > 67_108_864) return false;
            sof = true;
        }
        if (marker === 0xda) { sos = true; break; }
        p += len;
    }
    return sof && sos;
}

function admittedKeys(directory: string, binding: S3RecordingArtworkBinding, legacy: S3LegacyCompatibility): Set<string> {
    assert.ok(legacy.status === 'configured', 'Legacy configuration unavailable');
    assert.match(binding.recordingFilename, NAME);
    assert.ok(Number.isSafeInteger(binding.sourceSessionToken) && binding.sourceSessionToken > 0);
    assert.match(binding.imageSha256, HASH);
    assert.match(binding.metadataSha256, HASH);
    const telemetry = fs.lstatSync(path.join(directory, binding.recordingFilename));
    assert.ok(telemetry.isFile() && !telemetry.isSymbolicLink() && telemetry.size > 0);
    const metadataPath = path.join(directory,
        binding.recordingFilename.replace(/\.jsonl$/, '.metadata.json'));
    const stat = fs.lstatSync(metadataPath);
    assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 &&
        stat.size <= MAX_METADATA_BYTES);
    const data = fs.readFileSync(metadataPath);
    assert.equal(data.length, stat.size);
    assert.equal(digest(data), binding.metadataSha256);
    const m = JSON.parse(data.toString('utf8'));
    assert.equal(m.format, 'StageS3-recording-metadata');
    assert.equal(m.version, 1);
    assert.equal(m.provenance, 'SD_IMAGE_DISPLAY_ONLY');
    assert.equal(m.recordingFilename, binding.recordingFilename);
    assert.equal(m.sourceSessionToken, binding.sourceSessionToken);
    assert.equal(m.imageSha256, binding.imageSha256);
    assert.ok(Array.isArray(m.tracks) && m.tracks.length <= 50000);
    const keys = new Set<string>();
    const canonical = new Set<string>();
    for (const row of m.tracks) {
        const key: unknown = row?.networkPath;
        assert.ok(admitsS3LegacyPath(key, legacy));
        const normalized = key.normalize('NFC').toLowerCase();
        assert.ok(!canonical.has(normalized), 'Ambiguous metadata identity.');
        keys.add(key);
        canonical.add(normalized);
    }
    return keys;
}

// Call after telemetry has stopped. The manifest is written LAST. Its
// absence indicates an incomplete export; never overwrite an older export.
// Inputs are deliberately exact paths, never basename or fuzzy matches.
export function saveS3RecordingArtwork(directory: string,
    binding: S3RecordingArtworkBinding,
    inputs: readonly S3RecordingArtworkInput[], legacy = S3_PROCESS_LEGACY_CONTEXT): S3RecordingArtworkReceipt {
    const keys = admittedKeys(directory, binding, legacy);
    assert.ok(Array.isArray(inputs) && inputs.length <= MAX_TRACKS);
    const seen = new Set<string>();
    const images = new Map<string, { data: Buffer; sha256: string }>();
    const tracks: ArtworkEntry[] = [];
    let imageBytes = 0;
    const unavailable = (networkPath: string, status: 'missing' | 'refused',
        reason: string): ArtworkEntry => ({
            networkPath, status,
            artworkName: null, sha256: null, bytes: 0, reason
        });
    for (const item of inputs) {
        assert.ok(keys.has(item.networkPath) && !seen.has(item.networkPath),
            'Unadmitted or repeated artwork identity.');
        seen.add(item.networkPath);
        if (item.artworkName === null || item.bytes === null) {
            tracks.push(unavailable(item.networkPath, 'missing',
                item.artworkName === null ? 'artwork_not_indexed' : 'image_unavailable'));
            continue;
        }
        if (!ART_NAME.test(item.artworkName) || !Buffer.isBuffer(item.bytes) ||
            !isS3RecordingJpeg(item.bytes)) {
            tracks.push(unavailable(item.networkPath, 'refused', 'invalid_image'));
            continue;
        }
        const sha256 = digest(item.bytes);
        const existing = images.get(item.artworkName);
        if (existing !== undefined) {
            assert.equal(existing.sha256, sha256, 'Conflicting bytes for same artwork name.');
        } else {
            assert.ok(imageBytes + item.bytes.length <= MAX_TOTAL_BYTES,
                'Artwork size budget exceeded.');
            images.set(item.artworkName, { data: Buffer.from(item.bytes), sha256 });
            imageBytes += item.bytes.length;
        }
        tracks.push({
            networkPath: item.networkPath, status: 'saved',
            artworkName: item.artworkName, sha256, bytes: item.bytes.length, reason: null
        });
    }
    const manifest = Buffer.from(JSON.stringify({
        format: 'StageS3-recording-artwork', version: 1,
        provenance: 'SD_IMAGE_DISPLAY_ONLY', ...binding, tracks
    }) + '\n', 'utf8');
    const folder = binding.recordingFilename.replace(/\.jsonl$/, '.artwork');
    const destination = path.join(directory, folder);
    // Non-recursive mkdir is exclusive; even an empty prior folder is refused.
    fs.mkdirSync(destination);
    const created: string[] = [];
    const write = (name: string, bytes: Buffer): void => {
        const file = path.join(destination, name);
        const fd = fs.openSync(file, 'wx', 0o600);
        created.push(file);
        try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
        finally { fs.closeSync(fd); }
    };
    try {
        for (const [name, image] of images) write(name, image.data);
        write('manifest.json', manifest);
    } catch (error) {
        // Only remove files we created. Never recursively delete a directory.
        for (const file of created.reverse()) {
            try { fs.unlinkSync(file); } catch { /* incomplete export remains refused */ }
        }
        try { fs.rmdirSync(destination); } catch { /* preserve original error */ }
        throw error;
    }
    return Object.freeze({
        directory: folder, manifestSha256: digest(manifest),
        tracks: tracks.length, savedTracks: tracks.filter(t => t.status === 'saved').length,
        uniqueImages: images.size, imageBytes
    });
}

function test(): void {
    const legacy = fixtureLegacyContext(), ROOT = legacy.root;
    const saveFixture = (dir: string, binding: S3RecordingArtworkBinding, inputs: readonly S3RecordingArtworkInput[]) => saveS3RecordingArtwork(dir, binding, inputs, legacy);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3-artwork-store-'));
    const recordingFilename = 'StageS3-2001-02-03T01-02-03-004Z-ab0006.jsonl';
    const metadataName = recordingFilename.replace(/\.jsonl$/, '.metadata.json');
    const base = { recordingFilename, sourceSessionToken: 2, imageSha256: 'a'.repeat(64) };
    const names = ['A', 'B', 'C', 'D'].map(x => ROOT + x + '.flac');
    const metadata = Buffer.from(JSON.stringify({
        format: 'StageS3-recording-metadata',
        version: 1, provenance: 'SD_IMAGE_DISPLAY_ONLY', ...base,
        tracks: names.map(networkPath => ({ networkPath }))
    }));
    const binding = { ...base, metadataSha256: digest(metadata) };
    const jpg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAEAAQDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwCnRRRXYch//9k=', 'base64');
    const artworkName = 'A'.repeat(27) + '.jpg';
    try {
        fs.writeFileSync(path.join(dir, recordingFilename), '{}\n');
        fs.writeFileSync(path.join(dir, metadataName), metadata);
        assert.ok(isS3RecordingJpeg(jpg));
        const inputs: S3RecordingArtworkInput[] = [
            { networkPath: names[0], artworkName, bytes: jpg },
            { networkPath: names[1], artworkName, bytes: Buffer.from(jpg) },
            { networkPath: names[2], artworkName: null, bytes: null },
            { networkPath: names[3], artworkName, bytes: Buffer.alloc(32) }
        ];
        assert.throws(() => saveFixture(dir, { ...binding, sourceSessionToken: 3 }, inputs));
        assert.throws(() => saveFixture(dir, { ...binding, metadataSha256: 'b'.repeat(64) }, inputs));
        assert.throws(() => saveFixture(dir, binding,
            [{ ...inputs[0], networkPath: ROOT + 'foreign.flac' }]));
        assert.throws(() => saveFixture(dir, binding, [inputs[0], inputs[0]]));
        const changed = Buffer.from(jpg);
        // Change a byte in the APP0 payload, preserving segment structure.
        changed[13] ^= 1;
        assert.ok(isS3RecordingJpeg(changed));
        assert.throws(() => saveFixture(dir, binding,
            [inputs[0], { ...inputs[1], bytes: changed }]));
        assert.equal(fs.readdirSync(dir).length, 2);
        const receipt = saveFixture(dir, binding, inputs);
        assert.equal(receipt.savedTracks, 2);
        assert.equal(receipt.uniqueImages, 1);
        assert.equal(receipt.imageBytes, jpg.length);
        const folder = path.join(dir, receipt.directory);
        const manifest = fs.readFileSync(path.join(folder, 'manifest.json'));
        assert.equal(digest(manifest), receipt.manifestSha256);
        const parsed = JSON.parse(manifest.toString('utf8'));
        assert.equal(parsed.metadataSha256, binding.metadataSha256);
        assert.deepEqual(parsed.tracks.map((t: ArtworkEntry) => t.status),
            ['saved', 'saved', 'missing', 'refused']);
        assert.equal(parsed.tracks[0].sha256, digest(jpg));
        assert.deepEqual(fs.readFileSync(path.join(folder, artworkName)), jpg);
        assert.equal(fs.readdirSync(folder).length, 2);
        console.log('F9C6B3A artwork binding, deduplication and file integrity: PASS');
        assert.throws(() => saveFixture(dir, binding, inputs));
        assert.deepEqual(fs.readFileSync(path.join(folder, 'manifest.json')), manifest);
        console.log('F9C6B3A missing/refused images, foreign identity and collision refusal: PASS (hardware NONE)');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
if (require.main === module) test();
