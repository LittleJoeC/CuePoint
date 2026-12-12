import * as assert from 'node:assert/strict';

import type { S3CachedTrackSnapshot } from './s3-cached-track-snapshot';

// Stage S3-F7A1: a pure, in-memory association between StageLinQ
// track-load metadata and already-decoded Engine DJ snapshots.
// No hardware, SQLite access, recording reads, writes, or dashboard changes.
// A match is PROVISIONAL: the live SD identity has not been certified.
// Freshness and sample-rate authority must be checked by later layers.

export type S3ResolverDeck = 'A' | 'B' | 'C' | 'D';
const DECKS: readonly S3ResolverDeck[] = ['A', 'B', 'C', 'D'];

export type S3ResolverTrackLoad = Readonly<{
    networkPath: string | null;
    trackPath: string | null;
    dbSourceName: string | null;
    trackUri: string | null;
    title: string | null;
    artist: string | null;
}>;

export type S3ResolverRejection =
    | 'STALE_SESSION'
    | 'TRACK_PATH_UNCONFIRMED'
    | 'INCOMPLETE_OBSERVATION'
    | 'STREAMING_UNSUPPORTED'
    | 'SOURCE_PATH_CONFLICT'
    | 'NO_FILENAME_MATCH'
    | 'AMBIGUOUS_FILENAME'
    | 'METADATA_MISMATCH'
    | 'MISSING_ORIGIN_IDENTITY';

export type S3ResolverMatch = Readonly<{
    status: 'PROVISIONAL_MATCH';
    snapshot: S3CachedTrackSnapshot;
}>;

export type S3ResolverResult = S3ResolverMatch | Readonly<{
    status: S3ResolverRejection;
    snapshot: null;
}>;

type DeckState = {
    observedNetworkPath: string | null;
    matched: S3ResolverMatch | null;
    lastAcceptedNetworkPath: string | null;
    songLoaded: boolean | null;
};

type Session = Readonly<{
    token: number;
    generation: number;
}>;

function newDeckState(): DeckState {
    return {
        observedNetworkPath: null, matched: null,
        lastAcceptedNetworkPath: null, songLoaded: null
    };
}

function present(value: string | null): string | null {
    return typeof value === 'string' && value.trim().length > 0
        ? value.trim() : null;
}

function canonical(value: string): string {
    return value.normalize('NFC').trim().toLowerCase();
}

function slashPath(value: string): string {
    return value.replace(/\\/g, '/');
}

function filenameOf(value: string): string | null {
    const components = slashPath(value).split('/').filter(Boolean);
    return components.length === 0
        ? null : canonical(components[components.length - 1]);
}

function rejected(status: S3ResolverRejection): S3ResolverResult {
    return { status, snapshot: null };
}

function validSessionNumber(value: number): boolean {
    return Number.isSafeInteger(value) && value >= 0;
}

export class StageS3CachedTrackResolver {
    private readonly filenameIndex =
        new Map<string, S3CachedTrackSnapshot[]>();

    private readonly decks =
        new Map<S3ResolverDeck, DeckState>();

    private currentSession: Session | null = null;
    private latestSession: Session | null = null;

    public constructor(snapshots: readonly S3CachedTrackSnapshot[]) {
        for (const snapshot of snapshots) {
            // Duplicates are deliberately retained. Filename ambiguity
            // cannot be resolved by selecting the first candidate.
            const name = present(snapshot.filename);
            if (name === null) continue;
            const key = canonical(name);
            const entries = this.filenameIndex.get(key) ?? [];
            entries.push(snapshot);
            this.filenameIndex.set(key, entries);
        }
        this.clearDecks();
    }

    private clearDecks(): void {
        this.decks.clear();
        for (const deck of DECKS) {
            this.decks.set(deck, newDeckState());
        }
    }

    private isCurrent(token: number, generation: number): boolean {
        return this.currentSession !== null &&
            token === this.currentSession.token &&
            generation === this.currentSession.generation;
    }

    // A source-controller token is the outer session epoch. A newer
    // StageLinQ reconnect generation may reuse that token. An ended or
    // superseded epoch must never be reactivated by a delayed callback.
    public beginSession(token: number, generation: number): boolean {
        if (!validSessionNumber(token) ||
            !validSessionNumber(generation)) return false;
        const previous = this.latestSession;
        if (previous !== null &&
            (token < previous.token ||
                (token === previous.token &&
                    generation <= previous.generation))) {
            return false;
        }
        this.latestSession = { token, generation };
        this.currentSession = this.latestSession;
        this.clearDecks();
        return true;
    }

    public endSession(token: number, generation: number): boolean {
        if (!this.isCurrent(token, generation)) return false;
        this.currentSession = null;
        this.clearDecks();
        return true;
    }

    // Mirrors the normalizer's immediate TrackNetworkPath invalidation.
    // Calling this with null also represents an unloaded/empty deck.
    public observeTrackNetworkPath(
        token: number,
        generation: number,
        deck: S3ResolverDeck,
        networkPath: string | null
    ): boolean {
        if (!this.isCurrent(token, generation)) return false;
        const state = this.decks.get(deck)!;
        const next = present(networkPath);
        if (next !== state.observedNetworkPath) {
            state.observedNetworkPath = next;
            state.matched = null;
        }
        return true;
    }


    public observeSongLoaded(
        token: number,
        generation: number,
        deck: S3ResolverDeck,
        loaded: boolean
    ): boolean {
        if (!this.isCurrent(token, generation)) return false;

        const state = this.decks.get(deck)!;
        state.songLoaded = loaded;

        if (!loaded) {
            // A new track path may arrive before SongLoaded=false.
            // Only discard the path when it still identifies
            // the track being unloaded.
            state.matched = null;

            if (state.observedNetworkPath !== null &&
                state.lastAcceptedNetworkPath !== null &&
                canonical(slashPath(state.observedNetworkPath)) ===
                canonical(slashPath(state.lastAcceptedNetworkPath))) {
                state.observedNetworkPath = null;
            }
        } else {
            // Track the last LOADED path, not merely the last
            // successfully cached track. Uncached tracks must
            // advance this baseline as well.
            state.lastAcceptedNetworkPath =
                state.observedNetworkPath;
        }

        return true;
    }


    public observeTrackLoaded(
        token: number,
        generation: number,
        deck: S3ResolverDeck,
        observation: S3ResolverTrackLoad
    ): S3ResolverResult {
        if (!this.isCurrent(token, generation)) {
            return rejected('STALE_SESSION');
        }

        const state = this.decks.get(deck)!;
        // Even a rejected track load must not leave an old match visible.
        state.matched = null;

        // A track-load callback while SongLoaded=false cannot establish
        // a current association, even if a pending network path exists.
        if (state.songLoaded === false) {
            return rejected('TRACK_PATH_UNCONFIRMED');
        }

        const network = present(observation.networkPath);
        if (network === null) return rejected('INCOMPLETE_OBSERVATION');
        if (state.observedNetworkPath === null ||
            canonical(slashPath(network)) !==
            canonical(slashPath(state.observedNetworkPath))) {
            return rejected('TRACK_PATH_UNCONFIRMED');
        }

        const relative = present(observation.trackPath);
        const sourceName = present(observation.dbSourceName);
        const title = present(observation.title);
        const artist = present(observation.artist);
        if (relative === null || sourceName === null ||
            title === null || artist === null) {
            return rejected('INCOMPLETE_OBSERVATION');
        }

        if (present(observation.trackUri) !== null &&
            /^streaming:\/\//i.test(observation.trackUri!.trim())) {
            return rejected('STREAMING_UNSUPPORTED');
        }

        const source = slashPath(sourceName).replace(/\/+$/, '');
        const path = slashPath(relative);
        if (!/^net:\/\/[^/]+\/[^/]+/.test(source) ||
            path.startsWith('/') ||
            path.split('/').some(part => part === '.' || part === '..') ||
            canonical(slashPath(network)) !==
            canonical(`${source}/Engine Library/${path}`)) {
            return rejected('SOURCE_PATH_CONFLICT');
        }

        const filename = filenameOf(path);
        if (filename === null) return rejected('INCOMPLETE_OBSERVATION');
        const candidates = this.filenameIndex.get(filename) ?? [];
        if (candidates.length === 0) return rejected('NO_FILENAME_MATCH');
        if (candidates.length > 1) return rejected('AMBIGUOUS_FILENAME');

        const snapshot = candidates[0];
        if (canonical(snapshot.title) !== canonical(title) ||
            canonical(snapshot.artist) !== canonical(artist)) {
            return rejected('METADATA_MISMATCH');
        }
        if (!present(snapshot.originDatabaseUuid) ||
            !Number.isSafeInteger(snapshot.originTrackId) ||
            snapshot.originTrackId < 0 ||
            !Number.isSafeInteger(snapshot.localTrackId) ||
            snapshot.localTrackId < 0 ||
            snapshot.stageLinqIdentity !== 'not_verified') {
            return rejected('MISSING_ORIGIN_IDENTITY');
        }

        const result: S3ResolverMatch = {
            status: 'PROVISIONAL_MATCH', snapshot
        };
        state.matched = result;
        state.lastAcceptedNetworkPath = network;
        return result;
    }

    // A current provisional association is NOT a fresh playhead or
    // independently verified live SD identity. Consumers must separately
    // check source freshness, sample-rate agreement and beat-grid bounds.
    public getProvisionalTrack(
        token: number,
        generation: number,
        deck: S3ResolverDeck
    ): S3ResolverMatch | null {
        if (!this.isCurrent(token, generation)) return null;
        return this.decks.get(deck)!.matched;
    }
}

// Pure synthetic controls; no DB, recordings, StageLinQ or network access.
function fixture(
    localTrackId = 54,
    filename = '02 Fixture Track (Extended Mix).flac'
): S3CachedTrackSnapshot {
    const grid = {
        markers: [
            {
                sampleOffset: -44100, beatNumber: -4,
                beatsToNext: 8, unknownValue: 0
            },
            {
                sampleOffset: 132300, beatNumber: 4,
                beatsToNext: 0, unknownValue: 0
            }
        ],
        segments: [
            {
                fromBeat: -4, toBeat: 4,
                startSeconds: -1, endSeconds: 3, bpm: 120
            }
        ]
    };
    return {
        originDatabaseUuid: 'synthetic-db-identity',
        originTrackId: localTrackId,
        localTrackId,
        artist: 'Fixture Artist',
        title: 'Fixture Track',
        filename,
        sampleRate: 44100,
        sampleCount: 4_410_000,
        durationSeconds: 100,
        metadataDurationSeconds: 100,
        analyzedBpm: 120,
        defaultGrid: grid,
        adjustedGrid: grid,
        gridPreference: 'adjusted_candidate_unverified',
        stageLinqIdentity: 'not_verified',
        hotCues: [],
        mainCue: {
            adjusted: false,
            adjustedSeconds: 0,
            defaultSeconds: 0
        },
        loops: [],
        diagnostics: {
            differentGrids: false,
            beatGridTrailingBytes: 0,
            quickCueTrailingBytes: 0,
            partialLoopSlots: 0
        }
    };
}

function test(): void {
    const resolver = new StageS3CachedTrackResolver([fixture()]);
    const path =
        'net://device/SD/Engine Library/Music/02 Fixture Track (Extended Mix).flac';
    const load: S3ResolverTrackLoad = {
        networkPath: path,
        trackPath: 'Music/02 Fixture Track (Extended Mix).flac',
        dbSourceName: 'net://device/SD',
        trackUri: null,
        title: 'Fixture Track',
        artist: 'Fixture Artist'
    };

    assert.equal(resolver.beginSession(1, 1), true);
    assert.equal(resolver.observeTrackLoaded(1, 1, 'A', load).status,
        'TRACK_PATH_UNCONFIRMED');
    assert.equal(resolver.getProvisionalTrack(1, 1, 'A'), null);

    assert.equal(resolver.observeTrackNetworkPath(1, 1, 'A', path), true);
    assert.equal(resolver.observeTrackLoaded(1, 1, 'A', load).status,
        'PROVISIONAL_MATCH');
    assert.equal(resolver.getProvisionalTrack(1, 1, 'A')?.snapshot.localTrackId,
        54);
    assert.equal(resolver.getProvisionalTrack(1, 1, 'B'), null);

    assert.equal(resolver.observeTrackLoaded(1, 1, 'A', {
        ...load, title: 'Wrong title'
    }).status, 'METADATA_MISMATCH');
    assert.equal(resolver.getProvisionalTrack(1, 1, 'A'), null);

    assert.equal(resolver.observeTrackLoaded(1, 1, 'A', {
        ...load, trackUri: 'streaming://track'
    }).status, 'STREAMING_UNSUPPORTED');
    assert.equal(resolver.observeTrackLoaded(1, 1, 'A', {
        ...load, dbSourceName: 'net://device/Other'
    }).status, 'SOURCE_PATH_CONFLICT');
    assert.equal(resolver.observeTrackLoaded(1, 1, 'A', {
        ...load, trackPath: '../02 Fixture Track (Extended Mix).flac'
    }).status, 'SOURCE_PATH_CONFLICT');
    assert.equal(resolver.observeTrackLoaded(1, 1, 'A', {
        ...load, trackPath: 'Music/not-in-cache.flac',
        networkPath: 'net://device/SD/Engine Library/Music/not-in-cache.flac'
    }).status, 'TRACK_PATH_UNCONFIRMED');

    assert.equal(resolver.observeTrackLoaded(1, 1, 'A', load).status,
        'PROVISIONAL_MATCH');
    assert.equal(resolver.observeTrackNetworkPath(1, 1, 'A',
        'net://device/SD/Engine Library/Music/different.flac'), true);
    assert.equal(resolver.getProvisionalTrack(1, 1, 'A'), null);
    // A late event for the previous track cannot restore its snapshot.
    assert.equal(resolver.observeTrackLoaded(1, 1, 'A', load).status,
        'TRACK_PATH_UNCONFIRMED');
    assert.equal(resolver.observeSongLoaded(1, 1, 'A', false), true);
    assert.equal(resolver.getProvisionalTrack(1, 1, 'A'), null);

    assert.equal(resolver.observeTrackNetworkPath(1, 1, 'A', path), true);
    assert.equal(resolver.observeSongLoaded(1, 1, 'A', true), true);
    assert.equal(resolver.observeTrackLoaded(1, 1, 'A', load).status,
        'PROVISIONAL_MATCH');

    // Real Stage S1 ordering: new path arrives, SongLoaded turns false,
    // then true, and only afterwards does the new trackLoaded arrive.
    const nextPath =
        'net://device/SD/Engine Library/Music/new-track.flac';
    const nextLoad: S3ResolverTrackLoad = {
        ...load,
        networkPath: nextPath,
        trackPath: 'Music/new-track.flac'
    };
    assert.equal(resolver.observeTrackNetworkPath(1, 1, 'A', nextPath), true);
    assert.equal(resolver.getProvisionalTrack(1, 1, 'A'), null);
    assert.equal(resolver.observeSongLoaded(1, 1, 'A', false), true);
    assert.equal(resolver.observeTrackLoaded(1, 1, 'A', nextLoad).status,
        'TRACK_PATH_UNCONFIRMED');
    assert.equal(resolver.observeSongLoaded(1, 1, 'A', true), true);
    // The new path remains confirmed, although this fixture is not indexed.
    assert.equal(resolver.observeTrackLoaded(1, 1, 'A', nextLoad).status,
        'NO_FILENAME_MATCH');

    assert.equal(resolver.observeTrackNetworkPath(1, 1, 'A', path), true);

    // The returning cached track is announced BEFORE the
    // preceding uncached track finishes unloading.
    assert.equal(resolver.observeSongLoaded(1, 1, 'A', false), true);
    assert.equal(resolver.observeSongLoaded(1, 1, 'A', true), true);

    assert.equal(resolver.observeTrackLoaded(1, 1, 'A', load).status,
        'PROVISIONAL_MATCH');

    assert.equal(resolver.observeSongLoaded(1, 1, 'A', false), true);
    assert.equal(resolver.observeSongLoaded(1, 1, 'A', true), true);
    // Without a NEW path event, an old late callback cannot rematch.
    assert.equal(resolver.observeTrackLoaded(1, 1, 'A', load).status,
        'TRACK_PATH_UNCONFIRMED');

    assert.equal(resolver.endSession(1, 1), true);
    assert.equal(resolver.getProvisionalTrack(1, 1, 'A'), null);
    assert.equal(resolver.beginSession(1, 1), false);
    assert.equal(resolver.observeTrackLoaded(1, 1, 'A', load).status,
        'STALE_SESSION');
    assert.equal(resolver.beginSession(1, 2), true);
    assert.equal(resolver.getProvisionalTrack(1, 2, 'A'), null);
    assert.equal(resolver.observeTrackNetworkPath(1, 1, 'A', path), false);
    assert.equal(resolver.beginSession(2, 1), true);
    assert.equal(resolver.beginSession(1, 999), false);

    const ambiguous = new StageS3CachedTrackResolver([
        fixture(54), fixture(77)
    ]);
    assert.equal(ambiguous.beginSession(3, 1), true);
    assert.equal(ambiguous.observeTrackNetworkPath(3, 1, 'A', path), true);
    assert.equal(ambiguous.observeTrackLoaded(3, 1, 'A', load).status,
        'AMBIGUOUS_FILENAME');

    const incomplete = new StageS3CachedTrackResolver([
        { ...fixture(), originDatabaseUuid: '' }
    ]);
    assert.equal(incomplete.beginSession(3, 1), true);
    assert.equal(incomplete.observeTrackNetworkPath(3, 1, 'A', path), true);
    assert.equal(incomplete.observeTrackLoaded(3, 1, 'A', load).status,
        'MISSING_ORIGIN_IDENTITY');

    console.log('Stage S3-F7A1 - Cached Track Resolver');
    console.log('------------------------------------');
    console.log('Synthetic identity matching: PASS');
    console.log('Ambiguous/unsupported metadata rejection: PASS');
    console.log('Deck separation and stale-track prevention: PASS');
    console.log('Real StageLinQ SongLoaded event ordering: PASS');
    console.log('Session and reconnect generation invalidation: PASS');
    console.log('Database, recordings, device, writes: NONE');
    console.log('Identity assurance: PROVISIONAL ONLY');
    console.log('Stage S3-F7A1 deterministic controls: PASS');
}

if (require.main === module) {
    try {
        test();
    } catch (error) {
        console.error('Stage S3-F7A1 FAILED:', error);
        process.exitCode = 1;
    }
}
