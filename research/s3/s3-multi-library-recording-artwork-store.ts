import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { jpegCandidateAccepted, MAX_S3_ARTWORK_BYTES, artworkTestImages } from './s3-library-artwork-image';
import { readS3MultiLibraryRecordingMetadata, isS3MetadataReadRetryable } from './s3-multi-library-recording-metadata-store';
import type { S3MultiLibraryRecordingBinding, S3MultiLibraryRecordingMetadata } from './s3-multi-library-recording-metadata';
import { serializeS3MultiLibraryRecordingMetadata } from './s3-multi-library-recording-metadata';
import type { S3LibraryHandle } from './s3-multi-library-manager';
import type { S3SdDisplayPadEntry } from './s3-sd-display-types';

// F10D3A: recording-local, display-only v2 artwork. A trusted collector
// supplies images from exact current remote handles. This store checks the
// persisted v2 metadata membership, scope and byte integrity, not hardware
// authenticity or the original Track.albumArtId relation (not in metadata).
// No network, database, clock, legacy format or live dashboard changes.
const MAX_TRACKS = 512;
const MAX_TOTAL = 64 * 1024 * 1024;
const MAX_MANIFEST = 8 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const REASON = /^[a-z0-9_]{1,128}$/;
const NAME = /^StageS3-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{6}\.jsonl$/;
const BINDING_FIELDS = ['recordingFilename', 'sourceSessionToken', 'deviceToken', 'librarySessionId', 'metadataSha256'] as const;
export type S3MultiLibraryArtworkBinding = Readonly<S3MultiLibraryRecordingBinding & { metadataSha256: string }>;
type Mime = 'image/jpeg' | 'image/png';
type Origin = 'external-remote' | 'embedded';
type Identity = Readonly<{ networkPath: string; sourceName: string; revision: string; sdTrackId: number }>;
export type S3MultiLibraryArtworkInput = Readonly<Identity & (
    { status: 'ready'; artworkId: number; mimeType: Mime; origin: Origin; bytes: Buffer } |
    { status: 'missing' | 'refused'; reason: string }
)>;
export type S3MultiLibraryArtworkEntry = Readonly<Identity & (
    { status: 'saved'; artworkId: number; mimeType: Mime; origin: Origin; artworkName: string; sha256: string; bytes: number; reason: null } |
    { status: 'missing' | 'refused'; artworkId: null; mimeType: null; origin: null; artworkName: null; sha256: null; bytes: 0; reason: string }
)>;
type Saved = Extract<S3MultiLibraryArtworkEntry, { status: 'saved' }>;
export type S3MultiLibraryArtworkReceipt = Readonly<{
    version: 2; directory: string; manifestSha256: string; tracks: number;
    savedTracks: number; uniqueImages: number; imageBytes: number
}>;
export type S3MultiLibraryArtworkReadResult = Readonly<{
    status: 'available' | 'missing' | 'refused'; reason: string | null;
    manifestSha256: string | null; metadataSha256: string | null;
    tracks: number; savedTracks: number; missingTracks: number; refusedTracks: number;
    uniqueImages: number; imageBytes: number; timingAuthorized: false;
    lookup(networkPath: string | null): S3MultiLibraryArtworkEntry | null;
    artworkBytes(name: string): Readonly<{ mimeType: Mime; bytes: Buffer }> | null;
}>;
type Obj = Record<string, unknown>;
function obj(v: unknown): Obj {
    assert.ok(v !== null && typeof v === 'object' && !Array.isArray(v)); return v as Obj;
}
function exactKeys(o: Obj, keys: readonly string[]): void {
    assert.equal(Object.keys(o).length, keys.length);
    assert.ok(keys.every(k => Object.prototype.hasOwnProperty.call(o, k)));
}
function integer(v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): v is number {
    return typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
}
function digest(b: Buffer): string { return createHash('sha256').update(b).digest('hex'); }
function reason(v: unknown): v is string { return typeof v === 'string' && REASON.test(v); }
function missingFile(e: unknown): boolean { return (e as NodeJS.ErrnoException)?.code === 'ENOENT'; }
function sameFile(a: fs.Stats, b: fs.Stats): boolean { return a.dev === b.dev && a.ino === b.ino && a.isFile() && b.isFile(); }
function sameSnapshot(a: fs.Stats, b: fs.Stats): boolean {
    return sameFile(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
function regularRead(file: string, max: number): Buffer {
    const before = fs.lstatSync(file);
    assert.ok(before.isFile() && !before.isSymbolicLink() && before.size > 0 && before.size <= max);
    const fd = fs.openSync(file, 'r');
    try {
        const stat = fs.fstatSync(fd); assert.ok(sameSnapshot(before, stat));
        const bytes = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < bytes.length) {
            const n = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
            assert.ok(n > 0); offset += n;
        }
        const after = fs.fstatSync(fd);
        assert.ok(sameSnapshot(stat, after) && sameSnapshot(after, fs.lstatSync(file)));
        return bytes;
    } finally { fs.closeSync(fd); }
}
// Structural PNG check, not pixel decoding. Bound dimensions, require IHDR,
// IDAT and terminal IEND, and reject truncated/oversized chunk declarations.
export function s3RecordingPngCandidateAccepted(b: Buffer): boolean {
    if (!Buffer.isBuffer(b) || b.length < 45 || b.length > MAX_S3_ARTWORK_BYTES ||
        !b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return false;
    let offset = 8, idat = false, endedData = false;
    for (let i = 0; i < 4096 && offset + 12 <= b.length; i++) {
        const n = b.readUInt32BE(offset), type = b.toString('ascii', offset + 4, offset + 8);
        if (n > b.length - offset - 12 || !/^[A-Za-z]{4}$/.test(type)) return false;
        if (i === 0) {
            if (type !== 'IHDR' || n !== 13) return false;
            const w = b.readUInt32BE(offset + 8), h = b.readUInt32BE(offset + 12);
            const depth = b[offset + 16], color = b[offset + 17];
            const depths: Record<number, number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
            if (w < 1 || h < 1 || w > 4096 || h > 4096 || !depths[color]?.includes(depth) ||
                b[offset + 18] !== 0 || b[offset + 19] !== 0 || b[offset + 20] > 1) return false;
        } else if (type === 'IHDR') return false;
        if (type === 'IDAT') {
            if (endedData) return false;
            if (n > 0) idat = true;
        } else if (idat) endedData = true;
        offset += n + 12;
        if (type === 'IEND') return n === 0 && idat && offset === b.length;
    }
    return false;
}
export function s3RecordingArtworkCandidateAccepted(mime: Mime, origin: Origin, b: Buffer): boolean {
    return mime === 'image/jpeg' && origin === 'external-remote' ? jpegCandidateAccepted(b) :
        mime === 'image/png' && origin === 'embedded' ? s3RecordingPngCandidateAccepted(b) : false;
}
function imageName(revision: string, artworkId: number, mime: Mime): string {
    assert.ok(UUID.test(revision) && integer(artworkId, 1));
    assert.ok(mime === 'image/jpeg' || mime === 'image/png');
    return `${revision}-${artworkId}.${mime === 'image/jpeg' ? 'jpg' : 'png'}`;
}
function imageKey(revision: string, artworkId: number): string { return `${revision}:${artworkId}`; }
function identities(m: S3MultiLibraryRecordingMetadata): Map<string, Identity> {
    const out = new Map<string, Identity>();
    for (const l of m.libraries) for (const t of l.tracks) {
        assert.ok(!out.has(t.networkPath));
        out.set(t.networkPath, Object.freeze({ networkPath: t.networkPath, sourceName: l.sourceName, revision: l.revision, sdTrackId: t.sdTrackId }));
    }
    return out;
}
function matchIdentity(row: Obj, admitted: Map<string, Identity>): Identity {
    assert.ok(typeof row.networkPath === 'string');
    const id = admitted.get(row.networkPath); assert.ok(id, 'Track not admitted by recording metadata');
    assert.equal(row.sourceName, id.sourceName); assert.equal(row.revision, id.revision); assert.equal(row.sdTrackId, id.sdTrackId);
    return id;
}
function unavailable(id: Identity, status: 'missing' | 'refused', why: string): S3MultiLibraryArtworkEntry {
    assert.ok(reason(why));
    return Object.freeze({ ...id, status, artworkId: null, mimeType: null, origin: null, artworkName: null, sha256: null, bytes: 0, reason: why });
}
function bindingFor(m: S3MultiLibraryRecordingMetadata, metadataSha256: string): S3MultiLibraryArtworkBinding {
    return {
        recordingFilename: m.recordingFilename, sourceSessionToken: m.sourceSessionToken,
        deviceToken: m.deviceToken, librarySessionId: m.librarySessionId, metadataSha256
    };
}
function requireBinding(row: Obj, binding: S3MultiLibraryArtworkBinding): void {
    for (const k of BINDING_FIELDS) assert.equal(row[k], binding[k], 'Artwork binding mismatch');
}
function empty(status: 'missing' | 'refused', why: string): S3MultiLibraryArtworkReadResult {
    return Object.freeze({
        status, reason: why, manifestSha256: null, metadataSha256: null, tracks: 0,
        savedTracks: 0, missingTracks: 0, refusedTracks: 0, uniqueImages: 0, imageBytes: 0, timingAuthorized: false,
        lookup: (): null => null, artworkBytes: (): null => null
    });
}
// Writer and reader share the manifest validator. Validate all declarations
// before accessing any images. The same revision/id must never name two
// different payloads, and equal bytes in different revisions stay separate.
function validateManifest(value: unknown, binding: S3MultiLibraryArtworkBinding, admitted: Map<string, Identity>) {
    const m = obj(value);
    exactKeys(m, ['format', 'version', 'provenance', 'timingAuthorized', ...BINDING_FIELDS, 'tracks']);
    assert.equal(m.format, 'StageS3-recording-artwork'); assert.equal(m.version, 2);
    assert.equal(m.provenance, 'SD_IMAGE_DISPLAY_ONLY'); assert.equal(m.timingAuthorized, false);
    requireBinding(m, binding); assert.ok(Array.isArray(m.tracks) && m.tracks.length <= MAX_TRACKS);
    const entries = new Map<string, S3MultiLibraryArtworkEntry>();
    const declared = new Map<string, Saved>(), scoped = new Map<string, Saved>();
    let total = 0;
    for (const row of m.tracks) {
        const t = obj(row);
        exactKeys(t, ['networkPath', 'sourceName', 'revision', 'sdTrackId', 'status', 'artworkId', 'mimeType', 'origin', 'artworkName', 'sha256', 'bytes', 'reason']);
        const id = matchIdentity(t, admitted); assert.ok(!entries.has(id.networkPath));
        if (t.status === 'missing' || t.status === 'refused') {
            assert.ok(reason(t.reason)); assert.equal(t.bytes, 0);
            for (const k of ['artworkId', 'mimeType', 'origin', 'artworkName', 'sha256']) assert.equal(t[k], null);
            entries.set(id.networkPath, unavailable(id, t.status, t.reason)); continue;
        }
        assert.equal(t.status, 'saved'); assert.equal(t.reason, null);
        assert.ok(integer(t.artworkId, 1));
        assert.ok((t.mimeType === 'image/jpeg' && t.origin === 'external-remote') || (t.mimeType === 'image/png' && t.origin === 'embedded'));
        assert.equal(t.artworkName, imageName(id.revision, t.artworkId, t.mimeType as Mime));
        assert.ok(typeof t.sha256 === 'string' && HASH.test(t.sha256) && integer(t.bytes, 1, MAX_S3_ARTWORK_BYTES));
        const entry = Object.freeze(t) as unknown as Saved;
        const key = imageKey(id.revision, entry.artworkId), prev = scoped.get(key);
        if (prev) {
            assert.equal(prev.artworkName, entry.artworkName); assert.equal(prev.sha256, entry.sha256); assert.equal(prev.bytes, entry.bytes);
        } else {
            total += entry.bytes; assert.ok(total <= MAX_TOTAL);
            scoped.set(key, entry); declared.set(entry.artworkName, entry);
        }
        entries.set(id.networkPath, entry);
    }
    return { entries, declared };
}

// Only a pre-publication transient read failure is eligible for a retry.
export class S3ArtworkMetadataAdmissionError extends Error {
    public readonly retryable: boolean;
    public constructor(reason: string | null) {
        super('Recording metadata not admitted: ' + (reason ?? 'unknown'));
        this.retryable = isS3MetadataReadRetryable(reason);
    }
}
// Called after telemetry has closed. Exclusive directory and image files;
// manifest written last. An incomplete folder is never a valid export.
export function saveS3MultiLibraryRecordingArtwork(directory: string, binding: S3MultiLibraryArtworkBinding,
    inputs: readonly S3MultiLibraryArtworkInput[]): S3MultiLibraryArtworkReceipt {
    assert.ok(NAME.test(binding.recordingFilename) && HASH.test(binding.metadataSha256));
    const dir = fs.lstatSync(directory); assert.ok(dir.isDirectory() && !dir.isSymbolicLink());
    const metadata = readS3MultiLibraryRecordingMetadata(path.join(directory, binding.recordingFilename));
    if (metadata.status !== 'available') throw new S3ArtworkMetadataAdmissionError(metadata.reason);
    const actual = bindingFor(metadata.companion, metadata.metadataSha256);
    requireBinding(binding, actual);
    const admitted = identities(metadata.companion);
    assert.ok(Array.isArray(inputs) && inputs.length <= MAX_TRACKS);
    const seen = new Set<string>(), images = new Map<string, { data: Buffer; sha256: string }>();
    const tracks: S3MultiLibraryArtworkEntry[] = [];
    let imageBytes = 0;
    for (const item of inputs) {
        const id = matchIdentity(item, admitted); assert.ok(!seen.has(id.networkPath)); seen.add(id.networkPath);
        if (item.status === 'missing' || item.status === 'refused') {
            tracks.push(unavailable(id, item.status, item.reason)); continue;
        }
        assert.ok(item.status === 'ready');
        if (!integer(item.artworkId, 1) || !Buffer.isBuffer(item.bytes) ||
            !s3RecordingArtworkCandidateAccepted(item.mimeType, item.origin, item.bytes)) {
            tracks.push(unavailable(id, 'refused', 'invalid_image')); continue;
        }
        const artworkName = imageName(id.revision, item.artworkId, item.mimeType);
        const sha256 = digest(item.bytes), prev = images.get(artworkName);
        if (prev) assert.equal(prev.sha256, sha256, 'Conflicting scoped artwork bytes');
        else {
            imageBytes += item.bytes.length; assert.ok(imageBytes <= MAX_TOTAL);
            images.set(artworkName, { data: Buffer.from(item.bytes), sha256 });
        }
        tracks.push({
            ...id, status: 'saved', artworkId: item.artworkId, mimeType: item.mimeType,
            origin: item.origin, artworkName, sha256, bytes: item.bytes.length, reason: null
        });
    }
    const manifest = {
        format: 'StageS3-recording-artwork', version: 2, provenance: 'SD_IMAGE_DISPLAY_ONLY',
        timingAuthorized: false, ...actual, tracks
    };
    validateManifest(manifest, actual, admitted);
    const data = Buffer.from(JSON.stringify(manifest) + '\n'); assert.ok(data.length <= MAX_MANIFEST);
    const folder = binding.recordingFilename.replace(/\.jsonl$/, '.artwork'), destination = path.join(directory, folder);
    fs.mkdirSync(destination);
    const created: { file: string; stat: fs.Stats }[] = [];
    const write = (name: string, bytes: Buffer): void => {
        const file = path.join(destination, name), fd = fs.openSync(file, 'wx', 0o600);
        try {
            created.push({ file, stat: fs.fstatSync(fd) });
            fs.writeFileSync(fd, bytes); fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        assert.ok(sameFile(created[created.length - 1].stat, fs.lstatSync(file)));
        assert.equal(digest(regularRead(file, bytes.length)), digest(bytes));
    };
    try {
        for (const [name, image] of images) write(name, image.data);
        // Recheck metadata binding after images were written, before commit.
        const current = readS3MultiLibraryRecordingMetadata(path.join(directory, binding.recordingFilename));
        assert.ok(current.status === 'available' && current.metadataSha256 === actual.metadataSha256,
            'Recording metadata recheck failed: ' + (current.reason ?? 'digest mismatch'));
        write('manifest.json', data);
    } catch (error) {
        for (const item of created.reverse()) {
            try { if (sameFile(item.stat, fs.lstatSync(item.file))) fs.unlinkSync(item.file); } catch { /* incomplete export */ }
        }
        try { fs.rmdirSync(destination); } catch { /* preserve other files */ }
        throw error;
    }
    return Object.freeze({
        version: 2, directory: folder, manifestSha256: digest(data), tracks: tracks.length,
        savedTracks: tracks.filter(t => t.status === 'saved').length, uniqueImages: images.size, imageBytes
    });
}

// The v2 manifest is bound to the verified telemetry metadata receipt, but
// its digest is not independently authenticated by the telemetry. This is
// display evidence only. No arbitrary file paths or cross-library fallback.
export function readS3MultiLibraryRecordingArtwork(recordingPath: string): S3MultiLibraryArtworkReadResult {
    try {
        const meta = readS3MultiLibraryRecordingMetadata(recordingPath);
        if (meta.status !== 'available') return empty(meta.status, 'metadata_not_admitted');
        const binding = bindingFor(meta.companion, meta.metadataSha256);
        const folder = path.join(path.dirname(recordingPath), binding.recordingFilename.replace(/\.jsonl$/, '.artwork'));
        let data: Buffer;
        try {
            const stat = fs.lstatSync(folder); assert.ok(stat.isDirectory() && !stat.isSymbolicLink());
            data = regularRead(path.join(folder, 'manifest.json'), MAX_MANIFEST);
        } catch (e) { if (missingFile(e)) return empty('missing', 'artwork_manifest_missing'); throw e; }
        const { entries, declared } = validateManifest(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)), binding, identities(meta.companion));
        const images = new Map<string, { mimeType: Mime; bytes: Buffer }>();
        const failures = new Map<string, 'missing' | 'refused'>();
        let imageBytes = 0;
        for (const [name, expected] of declared) {
            try {
                const bytes = regularRead(path.join(folder, name), expected.bytes);
                assert.equal(bytes.length, expected.bytes); assert.equal(digest(bytes), expected.sha256);
                assert.ok(s3RecordingArtworkCandidateAccepted(expected.mimeType, expected.origin, bytes));
                images.set(name, { mimeType: expected.mimeType, bytes }); imageBytes += bytes.length;
            } catch (e) { failures.set(name, missingFile(e) ? 'missing' : 'refused'); }
        }
        let savedTracks = 0, missingTracks = 0, refusedTracks = 0;
        for (const [key, entry] of entries) {
            const failure = entry.status === 'saved' ? failures.get(entry.artworkName) : undefined;
            const current = failure ? unavailable({
                networkPath: entry.networkPath, sourceName: entry.sourceName,
                revision: entry.revision, sdTrackId: entry.sdTrackId
            }, failure,
                failure === 'missing' ? 'image_file_missing' : 'image_validation_failed') : entry;
            entries.set(key, current);
            if (current.status === 'saved') savedTracks++; else if (current.status === 'missing') missingTracks++; else refusedTracks++;
        }
        return Object.freeze({
            status: 'available', reason: null, manifestSha256: digest(data), metadataSha256: binding.metadataSha256,
            tracks: entries.size, savedTracks, missingTracks, refusedTracks, uniqueImages: images.size, imageBytes, timingAuthorized: false,
            lookup: (key: string | null) => key === null ? null : entries.get(key) ?? null,
            artworkBytes: (name: string) => { const image = images.get(name); return image ? { mimeType: image.mimeType, bytes: Buffer.from(image.bytes) } : null; }
        });
    } catch { return empty('refused', 'artwork_manifest_binding_or_validation_failed'); }
}

function selfTest(): void {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 's3-v2-artwork-'));
    const base: S3MultiLibraryRecordingBinding = {
        recordingFilename: 'StageS3-2001-02-04T01-02-03-004Z-ab0004.jsonl',
        sourceSessionToken: 17, deviceToken: randomUUID(), librarySessionId: randomUUID()
    };
    const info = randomUUID(), sources = ['Library A (SD)', 'Library B (SD)', 'Other (USB)'];
    const inputs = sources.map(sourceName => {
        const handle: S3LibraryHandle = {
            scope: { kind: 'remote', sourceName, deviceToken: base.deviceToken, sessionId: base.librarySessionId },
            revision: randomUUID(), informationUuid: info, sha256: 'a'.repeat(64), imageBytes: 4096, timingAuthorized: false
        };
        const entries: S3SdDisplayPadEntry[] = ['Same', 'Other', 'Missing'].map((name, i): S3SdDisplayPadEntry => ({
            metadata: {
                sdTrackId: i + 1, networkPath: `net://${base.deviceToken}/${sourceName}/Engine Library/Music/${name}.flac`,
                title: name, artist: 'Fixture', album: null, performanceStatus: 'missing', hasTrackData: false,
                hasQuickCues: false, hasLoops: false, provenance: 'SD_IMAGE_DISPLAY_ONLY'
            }, pads: null
        }));
        return { handle, entries };
    });
    const bytes = Buffer.from(serializeS3MultiLibraryRecordingMetadata(base, inputs)), metadataSha256 = digest(bytes);
    const binding = { ...base, metadataSha256 }, metaName = base.recordingFilename.replace(/\.jsonl$/, '.metadata.json');
    const recording = path.join(directory, base.recordingFilename);
    const folder = path.join(directory, base.recordingFilename.replace(/\.jsonl$/, '.artwork'));
    const images = artworkTestImages();
    const identity = (lib: number, track: number): Identity => ({
        networkPath: inputs[lib].entries[track].metadata.networkPath,
        sourceName: sources[lib], revision: inputs[lib].handle.revision, sdTrackId: track + 1
    });
    const jpeg = (lib: number, track: number, data: Buffer): S3MultiLibraryArtworkInput => ({
        ...identity(lib, track), status: 'ready',
        artworkId: 1, mimeType: 'image/jpeg', origin: 'external-remote', bytes: data
    });
    const png: S3MultiLibraryArtworkInput = { ...identity(2, 1), status: 'ready', artworkId: 2, mimeType: 'image/png', origin: 'embedded', bytes: images.png };
    const entries: S3MultiLibraryArtworkInput[] = [jpeg(0, 0, images.jpegA), jpeg(0, 1, images.jpegA), jpeg(1, 0, images.jpegB),
    jpeg(2, 0, images.jpegA), png, { ...identity(0, 2), status: 'missing', reason: 'image_unavailable' }, jpeg(1, 2, Buffer.alloc(32))];
    const events = [{ kind: 'recordingStarted', generation: 1, sourceSessionToken: base.sourceSessionToken, format: 'StageS1-compatible-telemetry' },
    { kind: 'connected', generation: 1, deviceToken: base.deviceToken, bootstrapSnapshot: true },
    {
        kind: 'bootstrapSnapshot', generation: 1, sourceSessionToken: base.sourceSessionToken, sourceDeviceToken: base.deviceToken,
        bootstrapSnapshot: true, schema: 'StageS3-F9C4A3-bootstrap-v1', recordingMetadata: {
            version: 2, status: 'saved', filename: metaName, sha256: metadataSha256, bytes: bytes.length, reason: null as null, librarySessionId: base.librarySessionId
        }
    },
    { kind: 'finished', generation: 1 }];
    const read = () => readS3MultiLibraryRecordingArtwork(recording);
    const save = (values: readonly S3MultiLibraryArtworkInput[] = entries, b = binding) => saveS3MultiLibraryRecordingArtwork(directory, b, values);
    try {
        fs.writeFileSync(recording, events.map(e => JSON.stringify(e)).join('\n') + '\n');
        fs.writeFileSync(path.join(directory, metaName), bytes);
        assert.equal(read().status, 'missing');
        assert.throws(() => save([entries[0], entries[0]]));
        assert.throws(() => save([jpeg(0, 0, images.jpegA), jpeg(0, 1, images.jpegB)]));
        assert.throws(() => save([{ ...entries[0], sourceName: sources[1] }]));
        assert.throws(() => save(entries, { ...binding, metadataSha256: 'b'.repeat(64) }));
        assert.ok(!fs.existsSync(folder));
        const receipt = save(); assert.equal(receipt.savedTracks, 5); assert.equal(receipt.uniqueImages, 4);
        assert.equal(receipt.imageBytes, images.jpegA.length * 2 + images.jpegB.length + images.png.length);
        const view = read(); assert.equal(view.status, 'available'); assert.equal(view.timingAuthorized, false);
        const get = (lib: number, track: number) => view.lookup(identity(lib, track).networkPath)!;
        assert.equal(get(0, 0).artworkName, get(0, 1).artworkName);
        assert.notEqual(get(0, 0).artworkName, get(1, 0).artworkName);
        assert.notEqual(get(0, 0).artworkName, get(2, 0).artworkName);
        assert.deepEqual(view.artworkBytes(get(1, 0).artworkName!)?.bytes, images.jpegB);
        assert.deepEqual(view.artworkBytes(get(2, 1).artworkName!)?.bytes, images.png);
        assert.equal(view.artworkBytes(get(2, 1).artworkName!)?.mimeType, 'image/png');
        assert.equal(get(0, 2).status, 'missing'); assert.equal(get(1, 2).status, 'refused');
        assert.equal(view.artworkBytes('../manifest.json'), null);
        const copy = view.artworkBytes(get(0, 0).artworkName!)!; copy.bytes.fill(0);
        assert.deepEqual(view.artworkBytes(get(0, 0).artworkName!)?.bytes, images.jpegA);
        assert.throws(() => save());
        console.log('Independent library artwork identity, JPEG/PNG, scoped reuse and exclusive persistence: PASS');
        const manifestPath = path.join(folder, 'manifest.json'), original = fs.readFileSync(manifestPath);
        assert.equal(digest(original), receipt.manifestSha256);
        for (const change of [(m: any) => { m.tracks[0].revision = inputs[1].handle.revision; },
        (m: any) => { m.tracks[0].artworkName = '../escape.jpg'; }, (m: any) => { m.tracks[0].sha256 = 'c'.repeat(64); },
        (m: any) => { m.metadataSha256 = 'd'.repeat(64); }, (m: any) => { m.tracks[0].bytes = MAX_S3_ARTWORK_BYTES + 1; },
        (m: any) => { m.version = 1; }, (m: any) => { m.timingAuthorized = true; }]) {
            const m = JSON.parse(original.toString()); change(m); fs.writeFileSync(manifestPath, JSON.stringify(m));
            assert.equal(read().status, 'refused');
        }
        fs.writeFileSync(manifestPath, original);
        const file = path.join(folder, get(0, 0).artworkName!); fs.writeFileSync(file, Buffer.alloc(images.jpegA.length));
        fs.unlinkSync(path.join(folder, get(1, 0).artworkName!));
        const damaged = read(); assert.equal(damaged.status, 'available');
        assert.equal(damaged.lookup(identity(0, 0).networkPath)?.status, 'refused');
        assert.equal(damaged.lookup(identity(0, 1).networkPath)?.status, 'refused');
        assert.equal(damaged.lookup(identity(1, 0).networkPath)?.status, 'missing');
        assert.equal(damaged.lookup(identity(2, 0).networkPath)?.status, 'saved');
        assert.equal(damaged.lookup(identity(2, 1).networkPath)?.status, 'saved');
        console.log('Manifest binding, traversal and conflicting declarations refused; damaged images isolated: PASS');
        assert.ok(s3RecordingPngCandidateAccepted(images.png));
        assert.ok(!s3RecordingPngCandidateAccepted(images.png.subarray(0, images.png.length - 1)));
        const bad = Buffer.from(images.png); bad.writeUInt32BE(4097, 16); assert.ok(!s3RecordingPngCandidateAccepted(bad));
        assert.ok(!s3RecordingArtworkCandidateAccepted('image/png', 'external-remote', images.png));
        assert.ok(!s3RecordingArtworkCandidateAccepted('image/jpeg', 'external-remote', images.png));
        fs.writeFileSync(path.join(directory, metaName), '{}'); assert.equal(read().status, 'refused');
        console.log('Bounded image candidates, origin/MIME checks and metadata tampering refusal: PASS');
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
    console.log('S3-F10D3A multi-library recording artwork persistence: PASS (hardware NONE)');
}
if (require.main === module) { try { selfTest(); } catch (error) { console.error(error); process.exitCode = 1; } }
