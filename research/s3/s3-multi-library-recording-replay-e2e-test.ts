import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import * as zlib from 'node:zlib';
import Database from 'better-sqlite3-multiple-ciphers';
import { StageS3LiveLibraryDashboardHost } from './s3-live-library-dashboard-host';
import { StageS3LiveEventRecorder } from './s3-live-event-recorder';
import { saveS3MultiLibraryRecordingMetadata, readS3MultiLibraryRecordingMetadata } from './s3-multi-library-recording-metadata-store';
import { StageS3RecordingStartGate, createS3LiveRecordingArtwork } from './s3-live-recording-start';
import type { S3PreparedRecordingLibraries } from './s3-recording-library-metadata-acquisition';
import { StageS3OfflineRecordingReplay } from './s3-offline-recording-replay';
import { StageS3OfflineRecordingDisplayCatalog } from './s3-offline-recording-display-catalog';
import { readS3MultiLibraryRecordingArtwork } from './s3-multi-library-recording-artwork-store';
import { artworkTestImages } from './s3-library-artwork-image';
import type { S3RemoteFileTransfer } from './s3-remote-library-acquisition';
import type { S3SourceSnapshot } from './s3-source-controller';
import type { S3DashboardState, S3DashboardDeck } from './s3-dashboard-state';

// F10D6: actual native SQLite -> shared live host -> recording startup
// gate -> real recorder and companion writers -> retired host -> actual
// offline replay and display catalog. Only the hardware wire and emitted
// telemetry are fixtures. No user recordings, local libraries or network.
function compressed(raw: Buffer): Buffer {
    const h = Buffer.alloc(4); h.writeUInt32BE(raw.length); return Buffer.concat([h, zlib.deflateSync(raw)]);
}
// Same validated binary pad fixture as F10D2A, with independent sample rates.
function fields(rate: number, saved: boolean) {
    const timing = Buffer.alloc(16); timing.writeDoubleBE(rate, 0); timing.writeBigUInt64BE(BigInt(rate * 100), 8);
    const cues = Buffer.alloc(8 + 8 * 13 + 17); cues.writeBigUInt64BE(8n);
    const loops = Buffer.alloc(8 + 8 * 23); loops.writeBigUInt64LE(8n);
    for (let i = 0; i < 8; i++) {
        const c = 8 + i * 13 + 1, l = 8 + i * 23 + 1;
        cues.writeDoubleBE(saved && i === 0 ? 4 * rate : -1, c); cues.set([255, 170, 102, 255], c + 8);
        const hasLoop = saved && i === 5;
        loops.writeDoubleLE(hasLoop ? 8 * rate : -1, l); loops.writeDoubleLE(hasLoop ? 12 * rate : -1, l + 8);
        loops.set([hasLoop ? 1 : 0, hasLoop ? 1 : 0, 255, 34, 187, 136], l + 16);
    }
    return { timing: compressed(timing), cues: compressed(cues), loops };
}
function image(uuid: string, hash: Buffer, png: Buffer, rate: number, saved: boolean): Buffer {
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
        const f = fields(rate, saved), perf = db.prepare('INSERT INTO PerformanceData VALUES(?,?,?,?,?)');
        for (const id of [1, 2, 3]) perf.run(id, f.timing, null, f.cues, f.loops);
        db.prepare('INSERT INTO AlbumArt VALUES(1,?,NULL)').run(hash);
        db.prepare('INSERT INTO AlbumArt VALUES(2,NULL,?)').run(png);
        return db.serialize();
    } finally { db.close(); }
}
async function test(): Promise<void> {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 's3-f10d6-'));
    const deviceToken = randomUUID(), token = 7, uuid = randomUUID();
    const names = ['Library A (SD)', 'Library B (USB)'];
    const images = artworkTestImages(), hash = Buffer.alloc(20, 7), filename = hash.toString('base64url') + '.jpg';
    const dbA = image(uuid, hash, images.png, 48000, true), dbB = image(uuid, hash, images.png, 44100, false);
    const dbPath = (name: string) => `/${name}/Engine Library/Database2/m.db`;
    const artPath = (name: string) => `/${name}/Engine Library/Artwork/${filename}`;
    const key = (name: string, file = 'Same.flac') => `net://${deviceToken}/${name}/Engine Library/Music/${file}`;
    const files = new Map<string, Buffer>([[dbPath(names[0]), dbA], [dbPath(names[1]), dbB],
    [artPath(names[0]), images.jpegA], [artPath(names[1]), images.jpegB]]);
    const emitter = new EventEmitter();
    const ranges = new Map<string, number>();
    let inFlight = 0, peak = 0, sourceRequests = 0;
    const wire: S3RemoteFileTransfer = {
        getSources: async () => {
            sourceRequests++; emitter.emit('message', { id: 3, message: { sources: names } });
            return names.map(name => ({ name, database: { location: dbPath(name), size: files.get(dbPath(name))!.length } }));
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
    const readState = (): S3DashboardState => ({
        mode: owner.mode, sourceStatus: owner.status, sessionToken: owner.token,
        crossfaderPosition: null, decks: (['A', 'B', 'C', 'D'] as const).map((deck, i): S3DashboardDeck => ({
            deck, clockStatus: i < 2 ? 'fresh' : 'unavailable', positionSeconds: i < 2 ? 2 : null,
            trackKey: i < 2 ? key(names[i]) : null, ageMs: i < 2 ? 0 : null,
            beat: null, bpm: null, faderPosition: null
        }))
    });
    const host = new StageS3LiveLibraryDashboardHost(deviceToken, 'Absent legacy (SD)', () => owner, readState);
    const recorder = new StageS3LiveEventRecorder(root, 'session');
    const gate = new StageS3RecordingStartGate(), adapter = {};
    const current = () => owner.status === 'ready' && owner.token === token ? adapter : null;
    const start = (prepared: S3PreparedRecordingLibraries) => {
        const started = recorder.start(token), dir = recorder.recordingDirectory!, name = started.filename!;
        const receipt = saveS3MultiLibraryRecordingMetadata(dir, name, token, deviceToken, prepared,
            value => host.isRecordingLibrariesCurrent(value));
        assert.ok(recorder.record('connected', { deviceToken, bootstrapSnapshot: true }));
        assert.ok(recorder.record('bootstrapSnapshot', {
            sourceDeviceToken: deviceToken, sourceSessionToken: token,
            schema: 'StageS3-F9C4A3-bootstrap-v1', bootstrapSnapshot: true, recordingMetadata: receipt
        }));
        return { dir, name, receipt, capture: createS3LiveRecordingArtwork(dir, name, token, deviceToken, prepared, receipt, host) };
    };
    try {
        await host.start(wire, async () => { throw Error('Unexpected legacy catalog'); });
        assert.equal(host.status, 'ready'); assert.equal(host.legacyReady, false);
        let result!: ReturnType<typeof start>;
        assert.equal(await gate.run(adapter, current, () => host.prepareRecordingLibraries(), p => { result = start(p); }), 'started');
        assert.ok(result.receipt.status === 'saved' && result.capture);
        const capture = result.capture;
        const deckKeys = [key(names[0]), key(names[1]), key(names[0], 'Shared.flac'), key(names[1], 'Embedded.flac')];
        const decks = ['A', 'B', 'C', 'D'] as const;
        const load = (deck: typeof decks[number], k: string, bootstrapSnapshot: boolean): void => {
            assert.ok(recorder.record('trackLoaded', {
                deck: '1' + deck, networkPath: k,
                title: k.split('/').pop(), artist: 'Fixture', bootstrapSnapshot
            }));
            capture.observe(k, token);
        };
        const beat = (deck: typeof decks[number], samplesRaw: number): void => {
            assert.ok(recorder.record('beatInfo', { deviceToken, deck, beat: 1, bpm: 128, samplesRaw, verifiedLive: true }));
        };
        for (const [i, d] of decks.entries()) {
            load(d, deckKeys[i], true); beat(d, i % 2 === 0 ? 48000 : 44100);
        }
        await new Promise<void>(resolve => setTimeout(resolve, 5));
        load('A', deckKeys[1], false); beat('A', 88200);
        assert.equal((await recorder.stop()).state, 'idle');
        const art = await capture.finish(); capture.revoke();
        assert.equal(art.savedTracks, 4); assert.equal(art.uniqueImages, 3);
        assert.equal(sourceRequests, 1); assert.equal(peak, 1);
        const recordingPath = path.join(result.dir, result.name);
        const metadata = readS3MultiLibraryRecordingMetadata(recordingPath);
        assert.ok(metadata.status === 'available'); assert.equal(metadata.companion.libraries.length, 2);
        const stored = readS3MultiLibraryRecordingArtwork(recordingPath);
        assert.equal(stored.status, 'available'); assert.equal(stored.savedTracks, 4);
        console.log('F10D6 real live host, startup gate, four-deck recording and independent native companions: PASS');

        host.close(); files.clear();
        assert.equal(host.status, 'closed'); const retiredRanges = [...ranges.entries()];
        // Seek to actual recorded timestamps; no simulated future clock values.
        const events = fs.readFileSync(recordingPath, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
        const initial = events.find(e => e.kind === 'beatInfo' && e.deck === 'D')!;
        const changed = events.filter(e => e.kind === 'beatInfo' && e.deck === 'A').pop()!;
        const firstNs = BigInt(initial.localElapsedNs as string), changedNs = BigInt(changed.localElapsedNs as string);
        assert.ok(firstNs < changedNs);
        const replay = new StageS3OfflineRecordingReplay(recordingPath);
        const catalog = new StageS3OfflineRecordingDisplayCatalog(recordingPath);
        assert.equal(catalog.summary.metadataVersion, 2); assert.equal(catalog.summary.libraries, 2);
        replay.seekTo(firstNs);
        const snap = replay.snapshot();
        const shown = snap.decks.map(d => catalog.lookup(snap.deviceToken, d));
        assert.deepEqual(shown.map(d => d?.recordedTrackKey), deckKeys);
        assert.deepEqual(shown.map(d => d?.sourceName), [names[0], names[1], names[0], names[1]]);
        assert.ok(shown[0]?.padBanks.cue?.[0].saved && shown[0]?.padBanks.loop?.[5].saved);
        assert.equal(shown[0]?.padBanks.timeline?.cues[0].startSeconds, 4);
        assert.ok(shown[1]?.padBanks.cue?.length === 8 && shown[1].padBanks.cue.every(p => !p.saved));
        assert.ok(shown[1]?.padBanks.loop?.length === 8 && shown[1].padBanks.loop.every(p => !p.saved));
        assert.ok(snap.decks.every(d => d.positionSeconds === null));
        assert.deepEqual(snap.decks.map(d => catalog.previewSourcePosition(snap.deviceToken, d)?.companionSampleRateHz), [48000, 44100, 48000, 44100]);
        const a = shown[0]?.artworkName, b = shown[1]?.artworkName, d = shown[3]?.artworkName;
        assert.ok(a && b && d); assert.notEqual(a, b); assert.equal(a, shown[2]?.artworkName);
        assert.deepEqual(catalog.artworkImage(a), { mimeType: 'image/jpeg', bytes: images.jpegA });
        assert.deepEqual(catalog.artworkImage(b), { mimeType: 'image/jpeg', bytes: images.jpegB });
        assert.deepEqual(catalog.artworkImage(d), { mimeType: 'image/png', bytes: images.png });
        replay.seekTo(changedNs);
        assert.equal(catalog.lookup(deviceToken, replay.snapshot().decks[0])?.sourceName, names[1]);
        assert.equal(catalog.previewSourcePosition(deviceToken, replay.snapshot().decks[0])?.estimatedSeconds, 2);
        replay.seekTo(firstNs);
        assert.deepEqual(replay.snapshot(), snap);
        assert.equal(catalog.lookup(deviceToken, replay.snapshot().decks[0])?.artworkName, a);
        assert.deepEqual([...ranges.entries()], retiredRanges);
        console.log('F10D6 retired live host, four-deck offline replay, library-specific pads/rates, artwork and backward seek: PASS');

        // Damage only a disposable fixture image; metadata and the other
        // library remain independent. Reload rather than mutate a catalog.
        fs.appendFileSync(path.join(result.dir, result.name.replace(/\.jsonl$/, '.artwork'), a), 'x');
        const damaged = new StageS3OfflineRecordingDisplayCatalog(recordingPath);
        assert.equal(damaged.lookup(deviceToken, snap.decks[0])?.artworkName, null);
        assert.equal(damaged.lookup(deviceToken, snap.decks[0])?.padBanks.cue?.[0].saved, true);
        assert.deepEqual(damaged.artworkImage(b), { mimeType: 'image/jpeg', bytes: images.jpegB });
        fs.appendFileSync(path.join(result.dir, result.receipt.filename), ' ');
        const refused = new StageS3OfflineRecordingDisplayCatalog(recordingPath);
        assert.equal(refused.summary.metadataStatus, 'refused');
        assert.equal(refused.lookup(deviceToken, snap.decks[0]), null); assert.equal(refused.artworkImage(b), null);
        const plain = start(await host.prepareRecordingLibraries());
        assert.equal(plain.receipt.status, 'missing'); assert.equal(plain.capture, null);
        assert.ok(recorder.record('trackLoaded', { deck: '1A', networkPath: deckKeys[0], title: 'Same.flac', artist: 'Fixture' }));
        assert.equal((await recorder.stop()).state, 'idle');
        const plainPath = path.join(plain.dir, plain.name), plainReplay = new StageS3OfflineRecordingReplay(plainPath);
        const plainCatalog = new StageS3OfflineRecordingDisplayCatalog(plainPath);
        plainReplay.seekTo(plainReplay.durationNs);
        assert.equal(plainReplay.snapshot().decks[0].trackKey, deckKeys[0]);
        assert.equal(plainCatalog.summary.metadataStatus, 'missing');
        assert.equal(plainCatalog.lookup(deviceToken, plainReplay.snapshot().decks[0]), null);
        assert.equal(plainCatalog.artworkImage(b), null);
        assert.deepEqual([...ranges.entries()], retiredRanges);
        console.log('F10D6 damaged image, invalid metadata, telemetry-only recording and recording isolation: PASS');
    } finally { await recorder.stop(); host.close(); fs.rmSync(root, { recursive: true, force: true }); }
    console.log('S3-F10D6 independent recording-to-replay end-to-end regression: PASS (hardware NONE)');
}
if (require.main === module) void test().catch(error => { console.error(error); process.exitCode = 1; });
