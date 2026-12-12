// @ts-nocheck
'use strict';
// F10B3D4: run the same real-worker filesystem test on local Windows storage
// or an explicitly selected existing NAS parent. All writes use fresh fixtures.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { LibrarySetupProcess } = require('./library-setup-process.cjs');
const { LibrarySetupController } = require('./library-setup-controller.cjs');
const sha = b => createHash('sha256').update(b).digest('hex');
const artHash = Buffer.alloc(20, 7), artName = artHash.toString('base64url') + '.jpg';
function image(Database, uuid, title) {
    const db = new Database(':memory:');
    try {
        db.exec(`CREATE TABLE Information(id INTEGER PRIMARY KEY,uuid TEXT);
      CREATE TABLE Track(id INTEGER PRIMARY KEY,path TEXT,filename TEXT,title TEXT,artist TEXT,album TEXT,albumArtId INTEGER,originDatabaseUuid TEXT,originTrackId INTEGER,length REAL,bpmAnalyzed REAL);
      CREATE TABLE PerformanceData(trackId INTEGER PRIMARY KEY,trackData BLOB,beatData BLOB,quickCues BLOB,loops BLOB);
      CREATE TABLE AlbumArt(id INTEGER PRIMARY KEY,hash BLOB,albumArt BLOB);`);
        db.prepare('INSERT INTO Information VALUES(1,?)').run(uuid);
        db.prepare('INSERT INTO Track(id,path,title,albumArtId) VALUES(1,?,?,1)').run('Music/Fixture.flac', title);
        db.prepare('INSERT INTO AlbumArt VALUES(1,?,NULL)').run(artHash);
        return db.serialize();
    } finally { db.close(); }
}
function tree(root) {
    const rows = [];
    const visit = dir => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const file = path.join(dir, entry.name), relative = path.relative(root, file);
            if (entry.isDirectory()) { rows.push([relative, 'directory']); visit(file); }
            else { assert.ok(entry.isFile(), 'Unexpected fixture entry'); rows.push([relative, sha(fs.readFileSync(file))]); }
        }
    };
    visit(root); return rows;
}
test('F10B3D4 native filesystem: long paths, lock/sidecar refusal, replacement, checkpoint and restart', { timeout: 240000 }, async () => {
    const Database = require('better-sqlite3-multiple-ciphers');
    const { inspectS3MaintenanceTarget, createS3DatabaseRecoveryBackup } = require('../dist/research/s3/s3-local-library-maintenance');
    const { createS3ArtworkCheckpoint, readS3ArtworkCheckpoint } = require('../dist/research/s3/s3-library-artwork-checkpoint');
    const { artworkTestImages } = require('../dist/research/s3/s3-library-artwork-image');
    const { jpegA, jpegB } = artworkTestImages(); assert.notEqual(sha(jpegA), sha(jpegB));
    const requested = process.env.S3_TEST_FS_PARENT || os.tmpdir();
    assert.ok(path.isAbsolute(requested), 'S3_TEST_FS_PARENT must be an existing absolute directory');
    const parent = fs.realpathSync(requested); assert.ok(fs.statSync(parent).isDirectory(), 'Test parent must be an existing directory');
    const localParent = fs.realpathSync(os.tmpdir());
    const worker = new LibrarySetupProcess(path.resolve(__dirname, '..'), process.execPath);
    let root = null, settingsRoot = null, controller = null, passed = false;
    try {
        root = fs.mkdtempSync(path.join(parent, 's3-fs-e2e-'));
        settingsRoot = fs.mkdtempSync(path.join(localParent, 's3-fs-settings-'));
        const settings = path.join(settingsRoot, 'studio-libraries.json');
        // A realistic nested library path plus the genuine recovery naming scheme
        // exercises legacy MAX_PATH boundaries without inventing invalid names.
        const folder = path.join(root, 'Independent fixture library ' + 'x'.repeat(64));
        const dbDir = path.join(folder, 'Engine Library', 'Database2'), artDir = path.join(folder, 'Engine Library', 'Artwork');
        fs.mkdirSync(dbDir, { recursive: true }); fs.mkdirSync(artDir);
        const dbFile = path.join(dbDir, 'm.db'), artFile = path.join(artDir, artName);
        const uuid = randomUUID(), before = image(Database, uuid, 'Original'), after = image(Database, uuid, 'Changed');
        assert.notEqual(sha(before), sha(after));
        fs.writeFileSync(dbFile, before, { flag: 'wx' }); fs.writeFileSync(artFile, jpegA, { flag: 'wx' });
        let confirms = 0;
        controller = new LibrarySetupController(worker, settings, {
            showOpenDialog: async () => ({ canceled: false, filePaths: [folder] }),
            showMessageBox: async (_parent, options) => { assert.equal(options.defaultId, 0); assert.equal(options.cancelId, 0); confirms++; return { response: 1 }; }
        }, () => ({}));
        const initial = await controller.snapshot(); assert.equal(initial.remotePhase, 'offline'); assert.deepEqual(initial.localLibraries, []);
        const chosen = await controller.chooseFolder(); assert.equal(chosen.localLibraries.length, 1);
        const row = chosen.localLibraries[0]; assert.equal(row.status, 'ready', row.reason || 'Fixture not ready');
        assert.equal(path.relative(row.databasePath, dbFile), '');
        const config = { configurationId: row.configurationId, selectedFolder: row.selectedFolder };
        const target = inspectS3MaintenanceTarget(config);
        const backup = createS3DatabaseRecoveryBackup(config, target);
        const checkpoint = createS3ArtworkCheckpoint(config, target, backup.name);
        assert.equal(checkpoint.databaseSha256, sha(before));
        const checkpointDir = path.join(dbDir, backup.name + '.artwork');
        const manifest = fs.readdirSync(checkpointDir).find(n => /^checkpoint\.[0-9a-f]{64}\.json$/.test(n)); assert.ok(manifest);
        const longPath = path.join(checkpointDir, manifest); assert.ok(longPath.length > 260, 'Fixture did not exercise a path longer than 260 characters');
        assert.deepEqual(fs.readFileSync(path.join(dbDir, backup.name)), before);
        assert.deepEqual(fs.readFileSync(path.join(checkpointDir, artName)), jpegA);
        console.log('Target parent:', parent, '; fixture checkpoint path length:', longPath.length);
        console.log('Verified database backup and artwork checkpoint beyond 260 characters: PASS');
        fs.writeFileSync(dbFile, after); fs.writeFileSync(artFile, jpegB); await controller.refreshLocal();
        const stable = tree(root), saved = fs.readFileSync(settings);
        const restore = () => controller.restoreLibrary(config.configurationId, backup.name);
        const lock = dbFile + '.stagelinq-maintenance.lock';
        const fd = fs.openSync(lock, 'wx', 0o600);
        try {
            fs.writeFileSync(fd, 'disposable competing owner\n'); fs.fsyncSync(fd);
            const locked = tree(root);
            await assert.rejects(restore(), /EEXIST/);
            assert.deepEqual(tree(root), locked, 'Locked restore changed fixture contents');
            assert.equal(fs.readFileSync(lock, 'utf8'), 'disposable competing owner\n');
        } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
        assert.deepEqual(tree(root), stable); assert.deepEqual(fs.readFileSync(settings), saved);
        for (const suffix of ['-wal', '-shm', '-journal']) {
            const file = dbFile + suffix; fs.writeFileSync(file, Buffer.alloc(32, 7), { flag: 'wx' });
            try {
                const blocked = tree(root);
                await assert.rejects(restore(), /sidecar|journal/i);
                assert.deepEqual(tree(root), blocked, 'Sidecar refusal changed fixture contents');
            } finally { fs.unlinkSync(file); }
            assert.deepEqual(tree(root), stable);
        }
        assert.deepEqual(fs.readFileSync(settings), saved);
        console.log('Exclusive maintenance lock and WAL/SHM/nonempty journal refusal without changes: PASS');
        await controller.refreshLocal();
        const restored = (await restore()).maintenance;
        console.log('RESTORATION RESULT:', JSON.stringify(restored, null, 2));
        assert.equal(restored.kind, 'executed'); assert.equal(restored.result.status, 'replaced'); assert.equal(restored.artwork.status, 'complete');
        assert.equal(restored.artwork.replaced, 1); assert.equal(restored.outgoingCheckpoint, 'verified'); assert.equal(restored.artwork.timingAuthorized, false);
        const undo = restored.recoveryBackupName; assert.equal(restored.result.backupName, undo); assert.notEqual(undo, backup.name);
        assert.deepEqual(fs.readFileSync(dbFile), before); assert.deepEqual(fs.readFileSync(artFile), jpegA);
        assert.deepEqual(fs.readFileSync(path.join(dbDir, undo)), after);
        const outgoing = readS3ArtworkCheckpoint(config, undo); assert.equal(outgoing.databaseSha256, sha(after));
        assert.deepEqual(outgoing.files.map(r => [r.filename, r.sha256]), [[artName, sha(jpegB)]]);
        assert.equal(fs.existsSync(lock), false); assert.deepEqual(fs.readFileSync(settings), saved);
        console.log('Same-directory database replacement and verified outgoing artwork recovery: PASS');
        await controller.close(); assert.equal(worker.child, null);
        const reopened = await controller.snapshot(); assert.equal(reopened.remotePhase, 'offline'); assert.equal(reopened.localLibraries[0].configurationId, config.configurationId); assert.equal(reopened.localLibraries[0].status, 'ready');
        const list = async () => (await controller.listBackups(config.configurationId)).maintenance.backups.map(b => b.name).sort();
        assert.deepEqual(await list(), [backup.name, undo].sort());
        const reverse = (await controller.restoreLibrary(config.configurationId, undo)).maintenance;
        assert.equal(reverse.kind, 'executed'); assert.equal(reverse.result.status, 'replaced'); assert.equal(reverse.artwork.status, 'complete');
        assert.deepEqual(fs.readFileSync(dbFile), after); assert.deepEqual(fs.readFileSync(artFile), jpegB);
        assert.deepEqual(fs.readFileSync(path.join(dbDir, backup.name)), before); assert.deepEqual(fs.readFileSync(path.join(dbDir, undo)), after);
        assert.deepEqual(fs.readFileSync(path.join(dbDir, reverse.recoveryBackupName)), before);
        assert.deepEqual(await list(), [backup.name, undo, reverse.recoveryBackupName].sort());
        assert.equal(readS3ArtworkCheckpoint(config, backup.name).databaseSha256, sha(before));
        assert.equal(readS3ArtworkCheckpoint(config, undo).databaseSha256, sha(after));
        assert.equal(readS3ArtworkCheckpoint(config, reverse.recoveryBackupName).databaseSha256, sha(before));
        assert.deepEqual(fs.readFileSync(settings), saved); assert.ok(confirms >= 3);
        assert.equal(fs.existsSync(lock), false);
        await controller.close(); assert.equal(worker.child, null);
        console.log('Clean worker restart, persistent configuration, undo and retained recovery checkpoints: PASS');
        passed = true;
    } finally {
        try { if (controller) await controller.close(); }
        finally {
            if (passed && !worker.child) { if (root) fs.rmSync(root, { recursive: true, force: true }); if (settingsRoot) fs.rmSync(settingsRoot, { recursive: true, force: true }); }
            else console.error('Disposable fixtures retained:', root, settingsRoot, '\nWorker log:', worker.log);
        }
    }
});
