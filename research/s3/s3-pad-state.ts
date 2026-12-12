
import * as assert from 'node:assert/strict';

import type {
    ClockPrediction
} from '../s2/s2-predictive-clock';

export type S3PadSlot =
    1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

export type S3PadBank = 'cue' | 'loop';

export interface S3SavedCue {
    slot: S3PadSlot;
    positionSeconds: number;
    label: string | null;
    colorHex: string | null;
}

export interface S3SavedLoop {
    slot: S3PadSlot;
    startSeconds: number;
    endSeconds: number;
    label: string | null;
    colorHex: string | null;
}

export interface S3PadCatalog {
    trackKey: string;
    cues: readonly S3SavedCue[];
    loops: readonly S3SavedLoop[];
}

export interface S3RecentJump {
    destinationSeconds: number;
    ageMs: number;
}

export interface S3ActiveLoop {
    enabled: boolean;
    startSeconds: number | null;
    endSeconds: number | null;
}

export interface S3PadPlayback {
    trackKey: string | null;
    clockStatus: ClockPrediction['status'];
    positionSeconds: number | null;
    recentJump: S3RecentJump | null;
    activeLoop: S3ActiveLoop | null;
}

export interface S3PadState {
    slot: S3PadSlot;
    bank: S3PadBank;
    saved: boolean;
    label: string | null;
    colorHex: string | null;

    // Location is not proof of pad activation.
    playheadOverlap: boolean;

    // A jump matched this cue's destination.
    // This remains an inference, not a
    // confirmed physical pad press.
    probableCueTrigger: boolean;

    // Hardware reported an enabled loop with
    // bounds matching this saved loop.
    activeLoopMatch: boolean;
}

const slots: readonly S3PadSlot[] = [
    1, 2, 3, 4, 5, 6, 7, 8
];

const CUE_TOLERANCE_SECONDS = 0.125;
const LOOP_TOLERANCE_SECONDS = 0.06;
const RECENT_JUMP_WINDOW_MS = 300;

function near(
    a: number,
    b: number,
    tolerance: number
): boolean {
    return Math.abs(a - b) <= tolerance;
}

function validSeconds(value: number): boolean {
    return Number.isFinite(value) && value >= 0;
}

function validateSlots(
    values: readonly { slot: S3PadSlot }[]
): void {
    const seen = new Set<number>();

    for (const value of values) {
        if (
            !Number.isInteger(value.slot) ||
            value.slot < 1 ||
            value.slot > 8 ||
            seen.has(value.slot)
        ) {
            throw new Error(
                'Invalid or duplicate pad slot.'
            );
        }

        seen.add(value.slot);
    }
}

// Normalized input boundary for a future
// Engine DJ m.db metadata decoder.
// No database column layout is assumed here.
export function createS3PadCatalog(
    trackKey: string,
    cues: readonly S3SavedCue[],
    loops: readonly S3SavedLoop[]
): S3PadCatalog {
    if (trackKey.trim().length === 0) {
        throw new Error(
            'Track identity is required.'
        );
    }

    validateSlots(cues);
    validateSlots(loops);

    for (const cue of cues) {
        if (!validSeconds(cue.positionSeconds)) {
            throw new Error(
                'Invalid cue position.'
            );
        }
    }

    for (const loop of loops) {
        if (
            !validSeconds(loop.startSeconds) ||
            !validSeconds(loop.endSeconds) ||
            loop.endSeconds <= loop.startSeconds
        ) {
            throw new Error(
                'Invalid saved loop boundaries.'
            );
        }
    }

    return {
        trackKey,
        cues: cues.map(cue => ({ ...cue })),
        loops: loops.map(loop => ({ ...loop }))
    };
}

// Always return exactly 8 pad states.
// Unknown and missing pads remain unassigned.
export function buildS3PadBank(
    bank: S3PadBank,
    catalog: S3PadCatalog | null,
    playback: S3PadPlayback
): S3PadState[] {
    const matchingCatalog =
        catalog !== null &&
            playback.trackKey === catalog.trackKey
            ? catalog
            : null;

    const position =
        playback.clockStatus === 'fresh' &&
            playback.positionSeconds !== null &&
            validSeconds(playback.positionSeconds)
            ? playback.positionSeconds
            : null;

    const jump = playback.recentJump;

    const recentJump =
        position !== null &&
            jump !== null &&
            validSeconds(jump.destinationSeconds) &&
            Number.isFinite(jump.ageMs) &&
            jump.ageMs >= 0 &&
            jump.ageMs <= RECENT_JUMP_WINDOW_MS
            ? jump
            : null;

    return slots.map(slot => {
        const cue = bank === 'cue'
            ? matchingCatalog?.cues.find(
                value => value.slot === slot
            )
            : undefined;

        const loop = bank === 'loop'
            ? matchingCatalog?.loops.find(
                value => value.slot === slot
            )
            : undefined;

        const saved = cue ?? loop;

        let playheadOverlap = false;
        let probableCueTrigger = false;
        let activeLoopMatch = false;

        if (cue !== undefined) {
            if (position !== null) {
                playheadOverlap = near(
                    position,
                    cue.positionSeconds,
                    CUE_TOLERANCE_SECONDS
                );
            }

            if (recentJump !== null) {
                probableCueTrigger = near(
                    recentJump.destinationSeconds,
                    cue.positionSeconds,
                    CUE_TOLERANCE_SECONDS
                );
            }
        }

        if (loop !== undefined) {
            if (position !== null) {
                playheadOverlap =
                    position >= loop.startSeconds &&
                    position < loop.endSeconds;
            }

            const active = playback.activeLoop;

            if (
                position !== null &&
                active !== null &&
                active.enabled &&
                active.startSeconds !== null &&
                active.endSeconds !== null
            ) {
                activeLoopMatch =
                    near(
                        active.startSeconds,
                        loop.startSeconds,
                        LOOP_TOLERANCE_SECONDS
                    ) &&
                    near(
                        active.endSeconds,
                        loop.endSeconds,
                        LOOP_TOLERANCE_SECONDS
                    );
            }
        }

        return {
            slot,
            bank,
            saved: saved !== undefined,
            label: saved?.label ?? null,
            colorHex: saved?.colorHex ?? null,
            playheadOverlap,
            probableCueTrigger,
            activeLoopMatch
        };
    });
}

// ---------------------------------------------
// Stage S3-F3A deterministic validation
// ---------------------------------------------

function playbackAt(
    positionSeconds: number | null,
    overrides: Partial<S3PadPlayback> = {}
): S3PadPlayback {
    return {
        trackKey: 'test-track',
        clockStatus: 'fresh',
        positionSeconds,
        recentJump: null,
        activeLoop: null,
        ...overrides
    };
}

function main(): void {
    console.log(
        'Stage S3-F3A - Controller Pad State'
    );
    console.log(
        '--------------------------------'
    );

    // Example metadata only.
    // The real m.db decoder will provide this
    // information in a later integration stage.
    const catalog = createS3PadCatalog(
        'test-track',
        [
            {
                slot: 1,
                positionSeconds: 10,
                label: '64 (I)',
                colorHex: '#ff4040'
            },
            {
                slot: 4,
                positionSeconds: 40,
                label: '32',
                colorHex: '#a855f7'
            }
        ],
        [
            {
                slot: 2,
                startSeconds: 20,
                endSeconds: 24,
                label: 'V',
                colorHex: '#3388ff'
            },
            {
                slot: 6,
                startSeconds: 60,
                endSeconds: 64,
                label: '8',
                colorHex: '#a855f7'
            }
        ]
    );

    const cues = buildS3PadBank(
        'cue',
        catalog,
        playbackAt(5)
    );

    const loops = buildS3PadBank(
        'loop',
        catalog,
        playbackAt(5)
    );

    assert.equal(cues.length, 8);
    assert.equal(loops.length, 8);
    assert.equal(cues[0].saved, true);
    assert.equal(cues[1].saved, false);
    assert.equal(cues[0].label, '64 (I)');
    assert.equal(loops[5].label, '8');

    console.log(
        'Eight-slot metadata mapping: PASS'
    );

    // Passing a cue naturally should highlight
    // location but NOT imply a pad was pressed.
    const naturalPass = buildS3PadBank(
        'cue',
        catalog,
        playbackAt(10.04)
    );

    assert.equal(
        naturalPass[0].playheadOverlap,
        true
    );

    assert.equal(
        naturalPass[0].probableCueTrigger,
        false
    );

    console.log(
        'Natural cue passage isolation: PASS'
    );

    // A confirmed clock jump landing at a
    // saved cue is a probable trigger.
    const jumpMatch = buildS3PadBank(
        'cue',
        catalog,
        playbackAt(10.02, {
            recentJump: {
                destinationSeconds: 10.02,
                ageMs: 80
            }
        })
    );

    assert.equal(
        jumpMatch[0].probableCueTrigger,
        true
    );

    const expired = buildS3PadBank(
        'cue',
        catalog,
        playbackAt(10.02, {
            recentJump: {
                destinationSeconds: 10.02,
                ageMs: 400
            }
        })
    );

    assert.equal(
        expired[0].probableCueTrigger,
        false
    );

    console.log(
        'Probable cue trigger and expiry: PASS'
    );

    const withinLoop = buildS3PadBank(
        'loop',
        catalog,
        playbackAt(62)
    );

    assert.equal(
        withinLoop[5].playheadOverlap,
        true
    );

    assert.equal(
        withinLoop[5].activeLoopMatch,
        false
    );

    const enabledLoop = buildS3PadBank(
        'loop',
        catalog,
        playbackAt(62, {
            activeLoop: {
                enabled: true,
                startSeconds: 60,
                endSeconds: 64
            }
        })
    );

    assert.equal(
        enabledLoop[5].activeLoopMatch,
        true
    );

    assert.equal(
        enabledLoop[1].activeLoopMatch,
        false
    );

    console.log(
        'Saved Loop 6 activation matching: PASS'
    );

    // Stale clocks may still display saved
    // metadata, but must not light up the
    // playhead or activation indicators.
    const stale = buildS3PadBank(
        'loop',
        catalog,
        playbackAt(62, {
            clockStatus: 'stale',
            activeLoop: {
                enabled: true,
                startSeconds: 60,
                endSeconds: 64
            }
        })
    );

    assert.equal(stale[5].saved, true);
    assert.equal(stale[5].playheadOverlap, false);
    assert.equal(stale[5].activeLoopMatch, false);

    console.log(
        'Stale-clock protection: PASS'
    );

    // Never show a previous track's pads
    // after changing songs.
    const changedTrack = buildS3PadBank(
        'cue',
        catalog,
        playbackAt(10, {
            trackKey: 'another-track'
        })
    );

    assert.ok(
        changedTrack.every(pad => !pad.saved)
    );

    console.log(
        'Track identity isolation: PASS'
    );

    assert.throws(() => {
        createS3PadCatalog(
            'test-track',
            [
                {
                    slot: 1,
                    positionSeconds: 10,
                    label: null,
                    colorHex: null
                },
                {
                    slot: 1,
                    positionSeconds: 20,
                    label: null,
                    colorHex: null
                }
            ],
            []
        );
    });

    assert.throws(() => {
        createS3PadCatalog(
            'test-track',
            [],
            [{
                slot: 6,
                startSeconds: 64,
                endSeconds: 60,
                label: null,
                colorHex: null
            }]
        );
    });

    console.log(
        'Invalid catalog rejection: PASS'
    );

    console.log();
    console.log(
        'Stage S3-F3A pad-state validation: PASS'
    );
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(
            'Stage S3-F3A FAILED:',
            error
        );

        process.exitCode = 1;
    }
}
