
import * as assert from 'node:assert/strict';

import { StageS2SyntheticSimulator }
    from '../s2/s2-synthetic-simulator';

import { StageS3SourceController }
    from './s3-source-controller';

import type {
    ClockUpdateResult,
    S2Deck
} from '../s2/s2-predictive-clock';

import type {
    ReplayObservation
} from '../s2/s2-recorded-replay';

// Source BPM values used by the
// existing S2 synthetic simulator.
const sourceBpm: Record<S2Deck, number> = {
    A: 128,
    B: 140,
    C: 120,
    D: 125
};

const decks: readonly S2Deck[] = [
    'A', 'B', 'C', 'D'
];

export class StageS3SyntheticAdapter {
    public readonly token: number;

    private readonly simulator: StageS2SyntheticSimulator;

    private readonly updates =
        new Map<S2Deck, ClockUpdateResult>();

    // Last accepted synthetic channel-fader
    // positions, normalized from 0 to 1.
    private readonly faders =
        new Map<S2Deck, number>();

    // A shared crossfader is independent of
    // the four channel faders.
    //
    // 0   = fully left (A)
    // 0.5 = center
    // 1   = fully right (B)
    private crossfaderPosition = 0.5;

    private virtualTimeNs = 0n;
    private accepted = 0;

    public constructor(
        private readonly controller: StageS3SourceController
    ) {
        // Start a new, isolated synthetic session.
        this.token = controller.selectMode('synthetic');

        this.simulator = new StageS2SyntheticSimulator(
            row => this.process(row)
        );
    }

    public get timeNs(): bigint {
        return this.virtualTimeNs;
    }

    public get acceptedObservations(): number {
        return this.accepted;
    }

    public lastUpdate(
        deck: S2Deck
    ): ClockUpdateResult | null {
        return this.updates.get(deck) ?? null;
    }

    public get active(): boolean {
        const state = this.controller.snapshot;

        return state.token === this.token &&
            state.mode === 'synthetic' &&
            state.status === 'ready';
    }

    // Read-only access to the last accepted
    // synthetic channel-fader observation.
    public getFader(deck: S2Deck): number | null {
        if (!this.active) {
            return null;
        }

        return this.faders.get(deck) ?? null;
    }

    // The crossfader belongs to the current
    // synthetic session, not an individual deck.
    public getCrossfader(): number | null {
        if (!this.active) {
            return null;
        }

        return this.crossfaderPosition;
    }

    // Set only the simulated crossfader.
    //
    // This does not control DJ hardware,
    // change individual channel faders, or
    // modify the predictive clocks.
    public setCrossfader(
        position: number
    ): boolean {
        if (!this.active) {
            return false;
        }

        if (
            !Number.isFinite(position) ||
            position < 0 ||
            position > 1
        ) {
            throw new RangeError(
                'Crossfader must be between 0 and 1.'
            );
        }

        this.crossfaderPosition = position;

        return true;
    }

    private process(row: ReplayObservation): void {
        const r = row.record;

        if (r.kind !== 'beatInfo') {
            return;
        }

        const deck = r.deck;

        if (
            typeof deck !== 'string' ||
            !decks.includes(deck as S2Deck) ||
            typeof r.generation !== 'number' ||
            typeof r.sourcePositionSeconds !== 'number' ||
            typeof r.sourceSampleRate !== 'number' ||
            typeof r.bpm !== 'number'
        ) {
            return;
        }

        const name = deck as S2Deck;
        const normalRate = r.bpm / sourceBpm[name];

        const reverseMultiplier =
            typeof r.backspinMultiplier === 'number'
                ? r.backspinMultiplier
                : null;

        const sourceRate = reverseMultiplier !== null
            ? -normalRate * reverseMultiplier
            : r.playing === true ? normalRate : 0;

        const result = this.controller.acceptNormalized(
            this.token,
            'synthetic',
            {
                deck: name,
                hostTimeNs: row.virtualTimeNs,
                generation: r.generation,
                trackKey: `synthetic-${name}`,
                sourcePositionSeconds:
                    r.sourcePositionSeconds,
                sourceRate,
                verifiedLive: r.verifiedLive === true,
                sourceSampleRate: r.sourceSampleRate
            }
        );

        if (result !== null) {
            this.accepted++;
            this.updates.set(name, result);

            if (
                typeof r.fader === 'number' &&
                Number.isFinite(r.fader) &&
                r.fader >= 0 &&
                r.fader <= 1
            ) {
                this.faders.set(name, r.fader);
            } else {
                this.faders.delete(name);
            }
        }
    }

    public tick(milliseconds = 35): boolean {
        if (!this.active) {
            return false;
        }

        this.simulator.tick(milliseconds);

        this.virtualTimeNs += BigInt(
            Math.round(milliseconds * 1_000_000)
        );

        return true;
    }

    public play(deck: S2Deck): boolean {
        if (!this.active) {
            return false;
        }

        this.simulator.play(deck);

        return true;
    }

    public pause(deck: S2Deck): boolean {
        if (!this.active) {
            return false;
        }

        this.simulator.pause(deck);

        return true;
    }

    public hotCue(
        deck: S2Deck,
        positionSeconds: number
    ): boolean {
        if (!this.active) {
            return false;
        }

        this.simulator.hotCue(
            deck,
            positionSeconds
        );

        return true;
    }


    // Expose the S2 simulator's actual loop
    // operations to synthetic-only tests.
    //
    // These methods never control DJ hardware.
    public enableLoop(
        deck: S2Deck,
        startSeconds: number,
        endSeconds: number
    ): boolean {
        if (!this.active) {
            return false;
        }

        this.simulator.enableLoop(
            deck,
            startSeconds,
            endSeconds
        );

        return true;
    }

    public disableLoop(
        deck: S2Deck
    ): boolean {
        if (!this.active) {
            return false;
        }

        this.simulator.disableLoop(deck);

        return true;
    }



    // Synthetic-only channel-fader adjustment.
    public setFader(
        deck: S2Deck,
        value: number
    ): boolean {
        if (!this.active) {
            return false;
        }

        this.simulator.setFader(
            deck,
            value
        );

        return true;
    }

    public stop(): boolean {
        return this.controller.endSession(
            this.token
        );
    }
}

// -------------------------------------------
// Stage S3-B / F4A / F4C1 validation
// -------------------------------------------

function main(): void {
    const controller =
        new StageS3SourceController();

    const synthetic =
        new StageS3SyntheticAdapter(
            controller
        );

    assert.equal(synthetic.tick(), true);
    assert.equal(synthetic.acceptedObservations, 4);

    for (const deck of decks) {
        assert.equal(
            controller.predict(
                deck,
                synthetic.timeNs
            ).status,
            'fresh'
        );
    }

    console.log('Four-deck clock delivery: PASS');

    // Initial channel-fader values must
    // come from the real S2 simulator.
    assert.deepEqual(
        decks.map(deck =>
            synthetic.getFader(deck)
        ),
        [1, 1, 0, 0]
    );

    console.log(
        'Initial synthetic fader values: PASS'
    );

    // The synthetic crossfader starts
    // in a known center position.
    assert.equal(
        synthetic.getCrossfader(),
        0.5
    );

    console.log(
        'Initial crossfader center: PASS'
    );

    // Explicit movements across the full
    // crossfader range.
    for (
        const position of
        [0, 0.25, 0.5, 0.75, 1]
    ) {
        assert.equal(
            synthetic.setCrossfader(position),
            true
        );

        assert.equal(
            synthetic.getCrossfader(),
            position
        );
    }

    console.log(
        'Crossfader range and movement: PASS'
    );

    // Moving the crossfader must not change
    // any individual channel fader.
    assert.deepEqual(
        decks.map(deck =>
            synthetic.getFader(deck)
        ),
        [1, 1, 0, 0]
    );

    console.log(
        'Crossfader/channel independence: PASS'
    );

    // Reject invalid values rather than
    // silently displaying misleading data.
    for (
        const invalid of [
            -0.1,
            1.1,
            Number.NaN,
            Number.POSITIVE_INFINITY
        ]
    ) {
        assert.throws(
            () => synthetic.setCrossfader(
                invalid
            ),
            RangeError
        );
    }

    // Rejected adjustments cannot corrupt
    // the most recent valid position.
    assert.equal(
        synthetic.getCrossfader(),
        1
    );

    console.log(
        'Invalid crossfader rejection: PASS'
    );

    // Individual fader movement remains
    // independent of the crossfader.
    assert.equal(
        synthetic.setFader('B', 0.35),
        true
    );

    assert.equal(
        synthetic.tick(),
        true
    );

    assert.equal(
        synthetic.getFader('B'),
        0.35
    );

    assert.equal(
        synthetic.getFader('A'),
        1
    );

    assert.equal(
        synthetic.getCrossfader(),
        1
    );

    console.log(
        'Independent channel fader movement: PASS'
    );

    // A paused deck must retain both its
    // predicted position and its fader state.
    assert.equal(
        synthetic.pause('A'),
        true
    );

    synthetic.tick();

    const pausedPosition =
        controller.predict(
            'A',
            synthetic.timeNs
        ).positionSeconds;

    synthetic.tick();

    assert.equal(
        controller.predict(
            'A',
            synthetic.timeNs
        ).positionSeconds,
        pausedPosition
    );

    assert.equal(
        synthetic.getFader('A'),
        1
    );

    console.log(
        'Pause/fader independence: PASS'
    );

    // Existing hot-cue discontinuity behavior.
    assert.equal(
        synthetic.hotCue('A', 120),
        true
    );

    synthetic.tick();

    assert.equal(
        synthetic.lastUpdate('A'),
        'jump'
    );

    assert.equal(
        controller.predict(
            'A',
            synthetic.timeNs
        ).positionSeconds,
        120
    );

    console.log(
        'Hot-cue discontinuity: PASS'
    );

    // Playback resumes at the new position.
    assert.equal(
        synthetic.play('A'),
        true
    );

    synthetic.tick();

    assert.ok(
        controller.predict(
            'A',
            synthetic.timeNs
        ).positionSeconds! > 120
    );

    console.log(
        'Playback resumption: PASS'
    );

    // Switching sources invalidates
    // all old synthetic mixer data.
    controller.selectMode('replay');

    assert.equal(synthetic.active, false);
    assert.equal(synthetic.tick(), false);
    assert.equal(synthetic.pause('A'), false);
    assert.equal(
        synthetic.setFader('A', 0),
        false
    );

    assert.equal(
        synthetic.setCrossfader(0),
        false
    );

    assert.equal(
        synthetic.getFader('A'),
        null
    );

    assert.equal(
        synthetic.getCrossfader(),
        null
    );

    assert.equal(synthetic.stop(), false);

    assert.equal(
        controller.predict(
            'A',
            synthetic.timeNs
        ).status,
        'unavailable'
    );

    console.log(
        'Old source invalidation: PASS'
    );

    // A fresh session must not inherit
    // the previous crossfader position.
    const restarted =
        new StageS3SyntheticAdapter(
            controller
        );

    assert.equal(
        restarted.tick(),
        true
    );

    for (const deck of decks) {
        assert.equal(
            controller.predict(
                deck,
                restarted.timeNs
            ).status,
            'fresh'
        );
    }

    assert.deepEqual(
        decks.map(deck =>
            restarted.getFader(deck)
        ),
        [1, 1, 0, 0]
    );

    assert.equal(
        restarted.getCrossfader(),
        0.5
    );

    console.log(
        'Fresh source mixer reset: PASS'
    );

    assert.equal(restarted.stop(), true);

    assert.equal(
        restarted.getCrossfader(),
        null
    );

    assert.equal(
        controller.snapshot.status,
        'disconnected'
    );

    console.log(
        'Clean session shutdown: PASS'
    );

    console.log();
    console.log(
        'Stage S3-F4C1 synthetic validation: PASS'
    );
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(
            'Stage S3-F4C1 validation FAILED:',
            error
        );

        process.exitCode = 1;
    }
}
