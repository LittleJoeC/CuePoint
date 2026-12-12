
import * as assert from 'node:assert/strict';

import { StageS3SourceController }
    from './s3-source-controller';

import { StageS3SourceManager }
    from './s3-source-manager';

import { StageS3SyntheticAdapter }
    from './s3-synthetic-adapter';

import { StageS3RecordedAdapter }
    from './s3-recorded-adapter';

import { StageS3LiveAdapter }
    from './s3-live-adapter';

import type { S3ManagedLiveSource }
    from './s3-source-manager';

import type {
    S3SourceMode,
    S3SourceStatus
} from './s3-source-controller';

import type {
    ClockPrediction,
    S2Deck
} from '../s2/s2-predictive-clock';

const decks: readonly S2Deck[] = [
    'A', 'B', 'C', 'D'
];

export interface S3DashboardDeck {
    deck: S2Deck;
    clockStatus: ClockPrediction['status'];
    positionSeconds: number | null;
    ageMs: number | null;
    trackKey: string | null;
    beat: number | null;
    bpm: number | null;

    // Normalized 0-1 channel fader position.
    // Null means no verified value.
    faderPosition: number | null;
}

export interface S3DashboardState {
    mode: S3SourceMode | null;
    sourceStatus: S3SourceStatus;
    sessionToken: number;

    // Shared mixer control:
    // 0 = left, 0.5 = center, 1 = right.
    // Null means unavailable.
    crossfaderPosition: number | null;

    decks: S3DashboardDeck[];
}

function unavailable(): ClockPrediction {
    return {
        status: 'unavailable',
        positionSeconds: null,
        ageMs: null,
        generation: null,
        trackKey: null
    };
}

export class StageS3DashboardStateReader {
    public constructor(
        private readonly controller:
            StageS3SourceController,
        private readonly manager:
            StageS3SourceManager
    ) {
    }

    // Read current state without changing the
    // source, advancing replay, or controlling
    // the hardware.
    public read(): S3DashboardState {
        const session = this.controller.snapshot;
        const mode = this.manager.activeMode;
        const adapter = this.manager.activeAdapter;

        // Read one consistent live mixer snapshot, independently of which
        // individual deck currently has a playable track clock.
        const liveMixer = mode === 'live' &&
            session.status === 'ready' &&
            adapter instanceof StageS3LiveAdapter
            ? adapter.getMixerState() : null;

        let timeNs = process.hrtime.bigint();

        // Synthetic and replay have their own
        // virtual clocks, unlike Live StageLinQ.
        if (
            mode === 'synthetic' &&
            adapter instanceof StageS3SyntheticAdapter
        ) {
            timeNs = adapter.timeNs;
        } else if (
            mode === 'replay' &&
            adapter instanceof StageS3RecordedAdapter
        ) {
            timeNs = adapter.timeNs;
        }

        // The crossfader is shared across decks,
        // so it is read once for the whole state.
        //
        // Live/Replay integrations are not
        // implemented yet. Never invent their
        // hardware or recorded mixer positions.
        let crossfaderPosition: number | null = null;

        if (
            mode === 'synthetic' &&
            adapter instanceof StageS3SyntheticAdapter
        ) {
            crossfaderPosition =
                adapter.getCrossfader();
        } else if (liveMixer !== null) {
            crossfaderPosition = liveMixer.crossfaderPosition;
        }

        const result: S3DashboardDeck[] =
            decks.map(deck => {
                let prediction = unavailable();

                let beat: number | null = null;
                let bpm: number | null = null;
                let faderPosition: number | null = null;

                if (
                    mode === 'live' &&
                    adapter instanceof StageS3LiveAdapter
                ) {
                    // This method checks both source
                    // freshness and clock freshness.
                    prediction = adapter.predictDeck(
                        deck,
                        timeNs
                    );

                    const raw = adapter.getDeck(deck);

                    // Only expose real BeatInfo
                    // values for a calibrated,
                    // currently fresh deck.
                    if (
                        prediction.status === 'fresh' &&
                        raw !== null
                    ) {
                        beat = raw.beat;
                        bpm = raw.bpm;
                    }

                    // The live mapper provides only bounded, pinned
                    // physical channel positions. It independently refuses
                    // unverified channel reassignment.
                    faderPosition = liveMixer?.faders[deck] ?? null;
                } else if (
                    (
                        mode === 'synthetic' &&
                        adapter instanceof
                        StageS3SyntheticAdapter
                    ) ||
                    (
                        mode === 'replay' &&
                        adapter instanceof
                        StageS3RecordedAdapter
                    )
                ) {
                    prediction = this.controller.predict(
                        deck,
                        timeNs
                    );

                    if (
                        mode === 'synthetic' &&
                        adapter instanceof
                        StageS3SyntheticAdapter &&
                        prediction.status === 'fresh'
                    ) {
                        faderPosition =
                            adapter.getFader(deck);
                    }
                }

                return {
                    deck,
                    clockStatus: prediction.status,
                    positionSeconds:
                        prediction.status === 'fresh'
                            ? prediction.positionSeconds
                            : null,
                    ageMs: prediction.ageMs,
                    trackKey: prediction.trackKey,
                    beat,
                    bpm,
                    faderPosition
                };
            });

        return {
            mode,
            sourceStatus:
                mode === null
                    ? 'disconnected'
                    : session.status,
            sessionToken: session.token,
            crossfaderPosition,
            decks: result
        };
    }
}

// ---------------------------------------------
// Hardware-free dashboard model tests
// ---------------------------------------------

// This fake creates a Live session but does
// not supply real network or deck information.
class FakeLiveSource implements S3ManagedLiveSource {
    private readonly token: number;

    public constructor(
        private readonly controller:
            StageS3SourceController
    ) {
        this.token = controller.selectMode('live');
    }

    public async start(): Promise<boolean> {
        this.controller.markConnecting(
            this.token
        );

        this.controller.markReady(
            this.token
        );

        return true;
    }

    public async stop(): Promise<void> {
        this.controller.endSession(
            this.token
        );
    }
}

async function main(): Promise<void> {
    console.log(
        'Stage S3-F4C2 - Dashboard Mixer State'
    );

    console.log(
        '----------------------------------'
    );

    const controller =
        new StageS3SourceController();

    const manager =
        new StageS3SourceManager(
            controller,
            c => new FakeLiveSource(c)
        );

    const reader =
        new StageS3DashboardStateReader(
            controller,
            manager
        );

    // No managed source exists yet.
    const initial = reader.read();

    assert.equal(initial.mode, null);

    assert.equal(
        initial.sourceStatus,
        'disconnected'
    );

    assert.equal(initial.crossfaderPosition, null);
    assert.equal(initial.decks.length, 4);

    assert.ok(
        initial.decks.every(
            deck =>
                deck.clockStatus === 'unavailable' &&
                deck.positionSeconds === null &&
                deck.faderPosition === null
        )
    );

    console.log(
        'Uninitialized mixer state: PASS'
    );

    // Start the real four-deck simulator.
    assert.equal(
        await manager.select('synthetic'),
        true
    );

    const adapter = manager.activeAdapter;

    assert.ok(
        adapter instanceof StageS3SyntheticAdapter
    );

    assert.equal(adapter.tick(), true);

    const synthetic = reader.read();

    assert.equal(
        synthetic.mode,
        'synthetic'
    );

    assert.equal(
        synthetic.sourceStatus,
        'ready'
    );

    assert.deepEqual(
        synthetic.decks.map(d => d.deck),
        ['A', 'B', 'C', 'D']
    );

    for (const deck of synthetic.decks) {
        assert.equal(
            deck.clockStatus,
            'fresh'
        );

        assert.ok(
            deck.positionSeconds !== null
        );

        assert.equal(
            deck.trackKey,
            `synthetic-${deck.deck}`
        );

        // The predictive clock does not
        // currently expose BPM or beat phase
        // for simulated/recorded observations.
        assert.equal(deck.bpm, null);
        assert.equal(deck.beat, null);
    }

    assert.deepEqual(
        synthetic.decks.map(
            deck => deck.faderPosition
        ),
        [1, 1, 0, 0]
    );

    assert.equal(
        synthetic.crossfaderPosition,
        0.5
    );

    console.log(
        'Four-deck synthetic data: PASS'
    );

    console.log(
        'Initial four-channel fader values: PASS'
    );

    console.log(
        'Initial crossfader center: PASS'
    );

    // Changing the crossfader must be visible
    // immediately in the dashboard model.
    for (
        const position of [
            0,
            0.25,
            0.5,
            0.75,
            1
        ]
    ) {
        assert.equal(
            adapter.setCrossfader(position),
            true
        );

        assert.equal(
            reader.read().crossfaderPosition,
            position
        );
    }

    console.log(
        'Crossfader dashboard updates: PASS'
    );

    // Changing the crossfader cannot alter
    // the individual channel-fader positions.
    assert.deepEqual(
        reader.read().decks.map(
            deck => deck.faderPosition
        ),
        [1, 1, 0, 0]
    );

    console.log(
        'Crossfader/channel independence: PASS'
    );

    // Changing one simulated channel fader
    // must not alter the other three.
    assert.equal(
        adapter.setFader('B', 0.35),
        true
    );

    assert.equal(adapter.tick(), true);

    const adjusted = reader.read();

    assert.deepEqual(
        adjusted.decks.map(
            deck => deck.faderPosition
        ),
        [1, 0.35, 0, 0]
    );

    assert.equal(
        adjusted.crossfaderPosition,
        1
    );

    console.log(
        'Independent fader updates: PASS'
    );

    // JSON serialization must preserve the
    // dashboard API's mixer values.
    const serialized = JSON.parse(
        JSON.stringify(adjusted)
    ) as S3DashboardState;

    assert.equal(
        serialized.crossfaderPosition,
        1
    );

    assert.equal(
        serialized.decks[1].faderPosition,
        0.35
    );

    console.log(
        'Dashboard JSON serialization: PASS'
    );

    // A paused deck must not move its
    // predicted playhead or physical fader.
    assert.equal(
        adapter.pause('A'),
        true
    );

    assert.equal(adapter.tick(), true);

    const paused = reader.read();

    const pausedPosition =
        paused.decks[0].positionSeconds;

    assert.ok(
        pausedPosition !== null
    );

    assert.equal(adapter.tick(), true);

    assert.equal(
        reader.read().decks[0].positionSeconds,
        pausedPosition
    );

    assert.equal(
        reader.read().decks[0].faderPosition,
        1
    );

    assert.equal(
        reader.read().crossfaderPosition,
        1
    );

    console.log(
        'Paused playhead presentation: PASS'
    );

    // A source switch must immediately remove
    // simulated mixer values from the dashboard.
    assert.equal(
        await manager.select('live'),
        true
    );

    const live = reader.read();

    assert.equal(live.mode, 'live');
    assert.equal(live.sourceStatus, 'ready');

    assert.equal(
        live.crossfaderPosition,
        null
    );

    assert.ok(
        live.decks.every(
            deck =>
                deck.clockStatus === 'unavailable' &&
                deck.positionSeconds === null &&
                deck.trackKey === null &&
                deck.faderPosition === null
        )
    );

    console.log(
        'Live-mode mixer isolation: PASS'
    );

    // Switching back starts a fresh simulator.
    assert.equal(
        await manager.select('synthetic'),
        true
    );

    const recovered = manager.activeAdapter;

    assert.ok(
        recovered instanceof
        StageS3SyntheticAdapter
    );

    assert.equal(recovered.tick(), true);

    const recoveredState = reader.read();

    assert.ok(
        recoveredState.decks.every(
            deck => deck.clockStatus === 'fresh'
        )
    );

    assert.deepEqual(
        recoveredState.decks.map(
            deck => deck.faderPosition
        ),
        [1, 1, 0, 0]
    );

    assert.equal(
        recoveredState.crossfaderPosition,
        0.5
    );

    console.log(
        'Fresh synthetic mixer reset: PASS'
    );

    await manager.shutdown();

    const stopped = reader.read();

    assert.equal(stopped.mode, null);

    assert.equal(
        stopped.sourceStatus,
        'disconnected'
    );

    assert.equal(
        stopped.crossfaderPosition,
        null
    );

    assert.ok(
        stopped.decks.every(
            deck =>
                deck.clockStatus === 'unavailable' &&
                deck.positionSeconds === null &&
                deck.faderPosition === null
        )
    );

    console.log(
        'Shutdown clears mixer data: PASS'
    );

    console.log();
    console.log(
        'Stage S3-F4C2 dashboard validation: PASS'
    );
}

if (require.main === module) {
    void main().catch(error => {
        console.error(
            'Stage S3-F4C2 validation FAILED:',
            error
        );

        process.exitCode = 1;
    });
}
