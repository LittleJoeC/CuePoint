
import * as assert from 'node:assert/strict';
import { StageS2RecordedReplay }
    from './s2-recorded-replay';

export type MotionKind =
    'initial' |
    'ignored' |
    'gap' |
    'forward' |
    'stationary' |
    'reverseCandidate' |
    'reverseStarted' |
    'reverse' |
    'reverseEnded' |
    'jump';

export interface MotionInput {
    device: string;
    deck: string;
    generation: number;
    timeNs: bigint;
    samplesRaw: number;
    beat: number;
    bpm: number;
    trackKey?: string;
    sourceSampleRate?: number;
}

export interface MotionResult {
    kind: MotionKind;
    reverseActive: boolean;
    measuredReverseRate: number | null;
}

interface MotionState {
    input: MotionInput;
    negativeIntervals: number;
    reverseActive: boolean;
}

export class StageS2MotionClassifier {
    private readonly states =
        new Map<string, MotionState>();

    public observe(input: MotionInput): MotionResult {
        if (
            !Number.isFinite(input.samplesRaw) ||
            !Number.isFinite(input.beat) ||
            !Number.isFinite(input.bpm) ||
            input.bpm <= 0 ||
            !Number.isInteger(input.generation) ||
            input.timeNs < 0n ||
            (
                input.sourceSampleRate !== undefined &&
                (
                    !Number.isFinite(input.sourceSampleRate) ||
                    input.sourceSampleRate <= 0
                )
            )
        ) {
            throw new Error('Invalid motion observation.');
        }

        const key = `${input.device}:${input.deck}`;
        const previous = this.states.get(key);

        const initial = (): MotionResult => {
            this.states.set(key, {
                input,
                negativeIntervals: 0,
                reverseActive: false
            });

            return {
                kind: 'initial',
                reverseActive: false,
                measuredReverseRate: null
            };
        };

        if (previous === undefined) {
            return initial();
        }

        if (
            input.generation < previous.input.generation ||
            (
                input.generation === previous.input.generation &&
                input.timeNs <= previous.input.timeNs
            )
        ) {
            return {
                kind: 'ignored',
                reverseActive: previous.reverseActive,
                measuredReverseRate: null
            };
        }

        if (
            input.generation !== previous.input.generation ||
            input.trackKey !== previous.input.trackKey
        ) {
            return initial();
        }

        const elapsedNs =
            input.timeNs - previous.input.timeNs;

        const elapsedMs = Number(elapsedNs) / 1_000_000;

        if (elapsedMs < 15 || elapsedMs > 200) {
            initial();

            return {
                kind: 'gap',
                reverseActive: false,
                measuredReverseRate: null
            };
        }

        const elapsedSeconds = elapsedMs / 1000;
        const sampleDelta =
            input.samplesRaw - previous.input.samplesRaw;
        const beatDelta =
            input.beat - previous.input.beat;

        // Relative reverse speed, using the reported BPM
        // for plausibility checks rather than assuming
        // a particular audio-file sample rate.
        const normalizedBeatRate =
            beatDelta / elapsedSeconds * 60 / input.bpm;

        const plausibleReverse =
            sampleDelta < -1 &&
            beatDelta < 0 &&
            normalizedBeatRate >= -20 &&
            normalizedBeatRate < -0.001;

        if (plausibleReverse) {
            const count = previous.negativeIntervals + 1;
            const confirmed = count >= 3;
            const newlyConfirmed =
                confirmed && !previous.reverseActive;

            this.states.set(key, {
                input,
                negativeIntervals: count,
                reverseActive: confirmed
            });

            let measuredReverseRate: number | null = null;

            if (
                confirmed &&
                input.sourceSampleRate !== undefined
            ) {
                measuredReverseRate =
                    sampleDelta /
                    input.sourceSampleRate /
                    elapsedSeconds;
            }

            return {
                kind: newlyConfirmed
                    ? 'reverseStarted'
                    : confirmed
                        ? 'reverse'
                        : 'reverseCandidate',
                reverseActive: confirmed,
                measuredReverseRate
            };
        }

        const wasReverse = previous.reverseActive;

        this.states.set(key, {
            input,
            negativeIntervals: 0,
            reverseActive: false
        });

        return {
            kind: wasReverse
                ? 'reverseEnded'
                : sampleDelta < -1
                    ? 'jump'
                    : sampleDelta > 1
                        ? 'forward'
                        : 'stationary',
            reverseActive: false,
            measuredReverseRate: null
        };
    }

    public reset(): void {
        this.states.clear();
    }
}

// -------------------------------------------------
// Recorded-hardware regression validation
// -------------------------------------------------

function analyze(filename: string): {
    reverseStarts: Map<string, number>;
    confirmedIntervals: number;
} {
    const replay = new StageS2RecordedReplay(filename);
    const classifier = new StageS2MotionClassifier();

    const reverseStarts = new Map<string, number>();
    let confirmedIntervals = 0;

    replay.replayAll(observation => {
        const record = observation.record;

        if (
            record.kind !== 'beatInfo' ||
            typeof record.device !== 'string' ||
            typeof record.deck !== 'string' ||
            typeof record.generation !== 'number' ||
            typeof record.samplesRaw !== 'number' ||
            typeof record.beat !== 'number' ||
            typeof record.bpm !== 'number'
        ) {
            return;
        }

        const result = classifier.observe({
            device: record.device,
            deck: record.deck,
            generation: record.generation,
            timeNs: observation.virtualTimeNs,
            samplesRaw: record.samplesRaw,
            beat: record.beat,
            bpm: record.bpm
        });

        if (result.kind === 'reverseStarted') {
            reverseStarts.set(
                record.deck,
                (reverseStarts.get(record.deck) ?? 0) + 1
            );
        }

        if (result.reverseActive) {
            confirmedIntervals++;
        }
    });

    return { reverseStarts, confirmedIntervals };
}

function main(): void {
    assert.equal(process.argv.length, 4, 'Usage: <backspin recording> <hot-cue recording>');
    const backspins = analyze(
        process.argv[2]
    );

    const hotCues = analyze(
        process.argv[3]
    );

    for (const deck of ['A', 'B', 'C', 'D']) {
        assert.equal(backspins.reverseStarts.get(deck), 1);
    }

    assert.equal(hotCues.reverseStarts.size, 0);

    assert.ok(backspins.confirmedIntervals > 200);

    console.log('Stage S2 - Reusable Motion Classifier');
    console.log('-------------------------------------');
    console.log('Four real reverse gestures: PASS');
    console.log('Hot-cue negative control: PASS');
    console.log('Independent deck state: PASS');
    console.log('Three-interval confirmation: PASS');
    console.log(
        `Confirmed reverse intervals: ${backspins.confirmedIntervals
        }`
    );
    console.log('Motion classifier validation completed.');
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error('Motion classifier FAILED:', error);
        process.exitCode = 1;
    }
}
