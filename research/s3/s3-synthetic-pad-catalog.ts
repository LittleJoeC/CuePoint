
import * as assert from 'node:assert/strict';

import type { S2Deck }
    from '../s2/s2-predictive-clock';

import {
    createS3PadCatalog,
    buildS3PadBank
} from './s3-pad-state';

import { getS3PadColor }
    from './s3-auto-pad-bank';

import type {
    S3PadCatalog,
    S3PadSlot,
    S3SavedCue,
    S3SavedLoop,
    S3PadPlayback
} from './s3-pad-state';

// Example metadata for synthetic testing only.
// These values are not read from Engine DJ
// databases or real StageLinQ devices.

interface SyntheticDeckSettings {
    bpm: number;
    dropSeconds: number;
    predropBeats: 4 | 8 | 16;
    vocalStartSeconds: number;
}

const settings: Readonly<
    Record<S2Deck, SyntheticDeckSettings>
> = {
    A: {
        bpm: 128,
        dropSeconds: 130,
        predropBeats: 8,
        vocalStartSeconds: 55
    },
    B: {
        bpm: 140,
        dropSeconds: 122,
        predropBeats: 16,
        vocalStartSeconds: 70
    },
    C: {
        bpm: 120,
        dropSeconds: 94,
        predropBeats: 4,
        vocalStartSeconds: 30
    },
    D: {
        bpm: 125,
        dropSeconds: 142,
        predropBeats: 8,
        vocalStartSeconds: 83
    }
};

const decks: readonly S2Deck[] = [
    'A', 'B', 'C', 'D'
];

const cueDefinitions: readonly {
    slot: S3PadSlot;
    beatsBeforeDrop: number;
    label: string;
}[] = [
        {
            slot: 1,
            beatsBeforeDrop: 64,
            label: '64 (I)'
        },
        {
            slot: 2,
            beatsBeforeDrop: 32,
            label: '32'
        },
        {
            slot: 3,
            beatsBeforeDrop: 16,
            label: '16'
        },
        {
            slot: 4,
            beatsBeforeDrop: 8,
            label: '8'
        }
    ];

function beatsToSeconds(
    beats: number,
    bpm: number
): number {
    return beats * 60 / bpm;
}

// Generate fresh catalog objects so callers
// cannot accidentally modify a shared
// catalog used by another deck or test.
export function createS3SyntheticPadCatalog(
    deck: S2Deck
): S3PadCatalog {
    const scenario = settings[deck];

    const cues: S3SavedCue[] =
        cueDefinitions.map(definition => ({
            slot: definition.slot,
            positionSeconds:
                scenario.dropSeconds -
                beatsToSeconds(
                    definition.beatsBeforeDrop,
                    scenario.bpm
                ),
            label: definition.label,
            colorHex: getS3PadColor(
                definition.slot,
                true
            )
        }));

    // Vocal loops use the label V.
    // Pre-drop loops always occupy Loop 6.
    const loops: S3SavedLoop[] = [
        {
            slot: 2,
            startSeconds:
                scenario.vocalStartSeconds,
            endSeconds:
                scenario.vocalStartSeconds +
                beatsToSeconds(
                    16,
                    scenario.bpm
                ),
            label: 'V',
            colorHex: getS3PadColor(2, true)
        },
        {
            slot: 6,
            startSeconds:
                scenario.dropSeconds -
                beatsToSeconds(
                    scenario.predropBeats,
                    scenario.bpm
                ),
            endSeconds:
                scenario.dropSeconds,
            label: String(
                scenario.predropBeats
            ),
            colorHex: getS3PadColor(6, true)
        }
    ];

    return createS3PadCatalog(
        `synthetic-${deck}`,
        cues,
        loops
    );
}

// Exact synthetic track identities only.
//
// This prevents simulated metadata from
// appearing on an unrelated Live or Replay
// track. Unknown tracks remain unassigned.
export function findS3SyntheticPadCatalog(
    trackKey: string | null
): S3PadCatalog | null {
    switch (trackKey) {
        case 'synthetic-A':
            return createS3SyntheticPadCatalog('A');

        case 'synthetic-B':
            return createS3SyntheticPadCatalog('B');

        case 'synthetic-C':
            return createS3SyntheticPadCatalog('C');

        case 'synthetic-D':
            return createS3SyntheticPadCatalog('D');

        default:
            return null;
    }
}

// ---------------------------------------------
// Stage S3-F3C1 deterministic validation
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

function playbackAt(
    trackKey: string,
    positionSeconds: number,
    overrides: Partial<S3PadPlayback> = {}
): S3PadPlayback {
    return {
        trackKey,
        clockStatus: 'fresh',
        positionSeconds,
        recentJump: null,
        activeLoop: null,
        ...overrides
    };
}

function main(): void {
    console.log(
        'Stage S3-F3C1 - Synthetic Pad Catalogs'
    );

    console.log(
        '------------------------------------'
    );

    // Every synthetic deck must have its
    // own correctly identified catalog.
    for (const deck of decks) {
        const catalog =
            createS3SyntheticPadCatalog(deck);

        assert.equal(
            catalog.trackKey,
            `synthetic-${deck}`
        );

        assert.equal(catalog.cues.length, 4);
        assert.equal(catalog.loops.length, 2);

        assert.deepEqual(
            catalog.cues.map(cue => cue.slot),
            [1, 2, 3, 4]
        );

        assert.deepEqual(
            catalog.cues.map(cue => cue.label),
            ['64 (I)', '32', '16', '8']
        );

        assert.deepEqual(
            catalog.loops.map(loop => loop.slot),
            [2, 6]
        );
    }

    console.log(
        'Four independent synthetic catalogs: PASS'
    );

    // Numerical cue labels in the synthetic
    // scenario correspond to beat counts
    // before the specified drop.
    for (const deck of decks) {
        const catalog =
            createS3SyntheticPadCatalog(deck);

        const scenario = settings[deck];

        for (const definition of cueDefinitions) {
            const cue = catalog.cues.find(
                item =>
                    item.slot === definition.slot
            );

            assert.ok(cue !== undefined);

            const beatsRemaining =
                (
                    scenario.dropSeconds -
                    cue.positionSeconds
                ) * scenario.bpm / 60;

            approximatelyEqual(
                beatsRemaining,
                definition.beatsBeforeDrop
            );
        }
    }

    console.log(
        'Beat-aligned cue labels: PASS'
    );

    // Loop 6 must always represent the
    // pre-drop beat count.
    for (const deck of decks) {
        const catalog =
            createS3SyntheticPadCatalog(deck);

        const scenario = settings[deck];

        const predrop = catalog.loops.find(
            loop => loop.slot === 6
        );

        assert.ok(predrop !== undefined);

        assert.equal(
            predrop.label,
            String(scenario.predropBeats)
        );

        approximatelyEqual(
            predrop.endSeconds,
            scenario.dropSeconds
        );

        approximatelyEqual(
            (
                predrop.endSeconds -
                predrop.startSeconds
            ) * scenario.bpm / 60,
            scenario.predropBeats
        );
    }

    console.log(
        'Loop 6 pre-drop convention: PASS'
    );

    // Every deck also receives a saved
    // vocal loop labeled V.
    for (const deck of decks) {
        const catalog =
            createS3SyntheticPadCatalog(deck);

        const vocal = catalog.loops.find(
            loop => loop.slot === 2
        );

        assert.ok(vocal !== undefined);
        assert.equal(vocal.label, 'V');
    }

    console.log(
        'Vocal loop labels: PASS'
    );

    // Verify the established fixed physical
    // controller colors, not arbitrary colors
    // from invented track metadata.
    for (const deck of decks) {
        const catalog =
            createS3SyntheticPadCatalog(deck);

        for (const cue of catalog.cues) {
            assert.equal(
                cue.colorHex,
                getS3PadColor(cue.slot, true)
            );
        }

        for (const loop of catalog.loops) {
            assert.equal(
                loop.colorHex,
                getS3PadColor(loop.slot, true)
            );
        }
    }

    console.log(
        'Fixed slot color mapping: PASS'
    );

    const catalogA =
        createS3SyntheticPadCatalog('A');

    const cue8 = catalogA.cues.find(
        cue => cue.slot === 4
    );

    assert.ok(cue8 !== undefined);

    // Natural playback across a saved cue
    // must never be presented as proof that
    // a hot-cue pad was pressed.
    const natural = buildS3PadBank(
        'cue',
        catalogA,
        playbackAt(
            catalogA.trackKey,
            cue8.positionSeconds
        )
    );

    assert.equal(
        natural[3].playheadOverlap,
        true
    );

    assert.equal(
        natural[3].probableCueTrigger,
        false
    );

    console.log(
        'Natural playback does not trigger cues: PASS'
    );

    // A recent jump landing at that cue
    // may be presented as a probable trigger,
    // but not a confirmed hardware press.
    const jumped = buildS3PadBank(
        'cue',
        catalogA,
        playbackAt(
            catalogA.trackKey,
            cue8.positionSeconds,
            {
                recentJump: {
                    destinationSeconds:
                        cue8.positionSeconds,
                    ageMs: 80
                }
            }
        )
    );

    assert.equal(
        jumped[3].probableCueTrigger,
        true
    );

    console.log(
        'Probable cue jump matching: PASS'
    );

    const predropA = catalogA.loops.find(
        loop => loop.slot === 6
    );

    assert.ok(predropA !== undefined);

    const loopMiddle =
        (
            predropA.startSeconds +
            predropA.endSeconds
        ) / 2;

    // Simply entering a saved loop region
    // does not imply that the loop is active.
    const inactive = buildS3PadBank(
        'loop',
        catalogA,
        playbackAt(
            catalogA.trackKey,
            loopMiddle
        )
    );

    assert.equal(
        inactive[5].playheadOverlap,
        true
    );

    assert.equal(
        inactive[5].activeLoopMatch,
        false
    );

    // Explicit active-loop information
    // distinguishes a running loop from
    // ordinary playback through its region.
    const active = buildS3PadBank(
        'loop',
        catalogA,
        playbackAt(
            catalogA.trackKey,
            loopMiddle,
            {
                activeLoop: {
                    enabled: true,
                    startSeconds:
                        predropA.startSeconds,
                    endSeconds:
                        predropA.endSeconds
                }
            }
        )
    );

    assert.equal(
        active[5].activeLoopMatch,
        true
    );

    console.log(
        'Saved versus active loop isolation: PASS'
    );

    // Live, Replay, and unknown identities
    // must never receive synthetic pad data.
    for (const key of [
        null,
        '',
        'live-A',
        'replay-A',
        'another-track',
        'synthetic-E'
    ]) {
        assert.equal(
            findS3SyntheticPadCatalog(key),
            null
        );
    }

    for (const deck of decks) {
        assert.equal(
            findS3SyntheticPadCatalog(
                `synthetic-${deck}`
            )?.trackKey,
            `synthetic-${deck}`
        );
    }

    console.log(
        'Synthetic-only track identity: PASS'
    );

    // A stale clock may display saved pad
    // metadata, but must not report current
    // cue or loop activity.
    const stale = buildS3PadBank(
        'loop',
        catalogA,
        playbackAt(
            catalogA.trackKey,
            loopMiddle,
            {
                clockStatus: 'stale',
                activeLoop: {
                    enabled: true,
                    startSeconds:
                        predropA.startSeconds,
                    endSeconds:
                        predropA.endSeconds
                }
            }
        )
    );

    assert.equal(stale[5].saved, true);

    assert.equal(
        stale[5].activeLoopMatch,
        false
    );

    assert.equal(
        stale[5].playheadOverlap,
        false
    );

    console.log(
        'Stale clock protection: PASS'
    );

    // Separate calls must return independent
    // metadata, not shared mutable instances.
    const changed =
        createS3SyntheticPadCatalog('A');

    changed.cues[0].label = 'modified';

    assert.equal(
        createS3SyntheticPadCatalog('A')
            .cues[0].label,
        '64 (I)'
    );

    console.log(
        'Catalog instance independence: PASS'
    );

    console.log();
    console.log(
        'Stage S3-F3C1 synthetic catalog validation: PASS'
    );
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(
            'Stage S3-F3C1 validation FAILED:',
            error
        );

        process.exitCode = 1;
    }
}
