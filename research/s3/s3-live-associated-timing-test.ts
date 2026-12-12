import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { S3CachedTrackSnapshot } from './s3-cached-track-snapshot';
import type { S3LibraryHandle, S3LibraryScope, S3LibraryTrack, StageS3MultiLibraryManager } from './s3-multi-library-manager';
import type { S3LocalLibraryResult } from './s3-local-library-acquisition';
import type { S3SourceSnapshot } from './s3-source-controller';
import { StageS3LibraryAssociations } from './s3-library-association';
import { StageS3LiveAssociatedTiming } from './s3-live-associated-timing';
import type { S3TimingDeckObservation, S3LiveTimingEvidenceHost } from './s3-live-associated-timing';

// Actual C2 comparator, exact-path resolver and association policy. Injected
// immutable library inventory and observations; no SQLite, disk or hardware.
type ReadyLocal = Extract<S3LocalLibraryResult, { status: 'ready' }>;
type Deck = S3TimingDeckObservation['deck'];
type Inventory = Pick<StageS3MultiLibraryManager, 'list' | 'readTrackByPath' | 'readTimingSnapshot'>;
const decks: readonly Deck[] = ['A', 'B', 'C', 'D'];
const origin = randomUUID(), information = randomUUID();
const context = { sessionId: randomUUID(), deviceToken: randomUUID() };
const sourceA = 'Library A (SD)', sourceB = 'Library B (SD)';
const network = (source: string, track = 'Same.flac') => `net://${context.deviceToken}/${source}/Engine Library/Music/${track}`;
function handle(scope: S3LibraryScope): S3LibraryHandle {
    return Object.freeze({
        scope: Object.freeze(scope), revision: randomUUID(), informationUuid: information,
        sha256: 'a'.repeat(64), imageBytes: 4096, timingAuthorized: false as const
    });
}
function local(configurationId: string, folder: string): ReadyLocal {
    const engineLibrary = path.resolve(folder, 'Engine Library');
    return Object.freeze({
        status: 'ready', handle: handle({ kind: 'local', configurationId }),
        paths: Object.freeze({ engineLibrary, databasePath: path.join(engineLibrary, 'Database2', 'm.db'), artworkFolder: null })
    });
}
function remote(sourceName: string): S3LibraryHandle { return handle({ kind: 'remote', ...context, sourceName }); }
function snapshot(track: S3LibraryTrack, rate: number): S3CachedTrackSnapshot {
    const grid = () => ({
        markers: [{ sampleOffset: 0, beatNumber: 0, beatsToNext: 16, unknownValue: 0 },
        { sampleOffset: rate * 8, beatNumber: 16, beatsToNext: 0, unknownValue: 0 }],
        segments: [{ fromBeat: 0, toBeat: 16, startSeconds: 0, endSeconds: 8, bpm: 120 }]
    });
    return {
        originDatabaseUuid: origin, originTrackId: track.id, localTrackId: track.id,
        artist: track.artist!, title: track.title!, filename: track.path.split('/').pop()!, sampleRate: rate,
        sampleCount: rate * 100, durationSeconds: 100, metadataDurationSeconds: 100, analyzedBpm: 120,
        defaultGrid: grid(), adjustedGrid: grid(), gridPreference: 'adjusted_candidate_unverified', stageLinqIdentity: 'not_verified',
        hotCues: Array.from({ length: 8 }, (_, i): S3CachedTrackSnapshot['hotCues'][number] => ({ slot: i + 1, state: 'empty' as const, label: '', seconds: null, sampleOffset: null, colorHex: '#000000', alpha: 0 })),
        mainCue: { adjusted: false, adjustedSeconds: 0, defaultSeconds: 0 },
        loops: Array.from({ length: 8 }, (_, i): S3CachedTrackSnapshot['loops'][number] => ({ slot: i + 1, state: 'empty' as const, label: '', startSeconds: null, endSeconds: null, startSamples: null, endSamples: null, colorHex: '#000000', alpha: 0 })),
        diagnostics: { differentGrids: false, beatGridTrailingBytes: 0, quickCueTrailingBytes: 0, partialLoopSlots: 0 }
    };
}
function test(): void {
    let ra = remote(sourceA), rb = remote(sourceB);
    const idA = randomUUID(), idB = randomUUID();
    let la = local(idA, 'Local A'), lb = local(idB, 'Local B');
    let locals: readonly S3LocalLibraryResult[] = [la, lb];
    const active = new Map<S3LibraryHandle, number>([[ra, 48000], [rb, 44100], [la.handle, 48000], [lb.handle, 44100]]);
    const track = (h: S3LibraryHandle, p: string): S3LibraryTrack | null => active.has(h) &&
        (p === 'Music/Same.flac' || p === 'Music/Other.flac') ?
        { id: p === 'Music/Same.flac' ? 1 : 2, path: p, title: p, artist: 'Artist', album: null, artworkId: null } : null;
    let pathReads = 0, timingReads = 0, duringDecode: (() => void) | null = null;
    const manager: Inventory = {
        list: () => [...active.keys()],
        readTrackByPath: (h, p) => { pathReads++; return track(h, p); },
        readTimingSnapshot: (h, p) => {
            timingReads++;
            const row = track(h, p), rate = active.get(h);
            if (!row || rate === undefined) return { status: 'refused', reason: 'Missing', timingAuthorized: false };
            const callback = duringDecode; duringDecode = null; callback?.();
            return {
                status: 'ready', track: row, snapshot: snapshot(row, rate),
                beatDataSha256: (rate === 48000 ? 'b' : 'c').repeat(64), timingAuthorized: false
            };
        }
    };
    const associations = new StageS3LibraryAssociations(manager);
    associations.confirm(ra, la, locals); associations.confirm(rb, lb, locals);
    let owner: S3SourceSnapshot = { mode: 'live', token: 7, status: 'ready', error: null };
    const observed = new Map<Deck, S3TimingDeckObservation>();
    const set = (deck: Deck, values: Partial<S3TimingDeckObservation> = {}) => observed.set(deck, {
        deck, sessionToken: owner.token, loadRevision: 1, networkPath: network(deck === 'A' || deck === 'C' ? sourceA : sourceB),
        songLoaded: true, clockStatus: 'fresh', clockAgeMs: 10, ...values
    });
    for (const deck of decks) set(deck);
    let remoteReady = true;
    const host: S3LiveTimingEvidenceHost = {
        owner: () => owner, observeDeck: d => observed.get(d) ?? null,
        availableLocals: () => locals, remoteCurrent: h => remoteReady && active.has(h)
    };
    const life = new StageS3LiveAssociatedTiming(manager, associations, context, 7, host);
    const match = (deck: Deck, prepare = false) => {
        const r = prepare ? life.prepare(deck) : life.read(deck);
        if (r.status !== 'matched') throw Error(`${deck}: ${r.reason}`);
        assert.equal(r.timingAuthorized, false); return r;
    };
    const refuse = (deck: Deck, reason: string, prepare = false) => {
        const r = prepare ? life.prepare(deck) : life.read(deck);
        assert.equal(r.status, 'refused'); if (r.status === 'refused') assert.equal(r.reason, reason);
        assert.equal(r.timingAuthorized, false);
    };
    try {
        for (const deck of decks) refuse(deck, 'NO_PREPARED_EVIDENCE');
        const a = match('A', true), b = match('B', true), c = match('C', true), d = match('D', true);
        assert.equal(a.local, la.handle); assert.equal(b.local, lb.handle);
        assert.equal(a.snapshot.sampleRate, 48000); assert.equal(b.snapshot.sampleRate, 44100);
        assert.notEqual(a, c); assert.notEqual(a.snapshot, c.snapshot); assert.notEqual(b, d);
        assert.equal(timingReads, 8);
        const readsBefore = pathReads;
        for (let i = 0; i < 100; i++) for (const deck of decks) match(deck);
        assert.equal(pathReads, readsBefore); assert.equal(timingReads, 8);
        assert.ok(Object.isFrozen(a.snapshot) && Object.isFrozen(a.snapshot.defaultGrid.markers[0]) && Object.isFrozen(a.snapshot.loops));
        assert.throws(() => { (a.snapshot.defaultGrid.markers[0] as { sampleOffset: number }).sampleOffset = 99; }, TypeError);
        console.log('Four independent decks, immutable evidence and query-free cached reads: PASS');
        set('A', { loadRevision: 2, networkPath: network(sourceB) });
        refuse('A', 'LIVE_DECK_CHANGED'); assert.equal(match('B'), b); assert.equal(match('C'), c); assert.equal(match('D'), d);
        assert.equal(match('A', true).local, lb.handle);
        // Same path reload, even if intermediate load was never polled.
        set('A', { loadRevision: 4, networkPath: network(sourceB) });
        refuse('A', 'LIVE_DECK_CHANGED'); refuse('A', 'NO_PREPARED_EVIDENCE'); match('A', true);
        set('A', { loadRevision: 5, songLoaded: false }); refuse('A', 'LIVE_DECK_UNCONFIRMED');
        set('A', { loadRevision: 6, songLoaded: null }); refuse('A', 'LIVE_DECK_UNCONFIRMED', true);
        set('A', { loadRevision: 7 }); refuse('A', 'NO_PREPARED_EVIDENCE'); match('A', true);
        set('A', { loadRevision: 7, clockStatus: 'stale' }); refuse('A', 'LIVE_DECK_UNCONFIRMED');
        set('A', { loadRevision: 7, clockAgeMs: 501 }); refuse('A', 'LIVE_DECK_UNCONFIRMED', true);
        set('A', { loadRevision: 7 }); refuse('A', 'NO_PREPARED_EVIDENCE'); match('A', true);
        assert.equal(match('B'), b); assert.equal(match('C'), c);
        console.log('Track changes, same-path reload, unload and stale clock evict only affected deck: PASS');
        // A real comparison can complete while the host identity changes;
        // the result must not be published even if both library rows agree.
        duringDecode = () => set('A', { loadRevision: 8, networkPath: network(sourceA, 'Other.flac') });
        refuse('A', 'LIVE_DECK_CHANGED', true); refuse('A', 'NO_PREPARED_EVIDENCE');
        assert.equal(match('A', true).relativePath, 'Music/Other.flac');
        active.delete(la.handle); la = local(idA, 'Local A'); active.set(la.handle, 48000); locals = [la, lb];
        refuse('A', 'EVIDENCE_RETIRED'); refuse('C', 'EVIDENCE_RETIRED'); assert.equal(match('B'), b);
        assert.equal(match('A', true).local, la.handle); match('C', true);
        active.delete(ra); ra = remote(sourceA); active.set(ra, 48000);
        refuse('A', 'EVIDENCE_RETIRED'); refuse('C', 'EVIDENCE_RETIRED'); match('A', true); match('C', true);
        associations.remove(context.deviceToken, sourceA);
        // Even a reconfirmation before the next poll is a different record.
        associations.confirm(ra, la, locals); refuse('A', 'EVIDENCE_RETIRED'); refuse('C', 'EVIDENCE_RETIRED');
        match('A', true); match('C', true); associations.remove(context.deviceToken, sourceA);
        refuse('A', 'EVIDENCE_RETIRED'); refuse('C', 'ASSOCIATION_UNASSOCIATED', true); assert.equal(match('B'), b);
        remoteReady = false; refuse('B', 'EVIDENCE_RETIRED'); refuse('D', 'EVIDENCE_RETIRED');
        remoteReady = true; refuse('B', 'NO_PREPARED_EVIDENCE'); match('B', true);
        console.log('Mid-prepare identity change, local/remote retirement, association changes and ownership guards: PASS');
        owner = { ...owner, token: 8, status: 'ready' }; refuse('B', 'LIVE_DECK_UNCONFIRMED');
        owner = { ...owner, token: 7 }; refuse('B', 'LIVE_DECK_UNCONFIRMED', true); // retired owner cannot resurrect
        const fresh = new StageS3LiveAssociatedTiming(manager, associations, context, 7, host);
        assert.equal(fresh.prepare('B').status, 'matched'); owner = { ...owner, mode: 'replay' };
        assert.equal(fresh.read('B').status, 'refused'); owner = { ...owner, mode: 'live' };
        assert.equal(fresh.prepare('B').status, 'refused');
        const closed = new StageS3LiveAssociatedTiming(manager, associations, context, 7, host);
        assert.equal(closed.prepare('B').status, 'matched'); closed.close(); closed.close();
        assert.equal(closed.read('B').status, 'refused'); assert.equal(closed.prepare('B').status, 'refused');
        console.log('Source token/mode transition and explicit closure permanently retire lifecycle: PASS');
    } finally { life.close(); }
    console.log('S3-F10C4C3 independent live timing evidence lifecycle: PASS (hardware NONE)');
}
if (require.main === module) { try { test(); } catch (error) { console.error(error); process.exitCode = 1; } }
