import * as assert from 'node:assert/strict';
import * as zlib from 'node:zlib';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3-multiple-ciphers';
import { StageS3MultiLibraryManager } from './s3-multi-library-manager';
import type { S3LibraryHandle, S3LibraryScope, S3LibraryPadFields } from './s3-multi-library-manager';
import { decodeS3SdDisplayPads } from './s3-sd-display-pad-decoder';

// Hardware-free actual SQLite test. Fixtures use the existing decoder format.
function compressed(bytes: Buffer): Buffer {
    const length = Buffer.alloc(4); length.writeUInt32BE(bytes.length);
    return Buffer.concat([length, zlib.deflateSync(bytes)]);
}
function fields(saved: boolean) {
    const timing = Buffer.alloc(16);
    timing.writeDoubleBE(48000, 0); timing.writeBigUInt64BE(4800000n, 8);
    const cues = Buffer.alloc(8 + 8 * 13 + 17); cues.writeBigUInt64BE(8n);
    const loops = Buffer.alloc(8 + 8 * 23); loops.writeBigUInt64LE(8n);
    for (let i = 0; i < 8; i++) {
        const c = 8 + 13 * i + 1, l = 8 + 23 * i + 1;
        cues.writeDoubleBE(saved && i === 0 ? 192000 : -1, c);
        cues.set([255, 170, 102, 255], c + 8);
        const hasLoop = saved && i === 5;
        loops.writeDoubleLE(hasLoop ? 384000 : -1, l);
        loops.writeDoubleLE(hasLoop ? 576000 : -1, l + 8);
        loops.set([hasLoop ? 1 : 0, hasLoop ? 1 : 0, 255, 34, 187, 136], l + 16);
    }
    return { trackData: compressed(timing), quickCues: compressed(cues), loops };
}
const infoUuid = randomUUID();
function image(saved: boolean): Buffer {
    const db = new Database(':memory:');
    try {
        db.exec(`CREATE TABLE Information(id INTEGER PRIMARY KEY, uuid TEXT);
            CREATE TABLE Track(id INTEGER PRIMARY KEY, path TEXT, filename TEXT, title TEXT,
                artist TEXT, album TEXT, albumArtId INTEGER, originDatabaseUuid TEXT,
                originTrackId INTEGER, length REAL, bpmAnalyzed REAL);
            CREATE TABLE PerformanceData(trackId INTEGER PRIMARY KEY, trackData BLOB,
                beatData BLOB, quickCues BLOB, loops BLOB);
            CREATE TABLE AlbumArt(id INTEGER PRIMARY KEY, hash BLOB, albumArt BLOB);`);
        db.prepare('INSERT INTO Information VALUES(1, ?)').run(infoUuid);
        const track = db.prepare('INSERT INTO Track VALUES(?, ?, ?, ?, ?, NULL, NULL, ?, ?, 100, 128)');
        for (const [i, name] of ['Same.flac','Missing.flac','Null.flac','Oversized.flac','Malformed.flac','EmptyBlob.flac','BadTiming.flac','Case.flac','case.flac'].entries())
            track.run(i + 1, 'Music/' + name, name, name, 'Same artist', infoUuid, i + 1);
        const f = fields(saved);
        const perf = db.prepare('INSERT INTO PerformanceData VALUES(?, ?, ?, ?, ?)');
        // beatData is deliberately irrelevant to saved-pad decoding.
        perf.run(1, f.trackData, Buffer.alloc(256 * 1024), f.quickCues, f.loops);
        perf.run(3, f.trackData, null, null, null);
        perf.run(4, f.trackData, null, Buffer.alloc(128 * 1024 + 1), f.loops);
        perf.run(5, f.trackData, null, f.quickCues, 'not a blob');
        perf.run(6, f.trackData, null, Buffer.alloc(0), f.loops);
        perf.run(7, Buffer.alloc(1), null, f.quickCues, f.loops);
        perf.run(8, f.trackData, null, f.quickCues, f.loops);
        return db.serialize();
    } finally { db.close(); }
}
function test(): void {
    const manager = new StageS3MultiLibraryManager();
    const sessionId = randomUUID(), deviceToken = randomUUID();
    const scope = (sourceName: string): S3LibraryScope => ({ kind: 'remote', sessionId, deviceToken, sourceName });
    const admit = (s: S3LibraryScope, data: Buffer): S3LibraryHandle => {
        const result = manager.admit(s, data);
        if (result.status !== 'ready') throw Error(result.reason);
        return result.handle;
    };
    const read = (h: S3LibraryHandle, p: string): Extract<S3LibraryPadFields, {status: 'ready'}> => {
        const result = manager.readPadFields(h, p);
        assert.equal(result.status, 'ready');
        if (result.status !== 'ready') throw Error('Expected ready fields');
        assert.equal(result.timingAuthorized, false); return result;
    };
    try {
        const a = admit(scope('Library A (SD)'), image(true));
        const b = admit(scope('Library B (SD)'), image(false));
        assert.equal(a.informationUuid, b.informationUuid);
        assert.equal(manager.readPadFields(a, 'Music/Same.flac').status, 'refused');
        assert.equal(manager.prepareTrackIndex(a).status, 'ready');
        assert.equal(manager.prepareTrackIndex(b).status, 'ready');
        const ar = read(a, 'Music/Same.flac'), br = read(b, 'Music/Same.flac');
        assert.equal(ar.track.id, br.track.id);
        const ap = decodeS3SdDisplayPads(ar.fields), bp = decodeS3SdDisplayPads(br.fields);
        assert.equal(ap.cues.status, 'available'); assert.equal(ap.loops.status, 'available');
        assert.equal(ap.cues.slots?.[0].seconds, 4); assert.equal(ap.loops.slots?.[5].startSeconds, 8);
        assert.equal(bp.cues.status, 'available'); assert.equal(bp.loops.status, 'available');
        assert.equal(bp.cues.slots?.length, 8); assert.equal(bp.loops.slots?.length, 8);
        assert.ok(bp.cues.slots?.every(c => c.state === 'empty'));
        assert.ok(bp.loops.slots?.every(l => l.state === 'empty'));
        console.log('Independent saved and genuinely empty banks with identical track IDs and paths: PASS');
        assert.equal(manager.readPadFields(a, 'Music/Missing.flac').status, 'missing');
        const absent = decodeS3SdDisplayPads(read(a, 'Music/Null.flac').fields);
        assert.equal(absent.cues.status, 'missing'); assert.equal(absent.loops.status, 'missing');
        for (const name of ['Oversized.flac','EmptyBlob.flac']) {
            const f = read(a, 'Music/' + name).fields;
            assert.equal(f.quickCues, 0);
            const decoded = decodeS3SdDisplayPads(f);
            assert.equal(decoded.cues.status, 'refused'); assert.equal(decoded.loops.status, 'available');
        }
        const malformed = decodeS3SdDisplayPads(read(a, 'Music/Malformed.flac').fields);
        assert.equal(malformed.cues.status, 'available'); assert.equal(malformed.loops.status, 'refused');
        const bad = decodeS3SdDisplayPads(read(a, 'Music/BadTiming.flac').fields);
        assert.equal(bad.timingStatus, 'refused'); assert.equal(bad.cues.status, 'refused'); assert.equal(bad.loops.status, 'refused');
        console.log('Missing rows, null fields, bounded BLOBs and independent bank refusal: PASS');
        assert.ok(Buffer.isBuffer(ar.fields.quickCues)); ar.fields.quickCues.fill(0);
        assert.equal(decodeS3SdDisplayPads(read(a, 'Music/Same.flac').fields).cues.slots?.[0].seconds, 4);
        for (const p of ['Same.flac','Music/same.flac','Music/Case.flac','Music/case.flac','Music/../Same.flac'])
            assert.equal(manager.readPadFields(a, p).status, 'refused');
        assert.equal(manager.readPadFields({...a}, 'Music/Same.flac').status, 'refused');
        const next = admit(scope('Library A (SD)'), image(false));
        assert.equal(manager.readPadFields(a, 'Music/Same.flac').status, 'refused');
        assert.equal(manager.prepareTrackIndex(next).status, 'ready');
        assert.ok(decodeS3SdDisplayPads(read(next, 'Music/Same.flac').fields).cues.slots?.every(c => c.state === 'empty'));
        assert.equal(manager.remove(next), true);
        assert.equal(manager.readPadFields(next, 'Music/Same.flac').status, 'refused');
        assert.equal(read(b, 'Music/Same.flac').track.id, 1);
        console.log('Exact path, collision, ownership, revision and removal guards: PASS');
    } finally { manager.close(); }
    console.log('S3-F10C4A independent saved-pad field acquisition: PASS (hardware NONE)');
}
if (require.main === module) {
    try { test(); } catch (error) { console.error(error); process.exitCode = 1; }
}
