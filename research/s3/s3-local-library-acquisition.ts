import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3-multiple-ciphers';
import { StageS3MultiLibraryManager } from './s3-multi-library-manager';
import type { S3LibraryHandle } from './s3-multi-library-manager';
import { artworkUnavailable, jpegCandidateAccepted, MAX_S3_ARTWORK_BYTES, artworkTestImages } from './s3-library-artwork-image';
import type { S3FetchedArtwork } from './s3-library-artwork-image';

// S3-F10B1B: synchronous startup acquisition only, never a telemetry callback.
// No database writes, folder creation, remote association or timing authorization.
const DEFAULT_MAX_BYTES = 128 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type S3LocalLibraryConfig = Readonly<{ configurationId: string; selectedFolder: string }>;
export type S3LocalLibraryPaths = Readonly<{
    engineLibrary: string; databasePath: string; artworkFolder: string | null
}>;
export type S3LocalLibraryResult = Readonly<
    { status: 'ready'; handle: S3LibraryHandle; paths: S3LocalLibraryPaths } |
    { status: 'refused'; reason: string }
>;

// Folder ownership is bound to the exact admitted handle, never to a hash or UUID.
const admittedPaths = new WeakMap<S3LibraryHandle, S3LocalLibraryPaths>();

function exists(p: string): boolean {
    try { fs.lstatSync(p); return true; }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
    }
}
function directory(p: string): string {
    const resolved = fs.realpathSync(p);
    assert.ok(fs.statSync(resolved).isDirectory(), 'Expected a directory');
    return resolved;
}
function samePath(a: string, b: string): boolean { return path.relative(a, b) === ''; }
function directChild(parent: string, child: string): boolean {
    return samePath(parent, path.dirname(child));
}
export function resolveS3LocalLibraryFolder(selectedFolder: string): S3LocalLibraryPaths {
    assert.ok(typeof selectedFolder === 'string' && path.isAbsolute(selectedFolder), 'Select an absolute folder path');
    const selected = directory(selectedFolder);
    // Exact supported layouts only. No recursive search, fuzzy folder match or fallback to m.db elsewhere.
    const candidates = [path.join(selected, 'Engine Library')];
    if (path.basename(selected).toLowerCase() === 'engine library') candidates.push(selected);
    if (path.basename(selected).toLowerCase() === 'database2' &&
        path.basename(path.dirname(selected)).toLowerCase() === 'engine library') candidates.push(path.dirname(selected));
    const present = candidates.filter(root => exists(path.join(root, 'Database2', 'm.db')));
    assert.equal(present.length, 1, 'Expected exactly one Engine Library/Database2/m.db');
    const engineLibrary = directory(present[0]);
    assert.ok(samePath(engineLibrary, present[0]), 'Engine Library redirects outside its selected location');
    const dbFolder = directory(path.join(engineLibrary, 'Database2'));
    assert.ok(directChild(engineLibrary, dbFolder) && samePath(dbFolder, path.join(engineLibrary, 'Database2')),
        'Database2 redirects outside its selected location');
    const databasePath = fs.realpathSync(path.join(dbFolder, 'm.db'));
    assert.ok(samePath(databasePath, path.join(dbFolder, 'm.db')) && fs.statSync(databasePath).isFile(),
        'Database is not a regular file at the expected location');
    // Embedded artwork may not require a folder. Missing/unusable external art must not prevent DB admission.
    let artworkFolder: string | null = null;
    try {
        const expected = path.join(engineLibrary, 'Artwork');
        if (exists(expected)) {
            const actual = directory(expected);
            if (samePath(actual, expected)) artworkFolder = actual;
        }
    } catch { /* External artwork unavailable; keep metadata usable. */ }
    return Object.freeze({ engineLibrary, databasePath, artworkFolder });
}
// Empty rollback journals are permitted for stable backups only. Their
// presence, identity, length and timestamps must agree at both read boundaries.
// Nonempty journals (even zeroed headers), WAL and SHM remain unsupported.
function inspectSidecars(file: string): fs.BigIntStats | null {
    for (const suffix of ['-wal', '-shm']) {
        assert.ok(!exists(file + suffix), `Database sidecar present (${suffix}); use a stable backup without WAL/SHM`);
    }
    let journal: fs.BigIntStats;
    try { journal = fs.lstatSync(file + '-journal', { bigint: true }); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
    }
    assert.ok(journal.isFile() && journal.size === 0n,
        'Nonempty or nonregular rollback journal; use a verified stable backup');
    return journal;
}
function sameJournal(a: fs.BigIntStats | null, b: fs.BigIntStats | null): boolean {
    return a === null ? b === null : b !== null && sameStat(a, b);
}
function sameStat(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
    return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
        a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
function readExactly(fd: number, target: Buffer, position: number): void {
    let offset = 0;
    while (offset < target.length) {
        const n = fs.readSync(fd, target, offset, target.length - offset, position + offset);
        assert.ok(n > 0, 'Database truncated during acquisition');
        offset += n;
    }
}
export function readS3LocalDatabaseImage(databasePath: string, maxBytes = DEFAULT_MAX_BYTES): Buffer {
    assert.ok(Number.isSafeInteger(maxBytes) && maxBytes >= 512, 'Invalid image budget');
    const journalBefore = inspectSidecars(databasePath);
    const fd = fs.openSync(databasePath, 'r');
    try {
        const before = fs.fstatSync(fd, { bigint: true });
        assert.ok(before.isFile() && before.size >= 512n && before.size <= BigInt(maxBytes), 'Database outside size bounds');
        assert.ok(sameStat(before, fs.statSync(databasePath, { bigint: true })), 'Database path changed before read');
        const first = Buffer.alloc(100);
        readExactly(fd, first, 0);
        assert.equal(first.subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
        assert.equal(first[18], 1, 'WAL or unsupported write format');
        assert.equal(first[19], 1, 'WAL or unsupported read format');
        const image = Buffer.alloc(Number(before.size));
        readExactly(fd, image, 0);
        const last = Buffer.alloc(100);
        readExactly(fd, last, 0);
        const after = fs.fstatSync(fd, { bigint: true });
        assert.ok(first.equals(last) && first.equals(image.subarray(0, 100)), 'Database header changed during read');
        assert.ok(sameStat(before, after) && sameStat(after, fs.statSync(databasePath, { bigint: true })), 'Database changed during read');
        const journalAfter = inspectSidecars(databasePath);
        assert.ok(sameJournal(journalBefore, journalAfter), 'Rollback journal changed during acquisition');
        return image;
    } finally { fs.closeSync(fd); }
}
export function acquireS3LocalLibrary(manager: StageS3MultiLibraryManager,
    config: S3LocalLibraryConfig, maxBytes = DEFAULT_MAX_BYTES): S3LocalLibraryResult {
    try {
        assert.ok(UUID.test(config.configurationId), 'Invalid configuration ID');
        const id = config.configurationId.toLowerCase();
        // Even an acquisition failure invalidates only the previous revision of this scope.
        for (const previous of manager.list()) {
            if (previous.scope.kind === 'local' && previous.scope.configurationId.toLowerCase() === id) manager.remove(previous);
        }
        const paths = resolveS3LocalLibraryFolder(config.selectedFolder);
        const image = readS3LocalDatabaseImage(paths.databasePath, maxBytes);
        const admission = manager.admit({ kind: 'local', configurationId: id }, image);
        if (admission.status === 'ready') admittedPaths.set(admission.handle, paths);
        return admission.status === 'ready' ? { status: 'ready', handle: admission.handle, paths } : admission;
    } catch (error) {
        return { status: 'refused', reason: error instanceof Error ? error.message : String(error) };
    }
}

// Read on demand outside the telemetry callback. No arbitrary paths are accepted.
export function readS3LocalArtwork(manager: StageS3MultiLibraryManager,
    handle: S3LibraryHandle, trackId: number): S3FetchedArtwork {
    const paths = admittedPaths.get(handle);
    if (handle.scope.kind !== 'local' || !paths || !manager.list().includes(handle))
        return artworkUnavailable('Stale or unowned local library handle');
    try {
        const candidate = manager.readArtwork(handle, trackId);
        if (candidate.status === 'unavailable') return candidate;
        if (candidate.status === 'embedded') return {
            status: 'ready', origin: 'embedded',
            artworkId: candidate.artworkId, mimeType: candidate.mimeType, bytes: candidate.bytes
        };
        const folder = paths.artworkFolder;
        if (!folder || !/^[A-Za-z0-9_-]{27}\.jpg$/.test(candidate.filename)) return artworkUnavailable('External artwork unavailable');
        assert.ok(samePath(directory(folder), folder), 'Artwork folder redirected');
        const file = path.join(folder, candidate.filename);
        assert.ok(samePath(fs.realpathSync(file), file), 'Artwork file redirected');
        const fd = fs.openSync(file, 'r');
        try {
            const before = fs.fstatSync(fd, { bigint: true });
            assert.ok(before.isFile() && before.size > 0n && before.size <= BigInt(MAX_S3_ARTWORK_BYTES), 'Artwork outside byte bounds');
            assert.ok(sameStat(before, fs.statSync(file, { bigint: true })), 'Artwork replaced before read');
            const bytes = Buffer.alloc(Number(before.size));
            readExactly(fd, bytes, 0);
            const after = fs.fstatSync(fd, { bigint: true });
            assert.ok(sameStat(before, after) && sameStat(after, fs.statSync(file, { bigint: true })) &&
                samePath(fs.realpathSync(file), file) && samePath(directory(folder), folder), 'Artwork changed during read');
            if (!jpegCandidateAccepted(bytes)) return artworkUnavailable('Unsupported or malformed JPEG candidate');
            return {
                status: 'ready', origin: 'external-local', artworkId: candidate.artworkId,
                mimeType: 'image/jpeg', bytes
            };
        } finally { fs.closeSync(fd); }
    } catch { return artworkUnavailable('Local artwork unavailable or changed'); }
}

function fixture(title: string, art: 'none' | 'external' | 'embedded' = 'none'): Buffer {
    const db = new Database(':memory:');
    try {
        db.exec(`CREATE TABLE Information(id INTEGER PRIMARY KEY, uuid TEXT);
            CREATE TABLE Track(id INTEGER PRIMARY KEY, path TEXT, filename TEXT, title TEXT,
                artist TEXT, album TEXT, albumArtId INTEGER, originDatabaseUuid TEXT,
                originTrackId INTEGER, length REAL, bpmAnalyzed REAL);
            CREATE TABLE PerformanceData(trackId INTEGER PRIMARY KEY, trackData BLOB,
                beatData BLOB, quickCues BLOB, loops BLOB);
            CREATE TABLE AlbumArt(id INTEGER PRIMARY KEY, hash BLOB, albumArt BLOB);`);
        const uuid = '11111111-1111-4111-8111-111111111111';
        db.prepare('INSERT INTO Information VALUES(1,?)').run(uuid);
        db.prepare('INSERT INTO Track VALUES(1,?,?,?,?,?,NULL,?,1,120,128)')
            .run('Music/shared.flac', 'shared.flac', title, 'Artist', 'Album', uuid);
        if (art !== 'none') {
            db.exec('UPDATE Track SET albumArtId=1 WHERE id=1');
            db.prepare('INSERT INTO AlbumArt VALUES(1,?,?)').run(
                art === 'external' ? Buffer.alloc(20, 7) : 'text-hash', art === 'embedded' ? artworkTestImages().png : null);
        }
        return db.serialize();
    } finally { db.close(); }
}
function ready(result: S3LocalLibraryResult) {
    if (result.status === 'refused') throw new Error(result.reason);
    return result;
}
function selfTest(): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-local-library-'));
    const manager = new StageS3MultiLibraryManager();
    try {
        function make(name: string, image: Buffer, art: boolean) {
            const selectedFolder = path.join(root, name);
            const engine = path.join(selectedFolder, 'Engine Library');
            const dbFolder = path.join(engine, 'Database2');
            const file = path.join(dbFolder, 'm.db');
            fs.mkdirSync(dbFolder, { recursive: true });
            fs.writeFileSync(file, image);
            if (art) fs.mkdirSync(path.join(engine, 'Artwork'));
            return { config: { configurationId: randomUUID(), selectedFolder }, engine, dbFolder, file };
        }
        const aImage = fixture('A');
        const a = make('A', aImage, true);
        const b = make('B', fixture('B'), false);
        const c = make('C', aImage, true);
        const pa = resolveS3LocalLibraryFolder(a.config.selectedFolder);
        assert.deepEqual(resolveS3LocalLibraryFolder(a.engine), pa);
        assert.deepEqual(resolveS3LocalLibraryFolder(a.dbFolder), pa);
        assert.ok(pa.artworkFolder);
        assert.equal(resolveS3LocalLibraryFolder(b.config.selectedFolder).artworkFolder, null);
        assert.throws(() => resolveS3LocalLibraryFolder(root));
        console.log('Three folder layouts, missing artwork and invalid folder: PASS');
        const ha = ready(acquireS3LocalLibrary(manager, a.config)).handle;
        const hb = ready(acquireS3LocalLibrary(manager, b.config)).handle;
        const hc = ready(acquireS3LocalLibrary(manager, c.config)).handle;
        assert.equal(ha.sha256, hc.sha256);
        assert.notEqual(ha.revision, hc.revision);
        assert.equal(manager.readTrack(ha, 1)?.title, 'A');
        assert.equal(manager.readTrack(hb, 1)?.title, 'B');
        assert.equal(manager.readTrack(hc, 1)?.title, 'A');
        assert.deepEqual(fs.readFileSync(a.file), aImage);
        assert.equal(ha.timingAuthorized, false);
        console.log('Three independent read-only snapshots, identical-image isolation: PASS');
        fs.writeFileSync(a.file + '-wal', Buffer.alloc(0));
        assert.equal(acquireS3LocalLibrary(manager, a.config).status, 'refused');
        assert.equal(manager.readTrack(ha, 1), null);
        assert.equal(manager.readTrack(hb, 1)?.title, 'B');
        fs.unlinkSync(a.file + '-wal');
        const refreshed = ready(acquireS3LocalLibrary(manager, a.config)).handle;
        assert.notEqual(refreshed.revision, ha.revision);
        assert.equal(acquireS3LocalLibrary(manager, a.config, 512).status, 'refused');
        assert.equal(manager.readTrack(refreshed, 1), null);
        assert.equal(manager.readTrack(hc, 1)?.title, 'A');
        console.log('Sidecar and size refusal, stale-handle invalidation, recovery: PASS');
        // Real backup layout: an empty journal is allowed and never altered.
        const journal = a.file + '-journal';
        const absent = inspectSidecars(a.file);
        assert.equal(absent, null);
        fs.writeFileSync(journal, Buffer.alloc(0));
        const emptyBefore = inspectSidecars(a.file);
        assert.ok(emptyBefore !== null && emptyBefore.size === 0n);
        assert.equal(sameJournal(absent, emptyBefore), false);
        const emptyHandle = ready(acquireS3LocalLibrary(manager, a.config)).handle;
        assert.equal(manager.readTrack(emptyHandle, 1)?.title, 'A');
        assert.deepEqual(fs.readFileSync(a.file), aImage);
        assert.equal(fs.statSync(journal).size, 0);
        assert.ok(sameJournal(emptyBefore, inspectSidecars(a.file)));
        fs.writeFileSync(journal, Buffer.alloc(32));
        assert.equal(acquireS3LocalLibrary(manager, a.config).status, 'refused');
        assert.equal(manager.readTrack(emptyHandle, 1), null);
        assert.equal(fs.statSync(journal).size, 32);
        fs.writeFileSync(journal, Buffer.from('d9d505f920a163d7', 'hex'));
        assert.equal(acquireS3LocalLibrary(manager, a.config).status, 'refused');
        fs.unlinkSync(journal);
        assert.equal(sameJournal(emptyBefore, inspectSidecars(a.file)), false);
        fs.writeFileSync(a.file + '-shm', Buffer.alloc(0));
        assert.equal(acquireS3LocalLibrary(manager, a.config).status, 'refused');
        fs.unlinkSync(a.file + '-shm');
        assert.equal(acquireS3LocalLibrary(manager, a.config).status, 'ready');
        assert.equal(manager.readTrack(hc, 1)?.title, 'A');
        console.log('Empty rollback journal acceptance, sidecar change detection and nonempty refusal: PASS');
        const nested = path.join(a.engine, 'Engine Library', 'Database2');
        fs.mkdirSync(nested, { recursive: true });
        fs.writeFileSync(path.join(nested, 'm.db'), aImage);
        assert.throws(() => resolveS3LocalLibraryFolder(a.engine));
        fs.writeFileSync(b.file, Buffer.alloc(4096));
        assert.equal(acquireS3LocalLibrary(manager, b.config).status, 'refused');
        assert.equal(manager.readTrack(hb, 1), null);
        assert.equal(manager.readTrack(hc, 1)?.title, 'A');
        console.log('Ambiguous layout and malformed DB refusal, other library preserved: PASS');
        const { jpegA, jpegB, png } = artworkTestImages();
        const extA = make('External A', fixture('A', 'external'), true);
        const extB = make('External B', fixture('B', 'external'), true);
        const emb = make('Embedded', fixture('E', 'embedded'), false);
        const filename = Buffer.alloc(20, 7).toString('base64url') + '.jpg';
        const fileA = path.join(extA.engine, 'Artwork', filename);
        fs.writeFileSync(fileA, jpegA);
        fs.writeFileSync(path.join(extB.engine, 'Artwork', filename), jpegB);
        const ea = ready(acquireS3LocalLibrary(manager, extA.config)).handle;
        const eb = ready(acquireS3LocalLibrary(manager, extB.config)).handle;
        const eh = ready(acquireS3LocalLibrary(manager, emb.config)).handle;
        const fetchedA = readS3LocalArtwork(manager, ea, 1), fetchedB = readS3LocalArtwork(manager, eb, 1);
        const fetchedE = readS3LocalArtwork(manager, eh, 1);
        assert.ok(fetchedA.status === 'ready' && fetchedA.origin === 'external-local');
        assert.ok(fetchedB.status === 'ready' && fetchedB.origin === 'external-local');
        assert.ok(fetchedE.status === 'ready' && fetchedE.origin === 'embedded');
        assert.deepEqual(fetchedA.bytes, jpegA); assert.deepEqual(fetchedB.bytes, jpegB); assert.deepEqual(fetchedE.bytes, png);
        fs.writeFileSync(fileA, Buffer.alloc(32));
        assert.equal(readS3LocalArtwork(manager, ea, 1).status, 'unavailable');
        fs.unlinkSync(fileA);
        assert.equal(readS3LocalArtwork(manager, ea, 1).status, 'unavailable');
        assert.equal(manager.remove(ea), true);
        assert.equal(readS3LocalArtwork(manager, ea, 1).status, 'unavailable');
        assert.equal(readS3LocalArtwork(manager, eb, 1).status, 'ready');
        console.log('Local artwork roots, embedded PNG, missing/malformed image and stale handle isolation: PASS');
    } finally { manager.close(); fs.rmSync(root, { recursive: true, force: true }); }
    console.log('S3-F10B1B local library acquisition: PASS (hardware NONE; temporary fixtures only)');
}
if (require.main === module) {
    try { selfTest(); } catch (error) { console.error(error); process.exitCode = 1; }
}
