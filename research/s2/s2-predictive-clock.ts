
import * as assert from 'node:assert/strict';

export type S2Deck = 'A' | 'B' | 'C' | 'D';

export interface ClockObservation {
    deck: S2Deck;
    hostTimeNs: bigint;
    generation: number;
    trackKey: string;
    sourcePositionSeconds: number;

    // Source-track seconds advanced per host second.
    // Zero = paused, negative = reverse.
    sourceRate: number;

    verifiedLive: boolean;
    sourceSampleRate: number;
}

export type ClockUpdateResult =
    'initialized' |
    'steady' |
    'jump' |
    'reacquired' |
    'generationChanged' |
    'trackChanged' |
    'unverified' |
    'ignoredOldGeneration' |
    'ignoredOutOfOrder';

export interface ClockPrediction {
    status: 'unavailable' | 'unverified' | 'fresh' | 'stale';
    positionSeconds: number | null;
    ageMs: number | null;
    generation: number | null;
    trackKey: string | null;
}

export class StageS2PredictiveClock {
    // Initial experimental thresholds, not final calibration.
    private readonly maxPredictionNs = 250_000_000n;
    private readonly jumpThresholdSeconds = 0.075;

    private readonly timelines =
        new Map<S2Deck, ClockObservation>();

    public observe(
        observation: ClockObservation
    ): ClockUpdateResult {
        if (
            !Number.isFinite(observation.sourcePositionSeconds) ||
            observation.sourcePositionSeconds < 0 ||
            !Number.isFinite(observation.sourceRate) ||
            Math.abs(observation.sourceRate) > 32 ||
            !Number.isInteger(observation.generation) ||
            observation.generation < 0 ||
            !Number.isFinite(observation.sourceSampleRate) ||
            observation.sourceSampleRate <= 0 ||
            observation.hostTimeNs < 0n ||
            observation.trackKey.length === 0
        ) {
            throw new Error('Invalid clock observation.');
        }

        const previous =
            this.timelines.get(observation.deck);

        if (previous === undefined) {
            this.timelines.set(
                observation.deck, observation
            );
            return 'initialized';
        }

        if (observation.generation < previous.generation) {
            return 'ignoredOldGeneration';
        }

        if (
            observation.generation === previous.generation &&
            observation.hostTimeNs <= previous.hostTimeNs
        ) {
            return 'ignoredOutOfOrder';
        }

        if (observation.generation > previous.generation) {
            this.timelines.set(
                observation.deck, observation
            );
            return 'generationChanged';
        }

        if (observation.trackKey !== previous.trackKey) {
            this.timelines.set(
                observation.deck, observation
            );
            return 'trackChanged';
        }

        if (!observation.verifiedLive) {
            this.timelines.set(
                observation.deck, observation
            );
            return 'unverified';
        }

        const elapsedNs =
            observation.hostTimeNs - previous.hostTimeNs;

        if (
            !previous.verifiedLive ||
            elapsedNs > this.maxPredictionNs
        ) {
            this.timelines.set(
                observation.deck, observation
            );
            return 'reacquired';
        }

        const elapsedSeconds =
            Number(elapsedNs) / 1_000_000_000;

        const expectedPosition = Math.max(
            0,
            previous.sourcePositionSeconds +
            previous.sourceRate * elapsedSeconds
        );

        const error = Math.abs(
            observation.sourcePositionSeconds -
            expectedPosition
        );

        this.timelines.set(
            observation.deck, observation
        );

        // Never smooth across a detected discontinuity.
        if (error > this.jumpThresholdSeconds) {
            return 'jump';
        }

        return 'steady';
    }

    public predict(
        deck: S2Deck,
        hostTimeNs: bigint
    ): ClockPrediction {
        const state = this.timelines.get(deck);

        if (state === undefined) {
            return {
                status: 'unavailable',
                positionSeconds: null,
                ageMs: null,
                generation: null,
                trackKey: null
            };
        }

        if (hostTimeNs < state.hostTimeNs) {
            throw new Error(
                'Prediction time precedes the observation.'
            );
        }

        const ageNs = hostTimeNs - state.hostTimeNs;
        const ageMs = Number(ageNs) / 1_000_000;

        if (!state.verifiedLive) {
            return {
                status: 'unverified',
                positionSeconds: null,
                ageMs,
                generation: state.generation,
                trackKey: state.trackKey
            };
        }

        const boundedNs =
            ageNs < this.maxPredictionNs
                ? ageNs
                : this.maxPredictionNs;

        const elapsedSeconds =
            Number(boundedNs) / 1_000_000_000;

        return {
            status:
                ageNs <= this.maxPredictionNs
                    ? 'fresh'
                    : 'stale',
            positionSeconds: Math.max(
                0,
                state.sourcePositionSeconds +
                state.sourceRate * elapsedSeconds
            ),
            ageMs,
            generation: state.generation,
            trackKey: state.trackKey
        };
    }
}

// -------------------------------------------------
// Initial deterministic validation
// -------------------------------------------------

function ms(value: number): bigint {
    return BigInt(Math.round(value * 1_000_000));
}

function near(actual: number | null, expected: number): void {
    assert.ok(actual !== null);
    assert.ok(
        Math.abs(actual - expected) < 0.000001,
        `Expected ${expected}, received ${actual}`
    );
}

function main(): void {
    const clock = new StageS2PredictiveClock();

    function observe(
        deck: S2Deck,
        timeMs: number,
        position: number,
        rate: number,
        generation = 1,
        verifiedLive = true,
        trackKey = `track-${deck}`
    ): ClockUpdateResult {
        return clock.observe({
            deck,
            hostTimeNs: ms(timeMs),
            generation,
            trackKey,
            sourcePositionSeconds: position,
            sourceRate: rate,
            verifiedLive,
            sourceSampleRate: deck === 'B' ? 48000 : 44100
        });
    }

    // Playback prediction between observations.
    assert.equal(observe('A', 0, 50, 1), 'initialized');
    near(clock.predict('A', ms(35)).positionSeconds, 50.035);

    assert.equal(observe('A', 35, 50.035, 1), 'steady');
    near(clock.predict('A', ms(70)).positionSeconds, 50.07);

    // Deck B has an independent timeline.
    observe('B', 0, 65, 1);
    near(clock.predict('B', ms(100)).positionSeconds, 65.1);

    // Pause freezes source position.
    observe('A', 100, 50.1, 0);
    near(clock.predict('A', ms(140)).positionSeconds, 50.1);

    // Hot cue must be treated as a discontinuity.
    assert.equal(observe('A', 150, 90, 1), 'jump');
    near(clock.predict('A', ms(175)).positionSeconds, 90.025);

    // Repeated loop wraps must each remain detectable.
    observe('A', 200, 90.05, 1);
    assert.equal(observe('A', 250, 88, 1), 'jump');
    observe('A', 300, 88.05, 1);
    assert.equal(observe('A', 350, 88, 1), 'jump');

    // Tempo change adjusts source progression rate.
    observe('A', 400, 88.05, 140 / 128);
    near(
        clock.predict('A', ms(500)).positionSeconds,
        88.159375
    );

    // Continuous reverse motion.
    observe('A', 500, 88.159375, -4);
    near(
        clock.predict('A', ms(600)).positionSeconds,
        87.759375
    );

    // Prediction must stop advancing after 250 ms.
    assert.equal(
        clock.predict('A', ms(1000)).status,
        'stale'
    );
    near(
        clock.predict('A', ms(1000)).positionSeconds,
        87.159375
    );

    // Reconnection invalidates the previous generation.
    assert.equal(
        observe('A', 1100, 120, 1, 2, false),
        'generationChanged'
    );
    assert.equal(
        clock.predict('A', ms(1110)).status,
        'unverified'
    );

    observe('A', 1135, 120.035, 1, 2, true);
    assert.equal(
        clock.predict('A', ms(1200)).status,
        'fresh'
    );
    near(
        clock.predict('A', ms(1200)).positionSeconds,
        120.1
    );

    // Old connection data cannot replace current data.
    assert.equal(
        observe('A', 1300, 30, 1, 1, true),
        'ignoredOldGeneration'
    );

    // Track replacement resets the timeline.
    assert.equal(
        observe('B', 200, 0, 1, 1, true, 'new-track'),
        'trackChanged'
    );

    console.log('Stage S2 - Predictive Playback Clock');
    console.log('-----------------------------------');
    console.log('Steady playback prediction: PASS');
    console.log('Independent deck clocks: PASS');
    console.log('Pause handling: PASS');
    console.log('Hot-cue discontinuity: PASS');
    console.log('Repeated loop discontinuities: PASS');
    console.log('Tempo-adjusted prediction: PASS');
    console.log('Reverse playback: PASS');
    console.log('Bounded stale prediction: PASS');
    console.log('Connection generation reset: PASS');
    console.log('Unverified-data handling: PASS');
    console.log('Old-generation rejection: PASS');
    console.log('Track identity reset: PASS');
    console.log('Deterministic clock checks completed.');
}

if (require.main === module) {
    main();
}
