import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { spawnSync } from 'node:child_process';
import type { S3ArtworkRecoveryCandidates, S3RecoveredArtworkCandidate, S3ArtworkRecoveryUnavailable }
    from './s3-recording-artwork-recovery-candidates';
import { readS3MultiLibraryRecordingMetadata } from './s3-multi-library-recording-metadata-store';
import { serializeS3MultiLibraryRecordingMetadata } from './s3-multi-library-recording-metadata';
import type { S3MultiLibraryRecordingBinding, S3MultiLibraryRecordingMetadata, S3RecordingLibraryInput }
    from './s3-multi-library-recording-metadata';
import { s3RecordingPngCandidateAccepted } from './s3-multi-library-recording-artwork-store';
import { artworkTestImages, jpegCandidateAccepted, MAX_S3_ARTWORK_BYTES } from './s3-library-artwork-image';
import { StageS3LibraryAssociations } from './s3-library-association';
import type { S3LibraryAssociation } from './s3-library-association';
import { getS3RecordingRoot } from './s3-recording-location';
import { S3_MAX_TELEMETRY_BYTES } from './s3-recording-capacity';

// R2C2: a separate, create-only recovery companion. This is local backup
// display evidence, never original SD artwork or authority for audio timing.
// Reader needs only the recording and companion, not the original libraries.
const MAX_TRACKS = 512;
const MAX_TOTAL = 64 * 1024 * 1024;
const MAX_MANIFEST = 8 * 1024 * 1024;
const MAX_TELEMETRY = S3_MAX_TELEMETRY_BYTES;
const SESSION = /^StageS3-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{6}$/;
const HASH = /^[a-f0-9]{64}$/;
const PROVENANCE = 'RECOVERED_LOCAL_BACKUP_DISPLAY_ONLY' as const;
const FORMAT = 'StageS3-recovered-artwork' as const;
type Mime = S3RecoveredArtworkCandidate['mimeType'];
type Obj = Record<string, unknown>;
export type S3RecoveredArtworkEntry = Readonly<Omit<S3RecoveredArtworkCandidate, 'bytes'> & {
    artworkName: string; imageBytes: number;
}>;
export type S3RecoveredArtworkManifest = Readonly<{
    format: typeof FORMAT; version: 1; provenance: typeof PROVENANCE; timingAuthorized: false;
    recordingFilename: string; metadataSha256: string; telemetrySha256: string;
    settingsRevision: string; observedTracks: number;
    tracks: readonly S3RecoveredArtworkEntry[];
    unavailable: readonly S3ArtworkRecoveryUnavailable[];
}>;
export type S3RecoveredArtworkReadResult = Readonly<{
    status: 'available' | 'missing' | 'refused'; reason: string | null;
    provenance: typeof PROVENANCE; timingAuthorized: false;
    manifestSha256: string | null; metadataSha256: string | null; telemetrySha256: string | null;
    observedTracks: number; savedTracks: number; unavailableTracks: number; uniqueImages: number; imageBytes: number;
    lookup(networkPath: string | null): S3RecoveredArtworkEntry | null;
    artworkBytes(name: string): Readonly<{ mimeType: Mime; bytes: Buffer }> | null;
}>;
export type S3RecoveredArtworkReceipt = Readonly<{
    directory: string; manifestSha256: string; provenance: typeof PROVENANCE; timingAuthorized: false;
    observedTracks: number; savedTracks: number; unavailableTracks: number; uniqueImages: number; imageBytes: number;
}>;
function digest(b: Buffer): string { return createHash('sha256').update(b).digest('hex'); }
function obj(v: unknown): Obj { assert.ok(v !== null && typeof v === 'object' && !Array.isArray(v)); return v as Obj; }
function keys(o: Obj, expected: readonly string[]): void {
    assert.ok(Object.keys(o).length === expected.length && expected.every(k => Object.prototype.hasOwnProperty.call(o, k)), 'Unexpected recovery fields');
}
function integer(v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): v is number {
    return typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
}
function hash(v: unknown): v is string { return typeof v === 'string' && HASH.test(v); }
function label(v: unknown, max: number): v is string {
    return typeof v === 'string' && v.length > 0 && v.length <= max && !/[\x00-\x1f\x7f]/.test(v);
}
function sameFile(a: fs.BigIntStats, b: fs.BigIntStats): boolean { return a.dev === b.dev && a.ino === b.ino; }
function sameSnapshot(a: fs.BigIntStats, b: fs.BigIntStats, checkTimes=true): boolean {
    return sameFile(a,b)&&a.mode===b.mode&&a.size===b.size&&(!checkTimes||(a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs));
}
function stat(file: string): fs.BigIntStats { return fs.lstatSync(file, { bigint: true }); }
function directory(file: string): fs.BigIntStats {
    const s = stat(file); assert.ok(s.isDirectory() && !s.isSymbolicLink(), 'Invalid recovery directory'); return s;
}
function missing(e: unknown): boolean { return (e as NodeJS.ErrnoException)?.code === 'ENOENT'; }
function fileRead<T>(file: string, limit: number, consume: (fd: number, size: number) => T): T {
    const before = stat(file);
    assert.ok(before.isFile() && !before.isSymbolicLink() && before.size > 0n && before.size <= BigInt(limit), 'Invalid recovery input file');
    const fd = fs.openSync(file, 'r');
    try {
        const start = fs.fstatSync(fd, { bigint: true }); assert.ok(sameSnapshot(before, start, false));
        const result = consume(fd, Number(start.size));
        assert.ok(sameSnapshot(start, fs.fstatSync(fd, { bigint: true })) && sameSnapshot(start, stat(file),false), 'Recovery input changed during read');
        return result;
    } finally { fs.closeSync(fd); }
}
function bytesRead(file: string, limit: number): Buffer {
    return fileRead(file, limit, (fd, size) => {
        const b = Buffer.alloc(size); let pos = 0;
        while (pos < size) { const n = fs.readSync(fd, b, pos, size - pos, pos); assert.ok(n > 0); pos += n; }
        return b;
    });
}
function telemetryHash(file: string): string {
    return fileRead(file, MAX_TELEMETRY, (fd, size) => {
        const h = createHash('sha256'), b = Buffer.alloc(1024 * 1024); let pos = 0;
        while (pos < size) { const n = fs.readSync(fd, b, 0, Math.min(b.length, size - pos), pos); assert.ok(n > 0); h.update(b.subarray(0, n)); pos += n; }
        return h.digest('hex');
    });
}
function recoveryFolder(recording: string): string {
    assert.ok(path.isAbsolute(recording) && path.extname(recording) === '.jsonl' && SESSION.test(path.basename(recording, '.jsonl')), 'Invalid recording path');
    return recording.slice(0, -6) + '.recovered-artwork';
}
function nameFor(revision: string, id: number, sha: string, mime: Mime): string {
    return `recovered-${revision}-${id}-${sha}.${mime === 'image/png' ? 'png' : 'jpg'}`;
}
function imageAccepted(e: Pick<S3RecoveredArtworkEntry, 'origin' | 'mimeType'>, b: Buffer): boolean {
    return e.origin === 'embedded' && e.mimeType === 'image/png' ? s3RecordingPngCandidateAccepted(b) :
        e.origin === 'external-local' && e.mimeType === 'image/jpeg' && jpegCandidateAccepted(b);
}
function validateManifest(value: unknown, m: S3MultiLibraryRecordingMetadata, metadataSha256: string, telemetrySha256: string): S3RecoveredArtworkManifest {
    const v = obj(value);
    keys(v, ['format','version','provenance','timingAuthorized','recordingFilename','metadataSha256','telemetrySha256','settingsRevision','observedTracks','tracks','unavailable']);
    assert.equal(v.format, FORMAT); assert.equal(v.version, 1); assert.equal(v.provenance, PROVENANCE); assert.equal(v.timingAuthorized, false);
    assert.equal(v.recordingFilename, m.recordingFilename); assert.equal(v.metadataSha256, metadataSha256); assert.equal(v.telemetrySha256, telemetrySha256);
    assert.ok(hash(v.settingsRevision) && integer(v.observedTracks, 1, MAX_TRACKS));
    assert.ok(Array.isArray(v.tracks) && Array.isArray(v.unavailable) && v.tracks.length > 0 && v.tracks.length + v.unavailable.length === v.observedTracks);
    const catalog = new Map(m.libraries.flatMap(l => l.tracks.map(t => [t.networkPath, { l, t }] as const)));
    const seen = new Set<string>(), scoped = new Map<string, S3RecoveredArtworkEntry>();
    const libraries = new Map<string, { association: S3LibraryAssociation; localSha: string }>();
    const tracks: S3RecoveredArtworkEntry[] = [];
    let total = 0;
    for (const raw of v.tracks) {
        const e = obj(raw);
        keys(e, ['networkPath','sourceName','recordedRevision','recordedTrackId','matchBasis','localTrackId','localArtworkId','association','localDatabaseSha256','recordedDatabaseSha256','timingMatched','origin','mimeType','sha256','artworkName','imageBytes']);
        assert.ok(typeof e.networkPath === 'string' && !seen.has(e.networkPath)); seen.add(e.networkPath);
        const found = catalog.get(e.networkPath); assert.ok(found, 'Recovery track not in recorded metadata');
        const { l, t } = found;
        assert.equal(e.sourceName, l.sourceName); assert.equal(e.recordedRevision, l.revision); assert.equal(e.recordedTrackId, t.sdTrackId);
        assert.equal(e.recordedDatabaseSha256, l.imageSha256);
        assert.ok(hash(e.localDatabaseSha256) && hash(e.sha256) && integer(e.localTrackId, 1) && integer(e.localArtworkId, 1));
        assert.ok(e.matchBasis === 'exact_recorded_path' || e.matchBasis === 'unique_local_backup_identity');
        // Reuse existing strict association schema, including canonical database path.
        const policy = new StageS3LibraryAssociations({ list: () => [] }, JSON.stringify({ version: 1, associations: [e.association] }));
        const a = policy.list()[0]; assert.ok(a && l.informationUuid !== null);
        assert.equal(a.deviceToken, m.deviceToken); assert.equal(a.sourceName, l.sourceName); assert.equal(a.remoteInformationUuid, l.informationUuid);
        if (a.remoteInformationUuid === a.localInformationUuid) assert.equal(e.localTrackId, t.sdTrackId);
        assert.equal(typeof e.timingMatched, 'boolean');
        if (t.timingStatus === 'available' || a.remoteInformationUuid !== a.localInformationUuid || e.localDatabaseSha256 !== l.imageSha256 || e.matchBasis === 'unique_local_backup_identity')
            assert.equal(e.timingMatched, true);
        if (e.timingMatched) assert.equal(t.timingStatus, 'available');
        assert.ok((e.mimeType === 'image/png' && e.origin === 'embedded') || (e.mimeType === 'image/jpeg' && e.origin === 'external-local'));
        assert.ok(integer(e.imageBytes, 1, MAX_S3_ARTWORK_BYTES));
        assert.equal(e.artworkName, nameFor(l.revision, e.localArtworkId, e.sha256, e.mimeType as Mime));
        const prior = libraries.get(l.sourceName);
        if (prior) { assert.deepEqual(a, prior.association); assert.equal(e.localDatabaseSha256, prior.localSha); }
        else libraries.set(l.sourceName, { association: a, localSha: e.localDatabaseSha256 });
        const row = Object.freeze({ ...e, association: a }) as unknown as S3RecoveredArtworkEntry;
        const key = `${l.revision}:${e.localArtworkId}`, previous = scoped.get(key);
        if (previous) {
            assert.equal(row.artworkName, previous.artworkName); assert.equal(row.imageBytes, previous.imageBytes); assert.equal(row.origin, previous.origin);
        } else { scoped.set(key, row); total += row.imageBytes; assert.ok(total <= MAX_TOTAL); }
        tracks.push(row);
    }
    const bindings = [...libraries.values()].map(l => l.association);
    new StageS3LibraryAssociations({ list: () => [] }, JSON.stringify({ version: 1, associations: bindings }));
    assert.equal(new Set(bindings.map(a => a.localInformationUuid)).size, bindings.length, 'Ambiguous local library identity');
    const unavailable: S3ArtworkRecoveryUnavailable[] = [];
    for (const raw of v.unavailable) {
        const e = obj(raw); keys(e, ['networkPath','reason']);
        assert.ok(label(e.networkPath, 8192) && !seen.has(e.networkPath) && label(e.reason, 2048));
        seen.add(e.networkPath); unavailable.push(Object.freeze({ networkPath: e.networkPath, reason: e.reason }));
    }
    return Object.freeze({ format: FORMAT, version: 1, provenance: PROVENANCE, timingAuthorized: false,
        recordingFilename: m.recordingFilename, metadataSha256, telemetrySha256,
        settingsRevision: v.settingsRevision, observedTracks: v.observedTracks,
        tracks: Object.freeze(tracks), unavailable: Object.freeze(unavailable) });
}
function empty(status: 'missing' | 'refused', reason: string): S3RecoveredArtworkReadResult {
    return Object.freeze({ status, reason, provenance: PROVENANCE, timingAuthorized: false,
        manifestSha256: null, metadataSha256: null, telemetrySha256: null,
        observedTracks: 0, savedTracks: 0, unavailableTracks: 0, uniqueImages: 0, imageBytes: 0,
        lookup: (): null => null, artworkBytes: (): null => null });
}
// An invalid or incomplete recovery is never used. Original artwork reader is independent.
export function readS3RecoveredArtwork(recording: string): S3RecoveredArtworkReadResult {
    try {
        const folder = recoveryFolder(recording); directory(path.dirname(recording));
        let folderStat: fs.BigIntStats;
        try { folderStat = directory(folder); } catch (e) { if (missing(e)) return empty('missing', 'recovery_folder_missing'); throw e; }
        const before = stat(recording), meta = readS3MultiLibraryRecordingMetadata(recording);
        assert.ok(meta.status === 'available', 'Recording metadata not admitted');
        const sha = telemetryHash(recording), file = path.join(folder, 'manifest.json');
        const bytes = bytesRead(file, MAX_MANIFEST);
        const m = validateManifest(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), meta.companion, meta.metadataSha256, sha);
        const entries = new Map<string, S3RecoveredArtworkEntry>();
        const images = new Map<string, { mimeType: Mime; bytes: Buffer }>();
        let total = 0;
        for (const e of m.tracks) {
            entries.set(e.networkPath, e);
            if (images.has(e.artworkName)) continue;
            const b = bytesRead(path.join(folder, e.artworkName), e.imageBytes);
            assert.ok(b.length === e.imageBytes && digest(b) === e.sha256 && imageAccepted(e, b), 'Recovered image validation failed');
            total += b.length; assert.ok(total <= MAX_TOTAL);
            images.set(e.artworkName, { mimeType: e.mimeType, bytes: b });
        }
        const after = readS3MultiLibraryRecordingMetadata(recording);
        assert.ok(after.status === 'available' && after.metadataSha256 === meta.metadataSha256 && sameSnapshot(before, stat(recording)) &&
            sameFile(folderStat, directory(folder)) && digest(bytesRead(file, MAX_MANIFEST)) === digest(bytes), 'Recovery inputs changed');
        return Object.freeze({ status: 'available', reason: null, provenance: PROVENANCE, timingAuthorized: false,
            manifestSha256: digest(bytes), metadataSha256: m.metadataSha256, telemetrySha256: sha,
            observedTracks: m.observedTracks, savedTracks: entries.size, unavailableTracks: m.unavailable.length, uniqueImages: images.size, imageBytes: total,
            lookup: (networkPath: string | null) => networkPath === null ? null : entries.get(networkPath) ?? null,
            artworkBytes: (name: string) => { const image = images.get(name); return image ? { mimeType: image.mimeType, bytes: Buffer.from(image.bytes) } : null; } });
    } catch { return empty('refused', 'recovery_binding_or_validation_failed'); }
}
// Pure output construction. No persistence or mutation authorization. Both
// the legacy writer and protected planner use the same manifest validator.
export function serializeS3RecoveredArtworkOutput(result: S3ArtworkRecoveryCandidates,
    metadata: S3MultiLibraryRecordingMetadata): Readonly<{
        manifest:S3RecoveredArtworkManifest; images:ReadonlyMap<string,Buffer>; data:Buffer;
    }> {
    assert.equal(result.provenance, 'RECOVERED_LOCAL_BACKUP_CANDIDATES_ONLY'); assert.equal(result.timingAuthorized, false);
    assert.equal(result.recordingFilename, metadata.recordingFilename);
    const images = new Map<string, Buffer>();
    const tracks = result.candidates.map(({ bytes, ...e }) => {
        assert.ok(Buffer.isBuffer(bytes) && digest(bytes) === e.sha256 && imageAccepted(e, bytes));
        const artworkName = nameFor(e.recordedRevision, e.localArtworkId, e.sha256, e.mimeType);
        const prior = images.get(artworkName); if (prior) assert.ok(prior.equals(bytes)); else images.set(artworkName, Buffer.from(bytes));
        return { ...e, artworkName, imageBytes: bytes.length };
    });
    const manifest = validateManifest({ format: FORMAT, version: 1, provenance: PROVENANCE, timingAuthorized: false,
        recordingFilename: result.recordingFilename, metadataSha256: result.metadataSha256, telemetrySha256: result.telemetrySha256,
        settingsRevision: result.settingsRevision, observedTracks: result.observedTracks, tracks, unavailable: result.unavailable },
        metadata, result.metadataSha256, result.telemetrySha256);
    const data = Buffer.from(JSON.stringify(manifest, null, 2) + '\n'); assert.ok(data.length <= MAX_MANIFEST);
    return Object.freeze({manifest,images,data});
}

// Fixture-only legacy persistence, used solely by selfTest with its own
// disposable temporary directory. Never call this from production code.
// Protected publication uses the pure serializer above, not this writer.
function persistFixture(recording: string, result: S3ArtworkRecoveryCandidates, checkSettings: () => void): S3RecoveredArtworkReceipt {
    const folder = recoveryFolder(recording), parent = path.dirname(recording); directory(parent);
    assert.equal(result.provenance, 'RECOVERED_LOCAL_BACKUP_CANDIDATES_ONLY'); assert.equal(result.timingAuthorized, false);
    assert.equal(result.recordingFilename, path.basename(recording));
    const before = stat(recording), meta = readS3MultiLibraryRecordingMetadata(recording);
    assert.ok(meta.status === 'available'); assert.equal(meta.metadataSha256, result.metadataSha256);
    assert.equal(telemetryHash(recording), result.telemetrySha256);
    const {images,data,manifest}=serializeS3RecoveredArtworkOutput(result,meta.companion);
    checkSettings(); assert.ok(sameSnapshot(before, stat(recording)));
    // Exclusive folder creation protects all previous recoveries, including partial exports.
    fs.mkdirSync(folder);
    const ownFolder = directory(folder), created: { file: string; stat: fs.BigIntStats }[] = [];
    const write = (name: string, b: Buffer): void => {
        assert.ok(sameFile(ownFolder, directory(folder))); const file = path.join(folder, name), fd = fs.openSync(file, 'wx', 0o600);
        try { created.push({ file, stat: fs.fstatSync(fd, { bigint: true }) }); fs.writeFileSync(fd, b); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        assert.ok(sameFile(created[created.length - 1].stat, stat(file)) && bytesRead(file, b.length).equals(b));
    };
    try {
        for (const [name, b] of images) write(name, b);
        checkSettings(); const current = readS3MultiLibraryRecordingMetadata(recording);
        assert.ok(current.status === 'available' && current.metadataSha256 === result.metadataSha256 && sameSnapshot(before, stat(recording)));
        // Publish manifest last, then independently read and validate the entire companion.
        write('manifest.json', data);
        const read = readS3RecoveredArtwork(recording);
        assert.ok(read.status === 'available' && read.manifestSha256 === digest(data) && read.savedTracks === manifest.tracks.length, 'Recovered artwork read-back failed');
        return Object.freeze({ directory: path.basename(folder), manifestSha256: read.manifestSha256!, provenance: PROVENANCE,
            timingAuthorized: false, observedTracks: read.observedTracks, savedTracks: read.savedTracks, unavailableTracks: read.unavailableTracks,
            uniqueImages: read.uniqueImages, imageBytes: read.imageBytes });
    } catch (e) {
        // Only remove our own newly-created files and directory, never recursive deletion.
        try {
            if (sameFile(ownFolder, directory(folder))) {
                for (const item of created.reverse()) { try { if (sameFile(item.stat, stat(item.file))) fs.unlinkSync(item.file); } catch { /* preserve foreign file */ } }
                try { fs.rmdirSync(folder); } catch { /* incomplete folder refused by reader */ }
            }
        } catch { /* preserve replacement directory */ }
        throw e;
    }
}
const PROTECTED_PUBLICATION_REQUIRED = 'Recovered artwork writes require protected dashboard management; legacy save is disabled';
// Retain the old signature for explicit refusal by any older callers. Do not
// resolve recording paths, acquire candidates or mutate any filesystem here.
export function saveS3RecoveredArtwork(_recording: string, _settingsFile: string): S3RecoveredArtworkReceipt {
    throw new Error(PROTECTED_PUBLICATION_REQUIRED);
}

function selfTest(): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-recovered-artwork-'));
    const base: S3MultiLibraryRecordingBinding = { recordingFilename: 'StageS3-2000-01-01T00-00-00-000Z-a00003.jsonl',
        sourceSessionToken: 17, deviceToken: randomUUID(), librarySessionId: randomUUID() };
    const sources = ['A (SD)', 'B (SD)'];
    const inputs: S3RecordingLibraryInput[] = sources.map(sourceName => ({
        handle: { scope: { kind: 'remote', sourceName, deviceToken: base.deviceToken, sessionId: base.librarySessionId },
            revision: randomUUID(), informationUuid: randomUUID(), sha256: 'a'.repeat(64), imageBytes: 4096, timingAuthorized: false },
        entries: ['One','Two'].map((title, i) => ({ metadata: { sdTrackId: i + 1,
            networkPath: `net://${base.deviceToken}/${sourceName}/Engine Library/Music/${title}.flac`, title, artist: 'Fixture', album: null as null,
            performanceStatus: 'missing' as const, hasTrackData: false, hasQuickCues: false, hasLoops: false, provenance: 'SD_IMAGE_DISPLAY_ONLY' as const }, pads: null as null }))
    }));
    const meta = Buffer.from(serializeS3MultiLibraryRecordingMetadata(base, inputs)), metadataSha256 = digest(meta);
    const metaName = base.recordingFilename.replace(/\.jsonl$/, '.metadata.json'), recording = path.join(root, base.recordingFilename), folder = recoveryFolder(recording);
    const originalFolder = recording.replace(/\.jsonl$/, '.artwork');
    const telemetry = Buffer.from([
        { kind: 'recordingStarted', generation: 1, sourceSessionToken: base.sourceSessionToken, format: 'StageS1-compatible-telemetry' },
        { kind: 'connected', generation: 1, deviceToken: base.deviceToken, bootstrapSnapshot: true },
        { kind: 'bootstrapSnapshot', generation: 1, sourceSessionToken: base.sourceSessionToken, sourceDeviceToken: base.deviceToken,
            bootstrapSnapshot: true, schema: 'StageS3-F9C4A3-bootstrap-v1', recordingMetadata: { version: 2, status: 'saved', filename: metaName,
                sha256: metadataSha256, bytes: meta.length, reason: null, librarySessionId: base.librarySessionId } },
        { kind: 'finished', generation: 1 }
    ].map(e => JSON.stringify(e)).join('\n') + '\n');
    const images = artworkTestImages();
    const candidate = (lib: number, track: number, mime: Mime): S3RecoveredArtworkCandidate => {
        const input = inputs[lib], h = input.handle, t = input.entries[track].metadata;
        const b = mime === 'image/png' ? images.png : images.jpegA;
        return { networkPath: t.networkPath, sourceName: sources[lib], recordedRevision: h.revision, recordedTrackId: t.sdTrackId,
            matchBasis: 'exact_recorded_path', localTrackId: t.sdTrackId, localArtworkId: 1,
            association: { deviceToken: base.deviceToken, sourceName: sources[lib], remoteInformationUuid: h.informationUuid!,
                localConfigurationId: randomUUID(), localInformationUuid: h.informationUuid!, localDatabasePath: path.join(root, sources[lib], 'Engine Library','Database2','m.db') },
            localDatabaseSha256: h.sha256, recordedDatabaseSha256: h.sha256, timingMatched: false,
            origin: mime === 'image/png' ? 'embedded' : 'external-local', mimeType: mime, sha256: digest(b), bytes: Buffer.from(b) };
    };
    const a = candidate(0,0,'image/jpeg'), b = { ...candidate(0,1,'image/jpeg'), association: a.association }, c = candidate(1,0,'image/png');
    const result: S3ArtworkRecoveryCandidates = { provenance: 'RECOVERED_LOCAL_BACKUP_CANDIDATES_ONLY', timingAuthorized: false,
        recordingFilename: base.recordingFilename, metadataSha256, telemetrySha256: digest(telemetry), settingsRevision: 'b'.repeat(64), observedTracks: 4,
        candidates: [a,b,c], unavailable: [{ networkPath: inputs[1].entries[1].metadata.networkPath, reason: 'image missing' }], libraries: [] };
    const read = () => readS3RecoveredArtwork(recording), save = (r = result, check = () => {}) => persistFixture(recording, r, check);
    try {
        fs.writeFileSync(recording, telemetry); fs.writeFileSync(path.join(root, metaName), meta);
        fs.mkdirSync(originalFolder); fs.writeFileSync(path.join(originalFolder,'manifest.json'), 'original evidence');
        assert.equal(read().status, 'missing');
        const before = fs.readdirSync(root).sort();
        assert.throws(() => saveS3RecoveredArtwork(recording, path.join(root, 'missing-settings.json')), /legacy save is disabled/);
        assert.throws(() => saveS3RecoveredArtwork('', ''), /legacy save is disabled/);
        const cli = spawnSync(process.execPath, [__filename, '--save', base.recordingFilename.replace(/\.jsonl$/, ''), path.join(root, 'missing-settings.json')],
            { encoding: 'utf8', timeout: 30000 });
        assert.ifError(cli.error); assert.equal(cli.status, 1); assert.match(cli.stderr, /legacy save is disabled/);
        assert.deepEqual(fs.readdirSync(root).sort(), before); assert.equal(read().status, 'missing');
        assert.deepEqual(fs.readFileSync(recording), telemetry); assert.deepEqual(fs.readFileSync(path.join(root, metaName)), meta);
        console.log('R7E2B5A legacy API and CLI write bypass refusal, no filesystem mutation: PASS');
        assert.throws(() => save({ ...result, candidates: [{ ...a, recordedTrackId: 999 },b,c] }));
        assert.throws(() => save({ ...result, candidates: [{ ...a, sourceName: sources[1] },b,c] }));
        assert.throws(() => save({ ...result, candidates: [a,a,c] }));
        assert.throws(() => save({ ...result, candidates: [{ ...a, localDatabaseSha256: 'd'.repeat(64) },b,c] }));
        assert.throws(() => save({ ...result, telemetrySha256: 'c'.repeat(64) }));
        assert.throws(() => save({ ...result, candidates: [{ ...a, bytes: Buffer.alloc(30) },b,c] }));
        let checks = 0; assert.throws(() => save(result, () => { if (++checks === 2) throw Error('changed settings'); }));
        assert.ok(!fs.existsSync(folder));
        fs.mkdirSync(folder); assert.equal(read().status, 'refused'); assert.throws(() => save()); fs.rmdirSync(folder);
        const receipt = save(); assert.equal(receipt.savedTracks, 3); assert.equal(receipt.uniqueImages, 2); assert.equal(receipt.unavailableTracks, 1);
        const view = read(); assert.equal(view.status, 'available'); assert.equal(view.timingAuthorized, false);
        const entry = view.lookup(a.networkPath)!; assert.equal(view.lookup(b.networkPath)!.artworkName, entry.artworkName);
        assert.notEqual(view.lookup(c.networkPath)!.artworkName, entry.artworkName);
        assert.equal(view.lookup(result.unavailable[0].networkPath), null); assert.equal(view.artworkBytes('../manifest.json'), null);
        const image = view.artworkBytes(entry.artworkName)!; assert.deepEqual(image.bytes, a.bytes); image.bytes.fill(0);
        assert.deepEqual(view.artworkBytes(entry.artworkName)!.bytes, a.bytes);
        assert.equal(view.artworkBytes(view.lookup(c.networkPath)!.artworkName)!.mimeType, 'image/png');
        assert.throws(() => save());
        console.log('R2C2 scoped JPEG/PNG recovery, deduplication, unavailable and exclusive writes: PASS');
        const manifestFile = path.join(folder,'manifest.json'), original = fs.readFileSync(manifestFile);
        const change = (mutate: (m: any) => void) => { const m = JSON.parse(original.toString()); mutate(m); fs.writeFileSync(manifestFile, JSON.stringify(m)); assert.equal(read().status, 'refused'); fs.writeFileSync(manifestFile, original); };
        change(m => m.tracks[0].artworkName = '../manifest.json');
        change(m => m.tracks[0].association.localInformationUuid = randomUUID());
        change(m => m.provenance = 'SD_IMAGE_DISPLAY_ONLY');
        change(m => m.timingAuthorized = true);
        change(m => m.tracks[0].sha256 = 'c'.repeat(64));
        fs.appendFileSync(recording, '\n'); assert.equal(read().status, 'refused'); fs.writeFileSync(recording, telemetry);
        fs.appendFileSync(path.join(root, metaName), '\n'); assert.equal(read().status, 'refused'); fs.writeFileSync(path.join(root, metaName), meta);
        const artFile = path.join(folder, entry.artworkName); fs.writeFileSync(artFile, Buffer.alloc(a.bytes.length)); assert.equal(read().status, 'refused');
        fs.unlinkSync(artFile); assert.equal(read().status, 'refused'); fs.writeFileSync(artFile, a.bytes);
        assert.equal(read().status, 'available'); assert.deepEqual(fs.readFileSync(recording), telemetry); assert.deepEqual(fs.readFileSync(path.join(root, metaName)), meta);
        assert.equal(fs.readFileSync(path.join(originalFolder,'manifest.json'),'utf8'), 'original evidence');
        console.log('R2C2 stale binding, corrupted image, manifest tampering and original isolation: PASS (hardware NONE)');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
if (require.main === module) {
    try {
        if (process.argv.length === 2) selfTest();
        else {
            const mode = process.argv[2], session = process.argv[3];
            if (mode === '--save') throw new Error(PROTECTED_PUBLICATION_REQUIRED);
            assert.ok(SESSION.test(session ?? ''), 'Invalid session name');
            const recording = path.join(getS3RecordingRoot(), session, session + '.jsonl');
            if (mode === '--read' && process.argv.length === 4) {
                const r = readS3RecoveredArtwork(recording); console.log(JSON.stringify(r, null, 2));
                assert.equal(r.status, 'available', r.reason ?? 'Recovery unavailable');
            } else throw new Error('Usage: --read <session>');
        }
    } catch (e) { console.error(e); process.exitCode = 1; }
}
