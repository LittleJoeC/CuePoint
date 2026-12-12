import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3-multiple-ciphers';
import { StageS3MultiLibraryManager } from './s3-multi-library-manager';
import { resolveS3LocalLibraryFolder } from './s3-local-library-acquisition';
import type { S3LocalLibraryConfig } from './s3-local-library-acquisition';
import { inspectS3MaintenanceTarget, listS3DatabaseBackups } from './s3-local-library-maintenance';
import type { S3MaintenanceTarget } from './s3-local-library-maintenance';
import { MAX_S3_ARTWORK_BYTES, artworkTestImages } from './s3-library-artwork-image';
import { verifyS3FreshFile } from './s3-fresh-file-verification';

// F10B3B4C1: immutable artwork recovery checkpoint for one exact database
// backup. The trusted setup host must serialize maintenance, close other
// writers and capture BEFORE artwork changes. No automatic restore, network,
// settings, deletion of library files, cross-library matching or timing trust.
const MAX_DB = 128 * 1024 * 1024;
const MAX_TOTAL = 512 * 1024 * 1024;
const MAX_MANIFEST = 4 * 1024 * 1024;
const NAME = /^[A-Za-z0-9_-]{27}\.jpg$/;
const HASH = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type S3ArtworkCheckpointRow = Readonly<{ filename: string; sha256: string | null; bytes: number }>;
export type S3ArtworkCheckpoint = Readonly<{
    version: 1; configurationId: string; backupName: string; databaseSha256: string;
    files: readonly S3ArtworkCheckpointRow[]; embeddedReferences: number; unavailableReferences: number;
    timingAuthorized: false
}>;
type Context = {
    databasePath: string; engineLibrary: string; artworkFolder: string; folder: string;
    databaseSha256: string; names: readonly string[]; embeddedReferences: number; unavailableReferences: number
};
function sha(b: Buffer): string { return createHash('sha256').update(b).digest('hex'); }
function samePath(a: string, b: string): boolean { return path.relative(a, b) === ''; }
function stat(p: string): fs.BigIntStats | null {
    try { return fs.lstatSync(p, { bigint: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
function sameStat(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
    return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
function exactDirectory(p: string): void {
    assert.ok(stat(p)?.isDirectory() && samePath(fs.realpathSync(p), p), 'Checkpoint or artwork directory redirected');
}
function stable(p: string, max: number): Buffer {
    const before = stat(p);
    assert.ok(before !== null && before.isFile() && before.size <= BigInt(max) && samePath(fs.realpathSync(p), p), 'Unsafe or oversized recovery file');
    const fd = fs.openSync(p, 'r');
    try {
        assert.ok(sameStat(before, fs.fstatSync(fd, { bigint: true })), 'Recovery file changed before read');
        const b = Buffer.alloc(Number(before.size));
        for (let offset = 0; offset < b.length;) {
            const n = fs.readSync(fd, b, offset, b.length - offset, offset);
            assert.ok(n > 0, 'Recovery file truncated'); offset += n;
        }
        const after = stat(p);
        assert.ok(after !== null && sameStat(before, after) && sameStat(before, fs.fstatSync(fd, { bigint: true })) &&
            samePath(fs.realpathSync(p), p), 'Recovery file changed during read');
        return b;
    } finally { fs.closeSync(fd); }
}
function write(p: string, b: Buffer): void {
    const fd = fs.openSync(p, 'wx', 0o600);
    try { fs.writeFileSync(fd, b); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    verifyS3FreshFile(p, b, b.length);
}
function context(config: S3LocalLibraryConfig, backupName: string): Context {
    assert.ok(UUID.test(config.configurationId), 'Invalid configuration ID');
    const p = resolveS3LocalLibraryFolder(config.selectedFolder);
    const rows = listS3DatabaseBackups(config).filter(b => b.name === backupName);
    assert.equal(rows.length, 1, 'Database backup not listed for selected configuration');
    const b = rows[0], file = path.join(path.dirname(p.databasePath), b.name);
    const image = stable(file, MAX_DB);
    assert.ok(image.length === b.bytes && sha(image) === b.sha256, 'Database backup verification failed');
    const manager = new StageS3MultiLibraryManager();
    try {
        const admitted = manager.admit({ kind: 'local', configurationId: config.configurationId }, image);
        assert.ok(admitted.status === 'ready', admitted.status === 'refused' ? admitted.reason : 'Invalid database backup');
        const m = manager.listExternalArtwork(admitted.handle);
        assert.ok(m.status === 'ready', m.status === 'refused' ? m.reason : 'Artwork manifest refused');
        const names = m.files.map(f => f.filename);
        assert.ok(names.every(n => NAME.test(n)) && new Set(names.map(n => n.toLowerCase())).size === names.length, 'Unsafe artwork manifest');
        return {
            databasePath: p.databasePath, engineLibrary: p.engineLibrary,
            artworkFolder: path.join(p.engineLibrary, 'Artwork'), folder: file + '.artwork', databaseSha256: b.sha256,
            names, embeddedReferences: m.embeddedReferences, unavailableReferences: m.unavailableReferences
        };
    } finally { manager.close(); }
}
function checkTarget(config: S3LocalLibraryConfig, expected: S3MaintenanceTarget, c: Context): void {
    const now = inspectS3MaintenanceTarget(config), p = resolveS3LocalLibraryFolder(config.selectedFolder);
    assert.ok(samePath(now.databasePath, expected.databasePath) && samePath(now.databasePath, c.databasePath) &&
        samePath(p.engineLibrary, c.engineLibrary) && now.sha256 === expected.sha256 && now.bytes === expected.bytes,
        'Active database changed during checkpoint');
}
function readArtwork(c: Context, name: string): Buffer | null {
    if (stat(c.artworkFolder) === null) return null;
    exactDirectory(c.artworkFolder);
    assert.ok(!fs.readdirSync(c.artworkFolder).some(n => n !== name && n.toLowerCase() === name.toLowerCase()), 'Case-colliding artwork filename');
    const file = path.join(c.artworkFolder, name);
    return stat(file) === null ? null : stable(file, MAX_S3_ARTWORK_BYTES);
}
function freeze(m: S3ArtworkCheckpoint): S3ArtworkCheckpoint {
    return Object.freeze({ ...m, files: Object.freeze(m.files.map(r => Object.freeze({ ...r }))) });
}
// A manifest is published last, exclusively, and its filename carries its
// digest. Partial directories are retained and never treated as complete.
export function createS3ArtworkCheckpoint(config: S3LocalLibraryConfig, expected: S3MaintenanceTarget,
    backupName: string): S3ArtworkCheckpoint {
    const c = context(config, backupName);
    const lock = c.databasePath + '.stagelinq-maintenance.lock';
    const fd = fs.openSync(lock, 'wx', 0o600);
    let created = false;
    try {
        fs.writeFileSync(fd, `${process.pid}\n`); fs.fsyncSync(fd);
        checkTarget(config, expected, c);
        fs.mkdirSync(c.folder); created = true; exactDirectory(c.folder);
        const files: S3ArtworkCheckpointRow[] = []; let total = 0;
        for (const filename of c.names) {
            const b = readArtwork(c, filename);
            if (b === null) { files.push({ filename, sha256: null, bytes: 0 }); continue; }
            assert.ok((total += b.length) <= MAX_TOTAL, 'Artwork checkpoint byte budget exceeded');
            exactDirectory(c.folder); write(path.join(c.folder, filename), b);
            files.push({ filename, sha256: sha(b), bytes: b.length });
        }
        // Verify the originals still agree before publishing the manifest.
        for (const row of files) {
            const b = readArtwork(c, row.filename);
            assert.ok(row.sha256 === null ? b === null : b !== null && b.length === row.bytes && sha(b) === row.sha256,
                'Artwork changed during checkpoint');
        }
        checkTarget(config, expected, c);
        const m: S3ArtworkCheckpoint = freeze({
            version: 1, configurationId: config.configurationId,
            backupName, databaseSha256: c.databaseSha256, files, embeddedReferences: c.embeddedReferences,
            unavailableReferences: c.unavailableReferences, timingAuthorized: false
        });
        const bytes = Buffer.from(JSON.stringify(m)); assert.ok(bytes.length <= MAX_MANIFEST, 'Checkpoint manifest too large');
        exactDirectory(c.folder); write(path.join(c.folder, `checkpoint.${sha(bytes)}.json`), bytes);
        return readS3ArtworkCheckpoint(config, backupName);
    } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        throw Error(`${why}${created ? `; recovery checkpoint files retained at ${c.folder}; verify before use` : ''}`);
    } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
}
function fields(o: unknown, keys: readonly string[]): boolean {
    return o !== null && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length === keys.length &&
        keys.every(k => Object.prototype.hasOwnProperty.call(o, k));
}
export function readS3ArtworkCheckpoint(config: S3LocalLibraryConfig, backupName: string): S3ArtworkCheckpoint {
    const c = context(config, backupName);
    exactDirectory(c.folder);
    const entries = fs.readdirSync(c.folder);
    const manifests = entries.filter(n => /^checkpoint\.[0-9a-f]{64}\.json$/.test(n));
    assert.equal(manifests.length, 1, 'Incomplete or ambiguous artwork checkpoint');
    const name = manifests[0], bytes = stable(path.join(c.folder, name), MAX_MANIFEST);
    assert.equal(name, `checkpoint.${sha(bytes)}.json`, 'Checkpoint manifest hash mismatch');
    const m = JSON.parse(bytes.toString('utf8')) as S3ArtworkCheckpoint;
    assert.ok(fields(m, ['version', 'configurationId', 'backupName', 'databaseSha256', 'files', 'embeddedReferences', 'unavailableReferences', 'timingAuthorized']) &&
        m.version === 1 && m.configurationId === config.configurationId && m.backupName === backupName && m.databaseSha256 === c.databaseSha256 &&
        m.embeddedReferences === c.embeddedReferences && m.unavailableReferences === c.unavailableReferences && m.timingAuthorized === false &&
        Array.isArray(m.files) && m.files.length === c.names.length, 'Checkpoint identity or manifest mismatch');
    const expected = new Set([name]); let total = 0;
    for (let i = 0; i < m.files.length; i++) {
        const r: S3ArtworkCheckpointRow = m.files[i];
        assert.ok(fields(r, ['filename', 'sha256', 'bytes']) && r.filename === c.names[i] && NAME.test(r.filename) &&
            Number.isSafeInteger(r.bytes) && r.bytes >= 0 && r.bytes <= MAX_S3_ARTWORK_BYTES, 'Invalid artwork checkpoint row');
        if (r.sha256 === null) { assert.equal(r.bytes, 0); continue; }
        assert.ok(typeof r.sha256 === 'string' && HASH.test(r.sha256), 'Invalid artwork checkpoint digest');
        assert.ok((total += r.bytes) <= MAX_TOTAL, 'Artwork checkpoint byte budget exceeded');
        const b = stable(path.join(c.folder, r.filename), MAX_S3_ARTWORK_BYTES);
        assert.ok(b.length === r.bytes && sha(b) === r.sha256, 'Artwork checkpoint hash mismatch');
        expected.add(r.filename);
    }
    assert.ok(entries.length === expected.size && entries.every(n => expected.has(n)), 'Unexpected checkpoint files');
    return freeze(m);
}

function selfTest(): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-artwork-checkpoint-'));
    const { jpegA, jpegB, png } = artworkTestImages();
    const hash = Buffer.alloc(20, 7), absentHash = Buffer.alloc(20, 8);
    const name = hash.toString('base64url') + '.jpg', absent = absentHash.toString('base64url') + '.jpg';
    function fixture(): Buffer {
        const db = new Database(':memory:');
        try {
            db.exec(`CREATE TABLE Information(id INTEGER PRIMARY KEY, uuid TEXT);
                CREATE TABLE Track(id INTEGER PRIMARY KEY,path TEXT,filename TEXT,title TEXT,artist TEXT,album TEXT,albumArtId INTEGER,originDatabaseUuid TEXT,originTrackId INTEGER,length REAL,bpmAnalyzed REAL);
                CREATE TABLE PerformanceData(trackId INTEGER PRIMARY KEY,trackData BLOB,beatData BLOB,quickCues BLOB,loops BLOB);
                CREATE TABLE AlbumArt(id INTEGER PRIMARY KEY,hash BLOB,albumArt BLOB);`);
            db.prepare('INSERT INTO Information VALUES(1,?)').run(randomUUID());
            const t = db.prepare('INSERT INTO Track(id,path,albumArtId) VALUES(?,?,?)');
            [1, 2, 3].forEach(i => t.run(i, `Music/${i}.flac`, i));
            const a = db.prepare('INSERT INTO AlbumArt VALUES(?,?,?)');
            a.run(1, hash, null); a.run(2, absentHash, null); a.run(3, null, png);
            return db.serialize();
        } finally { db.close(); }
    }
    const image = fixture();
    const setup = (folder: string, art: Buffer) => {
        const config = { configurationId: randomUUID(), selectedFolder: path.join(root, folder) };
        const dbDir = path.join(config.selectedFolder, 'Engine Library', 'Database2'), artwork = path.join(path.dirname(dbDir), 'Artwork');
        fs.mkdirSync(dbDir, { recursive: true }); fs.mkdirSync(artwork);
        const db = path.join(dbDir, 'm.db'); fs.writeFileSync(db, image); fs.writeFileSync(path.join(artwork, name), art);
        const backup = () => { const n = `m.db.${config.configurationId}.20261125T120000000Z.${randomUUID()}.${sha(image)}.bak`; fs.writeFileSync(path.join(dbDir, n), image, { flag: 'wx' }); return n; };
        return { config, dbDir, artwork, db, backup, target: () => inspectS3MaintenanceTarget(config) };
    };
    try {
        const A = setup('A', jpegA), B = setup('B', jpegB);
        const a = A.backup(), b = B.backup();
        const ma = createS3ArtworkCheckpoint(A.config, A.target(), a), mb = createS3ArtworkCheckpoint(B.config, B.target(), b);
        assert.deepEqual(ma.files, [{ filename: name, sha256: sha(jpegA), bytes: jpegA.length }, { filename: absent, sha256: null, bytes: 0 }]);
        assert.equal(ma.embeddedReferences, 1); assert.equal(mb.files[0].sha256, sha(jpegB));
        fs.writeFileSync(path.join(A.artwork, name), jpegB);
        assert.deepEqual(readS3ArtworkCheckpoint(A.config, a), ma);
        assert.deepEqual(fs.readFileSync(path.join(A.dbDir, a + '.artwork', name)), jpegA);
        assert.throws(() => readS3ArtworkCheckpoint(B.config, a), /not listed/);
        assert.throws(() => createS3ArtworkCheckpoint(A.config, A.target(), a), /EEXIST/);
        console.log('Independent backup-scoped checkpoints, missing/embedded artwork and immutable recovery: PASS');
        const old = Buffer.from('damaged original'); fs.writeFileSync(path.join(A.artwork, name), old);
        const corrupt = A.backup(); const mc = createS3ArtworkCheckpoint(A.config, A.target(), corrupt);
        assert.equal(mc.files[0].sha256, sha(old));
        fs.writeFileSync(path.join(A.dbDir, corrupt + '.artwork', name), jpegA);
        assert.throws(() => readS3ArtworkCheckpoint(A.config, corrupt), /hash mismatch/);
        const mfile = fs.readdirSync(path.join(B.dbDir, b + '.artwork')).find(n => n.endsWith('.json'))!;
        fs.appendFileSync(path.join(B.dbDir, b + '.artwork', mfile), ' ');
        assert.throws(() => readS3ArtworkCheckpoint(B.config, b), /manifest hash mismatch/);
        console.log('Corrupt original preservation, tampered artwork and manifest refusal: PASS');
        const partial = A.backup(); fs.mkdirSync(path.join(A.dbDir, partial + '.artwork'));
        assert.throws(() => readS3ArtworkCheckpoint(A.config, partial), /Incomplete/);
        const unsafe = A.backup(); const alias = name.toLowerCase() === name ? name.toUpperCase() : name.toLowerCase();
        fs.renameSync(path.join(A.artwork, name), path.join(A.artwork, alias));
        assert.throws(() => createS3ArtworkCheckpoint(A.config, A.target(), unsafe), /Case-colliding.*retained/);
        assert.throws(() => readS3ArtworkCheckpoint(A.config, unsafe), /Incomplete/);
        fs.renameSync(path.join(A.artwork, alias), path.join(A.artwork, name));
        const stale = A.backup(), expected = A.target(); fs.writeFileSync(A.db, fixture());
        assert.throws(() => createS3ArtworkCheckpoint(A.config, expected, stale), /Active database changed/);
        assert.equal(fs.existsSync(path.join(A.dbDir, stale + '.artwork')), false);
        const lock = A.db + '.stagelinq-maintenance.lock'; fs.writeFileSync(lock, 'busy');
        assert.throws(() => createS3ArtworkCheckpoint(A.config, A.target(), stale), /EEXIST/); fs.unlinkSync(lock);
        fs.writeFileSync(path.join(A.dbDir, stale), Buffer.alloc(image.length));
        assert.throws(() => createS3ArtworkCheckpoint(A.config, A.target(), stale), /backup verification failed/);
        console.log('Partial checkpoint, unsafe filename, stale database, lock and tampered backup refusal: PASS');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
    console.log('S3-F10B3B4C1 artwork recovery checkpoint: PASS (temporary fixtures only)');
}
if (require.main === module) selfTest();
