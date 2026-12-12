
import * as assert from 'node:assert/strict';

import { StageS3SourceController }
    from './s3-source-controller';

import { StageS3SourceManager }
    from './s3-source-manager';

import { StageS3SyntheticAdapter }
    from './s3-synthetic-adapter';

import { StageS3DashboardStateReader }
    from './s3-dashboard-state';

import { StageS3SyntheticPadRuntime }
    from './s3-synthetic-pad-runtime';

import { buildS3PadBank }
    from './s3-pad-state';

import { findS3SyntheticPadCatalog }
    from './s3-synthetic-pad-catalog';

import type {
    S3DashboardDeck,
    S3DashboardState
} from './s3-dashboard-state';

import type {
    S3PadPlayback,
    S3PadState
} from './s3-pad-state';

import type {
    S3SyntheticPadActivity
} from './s3-synthetic-pad-events';

// Keep pad presentation separate from
// the existing clock and mixer reader.

export interface S3DashboardPadBanks {
    cue: S3PadState[];
    loop: S3PadState[];
}

export interface S3DashboardPadDeck
    extends S3DashboardDeck {

    padBanks: S3DashboardPadBanks | null;

    // A unique synthetic event for the
    // browser's automatic bank selection.
    // Null means no current event.
    padEvent: S3SyntheticPadActivity['padEvent'];
}

export interface S3DashboardPadState
    extends Omit<S3DashboardState, 'decks'> {

    decks: S3DashboardPadDeck[];
}

// The activity reader is optional.
//
// Existing callers can continue displaying
// saved pads without any event integration.
export type S3PadActivityReader = (
    deck: S3DashboardDeck
) => S3SyntheticPadActivity;

const EMPTY_ACTIVITY: S3SyntheticPadActivity = {
    recentJump: null,
    activeLoop: null,
    padEvent: null
};

// Decorate a previously generated dashboard
// snapshot without modifying the original.
//
// Only matching synthetic tracks may receive
// synthetic catalogs and events.
export function addS3SyntheticPadBanks(
    state: S3DashboardState,
    readActivity?: S3PadActivityReader
): S3DashboardPadState {

    const syntheticReady =
        state.mode === 'synthetic' &&
        state.sourceStatus === 'ready';

    const mappedDecks: S3DashboardPadDeck[] =
        state.decks.map(deck => {

            // Never attach one deck's catalog
            // to another deck by accident.
            const trackMatchesDeck =
                deck.trackKey ===
                `synthetic-${deck.deck}`;

            const catalog =
                syntheticReady && trackMatchesDeck
                    ? findS3SyntheticPadCatalog(
                        deck.trackKey
                    )
                    : null;

            if (catalog === null) {
                return {
                    ...deck,
                    padBanks: null,
                    padEvent: null
                };
            }

            const clockFresh =
                deck.clockStatus === 'fresh';

            // Invoke the activity reader even
            // when the clock is stale, allowing
            // the runtime to discard temporary
            // events during source interruptions.
            const activity =
                readActivity?.(deck) ??
                EMPTY_ACTIVITY;

            // The decorator independently
            // protects against any activity
            // reader returning stale evidence.
            const playback: S3PadPlayback = {
                trackKey: deck.trackKey,
                clockStatus: deck.clockStatus,
                positionSeconds:
                    deck.positionSeconds,

                recentJump: clockFresh
                    ? activity.recentJump
                    : null,

                activeLoop: clockFresh
                    ? activity.activeLoop
                    : null
            };

            return {
                ...deck,

                padBanks: {
                    cue: buildS3PadBank(
                        'cue',
                        catalog,
                        playback
                    ),

                    loop: buildS3PadBank(
                        'loop',
                        catalog,
                        playback
                    )
                },

                padEvent: clockFresh
                    ? activity.padEvent
                    : null
            };
        });

    return {
        ...state,
        decks: mappedDecks
    };
}

// ---------------------------------------------
// Stage S3-F3C2 / F3C3C validation
// ---------------------------------------------

async function main(): Promise<void> {
    console.log(
        'Stage S3-F3C3C - Dashboard Pad Events'
    );

    console.log(
        '----------------------------------'
    );

    const controller =
        new StageS3SourceController();

    const manager =
        new StageS3SourceManager(
            controller
        );

    const reader =
        new StageS3DashboardStateReader(
            controller,
            manager
        );

    const initial =
        addS3SyntheticPadBanks(
            reader.read()
        );

    assert.equal(initial.mode, null);

    assert.ok(
        initial.decks.every(
            deck =>
                deck.padBanks === null &&
                deck.padEvent === null
        )
    );

    console.log(
        'Uninitialized catalog isolation: PASS'
    );

    assert.equal(
        await manager.select('synthetic'),
        true
    );

    const adapter =
        manager.activeAdapter;

    assert.ok(
        adapter instanceof StageS3SyntheticAdapter
    );

    assert.equal(adapter.tick(), true);

    const original = reader.read();

    const mapped =
        addS3SyntheticPadBanks(original);

    assert.equal(mapped.mode, 'synthetic');
    assert.equal(mapped.decks.length, 4);

    assert.equal(
        mapped.crossfaderPosition,
        original.crossfaderPosition
    );

    for (let index = 0; index < 4; index++) {
        const before = original.decks[index];
        const after = mapped.decks[index];

        assert.equal(after.deck, before.deck);

        assert.equal(
            after.positionSeconds,
            before.positionSeconds
        );

        assert.equal(
            after.faderPosition,
            before.faderPosition
        );

        assert.equal(
            after.trackKey,
            before.trackKey
        );
    }

    console.log(
        'Existing dashboard state preserved: PASS'
    );

    for (const deck of mapped.decks) {
        assert.ok(deck.padBanks !== null);

        assert.equal(deck.padBanks.cue.length, 8);
        assert.equal(deck.padBanks.loop.length, 8);

        assert.deepEqual(
            deck.padBanks.cue
                .filter(pad => pad.saved)
                .map(pad => pad.slot),
            [1, 2, 3, 4]
        );

        assert.deepEqual(
            deck.padBanks.loop
                .filter(pad => pad.saved)
                .map(pad => pad.slot),
            [2, 6]
        );
    }

    console.log(
        'Four-deck pad bank mapping: PASS'
    );

    const deckA = mapped.decks[0];

    assert.ok(deckA.padBanks !== null);

    assert.deepEqual(
        deckA.padBanks.cue
            .slice(0, 4)
            .map(pad => pad.label),
        ['64 (I)', '32', '16', '8']
    );

    assert.equal(
        deckA.padBanks.loop[1].label,
        'V'
    );

    assert.equal(
        deckA.padBanks.loop[5].label,
        '8'
    );

    assert.equal(
        deckA.padBanks.loop[5].colorHex,
        '#22c55e'
    );

    console.log(
        'Cue/loop labels and colors: PASS'
    );

    // Without an activity reader, no
    // activation can be fabricated.
    for (const deck of mapped.decks) {
        assert.ok(deck.padBanks !== null);
        assert.equal(deck.padEvent, null);

        assert.ok(
            deck.padBanks.cue.every(
                pad => !pad.probableCueTrigger
            )
        );

        assert.ok(
            deck.padBanks.loop.every(
                pad => !pad.activeLoopMatch
            )
        );
    }

    console.log(
        'No fabricated pad activation: PASS'
    );

    assert.equal(
        Object.prototype.hasOwnProperty.call(
            original.decks[0],
            'padBanks'
        ),
        false
    );

    assert.equal(
        Object.prototype.hasOwnProperty.call(
            original.decks[0],
            'padEvent'
        ),
        false
    );

    console.log(
        'Original state remains unchanged: PASS'
    );

    const catalogA =
        findS3SyntheticPadCatalog(
            'synthetic-A'
        );

    assert.ok(catalogA !== null);

    const cuePosition =
        catalogA.cues[0].positionSeconds;

    // The old no-activity behavior remains
    // valid even after a source position jump.
    assert.equal(
        adapter.hotCue('A', cuePosition),
        true
    );

    assert.equal(adapter.tick(), true);

    const afterSeek =
        addS3SyntheticPadBanks(
            reader.read()
        );

    const seekBanks =
        afterSeek.decks[0].padBanks;

    assert.ok(seekBanks !== null);

    assert.equal(
        seekBanks.cue[0].playheadOverlap,
        true
    );

    assert.equal(
        seekBanks.cue[0].probableCueTrigger,
        false
    );

    console.log(
        'Playhead highlighting without false events: PASS'
    );

    const unknownTrack =
        addS3SyntheticPadBanks({
            ...original,

            decks: original.decks.map(
                (deck, index) =>
                    index === 0
                        ? {
                            ...deck,
                            trackKey: 'unknown-track'
                        }
                        : deck
            )
        });

    assert.equal(
        unknownTrack.decks[0].padBanks,
        null
    );

    assert.ok(
        unknownTrack.decks[1].padBanks !== null
    );

    console.log(
        'Track identity isolation: PASS'
    );

    const liveSnapshot =
        addS3SyntheticPadBanks({
            ...original,
            mode: 'live'
        });

    assert.ok(
        liveSnapshot.decks.every(
            deck =>
                deck.padBanks === null &&
                deck.padEvent === null
        )
    );

    console.log(
        'Live source isolation: PASS'
    );

    const disconnectedSnapshot =
        addS3SyntheticPadBanks({
            ...original,
            sourceStatus: 'disconnected'
        });

    assert.ok(
        disconnectedSnapshot.decks.every(
            deck =>
                deck.padBanks === null &&
                deck.padEvent === null
        )
    );

    console.log(
        'Disconnected source isolation: PASS'
    );

    const serialized = JSON.parse(
        JSON.stringify(mapped)
    ) as S3DashboardPadState;

    assert.equal(
        serialized.decks[0]
            .padBanks?.cue[0].label,
        '64 (I)'
    );

    assert.equal(
        serialized.decks[0]
            .padBanks?.loop[5].label,
        '8'
    );

    assert.equal(
        serialized.decks[0].padEvent,
        null
    );

    console.log(
        'Browser JSON contract: PASS'
    );

    // -----------------------------------------
    // New synthetic runtime integration tests
    // -----------------------------------------

    const runtime =
        new StageS3SyntheticPadRuntime(
            adapter
        );

    // Use the same data flow the server
    // will eventually call on /api/state.
    const readWithEvents = () =>
        addS3SyntheticPadBanks(
            reader.read(),
            deck => runtime.read(
                deck.deck,
                deck.trackKey,
                deck.clockStatus === 'fresh'
            )
        );

    // Natural advancement must not generate
    // synthetic cue or loop events.
    assert.equal(runtime.tick(), true);

    const natural = readWithEvents();

    assert.ok(
        natural.decks.every(
            deck => deck.padEvent === null
        )
    );

    console.log(
        'Natural playback event isolation: PASS'
    );

    // Jump to a different saved cue so
    // the predictive clock recognizes an
    // actual discontinuity.
    const targetCue = catalogA.cues[3];

    assert.equal(
        runtime.hotCue(
            'A',
            targetCue.positionSeconds
        ),
        true
    );

    assert.equal(runtime.tick(), true);

    const jumped = readWithEvents();

    const jumpedA = jumped.decks[0];

    assert.equal(
        jumpedA.padEvent?.bank,
        'cue'
    );

    assert.ok(
        jumpedA.padEvent?.id !== undefined
    );

    assert.equal(
        jumpedA.padBanks
            ?.cue[3].probableCueTrigger,
        true
    );

    assert.equal(
        jumped.decks[1].padEvent,
        null
    );

    console.log(
        'Confirmed cue event reaches dashboard: PASS'
    );

    // Polling the same state twice must
    // retain one event ID.
    const repeated = readWithEvents();

    assert.equal(
        repeated.decks[0].padEvent?.id,
        jumpedA.padEvent?.id
    );

    console.log(
        'Browser event deduplication contract: PASS'
    );

    // Activate the real synthetic Loop 6.
    const loop6 = catalogA.loops.find(
        loop => loop.slot === 6
    );

    assert.ok(loop6 !== undefined);

    assert.equal(
        runtime.hotCue(
            'A',
            loop6.startSeconds
        ),
        true
    );

    assert.equal(
        runtime.enableLoop(
            'A',
            loop6.startSeconds,
            loop6.endSeconds
        ),
        true
    );

    assert.equal(runtime.tick(), true);

    const looping = readWithEvents();

    assert.equal(
        looping.decks[0].padEvent?.bank,
        'loop'
    );

    assert.equal(
        looping.decks[0].padBanks
            ?.loop[5].activeLoopMatch,
        true
    );

    assert.equal(
        looping.decks[1].padEvent,
        null
    );

    console.log(
        'Loop 6 activation reaches dashboard: PASS'
    );

    // Stopping the real loop must produce
    // a new event selecting the CUE bank.
    const loopEventId =
        looping.decks[0].padEvent?.id;

    assert.equal(
        runtime.disableLoop('A'),
        true
    );

    assert.equal(runtime.tick(), true);

    const ended = readWithEvents();

    assert.equal(
        ended.decks[0].padEvent?.bank,
        'cue'
    );

    assert.notEqual(
        ended.decks[0].padEvent?.id,
        loopEventId
    );

    assert.equal(
        ended.decks[0].padBanks
            ?.loop[5].activeLoopMatch,
        false
    );

    console.log(
        'Loop end switches back to CUE: PASS'
    );

    // A stale clock must suppress events
    // even if an activity reader accidentally
    // supplies a recent event.
    const staleState =
        addS3SyntheticPadBanks(
            {
                ...reader.read(),
                decks: reader.read().decks.map(
                    (deck, index) =>
                        index === 0
                            ? {
                                ...deck,
                                clockStatus:
                                    'stale' as const,
                                positionSeconds: null
                            }
                            : deck
                )
            },
            () => ({
                recentJump: {
                    destinationSeconds:
                        targetCue.positionSeconds,
                    ageMs: 0
                },
                activeLoop: {
                    enabled: true,
                    startSeconds:
                        loop6.startSeconds,
                    endSeconds:
                        loop6.endSeconds
                },
                padEvent: {
                    id: 'untrusted-event',
                    bank: 'loop'
                }
            })
        );

    assert.equal(
        staleState.decks[0].padEvent,
        null
    );

    assert.equal(
        staleState.decks[0].padBanks
            ?.cue[3].probableCueTrigger,
        false
    );

    assert.equal(
        staleState.decks[0].padBanks
            ?.loop[5].activeLoopMatch,
        false
    );

    console.log(
        'Stale event suppression: PASS'
    );

    // JSON serialization preserves the
    // bank-switch event for the browser.
    const eventJson = JSON.parse(
        JSON.stringify(looping)
    ) as S3DashboardPadState;

    assert.equal(
        eventJson.decks[0].padEvent?.bank,
        'loop'
    );

    assert.equal(
        eventJson.decks[0].padBanks
            ?.loop[5].activeLoopMatch,
        true
    );

    console.log(
        'Event JSON serialization: PASS'
    );

    await manager.shutdown();

    const stopped =
        addS3SyntheticPadBanks(
            reader.read(),
            deck => runtime.read(
                deck.deck,
                deck.trackKey,
                deck.clockStatus === 'fresh'
            )
        );

    assert.equal(stopped.mode, null);

    assert.ok(
        stopped.decks.every(
            deck =>
                deck.padBanks === null &&
                deck.padEvent === null
        )
    );

    console.log(
        'Shutdown clears pad data: PASS'
    );

    console.log();
    console.log(
        'Stage S3-F3C3C dashboard validation: PASS'
    );
}

if (require.main === module) {
    void main().catch(error => {
        console.error(
            'Stage S3-F3C3C FAILED:',
            error
        );

        process.exitCode = 1;
    });
}
