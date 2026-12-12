
import * as assert from 'node:assert/strict';

import { StageS2SyntheticSimulator }
    from './s2-synthetic-simulator';

import { StageS2PredictiveClock }
    from './s2-predictive-clock';

import type {
    S2Deck,
    ClockUpdateResult
} from './s2-predictive-clock';

import type { ReplayObservation }
    from './s2-recorded-replay';

const sourceBpm: Record<S2Deck, number> = {
    A: 128,
    B: 140,
    C: 120,
    D: 125
};

function main(): void {
    const clock = new StageS2PredictiveClock();

    const results =
        new Map<ClockUpdateResult, number>();

    const jumpsByDeck = new Map<S2Deck, number>();
    const previousRates = new Map<S2Deck, number>();

    let lastTimeNs = 0n;
    let beatObservations = 0;
    let comparedPositions = 0;
    let maximumErrorMs = 0;
    let loopWraps = 0;

    const simulator = new StageS2SyntheticSimulator(
        (observation: ReplayObservation) => {
            const record = observation.record;

            if (
                record.kind === 'syntheticControl' &&
                record.action === 'loopWrap'
            ) {
                loopWraps++;
            }

            if (record.kind !== 'beatInfo') {
                return;
            }

            const deck = record.deck as S2Deck;
            const bpm = record.bpm as number;
            const playing = record.playing === true;

            const reverseMultiplier =
                typeof record.backspinMultiplier === 'number'
                    ? record.backspinMultiplier
                    : null;

            const normalRate =
                bpm / sourceBpm[deck];

            const rate = reverseMultiplier !== null
                ? -normalRate * reverseMultiplier
                : playing ? normalRate : 0;

            const timeNs = observation.virtualTimeNs;
            const position =
                record.sourcePositionSeconds as number;

            const previousPrediction =
                clock.predict(deck, timeNs);

            const previousRate = previousRates.get(deck);

            const result = clock.observe({
                deck,
                hostTimeNs: timeNs,
                generation: record.generation as number,
                trackKey: `synthetic-track-${deck}`,
                sourcePositionSeconds: position,
                sourceRate: rate,
                verifiedLive: record.verifiedLive === true,
                sourceSampleRate:
                    record.sourceSampleRate as number
            });

            results.set(
                result,
                (results.get(result) ?? 0) + 1
            );

            if (result === 'jump') {
                jumpsByDeck.set(
                    deck,
                    (jumpsByDeck.get(deck) ?? 0) + 1
                );
            }

            // Evaluate prediction error only when the
            // transport rate is unchanged and the clock
            // classified the observation as steady.
            if (
                result === 'steady' &&
                previousRate === rate &&
                previousPrediction.status === 'fresh' &&
                previousPrediction.positionSeconds !== null
            ) {
                const errorMs = Math.abs(
                    previousPrediction.positionSeconds -
                    position
                ) * 1000;

                maximumErrorMs = Math.max(
                    maximumErrorMs,
                    errorMs
                );

                comparedPositions++;
            }

            previousRates.set(deck, rate);
            beatObservations++;
            lastTimeNs = timeNs;
        }
    );

    function tick(count: number, intervalMs = 35): void {
        for (let i = 0; i < count; i++) {
            simulator.tick(intervalMs);
        }
    }

    function expectPosition(deck: S2Deck): void {
        const prediction =
            clock.predict(deck, lastTimeNs);

        assert.equal(prediction.status, 'fresh');

        assert.ok(
            prediction.positionSeconds !== null
        );

        const actual =
            simulator.getPositionSeconds(deck);

        assert.ok(
            Math.abs(prediction.positionSeconds - actual)
            < 0.000001,
            `${deck}: predicted ${prediction.positionSeconds}, ` +
            `actual ${actual}`
        );
    }

    // Normal four-deck playback.
    tick(20);

    expectPosition('A');
    expectPosition('B');
    expectPosition('C');
    expectPosition('D');

    // Pause one deck while others continue.
    simulator.pause('A');
    tick(10);

    expectPosition('A');
    expectPosition('B');

    // Hot cue followed by a tempo change.
    simulator.hotCue('A', 96);
    tick(1);

    assert.ok((jumpsByDeck.get('A') ?? 0) >= 1);
    expectPosition('A');

    simulator.setTempo('A', 140);
    tick(1);

    expectPosition('A');

    // Fader changes must not cause position jumps.
    const jumpsBeforeFader =
        jumpsByDeck.get('B') ?? 0;

    simulator.setFader('B', 0);
    tick(1);

    assert.equal(
        jumpsByDeck.get('B') ?? 0,
        jumpsBeforeFader
    );

    expectPosition('B');

    // Repeated loop wraps on Deck C.
    simulator.hotCue('C', 10);
    simulator.play('C');
    simulator.enableLoop('C', 10, 11);

    tick(70);

    assert.equal(loopWraps, 2);

    assert.ok(
        (jumpsByDeck.get('C') ?? 0) >= 3
    );

    expectPosition('C');

    // Reverse movement on a paused deck.
    simulator.hotCue('D', 40);
    simulator.startBackspin('D', 4);

    tick(10);

    expectPosition('D');

    // A hot cue must cancel the reverse movement.
    simulator.hotCue('D', 80);
    tick(1);

    expectPosition('D');

    assert.ok(
        (jumpsByDeck.get('D') ?? 0) >= 2
    );

    // Silent network interruption.
    const observationsBeforeFailure =
        beatObservations;

    const positionBeforeFailure =
        simulator.getPositionSeconds('B');

    simulator.disconnect();

    simulator.tick(1000);

    assert.equal(
        beatObservations,
        observationsBeforeFailure
    );

    assert.ok(
        simulator.getPositionSeconds('B') >
        positionBeforeFailure
    );

    assert.equal(
        clock.predict(
            'B',
            lastTimeNs + 1_000_000_000n
        ).status,
        'stale'
    );

    simulator.tick(2000);

    assert.equal(
        beatObservations,
        observationsBeforeFailure
    );

    // Recovery begins on a new generation.
    simulator.reconnect();
    tick(1);

    assert.equal(
        clock.predict('A', lastTimeNs).status,
        'unverified'
    );

    // Three more packets complete verification.
    tick(3);

    for (const deck of ['A', 'B', 'C', 'D'] as const) {
        expectPosition(deck);

        assert.equal(
            clock.predict(deck, lastTimeNs).generation,
            2
        );
    }

    assert.equal(
        results.get('generationChanged'),
        4
    );

    assert.equal(
        results.get('reacquired'),
        4
    );

    assert.ok(comparedPositions > 100);
    assert.ok(maximumErrorMs < 0.01);

    console.log(
        'Stage S2 - Clock / Simulator Integration'
    );
    console.log('--------------------------------------');
    console.log('Four-deck integration: PASS');
    console.log('Pause and tempo handling: PASS');
    console.log('Hot-cue discontinuities: PASS');
    console.log('Repeated loop detection: PASS');
    console.log('Reverse playback: PASS');
    console.log('Fader independence: PASS');
    console.log('Network stale detection: PASS');
    console.log('Recovery generation handling: PASS');
    console.log('Unverified recovery suppression: PASS');
    console.log();

    console.log(
        `BeatInfo observations: ${beatObservations}`
    );
    console.log(`Loop wraps: ${loopWraps}`);
    console.log(`Steady predictions checked: ${comparedPositions}`);
    console.log(
        `Maximum steady error: ${maximumErrorMs.toFixed(6)} ms`
    );

    console.log();
    console.log('Clock integration tests completed.');
}

if (require.main === module) {
    main();
}
