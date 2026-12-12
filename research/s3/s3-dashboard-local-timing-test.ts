import * as assert from 'node:assert/strict';
import * as zlib from 'node:zlib';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { StageS3MultiLibraryManager } from './s3-multi-library-manager';
import type { S3LibraryHandle } from './s3-multi-library-manager';
import { compareS3AssociatedTimingEvidence } from './s3-associated-timing-evidence';
import { StageS3DashboardLocalTiming } from './s3-dashboard-local-timing';
import { readS3DashboardLibrarySettings, S3_DESKTOP_LIBRARY_SETTINGS } from './s3-dashboard-library-settings';
import { saveS3LibrarySettings } from './s3-library-settings';

// F10C4C4B: actual SQLite and disposable startup-only library snapshots.
// Timing fixture format retained from F10C4C2.
function compressed(raw: Buffer): Buffer {
    const h = Buffer.alloc(4); h.writeUInt32BE(raw.length);
    return Buffer.concat([h, zlib.deflateSync(raw)]);
}
function fields(rate: number, saved: boolean, shift: number) {
    const samples = rate * 100;
    const timing = Buffer.alloc(16);
    timing.writeDoubleBE(rate, 0); timing.writeBigUInt64BE(BigInt(samples), 8);
    // Existing cached snapshot fixture format: default + adjusted grids.
    const grid = Buffer.alloc(33 + 2 * (8 + 2 * 24));
    grid.writeDoubleBE(rate, 0); grid.writeDoubleBE(samples, 8); grid.writeUInt8(1, 16);
    let p = 17;
    for (const span of [16, 32]) {
        grid.writeBigInt64BE(2n, p); p += 8;
        for (const [beat, offset, count] of [[-4, -rate, span], [span - 4, 2 * rate, 0]]) {
            grid.writeDoubleLE(offset + shift, p); grid.writeBigInt64LE(BigInt(beat), p + 8);
            grid.writeInt32LE(count, p + 16); grid.writeInt32LE(0, p + 20); p += 24;
        }
    }
    const cues = Buffer.alloc(8 + 8 * 13 + 17); cues.writeBigUInt64BE(8n);
    const loops = Buffer.alloc(8 + 8 * 23); loops.writeBigUInt64LE(8n);
    for (let i = 0; i < 8; i++) {
        const c = 8 + i * 13 + 1, l = 8 + i * 23 + 1;
        cues.writeDoubleBE(saved && i === 0 ? 4 * rate : -1, c);
        cues.set([255, 170, 102, 255], c + 8);
        const hasLoop = saved && i === 5;
        loops.writeDoubleLE(hasLoop ? 8 * rate : -1, l);
        loops.writeDoubleLE(hasLoop ? 12 * rate : -1, l + 8);
        loops.set([hasLoop ? 1 : 0, hasLoop ? 1 : 0, 255, 34, 187, 136], l + 16);
    }
    return { trackData: compressed(timing), beatData: compressed(grid), quickCues: compressed(cues), loops };
}
const uuid = randomUUID();
function image(rate: number, saved: boolean, shift = 0, origin = uuid, rowOffset = 0): Buffer {
    const db = new Database(':memory:');
    try {
        db.exec(`CREATE TABLE Information(id INTEGER PRIMARY KEY, uuid TEXT);
            CREATE TABLE Track(id INTEGER PRIMARY KEY,path TEXT,filename TEXT,title TEXT,artist TEXT,album TEXT,albumArtId INTEGER,originDatabaseUuid TEXT,originTrackId INTEGER,length REAL,bpmAnalyzed REAL);
            CREATE TABLE PerformanceData(trackId INTEGER PRIMARY KEY,trackData BLOB,beatData BLOB,quickCues BLOB,loops BLOB);
            CREATE TABLE AlbumArt(id INTEGER PRIMARY KEY,hash BLOB,albumArt BLOB);`);
        db.prepare('INSERT INTO Information VALUES(1,?)').run(uuid);
        const track = db.prepare('INSERT INTO Track VALUES(?,?,?,?,?,NULL,NULL,?,?,100,128)');
        const names = ['Same.flac','Missing.flac','Null.flac','Oversized.flac','Malformed.flac','Duplicate.flac','Case.flac','case.flac','BadOrigin.flac','Duplicate.flac'];
        for (const [i, name] of names.entries())
            track.run(i + 1 + rowOffset, 'Music/' + name, name, name, 'Artist', i === 8 ? null : origin, i + 1);
        const f = fields(rate, saved, shift);
        const perf = db.prepare('INSERT INTO PerformanceData VALUES(?,?,?,?,?)');
        const good = (id: number) => perf.run(id + rowOffset, f.trackData, f.beatData, f.quickCues, f.loops);
        good(1); // No row for 2.
        perf.run(3 + rowOffset, f.trackData, null, f.quickCues, f.loops);
        perf.run(4 + rowOffset, f.trackData, Buffer.alloc(128 * 1024 + 1), f.quickCues, f.loops);
        perf.run(5 + rowOffset, f.trackData, Buffer.from('malformed'), f.quickCues, f.loops);
        good(6); good(7); good(8); good(9); good(10);
        return db.serialize();
    } finally { db.close(); }
}
function test(): void {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 's3-local-timing-'));
    const remoteManager = new StageS3MultiLibraryManager();
    const deviceToken = randomUUID(), sessionId = randomUUID(), foreignDevice = randomUUID();
    const context = { deviceToken, sessionId };
    const network = (source: string) => `net://${deviceToken}/${source}/Engine Library/Music/Same.flac`;
    const configs = ['A', 'B', 'Missing', 'Wrong identity', 'Moved', 'Foreign', 'Unassociated'].map(name => ({
        configurationId: randomUUID(), selectedFolder: path.join(root, name)
    }));
    const dbPath = (c: typeof configs[number]) => path.join(c.selectedFolder, 'Engine Library', 'Database2', 'm.db');
    const [a, b, missing, wrong, moved, foreign, unused] = configs;
    const bytesA = image(48000, true), bytesB = image(44100, false);
    for (const [config, bytes] of [[a, bytesA], [b, bytesB], [wrong, bytesA], [moved, bytesA]] as const) {
        const file = dbPath(config); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes);
    }
    const binding = (c: typeof a, sourceName: string, token = deviceToken, localUuid = uuid, databasePath = dbPath(c)) => ({
        deviceToken: token, sourceName, remoteInformationUuid: uuid,
        localConfigurationId: c.configurationId, localInformationUuid: localUuid, localDatabasePath: databasePath
    });
    const settingsFile = path.join(root, 'studio-libraries.json');
    saveS3LibrarySettings(settingsFile, { version: 1, localLibraries: configs, associations: [
        binding(a, 'A (SD)'), binding(b, 'B (SD)'), binding(missing, 'Missing (SD)'),
        binding(wrong, 'Wrong (SD)', deviceToken, randomUUID()),
        binding(moved, 'Moved (SD)', deviceToken, uuid, path.join(root, 'Old location', 'Engine Library', 'Database2', 'm.db')),
        binding(foreign, 'Foreign (SD)', foreignDevice)
    ] }, null);
    const settingsBytes = fs.readFileSync(settingsFile);
    const env = { [S3_DESKTOP_LIBRARY_SETTINGS]: settingsFile };
    const remote = (sourceName: string, bytes: Buffer, token = deviceToken): S3LibraryHandle => {
        const result = remoteManager.admit({ kind: 'remote', sessionId, deviceToken: token, sourceName }, bytes);
        if (result.status !== 'ready') throw Error(result.reason);
        assert.equal(remoteManager.prepareTrackIndex(result.handle).status, 'ready'); return result.handle;
    };
    let local: StageS3DashboardLocalTiming | null = null;
    try {
        for (const settings of [readS3DashboardLibrarySettings({}),
            readS3DashboardLibrarySettings({ [S3_DESKTOP_LIBRARY_SETTINGS]: path.join(root, 'missing.json') }),
            readS3DashboardLibrarySettings({ [S3_DESKTOP_LIBRARY_SETTINGS]: 'relative.json' })]) {
            const empty = new StageS3DashboardLocalTiming(settings, deviceToken);
            try { assert.equal(empty.snapshot().status, settings.status); assert.equal(empty.availableLocals().length, 0); }
            finally { empty.close(); }
        }
        const loaded = readS3DashboardLibrarySettings(env);
        assert.equal(loaded.status, 'ready');
        local = new StageS3DashboardLocalTiming(loaded, deviceToken);
        const view = local.snapshot();
        assert.equal(view.status, 'ready'); assert.equal(view.timingAuthorized, false);
        assert.deepEqual(view.rows.map(r => [r.sourceName, r.status]), [
            ['A (SD)', 'ready'], ['B (SD)', 'ready'], ['Missing (SD)', 'refused'],
            ['Wrong (SD)', 'refused'], ['Moved (SD)', 'refused']
        ]);
        assert.equal(local.availableLocals().length, 2);
        for (const c of [missing, foreign, unused]) assert.equal(fs.existsSync(c.selectedFolder), false);
        assert.deepEqual(fs.readFileSync(settingsFile), settingsBytes);
        console.log('Read-only startup, saved associations only, missing/changed/moved folder isolation: PASS');
        const ra = remote('A (SD)', bytesA), rb = remote('B (SD)', bytesB);
        const rc = remote('Missing (SD)', bytesA), rd = remote('Wrong (SD)', bytesA);
        remote('Moved (SD)', bytesA); remote('Unassociated (SD)', bytesA);
        const rf = remote('Foreign (SD)', bytesA, foreignDevice);
        const joined = local.bindRemote(remoteManager);
        assert.throws(() => local!.bindRemote(remoteManager), /already bound/);
        assert.ok(!joined.inventory.list().includes(rf));
        const compare = (source: string) => compareS3AssociatedTimingEvidence(joined.inventory, joined.associations,
            joined.availableLocals(), context, network(source));
        const match = (source: string) => { const r = compare(source); if (r.status !== 'matched') throw Error(r.reason); return r; };
        const ma = match('A (SD)'), mb = match('B (SD)');
        assert.equal(ma.remote, ra); assert.equal(mb.remote, rb);
        assert.equal(ma.snapshot.sampleRate, 48000); assert.equal(mb.snapshot.sampleRate, 44100);
        assert.equal(ma.local.scope.kind, 'local'); assert.equal(mb.local.scope.kind, 'local');
        assert.notEqual(ma.local, mb.local); assert.equal(ma.remote.sha256, ma.local.sha256);
        for (const source of ['Missing (SD)', 'Wrong (SD)', 'Moved (SD)', 'Unassociated (SD)', 'Foreign (SD)'])
            assert.equal(compare(source).status, 'refused', source);
        assert.equal(joined.inventory.readTrackByPath({ ...ra }, 'Music/Same.flac'), null);
        assert.equal(joined.inventory.readTimingSnapshot({ ...ma.local }, 'Music/Same.flac').status, 'refused');
        assert.equal(joined.inventory.readTimingSnapshot(rf, 'Music/Same.flac').status, 'refused');
        console.log('Exact handle dispatch, independent associated comparison and no foreign or unassociated fallback: PASS');
        remoteManager.remove(ra);
        assert.equal(compare('A (SD)').status, 'refused'); assert.equal(match('B (SD)').local, mb.local);
        assert.equal(joined.inventory.readTrackByPath(ra, 'Music/Same.flac'), null);
        const next = remote('A (SD)', bytesA); assert.equal(match('A (SD)').remote, next);
        const priorRemotes = remoteManager.list();
        local.close(); local.close();
        assert.equal(local.snapshot().status, 'closed'); assert.equal(joined.availableLocals().length, 0);
        assert.equal(joined.inventory.list().length, 0); assert.equal(joined.inventory.readTimingSnapshot(ma.local, 'Music/Same.flac').status, 'refused');
        assert.equal(compare('B (SD)').status, 'refused');
        assert.deepEqual(remoteManager.list(), priorRemotes);
        assert.equal(remoteManager.readTimingSnapshot(rb, 'Music/Same.flac').status, 'ready');
        assert.ok(remoteManager.list().includes(rc) && remoteManager.list().includes(rd));
        for (const [config, bytes] of [[a, bytesA], [b, bytesB], [wrong, bytesA], [moved, bytesA]] as const) {
            const file = dbPath(config); assert.deepEqual(fs.readFileSync(file), bytes);
            assert.deepEqual(fs.readdirSync(path.dirname(file)), ['m.db']);
        }
        assert.deepEqual(fs.readFileSync(settingsFile), settingsBytes);
        console.log('Remote revision retirement, local-only closure, no writes and remote ownership preserved: PASS');
    } finally { local?.close(); remoteManager.close(); fs.rmSync(root, { recursive: true, force: true }); }
    console.log('S3-F10C4C4B dashboard local timing inventory: PASS (hardware NONE)');
}
if (require.main === module) { try { test(); } catch (error) { console.error(error); process.exitCode = 1; } }
