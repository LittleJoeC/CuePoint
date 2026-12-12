import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3-multiple-ciphers';
import { readS3ArtworkCheckpoint, createS3ArtworkCheckpoint } from './s3-library-artwork-checkpoint';
import type { S3ArtworkCheckpointRow } from './s3-library-artwork-checkpoint';
import { inspectS3MaintenanceTarget, restoreS3LocalFromBackup } from './s3-local-library-maintenance';
import type { S3MaintenanceTarget } from './s3-local-library-maintenance';
import { resolveS3LocalLibraryFolder } from './s3-local-library-acquisition';
import type { S3LocalLibraryConfig } from './s3-local-library-acquisition';
import { MAX_S3_ARTWORK_BYTES, artworkTestImages } from './s3-library-artwork-image';
import { verifyS3FreshFile } from './s3-fresh-file-verification';

// F10B3B4C2: trusted, offline, explicitly approved artwork recovery AFTER the
// selected database has been restored and verified. The setup host must exclude
// all other writers, serialize operations and checkpoint the outgoing database's
// artwork BEFORE calling this. The lock is cooperative. No SD, music, settings
// or timing writes. Missing checkpoint entries never cause file deletion.
export type S3ArtworkRestoreRow = Readonly<{
    filename: string; status: 'installed' | 'replaced' | 'unchanged' | 'missing-retained' | 'missing';
    backupName: string | null; currentSha256: string | null
}>;
export type S3ArtworkRestoreResult = Readonly<{
    configurationId: string; backupName: string; operationId: string;
    files: readonly S3ArtworkRestoreRow[]; timingAuthorized: false
}>;
const NAME = /^[A-Za-z0-9_-]{27}\.jpg$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function sha(bytes: Buffer): string { return createHash('sha256').update(bytes).digest('hex'); }
function samePath(a: string, b: string): boolean { return path.relative(a, b) === ''; }
function stat(p: string): fs.BigIntStats | null {
    try { return fs.lstatSync(p, { bigint: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
function sameStat(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
    return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
function sameOptional(a: fs.BigIntStats | null, b: fs.BigIntStats | null): boolean {
    return a === null ? b === null : b !== null && sameStat(a, b);
}
function journal(file: string): fs.BigIntStats | null {
    for (const s of ['-wal', '-shm']) assert.equal(stat(file + s), null, 'Active SQLite sidecar');
    const j = stat(file + '-journal');
    assert.ok(j === null || (j.isFile() && j.size === 0n), 'Active or unsupported rollback journal');
    return j;
}
function exactDirectory(p: string): void {
    assert.ok(stat(p)?.isDirectory() && samePath(fs.realpathSync(p), p), 'Artwork or checkpoint folder redirected');
}
function stable(file: string): Buffer {
    const before = stat(file);
    assert.ok(before !== null && before.isFile() && before.size <= BigInt(MAX_S3_ARTWORK_BYTES) &&
        samePath(fs.realpathSync(file), file), 'Unsafe or oversized artwork file');
    const fd = fs.openSync(file, 'r');
    try {
        assert.ok(sameStat(before, fs.fstatSync(fd, { bigint: true })), 'Artwork changed before read');
        const bytes = Buffer.alloc(Number(before.size));
        for (let offset = 0; offset < bytes.length;) {
            const n = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
            assert.ok(n > 0, 'Artwork truncated'); offset += n;
        }
        const after = stat(file);
        assert.ok(after !== null && sameStat(before, after) && sameStat(before, fs.fstatSync(fd, { bigint: true })) &&
            samePath(fs.realpathSync(file), file), 'Artwork changed during read');
        return bytes;
    } finally { fs.closeSync(fd); }
}
function writeExclusive(file: string, bytes: Buffer): void {
    const fd = fs.openSync(file, 'wx', 0o600);
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    verifyS3FreshFile(file, bytes, MAX_S3_ARTWORK_BYTES);
}
function readLocal(folder: string, name: string): Buffer | null {
    assert.ok(NAME.test(name), 'Unsafe artwork filename');
    if (stat(folder) === null) return null;
    exactDirectory(folder);
    assert.ok(!fs.readdirSync(folder).some(n => n !== name && n.toLowerCase() === name.toLowerCase()), 'Case-colliding artwork filename');
    const file = path.join(folder, name);
    return stat(file) === null ? null : stable(file);
}
function readRecovery(folder: string, row: S3ArtworkCheckpointRow): Buffer {
    assert.ok(NAME.test(row.filename) && row.sha256 !== null, 'Missing recovery image');
    exactDirectory(folder);
    const bytes = stable(path.join(folder, row.filename));
    assert.ok(bytes.length === row.bytes && sha(bytes) === row.sha256, 'Artwork checkpoint hash mismatch');
    return bytes; // preserve exact original bytes, including malformed images
}
function sameBytes(a: Buffer | null, b: Buffer | null): boolean {
    return a === null ? b === null : b !== null && a.equals(b);
}
// expected must describe the actual restored database, not the outgoing image.
// Preflight all checkpoint bytes and destinations before any artwork mutation.
// Per-file backups are durable before replacement; this is not a transaction
// across all images. A partial failure reports progress and retains recovery.
export function restoreS3ArtworkFromCheckpoint(config: S3LocalLibraryConfig, expected: S3MaintenanceTarget,
    backupName: string, operationId: string = randomUUID()): S3ArtworkRestoreResult {
    assert.ok(UUID.test(config.configurationId) && UUID.test(operationId), 'Invalid maintenance identity');
    const p = resolveS3LocalLibraryFolder(config.selectedFolder);
    assert.ok(samePath(p.databasePath, expected.databasePath), 'Wrong restoration destination');
    const lock = p.databasePath + '.stagelinq-maintenance.lock';
    const fd = fs.openSync(lock, 'wx', 0o600);
    const results: S3ArtworkRestoreRow[] = [];
    let activeBackup: string | null = null, activeFile: string | null = null, attempted = false;
    try {
        fs.writeFileSync(fd, `${process.pid}\n`); fs.fsyncSync(fd);
        const before = stat(p.databasePath), j = journal(p.databasePath);
        assert.ok(before !== null && before.isFile(), 'Database missing');
        const actual = inspectS3MaintenanceTarget(config);
        assert.ok(samePath(actual.databasePath, expected.databasePath) && actual.sha256 === expected.sha256 && actual.bytes === expected.bytes,
            'Restored database changed');
        const checkpoint = readS3ArtworkCheckpoint(config, backupName);
        assert.equal(checkpoint.databaseSha256, actual.sha256, 'Checkpoint does not match restored database');
        const source = path.join(path.dirname(p.databasePath), checkpoint.backupName + '.artwork');
        const folder = path.join(p.engineLibrary, 'Artwork');
        const guard = (): void => {
            const now = resolveS3LocalLibraryFolder(config.selectedFolder), st = stat(p.databasePath);
            assert.ok(samePath(now.databasePath, p.databasePath) && samePath(now.engineLibrary, p.engineLibrary) &&
                st !== null && sameStat(before, st) && sameOptional(j, journal(p.databasePath)), 'Restored database changed during artwork recovery');
            exactDirectory(source);
            if (stat(folder) !== null) exactDirectory(folder);
        };
        guard();
        // Validate local names/bytes without accumulating the entire batch in RAM.
        const originals = new Map<string, string | null>();
        for (const row of checkpoint.files) {
            const old = readLocal(folder, row.filename);
            originals.set(row.filename, old === null ? null : sha(old));
            if (row.sha256 !== null) readRecovery(source, row);
        }
        guard();
        for (const row of checkpoint.files) {
            activeFile = row.filename; activeBackup = null; attempted = false;
            guard();
            const old = readLocal(folder, row.filename), oldHash = old === null ? null : sha(old);
            assert.equal(oldHash, originals.get(row.filename), 'Local artwork changed since recovery preflight');
            const record = (status: S3ArtworkRestoreRow['status'], currentSha256: string | null): void => {
                results.push(Object.freeze({ filename: row.filename, status, backupName: activeBackup, currentSha256 }));
            };
            if (row.sha256 === null) { record(old === null ? 'missing' : 'missing-retained', oldHash); continue; }
            const bytes = readRecovery(source, row);
            if (old !== null && old.equals(bytes)) { record('unchanged', oldHash); continue; }
            if (stat(folder) === null) fs.mkdirSync(folder);
            exactDirectory(folder);
            const recovery = old ?? bytes;
            const stamp = new Date().toISOString().replace(/[-:.]/g, '');
            const name = `${row.filename}.${config.configurationId.toLowerCase()}.${stamp}.${operationId}.${randomUUID()}.${sha(recovery)}.bak`;
            activeBackup = name;
            writeExclusive(path.join(folder, name), recovery);
            const check = (): void => {
                guard(); exactDirectory(folder);
                assert.ok(sameBytes(readLocal(folder, row.filename), old), 'Local artwork changed during recovery');
                assert.ok(readRecovery(source, row).equals(bytes), 'Artwork recovery source changed');
            };
            const destination = path.join(folder, row.filename);
            if (old === null) { check(); attempted = true; writeExclusive(destination, bytes); }
            else {
                const staged = path.join(folder, `.stagelinq-restore-${randomUUID()}.tmp`);
                // Only remove a temp file we successfully created ourselves.
                const stageFd = fs.openSync(staged, 'wx', 0o600);
                let renamed = false;
                try {
                    try { fs.writeFileSync(stageFd, bytes); fs.fsyncSync(stageFd); } finally { fs.closeSync(stageFd); }
                    verifyS3FreshFile(staged, bytes, MAX_S3_ARTWORK_BYTES);
                    check(); attempted = true; fs.renameSync(staged, destination); renamed = true;
                } finally { if (!renamed) fs.rmSync(staged, { force: true }); }
            }
            verifyS3FreshFile(destination, bytes, MAX_S3_ARTWORK_BYTES);
            record(old === null ? 'installed' : 'replaced', row.sha256);
        }
        guard();
        return Object.freeze({
            configurationId: config.configurationId, backupName, operationId,
            files: Object.freeze(results), timingAuthorized: false
        });
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw Error(`${reason}; artwork recovery processed ${results.length} entries${activeFile ? `; current file ${activeFile}` : ''}${activeBackup ? `; recovery copy path ${activeBackup} (verify before use)` : ''}${attempted ? '; write attempted, inspect destination before retry' : ''}; retained backups are not removed`);
    } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
}

function selfTest(): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-artwork-restore-'));
    const { jpegA, jpegB } = artworkTestImages();
    const hashes = [7, 8, 9].map(i => Buffer.alloc(20, i));
    const [one, two, three] = hashes.map(h => h.toString('base64url') + '.jpg');
    function fixture(): Buffer {
        const db = new Database(':memory:');
        try {
            db.exec(`CREATE TABLE Information(id INTEGER PRIMARY KEY, uuid TEXT);
                CREATE TABLE Track(id INTEGER PRIMARY KEY,path TEXT,filename TEXT,title TEXT,artist TEXT,album TEXT,albumArtId INTEGER,originDatabaseUuid TEXT,originTrackId INTEGER,length REAL,bpmAnalyzed REAL);
                CREATE TABLE PerformanceData(trackId INTEGER PRIMARY KEY,trackData BLOB,beatData BLOB,quickCues BLOB,loops BLOB);
                CREATE TABLE AlbumArt(id INTEGER PRIMARY KEY,hash BLOB,albumArt BLOB);`);
            db.prepare('INSERT INTO Information VALUES(1,?)').run(randomUUID());
            hashes.forEach((h, i) => {
                db.prepare('INSERT INTO AlbumArt VALUES(?,?,NULL)').run(i + 1, h);
                db.prepare('INSERT INTO Track(id,path,albumArtId) VALUES(?,?,?)').run(i + 1, `Music/${i}.flac`, i + 1);
            });
            return db.serialize();
        } finally { db.close(); }
    }
    const image = fixture();
    const setup = (name: string, art: Buffer) => {
        const config = { configurationId: randomUUID(), selectedFolder: path.join(root, name) };
        const dbDir = path.join(config.selectedFolder, 'Engine Library', 'Database2'), folder = path.join(path.dirname(dbDir), 'Artwork');
        fs.mkdirSync(dbDir, { recursive: true }); fs.mkdirSync(folder);
        const db = path.join(dbDir, 'm.db'); fs.writeFileSync(db, image);
        fs.writeFileSync(path.join(folder, one), art); fs.writeFileSync(path.join(folder, two), Buffer.from('malformed original'));
        const backup = `m.db.${config.configurationId}.20261125T120000000Z.${randomUUID()}.${sha(image)}.bak`;
        fs.writeFileSync(path.join(dbDir, backup), image, { flag: 'wx' });
        const target = () => inspectS3MaintenanceTarget(config);
        createS3ArtworkCheckpoint(config, target(), backup);
        return { config, folder, db, dbDir, backup, target };
    };
    try {
        const A = setup('A', jpegA), B = setup('B', jpegB);
        const original = Buffer.from('current corrupt image');
        fs.writeFileSync(path.join(A.folder, one), original); fs.unlinkSync(path.join(A.folder, two));
        fs.writeFileSync(path.join(A.folder, three), jpegB);
        const extra = path.join(A.folder, 'older-unreferenced.jpg'); fs.writeFileSync(extra, jpegA);
        // Exercise normal database restoration before artwork recovery.
        fs.writeFileSync(A.db, fixture());
        assert.throws(() => restoreS3ArtworkFromCheckpoint(A.config, A.target(), A.backup), /does not match/);
        assert.deepEqual(fs.readFileSync(path.join(A.folder, one)), original);
        const dbRestore = restoreS3LocalFromBackup(A.config, A.target(), A.backup); assert.ok(dbRestore.backupName);
        const result = restoreS3ArtworkFromCheckpoint(A.config, A.target(), A.backup);
        assert.deepEqual(result.files.map(r => r.status), ['replaced', 'installed', 'missing-retained']);
        assert.ok(result.files[0].backupName && result.files[1].backupName);
        assert.deepEqual(fs.readFileSync(path.join(A.folder, result.files[0].backupName)), original);
        assert.deepEqual(fs.readFileSync(path.join(A.folder, result.files[1].backupName)), Buffer.from('malformed original'));
        assert.deepEqual(fs.readFileSync(path.join(A.folder, one)), jpegA);
        assert.deepEqual(fs.readFileSync(path.join(A.folder, two)), Buffer.from('malformed original'));
        assert.deepEqual(fs.readFileSync(path.join(A.folder, three)), jpegB); assert.deepEqual(fs.readFileSync(extra), jpegA);
        assert.deepEqual(fs.readFileSync(path.join(B.folder, one)), jpegB);
        const repeat = restoreS3ArtworkFromCheckpoint(A.config, A.target(), A.backup);
        assert.deepEqual(repeat.files.map(r => r.status), ['unchanged', 'unchanged', 'missing-retained']);
        assert.ok(repeat.files.every(r => r.backupName === null));
        console.log('Restored database identity, independent artwork recovery, undo backups and retained extras: PASS');
        assert.throws(() => restoreS3ArtworkFromCheckpoint(B.config, B.target(), A.backup), /not listed/);
        fs.writeFileSync(path.join(A.folder, one), jpegB);
        const checkpointImage = path.join(A.dbDir, A.backup + '.artwork', two);
        fs.writeFileSync(checkpointImage, jpegB);
        assert.throws(() => restoreS3ArtworkFromCheckpoint(A.config, A.target(), A.backup), /hash mismatch/);
        assert.deepEqual(fs.readFileSync(path.join(A.folder, one)), jpegB);
        fs.writeFileSync(checkpointImage, Buffer.from('malformed original'));
        const alias = two.toLowerCase() === two ? two.toUpperCase() : two.toLowerCase();
        fs.renameSync(path.join(A.folder, two), path.join(A.folder, alias));
        assert.throws(() => restoreS3ArtworkFromCheckpoint(A.config, A.target(), A.backup), /Case-colliding/);
        assert.deepEqual(fs.readFileSync(path.join(A.folder, one)), jpegB);
        fs.renameSync(path.join(A.folder, alias), path.join(A.folder, two));
        console.log('Foreign and tampered checkpoint, case alias and whole-batch preflight refusal: PASS');
        const lock = A.db + '.stagelinq-maintenance.lock'; fs.writeFileSync(lock, 'busy');
        assert.throws(() => restoreS3ArtworkFromCheckpoint(A.config, A.target(), A.backup), /EEXIST/); fs.unlinkSync(lock);
        const expected = A.target(); fs.writeFileSync(A.db + '-wal', 'active');
        assert.throws(() => restoreS3ArtworkFromCheckpoint(A.config, expected, A.backup), /sidecar/); fs.unlinkSync(A.db + '-wal');
        fs.writeFileSync(A.db, fixture());
        assert.throws(() => restoreS3ArtworkFromCheckpoint(A.config, expected, A.backup), /changed/);
        assert.deepEqual(fs.readFileSync(path.join(A.folder, one)), jpegB);
        assert.equal(fs.existsSync(lock), false);
        console.log('Concurrent maintenance, SQLite sidecar and stale destination refusal: PASS');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
    console.log('S3-F10B3B4C2 protected artwork restoration: PASS (temporary fixtures only)');
}
if (require.main === module) selfTest();
