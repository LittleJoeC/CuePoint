// @ts-nocheck
'use strict';
// F10B3D1: real compiled worker + controller, disposable independent libraries.
// No Electron GUI, StageLinQ connection, real library, or production settings.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { LibrarySetupController } = require('./library-setup-controller.cjs');
const { LibrarySetupProcess } = require('./library-setup-process.cjs');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function databaseImage(Database, uuid, title) {
    const db = new Database(':memory:');
    try {
        db.exec(`CREATE TABLE Information(id INTEGER PRIMARY KEY, uuid TEXT);
      CREATE TABLE Track(id INTEGER PRIMARY KEY,path TEXT,filename TEXT,title TEXT,artist TEXT,album TEXT,albumArtId INTEGER,originDatabaseUuid TEXT,originTrackId INTEGER,length REAL,bpmAnalyzed REAL);
      CREATE TABLE PerformanceData(trackId INTEGER PRIMARY KEY,trackData BLOB,beatData BLOB,quickCues BLOB,loops BLOB);
      CREATE TABLE AlbumArt(id INTEGER PRIMARY KEY,hash BLOB,albumArt BLOB);`);
        db.prepare('INSERT INTO Information VALUES(1,?)').run(uuid);
        db.prepare('INSERT INTO Track(id,path,title,albumArtId) VALUES(1,?,?,1)').run('Music/A.flac', title);
        db.prepare('INSERT INTO AlbumArt(id,hash,albumArt) VALUES(1,?,NULL)').run(Buffer.alloc(20, 7));
        return db.serialize();
    } finally { db.close(); }
}
function makeLibrary(temp, name, image, art) {
    const folder = path.join(temp, name), dbDir = path.join(folder, 'Engine Library', 'Database2');
    const artDir = path.join(folder, 'Engine Library', 'Artwork');
    const dbFile = path.join(dbDir, 'm.db'), artName = Buffer.alloc(20, 7).toString('base64url') + '.jpg';
    const artFile = path.join(artDir, artName);
    fs.mkdirSync(dbDir, { recursive: true }); fs.mkdirSync(artDir);
    fs.writeFileSync(dbFile, image, { flag: 'wx' }); fs.writeFileSync(artFile, art, { flag: 'wx' });
    return { folder, dbDir, dbFile, artFile, artName };
}
// Compare the complete fixture tree, including backup and checkpoint bytes.
function tree(folder) {
    const rows = [];
    function visit(dir) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const file = path.join(dir, entry.name), relative = path.relative(folder, file);
            if (entry.isDirectory()) { rows.push([relative, 'directory']); visit(file); }
            else { assert.ok(entry.isFile(), 'Unexpected fixture file type'); rows.push([relative, sha(fs.readFileSync(file))]); }
        }
    }
    visit(folder); return rows;
}
function expectBackup(lib, name, image) {
    assert.ok(typeof name === 'string' && path.basename(name) === name);
    assert.deepEqual(fs.readFileSync(path.join(lib.dbDir, name)), image);
}
function expectActive(lib, image, art) {
    assert.deepEqual(fs.readFileSync(lib.dbFile), image);
    assert.deepEqual(fs.readFileSync(lib.artFile), art);
}

test('F10B3D1 real offline controller/worker: independent restoration, cancellation, undo and restart', { timeout: 180000 }, async () => {
    const Database = require('better-sqlite3-multiple-ciphers');
    const { createS3DatabaseRecoveryBackup, inspectS3MaintenanceTarget } = require('../dist/research/s3/s3-local-library-maintenance');
    const { createS3ArtworkCheckpoint, readS3ArtworkCheckpoint } = require('../dist/research/s3/s3-library-artwork-checkpoint');
    const { artworkTestImages } = require('../dist/research/s3/s3-library-artwork-image');
    const { jpegA, jpegB } = artworkTestImages();
    assert.notEqual(sha(jpegA), sha(jpegB));
    const uuidA = randomUUID(), uuidB = randomUUID();
    const oldA = databaseImage(Database, uuidA, 'Library A original');
    const newA = databaseImage(Database, uuidA, 'Library A changed');
    const imageB = databaseImage(Database, uuidB, 'Library B independent');
    assert.notEqual(sha(oldA), sha(newA));
    const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 's3-restore-e2e-'));
    const settings = path.join(temp, 'studio-libraries.json');
    const worker = new LibrarySetupProcess(path.resolve(__dirname, '..'), process.execPath);
    let chosen = null, consent = false, passed = false;
    const messages = [];
    const controller = new LibrarySetupController(worker, settings, {
        showOpenDialog: async () => {
            assert.ok(chosen && path.dirname(chosen) === temp, 'Only disposable fixture folders may be selected');
            return { canceled: false, filePaths: [chosen] };
        },
        showMessageBox: async (_parent, options) => { messages.push(options); return { response: consent ? 1 : 0 }; }
    }, () => ({}));
    try {
        const A = makeLibrary(temp, 'Library A', oldA, jpegA);
        const B = makeLibrary(temp, 'Library B', imageB, jpegB);
        const initial = await controller.snapshot();
        assert.equal(initial.remotePhase, 'offline'); assert.deepEqual(initial.localLibraries, []);
        chosen = A.folder; const first = await controller.chooseFolder();
        chosen = B.folder; const second = await controller.chooseFolder();
        assert.equal(first.localLibraries.length, 1); assert.equal(second.localLibraries.length, 2);
        const config = lib => {
            const row = second.localLibraries.find(l => l.selectedFolder === lib.folder);
            assert.ok(row && row.status === 'ready' && row.databasePath === lib.dbFile);
            return { configurationId: row.configurationId, selectedFolder: row.selectedFolder };
        };
        const a = config(A), b = config(B); assert.notEqual(a.configurationId, b.configurationId);
        const capture = (cfg) => {
            const target = inspectS3MaintenanceTarget(cfg);
            const backup = createS3DatabaseRecoveryBackup(cfg, target);
            const checkpoint = createS3ArtworkCheckpoint(cfg, target, backup.name);
            assert.equal(checkpoint.databaseSha256, target.sha256);
            return backup.name;
        };
        const backupA = capture(a), backupB = capture(b);
        assert.notEqual(backupA, backupB);
        // External changes are confined to the disposable fixture before refresh.
        fs.writeFileSync(A.dbFile, newA); fs.writeFileSync(A.artFile, jpegB);
        await controller.refreshLocal();
        const settingsBefore = fs.readFileSync(settings), beforeA = tree(A.folder), beforeB = tree(B.folder);
        const listed = async cfg => (await controller.listBackups(cfg.configurationId)).maintenance.backups.map(x => x.name);
        assert.deepEqual(await listed(a), [backupA]); assert.deepEqual(await listed(b), [backupB]);
        await assert.rejects(controller.restoreLibrary(a.configurationId, backupB), /Backup not listed/);
        assert.equal(messages.length, 0);
        console.log('Independent backup enumeration and cross-library refusal: PASS');

        const cancelled = await controller.restoreLibrary(a.configurationId, backupA);
        assert.equal(cancelled.maintenance.kind, 'cancelled');
        assert.equal(messages.length, 1); assert.equal(messages[0].defaultId, 0); assert.equal(messages[0].cancelId, 0);
        assert.ok(messages[0].detail.includes(A.dbFile) && messages[0].detail.includes(backupA));
        assert.deepEqual(tree(A.folder), beforeA); assert.deepEqual(tree(B.folder), beforeB);
        assert.deepEqual(fs.readFileSync(settings), settingsBefore);
        console.log('Native confirmation cancellation leaves both fixture trees unchanged: PASS');

        consent = true;
        const restored = await controller.restoreLibrary(a.configurationId, backupA);
        const result = restored.maintenance;
        assert.equal(result.kind, 'executed'); assert.equal(result.result.status, 'replaced');
        assert.equal(result.result.previousSha256, sha(newA)); assert.equal(result.result.currentSha256, sha(oldA));
        assert.equal(result.result.currentInformationUuid, uuidA); assert.equal(result.outgoingCheckpoint, 'verified');
        assert.equal(result.artwork.status, 'complete'); assert.equal(result.artwork.replaced, 1); assert.equal(result.artwork.countsComplete, true);
        assert.equal(restored.timingAuthorized, false); assert.equal(result.artwork.timingAuthorized, false);
        const undo = result.recoveryBackupName;
        assert.equal(undo, result.result.backupName); assert.notEqual(undo, backupA);
        expectActive(A, oldA, jpegA); expectActive(B, imageB, jpegB);
        expectBackup(A, backupA, oldA); expectBackup(A, undo, newA); expectBackup(B, backupB, imageB);
        const undoCheckpoint = readS3ArtworkCheckpoint(a, undo);
        assert.equal(undoCheckpoint.databaseSha256, sha(newA));
        assert.deepEqual(undoCheckpoint.files.map(x => [x.filename, x.sha256]), [[A.artName, sha(jpegB)]]);
        assert.deepEqual(tree(B.folder), beforeB); assert.deepEqual(fs.readFileSync(settings), settingsBefore);
        console.log('Real database and artwork restoration, verified outgoing recovery and isolation: PASS');

        await controller.close(); assert.equal(worker.child, null);
        const reopened = await controller.snapshot();
        assert.equal(reopened.remotePhase, 'offline'); assert.deepEqual(reopened.savedAssociations, []);
        assert.deepEqual(reopened.localLibraries.map(l => l.configurationId).sort(), [a.configurationId, b.configurationId].sort());
        assert.ok(reopened.localLibraries.every(l => l.status === 'ready'));
        assert.deepEqual((await listed(a)).sort(), [backupA, undo].sort());
        const reversed = await controller.restoreLibrary(a.configurationId, undo);
        assert.equal(reversed.maintenance.kind, 'executed'); assert.equal(reversed.maintenance.result.status, 'replaced');
        assert.equal(reversed.maintenance.artwork.status, 'complete'); assert.equal(reversed.maintenance.artwork.replaced, 1);
        expectActive(A, newA, jpegB); expectBackup(A, reversed.maintenance.recoveryBackupName, oldA);
        expectBackup(A, backupA, oldA); expectBackup(A, undo, newA);
        assert.deepEqual(tree(B.folder), beforeB); assert.deepEqual(fs.readFileSync(settings), settingsBefore);
        assert.deepEqual((await listed(a)).sort(), [backupA, undo, reversed.maintenance.recoveryBackupName].sort());
        assert.deepEqual(await listed(b), [backupB]);
        await controller.close(); assert.equal(worker.child, null);
        console.log('Clean restart, persisted independent configurations and successful undo: PASS');
        passed = true;
    } finally {
        try { await controller.close(); }
        finally {
            if (passed && !worker.child) fs.rmSync(temp, { recursive: true, force: true });
            else console.error('Disposable fixture retained for diagnosis:', temp, '\nWorker log:', worker.log);
        }
    }
});
