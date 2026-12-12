
import * as assert from 'node:assert/strict';

import type { S2Deck }
    from '../s2/s2-predictive-clock';

import type {
    S3PadBank,
    S3RecentJump,
    S3ActiveLoop
} from './s3-pad-state';

import {
    buildS3PadBank
} from './s3-pad-state';

import {
    findS3SyntheticPadCatalog
} from './s3-synthetic-pad-catalog';

import {
    StageS3AutoPadBank
} from './s3-auto-pad-bank';

const CUE_TOLERANCE_SECONDS = 0.125;
const LOOP_TOLERANCE_SECONDS = 0.06;

const RECENT_JUMP_MS = 300;
const EVENT_VISIBILITY_MS = 800;

export interface S3SyntheticPadEvent {
    id: string;
    bank: S3PadBank;
}

export interface S3SyntheticPadActivity {
    recentJump: S3RecentJump | null;
    activeLoop: S3ActiveLoop | null;
    padEvent: S3SyntheticPadEvent | null;
}

interface TimedJump {
    destinationSeconds: number;
    occurredAtMs: number;
}

interface LoopBounds {
    startSeconds: number;
    endSeconds: number;
}

interface TimedEvent {
    id: string;
    bank: S3PadBank;
    occurredAtMs: number;
}

interface DeckActivity {
    trackKey: string | null;
    recentJump: TimedJump | null;
    loop: LoopBounds | null;
    event: TimedEvent | null;
}

function validTime(value: number): boolean {
    return Number.isFinite(value) &&
        value >= 0;
}

function validPosition(value: number): boolean {
    return Number.isFinite(value) &&
        value >= 0;
}

function near(
    a: number,
    b: number,
    tolerance: number
): boolean {
    return Math.abs(a - b) <= tolerance;
}

function emptyActivity(): S3SyntheticPadActivity {
    return {
        recentJump: null,
        activeLoop: null,
        padEvent: null
    };
}

export class StageS3SyntheticPadEvents {
    private readonly states =
        new Map<S2Deck, DeckActivity>();

    private nextEventId = 0;

    // Changing tracks always creates an
    // independent, empty activity state.
    private stateFor(
        deck: S2Deck,
        trackKey: string | null
    ): DeckActivity {
        const previous = this.states.get(deck);

        if (
            previous !== undefined &&
            previous.trackKey === trackKey
        ) {
            return previous;
        }

        const fresh: DeckActivity = {
            trackKey,
            recentJump: null,
            loop: null,
            event: null
        };

        this.states.set(deck, fresh);

        return fresh;
    }

    private emit(
        state: DeckActivity,
        bank: S3PadBank,
        nowMs: number
    ): void {
        this.nextEventId++;

        state.event = {
            id: `synthetic-pad-${this.nextEventId}`,
            bank,
            occurredAtMs: nowMs
        };
    }

    // Call only when the source has confirmed
    // a position discontinuity.
    //
    // Ordinary playback overlap must never
    // call this method.
    //
    // A synthetic hot cue also cancels any
    // currently active synthetic loop.
    public recordCueJump(
        deck: S2Deck,
        trackKey: string,
        destinationSeconds: number,
        nowMs: number
    ): void {
        if (
            !validPosition(destinationSeconds) ||
            !validTime(nowMs)
        ) {
            throw new RangeError(
                'Invalid synthetic cue jump.'
            );
        }

        const state = this.stateFor(
            deck,
            trackKey
        );

        const catalog =
            findS3SyntheticPadCatalog(trackKey);

        if (catalog === null) {
            return;
        }

        const hadLoop = state.loop !== null;

        // Match the S2 simulator's policy:
        // hot cues cancel active loops.
        state.loop = null;

        state.recentJump = {
            destinationSeconds,
            occurredAtMs: nowMs
        };

        const matchesSavedCue =
            catalog.cues.some(cue =>
                near(
                    cue.positionSeconds,
                    destinationSeconds,
                    CUE_TOLERANCE_SECONDS
                )
            );

        // A matched cue jump selects CUE.
        // Ending a loop also returns to CUE.
        //
        // An unrelated jump must not be
        // misrepresented as a pad trigger.
        if (matchesSavedCue || hadLoop) {
            this.emit(state, 'cue', nowMs);
        }
    }

    // Call only after the synthetic source
    // successfully activates a loop.
    public recordLoopStarted(
        deck: S2Deck,
        trackKey: string,
        startSeconds: number,
        endSeconds: number,
        nowMs: number
    ): void {
        if (
            !validPosition(startSeconds) ||
            !validPosition(endSeconds) ||
            endSeconds <= startSeconds ||
            !validTime(nowMs)
        ) {
            throw new RangeError(
                'Invalid synthetic loop activation.'
            );
        }

        const state = this.stateFor(
            deck,
            trackKey
        );

        if (
            findS3SyntheticPadCatalog(
                trackKey
            ) === null
        ) {
            return;
        }

        const previous = state.loop;

        // Repeated observations of the same
        // active loop are not new events.
        if (
            previous !== null &&
            near(
                previous.startSeconds,
                startSeconds,
                LOOP_TOLERANCE_SECONDS
            ) &&
            near(
                previous.endSeconds,
                endSeconds,
                LOOP_TOLERANCE_SECONDS
            )
        ) {
            return;
        }

        state.loop = {
            startSeconds,
            endSeconds
        };

        this.emit(state, 'loop', nowMs);
    }

    // Call only when the synthetic source
    // actually disables its active loop.
    public recordLoopEnded(
        deck: S2Deck,
        trackKey: string,
        nowMs: number
    ): void {
        if (!validTime(nowMs)) {
            throw new RangeError(
                'Invalid synthetic loop end time.'
            );
        }

        const state = this.stateFor(
            deck,
            trackKey
        );

        if (state.loop === null) {
            return;
        }

        state.loop = null;

        this.emit(state, 'cue', nowMs);
    }

    // Read a snapshot without generating
    // new activation events.
    //
    // Event identifiers remain stable across
    // repeated reads until they expire.
    public read(
        deck: S2Deck,
        trackKey: string | null,
        clockFresh: boolean,
        nowMs: number
    ): S3SyntheticPadActivity {
        if (!validTime(nowMs)) {
            throw new RangeError(
                'Invalid activity read time.'
            );
        }

        const state = this.stateFor(
            deck,
            trackKey
        );

        if (
            trackKey === null ||
            findS3SyntheticPadCatalog(
                trackKey
            ) === null
        ) {
            return emptyActivity();
        }

        // Do not present a transient event
        // as current while the clock is stale.
        //
        // Clear transient history so it
        // cannot reappear after recovery.
        if (!clockFresh) {
            state.recentJump = null;
            state.event = null;

            return emptyActivity();
        }

        let recentJump: S3RecentJump | null =
            null;

        if (state.recentJump !== null) {
            const ageMs =
                nowMs -
                state.recentJump.occurredAtMs;

            if (
                ageMs >= 0 &&
                ageMs <= RECENT_JUMP_MS
            ) {
                recentJump = {
                    destinationSeconds:
                        state.recentJump
                            .destinationSeconds,
                    ageMs
                };
            }
        }

        const activeLoop: S3ActiveLoop | null =
            state.loop === null
                ? null
                : {
                    enabled: true,
                    startSeconds:
                        state.loop.startSeconds,
                    endSeconds:
                        state.loop.endSeconds
                };

        let padEvent: S3SyntheticPadEvent | null =
            null;

        if (state.event !== null) {
            const eventAge =
                nowMs -
                state.event.occurredAtMs;

            if (
                eventAge >= 0 &&
                eventAge <= EVENT_VISIBILITY_MS
            ) {
                padEvent = {
                    id: state.event.id,
                    bank: state.event.bank
                };
            }
        }

        return {
            recentJump,
            activeLoop,
            padEvent
        };
    }

    // Called on source shutdown or
    // replacement to discard old activity.
    public clear(): void {
        this.states.clear();
    }
}

// ---------------------------------------------
// Stage S3-F3C3A deterministic validation
// ---------------------------------------------

function main(): void {
    console.log(
        'Stage S3-F3C3A - Synthetic Pad Events'
    );

    console.log(
        '----------------------------------'
    );

    const tracker =
        new StageS3SyntheticPadEvents();

    const catalog =
        findS3SyntheticPadCatalog(
            'synthetic-A'
        );

    assert.ok(catalog !== null);

    const cue = catalog.cues[0];

    // Merely observing a playhead over
    // a saved cue produces no event.
    const natural = tracker.read(
        'A',
        'synthetic-A',
        true,
        0
    );

    assert.equal(natural.padEvent, null);
    assert.equal(natural.recentJump, null);

    const naturalBank = buildS3PadBank(
        'cue',
        catalog,
        {
            trackKey: 'synthetic-A',
            clockStatus: 'fresh',
            positionSeconds:
                cue.positionSeconds,
            recentJump: natural.recentJump,
            activeLoop: natural.activeLoop
        }
    );

    assert.equal(
        naturalBank[0].playheadOverlap,
        true
    );

    assert.equal(
        naturalBank[0].probableCueTrigger,
        false
    );

    console.log(
        'Natural playback isolation: PASS'
    );

    // A confirmed jump to a saved cue
    // produces a probable cue event.
    tracker.recordCueJump(
        'A',
        'synthetic-A',
        cue.positionSeconds,
        1000
    );

    const jumped = tracker.read(
        'A',
        'synthetic-A',
        true,
        1080
    );

    assert.equal(
        jumped.recentJump?.ageMs,
        80
    );

    assert.equal(
        jumped.padEvent?.bank,
        'cue'
    );

    assert.ok(
        jumped.padEvent?.id !== undefined
    );

    console.log(
        'Saved cue jump recognition: PASS'
    );

    // Polling the same event again must
    // return its original identity.
    const sameEvent = tracker.read(
        'A',
        'synthetic-A',
        true,
        1100
    );

    assert.equal(
        sameEvent.padEvent?.id,
        jumped.padEvent?.id
    );

    console.log(
        'Event identity stability: PASS'
    );

    const expiredJump = tracker.read(
        'A',
        'synthetic-A',
        true,
        1301
    );

    assert.equal(
        expiredJump.recentJump,
        null
    );

    const expiredEvent = tracker.read(
        'A',
        'synthetic-A',
        true,
        1801
    );

    assert.equal(
        expiredEvent.padEvent,
        null
    );

    console.log(
        'Temporary event expiration: PASS'
    );

    // An unrelated jump may be a seek
    // or other transport discontinuity.
    // It must not trigger a saved pad.
    tracker.recordCueJump(
        'B',
        'synthetic-B',
        5,
        2000
    );

    const unrelated = tracker.read(
        'B',
        'synthetic-B',
        true,
        2010
    );

    assert.equal(
        unrelated.padEvent,
        null
    );

    console.log(
        'Unmatched jump isolation: PASS'
    );

    // Activate Deck A's saved pre-drop
    // Loop 6 and verify the model.
    const loop6 = catalog.loops.find(
        loop => loop.slot === 6
    );

    assert.ok(loop6 !== undefined);

    tracker.recordLoopStarted(
        'A',
        'synthetic-A',
        loop6.startSeconds,
        loop6.endSeconds,
        3000
    );

    const loopStarted = tracker.read(
        'A',
        'synthetic-A',
        true,
        3010
    );

    assert.equal(
        loopStarted.padEvent?.bank,
        'loop'
    );

    assert.equal(
        loopStarted.activeLoop?.enabled,
        true
    );

    const loopMiddle =
        (
            loop6.startSeconds +
            loop6.endSeconds
        ) / 2;

    const loopBank = buildS3PadBank(
        'loop',
        catalog,
        {
            trackKey: 'synthetic-A',
            clockStatus: 'fresh',
            positionSeconds: loopMiddle,
            recentJump: null,
            activeLoop:
                loopStarted.activeLoop
        }
    );

    assert.equal(
        loopBank[5].activeLoopMatch,
        true
    );

    console.log(
        'Loop 6 activation matching: PASS'
    );

    // The same active loop must not
    // produce a second bank event.
    const firstLoopId =
        loopStarted.padEvent?.id;

    tracker.recordLoopStarted(
        'A',
        'synthetic-A',
        loop6.startSeconds,
        loop6.endSeconds,
        3050
    );

    assert.equal(
        tracker.read(
            'A',
            'synthetic-A',
            true,
            3060
        ).padEvent?.id,
        firstLoopId
    );

    console.log(
        'Repeated loop event suppression: PASS'
    );

    // Verify compatibility with the
    // established auto-bank state machine.
    const autoBank =
        new StageS3AutoPadBank();

    autoBank.observe({
        trackKey: 'synthetic-A',
        clockFresh: true,
        loopActive: false,
        cueTriggerId: null
    });

    assert.equal(
        autoBank.observe({
            trackKey: 'synthetic-A',
            clockFresh: true,
            loopActive: true,
            cueTriggerId: null
        }),
        'loop'
    );

    autoBank.selectManual('cue');

    assert.equal(
        autoBank.observe({
            trackKey: 'synthetic-A',
            clockFresh: true,
            loopActive: true,
            cueTriggerId: null
        }),
        'cue'
    );

    console.log(
        'Automatic bank and manual override: PASS'
    );

    // Ending the loop returns to the
    // cue bank with a new event ID.
    tracker.recordLoopEnded(
        'A',
        'synthetic-A',
        4000
    );

    const loopEnded = tracker.read(
        'A',
        'synthetic-A',
        true,
        4010
    );

    assert.equal(
        loopEnded.activeLoop,
        null
    );

    assert.equal(
        loopEnded.padEvent?.bank,
        'cue'
    );

    assert.notEqual(
        loopEnded.padEvent?.id,
        firstLoopId
    );

    console.log(
        'Automatic return after loop: PASS'
    );

    // An end notification without an
    // active loop cannot create an event.
    const endId =
        loopEnded.padEvent?.id;

    tracker.recordLoopEnded(
        'A',
        'synthetic-A',
        4050
    );

    assert.equal(
        tracker.read(
            'A',
            'synthetic-A',
            true,
            4060
        ).padEvent?.id,
        endId
    );

    console.log(
        'Duplicate loop end suppression: PASS'
    );

    // The other decks remain independent.
    assert.equal(
        tracker.read(
            'C',
            'synthetic-C',
            true,
            4070
        ).padEvent,
        null
    );

    console.log(
        'Four-deck state independence: PASS'
    );

    // Switching tracks discards events
    // and any previous active loop.
    tracker.recordLoopStarted(
        'A',
        'synthetic-A',
        loop6.startSeconds,
        loop6.endSeconds,
        5000
    );

    const changed = tracker.read(
        'A',
        'synthetic-B',
        true,
        5010
    );

    assert.equal(changed.padEvent, null);
    assert.equal(changed.activeLoop, null);

    console.log(
        'Track change reset: PASS'
    );

    // Stale clocks cannot retain transient
    // cue events through recovery.
    tracker.recordCueJump(
        'A',
        'synthetic-A',
        cue.positionSeconds,
        6000
    );

    const stale = tracker.read(
        'A',
        'synthetic-A',
        false,
        6010
    );

    assert.equal(stale.padEvent, null);
    assert.equal(stale.recentJump, null);
    assert.equal(stale.activeLoop, null);

    const recovered = tracker.read(
        'A',
        'synthetic-A',
        true,
        6020
    );

    assert.equal(recovered.padEvent, null);
    assert.equal(recovered.recentJump, null);

    console.log(
        'Stale clock event protection: PASS'
    );

    // Invalid timestamps and loop bounds
    // must never create valid events.
    assert.throws(
        () => tracker.recordCueJump(
            'A',
            'synthetic-A',
            -1,
            7000
        ),
        RangeError
    );

    assert.throws(
        () => tracker.recordLoopStarted(
            'A',
            'synthetic-A',
            20,
            10,
            7000
        ),
        RangeError
    );

    assert.throws(
        () => tracker.read(
            'A',
            'synthetic-A',
            true,
            Number.NaN
        ),
        RangeError
    );

    console.log(
        'Invalid activity rejection: PASS'
    );

    tracker.clear();

    const cleared = tracker.read(
        'A',
        'synthetic-A',
        true,
        8000
    );

    assert.equal(cleared.padEvent, null);
    assert.equal(cleared.activeLoop, null);
    assert.equal(cleared.recentJump, null);

    console.log(
        'Session activity cleanup: PASS'
    );

    console.log();
    console.log(
        'Stage S3-F3C3A synthetic event validation: PASS'
    );
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(
            'Stage S3-F3C3A validation FAILED:',
            error
        );

        process.exitCode = 1;
    }
}
