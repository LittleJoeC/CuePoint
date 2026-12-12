import * as assert from 'node:assert/strict';
import * as zlib from 'node:zlib';
import { createHash, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3-multiple-ciphers';
import { StageS3MultiLibraryManager } from './s3-multi-library-manager';
import type { S3LibraryHandle, S3LibraryScope } from './s3-multi-library-manager';

// F10C4C1: actual SQLite, independent immutable snapshots; no hardware/disk.
function compressed(raw: Buffer): Buffer {
    const h = Buffer.alloc(4); h.writeUInt32BE(raw.length);
    return Buffer.concat([h, zlib.deflateSync(raw)]);
}
function fields(rate: number, saved: boolean) {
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
            grid.writeDoubleLE(offset, p); grid.writeBigInt64LE(BigInt(beat), p + 8);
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
function image(rate: number, saved: boolean): Buffer {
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
            track.run(i + 1, 'Music/' + name, name, name, 'Artist', i === 8 ? null : uuid, i + 1);
        const f = fields(rate, saved);
        const perf = db.prepare('INSERT INTO PerformanceData VALUES(?,?,?,?,?)');
        const good = (id: number) => perf.run(id, f.trackData, f.beatData, f.quickCues, f.loops);
        good(1); // No row for 2.
        perf.run(3, f.trackData, null, f.quickCues, f.loops);
        perf.run(4, f.trackData, Buffer.alloc(128 * 1024 + 1), f.quickCues, f.loops);
        perf.run(5, f.trackData, Buffer.from('malformed'), f.quickCues, f.loops);
        good(6); good(7); good(8); good(9); good(10);
        return db.serialize();
    } finally { db.close(); }
}
function test(): void {
    const manager = new StageS3MultiLibraryManager();
    const sessionId = randomUUID(), deviceToken = randomUUID();
    const remote = (sourceName: string): S3LibraryScope => ({ kind: 'remote', sessionId, deviceToken, sourceName });
    const local: S3LibraryScope = { kind: 'local', configurationId: randomUUID() };
    const admit = (scope: S3LibraryScope, bytes: Buffer): S3LibraryHandle => {
        const r = manager.admit(scope, bytes); if (r.status !== 'ready') throw Error(r.reason); return r.handle;
    };
    const read = (h: S3LibraryHandle, p = 'Music/Same.flac') => {
        const r = manager.readTimingSnapshot(h, p);
        if (r.status !== 'ready') throw Error(r.reason);
        assert.equal(r.timingAuthorized, false);
        assert.equal(r.snapshot.stageLinqIdentity, 'not_verified');
        assert.equal(r.snapshot.gridPreference, 'adjusted_candidate_unverified');
        return r;
    };
    try {
        const aBytes = image(48000, true), bBytes = image(44100, false);
        const a = admit(remote('Library A (SD)'), aBytes), b = admit(remote('Library B (SD)'), bBytes), l = admit(local, aBytes);
        assert.equal(a.informationUuid, b.informationUuid); assert.equal(a.sha256, l.sha256);
        assert.equal(manager.readTimingSnapshot(a, 'Music/Same.flac').status, 'refused');
        for (const h of [a,b,l]) assert.equal(manager.prepareTrackIndex(h).status, 'ready');
        const ar = read(a), br = read(b), lr = read(l);
        assert.equal(ar.track.id, br.track.id); assert.equal(ar.track.path, br.track.path);
        assert.equal(ar.snapshot.sampleRate, 48000); assert.equal(br.snapshot.sampleRate, 44100);
        assert.equal(ar.snapshot.sampleCount, 4800000); assert.equal(br.snapshot.sampleCount, 4410000);
        assert.equal(ar.snapshot.hotCues[0].seconds, 4); assert.equal(ar.snapshot.loops[5].startSeconds, 8);
        assert.ok(br.snapshot.hotCues.every(c => c.state === 'empty'));
        assert.ok(br.snapshot.loops.every(l => l.state === 'empty'));
        assert.deepEqual(ar.snapshot, lr.snapshot); assert.equal(ar.beatDataSha256, lr.beatDataSha256);
        assert.equal(ar.beatDataSha256, createHash('sha256').update(fields(48000,true).beatData).digest('hex'));
        assert.notEqual(ar.beatDataSha256, br.beatDataSha256);
        console.log('Independent remote and local timing snapshots; identical path/ID/UUID does not share data: PASS');
        for (const name of ['Missing.flac','Null.flac','Oversized.flac','Malformed.flac','Duplicate.flac','Case.flac','case.flac','BadOrigin.flac'])
            assert.equal(manager.readTimingSnapshot(a, 'Music/' + name).status, 'refused', name);
        for (const p of ['Same.flac','Music/same.flac','Music/../Same.flac','Music/Other/Same.flac'])
            assert.equal(manager.readTimingSnapshot(a,p).status, 'refused', p);
        assert.equal(manager.readTimingSnapshot({...a},'Music/Same.flac').status,'refused');
        // A consumer cannot change the immutable database by editing a decoded result.
        assert.notEqual(read(a).snapshot, ar.snapshot);
        assert.equal(manager.readPadFields(a,'Music/Malformed.flac').status,'ready');
        console.log('Missing, malformed, oversized, ambiguous and unowned timing evidence refused; pad reader unaffected: PASS');
        const next = admit(remote('Library A (SD)'), bBytes);
        assert.equal(manager.readTimingSnapshot(a,'Music/Same.flac').status,'refused');
        assert.equal(manager.prepareTrackIndex(next).status,'ready'); assert.equal(read(next).snapshot.sampleRate,44100);
        assert.equal(manager.remove(next),true); assert.equal(manager.readTimingSnapshot(next,'Music/Same.flac').status,'refused');
        assert.equal(read(b).snapshot.sampleRate,44100); assert.equal(read(l).snapshot.sampleRate,48000);
        console.log('Revision replacement, removal and independent remaining library evidence: PASS');
    } finally { manager.close(); }
    console.log('S3-F10C4C1 independent exact-track timing acquisition: PASS (hardware NONE)');
}
if (require.main === module) { try { test(); } catch (error) { console.error(error); process.exitCode = 1; } }
