import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { S3CachedTrackSnapshot } from './s3-cached-track-snapshot';
import type { S3LibraryHandle, S3LibraryScope, S3LibraryTrack, StageS3MultiLibraryManager } from './s3-multi-library-manager';
import type { S3LocalLibraryResult } from './s3-local-library-acquisition';
import type { S3SourceSnapshot } from './s3-source-controller';
import { StageS3LibraryAssociations } from './s3-library-association';
import { StageS3DashboardTimingBridge } from './s3-dashboard-timing-bridge';
import type { ClockObservation, ClockPrediction, ClockUpdateResult, S2Deck } from '../s2/s2-predictive-clock';

// F10C4C4C1: actual identity tracker, comparator, association and lifecycle;
// injected immutable library inventory and prediction port. No disk/hardware.
type ReadyLocal = Extract<S3LocalLibraryResult, { status: 'ready' }>;
type Deck = S2Deck;
type Inventory = Pick<StageS3MultiLibraryManager, 'list' | 'readTrackByPath' | 'readTimingSnapshot'>;
const decks: readonly Deck[] = ['A', 'B', 'C', 'D'];
const origin = randomUUID(), information = randomUUID();
const context = { sessionId: randomUUID(), deviceToken: randomUUID() };
const sourceA = 'Library A (SD)', sourceB = 'Library B (SD)';
const network = (source: string, track = 'Same.flac') => `net://${context.deviceToken}/${source}/Engine Library/Music/${track}`;
function handle(scope: S3LibraryScope): S3LibraryHandle {
    return Object.freeze({ scope: Object.freeze(scope), revision: randomUUID(), informationUuid: information,
        sha256: 'a'.repeat(64), imageBytes: 4096, timingAuthorized: false as const });
}
function local(configurationId: string, folder: string): ReadyLocal {
    const engineLibrary = path.resolve(folder, 'Engine Library');
    return Object.freeze({ status: 'ready', handle: handle({ kind: 'local', configurationId }),
        paths: Object.freeze({ engineLibrary, databasePath: path.join(engineLibrary, 'Database2', 'm.db'), artworkFolder: null }) });
}
function remote(sourceName: string): S3LibraryHandle { return handle({ kind: 'remote', ...context, sourceName }); }
function snapshot(track: S3LibraryTrack, rate: number): S3CachedTrackSnapshot {
    const grid = () => ({ markers: [{ sampleOffset: 0, beatNumber: 0, beatsToNext: 16, unknownValue: 0 },
        { sampleOffset: rate * 8, beatNumber: 16, beatsToNext: 0, unknownValue: 0 }],
        segments: [{ fromBeat: 0, toBeat: 16, startSeconds: 0, endSeconds: 8, bpm: 120 }] });
    return { originDatabaseUuid: origin, originTrackId: track.id, localTrackId: track.id,
        artist: track.artist!, title: track.title!, filename: track.path.split('/').pop()!, sampleRate: rate,
        sampleCount: rate * 100, durationSeconds: 100, metadataDurationSeconds: 100, analyzedBpm: 120,
        defaultGrid: grid(), adjustedGrid: grid(), gridPreference: 'adjusted_candidate_unverified', stageLinqIdentity: 'not_verified',
        hotCues: Array.from({length: 8}, (_,i): S3CachedTrackSnapshot['hotCues'][number] => ({ slot: i + 1, state: 'empty' as const, label: '', seconds: null, sampleOffset: null, colorHex: '#000000', alpha: 0 })),
        mainCue: { adjusted: false, adjustedSeconds: 0, defaultSeconds: 0 },
        loops: Array.from({length: 8}, (_,i): S3CachedTrackSnapshot['loops'][number] => ({ slot: i + 1, state: 'empty' as const, label: '', startSeconds: null, endSeconds: null, startSamples: null, endSamples: null, colorHex: '#000000', alpha: 0 })),
        diagnostics: { differentGrids: false, beatGridTrailingBytes: 0, quickCueTrailingBytes: 0, partialLoopSlots: 0 } };
}
function test(): void {
    const ra = remote(sourceA), rb = remote(sourceB);
    const la = local(randomUUID(), 'Local A'), lb = local(randomUUID(), 'Local B');
    const locals: readonly S3LocalLibraryResult[] = [la, lb];
    const active = new Map<S3LibraryHandle, number>([[ra, 48000], [rb, 44100], [la.handle, 48000], [lb.handle, 44100]]);
    let reads = 0, pathReads = 0;
    const track = (h: S3LibraryHandle, p: string): S3LibraryTrack | null => active.has(h) &&
        (p === 'Music/Same.flac' || p === 'Music/Other.flac') ?
        { id: p === 'Music/Same.flac' ? 1 : 2, path: p, title: p, artist: 'Artist', album: null, artworkId: null } : null;
    const inventory: Inventory = {
        list: () => [...active.keys()],
        readTrackByPath: (h, p) => { pathReads++; return track(h, p); },
        readTimingSnapshot: (h, p) => {
            reads++;
            const row = track(h,p), rate = active.get(h);
            if (!row || rate === undefined) return { status: 'refused', reason: 'Missing', timingAuthorized: false };
            return { status: 'ready', track: row, snapshot: snapshot(row,rate),
                beatDataSha256: (rate === 48000 ? 'b' : 'c').repeat(64), timingAuthorized: false };
        }
    };
    const associations = new StageS3LibraryAssociations(inventory);
    associations.confirm(ra, la, locals); associations.confirm(rb, lb, locals);
    const token = 7;
    let owner: S3SourceSnapshot = { mode: 'live', token, status: 'ready', error: null };
    let now = 1_000_000_000n;
    const predictions = new Map<Deck, ClockObservation>();
    const predict = (deck: Deck, ns: bigint): ClockPrediction => {
        const o = predictions.get(deck);
        if (!o) return { status: 'unavailable', ageMs: null, generation: null, trackKey: null, positionSeconds: null };
        const elapsed = ns - o.hostTimeNs;
        return { status: elapsed >= 0n && elapsed <= 250_000_000n ? 'fresh' : 'stale', ageMs: Number(elapsed) / 1e6,
            generation: o.generation, trackKey: o.trackKey, positionSeconds: o.sourcePositionSeconds };
    };
    const bridge = new StageS3DashboardTimingBridge(context.deviceToken, token, () => owner, predict, () => now);
    const step = () => { now += 1_000_000n; return now; };
    const telemetry = (kind: string, fields: Readonly<Record<string,unknown>>, adapterToken = token) => bridge.observeTelemetry(adapterToken,kind,fields,step());
    const state = (deck: Deck, field: string, raw: unknown) => telemetry('stateMap', { deviceToken: context.deviceToken, path: `/Engine/Deck${decks.indexOf(deck)+1}/Track/${field}`, raw });
    const load = (deck: Deck, p: string, rate: number) => {
        state(deck,'TrackNetworkPath',{string:p}); state(deck,'SongLoaded',{state:false});
        state(deck,'SampleRate',{value:rate}); state(deck,'SongLoaded',{state:true});
        telemetry('trackLoaded',{deck:`1${deck}`,networkPath:p});
    };
    const beat = (deck: Deck, p: string, rate: number, options: Partial<ClockObservation> = {},
        sender: string | null = context.deviceToken, result: ClockUpdateResult | null = 'steady', adapterToken = token) => {
        const o: ClockObservation = { deck, hostTimeNs: step(), generation:token, trackKey:p, sourcePositionSeconds:2,
            sourceRate:1, sourceSampleRate:rate, verifiedLive:true, ...options };
        if (result !== null && result !== 'ignoredOldGeneration' && result !== 'ignoredOutOfOrder' && adapterToken === token) predictions.set(deck,o);
        bridge.observeClock(adapterToken,sender,o,result); return o;
    };
    const a = network(sourceA), b = network(sourceB);
    const matched = (d: Deck, rate: number) => {
        const r = bridge.read(d); assert.equal(r.status,'matched',`${d}: ${r.reason}`);
        assert.equal(r.sampleRate,rate); assert.equal(r.timingAuthorized,false);
        assert.ok(!('snapshot' in r) && !('local' in r) && !('remote' in r));
    };
    const refused = (d: Deck, reason?: string) => {
        const r = bridge.read(d); assert.equal(r.status,'refused'); if (reason) assert.equal(r.reason,reason);
        assert.equal(r.sampleRate,null); assert.equal(r.timingAuthorized,false);
    };
    try {
        telemetry('connected',{deviceToken:context.deviceToken});
        for (const d of decks) load(d, d === 'A' || d === 'C' ? a : b, d === 'A' || d === 'C' ? 48000 : 44100);
        // Raw packets alone cannot authorize evidence preparation.
        telemetry('beatInfo',{deviceToken:context.deviceToken,deck:'A',verifiedLive:true}); bridge.refresh();
        assert.equal(reads,0); refused('A','TIMING_INVENTORY_UNAVAILABLE');
        bridge.attach({inventory,associations,availableLocals:()=>locals},context,h=>active.has(h));
        assert.throws(()=>bridge.attach({inventory,associations,availableLocals:()=>locals},context,h=>active.has(h)));
        for (const d of decks) beat(d,d === 'A' || d === 'C' ? a : b,d === 'A' || d === 'C' ? 48000 : 44100);
        assert.equal(reads,0); refused('A','NO_PREPARED_EVIDENCE');
        bridge.refresh(); for (const d of decks) matched(d,d === 'A' || d === 'C' ? 48000 : 44100);
        assert.equal(reads,8); const pathBefore=pathReads;
        for(let i=0;i<30;i++) { bridge.refresh(); for(const d of decks) bridge.read(d); }
        assert.equal(reads,8); assert.equal(pathReads,pathBefore);
        console.log('Four decks, raw-packet refusal, explicit preparation and query-free projection: PASS');
        const old=predictions.get('A')!;
        load('A',a,48000); bridge.refresh(); refused('A'); matched('B',44100);
        bridge.observeClock(token,context.deviceToken,old,'steady'); bridge.refresh(); refused('A');
        beat('A',a,48000); bridge.refresh(); matched('A',48000); assert.equal(reads,10);
        load('A',b,44100); load('A',a,48000); bridge.refresh(); refused('A');
        beat('A',a,48000); bridge.refresh(); matched('A',48000); assert.equal(reads,12);
        console.log('Same-path reload, A-to-B-to-A and old accepted observation refusal: PASS');
        // A fresh prediction backed by an unobserved accepted sample is refused.
        predictions.set('A',{...predictions.get('A')!,hostTimeNs:step()}); refused('A','LIVE_CLOCK_OR_LOAD_UNCONFIRMED');
        beat('A',a,48000,{},randomUUID()); bridge.refresh(); refused('A');
        beat('A',a,44100); bridge.refresh(); refused('A');
        beat('A',a,48000); bridge.refresh(); matched('A',48000);
        const n = reads;
        beat('A',a,48000,{},context.deviceToken,'ignoredOutOfOrder'); bridge.refresh(); matched('A',48000); assert.equal(reads,n);
        // Hardware rate agrees with pinned state but not stored database.
        load('A',a,44100); beat('A',a,44100); bridge.refresh(); refused('A','LIVE_SAMPLE_RATE_MISMATCH');
        const mismatch=reads; for(let i=0;i<20;i++) bridge.refresh(); assert.equal(reads,mismatch);
        matched('B',44100);
        console.log('Exact prediction provenance, foreign clock, sample rate and bounded failed comparisons: PASS');
        load('A',a,48000); beat('A',a,48000); bridge.refresh(); matched('A',48000);
        const gap=reads; now += 251_000_000n;
        beat('A',a,48000); bridge.refresh(); matched('A',48000); assert.equal(reads,gap+2);
        refused('B'); // stale even though previously matched
        beat('B',b,44100); bridge.refresh(); matched('B',44100);
        active.delete(la.handle); refused('A','EVIDENCE_RETIRED'); matched('B',44100);
        owner={...owner,token:8}; refused('B','TIMING_INVENTORY_UNAVAILABLE');
        owner={...owner,token}; refused('B','TIMING_INVENTORY_UNAVAILABLE'); bridge.close();
        console.log('Unpolled clock gap, stale eviction, independent revision retirement and permanent owner closure: PASS');
    } finally { bridge.close(); }
    console.log('S3-F10C4C4C1 dashboard timing bridge: PASS (hardware NONE)');
}
if (require.main === module) { try { test(); } catch (error) { console.error(error); process.exitCode=1; } }
