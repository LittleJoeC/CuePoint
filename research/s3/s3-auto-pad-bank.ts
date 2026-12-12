
import * as assert from 'node:assert/strict';

import type {
    S3PadBank,
    S3PadSlot
} from './s3-pad-state';

// Fixed SC Live 4 pad colors.
// Hex values are display approximations.
// Physical controller colors may differ
// slightly depending on screen calibration.
const SLOT_COLORS: Readonly<
    Record<S3PadSlot, string>
> = {
    1: '#facc15', // Yellow
    2: '#fb923c', // Orange
    3: '#a855f7', // Purple
    4: '#ef4444', // Red
    5: '#a3e635', // Lime Green
    6: '#22c55e', // Green
    7: '#38bdf8', // Light Blue
    8: '#3b82f6'  // Blue
};

const UNASSIGNED_COLOR = '#6b7280';

export function getS3PadColor(
    slot: S3PadSlot,
    saved: boolean
): string {
    if (!saved) {
        return UNASSIGNED_COLOR;
    }

    const color = SLOT_COLORS[slot];

    if (color === undefined) {
        throw new Error('Invalid pad slot.');
    }

    return color;
}

export interface S3AutoPadObservation {
    trackKey: string | null;
    clockFresh: boolean;

    // True only if the source actually
    // reports an active loop.
    loopActive: boolean;

    // A unique identifier for a newly
    // identified probable cue trigger.
    // Ordinary playhead overlap must
    // NOT create this event.
    cueTriggerId: string | null;
}

export class StageS3AutoPadBank {
    private bank: S3PadBank = 'cue';

    private trackKey: string | null = null;
    private previousLoopActive = false;

    // Retained across null observations
    // to prevent the same event firing twice.
    private lastCueTriggerId: string | null = null;

    public get selectedBank(): S3PadBank {
        return this.bank;
    }

    public selectManual(bank: S3PadBank): void {
        this.bank = bank;
    }

    public reset(): void {
        this.bank = 'cue';
        this.trackKey = null;
        this.previousLoopActive = false;
        this.lastCueTriggerId = null;
    }

    public observe(
        value: S3AutoPadObservation
    ): S3PadBank {
        // Unloading a track resets the
        // bank and all previous event identity.
        if (value.trackKey === null) {
            this.reset();
            return this.bank;
        }

        // A new song must not inherit the
        // previous song's selected bank.
        if (value.trackKey !== this.trackKey) {
            this.reset();
            this.trackKey = value.trackKey;
        }

        // Unverified or stale clocks must
        // never create new visual events.
        if (!value.clockFresh) {
            this.previousLoopActive = false;

            if (value.cueTriggerId !== null) {
                this.lastCueTriggerId =
                    value.cueTriggerId;
            }

            return this.bank;
        }

        const loopStarted =
            value.loopActive &&
            !this.previousLoopActive;

        const loopEnded =
            !value.loopActive &&
            this.previousLoopActive;

        const newCueTrigger =
            value.cueTriggerId !== null &&
            value.cueTriggerId !==
            this.lastCueTriggerId;

        if (value.cueTriggerId !== null) {
            this.lastCueTriggerId =
                value.cueTriggerId;
        }

        this.previousLoopActive = value.loopActive;

        // An activated loop takes priority
        // over simultaneous cue evidence.
        if (loopStarted) {
            this.bank = 'loop';
        } else if (loopEnded) {
            this.bank = 'cue';
        } else if (
            newCueTrigger &&
            !value.loopActive
        ) {
            this.bank = 'cue';
        }

        return this.bank;
    }
}

// ---------------------------------------------
// Stage S3-F3B1 deterministic validation
// ---------------------------------------------

function observed(
    overrides: Partial<S3AutoPadObservation> = {}
): S3AutoPadObservation {
    return {
        trackKey: 'test-track',
        clockFresh: true,
        loopActive: false,
        cueTriggerId: null,
        ...overrides
    };
}

function main(): void {
    console.log(
        'Stage S3-F3B1 - Automatic Pad Banks'
    );

    console.log(
        '---------------------------------'
    );

    // Verify all eight controller colors.
    assert.deepEqual(
        ([1, 2, 3, 4, 5, 6, 7, 8] as
            S3PadSlot[]).map(slot =>
                getS3PadColor(slot, true)
            ),
        [
            '#facc15',
            '#fb923c',
            '#a855f7',
            '#ef4444',
            '#a3e635',
            '#22c55e',
            '#38bdf8',
            '#3b82f6'
        ]
    );

    assert.equal(
        getS3PadColor(6, false),
        '#6b7280'
    );

    console.log(
        'SC Live 4 slot colors: PASS'
    );

    const bank = new StageS3AutoPadBank();

    assert.equal(bank.selectedBank, 'cue');

    // Natural playhead passage supplies
    // no cue event and cannot change banks.
    bank.observe(observed());

    bank.selectManual('loop');

    assert.equal(
        bank.observe(observed()),
        'loop'
    );

    console.log(
        'Manual bank and natural passage: PASS'
    );

    // A newly detected probable cue trigger
    // returns to the cue bank.
    assert.equal(
        bank.observe(observed({
            cueTriggerId: 'jump-1'
        })),
        'cue'
    );

    // The same event must not trigger again
    // during later dashboard refreshes.
    bank.selectManual('loop');

    assert.equal(
        bank.observe(observed({
            cueTriggerId: 'jump-1'
        })),
        'loop'
    );

    bank.observe(observed());

    assert.equal(
        bank.observe(observed({
            cueTriggerId: 'jump-1'
        })),
        'loop'
    );

    console.log(
        'Cue detection and event deduplication: PASS'
    );

    // A newly activated loop switches banks.
    assert.equal(
        bank.observe(observed({
            loopActive: true
        })),
        'loop'
    );

    // Repeated snapshots of the same active
    // loop do not override a manual selection.
    bank.selectManual('cue');

    assert.equal(
        bank.observe(observed({
            loopActive: true
        })),
        'cue'
    );

    // A cue jump coinciding with an active
    // loop must not steal the loop bank.
    bank.selectManual('loop');

    assert.equal(
        bank.observe(observed({
            loopActive: true,
            cueTriggerId: 'jump-2'
        })),
        'loop'
    );

    console.log(
        'Loop activation and cue priority: PASS'
    );

    // A loop ending returns the interface
    // to its default cue bank.
    assert.equal(
        bank.observe(observed({
            loopActive: false
        })),
        'cue'
    );

    console.log(
        'Automatic return after loop: PASS'
    );

    // A stale clock cannot activate a
    // loop or a cue-trigger highlight.
    bank.reset();

    assert.equal(
        bank.observe(observed({
            clockFresh: false,
            loopActive: true,
            cueTriggerId: 'jump-3'
        })),
        'cue'
    );

    assert.equal(
        bank.observe(observed()),
        'cue'
    );

    console.log(
        'Stale clock isolation: PASS'
    );

    // Switching tracks clears the
    // previous bank selection.
    bank.selectManual('loop');

    assert.equal(
        bank.observe(observed({
            trackKey: 'different-track'
        })),
        'cue'
    );

    bank.selectManual('loop');

    assert.equal(
        bank.observe(observed({
            trackKey: null
        })),
        'cue'
    );

    console.log(
        'Track change and unload reset: PASS'
    );

    // Separate decks must not share
    // their selected bank state.
    const deckA = new StageS3AutoPadBank();
    const deckB = new StageS3AutoPadBank();

    deckA.observe(observed());
    deckB.observe(observed());

    deckA.observe(observed({
        loopActive: true
    }));

    assert.equal(deckA.selectedBank, 'loop');
    assert.equal(deckB.selectedBank, 'cue');

    console.log(
        'Independent deck bank selection: PASS'
    );

    console.log();
    console.log(
        'Stage S3-F3B1 validation: PASS'
    );
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(
            'Stage S3-F3B1 FAILED:',
            error
        );

        process.exitCode = 1;
    }
}
