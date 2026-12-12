// @ts-nocheck
'use strict';
// F10B3D3: synthetic transport failures, real SQLite/files/settings and offline IPC.
// Every path is under a fresh OS temporary directory. No hardware or user settings.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { randomUUID, createHash } = require('node:crypto');
const { LibrarySetupProcess } = require('./library-setup-process.cjs');
const { LibrarySetupController } = require('./library-setup-controller.cjs');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const hashes = [Buffer.alloc(20, 7), Buffer.alloc(20, 8)];
const names = hashes.map(h => h.toString('base64url') + '.jpg');
const dbLocation = source => `/${source}/Engine Library/Database2/m.db`;
const artLocation = (source, i) => `/${source}/Engine Library/Artwork/${names[i]}`;

function databaseImage(Database, uuid, title) {
    const db = new Database(':memory:');
    try {
        db.exec(`CREATE TABLE Information(id INTEGER PRIMARY KEY, uuid TEXT);
          CREATE TABLE Track(id INTEGER PRIMARY KEY,path TEXT,filename TEXT,title TEXT,artist TEXT,album TEXT,albumArtId INTEGER,originDatabaseUuid TEXT,originTrackId INTEGER,length REAL,bpmAnalyzed REAL);
          CREATE TABLE PerformanceData(trackId INTEGER PRIMARY KEY,trackData BLOB,beatData BLOB,quickCues BLOB,loops BLOB);
          CREATE TABLE AlbumArt(id INTEGER PRIMARY KEY,hash BLOB,albumArt BLOB);`);
        db.prepare('INSERT INTO Information VALUES(1,?)').run(uuid);
        const track = db.prepare('INSERT INTO Track(id,path,title,albumArtId) VALUES(?,?,?,?)');
        const art = db.prepare('INSERT INTO AlbumArt VALUES(?,?,NULL)');
        hashes.forEach((h, i) => { track.run(i + 1, `Music/${i}.flac`, `${title} ${i}`, i + 1); art.run(i + 1, h); });
        return db.serialize();
    } finally { db.close(); }
}
function tree(folder) {
    const rows = [];
    function visit(dir) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const file = path.join(dir, entry.name), relative = path.relative(folder, file);
            if (entry.isDirectory()) { rows.push([relative, 'directory']); visit(file); }
            else { assert.ok(entry.isFile(), 'Unexpected fixture entry'); rows.push([relative, sha(fs.readFileSync(file))]); }
        }
    }
    visit(folder); return rows;
}
function active(installation, image, artwork) {
    assert.deepEqual(fs.readFileSync(installation.databasePath), image);
    artwork.forEach((bytes, i) => {
        const file = path.join(installation.artworkFolder, names[i]);
        if (bytes === null) assert.equal(fs.existsSync(file), false);
        else assert.deepEqual(fs.readFileSync(file), bytes);
    });
}
function expectInterrupted(progress, first) {
    assert.deepEqual(progress, [
        { total: 2, processed: 0, retrieved: 0, unavailable: 0, bytes: 0 },
        { total: 2, processed: 1, retrieved: 1, unavailable: 0, bytes: first.length }
    ]);
}

test('F10B3D3 interrupted download/update, stale settings, checkpoint refusal and offline recovery', { timeout: 180000 }, async () => {
    const Database = require('better-sqlite3-multiple-ciphers');
    const { StageS3MultiLibraryManager } = require('../dist/research/s3/s3-multi-library-manager');
    const { acquireS3LocalLibrary } = require('../dist/research/s3/s3-local-library-acquisition');
    const { StageS3LibraryStartupRuntime } = require('../dist/research/s3/s3-library-startup-runtime');
    const { StageS3MaintenanceCapture } = require('../dist/research/s3/s3-library-maintenance-capture');
    const { StageS3RemoteLibraryAcquisition } = require('../dist/research/s3/s3-remote-library-acquisition');
    const { StageS3LibraryDownloadSession } = require('../dist/research/s3/s3-library-download-session');
    const { StageS3LibraryMaintenanceSession } = require('../dist/research/s3/s3-library-maintenance-session');
    const { loadS3LibrarySettings, saveS3LibrarySettings } = require('../dist/research/s3/s3-library-settings');
    const { listS3DatabaseBackups } = require('../dist/research/s3/s3-local-library-maintenance');
    const { readS3ArtworkCheckpoint } = require('../dist/research/s3/s3-library-artwork-checkpoint');
    const { artworkTestImages } = require('../dist/research/s3/s3-library-artwork-image');
    const { jpegA, jpegB } = artworkTestImages();
    assert.notEqual(sha(jpegA), sha(jpegB));
    const token = randomUUID();
    const selection = sourceName => ({ deviceToken: token, sourceName, remoteInformationUuid: randomUUID() });
    const A = selection('A (SD)'), B = selection('B (SD)'), C = selection('C (SD)');
    const a1 = databaseImage(Database, A.remoteInformationUuid, 'A original');
    const b1 = databaseImage(Database, B.remoteInformationUuid, 'B original');
    const b2 = databaseImage(Database, B.remoteInformationUuid, 'B changed');
    const c1 = databaseImage(Database, C.remoteInformationUuid, 'C original');
    assert.notEqual(sha(b1), sha(b2));
    const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 's3-failure-e2e-'));
    const settingsFile = path.join(temp, 'studio-libraries.json');
    const worker = new LibrarySetupProcess(path.resolve(__dirname, '..'), process.execPath);
    const manager = new StageS3MultiLibraryManager();
    const dbFiles = new Map([[dbLocation(A.sourceName), a1], [dbLocation(B.sourceName), b1], [dbLocation(C.sourceName), c1]]);
    const artFiles = new Map();
    for (const s of [A, B, C]) {
        artFiles.set(artLocation(s.sourceName, 0), jpegA);
        artFiles.set(artLocation(s.sourceName, 1), jpegB);
    }
    const emitter = new EventEmitter(), artReads = [];
    let runtime, downloads, maintenance, capture, remote, controller;
    let owner = false, closed = false, passed = false, failLocation = null;
    const raw = {
        getSources: async () => {
            const sources = [...dbFiles].map(([location, bytes]) => ({ name: location.split('/')[1], database: { location, size: bytes.length } }));
            emitter.emit('message', { id: 3, message: { sources: sources.map(s => s.name) } });
            return sources;
        },
        getFileSize: async location => (dbFiles.get(location) ?? artFiles.get(location))?.length ?? 0,
        getFileRange: async (location, offset, length) => {
            if (location.includes('/Artwork/')) artReads.push(location);
            if (location === failLocation) throw Error('F10B3D3 injected transfer interruption');
            const bytes = dbFiles.get(location) ?? artFiles.get(location);
            assert.ok(bytes && Number.isSafeInteger(offset) && Number.isSafeInteger(length) && offset >= 0 && length >= 0 && offset + length <= bytes.length, 'Invalid synthetic range');
            return Buffer.from(bytes.subarray(offset, offset + length));
        },
        addListener: (event, listener) => emitter.addListener(event, listener),
        removeListener: (event, listener) => emitter.removeListener(event, listener)
    };
    const retire = () => {
        owner = false;
        capture?.close();
        runtime?.disconnectRemote();
    };
    const refresh = () => runtime.refreshRemote(remote);
    const connect = async () => {
        assert.equal(owner, false);
        owner = true;
        capture = new StageS3MaintenanceCapture(raw, manager, () => owner);
        remote = new StageS3RemoteLibraryAcquisition(manager, capture.service, randomUUID(), token);
        return refresh();
    };
    // Reproduce the worker's artwork-reader retirement policy at the test seam.
    // No fabricated artwork return values: actual acquisition reads the fixture transport.
    const reader = {
        readArtwork: async (handle, trackId) => {
            assert.ok(owner);
            try { return await remote.readArtwork(handle, trackId); }
            catch (error) { retire(); throw error; }
        }
    };
    const checkpoint = (installation, backupName, image, artwork) => {
        const backup = path.join(path.dirname(installation.databasePath), backupName);
        assert.deepEqual(fs.readFileSync(backup), image);
        const cp = readS3ArtworkCheckpoint(installation.configuration, backupName);
        assert.equal(cp.configurationId, installation.configuration.configurationId);
        assert.equal(cp.databaseSha256, sha(image));
        assert.equal(cp.timingAuthorized, false);
        assert.equal(cp.files.length, 2);
        artwork.forEach((bytes, i) => {
            const row = cp.files.find(x => x.filename === names[i]);
            assert.ok(row);
            assert.equal(row.sha256, bytes === null ? null : sha(bytes));
            assert.equal(row.bytes, bytes === null ? 0 : bytes.length);
            const file = path.join(backup + '.artwork', names[i]);
            if (bytes === null) assert.equal(fs.existsSync(file), false);
            else assert.deepEqual(fs.readFileSync(file), bytes);
        });
    };
    const closeSynthetic = () => {
        if (closed) return;
        closed = true; owner = false;
        try { maintenance?.close(); } finally { try { downloads?.close(); } finally { try { capture?.close(); } finally { if (runtime) runtime.close(); else manager.close(); } } }
    };
    try {
        const loaded = loadS3LibrarySettings(settingsFile); assert.equal(loaded.status, 'missing');
        let revision = loaded.revision, saves = 0;
        runtime = new StageS3LibraryStartupRuntime(manager, c => acquireS3LocalLibrary(manager, c), loaded.settings, next => {
            revision = saveS3LibrarySettings(settingsFile, next, revision).revision; saves++;
        });
        runtime.refreshLocal();
        downloads = new StageS3LibraryDownloadSession(runtime, manager);
        maintenance = new StageS3LibraryMaintenanceSession(runtime, manager);
        await connect();
        const prepare = s => downloads.prepare(s, path.join(temp, s.sourceName), capture, refresh, () => owner);
        const bPlan = await prepare(B);
        const bResult = await downloads.executeWithArtwork(bPlan.planId, reader);
        assert.equal(bResult.artwork.status, 'complete'); assert.equal(bResult.artwork.installed, 2);
        assert.equal(bResult.initialCheckpoint, 'verified');
        const b = bResult.installation;
        active(b, b1, [jpegA, jpegB]); checkpoint(b, b.backupName, b1, [jpegA, jpegB]);
        const bBefore = tree(b.configuration.selectedFolder);

        // Download A: the second artwork range fails after the first installation.
        const aPlan = await prepare(A), ap = [], readStart = artReads.length;
        failLocation = artLocation(A.sourceName, 1);
        const aResult = await downloads.executeWithArtwork(aPlan.planId, reader, p => ap.push({ ...p }));
        const a = aResult.installation;
        assert.equal(aResult.artwork.status, 'partial'); assert.equal(aResult.artwork.countsComplete, false);
        assert.equal(aResult.artwork.installed, 1); assert.match(aResult.artwork.reason, /injected transfer interruption/);
        assert.equal(aResult.initialCheckpoint, 'verified'); assert.equal(aResult.view.remotePhase, 'offline');
        assert.equal(aResult.view.timingAuthorized, false); assert.equal(owner, false);
        expectInterrupted(ap, jpegA); assert.deepEqual(artReads.slice(readStart), [artLocation(A.sourceName, 0), artLocation(A.sourceName, 1)]);
        active(a, a1, [jpegA, null]); checkpoint(a, a.backupName, a1, [jpegA, null]);
        assert.deepEqual(tree(b.configuration.selectedFolder), bBefore);
        assert.equal(saves, 2); assert.equal(aResult.view.savedAssociations.length, 2);
        await assert.rejects(downloads.executeWithArtwork(aPlan.planId, reader), /Unknown/);
        console.log('Interrupted first-time download retains database, registration and verified partial checkpoint: PASS');
        const aBefore = tree(a.configuration.selectedFolder);

        // Retire the failed session and use a fresh synthetic transport session.
        failLocation = null; await connect();
        assert.ok(runtime.snapshot().remoteLibraries.filter(r => r.sourceName !== C.sourceName).every(r => r.association?.status === 'associated'));
        // Cause an actual optimistic concurrency failure, without replacing the
        // settings document with invalid data. Trailing whitespace is valid JSON.
        const cPlan = await prepare(C);
        fs.appendFileSync(settingsFile, '\n');
        const staleBytes = fs.readFileSync(settingsFile), staleSettings = loadS3LibrarySettings(settingsFile);
        assert.equal(staleSettings.status, 'ready'); assert.notEqual(staleSettings.revision, revision);
        const cReads = artReads.length;
        await assert.rejects(downloads.executeWithArtwork(cPlan.planId, reader), /Stale library settings revision.*initial backup retained/s);
        const c = { configurationId: cPlan.configurationId, selectedFolder: cPlan.selectedFolder };
        assert.deepEqual(fs.readFileSync(cPlan.databasePath), c1);
        const cBackups = listS3DatabaseBackups(c); assert.equal(cBackups.length, 1);
        assert.deepEqual(fs.readFileSync(path.join(path.dirname(cPlan.databasePath), cBackups[0].name)), c1);
        assert.deepEqual(fs.readdirSync(path.join(c.selectedFolder, 'Engine Library', 'Artwork')), []);
        assert.equal(artReads.length, cReads); assert.equal(saves, 2);
        assert.equal(runtime.snapshot().localLibraries.length, 2); assert.equal(runtime.snapshot().savedAssociations.length, 2);
        assert.deepEqual(fs.readFileSync(settingsFile), staleBytes);
        assert.deepEqual(tree(a.configuration.selectedFolder), aBefore); assert.deepEqual(tree(b.configuration.selectedFolder), bBefore);
        await assert.rejects(downloads.executeWithArtwork(cPlan.planId, reader), /Unknown/);
        console.log('Stale settings revision preserves unregistered database and recovery backup without artwork transfer: PASS');

        // Update B: database commit succeeds, first artwork replaced, second fails.
        // Settings remain deliberately stale; updates do not persist configuration.
        dbFiles.set(dbLocation(B.sourceName), b2);
        artFiles.set(artLocation(B.sourceName, 0), jpegB);
        artFiles.set(artLocation(B.sourceName, 1), jpegA);
        await refresh();
        const uPlan = await maintenance.prepareUpdate(b.configuration.configurationId, capture, refresh, () => owner);
        const up = [], uStart = artReads.length;
        failLocation = artLocation(B.sourceName, 1);
        const updated = await maintenance.executeWithArtwork(uPlan.planId, reader, p => up.push({ ...p }));
        assert.equal(updated.result.status, 'replaced'); assert.equal(updated.result.currentSha256, sha(b2));
        assert.equal(updated.artwork.status, 'partial'); assert.equal(updated.artwork.countsComplete, false);
        assert.equal(updated.artwork.replaced, 1); assert.match(updated.artwork.reason, /injected transfer interruption/);
        assert.equal(updated.outgoingCheckpoint, 'verified'); assert.equal(updated.result.backupName, updated.recoveryBackupName);
        assert.equal(updated.view.remotePhase, 'offline'); assert.equal(owner, false);
        expectInterrupted(up, jpegB); assert.deepEqual(artReads.slice(uStart), [artLocation(B.sourceName, 0), artLocation(B.sourceName, 1)]);
        active(b, b2, [jpegB, jpegB]); checkpoint(b, updated.recoveryBackupName, b1, [jpegA, jpegB]);
        checkpoint(b, b.backupName, b1, [jpegA, jpegB]);
        assert.deepEqual(tree(a.configuration.selectedFolder), aBefore); assert.deepEqual(fs.readFileSync(settingsFile), staleBytes);
        await assert.rejects(maintenance.executeWithArtwork(uPlan.planId, reader), /Unknown/);
        console.log('Interrupted update preserves exact outgoing database/artwork recovery and independent library: PASS');

        const cBefore = tree(c.selectedFolder);
        closeSynthetic(); assert.equal(emitter.listenerCount('message'), 0);
        controller = new LibrarySetupController(worker, settingsFile, {
            showMessageBox: async (_parent, options) => {
                assert.equal(options.defaultId, 0); assert.equal(options.cancelId, 0);
                return { response: 1 };
            }
        }, () => ({}));
        const reopened = await controller.snapshot();
        assert.equal(reopened.remotePhase, 'offline'); assert.equal(reopened.timingAuthorized, false);
        assert.deepEqual(reopened.savedAssociations, staleSettings.settings.associations);
        assert.deepEqual(reopened.localLibraries.map(l => l.configurationId).sort(), [a.configuration.configurationId, b.configuration.configurationId].sort());
        assert.ok(reopened.localLibraries.every(l => l.status === 'ready'));
        // Test pre-mutation refusal using a tampered initial checkpoint, not the
        // verified outgoing checkpoint that will be used for actual recovery.
        const initialFile = path.join(path.dirname(b.databasePath), b.backupName + '.artwork', names[0]);
        fs.writeFileSync(initialFile, jpegB);
        const tamperedTree = tree(b.configuration.selectedFolder);
        await assert.rejects(controller.restoreLibrary(b.configuration.configurationId, b.backupName), /hash mismatch/i);
        assert.deepEqual(tree(b.configuration.selectedFolder), tamperedTree);
        assert.deepEqual(tree(a.configuration.selectedFolder), aBefore);
        assert.deepEqual(fs.readFileSync(settingsFile), staleBytes);
        console.log('Tampered checkpoint refused before active files or recovery inventory change: PASS');

        const undone = await controller.restoreLibrary(b.configuration.configurationId, updated.recoveryBackupName);
        assert.equal(undone.maintenance.kind, 'executed'); assert.equal(undone.maintenance.result.status, 'replaced');
        assert.equal(undone.maintenance.artwork.status, 'complete'); assert.equal(undone.maintenance.artwork.replaced, 1);
        assert.equal(undone.maintenance.artwork.unchanged, 1); assert.equal(undone.maintenance.outgoingCheckpoint, 'verified');
        active(b, b1, [jpegA, jpegB]);
        checkpoint(b, updated.recoveryBackupName, b1, [jpegA, jpegB]);
        checkpoint(b, undone.maintenance.recoveryBackupName, b2, [jpegB, jpegB]);
        assert.deepEqual(tree(a.configuration.selectedFolder), aBefore); assert.deepEqual(tree(c.selectedFolder), cBefore);
        assert.deepEqual(fs.readFileSync(settingsFile), staleBytes);
        await controller.close(); assert.equal(worker.child, null);
        console.log('Actual offline worker recovers interrupted update without altering other libraries or settings: PASS');
        passed = true;
    } finally {
        try { closeSynthetic(); } finally {
            try { if (controller) await controller.close(); }
            finally {
                if (passed && !worker.child) fs.rmSync(temp, { recursive: true, force: true });
                else console.error('Disposable fixture retained for diagnosis:', temp, '\nWorker log:', worker.log);
            }
        }
    }
});

