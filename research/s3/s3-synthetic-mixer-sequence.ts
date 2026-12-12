
import * as assert from 'node:assert/strict';

import type { S2Deck }
    from '../s2/s2-predictive-clock';

export interface S3SyntheticMixerFrame {
    faders: Record<S2Deck, number>;
    crossfaderPosition: number;
}

interface MixerKeyframe extends S3SyntheticMixerFrame {
    timeMs: number;
}

export const S3_MIXER_DEMO_DURATION_MS = 16000;

const decks: readonly S2Deck[] = [
    'A', 'B', 'C', 'D'
];

// The sequence begins and ends with the
// existing simulator's initial mixer state.
//
// Each keyframe describes a position, not
// an instantaneous jump. Intermediate values
// are interpolated between keyframes.
const keyframes: readonly MixerKeyframe[] = [
    {
        timeMs: 0,
        faders: { A: 1, B: 1, C: 0, D: 0 },
        crossfaderPosition: 0.5
    },
    {
        timeMs: 2000,
        faders: { A: 1, B: 1, C: 0, D: 0 },
        crossfaderPosition: 0.5
    },
    {
        timeMs: 6000,
        faders: { A: 1, B: 0, C: 0, D: 0 },
        crossfaderPosition: 0
    },
    {
        timeMs: 10000,
        faders: { A: 0, B: 1, C: 0, D: 0 },
        crossfaderPosition: 1
    },
    {
        timeMs: 14000,
        faders: { A: 0, B: 0, C: 1, D: 1 },
        crossfaderPosition: 0.5
    },
    {
        timeMs: 16000,
        faders: { A: 1, B: 1, C: 0, D: 0 },
        crossfaderPosition: 0.5
    }
];

function interpolate(
    from: number,
    to: number,
    progress: number
): number {
    return from + (to - from) * progress;
}

// Pure, deterministic sampling function.
//
// The caller supplies elapsed simulation time.
// No timers, network operations, or hardware
// connections are created here.
export function sampleS3SyntheticMixer(
    elapsedMs: number
): S3SyntheticMixerFrame {
    if (
        !Number.isFinite(elapsedMs) ||
        elapsedMs < 0
    ) {
        throw new RangeError(
            'Elapsed time must be finite and nonnegative.'
        );
    }

    const timeMs =
        elapsedMs % S3_MIXER_DEMO_DURATION_MS;

    let start = keyframes[0];
    let end = keyframes[1];

    for (
        let index = 1;
        index < keyframes.length;
        index++
    ) {
        if (timeMs <= keyframes[index].timeMs) {
            start = keyframes[index - 1];
            end = keyframes[index];
            break;
        }
    }

    const duration =
        end.timeMs - start.timeMs;

    const progress =
        (timeMs - start.timeMs) / duration;

    const faders =
        {} as Record<S2Deck, number>;

    for (const deck of decks) {
        faders[deck] = interpolate(
            start.faders[deck],
            end.faders[deck],
            progress
        );
    }

    return {
        faders,
        crossfaderPosition: interpolate(
            start.crossfaderPosition,
            end.crossfaderPosition,
            progress
        )
    };
}

// ---------------------------------------------
// Deterministic hardware-free validation
// ---------------------------------------------

function approximatelyEqual(
    actual: number,
    expected: number
): void {
    assert.ok(
        Math.abs(actual - expected) < 0.000001,
        `Expected ${expected}, received ${actual}`
    );
}

function verifyFrame(
    timeMs: number,
    expectedFaders: Record<S2Deck, number>,
    expectedCrossfader: number
): void {
    const frame =
        sampleS3SyntheticMixer(timeMs);

    for (const deck of decks) {
        approximatelyEqual(
            frame.faders[deck],
            expectedFaders[deck]
        );
    }

    approximatelyEqual(
        frame.crossfaderPosition,
        expectedCrossfader
    );
}

function main(): void {
    console.log(
        'Stage S3-F4C4 - Synthetic Mixer Sequence'
    );
    console.log(
        '--------------------------------------'
    );

    // Initial state matches the existing
    // synthetic adapter's default values.
    verifyFrame(
        0,
        { A: 1, B: 1, C: 0, D: 0 },
        0.5
    );

    verifyFrame(
        2000,
        { A: 1, B: 1, C: 0, D: 0 },
        0.5
    );

    console.log(
        'Initial mixer state: PASS'
    );

    // Verify both endpoints and intermediate
    // values in the first transition.
    verifyFrame(
        4000,
        { A: 1, B: 0.5, C: 0, D: 0 },
        0.25
    );

    verifyFrame(
        6000,
        { A: 1, B: 0, C: 0, D: 0 },
        0
    );

    console.log(
        'First fader transition: PASS'
    );

    // Verify the A-to-B transition.
    verifyFrame(
        8000,
        { A: 0.5, B: 0.5, C: 0, D: 0 },
        0.5
    );

    verifyFrame(
        10000,
        { A: 0, B: 1, C: 0, D: 0 },
        1
    );

    console.log(
        'A-to-B transition: PASS'
    );

    // Introduce the other two deck faders.
    verifyFrame(
        12000,
        { A: 0, B: 0.5, C: 0.5, D: 0.5 },
        0.75
    );

    verifyFrame(
        14000,
        { A: 0, B: 0, C: 1, D: 1 },
        0.5
    );

    console.log(
        'Four-channel transition: PASS'
    );

    // The last section returns smoothly
    // to the original mixer positions.
    verifyFrame(
        15000,
        { A: 0.5, B: 0.5, C: 0.5, D: 0.5 },
        0.5
    );

    verifyFrame(
        16000,
        { A: 1, B: 1, C: 0, D: 0 },
        0.5
    );

    verifyFrame(
        32000,
        { A: 1, B: 1, C: 0, D: 0 },
        0.5
    );

    console.log(
        'Seamless repeated cycle: PASS'
    );

    // A consumer may modify its returned
    // frame without changing future samples.
    const independent =
        sampleS3SyntheticMixer(0);

    independent.faders.A = 0;

    assert.equal(
        sampleS3SyntheticMixer(0).faders.A,
        1
    );

    console.log(
        'Sample independence: PASS'
    );

    // Check that interpolation never creates
    // an invalid mixer position.
    for (
        let timeMs = 0;
        timeMs <= 32000;
        timeMs += 137
    ) {
        const frame =
            sampleS3SyntheticMixer(timeMs);

        for (const deck of decks) {
            assert.ok(
                Number.isFinite(frame.faders[deck]) &&
                frame.faders[deck] >= 0 &&
                frame.faders[deck] <= 1
            );
        }

        assert.ok(
            Number.isFinite(
                frame.crossfaderPosition
            ) &&
            frame.crossfaderPosition >= 0 &&
            frame.crossfaderPosition <= 1
        );
    }

    console.log(
        'Continuous valid mixer range: PASS'
    );

    // Invalid timeline inputs must fail
    // without producing invalid fader values.
    for (
        const invalid of [
            -1,
            Number.NaN,
            Number.POSITIVE_INFINITY
        ]
    ) {
        assert.throws(
            () => sampleS3SyntheticMixer(invalid),
            RangeError
        );
    }

    console.log(
        'Invalid time rejection: PASS'
    );

    console.log();
    console.log(
        'Stage S3-F4C4 mixer sequence validation: PASS'
    );
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(
            'Stage S3-F4C4 validation FAILED:',
            error
        );

        process.exitCode = 1;
    }
}
