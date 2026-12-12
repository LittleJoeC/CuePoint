import * as assert from 'node:assert/strict';

import { StageS3SourceController } from './s3-source-controller';
import {
    StageS3CachedTrackResolver
} from './s3-cached-track-resolver';
import type {
    S3ResolverDeck,
    S3ResolverMatch,
    S3ResolverResult,
    S3ResolverTrackLoad
} from './s3-cached-track-resolver';
import type {
    S3CachedTrackSnapshot
} from './s3-cached-track-snapshot';

// Stage S3-F7B1: offline-only lifecycle bridge.
// The source controller remains the authority for mode and outer token;
// the resolver owns per-deck provisional associations and reconnect generation.
// This does NOT establish live freshness, sample-rate agreement, or a verified
// SD/database identity. It does not access hardware, SQLite, or recordings.

type LiveEpoch = Readonly<{
    token: number;
    generation: number;
}>;

function validEpochValue(value: number): boolean {
    return Number.isSafeInteger(value) && value >= 0;
}

function sameEpoch(
    left: LiveEpoch | null,
    token: number,
    generation: number
): boolean {
    return left !== null &&
        left.token === token &&
        left.generation === generation;
}

export class StageS3CachedTrackSourceBridge {
    private readonly resolver: StageS3CachedTrackResolver;
    private epoch: LiveEpoch | null = null;

    public constructor(
        private readonly controller: StageS3SourceController,
        snapshots: readonly S3CachedTrackSnapshot[]
    ) {
        // Snapshots must be predecoded by the caller. No DB work takes
        // place in this bridge or its event-handling methods.
        this.resolver = new StageS3CachedTrackResolver(snapshots);
    }

    private closeCurrent(): void {
        const previous = this.epoch;
        this.epoch = null;
        if (previous !== null) {
            this.resolver.endSession(
                previous.token,
                previous.generation
            );
        }
    }

    // Call on lifecycle transitions. Event and getter methods also reconcile
    // automatically so a forgotten notification cannot expose an old match.
    public reconcile(): void {
        if (this.epoch === null) return;
        const source = this.controller.snapshot;
        if (source.mode !== 'live' ||
            source.token !== this.epoch.token ||
            (source.status !== 'connecting' && source.status !== 'ready')) {
            this.closeCurrent();
        }
    }

    // Start only after the source controller has selected live mode and
    // marked the connection as connecting (or ready).
    // A reconnect uses a strictly greater generation for the same token.
    public beginLiveGeneration(
        token: number,
        generation: number
    ): boolean {
        this.reconcile();
        const source = this.controller.snapshot;
        if (!validEpochValue(token) ||
            !validEpochValue(generation) ||
            source.mode !== 'live' ||
            source.token !== token ||
            (source.status !== 'connecting' && source.status !== 'ready') ||
            sameEpoch(this.epoch, token, generation)) {
            return false;
        }

        // A delayed attempt to reopen an older generation must not
        // tear down the valid newer association.
        if (this.epoch !== null &&
            token === this.epoch.token &&
            generation <= this.epoch.generation) {
            return false;
        }

        // A genuine new epoch supersedes every old deck association.
        this.closeCurrent();
        if (!this.resolver.beginSession(token, generation)) {
            return false;
        }
        this.epoch = { token, generation };
        return true;
    }

    public endLiveGeneration(
        token: number,
        generation: number
    ): boolean {
        this.reconcile();
        if (!sameEpoch(this.epoch, token, generation)) {
            return false;
        }
        this.closeCurrent();
        return true;
    }

    private accepts(
        token: number,
        generation: number
    ): boolean {
        this.reconcile();
        return sameEpoch(this.epoch, token, generation);
    }

    public observeTrackNetworkPath(
        token: number,
        generation: number,
        deck: S3ResolverDeck,
        path: string | null
    ): boolean {
        return this.accepts(token, generation) &&
            this.resolver.observeTrackNetworkPath(
                token, generation, deck, path
            );
    }

    public observeSongLoaded(
        token: number,
        generation: number,
        deck: S3ResolverDeck,
        loaded: boolean
    ): boolean {
        return this.accepts(token, generation) &&
            this.resolver.observeSongLoaded(
                token, generation, deck, loaded
            );
    }

    public observeTrackLoaded(
        token: number,
        generation: number,
        deck: S3ResolverDeck,
        load: S3ResolverTrackLoad
    ): S3ResolverResult {
        if (!this.accepts(token, generation)) {
            return { status: 'STALE_SESSION', snapshot: null };
        }
        return this.resolver.observeTrackLoaded(
            token, generation, deck, load
        );
    }

    // A candidate is visible only when the owning source is READY.
    // READY is NOT the same as a fresh verified clock; consumers must
    // separately check live freshness, sample rate, and grid bounds.
    public getReadyProvisionalTrack(
        token: number,
        generation: number,
        deck: S3ResolverDeck
    ): S3ResolverMatch | null {
        if (!this.accepts(token, generation) ||
            this.controller.snapshot.status !== 'ready') {
            return null;
        }
        return this.resolver.getProvisionalTrack(
            token, generation, deck
        );
    }
}

// -------------------------------------------------------------
// Deterministic, hardware-free source and resolver lifecycle tests
// -------------------------------------------------------------

function snapshot(
    id: number,
    title: string,
    filename: string
): S3CachedTrackSnapshot {
    const grid = {
        markers: [
            {
                sampleOffset: 0, beatNumber: 0, beatsToNext: 8,
                unknownValue: 0
            },
            {
                sampleOffset: 176400, beatNumber: 8, beatsToNext: 0,
                unknownValue: 0
            }
        ],
        segments: [{
            fromBeat: 0, toBeat: 8, startSeconds: 0,
            endSeconds: 4, bpm: 120
        }]
    };
    return {
        originDatabaseUuid: 'offline-fixture-db',
        originTrackId: id,
        localTrackId: id,
        artist: 'Fixture Artist',
        title,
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

function load(
    title: string,
    filename: string
): S3ResolverTrackLoad {
    return {
        networkPath: `net://device/SD/Engine Library/Music/${filename}`,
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
        snapshot(54, 'Track One', 'one.flac'),
        snapshot(177, 'Track Two', 'two.flac')
    ]);
    const one = load('Track One', 'one.flac');
    const two = load('Track Two', 'two.flac');

    const syntheticToken = controller.snapshot.token;
    assert.equal(bridge.beginLiveGeneration(syntheticToken, 1), false);
    assert.equal(bridge.getReadyProvisionalTrack(syntheticToken, 1, 'A'), null);

    const liveToken = controller.selectMode('live');
    // Disconnected source cannot begin an association session.
    assert.equal(bridge.beginLiveGeneration(liveToken, 1), false);
    assert.equal(controller.markConnecting(liveToken), true);
    assert.equal(bridge.beginLiveGeneration(liveToken, 1), true);
    assert.equal(bridge.beginLiveGeneration(liveToken, 1), false);
    assert.equal(bridge.observeTrackLoaded(liveToken, 1, 'A', one).status,
        'TRACK_PATH_UNCONFIRMED');
    assert.equal(bridge.observeTrackNetworkPath(liveToken, 1, 'A',
        one.networkPath), true);
    assert.equal(bridge.observeTrackLoaded(liveToken, 1, 'A', one).status,
        'PROVISIONAL_MATCH');
    assert.equal(bridge.getReadyProvisionalTrack(liveToken, 1, 'A'), null);
    controller.markReady(liveToken);
    assert.equal(bridge.getReadyProvisionalTrack(liveToken, 1, 'A')
        ?.snapshot.localTrackId, 54);
    assert.equal(bridge.getReadyProvisionalTrack(liveToken, 1, 'B'), null);

    // Independent Deck B and no cross-deck identity bleed.
    assert.equal(bridge.observeTrackNetworkPath(liveToken, 1, 'B',
        two.networkPath), true);
    assert.equal(bridge.observeTrackLoaded(liveToken, 1, 'B', two).status,
        'PROVISIONAL_MATCH');
    assert.equal(bridge.getReadyProvisionalTrack(liveToken, 1, 'B')
        ?.snapshot.localTrackId, 177);
    assert.equal(bridge.getReadyProvisionalTrack(liveToken, 1, 'A')
        ?.snapshot.localTrackId, 54);

    // The actual Stage S1 transition order must not leak the old match.
    assert.equal(bridge.observeTrackNetworkPath(liveToken, 1, 'A',
        two.networkPath), true);
    assert.equal(bridge.getReadyProvisionalTrack(liveToken, 1, 'A'), null);
    assert.equal(bridge.observeSongLoaded(liveToken, 1, 'A', false), true);
    assert.equal(bridge.observeTrackLoaded(liveToken, 1, 'A', two).status,
        'TRACK_PATH_UNCONFIRMED');
    assert.equal(bridge.observeSongLoaded(liveToken, 1, 'A', true), true);
    assert.equal(bridge.observeTrackLoaded(liveToken, 1, 'A', one).status,
        'TRACK_PATH_UNCONFIRMED');
    assert.equal(bridge.observeTrackLoaded(liveToken, 1, 'A', two).status,
        'PROVISIONAL_MATCH');
    assert.equal(bridge.getReadyProvisionalTrack(liveToken, 1, 'A')
        ?.snapshot.localTrackId, 177);

    // Reconnect under one source token, with a new generation.
    assert.equal(bridge.beginLiveGeneration(liveToken, 2), true);
    assert.equal(bridge.getReadyProvisionalTrack(liveToken, 2, 'A'), null);
    assert.equal(bridge.getReadyProvisionalTrack(liveToken, 2, 'B'), null);
    assert.equal(bridge.observeTrackNetworkPath(liveToken, 1, 'A',
        one.networkPath), false);
    assert.equal(bridge.observeTrackLoaded(liveToken, 1, 'A', one).status,
        'STALE_SESSION');
    assert.equal(bridge.endLiveGeneration(liveToken, 1), false);
    assert.equal(bridge.observeTrackNetworkPath(liveToken, 2, 'A',
        one.networkPath), true);
    assert.equal(bridge.observeTrackLoaded(liveToken, 2, 'A', one).status,
        'PROVISIONAL_MATCH');
    assert.equal(bridge.getReadyProvisionalTrack(liveToken, 2, 'A')
        ?.snapshot.localTrackId, 54);
    // An out-of-order reconnect attempt cannot erase the live generation.
    assert.equal(bridge.beginLiveGeneration(liveToken, 1), false);
    assert.equal(bridge.getReadyProvisionalTrack(liveToken, 2, 'A')
        ?.snapshot.localTrackId, 54);

    // Switching sources invalidates the bridge even if no explicit end
    // callback was delivered to it.
    const replayToken = controller.selectMode('replay');
    assert.equal(bridge.getReadyProvisionalTrack(liveToken, 2, 'A'), null);
    assert.equal(bridge.beginLiveGeneration(replayToken, 1), false);
    assert.equal(bridge.observeTrackLoaded(liveToken, 2, 'A', one).status,
        'STALE_SESSION');

    const nextLiveToken = controller.selectMode('live');
    controller.markConnecting(nextLiveToken);
    assert.equal(bridge.beginLiveGeneration(liveToken, 3), false);
    assert.equal(bridge.beginLiveGeneration(nextLiveToken, 1), true);
    assert.equal(bridge.getReadyProvisionalTrack(nextLiveToken, 1, 'A'), null);
    assert.equal(bridge.observeTrackNetworkPath(nextLiveToken, 1, 'A',
        one.networkPath), true);
    assert.equal(bridge.observeTrackLoaded(nextLiveToken, 1, 'A', one).status,
        'PROVISIONAL_MATCH');
    controller.markReady(nextLiveToken);
    assert.equal(bridge.getReadyProvisionalTrack(nextLiveToken, 1, 'A')
        ?.snapshot.localTrackId, 54);

    // A failed/disconnected live session is not allowed to expose data.
    assert.equal(controller.endSession(nextLiveToken, 'simulated failure'), true);
    assert.equal(bridge.getReadyProvisionalTrack(nextLiveToken, 1, 'A'), null);
    assert.equal(bridge.beginLiveGeneration(nextLiveToken, 2), false);
    assert.equal(bridge.observeSongLoaded(nextLiveToken, 1, 'A', true), false);
    assert.equal(bridge.endLiveGeneration(nextLiveToken, 1), false);

    console.log('Stage S3-F7B1 - Cached Track Source Lifecycle Bridge');
    console.log('----------------------------------------------------');
    console.log('Mode and readiness gating: PASS');
    console.log('Independent decks and live track transitions: PASS');
    console.log('Same-token reconnect generation isolation: PASS');
    console.log('Source switches and failure invalidation: PASS');
    console.log('Stale callback rejection: PASS');
    console.log('Source clock/freshness untouched; identity PROVISIONAL ONLY');
    console.log('Database, recordings, hardware, writes: NONE');
    console.log('Stage S3-F7B1 deterministic integration: PASS');
}

if (require.main === module) {
    try {
        runTests();
    } catch (error) {
        console.error('Stage S3-F7B1 FAILED:', error);
        process.exitCode = 1;
    }
}
