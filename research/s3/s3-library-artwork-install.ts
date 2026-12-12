import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3-multiple-ciphers';
import { StageS3MultiLibraryManager } from './s3-multi-library-manager';
import type { S3LibraryHandle, S3ExternalArtworkReference } from './s3-multi-library-manager';
import type { S3ArtworkBatchFile } from './s3-library-artwork-batch';
import { acquireS3LocalLibrary, resolveS3LocalLibraryFolder } from './s3-local-library-acquisition';
import type { S3LocalLibraryConfig } from './s3-local-library-acquisition';
import { inspectS3MaintenanceTarget } from './s3-local-library-maintenance';
import { artworkTestImages, jpegCandidateAccepted, MAX_S3_ARTWORK_BYTES } from './s3-library-artwork-image';
import { verifyS3FreshFile } from './s3-fresh-file-verification';

// F10B3B4B: setup-only artwork installation AFTER a confirmed database
// update/download. The trusted caller must bind the exact local configuration
// and remote handle to that approval; equal hashes alone are not authorization.
// All other writers (including Engine DJ) must be closed. The maintenance lock
// is cooperative, not an OS lock against outside writers. No network, settings,
// SD, music or timing writes. Never prune old artwork or backups.
type Inventory = Pick<StageS3MultiLibraryManager, 'list' | 'listExternalArtwork'>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME = /^[A-Za-z0-9_-]{27}\.jpg$/;
export type S3ArtworkInstallResult = Readonly<{
    status: 'installed' | 'replaced' | 'unchanged'; configurationId: string;
    operationId: string; filename: string; currentSha256: string;
    previousSha256: string | null; backupName: string | null; timingAuthorized: false
}>;
function digest(bytes: Buffer): string { return createHash('sha256').update(bytes).digest('hex'); }
function samePath(a: string, b: string): boolean { return path.relative(a, b) === ''; }
function statMaybe(file: string): fs.BigIntStats | null {
    try { return fs.lstatSync(file, { bigint: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
function sameStat(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
    return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
        a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
function sameOptional(a: fs.BigIntStats | null, b: fs.BigIntStats | null): boolean {
    return a === null ? b === null : b !== null && sameStat(a, b);
}
function journal(file: string): fs.BigIntStats | null {
    for (const suffix of ['-wal', '-shm']) assert.equal(statMaybe(file + suffix), null, 'Active SQLite sidecar');
    const j = statMaybe(file + '-journal');
    assert.ok(j === null || (j.isFile() && j.size === 0n), 'Active or unsupported rollback journal');
    return j;
}
function readStable(file: string): Buffer {
    const before = statMaybe(file);
    assert.ok(before && before.isFile() && before.size <= BigInt(MAX_S3_ARTWORK_BYTES), 'Artwork outside bounds or not a regular file');
    assert.ok(samePath(fs.realpathSync(file), file), 'Redirected artwork file');
    const fd = fs.openSync(file, 'r');
    try {
        assert.ok(sameStat(before, fs.fstatSync(fd, { bigint: true })), 'Artwork changed before read');
        const bytes = Buffer.alloc(Number(before.size)); let offset = 0;
        while (offset < bytes.length) {
            const n = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
            assert.ok(n > 0, 'Artwork truncated'); offset += n;
        }
        const after = statMaybe(file);
        assert.ok(after && sameStat(before, after) && sameStat(before, fs.fstatSync(fd, { bigint: true })) &&
            samePath(fs.realpathSync(file), file), 'Artwork changed during read');
        return bytes;
    } finally { fs.closeSync(fd); }
}
// Never truncate an existing name. Retain a partial recovery file on error;
// it cannot be treated as a valid backup unless its digest matches its name.
function writeExclusive(file: string, bytes: Buffer): void {
    const fd = fs.openSync(file, 'wx', 0o600);
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
}
function exactFolder(folder: string): void {
    assert.ok(statMaybe(folder)?.isDirectory() && samePath(fs.realpathSync(folder), folder), 'Artwork folder redirected or not a directory');
}
function noCaseAlias(folder: string, filename: string): void {
    assert.ok(!fs.readdirSync(folder).some(n => n.toLowerCase() === filename.toLowerCase() && n !== filename), 'Case-colliding local artwork filename');
}
export class StageS3LibraryArtworkInstall {
    private readonly config: S3LocalLibraryConfig;
    private readonly databasePath: string;
    private readonly artworkFolder: string;
    private readonly databaseStat: fs.BigIntStats;
    private readonly journalStat: fs.BigIntStats | null;
    private readonly references = new Map<string, S3ExternalArtworkReference>();
    private readonly done = new Set<string>();
    public readonly operationId: string;
    private closed = false;
    public constructor(private readonly inventory: Inventory, config: S3LocalLibraryConfig,
        private readonly remote: S3LibraryHandle, private readonly local: S3LibraryHandle,
        expectedDatabasePath: string, private readonly ownerCurrent: () => boolean, operationId: string = randomUUID()) {
        assert.ok(UUID.test(config.configurationId) && UUID.test(operationId), 'Invalid maintenance identity');
        this.config = Object.freeze({ ...config }); this.operationId = operationId;
        this.checkOwner();
        const paths = resolveS3LocalLibraryFolder(config.selectedFolder);
        assert.ok(samePath(paths.databasePath, expectedDatabasePath), 'Wrong artwork destination');
        this.databasePath = paths.databasePath; this.artworkFolder = path.join(paths.engineLibrary, 'Artwork');
        const before = statMaybe(this.databasePath); assert.ok(before !== null && before.isFile(), 'Database missing');
        this.journalStat = journal(this.databasePath);
        const target = inspectS3MaintenanceTarget(this.config);
        const after = statMaybe(this.databasePath);
        assert.ok(after && sameStat(before, after) && sameOptional(this.journalStat, journal(this.databasePath)) &&
            samePath(target.databasePath, this.databasePath) && target.sha256 === local.sha256 && target.bytes === local.imageBytes,
            'Installed database does not match approved snapshot');
        this.databaseStat = after;
        const manifest = inventory.listExternalArtwork(remote);
        assert.ok(manifest.status === 'ready', manifest.status === 'refused' ? manifest.reason : 'Artwork manifest refused');
        for (const ref of manifest.files) {
            assert.ok(NAME.test(ref.filename) && !this.references.has(ref.filename), 'Invalid artwork reference');
            this.references.set(ref.filename, ref);
        }
        this.guard();
    }
    private checkOwner(): void {
        assert.ok(!this.closed && this.ownerCurrent() && this.inventory.list().includes(this.remote) &&
            this.inventory.list().includes(this.local), 'Artwork approval or snapshot retired');
        assert.ok(this.remote.scope.kind === 'remote' && this.local.scope.kind === 'local' &&
            this.local.scope.configurationId === this.config.configurationId && this.remote.informationUuid !== null &&
            this.remote.informationUuid === this.local.informationUuid && this.remote.sha256 === this.local.sha256 &&
            this.remote.imageBytes === this.local.imageBytes && this.remote.timingAuthorized === false && this.local.timingAuthorized === false,
            'Artwork source does not match approved local database');
    }
    private guard(): void {
        this.checkOwner();
        const p = resolveS3LocalLibraryFolder(this.config.selectedFolder);
        const st = statMaybe(this.databasePath);
        assert.ok(samePath(p.databasePath, this.databasePath) && samePath(path.join(p.engineLibrary, 'Artwork'), this.artworkFolder) &&
            st && sameStat(this.databaseStat, st) && sameOptional(this.journalStat, journal(this.databasePath)), 'Artwork destination database changed');
        if (statMaybe(this.artworkFolder)) exactFolder(this.artworkFolder);
    }
    public install(file: S3ArtworkBatchFile): S3ArtworkInstallResult {
        this.guard();
        const ref = this.references.get(file.reference.filename);
        assert.ok(file.handle === this.remote && ref && ref.trackId === file.reference.trackId &&
            ref.artworkId === file.reference.artworkId && !this.done.has(ref.filename), 'Wrong or repeated artwork reference');
        const bytes = Buffer.from(file.bytes);
        assert.ok(jpegCandidateAccepted(bytes) && digest(bytes) === file.sha256, 'Invalid or changed artwork candidate');
        const lock = this.databasePath + '.stagelinq-maintenance.lock';
        const fd = fs.openSync(lock, 'wx', 0o600);
        let stage: string | null = null, backup: string | null = null;
        let writeAttempted = false;
        try {
            fs.writeFileSync(fd, `${process.pid}\n`); fs.fsyncSync(fd);
            this.guard();
            if (!statMaybe(this.artworkFolder)) fs.mkdirSync(this.artworkFolder);
            exactFolder(this.artworkFolder);
            const filename = ref.filename, destination = path.join(this.artworkFolder, filename);
            noCaseAlias(this.artworkFolder, filename);
            const previous = statMaybe(destination) ? readStable(destination) : null;
            const previousSha256 = previous === null ? null : digest(previous);
            const result = (status: S3ArtworkInstallResult['status']): S3ArtworkInstallResult => {
                this.done.add(filename);
                return Object.freeze({
                    status, configurationId: this.config.configurationId, operationId: this.operationId,
                    filename, currentSha256: file.sha256, previousSha256, backupName: backup, timingAuthorized: false
                });
            };
            if (previous?.equals(bytes)) return result('unchanged');
            // For a new file, keep a recovery copy of the new image. For a
            // replacement, retain the exact previous bytes even if invalid JPEG.
            const recovery = previous ?? bytes, recoveryHash = digest(recovery);
            const timestamp = new Date().toISOString().replace(/[-:.]/g, '');
            const name = `${filename}.${this.config.configurationId.toLowerCase()}.${timestamp}.${this.operationId}.${randomUUID()}.${recoveryHash}.bak`;
            const backupPath = path.join(this.artworkFolder, name);
            writeExclusive(backupPath, recovery); backup = name;
            verifyS3FreshFile(backupPath, recovery, MAX_S3_ARTWORK_BYTES);
            const checkDestination = (): void => {
                this.guard(); exactFolder(this.artworkFolder); noCaseAlias(this.artworkFolder, filename);
                if (previous === null) assert.equal(statMaybe(destination), null, 'Artwork appeared during installation');
                else assert.ok(readStable(destination).equals(previous), 'Artwork changed during installation');
            };
            if (previous === null) {
                // wx protects an unexpected existing destination on NAS/Windows.
                // A crash can leave a partial new file; its verified recovery
                // copy remains available. No prior file is overwritten.
                checkDestination(); writeAttempted = true; writeExclusive(destination, bytes);
            } else {
                const temp = path.join(this.artworkFolder, `.stagelinq-art-${randomUUID()}.tmp`);
                const tempFd = fs.openSync(temp, 'wx', 0o600); stage = temp;
                try { fs.writeFileSync(tempFd, bytes); fs.fsyncSync(tempFd); } finally { fs.closeSync(tempFd); }
                verifyS3FreshFile(temp, bytes, MAX_S3_ARTWORK_BYTES);
                checkDestination(); writeAttempted = true;
                fs.renameSync(temp, destination); stage = null;
            }
            verifyS3FreshFile(destination, bytes, MAX_S3_ARTWORK_BYTES);
            return result(previous === null ? 'installed' : 'replaced');
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw Error(`${message}${backup ? `; recovery copy retained in ${backup}` : ''}${writeAttempted ? '; inspect artwork destination before retrying' : ''}`);
        } finally {
            try { if (stage !== null) fs.rmSync(stage, { force: true }); }
            finally { fs.closeSync(fd); fs.unlinkSync(lock); }
        }
    }
    public close(): void { this.closed = true; this.references.clear(); this.done.clear(); }
}

// Temporary fixtures only. No real library or StageLinQ hardware is touched.
function selfTest(): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-artwork-install-'));
    const manager = new StageS3MultiLibraryManager();
    const { jpegA, jpegB } = artworkTestImages();
    const hash = Buffer.alloc(20, 7), hash2 = Buffer.alloc(20, 8);
    const filename = hash.toString('base64url') + '.jpg';
    const fixture = (): Buffer => {
        const db = new Database(':memory:');
        try {
            db.exec(`CREATE TABLE Information(id INTEGER PRIMARY KEY, uuid TEXT);
                CREATE TABLE Track(id INTEGER PRIMARY KEY,path TEXT,filename TEXT,title TEXT,artist TEXT,album TEXT,albumArtId INTEGER,originDatabaseUuid TEXT,originTrackId INTEGER,length REAL,bpmAnalyzed REAL);
                CREATE TABLE PerformanceData(trackId INTEGER PRIMARY KEY,trackData BLOB,beatData BLOB,quickCues BLOB,loops BLOB);
                CREATE TABLE AlbumArt(id INTEGER PRIMARY KEY,hash BLOB,albumArt BLOB);`);
            db.prepare('INSERT INTO Information VALUES(1,?)').run(randomUUID());
            db.prepare('INSERT INTO Track(id,path,albumArtId) VALUES(1,?,1)').run('Music/a.flac');
            db.prepare('INSERT INTO Track(id,path,albumArtId) VALUES(2,?,2)').run('Music/b.flac');
            db.prepare('INSERT INTO AlbumArt VALUES(1,?,NULL)').run(hash);
            db.prepare('INSERT INTO AlbumArt VALUES(2,?,NULL)').run(hash2);
            return db.serialize();
        } finally { db.close(); }
    };
    const image = fixture(), token = randomUUID(), session = randomUUID();
    const setup = (name: string) => {
        const config = { configurationId: randomUUID(), selectedFolder: path.join(root, name) };
        const engine = path.join(config.selectedFolder, 'Engine Library'), dbFolder = path.join(engine, 'Database2');
        fs.mkdirSync(dbFolder, { recursive: true }); const dbPath = path.join(dbFolder, 'm.db'); fs.writeFileSync(dbPath, image);
        const l = acquireS3LocalLibrary(manager, config); assert.ok(l.status === 'ready');
        const r = manager.admit({ kind: 'remote', deviceToken: token, sessionId: session, sourceName: name }, image); assert.ok(r.status === 'ready');
        const manifest = manager.listExternalArtwork(r.handle); assert.ok(manifest.status === 'ready');
        const folder = path.join(engine, 'Artwork');
        const candidate = (bytes: Buffer, index = 0): S3ArtworkBatchFile => ({ handle: r.handle, reference: manifest.files[index], bytes, sha256: digest(bytes) });
        return { config, local: l.handle, remote: r.handle, dbPath, folder, candidate };
    };
    const A = setup('A'), B = setup('B'); let owner = true;
    const start = (a: typeof A, current = () => owner) => new StageS3LibraryArtworkInstall(manager, a.config, a.remote, a.local, fs.realpathSync(a.dbPath), current);
    const backups = (a: typeof A): string[] => fs.readdirSync(a.folder).filter(n => n.endsWith('.bak'));
    try {
        const a = start(A), b = start(B);
        const first = a.install(A.candidate(jpegA)), second = b.install(B.candidate(jpegB)); a.close(); b.close();
        assert.equal(first.status, 'installed'); assert.equal(second.status, 'installed'); assert.ok(first.backupName && second.backupName);
        assert.deepEqual(fs.readFileSync(path.join(A.folder, filename)), jpegA); assert.deepEqual(fs.readFileSync(path.join(B.folder, filename)), jpegB);
        assert.deepEqual(fs.readFileSync(path.join(A.folder, first.backupName)), jpegA); assert.deepEqual(fs.readFileSync(path.join(B.folder, second.backupName)), jpegB);
        const again = start(A); assert.equal(again.install(A.candidate(jpegA)).status, 'unchanged'); assert.equal(backups(A).length, 1);
        assert.throws(() => again.install(A.candidate(jpegA)), /repeated/); again.close();
        console.log('Independent initial installs, verified recovery copies and identical artwork no-op: PASS');
        const old = Buffer.from('corrupt previous artwork'); fs.writeFileSync(path.join(A.folder, filename), old);
        const extra = path.join(A.folder, 'older-unreferenced.jpg'); fs.writeFileSync(extra, jpegA);
        const change = start(A); const changed = change.install(A.candidate(jpegB)); change.close();
        assert.equal(changed.status, 'replaced'); assert.ok(changed.backupName);
        assert.deepEqual(fs.readFileSync(path.join(A.folder, changed.backupName)), old);
        assert.deepEqual(fs.readFileSync(extra), jpegA); assert.deepEqual(fs.readFileSync(path.join(A.folder, filename)), jpegB);
        assert.deepEqual(fs.readFileSync(path.join(B.folder, filename)), jpegB);
        assert.equal(backups(A).length, 2); assert.equal(backups(B).length, 1);
        console.log('Changed and malformed originals backed up; older artwork and other library preserved: PASS');
        const refused = start(A);
        assert.throws(() => refused.install(B.candidate(jpegA)), /Wrong or repeated/);
        assert.throws(() => refused.install({ ...A.candidate(jpegA), sha256: '0'.repeat(64) }), /Invalid or changed/);
        assert.throws(() => refused.install(A.candidate(Buffer.alloc(32))), /Invalid or changed/);
        assert.throws(() => refused.install({ ...A.candidate(jpegA), reference: { ...A.candidate(jpegA).reference, filename: '../outside.jpg' } }), /Wrong or repeated/);
        const lock = A.dbPath + '.stagelinq-maintenance.lock'; fs.writeFileSync(lock, 'busy');
        assert.throws(() => refused.install(A.candidate(jpegA)), /EEXIST/); fs.unlinkSync(lock);
        const otherName = A.candidate(jpegA, 1).reference.filename;
        fs.writeFileSync(path.join(A.folder, otherName.toLowerCase() === otherName ? otherName.toUpperCase() : otherName.toLowerCase()), jpegA);
        assert.throws(() => refused.install(A.candidate(jpegA, 1)), /Case-colliding/);
        assert.equal(backups(A).length, 2); refused.close();
        console.log('Wrong library, invalid candidate, unsafe filename, case alias and maintenance lock refused: PASS');
        const retired = start(A); owner = false;
        assert.throws(() => retired.install(A.candidate(jpegA)), /retired/); owner = true; retired.close();
        const stale = start(A); fs.writeFileSync(A.dbPath + '-wal', 'active');
        assert.throws(() => stale.install(A.candidate(jpegA)), /sidecar/); fs.unlinkSync(A.dbPath + '-wal'); stale.close();
        const stopped = start(A, () => backups(A).length === 2);
        assert.throws(() => stopped.install(A.candidate(jpegA)), /retired.*recovery copy retained/); stopped.close();
        assert.equal(backups(A).length, 3); assert.deepEqual(fs.readFileSync(path.join(A.folder, filename)), jpegB);
        const closed = start(A); closed.close(); assert.throws(() => closed.install(A.candidate(jpegA)), /retired/);
        assert.deepEqual(fs.readFileSync(A.dbPath), image); assert.deepEqual(fs.readFileSync(B.dbPath), image);
        console.log('Retired approval, active SQLite sidecar and interruption after verified backup: PASS');
    } finally { manager.close(); fs.rmSync(root, { recursive: true, force: true }); }
    console.log('S3-F10B3B4B protected artwork installation: PASS (temporary fixtures only)');
}
if (require.main === module) { try { selfTest(); } catch (error) { console.error(error); process.exitCode = 1; } }
