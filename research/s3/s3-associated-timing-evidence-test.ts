import * as assert from 'node:assert/strict';
import * as zlib from 'node:zlib';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { StageS3MultiLibraryManager } from './s3-multi-library-manager';
import type { S3LibraryHandle } from './s3-multi-library-manager';
import { StageS3LibraryAssociations } from './s3-library-association';
import { acquireS3LocalLibrary } from './s3-local-library-acquisition';
import { compareS3AssociatedTimingEvidence } from './s3-associated-timing-evidence';

// F10C4C2: actual SQLite and acquired disposable local libraries; no hardware.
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
    const manager = new StageS3MultiLibraryManager();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-associated-evidence-'));
    const context = { sessionId: randomUUID(), deviceToken: randomUUID() };
    const A = 'Library A (SD)', B = 'Library B (SD)';
    const network = (source: string, track = 'Music/Same.flac') =>
        `net://${context.deviceToken}/${source}/Engine Library/${track}`;
    const remote = (sourceName: string, bytes: Buffer): S3LibraryHandle => {
        const r = manager.admit({ kind: 'remote', ...context, sourceName }, bytes);
        if (r.status !== 'ready') throw Error(r.reason);
        assert.equal(manager.prepareTrackIndex(r.handle).status, 'ready'); return r.handle;
    };
    const config = (name: string) => ({ configurationId: randomUUID(), selectedFolder: path.join(root, name) });
    const ca = config('A'), cb = config('B');
    const acquire = (c: typeof ca, bytes: Buffer) => {
        const folder = path.join(c.selectedFolder, 'Engine Library', 'Database2');
        fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(path.join(folder, 'm.db'), bytes);
        const r = acquireS3LocalLibrary(manager, c);
        if (r.status !== 'ready') throw Error(r.reason);
        assert.equal(manager.prepareTrackIndex(r.handle).status, 'ready'); return r;
    };
    try {
        const bytesA = image(48000,true), bytesB = image(44100,false);
        const ra = remote(A,bytesA), rb = remote(B,bytesB);
        let la = acquire(ca,bytesA), lb = acquire(cb,bytesB);
        const associations = new StageS3LibraryAssociations(manager);
        const compare = (p: string | null) => compareS3AssociatedTimingEvidence(manager, associations, [la,lb], context, p);
        const match = (source: string) => {
            const r = compare(network(source)); if (r.status !== 'matched') throw Error(r.reason);
            assert.equal(r.timingAuthorized,false); return r;
        };
        const refuse = (p: string | null, reason: string) => {
            const r = compare(p); assert.equal(r.status,'refused');
            if (r.status === 'refused') assert.equal(r.reason,reason); assert.equal(r.timingAuthorized,false);
        };
        assert.equal(ra.informationUuid,rb.informationUuid);
        assert.equal(ra.sha256,la.handle.sha256);
        refuse(network(A),'ASSOCIATION_UNASSOCIATED');
        associations.confirm(ra,la,[la,lb]);
        refuse(network(B),'ASSOCIATION_UNASSOCIATED');
        associations.confirm(rb,lb,[la,lb]);
        const a = match(A), b = match(B);
        assert.equal(a.local,la.handle); assert.equal(b.local,lb.handle);
        assert.equal(a.snapshot.sampleRate,48000); assert.equal(b.snapshot.sampleRate,44100);
        assert.ok(a.cuePositionsEqual && a.loopPositionsEqual && b.cuePositionsEqual && b.loopPositionsEqual);
        console.log('Explicit association, independent overlapping track identity and valid empty banks: PASS');
        // Local track IDs may differ, but the exact path and origin must agree.
        la = acquire(ca,image(48000,true,0,uuid,100));
        const renumbered = match(A); assert.equal(renumbered.remoteTrackId,1); assert.equal(renumbered.localTrackId,101);
        // A grid match is independent of pad edits; neither flag grants authority.
        la = acquire(ca,image(48000,false));
        const edited = match(A); assert.equal(edited.cuePositionsEqual,false); assert.equal(edited.loopPositionsEqual,false);
        la = acquire(ca,image(48000,true,32)); refuse(network(A),'BEAT_GRID_MISMATCH');
        la = acquire(ca,image(48000,true,0,randomUUID())); refuse(network(A),'TRACK_ORIGIN_OR_METADATA_MISMATCH');
        // Equal bytes in another library cannot rescue an associated mismatch.
        lb = acquire(cb,bytesA); la = acquire(ca,bytesB);
        refuse(network(A),'SAMPLE_TIMING_MISMATCH'); refuse(network(B),'SAMPLE_TIMING_MISMATCH');
        lb = acquire(cb,bytesB); assert.equal(match(B).local,lb.handle);
        la = acquire(ca,bytesA);
        refuse(network(A,'Music/Missing.flac'),'REMOTE_TIMING_UNAVAILABLE');
        refuse(network(A,'Music/Case.flac'),'TRACK_UNAVAILABLE');
        refuse(network(A,'Music/Other/Same.flac'),'TRACK_UNAVAILABLE');
        refuse(network('Unknown (SD)'),'SOURCE_UNAVAILABLE');
        refuse(null,'NO_TRACK');
        console.log('Exact path/origin, renumbered rows, grid/sample disagreement and independent pad comparison: PASS');
        const oldLocal = la;
        la = acquire(ca,bytesA);
        const stale = compareS3AssociatedTimingEvidence(manager,associations,[oldLocal,lb],context,network(A));
        assert.equal(stale.status,'refused'); assert.equal(match(A).local,la.handle);
        manager.remove(ra); refuse(network(A),'SOURCE_UNAVAILABLE'); assert.equal(match(B).remote,rb);
        const next = remote(A,bytesA); assert.equal(match(A).remote,next);
        associations.remove(context.deviceToken,A); refuse(network(A),'ASSOCIATION_UNASSOCIATED');
        assert.equal(match(B).local,lb.handle);
        console.log('Local revision, remote retirement/reconnect and association removal stay isolated: PASS');
    } finally { manager.close(); fs.rmSync(root,{recursive:true,force:true}); }
    console.log('S3-F10C4C2 strict associated timing evidence: PASS (hardware NONE)');
}
if (require.main === module) { try { test(); } catch (error) { console.error(error); process.exitCode = 1; } }
