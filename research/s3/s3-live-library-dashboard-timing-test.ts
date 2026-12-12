import * as assert from 'node:assert/strict';
import * as zlib from 'node:zlib';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3-multiple-ciphers';
import { StageS3LiveLibraryDashboardHost } from './s3-live-library-dashboard-host';
import { StageS3DashboardLocalTiming } from './s3-dashboard-local-timing';
import { saveS3LibrarySettings } from './s3-library-settings';
import type { S3RemoteFileTransfer } from './s3-remote-library-acquisition';
import type { S3SourceSnapshot } from './s3-source-controller';
import type { S3DashboardState, S3DashboardDeck } from './s3-dashboard-state';
import type { S3RecordingEventKind } from './s3-live-event-recorder';
import type { ClockObservation, ClockPrediction, S2Deck } from '../s2/s2-predictive-clock';

// F10C4C4C2B: actual host, bridge, local/remote acquisition, SQLite and
// comparison. Only transport and accepted clock observations are simulated.
// Fixture format retained from the verified F10C4C2 test.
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
async function test(): Promise<void> {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 's3-host-timing-'));
    const device = randomUUID(), token = 7, a = 'Library A (SD)', b = 'Library B (SD)';
    const bytesA = image(48000, true), bytesB = image(44100, false);
    const network = (source: string) => `net://${device}/${source}/Engine Library/Music/Same.flac`;
    const remotePath = (source: string) => `/${source}/Engine Library/Database2/m.db`;
    const names = [a, b], remoteFiles = new Map([[remotePath(a), bytesA], [remotePath(b), bytesB]]);
    const emitter = new EventEmitter();
    let ranges = 0;
    const wire: S3RemoteFileTransfer = {
        getSources: async () => {
            emitter.emit('message', { id: 3, message: { sources: names } });
            return names.map(name => ({ name, database: { location: remotePath(name), size: remoteFiles.get(remotePath(name))!.length } }));
        },
        getFileSize: async p => remoteFiles.get(p)?.length ?? 0,
        getFileRange: async (p, offset, length) => {
            ranges++; const data = remoteFiles.get(p);
            if (!data) throw Error('Unexpected fixture path');
            return Buffer.from(data.subarray(offset, offset + length));
        },
        addListener: (event, listener) => emitter.addListener(event, listener),
        removeListener: (event, listener) => emitter.removeListener(event, listener)
    };
    let owner: S3SourceSnapshot = { mode: 'live', token, status: 'connecting', error: null };
    let now = 1_000_000_000n;
    const decks: readonly S2Deck[] = ['A','B','C','D'];
    const observations = new Map<S2Deck, ClockObservation>();
    const predict = (deck: S2Deck, timeNs: bigint): ClockPrediction => {
        const o = observations.get(deck);
        if (!o || owner.status !== 'ready') return { status: 'unavailable', ageMs: null, generation: null, trackKey: null, positionSeconds: null };
        const age = timeNs - o.hostTimeNs;
        return { status: age >= 0n && age <= 250_000_000n ? 'fresh' : 'stale', ageMs: Number(age) / 1e6,
            generation: o.generation, trackKey: o.trackKey, positionSeconds: o.sourcePositionSeconds };
    };
    const readState = (): S3DashboardState => ({ mode: owner.mode, sourceStatus: owner.status, sessionToken: owner.token,
        crossfaderPosition: null, decks: decks.map((deck): S3DashboardDeck => {
            const p = predict(deck, now);
            return { deck, clockStatus: p.status, positionSeconds: p.positionSeconds, ageMs: p.ageMs,
                trackKey: p.trackKey, beat: null, bpm: null, faderPosition: null };
        }) });
    const host = new StageS3LiveLibraryDashboardHost(device,a,()=>owner,readState);
    let second: StageS3LiveLibraryDashboardHost | null = null;
    let third: StageS3LiveLibraryDashboardHost | null = null;
    let local: StageS3DashboardLocalTiming | null = null;
    let otherLocal: StageS3DashboardLocalTiming | null = null;
    try {
        const configs = names.map((name, i) => ({ configurationId: randomUUID(), selectedFolder: path.join(root, name),
            bytes: i === 0 ? bytesA : bytesB }));
        const dbPath = (c: typeof configs[number]) => path.join(c.selectedFolder,'Engine Library','Database2','m.db');
        for (const c of configs) { const file = dbPath(c); fs.mkdirSync(path.dirname(file),{recursive:true}); fs.writeFileSync(file,c.bytes); }
        const settingsFile = path.join(root,'studio-libraries.json');
        const settings = saveS3LibrarySettings(settingsFile, {version:1,
            localLibraries: configs.map(c => ({configurationId:c.configurationId,selectedFolder:c.selectedFolder})),
            associations: configs.map((c,i) => ({deviceToken:device,sourceName:names[i],remoteInformationUuid:uuid,
                localConfigurationId:c.configurationId,localInformationUuid:uuid,localDatabasePath:dbPath(c)}))},null);
        const settingsBefore = fs.readFileSync(settingsFile);
        local = new StageS3DashboardLocalTiming(settings,device);
        assert.equal(local.snapshot().rows.filter(r=>r.status==='ready').length,2);
        const observer = host.configureTiming(local,predict,()=>now);
        assert.throws(()=>host.configureTiming(local!,predict,()=>now));
        const telemetry = (kind: S3RecordingEventKind, fields: Readonly<Record<string,unknown>>, senderToken = token) => {
            now += 1_000_000n; observer.observeTelemetry(senderToken,kind,fields,now);
        };
        const state = (deck: S2Deck, field: string, raw: unknown) => telemetry('stateMap', {deviceToken:device,
            path:`/Engine/Deck${decks.indexOf(deck)+1}/Track/${field}`,raw});
        const load = (deck: S2Deck, p: string, rate: number) => {
            state(deck,'TrackNetworkPath',{string:p}); state(deck,'SongLoaded',{state:false}); state(deck,'SampleRate',{value:rate});
            state(deck,'SongLoaded',{state:true}); telemetry('trackLoaded',{deck:`1${deck}`,networkPath:p});
        };
        const beat = (deck: S2Deck, p: string, rate: number) => {
            now += 1_000_000n;
            const o: ClockObservation = {deck,hostTimeNs:now,generation:token,trackKey:p,sourcePositionSeconds:2,
                sourceRate:1,verifiedLive:true,sourceSampleRate:rate};
            observations.set(deck,o); observer.observeClock(token,device,o,'steady'); return o;
        };
        const row = (deck: S2Deck) => { const s = readState(); return { s, d: s.decks.find(x=>x.deck===deck)! }; };
        const read = (deck: S2Deck) => { const {s,d}=row(deck); return host.readTiming(d,s); };
        const matched = (deck: S2Deck,rate: number) => {
            const r=read(deck); assert.equal(r?.status,'matched',`${deck}: ${r?.reason ?? 'unavailable'}`);
            assert.equal(r?.sampleRate,rate); assert.equal(r?.timingAuthorized,false);
            assert.ok(r && !('snapshot' in r) && !('local' in r) && !('remote' in r));
            return r;
        };
        telemetry('connected',{deviceToken:device});
        load('A',network(a),48000); load('B',network(b),44100);
        host.refreshTiming(); assert.equal(read('A'),null); assert.equal(ranges,0);
        let legacyCalls=0;
        await host.start(wire,async service=>{
            legacyCalls++; assert.deepEqual(await service.getFileRange(remotePath(a),0,bytesA.length),bytesA);
            assert.equal((await service.getSources()).length,1);
        });
        assert.equal(host.status,'ready'); assert.equal(legacyCalls,1); assert.ok(host.legacyReady);
        assert.equal(ranges,6); assert.equal(emitter.listenerCount('message'),0);
        owner={...owner,status:'ready'};
        const old = beat('A',network(a),48000); beat('B',network(b),44100);
        assert.equal(read('A')?.reason,'NO_PREPARED_EVIDENCE');
        host.refreshTiming(); matched('A',48000); matched('B',44100);
        assert.equal(host.lookup('A',network(a)).sourceName,a); assert.equal(host.lookup('B',network(b)).sourceName,b);
        const {s,d}=row('B'); assert.equal(host.readPads(d,s)?.cueStatus,'available');
        for(let i=0;i<20;i++){host.refreshTiming();matched('A',48000);matched('B',44100);}
        assert.equal(ranges,6); assert.deepEqual(fs.readFileSync(settingsFile),settingsBefore);
        for(const c of configs) assert.deepEqual(fs.readFileSync(dbPath(c)),c.bytes);
        console.log('Real host, two acquired libraries, safe timing projection and no extra transfers/writes: PASS');
        load('A',network(a),48000); host.refreshTiming(); assert.notEqual(read('A')?.status,'matched'); matched('B',44100);
        observer.observeClock(token,device,old,'steady'); host.refreshTiming(); assert.notEqual(read('A')?.status,'matched');
        beat('A',network(a),48000); host.refreshTiming(); matched('A',48000);
        assert.equal(host.readTiming({...d,trackKey:network(a)},s),null);
        assert.equal(host.readTiming(d,{...s,sessionToken:999}),null);
        assert.equal(host.readTiming({...d,clockStatus:'stale'},s),null);
        now+=251_000_000n; host.refreshTiming(); assert.equal(read('A'),null); assert.equal(read('B'),null);
        beat('B',network(b),44100);host.refreshTiming();matched('B',44100);
        observer.close();observer.close(); assert.equal(local.snapshot().status,'closed');
        assert.equal(host.status,'ready'); assert.equal(host.lookup('B',network(b)).sourceName,b);assert.equal(read('B'),null);
        assert.ok(host.legacyReady);host.close();assert.equal(host.status,'closed');
        console.log('Same-path reload, stale/session guards and timing-only observer retirement: PASS');
        // A failure while binding the optional local inventory must not poison
        // the shared remote transfer or display host.
        second=new StageS3LiveLibraryDashboardHost(device,a,()=>owner,readState);
        otherLocal=new StageS3DashboardLocalTiming(settings,device);
        const failedLocal=otherLocal;
        const broken=second.configureTiming({bindRemote:()=>{throw Error('Intentional binding failure');},close:()=>failedLocal.close()},predict,()=>now);
        broken.observeTelemetry(token,'connected',{deviceToken:device},++now);
        await second.start(wire,async()=>{});assert.equal(second.status,'ready');assert.ok(second.legacyReady);
        assert.equal(failedLocal.snapshot().status,'closed');
        assert.equal(second.lookup('B',network(b)).sourceName,b);
        assert.equal(second.readTiming(row('B').d,readState()),null);
        owner={...owner,token:token+1,status:'disconnected'};
        second.refreshTiming();assert.equal(second.status,'closed');second.close();
        // Refused startup also closes unbound local ownership exactly once.
        owner={...owner,token:token+2,status:'connecting'};
        third=new StageS3LiveLibraryDashboardHost(device,a,()=>owner,readState);
        let closed=0;
        const early=third.configureTiming({bindRemote:()=>{throw Error('Unexpected bind');},close:()=>{closed++;}},predict,()=>now);
        await third.start(null,async()=>{});assert.equal(third.status,'failed');assert.equal(closed,1);
        early.close();third.close();assert.equal(closed,1);
        console.log('Optional binding failure, source retirement and startup failure cleanup: PASS');
    } finally { host.close();second?.close();third?.close();local?.close();otherLocal?.close();fs.rmSync(root,{recursive:true,force:true}); }
    console.log('S3-F10C4C4C2B live dashboard timing host: PASS (hardware NONE)');
}
if (require.main===module) void test().catch(error=>{console.error(error);process.exitCode=1;});
