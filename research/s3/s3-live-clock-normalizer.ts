
import * as assert from 'node:assert/strict';

import { StageS2RecordedReplay }
    from '../s2/s2-recorded-replay';

import { StageS3SourceController }
    from './s3-source-controller';

import type {
    ClockObservation,
    S2Deck
} from '../s2/s2-predictive-clock';

interface RawBeat {
    deck: S2Deck;
    timeNs: bigint;
    generation: number;
    verifiedLive: boolean;
    samplesRaw: number | null;
}

interface PreviousBeat {
    timeNs: bigint;
    generation: number;
    samplesRaw: number;
}

interface DeckState {
    trackKey: string | null;
    sampleRate: number | null;
    previous: PreviousBeat | null;
    recentRates: number[];
    // TrackNetworkPath may announce a new track before the previous
    // song's SongLoaded=false. Preserve that pending new identity.
    pendingNewPath: boolean;
    songLoaded: boolean | null;
}

const decks: readonly S2Deck[] = [
    'A', 'B', 'C', 'D'
];

function createDeckState(): DeckState {
    return {
        trackKey: null,
        sampleRate: null,
        previous: null,
        recentRates: [],
        pendingNewPath: false,
        songLoaded: null
    };
}

function median(values: number[]): number {
    const sorted = [...values].sort(
        (a, b) => a - b
    );

    return sorted[Math.floor(sorted.length / 2)];
}

export class StageS3LiveClockNormalizer {
    private readonly states =
        new Map<S2Deck, DeckState>();

    public constructor() {
        this.reset();
    }

    public reset(): void {
        this.states.clear();

        for (const deck of decks) {
            this.states.set(
                deck,
                createDeckState()
            );
        }
    }

    public setTrack(
        deck: S2Deck,
        trackKey: string | null
    ): void {
        const state = this.states.get(deck)!;

        if (state.trackKey === trackKey) {
            return;
        }

        // A new track must reacquire its own
        // sample-rate metadata.
        state.trackKey = trackKey;
        state.sampleRate = null;
        state.previous = null;
        state.recentRates = [];
        state.pendingNewPath = false;
    }

    public observeState(
        path: string,
        raw: unknown
    ): void {
        const match =
            /^\/Engine\/Deck([1-4])\/Track\/(TrackNetworkPath|SampleRate|SongLoaded)$/
                .exec(path);

        if (match === null) {
            return;
        }

        // StateMap sometimes sends -1.
        // Do not interpret that as valid metadata.
        if (
            raw === null ||
            typeof raw !== 'object' ||
            Array.isArray(raw)
        ) {
            return;
        }

        const payload =
            raw as Record<string, unknown>;

        const deck =
            decks[Number(match[1]) - 1];

        const field = match[2];
        const state = this.states.get(deck)!;

        if (field === 'TrackNetworkPath') {
            if (typeof payload.string === 'string') {
                const nextPath = payload.string.length > 0
                    ? payload.string : null;
                const changed = nextPath !== state.trackKey;

                // New identity always invalidates old timing. A duplicate
                // path announcement must not invalidate newly learned rate.
                this.setTrack(deck, nextPath);
                if (changed) {
                    state.pendingNewPath = nextPath !== null;
                }
            }

            return;
        }

        if (field === 'SongLoaded') {
            if (payload.state === false) {
                state.songLoaded = false;
                // The former track's clock is no longer trustworthy;
                // wait for sample-rate metadata for the incoming song.
                state.sampleRate = null;
                state.previous = null;
                state.recentRates = [];

                // On real SC Live 4 transitions, the *new* path is often
                // announced before SongLoaded=false for the *old* song.
                // Do not erase that newly announced path.
                if (!state.pendingNewPath) {
                    this.setTrack(deck, null);
                }
            } else if (payload.state === true) {
                state.songLoaded = true;
                state.pendingNewPath = false;
            }

            return;
        }

        if (field !== 'SampleRate') {
            return;
        }

        // The empty decks can report default
        // sample rates. A track identity is required.
        if (state.trackKey === null) {
            return;
        }

        const rate = payload.value;

        if (
            typeof rate !== 'number' ||
            !Number.isInteger(rate) ||
            rate < 8000 ||
            rate > 384000
        ) {
            state.sampleRate = null;
            state.previous = null;
            state.recentRates = [];
            return;
        }

        if (state.sampleRate !== rate) {
            state.sampleRate = rate;
            state.previous = null;
            state.recentRates = [];
        }
    }

    public observeBeat(
        input: RawBeat
    ): ClockObservation | null {
        const state = this.states.get(
            input.deck
        )!;

        const samples = input.samplesRaw;

        if (
            !input.verifiedLive ||
            !Number.isInteger(input.generation) ||
            input.generation < 0 ||
            input.timeNs < 0n ||
            samples === null ||
            !Number.isFinite(samples) ||
            samples < 0 ||
            state.trackKey === null ||
            state.sampleRate === null ||
            state.songLoaded === false
        ) {
            state.previous = null;
            state.recentRates = [];
            return null;
        }

        const current: PreviousBeat = {
            timeNs: input.timeNs,
            generation: input.generation,
            samplesRaw: samples
        };

        const previous = state.previous;
        state.previous = current;

        // Need two valid observations before
        // measuring playback speed.
        if (
            previous === null ||
            previous.generation !==
            current.generation ||
            current.timeNs <= previous.timeNs
        ) {
            state.recentRates = [];
            return null;
        }

        const elapsed =
            Number(
                current.timeNs - previous.timeNs
            ) / 1_000_000_000;

        // Reject irregular packet intervals.
        if (
            elapsed < 0.015 ||
            elapsed > 0.200
        ) {
            state.recentRates = [];
            return null;
        }

        const sourceSeconds =
            samples / state.sampleRate;

        const previousSeconds =
            previous.samplesRaw /
            state.sampleRate;

        const measuredRate =
            (sourceSeconds - previousSeconds) /
            elapsed;

        let sourceRate: number;

        // Large position changes are jumps,
        // not legitimate playback velocities.
        // Report the new position with zero rate
        // so the S2 clock can identify the jump.
        if (
            !Number.isFinite(measuredRate) ||
            Math.abs(measuredRate) > 4
        ) {
            state.recentRates = [];
            sourceRate = 0;
        } else if (
            Math.abs(measuredRate) < 0.03
        ) {
            // Respond to a stopped deck promptly.
            state.recentRates = [];
            sourceRate = 0;
        } else {
            state.recentRates.push(measuredRate);

            if (state.recentRates.length > 5) {
                state.recentRates.shift();
            }

            sourceRate = median(
                state.recentRates
            );
        }

        return {
            deck: input.deck,
            hostTimeNs: input.timeNs,
            generation: input.generation,
            trackKey: state.trackKey,
            sourcePositionSeconds: sourceSeconds,
            sourceRate,
            verifiedLive: true,
            sourceSampleRate: state.sampleRate
        };
    }
}

// ---------------------------------------------
// Deterministic safety tests
// ---------------------------------------------

// Regression for the TrackNetworkPath -> SongLoaded=false -> SampleRate
// -> SongLoaded=true -> trackLoaded ordering observed in S1 recordings.
function testTrackTransitionOrdering(): void {
    const normalizer = new StageS3LiveClockNormalizer();
    const path = '/Engine/Deck1/Track/';
    const beat = (timeMs: number, samplesRaw: number) =>
        normalizer.observeBeat({
            deck: 'A',
            timeNs: BigInt(timeMs) * 1_000_000n,
            generation: 1,
            verifiedLive: true,
            samplesRaw
        });

    normalizer.observeState(path + 'TrackNetworkPath',
        { string: 'track-one' });
    normalizer.observeState(path + 'SongLoaded', { state: true });
    normalizer.observeState(path + 'SampleRate', { value: 48000 });
    assert.equal(beat(0, 48000), null);
    assert.equal(beat(40, 49920)?.sourceSampleRate, 48000);

    // Recorded transition: new path arrives BEFORE the old false flag.
    normalizer.observeState(path + 'TrackNetworkPath',
        { string: 'track-two' });
    normalizer.observeState(path + 'SongLoaded', { state: false });
    normalizer.observeState(path + 'SampleRate', { value: 44100 });
    assert.equal(beat(80, 44100), null,
        'Unloading must not produce clock observations.');
    normalizer.observeState(path + 'SongLoaded', { state: true });
    // Live adapter receives trackLoaded *after* the StateMap events.
    normalizer.setTrack('A', 'track-two');
    assert.equal(beat(120, 44100), null);
    const recovered = beat(160, 45864);
    assert.ok(recovered !== null,
        'Track switch must reacquire timing without a second sample-rate event.');
    assert.equal(recovered.trackKey, 'track-two');
    assert.equal(recovered.sourceSampleRate, 44100);
    assert.ok(Math.abs(recovered.sourceRate - 1) < 0.00001);

    // Actual unload without a different pending path must forget identity.
    normalizer.observeState(path + 'SongLoaded', { state: false });
    normalizer.observeState(path + 'SampleRate', { value: 48000 });
    normalizer.observeState(path + 'SongLoaded', { state: true });
    assert.equal(beat(200, 48000), null);
    assert.equal(beat(240, 49920), null);

    // A new session still cannot inherit any of the preceding metadata.
    normalizer.reset();
    assert.equal(beat(280, 52000), null);
    console.log('Real track-transition event ordering: PASS');
    console.log('Unloaded-deck and session isolation: PASS');
}

function testSynthetic(): void {
    const normalizer =
        new StageS3LiveClockNormalizer();

    const path =
        '/Engine/Deck1/Track/';

    // A sample rate without a loaded track
    // is not sufficient.
    normalizer.observeState(
        path + 'SampleRate',
        { value: 48000 }
    );

    assert.equal(
        normalizer.observeBeat({
            deck: 'A',
            timeNs: 0n,
            generation: 1,
            verifiedLive: true,
            samplesRaw: 48000
        }),
        null
    );

    normalizer.observeState(
        path + 'TrackNetworkPath',
        { string: 'test-track-A' }
    );

    normalizer.observeState(
        path + 'SampleRate',
        { value: 48000 }
    );

    // First sample establishes the baseline.
    assert.equal(
        normalizer.observeBeat({
            deck: 'A',
            timeNs: 0n,
            generation: 1,
            verifiedLive: true,
            samplesRaw: 48000
        }),
        null
    );

    const observation =
        normalizer.observeBeat({
            deck: 'A',
            timeNs: 40_000_000n,
            generation: 1,
            verifiedLive: true,
            samplesRaw: 49920
        });

    assert.ok(observation !== null);

    assert.equal(
        observation.sourceSampleRate,
        48000
    );

    assert.ok(
        Math.abs(
            observation.sourcePositionSeconds -
            1.04
        ) < 0.000001
    );

    assert.ok(
        Math.abs(
            observation.sourceRate - 1
        ) < 0.000001
    );

    // Empty Deck B may report 44.1 kHz,
    // but that does not establish a clock.
    normalizer.observeState(
        '/Engine/Deck2/Track/SampleRate',
        { value: 44100 }
    );

    assert.equal(
        normalizer.observeBeat({
            deck: 'B',
            timeNs: 80_000_000n,
            generation: 1,
            verifiedLive: true,
            samplesRaw: 88200
        }),
        null
    );

    // A track change clears the old rate.
    normalizer.setTrack(
        'A',
        'different-track'
    );

    assert.equal(
        normalizer.observeBeat({
            deck: 'A',
            timeNs: 120_000_000n,
            generation: 1,
            verifiedLive: true,
            samplesRaw: 52000
        }),
        null
    );

    // A new session cannot inherit metadata.
    normalizer.reset();

    assert.equal(
        normalizer.observeBeat({
            deck: 'A',
            timeNs: 160_000_000n,
            generation: 2,
            verifiedLive: true,
            samplesRaw: 53000
        }),
        null
    );

    console.log(
        'Synthetic normalization safety: PASS'
    );
}

// ---------------------------------------------
// Real Stage S1 recording integration
// ---------------------------------------------

function testRecordedCapture(file: string): void {
    const replay = new StageS2RecordedReplay(
        file
    );

    const normalizer =
        new StageS3LiveClockNormalizer();

    const controller =
        new StageS3SourceController();

    const token = controller.selectMode(
        'live'
    );

    controller.markConnecting(token);
    controller.markReady(token);

    let accepted = 0;
    let jumps = 0;
    let lastPosition = 0;

    replay.replayAll(row => {
        const record = row.record;

        if (record.kind === 'watchdogRestart') {
            normalizer.reset();
            return;
        }

        if (
            record.kind === 'stateMap' &&
            typeof record.path === 'string'
        ) {
            normalizer.observeState(
                record.path,
                record.raw
            );

            return;
        }

        if (
            record.kind === 'trackLoaded' &&
            record.deck === '1A' &&
            typeof record.networkPath === 'string'
        ) {
            normalizer.setTrack(
                'A',
                record.networkPath
            );

            return;
        }

        if (
            record.kind !== 'beatInfo' ||
            record.deck !== 'A'
        ) {
            return;
        }

        const normalized =
            normalizer.observeBeat({
                deck: 'A',
                timeNs: row.virtualTimeNs,
                generation:
                    typeof record.generation === 'number'
                        ? record.generation
                        : -1,
                verifiedLive:
                    record.verifiedLive === true,
                samplesRaw:
                    typeof record.samplesRaw === 'number'
                        ? record.samplesRaw
                        : null
            });

        if (normalized === null) {
            return;
        }

        assert.equal(
            normalized.sourceSampleRate,
            48000
        );

        assert.ok(
            normalized.sourcePositionSeconds >= 0
        );

        const result =
            controller.acceptNormalized(
                token,
                'live',
                normalized
            );

        assert.ok(result !== null);

        if (result === 'jump') {
            jumps++;
        }

        accepted++;
        lastPosition =
            normalized.sourcePositionSeconds;
    });

    // This actual capture contains hundreds
    // of live Deck A observations.
    assert.ok(
        accepted > 400,
        `Too few observations: ${accepted}`
    );

    // Its loop wraps the position backward.
    assert.ok(
        jumps >= 1,
        'Expected a detected position jump.'
    );

    // No tracks were loaded on B, C or D.
    for (const deck of ['B', 'C', 'D'] as const) {
        assert.equal(
            controller.predict(
                deck,
                replay.durationNs
            ).status,
            'unavailable'
        );
    }

    const finalPrediction =
        controller.predict(
            'A',
            replay.durationNs
        );

    assert.ok(
        finalPrediction.status === 'fresh' ||
        finalPrediction.status === 'stale'
    );

    console.log('Recorded StageLinQ capture: PASS');
    console.log(
        `Normalized observations: ${accepted}`
    );
    console.log(
        `Detected position jumps: ${jumps}`
    );
    console.log(
        `Last source position: ` +
        `${lastPosition.toFixed(3)} s`
    );
    console.log(
        `Final clock status: ` +
        finalPrediction.status
    );
    console.log(
        'Empty-deck isolation: PASS'
    );

    controller.endSession(token);

    assert.equal(
        controller.predict(
            'A',
            replay.durationNs
        ).status,
        'unavailable'
    );

    console.log('Session invalidation: PASS');
}

function main(): void {
    console.log(
        'Stage S3-E2C - Live Clock Normalization'
    );
    console.log(
        '--------------------------------------'
    );

    testSynthetic();
    testTrackTransitionOrdering();
    if (process.argv[2] !== '--synthetic-only') {
        assert.equal(process.argv.length, 3, 'Usage: <recording> or --synthetic-only');
        testRecordedCapture(process.argv[2]);
    }

    console.log();
    console.log(
        'Stage S3-E2C offline validation: PASS'
    );
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(
            'Stage S3-E2C FAILED:',
            error
        );

        process.exitCode = 1;
    }
}
