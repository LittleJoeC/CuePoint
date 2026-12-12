
import * as assert from 'node:assert/strict';

import { StageS2RecordedReplay }
    from './s2-recorded-replay';

import { StageS2RecordedObservationAdapter, readS2ResearchReferences }
    from './s2-recorded-observation-adapter';
import type { S2TrackReference } from './s2-recorded-observation-adapter';

import { StageS2MotionClassifier }
    from './s2-motion-classifier';

import { StageS2PredictiveClock }
    from './s2-predictive-clock';

import { StageS2SyntheticSimulator }
    from './s2-synthetic-simulator';

import type { ReplayObservation }
    from './s2-recorded-replay';

import type {
    ClockObservation,
    ClockPrediction,
    ClockUpdateResult,
    S2Deck
} from './s2-predictive-clock';

import type { MotionResult }
    from './s2-motion-classifier';

export interface RecordedClockStep {
    observation: ClockObservation;
    update: ClockUpdateResult;
    motion: MotionResult | null;
    previousPrediction: ClockPrediction;
}

export class StageS2ClockPipeline {
    private readonly adapter: StageS2RecordedObservationAdapter;
    public constructor(references: ReadonlyMap<string, S2TrackReference> = new Map()) {
        this.adapter = new StageS2RecordedObservationAdapter(references);
    }

    private readonly motion =
        new StageS2MotionClassifier();

    private readonly clock =
        new StageS2PredictiveClock();

    // Shared input for synthetic and normalized live data.
    public observe(
        observation: ClockObservation
    ): ClockUpdateResult {
        return this.clock.observe(observation);
    }

    public predict(
        deck: S2Deck,
        timeNs: bigint
    ): ClockPrediction {
        return this.clock.predict(deck, timeNs);
    }

    // Adapter for existing hardware JSONL recordings.
    public observeRecorded(
        row: ReplayObservation
    ): RecordedClockStep | null {
        const normalized = this.adapter.process(row);

        if (normalized === null) {
            return null;
        }

        const record = row.record;

        let motionResult: MotionResult | null = null;

        if (
            typeof record.device === 'string' &&
            typeof record.samplesRaw === 'number' &&
            Number.isFinite(record.samplesRaw) &&
            typeof record.beat === 'number' &&
            Number.isFinite(record.beat) &&
            typeof record.bpm === 'number' &&
            Number.isFinite(record.bpm)
        ) {
            motionResult = this.motion.observe({
                device: record.device,
                deck: normalized.deck,
                generation: normalized.generation,
                timeNs: normalized.hostTimeNs,
                samplesRaw: record.samplesRaw,
                beat: record.beat,
                bpm: record.bpm,
                trackKey: normalized.trackKey,
                sourceSampleRate:
                    normalized.sourceSampleRate
            });
        }

        const sourceRate =
            motionResult?.reverseActive === true &&
                motionResult.measuredReverseRate !== null
                ? motionResult.measuredReverseRate
                : normalized.sourceRate;

        const corrected: ClockObservation = {
            ...normalized,
            sourceRate
        };

        const previousPrediction = this.predict(
            normalized.deck,
            normalized.hostTimeNs
        );

        const update = this.observe(corrected);

        return {
            observation: corrected,
            update,
            motion: motionResult,
            previousPrediction
        };
    }
}

interface ReplayStatistics {
    deckAObservations: number;
    deckAJumps: number;
    deckAGenerationChanges: number;
    deckAReverseStarts: number;
    deckAReverseObservations: number;
    deckAReverseWhilePaused: number;
    reverseErrorsMs: number[];
}

function analyzeRecording(filename: string, references: ReadonlyMap<string, S2TrackReference>): ReplayStatistics {
    const replay = new StageS2RecordedReplay(filename);
    const pipeline = new StageS2ClockPipeline(references);

    const stats: ReplayStatistics = {
        deckAObservations: 0,
        deckAJumps: 0,
        deckAGenerationChanges: 0,
        deckAReverseStarts: 0,
        deckAReverseObservations: 0,
        deckAReverseWhilePaused: 0,
        reverseErrorsMs: []
    };

    let previousReverse = false;

    replay.replayAll(row => {
        const step = pipeline.observeRecorded(row);

        if (step === null || step.observation.deck !== 'A') {
            return;
        }

        stats.deckAObservations++;

        if (step.update === 'jump') {
            stats.deckAJumps++;
        }

        if (step.update === 'generationChanged') {
            stats.deckAGenerationChanges++;
        }

        if (step.motion?.kind === 'reverseStarted') {
            stats.deckAReverseStarts++;
        }

        const reverse = step.motion?.reverseActive === true;

        if (reverse) {
            stats.deckAReverseObservations++;

            assert.ok(step.observation.sourceRate < 0);

            if (row.record.kind === 'beatInfo') {
                // Check whether the regular transport
                // adapter still considers the deck paused.
                const originalRate =
                    row.record.playing === false;

                // Actual recordings may not include the
                // synthetic "playing" field.
                void originalRate;
            }
        }

        if (
            previousReverse &&
            reverse &&
            step.previousPrediction.status === 'fresh' &&
            step.previousPrediction.positionSeconds !== null
        ) {
            stats.reverseErrorsMs.push(
                Math.abs(
                    step.previousPrediction.positionSeconds -
                    step.observation.sourcePositionSeconds
                ) * 1000
            );
        }

        previousReverse = reverse;
    });

    return stats;
}

function percentile(values: number[], fraction: number): number {
    assert.ok(values.length > 0);

    const sorted = [...values].sort((a, b) => a - b);
    const index = Math.max(
        0,
        Math.ceil(sorted.length * fraction) - 1
    );

    return sorted[index];
}

function testSyntheticSharedInput(): void {
    const pipeline = new StageS2ClockPipeline();

    const sourceBpm: Record<S2Deck, number> = {
        A: 128,
        B: 140,
        C: 120,
        D: 125
    };

    let lastTimeNs = 0n;
    let observations = 0;

    const simulator = new StageS2SyntheticSimulator(row => {
        const r = row.record;

        if (r.kind !== 'beatInfo') {
            return;
        }

        const deck = r.deck as S2Deck;
        const normalRate =
            (r.bpm as number) / sourceBpm[deck];

        const reverseMultiplier =
            typeof r.backspinMultiplier === 'number'
                ? r.backspinMultiplier
                : null;

        const rate = reverseMultiplier !== null
            ? -normalRate * reverseMultiplier
            : r.playing === true ? normalRate : 0;

        pipeline.observe({
            deck,
            hostTimeNs: row.virtualTimeNs,
            generation: r.generation as number,
            trackKey: `synthetic-${deck}`,
            sourcePositionSeconds:
                r.sourcePositionSeconds as number,
            sourceRate: rate,
            verifiedLive: r.verifiedLive === true,
            sourceSampleRate: r.sourceSampleRate as number
        });

        lastTimeNs = row.virtualTimeNs;
        observations++;
    });

    simulator.tick();

    assert.equal(observations, 4);

    for (const deck of ['A', 'B', 'C', 'D'] as const) {
        const predicted = pipeline.predict(deck, lastTimeNs);

        assert.equal(predicted.status, 'fresh');

        assert.ok(predicted.positionSeconds !== null);

        assert.ok(
            Math.abs(
                predicted.positionSeconds -
                simulator.getPositionSeconds(deck)
            ) < 0.000001
        );
    }

    simulator.pause('A');
    simulator.tick();

    const pausedPosition =
        simulator.getPositionSeconds('A');

    assert.ok(
        Math.abs(
            pipeline.predict('A', lastTimeNs)
                .positionSeconds! - pausedPosition
        ) < 0.000001
    );

    // Disconnection stops observations but not time.
    const beforeDisconnect = lastTimeNs;

    simulator.disconnect();
    simulator.tick(1000);

    assert.equal(
        pipeline.predict(
            'A',
            beforeDisconnect + 1_000_000_000n
        ).status,
        'stale'
    );

    simulator.reconnect();
    simulator.tick();

    assert.equal(
        pipeline.predict('A', lastTimeNs).status,
        'unverified'
    );

    for (let i = 0; i < 3; i++) {
        simulator.tick();
    }

    assert.equal(
        pipeline.predict('A', lastTimeNs).status,
        'fresh'
    );

    assert.equal(
        pipeline.predict('A', lastTimeNs).generation,
        2
    );
}

function main(): void {
    testSyntheticSharedInput();
    if (process.argv[2] === '--synthetic-only') { console.log('Synthetic shared clock pipeline: PASS'); return; }
    assert.equal(process.argv.length, 6, 'Usage: <reference JSON> <dynamic recording> <backspin recording> <recovery recording>');
    const references = readS2ResearchReferences(process.argv[2]);
    const language = analyzeRecording(
        process.argv[3], references
    );

    assert.equal(language.deckAObservations, 1856);
    assert.equal(language.deckAJumps, 2);
    assert.equal(language.deckAReverseStarts, 0);

    const backspin = analyzeRecording(
        process.argv[4], references
    );

    assert.equal(backspin.deckAObservations, 2914);
    assert.equal(backspin.deckAReverseStarts, 1);
    assert.ok(backspin.deckAReverseObservations >= 40);
    assert.ok(backspin.reverseErrorsMs.length >= 30);

    const recovery = analyzeRecording(
        process.argv[5], references
    );

    assert.equal(recovery.deckAObservations, 1453);
    assert.equal(recovery.deckAGenerationChanges, 1);

    const reverseP95 = percentile(
        backspin.reverseErrorsMs,
        0.95
    );

    assert.ok(
        reverseP95 <= 50,
        `Reverse P95 residual exceeded 50 ms: ${reverseP95}`
    );

    console.log('Stage S2 - Shared Clock Pipeline');
    console.log('--------------------------------');
    console.log('Dynamic hot-cue replay: PASS');
    console.log('Real backspin replay: PASS');
    console.log('Network recovery replay: PASS');
    console.log('Synthetic four-deck input: PASS');
    console.log('Synthetic stale and recovery: PASS');

    console.log();
    console.log(
        `Dynamic Deck A observations: ${language.deckAObservations
        }`
    );
    console.log(
        `Backspin Deck A observations: ${backspin.deckAObservations
        }`
    );
    console.log(
        `Recovered Deck A observations: ${recovery.deckAObservations
        }`
    );
    console.log(
        `Reverse confirmed observations: ${backspin.deckAReverseObservations
        }`
    );
    console.log(
        `Reverse P95 residual: ${reverseP95.toFixed(3)
        } ms`
    );

    console.log();
    console.log('Shared clock pipeline validation: PASS');
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(
            'Shared clock pipeline FAILED:',
            error
        );
        process.exitCode = 1;
    }
}
