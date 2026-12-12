
import * as assert from 'node:assert/strict';

import type { S2Deck }
    from '../s2/s2-predictive-clock';

import { StageS3SourceController }
    from './s3-source-controller';

import { StageS3SyntheticAdapter }
    from './s3-synthetic-adapter';

import { StageS3SyntheticPadEvents }
    from './s3-synthetic-pad-events';

import { findS3SyntheticPadCatalog }
    from './s3-synthetic-pad-catalog';

import { buildS3PadBank }
    from './s3-pad-state';

import type { S3SyntheticPadActivity }
    from './s3-synthetic-pad-events';

type PendingAction =
    | {
        kind: 'cue';
        deck: S2Deck;
        destinationSeconds: number;
    }
    | {
        kind: 'loopStart';
        deck: S2Deck;
        startSeconds: number;
        endSeconds: number;
    }
    | {
        kind: 'loopEnd';
        deck: S2Deck;
    };

// Coordinates explicit synthetic actions
// with the existing predictive clock.
//
// No real hardware access or browser
// commands are introduced here.
export class StageS3SyntheticPadRuntime {
    private readonly events =
        new StageS3SyntheticPadEvents();

    private readonly pending: PendingAction[] = [];

    public constructor(
        private readonly synthetic:
            StageS3SyntheticAdapter
    ) {
    }

    private get nowMs(): number {
        return Number(
            this.synthetic.timeNs / 1_000_000n
        );
    }

    // Request an actual simulator hot cue.
    //
    // The probable cue event is deferred
    // until the next accepted clock update.
    public hotCue(
        deck: S2Deck,
        destinationSeconds: number
    ): boolean {
        if (
            !this.synthetic.hotCue(
                deck,
                destinationSeconds
            )
        ) {
            return false;
        }

        this.pending.push({
            kind: 'cue',
            deck,
            destinationSeconds
        });

        return true;
    }

    // Enable a real loop in the S2 simulator.
    //
    // The simulator validates that its
    // playhead is inside the loop region.
    public enableLoop(
        deck: S2Deck,
        startSeconds: number,
        endSeconds: number
    ): boolean {
        if (
            !this.synthetic.enableLoop(
                deck,
                startSeconds,
                endSeconds
            )
        ) {
            return false;
        }

        this.pending.push({
            kind: 'loopStart',
            deck,
            startSeconds,
            endSeconds
        });

        return true;
    }

    // Disable the actual simulator loop.
    public disableLoop(
        deck: S2Deck
    ): boolean {
        if (!this.synthetic.disableLoop(deck)) {
            return false;
        }

        this.pending.push({
            kind: 'loopEnd',
            deck
        });

        return true;
    }

    // Advance the simulator first, then
    // reconcile successful explicit actions
    // against its accepted clock updates.
    public tick(
        milliseconds = 35
    ): boolean {
        if (!this.synthetic.tick(milliseconds)) {
            this.clear();
            return false;
        }

        const nowMs = this.nowMs;

        // Preserve command order. For example,
        // a cue jump followed by loop activation
        // must finish with the LOOP event.
        for (const action of this.pending) {
            const trackKey =
                `synthetic-${action.deck}`;

            if (action.kind === 'cue') {
                if (
                    this.synthetic.lastUpdate(
                        action.deck
                    ) === 'jump'
                ) {
                    this.events.recordCueJump(
                        action.deck,
                        trackKey,
                        action.destinationSeconds,
                        nowMs
                    );
                } else {
                    // A hot cue still cancels
                    // the simulator's active
                    // loop, even when the jump
                    // is too small to classify
                    // as a discontinuity.
                    this.events.recordLoopEnded(
                        action.deck,
                        trackKey,
                        nowMs
                    );
                }
            } else if (
                action.kind === 'loopStart'
            ) {
                this.events.recordLoopStarted(
                    action.deck,
                    trackKey,
                    action.startSeconds,
                    action.endSeconds,
                    nowMs
                );
            } else {
                this.events.recordLoopEnded(
                    action.deck,
                    trackKey,
                    nowMs
                );
            }
        }

        this.pending.length = 0;

        return true;
    }

    // Read the current pad activity using
    // the same virtual clock as the simulator.
    //
    // The caller supplies the current clock
    // freshness from the dashboard reader.
    public read(
        deck: S2Deck,
        trackKey: string | null,
        clockFresh: boolean
    ): S3SyntheticPadActivity {
        if (!this.synthetic.active) {
            this.clear();

            return {
                recentJump: null,
                activeLoop: null,
                padEvent: null
            };
        }

        // Never associate Deck A's synthetic
        // events with another deck or an
        // unrelated track identity.
        const safeTrackKey =
            trackKey === `synthetic-${deck}`
                ? trackKey
                : null;

        return this.events.read(
            deck,
            safeTrackKey,
            clockFresh,
            this.nowMs
        );
    }

    public clear(): void {
        this.pending.length = 0;
        this.events.clear();
    }
}

// ---------------------------------------------
// Stage S3-F3C3B validation
// ---------------------------------------------

function main(): void {
    console.log(
        'Stage S3-F3C3B - Synthetic Pad Runtime'
    );

    console.log(
        '----------------------------------'
    );

    const controller =
        new StageS3SourceController();

    const synthetic =
        new StageS3SyntheticAdapter(
            controller
        );

    const runtime =
        new StageS3SyntheticPadRuntime(
            synthetic
        );

    assert.equal(runtime.tick(), true);

    const catalog =
        findS3SyntheticPadCatalog(
            'synthetic-A'
        );

    assert.ok(catalog !== null);

    const cue = catalog.cues[0];

    // Normal playback produces no
    // synthetic pad activation.
    const natural = runtime.read(
        'A',
        'synthetic-A',
        true
    );

    assert.equal(natural.padEvent, null);
    assert.equal(natural.recentJump, null);
    assert.equal(natural.activeLoop, null);

    console.log(
        'Natural playback isolation: PASS'
    );

    // Command a real synthetic hot cue.
    assert.equal(
        runtime.hotCue(
            'A',
            cue.positionSeconds
        ),
        true
    );

    // The runtime must not report the
    // jump before the clock processes it.
    assert.equal(
        runtime.read(
            'A',
            'synthetic-A',
            true
        ).padEvent,
        null
    );

    assert.equal(runtime.tick(), true);

    assert.equal(
        synthetic.lastUpdate('A'),
        'jump'
    );

    const jumped = runtime.read(
        'A',
        'synthetic-A',
        true
    );

    assert.equal(
        jumped.padEvent?.bank,
        'cue'
    );

    assert.equal(
        jumped.recentJump
            ?.destinationSeconds,
        cue.positionSeconds
    );

    console.log(
        'Confirmed synthetic cue jump: PASS'
    );

    // Repeated reads must not generate
    // duplicate cue events.
    const originalId =
        jumped.padEvent?.id;

    assert.equal(
        runtime.read(
            'A',
            'synthetic-A',
            true
        ).padEvent?.id,
        originalId
    );

    console.log(
        'Stable event identity: PASS'
    );

    // The existing pad-state contract
    // must recognize the matching jump.
    const position =
        controller.predict(
            'A',
            synthetic.timeNs
        ).positionSeconds;

    assert.ok(position !== null);

    const cueBank = buildS3PadBank(
        'cue',
        catalog,
        {
            trackKey: 'synthetic-A',
            clockStatus: 'fresh',
            positionSeconds: position,
            recentJump: jumped.recentJump,
            activeLoop: jumped.activeLoop
        }
    );

    assert.equal(
        cueBank[0].probableCueTrigger,
        true
    );

    console.log(
        'Cue highlight integration: PASS'
    );

    // Advance beyond the transient cue
    // event's visibility window.
    assert.equal(runtime.tick(1000), true);

    assert.equal(
        runtime.read(
            'A',
            'synthetic-A',
            true
        ).padEvent,
        null
    );

    console.log(
        'Transient cue event expiration: PASS'
    );

    // Begin the saved pre-drop Loop 6.
    //
    // First move the real simulator's
    // playhead into the loop region.
    const loop6 = catalog.loops.find(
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

    // No new event until observation.
    assert.equal(runtime.tick(), true);

    const looping = runtime.read(
        'A',
        'synthetic-A',
        true
    );

    assert.equal(
        looping.padEvent?.bank,
        'loop'
    );

    assert.equal(
        looping.activeLoop?.enabled,
        true
    );

    const loopPosition =
        controller.predict(
            'A',
            synthetic.timeNs
        ).positionSeconds;

    assert.ok(loopPosition !== null);

    const loopBank = buildS3PadBank(
        'loop',
        catalog,
        {
            trackKey: 'synthetic-A',
            clockStatus: 'fresh',
            positionSeconds: loopPosition,
            recentJump: looping.recentJump,
            activeLoop: looping.activeLoop
        }
    );

    assert.equal(
        loopBank[5].activeLoopMatch,
        true
    );

    console.log(
        'Real simulator Loop 6 activation: PASS'
    );

    // Activating the same loop again
    // cannot create a second event.
    const loopId =
        looping.padEvent?.id;

    assert.equal(
        runtime.enableLoop(
            'A',
            loop6.startSeconds,
            loop6.endSeconds
        ),
        true
    );

    assert.equal(runtime.tick(), true);

    assert.equal(
        runtime.read(
            'A',
            'synthetic-A',
            true
        ).padEvent?.id,
        loopId
    );

    console.log(
        'Duplicate loop activation suppression: PASS'
    );

    // End the actual simulator loop.
    assert.equal(
        runtime.disableLoop('A'),
        true
    );

    assert.equal(runtime.tick(), true);

    const ended = runtime.read(
        'A',
        'synthetic-A',
        true
    );

    assert.equal(
        ended.padEvent?.bank,
        'cue'
    );

    assert.equal(
        ended.activeLoop,
        null
    );

    console.log(
        'Loop deactivation event: PASS'
    );

    // Other decks must not inherit
    // Deck A's pad events.
    assert.equal(
        runtime.read(
            'B',
            'synthetic-B',
            true
        ).padEvent,
        null
    );

    console.log(
        'Independent deck activity: PASS'
    );

    // An unrelated track identity must
    // not receive synthetic Deck A data.
    const wrongTrack = runtime.read(
        'A',
        'unrelated-track',
        true
    );

    assert.equal(wrongTrack.padEvent, null);
    assert.equal(wrongTrack.activeLoop, null);

    console.log(
        'Track identity protection: PASS'
    );

    // Source replacement invalidates
    // pending commands and old events.
    controller.selectMode('replay');

    assert.equal(
        runtime.hotCue(
            'A',
            cue.positionSeconds
        ),
        false
    );

    assert.equal(
        runtime.enableLoop(
            'A',
            loop6.startSeconds,
            loop6.endSeconds
        ),
        false
    );

    assert.equal(
        runtime.disableLoop('A'),
        false
    );

    assert.equal(runtime.tick(), false);

    const invalidated = runtime.read(
        'A',
        'synthetic-A',
        true
    );

    assert.equal(
        invalidated.padEvent,
        null
    );

    assert.equal(
        invalidated.activeLoop,
        null
    );

    console.log(
        'Source invalidation: PASS'
    );

    // A new synthetic session starts
    // without old pad activity.
    const restarted =
        new StageS3SyntheticAdapter(
            controller
        );

    const recovered =
        new StageS3SyntheticPadRuntime(
            restarted
        );

    assert.equal(
        recovered.tick(),
        true
    );

    assert.equal(
        recovered.read(
            'A',
            'synthetic-A',
            true
        ).padEvent,
        null
    );

    console.log(
        'Fresh session reset: PASS'
    );

    assert.equal(restarted.stop(), true);

    console.log();
    console.log(
        'Stage S3-F3C3B runtime validation: PASS'
    );
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(
            'Stage S3-F3C3B FAILED:',
            error
        );

        process.exitCode = 1;
    }
}
