import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3-multiple-ciphers';
import { StageS3MultiLibraryManager } from './s3-multi-library-manager';
import { selectS3Download } from './s3-library-maintenance-capture';
import type { S3DownloadCandidate } from './s3-library-maintenance-capture';
import type { S3StartupView } from './s3-library-startup-runtime';
import type { S3LocalLibraryConfig } from './s3-local-library-acquisition';
import { acquireS3LocalLibrary, readS3LocalDatabaseImage } from './s3-local-library-acquisition';
import { listS3DatabaseBackups } from './s3-local-library-maintenance';

// F10B3B3A: trusted setup-only, explicitly approved first-time installation.
// The caller must allocate the permanent configuration ID and obtain approval
// for the exact destination before calling. No settings, SD or artwork writes.
// A NEW child folder is mandatory. Never overwrite an existing file or folder.
// On failure after creating the folder, retain recovery/partial files and report
// its path; never recursively delete a directory that another writer could use.
const MAX_BYTES = 128 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Inventory = Pick<StageS3MultiLibraryManager, 'list'>;
export type S3DownloadInstallation = Readonly<{
    configuration: S3LocalLibraryConfig; databasePath: string; artworkFolder: string;
    backupName: string; sha256: string; informationUuid: string; imageBytes: number; timingAuthorized: false
}>;
function sha(b: Buffer): string { return createHash('sha256').update(b).digest('hex'); }
function samePath(a: string, b: string): boolean { return path.relative(a, b) === ''; }
function absent(file: string): void {
    try { fs.lstatSync(file); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e; }
    throw Error('Destination already exists; choose a new folder');
}
function directory(file: string): void {
    assert.ok(fs.lstatSync(file).isDirectory() && samePath(fs.realpathSync(file), file), 'Destination directory redirected');
}
export function inspectS3DownloadFolder(selectedFolder: string): string {
    assert.ok(typeof selectedFolder === 'string' && path.isAbsolute(selectedFolder) && selectedFolder.length <= 4096 &&
        !/[\x00-\x1f\x7f]/.test(selectedFolder), 'Expected absolute new folder');
    const file = path.normalize(selectedFolder);
    const name = path.basename(file);
    assert.ok(name.length > 0 && name.length <= 128 && !/[<>:"/\\|?*]/.test(name) && !/[. ]$/.test(name) &&
        !/^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(name), 'Invalid new folder name');
    const parent = fs.realpathSync(path.dirname(file));
    directory(parent);
    const destination = path.join(parent, name);
    absent(destination);
    return destination;
}
function writeExclusive(file: string, image: Buffer): void {
    const fd = fs.openSync(file, 'wx', 0o600);
    try { fs.writeFileSync(fd, image); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
}
export function installS3DownloadedLibrary(view: S3StartupView, inventory: Inventory,
    candidate: S3DownloadCandidate, configuration: S3LocalLibraryConfig,
    ownerCurrent: () => boolean): S3DownloadInstallation {
    assert.ok(ownerCurrent(), 'Remote owner retired');
    const selected = selectS3Download(view, candidate.selection);
    const handle = candidate.handle, scope = handle.scope;
    assert.ok(inventory.list().includes(handle) && scope.kind === 'remote' && scope.deviceToken === selected.deviceToken &&
        scope.sourceName === selected.sourceName && handle.informationUuid === selected.remoteInformationUuid &&
        candidate.timingAuthorized === false && handle.timingAuthorized === false, 'Remote candidate stale or wrong identity');
    assert.ok(UUID.test(configuration.configurationId) && configuration.configurationId === configuration.configurationId.toLowerCase(), 'Invalid configuration ID');
    assert.ok(!view.localLibraries.some(l => l.configurationId === configuration.configurationId), 'Configuration already registered');
    const root = inspectS3DownloadFolder(configuration.selectedFolder);
    assert.ok(samePath(root, configuration.selectedFolder), 'Destination changed since confirmation');
    const key = (p: string) => process.platform === 'win32' ? path.normalize(p).toLowerCase() : path.normalize(p);
    assert.ok(!view.localLibraries.some(l => key(l.selectedFolder) === key(root)) &&
        !view.savedAssociations.some(a => key(a.localDatabasePath) === key(path.join(root, 'Engine Library', 'Database2', 'm.db'))),
        'Destination already configured');
    assert.ok(Buffer.isBuffer(candidate.bytes) && candidate.bytes.length >= 512 && candidate.bytes.length <= MAX_BYTES, 'Invalid candidate size');
    const image = Buffer.from(candidate.bytes);
    assert.ok(image.length === handle.imageBytes && sha(image) === handle.sha256, 'Candidate bytes changed');
    // Validate the exact independent image again before creating anything.
    const validator = new StageS3MultiLibraryManager();
    try {
        const result = validator.admit({ kind: 'local', configurationId: configuration.configurationId }, image);
        assert.ok(result.status === 'ready', result.status === 'refused' ? result.reason : 'Invalid candidate');
        assert.ok(result.handle.informationUuid === selected.remoteInformationUuid && result.handle.sha256 === handle.sha256, 'Candidate identity mismatch');
    } finally { validator.close(); }
    assert.ok(ownerCurrent() && inventory.list().includes(handle), 'Remote owner or candidate retired');
    const engine = path.join(root, 'Engine Library'), dbDir = path.join(engine, 'Database2'), artworkFolder = path.join(engine, 'Artwork');
    const databasePath = path.join(dbDir, 'm.db');
    const stamp = new Date().toISOString().replace(/[-:.]/g, '');
    const backupName = `m.db.${configuration.configurationId}.${stamp}.${randomUUID()}.${handle.sha256}.bak`;
    const backupPath = path.join(dbDir, backupName);
    let created = false;
    try {
        directory(path.dirname(root)); fs.mkdirSync(root); created = true; directory(root);
        fs.mkdirSync(engine); directory(engine);
        fs.mkdirSync(dbDir); directory(dbDir);
        fs.mkdirSync(artworkFolder); directory(artworkFolder);
        writeExclusive(backupPath, image);
        assert.equal(sha(readS3LocalDatabaseImage(backupPath)), handle.sha256, 'Initial backup verification failed');
        directory(root); directory(engine); directory(dbDir); directory(artworkFolder);
        assert.ok(ownerCurrent() && inventory.list().includes(handle), 'Remote owner or candidate retired');
        writeExclusive(databasePath, image);
        assert.equal(sha(readS3LocalDatabaseImage(databasePath)), handle.sha256, 'Installed database verification failed');
        return Object.freeze({ configuration: Object.freeze({ ...configuration, selectedFolder: root }), databasePath, artworkFolder,
            backupName, sha256: handle.sha256, informationUuid: selected.remoteInformationUuid, imageBytes: image.length, timingAuthorized: false });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw Error(created ? `${message}; new folder retained for inspection: ${root}` : message);
    }
}

function selfTest(): void {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 's3-download-'));
    const manager = new StageS3MultiLibraryManager();
    const token = randomUUID(), sessionId = randomUUID();
    const fixture = (title: string): Buffer => {
        const db = new Database(':memory:');
        try {
            db.exec(`CREATE TABLE Information(id INTEGER PRIMARY KEY, uuid TEXT);
                CREATE TABLE Track(id INTEGER PRIMARY KEY,path TEXT,filename TEXT,title TEXT,artist TEXT,album TEXT,albumArtId INTEGER,originDatabaseUuid TEXT,originTrackId INTEGER,length REAL,bpmAnalyzed REAL);
                CREATE TABLE PerformanceData(trackId INTEGER PRIMARY KEY,trackData BLOB,beatData BLOB,quickCues BLOB,loops BLOB);
                CREATE TABLE AlbumArt(id INTEGER PRIMARY KEY,hash BLOB,albumArt BLOB);`);
            db.prepare('INSERT INTO Information VALUES(1,?)').run(randomUUID());
            db.prepare('INSERT INTO Track(id,path,title) VALUES(1,?,?)').run('Music/Same.flac', title);
            return db.serialize();
        } finally { db.close(); }
    };
    const create = (sourceName: string, bytes: Buffer): S3DownloadCandidate => {
        const r = manager.admit({ kind: 'remote', sessionId, deviceToken: token, sourceName }, bytes);
        assert.ok(r.status === 'ready' && r.handle.informationUuid !== null);
        return { selection: { deviceToken: token, sourceName, remoteInformationUuid: r.handle.informationUuid }, handle: r.handle, bytes, timingAuthorized: false };
    };
    try {
        const a = create('A (SD)', fixture('A')), b = create('B (SD)', fixture('B'));
        const view: S3StartupView = { remotePhase: 'ready', remoteError: null, localLibraries: [], savedAssociations: [], timingAuthorized: false,
            remoteLibraries: [a,b].map<S3StartupView['remoteLibraries'][number]>(c => ({ sourceName: c.selection.sourceName,
                deviceToken: token, status: 'ready', reason: null, informationUuid: c.selection.remoteInformationUuid,
                imageBytes: c.bytes.length, association: { status: 'unassociated', reason: 'No association', localConfigurationId: null } })) };
        const config = (name: string): S3LocalLibraryConfig => ({ configurationId: randomUUID(), selectedFolder: path.join(parent, name) });
        const A = config('A'), B = config('B'); let owner = true;
        assert.equal(inspectS3DownloadFolder(A.selectedFolder), A.selectedFolder);
        const installed = installS3DownloadedLibrary(view, manager, a, A, () => owner);
        assert.deepEqual(fs.readFileSync(installed.databasePath), a.bytes);
        assert.deepEqual(fs.readFileSync(path.join(path.dirname(installed.databasePath), installed.backupName)), a.bytes);
        assert.equal(listS3DatabaseBackups(A).length, 1);
        assert.ok(fs.statSync(installed.artworkFolder).isDirectory());
        const acquired = acquireS3LocalLibrary(manager, A); assert.ok(acquired.status === 'ready' && acquired.handle.sha256 === a.handle.sha256);
        const second = installS3DownloadedLibrary(view, manager, b, B, () => owner);
        assert.deepEqual(fs.readFileSync(second.databasePath), b.bytes);
        assert.deepEqual(fs.readFileSync(installed.databasePath), a.bytes);
        assert.equal(listS3DatabaseBackups(B).length, 1);
        console.log('Independent first-time installs, verified initial backups and local readback: PASS');
        assert.throws(() => installS3DownloadedLibrary(view, manager, b, A, () => owner), /already exists/);
        const occupied = config('Occupied'); fs.mkdirSync(occupied.selectedFolder); fs.writeFileSync(path.join(occupied.selectedFolder, 'keep'), 'original');
        assert.throws(() => installS3DownloadedLibrary(view, manager, a, occupied, () => owner), /already exists/);
        assert.equal(fs.readFileSync(path.join(occupied.selectedFolder, 'keep'), 'utf8'), 'original');
        assert.deepEqual(fs.readFileSync(installed.databasePath), a.bytes);
        console.log('Existing database and occupied folder refusal, no overwrites: PASS');
        const C = config('C');
        owner = false; assert.throws(() => installS3DownloadedLibrary(view, manager, a, C, () => owner), /retired/); owner = true;
        assert.throws(() => installS3DownloadedLibrary(view, manager, { ...a, bytes: b.bytes }, C, () => owner), /bytes changed/);
        assert.throws(() => installS3DownloadedLibrary(view, manager, { ...a, handle: b.handle }, C, () => owner), /wrong identity/);
        const interrupted = config('Interrupted'); let checks = 0;
        assert.throws(() => installS3DownloadedLibrary(view, manager, a, interrupted, () => ++checks < 3), /new folder retained/);
        const interruptedDir = path.join(interrupted.selectedFolder, 'Engine Library', 'Database2');
        assert.ok(!fs.existsSync(path.join(interruptedDir, 'm.db')));
        const retained = fs.readdirSync(interruptedDir).filter(n => n.endsWith('.bak'));
        assert.equal(retained.length, 1); assert.deepEqual(fs.readFileSync(path.join(interruptedDir, retained[0])), a.bytes);
        console.log('Interrupted installation retains verified backup without publishing m.db: PASS');
        manager.remove(a.handle);
        assert.throws(() => installS3DownloadedLibrary(view, manager, a, C, () => owner), /stale/);
        assert.ok(!fs.existsSync(C.selectedFolder));
        console.log('Retired, stale and wrong database candidates refused before writes: PASS');
    } finally { manager.close(); fs.rmSync(parent, { recursive: true, force: true }); }
    console.log('S3-F10B3B3A first-time library installation: PASS (temporary fixtures only)');
}
if (require.main === module) { try { selfTest(); } catch (error) { console.error(error); process.exitCode = 1; } }
