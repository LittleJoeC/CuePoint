import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3-multiple-ciphers';
import { StageS3MultiLibraryManager } from './s3-multi-library-manager';
import type { S3LibraryHandle } from './s3-multi-library-manager';
import { resolveS3LocalLibraryFolder } from './s3-local-library-acquisition';
import type { S3LocalLibraryConfig } from './s3-local-library-acquisition';

// F10B3A: isolated local backup/replace primitive. Trusted setup host only.
// The host must enforce the confirmed remote/local association, re-acquire the
// remote snapshot, and obtain explicit operator approval before calling this.
// No network, settings writes, SD writes, automatic synchronization or live use.
// Engine DJ and other database writers MUST be closed. The lock is cooperative
// (Studio only); it is not an OS-enforced lock against external applications.
const MAX_BYTES = 128 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA = /^[0-9a-f]{64}$/;
const BACKUP = /^m\.db\.([0-9a-f-]{36})\.(\d{8}T\d{9}Z)\.([0-9a-f-]{36})\.([0-9a-f]{64})\.bak$/;
export type S3MaintenanceTarget = Readonly<{ databasePath: string; sha256: string; bytes: number }>;
export type S3DatabaseBackup = Readonly<{ name: string; timestamp: string; sha256: string; bytes: number }>;
export type S3MaintenanceResult = Readonly<{
    status: 'unchanged' | 'replaced'; databasePath: string;
    previousSha256: string; currentSha256: string; currentInformationUuid: string | null;
    backupName: string | null; timingAuthorized: false
}>;
function sha(bytes: Buffer): string { return createHash('sha256').update(bytes).digest('hex'); }
function samePath(a: string, b: string): boolean { return path.relative(a, b) === ''; }
function statMaybe(file: string): fs.BigIntStats | null {
    try { return fs.lstatSync(file, { bigint: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
function sameStat(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
    return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
function sameOptional(a: fs.BigIntStats | null, b: fs.BigIntStats | null): boolean {
    return a === null ? b === null : b !== null && sameStat(a, b);
}
function sidecars(file: string): fs.BigIntStats | null {
    for (const s of ['-wal', '-shm']) assert.equal(statMaybe(file + s), null, 'Active or unsupported SQLite sidecar');
    const j = statMaybe(file + '-journal');
    assert.ok(j === null || (j.isFile() && j.size === 0n), 'Nonempty or nonregular rollback journal');
    return j;
}
function target(config: S3LocalLibraryConfig): string {
    assert.ok(UUID.test(config.configurationId), 'Invalid configuration ID');
    return resolveS3LocalLibraryFolder(config.selectedFolder).databasePath;
}
// Raw stable read is intentional: restore must be able to preserve a corrupt
// or zero-length destination. Candidate images are validated separately.
function readStable(file: string): Buffer {
    assert.ok(samePath(fs.realpathSync(file), file), 'Redirected database or backup');
    const before = statMaybe(file); assert.ok(before !== null && before.isFile() && before.size <= BigInt(MAX_BYTES), 'Database or backup outside bounds');
    const fd = fs.openSync(file, 'r');
    try {
        assert.ok(sameStat(before, fs.fstatSync(fd, { bigint: true })), 'File changed before read');
        const bytes = Buffer.alloc(Number(before.size)); let offset = 0;
        while (offset < bytes.length) {
            const n = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
            assert.ok(n > 0, 'File truncated'); offset += n;
        }
        const after = statMaybe(file);
        assert.ok(after && sameStat(before, after) && sameStat(before, fs.fstatSync(fd, { bigint: true })) &&
            samePath(fs.realpathSync(file), file), 'File changed during read');
        return bytes;
    } finally { fs.closeSync(fd); }
}
function readTarget(file: string): Buffer {
    const before = sidecars(file); const bytes = readStable(file);
    assert.ok(sameOptional(before, sidecars(file)), 'SQLite journal changed during read');
    return bytes;
}
export function inspectS3MaintenanceTarget(config: S3LocalLibraryConfig): S3MaintenanceTarget {
    const file = target(config); const bytes = readTarget(file);
    return Object.freeze({ databasePath: file, sha256: sha(bytes), bytes: bytes.length });
}
function validate(image: Buffer): S3LibraryHandle {
    assert.ok(Buffer.isBuffer(image) && image.length >= 512 && image.length <= MAX_BYTES, 'Invalid candidate size');
    const manager = new StageS3MultiLibraryManager();
    try {
        const result = manager.admit({ kind: 'local', configurationId: randomUUID() }, image);
        assert.ok(result.status === 'ready', result.status === 'refused' ? result.reason : 'Invalid database');
        return result.handle;
    } finally { manager.close(); }
}
function writeExclusive(file: string, bytes: Buffer): void {
    const fd = fs.openSync(file, 'wx', 0o600);
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
    catch (error) { try { fs.closeSync(fd); } finally { fs.rmSync(file, { force: true }); } throw error; }
    fs.closeSync(fd);
}
function backupName(config: S3LocalLibraryConfig, digest: string): string {
    const stamp = new Date().toISOString().replace(/[-:.]/g, '');
    return `m.db.${config.configurationId.toLowerCase()}.${stamp}.${randomUUID()}.${digest}.bak`;
}
function backupIdentity(config: S3LocalLibraryConfig, name: string): RegExpExecArray {
    assert.ok(typeof name === 'string' && name.length <= 256, 'Invalid backup name');
    const match = BACKUP.exec(name);
    assert.ok(match && match[1] === config.configurationId.toLowerCase() && UUID.test(match[1]) && UUID.test(match[3]), 'Backup belongs to another configuration or has invalid name');
    return match;
}
export function listS3DatabaseBackups(config: S3LocalLibraryConfig): readonly S3DatabaseBackup[] {
    const folder = path.dirname(target(config)); const rows: S3DatabaseBackup[] = [];
    for (const name of fs.readdirSync(folder)) {
        const m = BACKUP.exec(name);
        if (!m || m[1] !== config.configurationId.toLowerCase() || !UUID.test(m[3])) continue;
        const st = statMaybe(path.join(folder, name));
        if (!st?.isFile() || st.size > BigInt(MAX_BYTES)) continue;
        rows.push(Object.freeze({ name, timestamp: m[2], sha256: m[4], bytes: Number(st.size) }));
    }
    return Object.freeze(rows.sort((a, b) => b.timestamp.localeCompare(a.timestamp) || b.name.localeCompare(a.name)));
}
// F10B3B4C3A: capture the outgoing bytes even for an artwork-only update.
// The trusted setup host may attach an artwork checkpoint to this exact name
// before passing it back to the replacement primitive. No active file changes.
export function createS3DatabaseRecoveryBackup(config: S3LocalLibraryConfig,
    expected: S3MaintenanceTarget): S3DatabaseBackup {
    assert.ok(SHA.test(expected.sha256) && Number.isSafeInteger(expected.bytes) && expected.bytes >= 0,
        'Invalid expected destination');
    const file = target(config);
    assert.ok(samePath(file, expected.databasePath), 'Destination path changed');
    const lock = file + '.stagelinq-maintenance.lock';
    const fd = fs.openSync(lock, 'wx', 0o600);
    let backup: string | null = null;
    try {
        fs.writeFileSync(fd, `${process.pid}\n`); fs.fsyncSync(fd);
        const check = (): Buffer => {
            assert.ok(samePath(target(config), file), 'Destination folder changed');
            const image = readTarget(file);
            assert.ok(image.length === expected.bytes && sha(image) === expected.sha256,
                'Destination changed since confirmation');
            return image;
        };
        // Preserve even corrupt outgoing bytes. A valid database is required
        // separately when constructing its artwork checkpoint.
        const original = check();
        const name = backupName(config, expected.sha256);
        const backupPath = path.join(path.dirname(file), name);
        writeExclusive(backupPath, original); backup = name;
        assert.ok(readStable(backupPath).equals(original), 'Backup verification failed');
        assert.ok(check().equals(original), 'Destination changed during backup');
        const m = backupIdentity(config, name);
        return Object.freeze({ name, timestamp: m[2], sha256: m[4], bytes: original.length });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw Error(`${message}${backup ? `; recovery copy retained in ${backup}; verify before use` : ''}`);
    } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
}

function replace(config: S3LocalLibraryConfig, expected: S3MaintenanceTarget, candidate: Buffer,
    identity: S3LibraryHandle, allowCorruptOriginal: boolean, recoveryBackupName?: string): S3MaintenanceResult {
    assert.ok(SHA.test(expected.sha256) && Number.isSafeInteger(expected.bytes) && expected.bytes >= 0, 'Invalid expected destination');
    const file = target(config); assert.ok(samePath(file, expected.databasePath), 'Destination path changed');
    const folder = path.dirname(file), lock = file + '.stagelinq-maintenance.lock';
    const lockFd = fs.openSync(lock, 'wx', 0o600);
    let staged: string | null = null, backup: string | null = null, renamed = false;
    try {
        fs.writeFileSync(lockFd, `${process.pid}\n`); fs.fsyncSync(lockFd);
        const check = (): Buffer => {
            assert.ok(samePath(target(config), file), 'Destination folder changed');
            const bytes = readTarget(file);
            assert.ok(bytes.length === expected.bytes && sha(bytes) === expected.sha256, 'Destination changed since confirmation');
            return bytes;
        };
        const original = check();
        if (!allowCorruptOriginal) validate(original);
        const digest = identity.sha256;
        assert.ok(candidate.length === identity.imageBytes && sha(candidate) === digest, 'Candidate changed');
        const verifyRecovery = (name: string): void => {
            const m = backupIdentity(config, name);
            assert.equal(m[4], expected.sha256, 'Recovery backup does not match outgoing database');
            assert.ok(readStable(path.join(folder, name)).equals(original), 'Recovery backup verification failed');
        };
        // Reuse only a separately verified, same-configuration backup of the
        // exact outgoing bytes. The host owns the matching artwork checkpoint.
        if (recoveryBackupName !== undefined) {
            verifyRecovery(recoveryBackupName); backup = recoveryBackupName;
        }
        if (digest === expected.sha256) return {
            status: 'unchanged', databasePath: file, previousSha256: digest,
            currentSha256: digest, currentInformationUuid: identity.informationUuid, backupName: null, timingAuthorized: false
        };
        if (backup === null) {
            const name = backupName(config, expected.sha256);
            writeExclusive(path.join(folder, name), original); backup = name;
            verifyRecovery(name);
        }
        const stagePath = path.join(folder, `.m.db.stagelinq-${randomUUID()}.tmp`);
        writeExclusive(stagePath, candidate); staged = stagePath;
        assert.equal(sha(readStable(staged)), digest, 'Staged database verification failed');
        verifyRecovery(backup);
        check(); // last cooperative precondition check; no external writer allowed
        // Same-directory replace. Never unlink the existing database first.
        fs.renameSync(staged, file); renamed = true; staged = null;
        assert.equal(sha(readTarget(file)), digest, 'Installed database verification failed');
        return Object.freeze({
            status: 'replaced', databasePath: file, previousSha256: expected.sha256,
            currentSha256: digest, currentInformationUuid: identity.informationUuid, backupName: backup, timingAuthorized: false
        });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw Error(`${message}${backup ? `; original bytes retained in ${backup}` : ''}${renamed ? '; replacement occurred; inspect before restoring' : ''}`);
    } finally {
        try { if (staged !== null) fs.rmSync(staged, { force: true }); }
        finally { fs.closeSync(lockFd); fs.unlinkSync(lock); }
    }
}
// Trusted caller must prove the exact current remote handle is associated with
// this local configuration. A digest/UUID alone does NOT establish ownership.
export function updateS3LocalWithRemote(config: S3LocalLibraryConfig, expected: S3MaintenanceTarget,
    remote: S3LibraryHandle, bytes: Buffer, recoveryBackupName?: string): S3MaintenanceResult {
    assert.ok(remote.scope.kind === 'remote' && remote.timingAuthorized === false, 'Expected remote library');
    const image = Buffer.from(bytes);
    const identity = validate(image);
    assert.ok(identity.sha256 === remote.sha256 && identity.imageBytes === remote.imageBytes &&
        identity.informationUuid === remote.informationUuid && identity.informationUuid !== null, 'Remote candidate identity mismatch');
    return replace(config, expected, image, identity, false, recoveryBackupName);
}
export function restoreS3LocalFromBackup(config: S3LocalLibraryConfig, expected: S3MaintenanceTarget,
    name: string, recoveryBackupName?: string): S3MaintenanceResult {
    const m = backupIdentity(config, name);
    const file = target(config); assert.ok(samePath(file, expected.databasePath), 'Destination path changed');
    const image = readStable(path.join(path.dirname(file), name));
    assert.equal(sha(image), m[4], 'Backup hash mismatch');
    const identity = validate(image);
    return replace(config, expected, image, identity, true, recoveryBackupName);
}

function selfTest(): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-maintenance-'));
    const manager = new StageS3MultiLibraryManager();
    const fixture = (title: string, withArtwork = false): Buffer => {
        const db = new Database(':memory:');
        try {
            db.exec(`CREATE TABLE Information(id INTEGER PRIMARY KEY, uuid TEXT);
                CREATE TABLE Track(id INTEGER PRIMARY KEY,path TEXT,filename TEXT,title TEXT,artist TEXT,album TEXT,albumArtId INTEGER,originDatabaseUuid TEXT,originTrackId INTEGER,length REAL,bpmAnalyzed REAL);
                CREATE TABLE PerformanceData(trackId INTEGER PRIMARY KEY,trackData BLOB,beatData BLOB,quickCues BLOB,loops BLOB);
                CREATE TABLE AlbumArt(id INTEGER PRIMARY KEY,hash BLOB,albumArt BLOB);`);
            db.prepare('INSERT INTO Information VALUES(1,?)').run(randomUUID());
            db.prepare('INSERT INTO Track(id,path,title) VALUES(1,?,?)').run('Music/Same.flac', title);
            if (withArtwork) {
                db.prepare('INSERT INTO AlbumArt(id,hash) VALUES(1,?)').run(Buffer.alloc(20, 7));
                db.prepare('UPDATE Track SET albumArtId=1 WHERE id=1').run();
            }
            return db.serialize();
        } finally { db.close(); }
    };
    const a = fixture('Local A'), b = fixture('Remote A'), c = fixture('Local B');
    const setup = (name: string, image: Buffer) => { const selectedFolder = path.join(root, name); const folder = path.join(selectedFolder, 'Engine Library', 'Database2'); fs.mkdirSync(folder, { recursive: true }); const file = path.join(folder, 'm.db'); fs.writeFileSync(file, image); return { configurationId: randomUUID(), selectedFolder, file }; };
    try {
        const A = setup('A', a), B = setup('B', c);
        const r = manager.admit({ kind: 'remote', sessionId: randomUUID(), deviceToken: randomUUID(), sourceName: 'A (SD)' }, b);
        assert.ok(r.status === 'ready');
        const old = inspectS3MaintenanceTarget(A);
        const updated = updateS3LocalWithRemote(A, old, r.handle, b); assert.equal(updated.status, 'replaced'); assert.ok(updated.backupName);
        assert.deepEqual(fs.readFileSync(A.file), b); assert.deepEqual(fs.readFileSync(B.file), c);
        const originalBackup = updated.backupName; assert.deepEqual(fs.readFileSync(path.join(path.dirname(A.file), originalBackup)), a);
        assert.equal(listS3DatabaseBackups(A).length, 1); assert.equal(listS3DatabaseBackups(B).length, 0);
        assert.equal(updateS3LocalWithRemote(A, inspectS3MaintenanceTarget(A), r.handle, b).status, 'unchanged');
        const restored = restoreS3LocalFromBackup(A, inspectS3MaintenanceTarget(A), originalBackup); assert.equal(restored.status, 'replaced');
        assert.deepEqual(fs.readFileSync(A.file), a); assert.equal(listS3DatabaseBackups(A).length, 2);
        console.log('Independent update, verified timestamped backups, no-op and restore: PASS');
        assert.throws(() => updateS3LocalWithRemote(A, { ...old, sha256: '0'.repeat(64) }, r.handle, b), /changed since confirmation/);
        assert.throws(() => updateS3LocalWithRemote(A, old, r.handle, c), /identity mismatch/);
        assert.throws(() => restoreS3LocalFromBackup(B, inspectS3MaintenanceTarget(B), originalBackup), /another configuration/);
        assert.throws(() => restoreS3LocalFromBackup(A, old, '../m.db'), /invalid name/);
        assert.deepEqual(fs.readFileSync(A.file), a); assert.deepEqual(fs.readFileSync(B.file), c);
        console.log('Stale destination, wrong candidate and foreign backup refusal: PASS');
        fs.writeFileSync(A.file + '-wal', 'active'); assert.throws(() => updateS3LocalWithRemote(A, old, r.handle, b), /sidecar/); fs.unlinkSync(A.file + '-wal');
        fs.writeFileSync(A.file + '.stagelinq-maintenance.lock', 'locked'); assert.throws(() => updateS3LocalWithRemote(A, old, r.handle, b), /EEXIST/); fs.unlinkSync(A.file + '.stagelinq-maintenance.lock');
        const back = path.join(path.dirname(A.file), originalBackup); fs.writeFileSync(back, c);
        assert.throws(() => restoreS3LocalFromBackup(A, old, originalBackup), /hash mismatch/); fs.writeFileSync(back, a);
        assert.deepEqual(fs.readFileSync(A.file), a);
        console.log('SQLite sidecar, concurrent maintenance and tampered backup refusal: PASS');
        fs.writeFileSync(A.file, Buffer.alloc(0)); const corrupt = inspectS3MaintenanceTarget(A);
        const recovered = restoreS3LocalFromBackup(A, corrupt, originalBackup); assert.ok(recovered.backupName);
        assert.deepEqual(fs.readFileSync(A.file), a); assert.equal(fs.statSync(path.join(path.dirname(A.file), recovered.backupName)).size, 0);
        assert.deepEqual(fs.readFileSync(B.file), c);
        console.log('Corrupt destination recovery preserves its original bytes: PASS');
        const recoveryTarget = inspectS3MaintenanceTarget(A);
        const saved = createS3DatabaseRecoveryBackup(A, recoveryTarget);
        const savedPath = path.join(path.dirname(A.file), saved.name);
        assert.deepEqual(fs.readFileSync(savedPath), a);
        assert.deepEqual(fs.readFileSync(A.file), a);
        const beforeCount = listS3DatabaseBackups(A).length;
        const foreign = createS3DatabaseRecoveryBackup(B, inspectS3MaintenanceTarget(B));
        assert.throws(() => updateS3LocalWithRemote(A, recoveryTarget, r.handle, b, foreign.name), /another configuration/);
        fs.writeFileSync(savedPath, c);
        assert.throws(() => updateS3LocalWithRemote(A, recoveryTarget, r.handle, b, saved.name), /Recovery backup verification failed/);
        fs.writeFileSync(savedPath, a);
        assert.throws(() => createS3DatabaseRecoveryBackup(A, { ...recoveryTarget, sha256: '0'.repeat(64) }), /changed since confirmation/);
        assert.deepEqual(fs.readFileSync(A.file), a);
        assert.equal(listS3DatabaseBackups(A).length, beforeCount);
        // Exact backup name remains the recovery identity of this update.
        const reuse = updateS3LocalWithRemote(A, recoveryTarget, r.handle, b, saved.name);
        assert.equal(reuse.backupName, saved.name);
        assert.equal(listS3DatabaseBackups(A).length, beforeCount);
        assert.deepEqual(fs.readFileSync(A.file), b);
        console.log('Pre-created recovery backup reuse, foreign and tampered backup refusal: PASS');
        const current = inspectS3MaintenanceTarget(A);
        const same = createS3DatabaseRecoveryBackup(A, current);
        const noChange = updateS3LocalWithRemote(A, current, r.handle, b, same.name);
        assert.equal(noChange.status, 'unchanged'); assert.equal(noChange.backupName, null);
        assert.equal(listS3DatabaseBackups(A).length, beforeCount + 1);
        assert.deepEqual(fs.readFileSync(path.join(path.dirname(A.file), same.name)), b);
        const undo = restoreS3LocalFromBackup(A, current, saved.name, same.name);
        assert.equal(undo.backupName, same.name); assert.equal(listS3DatabaseBackups(A).length, beforeCount + 1);
        assert.deepEqual(fs.readFileSync(A.file), a);
        fs.writeFileSync(A.file, Buffer.alloc(0));
        const broken = inspectS3MaintenanceTarget(A);
        const brokenBackup = createS3DatabaseRecoveryBackup(A, broken);
        const recoveredAgain = restoreS3LocalFromBackup(A, broken, saved.name, brokenBackup.name);
        assert.equal(recoveredAgain.backupName, brokenBackup.name);
        assert.equal(fs.statSync(path.join(path.dirname(A.file), brokenBackup.name)).size, 0);
        assert.deepEqual(fs.readFileSync(A.file), a); assert.deepEqual(fs.readFileSync(B.file), c);
        console.log('Artwork-only recovery backup, no-op database update and corrupt outgoing restore: PASS');
        // Test-only imports: production primitives do not depend on artwork
        // components (which themselves depend on these database primitives).
        const { createS3ArtworkCheckpoint, readS3ArtworkCheckpoint } = require('./s3-library-artwork-checkpoint') as typeof import('./s3-library-artwork-checkpoint');
        const { restoreS3ArtworkFromCheckpoint } = require('./s3-library-artwork-restore') as typeof import('./s3-library-artwork-restore');
        const { artworkTestImages } = require('./s3-library-artwork-image') as typeof import('./s3-library-artwork-image');
        const { jpegA, jpegB } = artworkTestImages();
        const oldImage = fixture('Artwork C before', true), newImage = fixture('Artwork C after', true);
        const C = setup('C', oldImage);
        const artFolder = path.join(path.dirname(path.dirname(C.file)), 'Artwork');
        fs.mkdirSync(artFolder);
        const artName = Buffer.alloc(20, 7).toString('base64url') + '.jpg';
        const artPath = path.join(artFolder, artName); fs.writeFileSync(artPath, jpegA);
        const remoteC = manager.admit({ kind: 'remote', sessionId: randomUUID(), deviceToken: randomUUID(), sourceName: 'C (SD)' }, newImage);
        assert.ok(remoteC.status === 'ready');
        const outgoing = inspectS3MaintenanceTarget(C);
        const checkpointBackup = createS3DatabaseRecoveryBackup(C, outgoing);
        const checkpoint = createS3ArtworkCheckpoint(C, outgoing, checkpointBackup.name);
        const updateC = updateS3LocalWithRemote(C, outgoing, remoteC.handle, newImage, checkpointBackup.name);
        assert.equal(updateC.backupName, checkpointBackup.name);
        assert.equal(listS3DatabaseBackups(C).length, 1);
        fs.writeFileSync(artPath, jpegB); // simulate subsequent artwork change
        const afterC = inspectS3MaintenanceTarget(C);
        const undoC = createS3DatabaseRecoveryBackup(C, afterC);
        createS3ArtworkCheckpoint(C, afterC, undoC.name);
        const restoredC = restoreS3LocalFromBackup(C, afterC, checkpointBackup.name, undoC.name);
        assert.equal(restoredC.backupName, undoC.name);
        const restoredArt = restoreS3ArtworkFromCheckpoint(C, inspectS3MaintenanceTarget(C), checkpointBackup.name);
        assert.equal(restoredArt.files[0].status, 'replaced');
        assert.deepEqual(fs.readFileSync(artPath), jpegA);
        assert.deepEqual(fs.readFileSync(C.file), oldImage);
        assert.deepEqual(readS3ArtworkCheckpoint(C, checkpointBackup.name), checkpoint);
        assert.equal(readS3ArtworkCheckpoint(C, undoC.name).files[0].sha256, sha(jpegB));
        assert.equal(listS3DatabaseBackups(C).length, 2);
        console.log('Exact database backup identity linked to artwork checkpoint and undo recovery: PASS');
    } finally { manager.close(); fs.rmSync(root, { recursive: true, force: true }); }
    console.log('S3-F10B3A local database maintenance: PASS (temporary fixtures only)');
}
if (require.main === module) { try { selfTest(); } catch (error) { console.error(error); process.exitCode = 1; } }
