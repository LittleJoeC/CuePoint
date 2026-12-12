import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3-multiple-ciphers';
import { StageS3LiveLibraryDashboardHost } from './s3-live-library-dashboard-host';
import { StageS3LiveEventRecorder } from './s3-live-event-recorder';
import { saveS3MultiLibraryRecordingMetadata, readS3MultiLibraryRecordingMetadata } from './s3-multi-library-recording-metadata-store';
import { S3MultiLibraryRecordingArtworkCollector } from './s3-multi-library-recording-artwork-collector';
import { readS3MultiLibraryRecordingArtwork } from './s3-multi-library-recording-artwork-store';
import { artworkTestImages } from './s3-library-artwork-image';
import type { S3RemoteFileTransfer } from './s3-remote-library-acquisition';
import type { S3SourceSnapshot } from './s3-source-controller';
import type { S3DashboardState, S3DashboardDeck } from './s3-dashboard-state';

// F10D4A: exercise the actual host, native SQLite, remote acquisition,
// shared FileTransfer queue, recorder and v2 companions. Only the wire
// and playback state are fixtures. No hardware or existing files used.
function image(uuid: string, hash: Buffer, png: Buffer): Buffer {
    const db = new Database(':memory:');
    try {
        db.exec(`CREATE TABLE Information(id INTEGER PRIMARY KEY, uuid TEXT);
            CREATE TABLE Track(id INTEGER PRIMARY KEY,path TEXT,filename TEXT,title TEXT,artist TEXT,album TEXT,albumArtId INTEGER,originDatabaseUuid TEXT,originTrackId INTEGER,length REAL,bpmAnalyzed REAL);
            CREATE TABLE PerformanceData(trackId INTEGER PRIMARY KEY,trackData BLOB,beatData BLOB,quickCues BLOB,loops BLOB);
            CREATE TABLE AlbumArt(id INTEGER PRIMARY KEY,hash BLOB,albumArt BLOB);`);
        db.prepare('INSERT INTO Information VALUES(1,?)').run(uuid);
        const track = db.prepare('INSERT INTO Track VALUES(?,?,?,?,?,NULL,?,?,?,100,128)');
        for (const [i, name] of ['Same.flac', 'Shared.flac', 'Embedded.flac'].entries())
            track.run(i + 1, 'Music/' + name, name, name, 'Fixture', i === 2 ? 2 : 1, uuid, i + 1);
        db.prepare('INSERT INTO AlbumArt VALUES(1,?,NULL)').run(hash);
        db.prepare('INSERT INTO AlbumArt VALUES(2,NULL,?)').run(png);
        return db.serialize();
    } finally { db.close(); }
}
async function test(): Promise<void> {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 's3-recording-host-'));
    const deviceToken = randomUUID(), token = 7, uuid = randomUUID();
    const names = ['Library A (SD)', 'Library B (USB)'];
    const images = artworkTestImages(), hash = Buffer.alloc(20, 7), filename = hash.toString('base64url') + '.jpg';
    const db = image(uuid, hash, images.png);
    const dbPath = (name: string) => `/${name}/Engine Library/Database2/m.db`;
    const artPath = (name: string) => `/${name}/Engine Library/Artwork/${filename}`;
    const key = (name: string, file = 'Same.flac') => `net://${deviceToken}/${name}/Engine Library/Music/${file}`;
    const files = new Map<string, Buffer>([[dbPath(names[0]), db], [dbPath(names[1]), db],
        [artPath(names[0]), images.jpegA], [artPath(names[1]), images.jpegB]]);
    const emitter = new EventEmitter();
    const ranges = new Map<string, number>();
    let inFlight = 0, peak = 0, sourceRequests = 0;
    const wire: S3RemoteFileTransfer = {
        getSources: async () => {
            sourceRequests++; emitter.emit('message', { id: 3, message: { sources: names } });
            return names.map(name => ({ name, database: { location: dbPath(name), size: db.length } }));
        },
        getFileSize: async p => files.get(p)?.length ?? 0,
        getFileRange: async (p, offset, length) => {
            ranges.set(p, (ranges.get(p) ?? 0) + 1);
            peak = Math.max(peak, ++inFlight);
            try {
                await new Promise<void>(resolve => setImmediate(resolve));
                const bytes = files.get(p); assert.ok(bytes, 'Unexpected fixture read');
                return Buffer.from(bytes.subarray(offset, offset + length));
            } finally { inFlight--; }
        },
        addListener: (event, listener) => emitter.addListener(event, listener),
        removeListener: (event, listener) => emitter.removeListener(event, listener)
    };
    let owner: S3SourceSnapshot = { mode: 'live', token, status: 'ready', error: null };
    const readState = (): S3DashboardState => ({ mode: owner.mode, sourceStatus: owner.status, sessionToken: owner.token,
        crossfaderPosition: null, decks: (['A','B','C','D'] as const).map((deck, i): S3DashboardDeck => ({
            deck, clockStatus: i < 2 ? 'fresh' : 'unavailable', positionSeconds: i < 2 ? 2 : null,
            trackKey: i < 2 ? key(names[i]) : null, ageMs: i < 2 ? 0 : null,
            beat: null, bpm: null, faderPosition: null
        })) });
    const host = new StageS3LiveLibraryDashboardHost(deviceToken, 'Absent legacy (SD)', () => owner, readState);
    const recorder = new StageS3LiveEventRecorder(root, 'session');
    let second: StageS3LiveLibraryDashboardHost | null = null;
    try {
        assert.equal((await host.prepareRecordingLibraries()).status, 'missing');
        await host.start(wire, async () => { throw Error('Unexpected legacy catalog'); });
        assert.equal(host.status, 'ready'); assert.equal(host.legacyReady, false);
        const before = [...ranges.entries()]; assert.equal(sourceRequests, 1);
        const pending = host.prepareRecordingLibraries(); assert.equal(host.prepareRecordingLibraries(), pending);
        const prepared = await pending; assert.ok(prepared.status === 'ready');
        assert.equal(await host.prepareRecordingLibraries(), prepared);
        assert.ok(host.isRecordingLibrariesCurrent(prepared));
        assert.equal(host.isRecordingLibrariesCurrent({ ...prepared }), false);
        assert.equal(host.recordingArtworkSource({ ...prepared }), null);
        assert.equal(prepared.inputs.length, 2);
        assert.deepEqual(prepared.inputs.map(x => x.entries.length), [3,3]);
        assert.equal(prepared.inputs[0].handle.sha256, prepared.inputs[1].handle.sha256);
        assert.notEqual(prepared.inputs[0].handle.revision, prepared.inputs[1].handle.revision);
        assert.deepEqual([...ranges.entries()], before); assert.equal(sourceRequests, 1);
        assert.deepEqual(fs.readdirSync(root), []);
        const source = host.recordingArtworkSource(prepared); assert.ok(source);
        const ha = prepared.inputs.find(x => x.handle.scope.kind === 'remote' && x.handle.scope.sourceName === names[0])!.handle;
        assert.equal(source.isCurrent({ ...ha }), false);
        assert.equal(source.resolve(key(names[0], 'same.flac')).status, 'unavailable');
        assert.equal((await source.readArtwork(ha, 999)).status, 'unavailable');
        assert.deepEqual([...ranges.entries()], before);
        console.log('Host-owned preparation, exact catalog identity, no legacy dependency or extra transfers: PASS');
        const started = recorder.start(token), directory = recorder.recordingDirectory!;
        assert.ok(started.filename && directory);
        const receipt = saveS3MultiLibraryRecordingMetadata(directory, started.filename, token, deviceToken, prepared,
            value => host.isRecordingLibrariesCurrent(value));
        assert.ok(receipt.status === 'saved');
        assert.ok(recorder.record('connected', { deviceToken, bootstrapSnapshot: true }));
        assert.ok(recorder.record('bootstrapSnapshot', { sourceDeviceToken: deviceToken, sourceSessionToken: token,
            schema: 'StageS3-F9C4A3-bootstrap-v1', bootstrapSnapshot: true, recordingMetadata: receipt }));
        const collector = new S3MultiLibraryRecordingArtworkCollector(directory, {
            recordingFilename: started.filename, sourceSessionToken: token, deviceToken,
            librarySessionId: prepared.context.sessionId, metadataSha256: receipt.sha256
        }, prepared, source);
        const display = host.lookup('A', key(names[0])); assert.ok(display.artworkUrl);
        const displayed = host.getImage(display.artworkUrl.split('/').pop()!);
        for (const k of [key(names[0]), key(names[0], 'Shared.flac'), key(names[1]), key(names[1], 'Embedded.flac')])
            collector.observe(k, token);
        assert.deepEqual((await displayed)?.bytes, images.jpegA);
        assert.equal((await recorder.stop()).state, 'idle');
        const art = await collector.finish();
        assert.equal(art.savedTracks, 4); assert.equal(art.uniqueImages, 3); assert.equal(peak, 1);
        assert.equal(ranges.get(artPath(names[0])), 2); // display + one scoped recording image
        assert.equal(ranges.get(artPath(names[1])), 1); assert.equal(sourceRequests, 1);
        const recordingPath = path.join(directory, started.filename);
        assert.equal(readS3MultiLibraryRecordingMetadata(recordingPath).status, 'available');
        const stored = readS3MultiLibraryRecordingArtwork(recordingPath);
        assert.equal(stored.status, 'available'); assert.equal(stored.savedTracks, 4);
        const a = stored.lookup(key(names[0])), b = stored.lookup(key(names[1])), c = stored.lookup(key(names[1], 'Embedded.flac'));
        assert.ok(a?.status === 'saved' && b?.status === 'saved' && c?.status === 'saved');
        assert.notEqual(a.artworkName, b.artworkName); assert.equal(stored.lookup(key(names[0], 'Shared.flac'))?.artworkName, a.artworkName);
        assert.deepEqual(stored.artworkBytes(a.artworkName)?.bytes, images.jpegA);
        assert.deepEqual(stored.artworkBytes(b.artworkName)?.bytes, images.jpegB);
        assert.deepEqual(stored.artworkBytes(c.artworkName), { mimeType: 'image/png', bytes: images.png });
        assert.equal(host.status, 'ready'); assert.ok(host.isRecordingLibrariesCurrent(prepared));
        console.log('Real host, shared display/recording transfer serialization and independent JPEG/PNG round-trip: PASS');
        host.close(); const closed = [...ranges.entries()];
        assert.equal(host.isRecordingLibrariesCurrent(prepared), false); assert.equal(source.isCurrent(ha), false);
        assert.equal(source.resolve(key(names[0])).status, 'unavailable');
        assert.equal((await source.readArtwork(ha, 1)).status, 'unavailable');
        assert.deepEqual([...ranges.entries()], closed);
        assert.equal(readS3MultiLibraryRecordingArtwork(recordingPath).savedTracks, 4);
        // Retire a separate host during the yielded catalog preparation.
        owner = { ...owner, token: token + 1 };
        second = new StageS3LiveLibraryDashboardHost(deviceToken, 'Absent legacy (SD)', () => owner, readState);
        await second.start(wire, async () => {}); assert.equal(second.status, 'ready');
        const ending = setImmediate(() => { owner = { ...owner, token: token + 2, status: 'disconnected' }; });
        const retired = await second.prepareRecordingLibraries(); clearImmediate(ending);
        assert.equal(retired.status, 'refused'); assert.equal(second.status, 'closed');
        assert.equal(second.isRecordingLibrariesCurrent(retired), false);
        assert.equal((await second.prepareRecordingLibraries()).status, 'missing');
        console.log('Retirement during preparation, stale artwork capability refusal and offline independence: PASS');
    } finally { await recorder.stop(); host.close(); second?.close(); fs.rmSync(root, { recursive: true, force: true }); }
    console.log('S3-F10D4A live recording library host: PASS (hardware NONE)');
}
if (require.main === module) void test().catch(error => { console.error(error); process.exitCode = 1; });
