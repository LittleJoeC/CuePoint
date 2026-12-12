import * as assert from 'node:assert/strict';

import { StageS3CachedTrackSourceBridge }
    from './s3-cached-track-source-bridge';
import type {
    S3ResolverDeck,
    S3ResolverMatch,
    S3ResolverResult,
    S3ResolverTrackLoad
} from './s3-cached-track-resolver';
import type { S3CachedTrackSnapshot }
    from './s3-cached-track-snapshot';
import { StageS3SourceController }
    from './s3-source-controller';

// Stage S3-F7B2/F7B4D: StageLinQ event relay with conservative StateMap recovery.
// Stage S3-F7B2: StageLinQ event-shape relay for the already-tested F7B1
// lifecycle bridge. The relay does not connect to a device or open a DB.
// A future live adapter may call observeStateMap/observeTrackLoaded from
// its existing listeners. It must NOT replace the existing clock listener.
// Track identity remains PROVISIONAL; BeatInfo freshness/rate/grid checks
// are deliberately outside this relay.

type TrackLoadedEvent = Readonly<{
    deck: unknown;
    trackNetworkPath: unknown;
    trackPath: unknown;
    dbSourceName: unknown;
    trackUri: unknown;
    title: unknown;
    artist: unknown;
}>;

const DECKS: readonly S3ResolverDeck[] = ['A', 'B', 'C', 'D'];

function deckFromStatus(value: unknown): S3ResolverDeck | null {
    if (typeof value !== 'string') return null;
    const match = /^1([ABCD])$/.exec(value);
    return match === null ? null : match[1] as S3ResolverDeck;
}

function asObject(value: unknown): Record<string, unknown> | null {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return null;
    }
    return value as Record<string, unknown>;
}

function stringOrNull(value: unknown): string | null {
    return typeof value === 'string' ? value : null;
}

// StateMap metadata is independent of the optional trackLoaded callback.
// Never source artist/title from the database to justify its own identity.
type StateMapTrackEvidence = {
    path: string | null;
    trackName: string | null;
    title: string | null;
    artist: string | null;
    songLoaded: boolean | null;
    sampleRate: number | null;
    trackUri: string | null;
    explicitUri: boolean;
    trackLoadedSeen: boolean;
    recovered: boolean;
};

function newTrackEvidence(): StateMapTrackEvidence {
    return {
        path: null, trackName: null, title: null, artist: null,
        songLoaded: null, sampleRate: null, trackUri: null,
        explicitUri: false, trackLoadedSeen: false, recovered: false
    };
}

function normalized(value: string): string {
    return value.replace(/\\/g, '/').normalize('NFC').trim().toLowerCase();
}

// A StageLinQ network path has to provide the source + relative path.
// Do not invent media paths, accept traversal, or infer source identity
// from the local Engine DJ backup.
function splitNetworkPath(path: string): { source: string; relative: string } | null {
    const forward = path.replace(/\\/g, '/');
    const match = /^((?:net:\/\/)[^/]+\/[^/]+)\/Engine Library\/(.+)$/i.exec(forward);
    if (match === null) return null;
    const relative = match[2];
    if (!relative.startsWith('Music/') ||
        relative.split('/').some(piece => piece === '' || piece === '.' || piece === '..')) {
        return null;
    }
    return { source: match[1], relative };
}

export class StageS3CachedTrackLiveEventRelay {
    private active = false;
    private readonly evidence = new Map<S3ResolverDeck, StateMapTrackEvidence>();

    public constructor(
        private readonly bridge: StageS3CachedTrackSourceBridge,
        private readonly token: number,
        private readonly generation: number
    ) { }

    // Call only after the live source controller is connecting/ready.
    // The bridge owns all generation and controller-state validation.
    public begin(): boolean {
        if (this.active) return false;
        this.active = this.bridge.beginLiveGeneration(
            this.token, this.generation
        );
        if (this.active) {
            this.evidence.clear();
            for (const deck of DECKS) this.evidence.set(deck, newTrackEvidence());
        }
        return this.active;
    }

    public end(): boolean {
        if (!this.active) return false;
        this.active = false;
        this.evidence.clear();
        return this.bridge.endLiveGeneration(this.token, this.generation);
    }

    // Accepts the same path and JSON payload delivered to the normalizer.
    // F7B4D reads additional independent StateMap metadata ONLY to recover
    // a track whose optional StageLinQ trackLoaded callback never arrives.
    // SampleRate remains owned by the clock; this is read-only corroboration.
    public observeStateMap(path: unknown, raw: unknown): boolean {
        if (!this.active || typeof path !== 'string') return false;
        const match =
            /^\/Engine\/Deck([1-4])\/Track\/(TrackNetworkPath|SongLoaded|ArtistName|SongName|TrackName|SampleRate|TrackUri)$/.exec(path);
        if (match === null) return false;
        const payload = asObject(raw);
        if (payload === null) return false;
        const deck = DECKS[Number(match[1]) - 1];
        const state = this.evidence.get(deck);
        if (state === undefined) return false;
        const field = match[2];

        if (field === 'TrackNetworkPath') {
            if (typeof payload.string !== 'string') return false;
            const next = payload.string.trim().length > 0
                ? payload.string : null;
            const accepted = this.bridge.observeTrackNetworkPath(
                this.token, this.generation, deck, next
            );
            if (!accepted) return false;
            if (next !== state.path) {
                // A new path invalidates *all* previous track evidence.
                this.evidence.set(deck, { ...newTrackEvidence(), path: next });
            }
            return true;
        }

        if (field === 'SongLoaded') {
            if (typeof payload.state !== 'boolean') return false;
            const accepted = this.bridge.observeSongLoaded(
                this.token, this.generation, deck, payload.state
            );
            if (!accepted) return false;
            state.songLoaded = payload.state;
            if (!payload.state) {
                // Old track metadata may be cleared after the new path.
                // Retain only the new path and TrackName; require fresh
                // title/artist/rate after the unload signal.
                state.title = null;
                state.artist = null;
                state.sampleRate = null;
                state.trackLoadedSeen = false;
                state.recovered = false;
            } else {
                this.tryStateMapRecovery(deck, state);
            }
            return true;
        }

        // Never act on metadata without a current observed path.
        if (state.path === null) return false;
        if (field === 'SampleRate') {
            if (typeof payload.value !== 'number' ||
                !Number.isInteger(payload.value) ||
                payload.value < 8000 || payload.value > 384000) {
                state.sampleRate = null;
                return false;
            }
            state.sampleRate = payload.value;
        } else {
            if (typeof payload.string !== 'string') return false;
            switch (field) {
                case 'ArtistName': state.artist = payload.string; break;
                case 'SongName': state.title = payload.string; break;
                case 'TrackName': state.trackName = payload.string; break;
                case 'TrackUri':
                    state.trackUri = payload.string;
                    state.explicitUri = true;
                    break;
            }
        }
        this.tryStateMapRecovery(deck, state);
        return true;
    }

    private tryStateMapRecovery(
        deck: S3ResolverDeck, state: StateMapTrackEvidence
    ): void {
        if (state.path === null || state.songLoaded !== true ||
            state.trackLoadedSeen || state.recovered ||
            state.title === null || state.title.trim().length === 0 ||
            state.artist === null || state.artist.trim().length === 0 ||
            state.trackName === null || state.trackName.trim().length === 0 ||
            state.sampleRate === null ||
            (state.explicitUri && state.trackUri !== null &&
                state.trackUri.trim().length > 0)) {
            return;
        }
        const parts = splitNetworkPath(state.path);
        if (parts === null) return;
        // The separately observed StageLinQ TrackName must identify the
        // same relative media file, not merely share its filename.
        if (!normalized(state.trackName).endsWith(
            normalized(`/Engine Library/${parts.relative}`))) {
            return;
        }
        const result = this.bridge.observeTrackLoaded(
            this.token, this.generation, deck, {
            networkPath: state.path,
            trackPath: parts.relative,
            dbSourceName: parts.source,
            trackUri: state.trackUri,
            title: state.title,
            artist: state.artist
        }
        );
        if (result.status !== 'PROVISIONAL_MATCH') return;
        // The live sample rate is independently observed; it must agree
        // with the cache before the StateMap-only association is visible.
        if (result.snapshot.sampleRate !== state.sampleRate) {
            this.bridge.observeTrackNetworkPath(
                this.token, this.generation, deck, null
            );
            return;
        }
        state.recovered = true;
        console.log(`[cache-relay] Deck ${deck}: StateMap-only PROVISIONAL ` +
            `recovery (trackLoaded callback not required; rate=${state.sampleRate} Hz)`);
    }

    // Accepts the public `trackLoaded` event fields from StageLinQ.
    // Malformed observations on a known deck fail closed by asking the
    // resolver to reject them, clearing any older association.
    public observeTrackLoaded(event: TrackLoadedEvent): S3ResolverResult {
        if (!this.active) {
            return { status: 'STALE_SESSION', snapshot: null };
        }
        const deck = deckFromStatus(event.deck);
        if (deck === null) {
            return { status: 'INCOMPLETE_OBSERVATION', snapshot: null };
        }
        const unsupportedUriType = event.trackUri !== undefined &&
            event.trackUri !== null && typeof event.trackUri !== 'string';
        const state = this.evidence.get(deck);
        // A delayed callback for the previous path must not suppress
        // recovery for the current path. A confirmed but incomplete callback
        // may still be refined by the existing independently checked fallback.
        const matchesPath = state !== undefined && state.path !== null &&
            typeof event.trackNetworkPath === 'string' &&
            normalized(event.trackNetworkPath) === normalized(state.path);
        const parts = matchesPath ? splitNetworkPath(state.path!) : null;
        const missing = (value: unknown): boolean => value === undefined || value === null ||
            (typeof value === 'string' && value.trim().length === 0);
        const refineMissingMetadata = matchesPath && state.songLoaded === true &&
            !state.trackLoadedSeen && parts !== null && !unsupportedUriType &&
            missing(event.trackUri) &&
            typeof event.trackPath === 'string' &&
            normalized(event.trackPath) === normalized(parts.relative) &&
            typeof event.dbSourceName === 'string' &&
            normalized(event.dbSourceName) === normalized(parts.source) &&
            (typeof event.title === 'string' || missing(event.title)) &&
            (typeof event.artist === 'string' || missing(event.artist)) &&
            (missing(event.title) || missing(event.artist));
        if (matchesPath && !refineMissingMetadata) state.trackLoadedSeen = true;
        const observation: S3ResolverTrackLoad = {
            networkPath: stringOrNull(event.trackNetworkPath),
            trackPath: stringOrNull(event.trackPath),
            dbSourceName: stringOrNull(event.dbSourceName),
            trackUri: stringOrNull(event.trackUri),
            // Do not silently turn a malformed URI into an absent URI.
            title: unsupportedUriType ? null : stringOrNull(event.title),
            artist: stringOrNull(event.artist)
        };
        const result = this.bridge.observeTrackLoaded(
            this.token, this.generation, deck, observation
        );
        if (refineMissingMetadata && result.status === 'INCOMPLETE_OBSERVATION') {
            // A prior provisional fallback may have been cleared by the
            // incomplete callback. Revalidate using the same evidence path,
            // not a second track-load event or a weaker admission rule.
            state.recovered = false;
            this.tryStateMapRecovery(deck, state);
        }
        return result;
    }

    // Only provisional and only when the source controller is ready.
    // This is NOT a verified live beat or an authenticated SD identity.
    public getProvisionalTrack(deck: S3ResolverDeck): S3ResolverMatch | null {
        return this.active
            ? this.bridge.getReadyProvisionalTrack(
                this.token, this.generation, deck
            )
            : null;
    }
}

// Deterministic event-routing validation. No hardware, database, recordings,
// network or file writes. Snapshot values are intentionally synthetic.
function fixture(id: number, title: string, filename: string):
    S3CachedTrackSnapshot {
    const grid = {
        markers: [
            { sampleOffset: 0, beatNumber: 0, beatsToNext: 8, unknownValue: 0 },
            { sampleOffset: 176400, beatNumber: 8, beatsToNext: 0, unknownValue: 0 }
        ],
        segments: [{
            fromBeat: 0, toBeat: 8, startSeconds: 0,
            endSeconds: 4, bpm: 120
        }]
    };
    return {
        originDatabaseUuid: 'synthetic-only',
        originTrackId: id,
        localTrackId: id,
        artist: 'Fixture Artist',
        title, filename,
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

function load(deck: S3ResolverDeck, title: string, filename: string):
    TrackLoadedEvent {
    return {
        deck: `1${deck}`,
        trackNetworkPath: `net://device/SD/Engine Library/Music/${filename}`,
        trackPath: `Music/${filename}`,
        dbSourceName: 'net://device/SD',
        trackUri: null,
        title,
        artist: 'Fixture Artist'
    };
}

function runTests(): void {
    const controller = new StageS3SourceController();
    const bridge = new StageS3CachedTrackSourceBridge(controller, [
        fixture(54, 'Track One', 'one.flac'),
        fixture(177, 'Track Two', 'two.flac')
    ]);
    const token = controller.selectMode('live');
    const relay = new StageS3CachedTrackLiveEventRelay(bridge, token, 1);
    assert.equal(relay.begin(), false); // Source not connecting.
    assert.equal(controller.markConnecting(token), true);
    assert.equal(relay.begin(), true);
    assert.equal(relay.begin(), false);

    const one = load('A', 'Track One', 'one.flac');
    const two = load('A', 'Track Two', 'two.flac');
    const b = load('B', 'Track Two', 'two.flac');
    assert.equal(relay.observeTrackLoaded(one).status,
        'TRACK_PATH_UNCONFIRMED');
    assert.equal(relay.observeStateMap('/Engine/Deck1/Track/SampleRate',
        { value: 44100 }), false);
    assert.equal(relay.observeStateMap('/Engine/Deck5/Track/TrackNetworkPath',
        { string: one.trackNetworkPath }), false);
    assert.equal(relay.observeStateMap('/Engine/Deck1/Track/TrackNetworkPath',
        { string: one.trackNetworkPath }), true);
    assert.equal(relay.observeStateMap('/Engine/Deck1/Track/SongLoaded',
        { state: false }), true);
    assert.equal(relay.observeTrackLoaded(one).status,
        'TRACK_PATH_UNCONFIRMED');
    assert.equal(relay.observeStateMap('/Engine/Deck1/Track/SongLoaded',
        { state: true }), true);
    assert.equal(relay.observeTrackLoaded(one).status,
        'PROVISIONAL_MATCH');
    assert.equal(relay.getProvisionalTrack('A'), null); // Connecting.
    assert.equal(controller.markReady(token), true);
    assert.equal(relay.getProvisionalTrack('A')?.snapshot.localTrackId, 54);

    assert.equal(relay.observeStateMap('/Engine/Deck2/Track/TrackNetworkPath',
        { string: b.trackNetworkPath }), true);
    assert.equal(relay.observeTrackLoaded(b).status, 'PROVISIONAL_MATCH');
    assert.equal(relay.getProvisionalTrack('B')?.snapshot.localTrackId, 177);

    // Real hardware order: new path, false, true, trackLoaded.
    assert.equal(relay.observeStateMap('/Engine/Deck1/Track/TrackNetworkPath',
        { string: two.trackNetworkPath }), true);
    assert.equal(relay.getProvisionalTrack('A'), null);
    assert.equal(relay.observeStateMap('/Engine/Deck1/Track/SongLoaded',
        { state: false }), true);
    assert.equal(relay.observeStateMap('/Engine/Deck1/Track/SongLoaded',
        { state: true }), true);
    assert.equal(relay.observeTrackLoaded(one).status,
        'TRACK_PATH_UNCONFIRMED');
    assert.equal(relay.observeTrackLoaded(two).status,
        'PROVISIONAL_MATCH');
    assert.equal(relay.getProvisionalTrack('A')?.snapshot.localTrackId, 177);
    assert.equal(relay.getProvisionalTrack('B')?.snapshot.localTrackId, 177);

    // Rejected or unsupported metadata never exposes an older match.
    assert.equal(relay.observeTrackLoaded({
        ...two,
        trackUri: { unexpected: true }
    }).status, 'INCOMPLETE_OBSERVATION');
    assert.equal(relay.getProvisionalTrack('A'), null);
    assert.equal(relay.observeTrackLoaded({
        ...two,
        trackUri: 'streaming://unknown'
    }).status, 'STREAMING_UNSUPPORTED');
    assert.equal(relay.observeTrackLoaded(two).status, 'PROVISIONAL_MATCH');
    assert.equal(relay.observeStateMap('/Engine/Deck1/Track/TrackNetworkPath',
        { string: '' }), true);
    assert.equal(relay.getProvisionalTrack('A'), null);
    assert.equal(relay.observeTrackLoaded(two).status,
        'TRACK_PATH_UNCONFIRMED');

    // F7B4D: The same StageLinQ StateMap fields can corroborate a file
    // without a trackLoaded callback. Never fabricate title/artist from DB.
    const third = load('A', 'Track One', 'one.flac');
    const prefix = '/Engine/Deck1/Track/';
    const reconstruct = (event: TrackLoadedEvent, title: string, rate: number) => {
        assert.equal(relay.observeStateMap(prefix + 'TrackNetworkPath',
            { string: event.trackNetworkPath }), true);
        assert.equal(relay.observeStateMap(prefix + 'TrackName',
            { string: `/media/SD/Engine Library/${event.trackPath as string}` }), true);
        assert.equal(relay.observeStateMap(prefix + 'SongLoaded',
            { state: false }), true);
        assert.equal(relay.observeStateMap(prefix + 'ArtistName',
            { string: 'Fixture Artist' }), true);
        assert.equal(relay.observeStateMap(prefix + 'SongName',
            { string: title }), true);
        assert.equal(relay.observeStateMap(prefix + 'SampleRate',
            { value: rate }), true);
        assert.equal(relay.getProvisionalTrack('A'), null);
        assert.equal(relay.observeStateMap(prefix + 'SongLoaded',
            { state: true }), true);
    };
    reconstruct(third, 'Track One', 44100);
    assert.equal(relay.getProvisionalTrack('A')?.snapshot.localTrackId, 54);
    // Unmatched and explicitly streaming tracks cannot inherit the cache.
    const missing = load('A', 'Unlisted', 'unlisted.flac');
    reconstruct(missing, 'Unlisted', 44100);
    assert.equal(relay.getProvisionalTrack('A'), null);
    reconstruct(third, 'WRONG TITLE', 44100);
    assert.equal(relay.getProvisionalTrack('A'), null);
    reconstruct(missing, 'Unlisted', 44100);
    assert.equal(relay.observeStateMap(prefix + 'TrackNetworkPath',
        { string: third.trackNetworkPath }), true);
    assert.equal(relay.observeStateMap(prefix + 'TrackName',
        { string: `/media/SD/Engine Library/${third.trackPath as string}` }), true);
    assert.equal(relay.observeStateMap(prefix + 'SongLoaded',
        { state: false }), true);
    assert.equal(relay.observeStateMap(prefix + 'ArtistName',
        { string: 'Fixture Artist' }), true);
    assert.equal(relay.observeStateMap(prefix + 'SongName',
        { string: 'Track One' }), true);
    assert.equal(relay.observeStateMap(prefix + 'SampleRate',
        { value: 48000 }), true);
    assert.equal(relay.observeStateMap(prefix + 'SongLoaded',
        { state: true }), true);
    assert.equal(relay.getProvisionalTrack('A'), null); // Rate conflict.
    // An unrelated TrackName must not certify the path.
    reconstruct(missing, 'Unlisted', 44100);
    assert.equal(relay.observeStateMap(prefix + 'TrackNetworkPath',
        { string: third.trackNetworkPath }), true);
    assert.equal(relay.observeStateMap(prefix + 'SongLoaded',
        { state: false }), true);
    assert.equal(relay.observeStateMap(prefix + 'TrackName',
        { string: '/media/SD/Engine Library/Music/mismatch.flac' }), true);
    assert.equal(relay.observeStateMap(prefix + 'ArtistName',
        { string: 'Fixture Artist' }), true);
    assert.equal(relay.observeStateMap(prefix + 'SongName',
        { string: 'Track One' }), true);
    assert.equal(relay.observeStateMap(prefix + 'SampleRate',
        { value: 44100 }), true);
    assert.equal(relay.observeStateMap(prefix + 'SongLoaded',
        { state: true }), true);
    assert.equal(relay.getProvisionalTrack('A'), null);
    // Test streaming URI refusal before the terminal SongLoaded=true.
    reconstruct(missing, 'Unlisted', 44100);
    assert.equal(relay.observeStateMap(prefix + 'TrackNetworkPath',
        { string: third.trackNetworkPath }), true);
    assert.equal(relay.observeStateMap(prefix + 'TrackName',
        { string: `/media/SD/Engine Library/${third.trackPath as string}` }), true);
    assert.equal(relay.observeStateMap(prefix + 'SongLoaded',
        { state: false }), true);
    assert.equal(relay.observeStateMap(prefix + 'ArtistName',
        { string: 'Fixture Artist' }), true);
    assert.equal(relay.observeStateMap(prefix + 'SongName',
        { string: 'Track One' }), true);
    assert.equal(relay.observeStateMap(prefix + 'SampleRate',
        { value: 44100 }), true);
    assert.equal(relay.observeStateMap(prefix + 'TrackUri',
        { string: 'streaming://not-allowed' }), true);
    assert.equal(relay.observeStateMap(prefix + 'SongLoaded',
        { state: true }), true);
    assert.equal(relay.getProvisionalTrack('A'), null);

    // R10: a confirmed callback can arrive before all metadata. Keep the
    // F7B4D evidence requirements and allow later independent refinement.
    reconstruct(missing, 'Unlisted', 44100);
    assert.equal(relay.observeStateMap(prefix + 'TrackNetworkPath',
        { string: third.trackNetworkPath }), true);
    assert.equal(relay.observeStateMap(prefix + 'SongLoaded',
        { state: false }), true);
    assert.equal(relay.observeStateMap(prefix + 'TrackName',
        { string: `/media/SD/Engine Library/${third.trackPath as string}` }), true);
    assert.equal(relay.observeStateMap(prefix + 'SampleRate',
        { value: 44100 }), true);
    assert.equal(relay.observeStateMap(prefix + 'SongLoaded',
        { state: true }), true);
    assert.equal(relay.observeTrackLoaded({
        ...third, title: undefined, artist: undefined
    }).status, 'INCOMPLETE_OBSERVATION');
    assert.equal(relay.getProvisionalTrack('A'), null);
    assert.equal(relay.observeStateMap(prefix + 'SongName',
        { string: 'Track One' }), true);
    assert.equal(relay.getProvisionalTrack('A'), null);
    assert.equal(relay.observeStateMap(prefix + 'ArtistName',
        { string: 'Fixture Artist' }), true);
    assert.equal(relay.getProvisionalTrack('A')?.snapshot.localTrackId, 54);

    // A new reconnect generation supersedes the old relay and its decks.
    const newer = new StageS3CachedTrackLiveEventRelay(bridge, token, 2);
    assert.equal(newer.begin(), true);
    assert.equal(relay.observeStateMap('/Engine/Deck1/Track/TrackNetworkPath',
        { string: one.trackNetworkPath }), false);
    assert.equal(relay.observeTrackLoaded(one).status, 'STALE_SESSION');
    assert.equal(relay.getProvisionalTrack('B'), null);
    assert.equal(relay.end(), false);
    assert.equal(newer.observeStateMap('/Engine/Deck1/Track/TrackNetworkPath',
        { string: one.trackNetworkPath }), true);
    assert.equal(newer.observeTrackLoaded(one).status, 'PROVISIONAL_MATCH');
    assert.equal(newer.getProvisionalTrack('A')?.snapshot.localTrackId, 54);

    controller.selectMode('replay');
    assert.equal(newer.getProvisionalTrack('A'), null);
    assert.equal(newer.observeTrackLoaded(one).status, 'STALE_SESSION');
    assert.equal(newer.end(), false);

    console.log('Stage S3-F7B2 - Cached Track Live Event Relay');
    console.log('------------------------------------------------');
    console.log('StageLinQ event-shape routing: PASS');
    console.log('Track-change ordering and independent decks: PASS');
    console.log('Invalid/streaming identity refusal: PASS');
    console.log('Reconnect, source-switch, stale callback rejection: PASS');
    console.log('StateMap-only callback recovery and mismatches: PASS');
    console.log('Clock, freshness, SampleRate: UNMODIFIED');
    console.log('Identity assurance: PROVISIONAL ONLY');
    console.log('Database, recordings, hardware, writes: NONE');
    console.log('Stage S3-F7B2 deterministic event relay: PASS');
}

if (require.main === module) {
    try {
        runTests();
    } catch (error) {
        console.error('Stage S3-F7B2 FAILED:', error);
        process.exitCode = 1;
    }
}
