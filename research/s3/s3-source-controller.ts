
import * as assert from 'node:assert/strict';

import { StageS2ClockPipeline } from '../s2/s2-clock-pipeline';
import type { S2TrackReference } from '../s2/s2-recorded-observation-adapter';

import type {
    ClockObservation,
    ClockPrediction,
    ClockUpdateResult,
    S2Deck
} from '../s2/s2-predictive-clock';

import type {
    ReplayObservation
} from '../s2/s2-recorded-replay';

import type {
    RecordedClockStep
} from '../s2/s2-clock-pipeline';


export type S3SourceMode =
    'synthetic' | 'replay' | 'live';

export type S3SourceStatus =
    'disconnected' | 'connecting' | 'ready' | 'failed';

export interface S3SourceSnapshot {
    mode: S3SourceMode;
    token: number;
    status: S3SourceStatus;
    error: string | null;
}

export class StageS3SourceController {
    private pipeline: StageS2ClockPipeline;
    private readonly references: ReadonlyMap<string, S2TrackReference>;
    public constructor(references: ReadonlyMap<string, S2TrackReference> = new Map()) {
        this.references = new Map([...references].map(([key,value]) => [key,Object.freeze({...value})]));
        this.pipeline = new StageS2ClockPipeline(this.references);
    }

    private mode: S3SourceMode = 'synthetic';
    private token = 1;
    private status: S3SourceStatus = 'ready';
    private error: string | null = null;

    public get snapshot(): S3SourceSnapshot {
        return {
            mode: this.mode,
            token: this.token,
            status: this.status,
            error: this.error
        };
    }

    // Selecting even the same mode starts a new
    // isolated session with a fresh S2 pipeline.
    public selectMode(mode: S3SourceMode): number {
        this.token++;
        this.pipeline = new StageS2ClockPipeline(this.references);

        this.mode = mode;
        this.status = mode === 'synthetic'
            ? 'ready'
            : 'disconnected';

        this.error = null;

        return this.token;
    }

    public markConnecting(token: number): boolean {
        if (token !== this.token) {
            return false;
        }

        this.status = 'connecting';
        this.error = null;
        return true;
    }

    public markReady(token: number): boolean {
        if (token !== this.token) {
            return false;
        }

        this.status = 'ready';
        this.error = null;
        return true;
    }

    // Invalidates all earlier callbacks and predictions.
    // Hardware cleanup will be owned by a separate
    // source adapter, not this clock controller.
    public endSession(
        token: number,
        error: string | null = null
    ): boolean {
        if (token !== this.token) {
            return false;
        }

        this.token++;
        this.pipeline = new StageS2ClockPipeline(this.references);

        this.error = error;
        this.status = error === null
            ? 'disconnected'
            : 'failed';

        return true;
    }

    public acceptNormalized(
        token: number,
        mode: 'synthetic' | 'live',
        observation: ClockObservation
    ): ClockUpdateResult | null {
        if (
            token !== this.token ||
            mode !== this.mode ||
            this.status !== 'ready'
        ) {
            return null;
        }

        return this.pipeline.observe(observation);
    }

    public acceptRecorded(
        token: number,
        row: ReplayObservation
    ): RecordedClockStep | null {
        if (
            token !== this.token ||
            this.mode !== 'replay' ||
            this.status !== 'ready'
        ) {
            return null;
        }

        return this.pipeline.observeRecorded(row);
    }

    public predict(
        deck: S2Deck,
        timeNs: bigint
    ): ClockPrediction {
        if (this.status !== 'ready') {
            return {
                status: 'unavailable',
                positionSeconds: null,
                ageMs: null,
                generation: null,
                trackKey: null
            };
        }

        return this.pipeline.predict(deck, timeNs);
    }
}

// ---------------------------------------------
// Hardware-free Stage S3 lifecycle validation
// ---------------------------------------------

function testObservation(
    timeNs: bigint
): ClockObservation {
    return {
        deck: 'A',
        hostTimeNs: timeNs,
        generation: 1,
        trackKey: 'test-track',
        sourcePositionSeconds: 50,
        sourceRate: 1,
        verifiedLive: true,
        sourceSampleRate: 44100
    };
}

function testRow(
    timeNs: bigint,
    record: Record<string, unknown>
): ReplayObservation {
    return {
        order: 0,
        lineNumber: 1,
        recordedElapsedNs: timeNs,
        virtualTimeNs: timeNs,
        record
    };
}

function main(): void {
    const trackPath = 'Music/Fixture Artist/Fixture Track.flac';
    const controller = new StageS3SourceController(new Map([[trackPath, {sampleRate:44100,sourceBpm:128}]]));

    // Synthetic mode is ready by default.
    const syntheticToken = controller.snapshot.token;

    assert.equal(
        controller.acceptNormalized(
            syntheticToken,
            'synthetic',
            testObservation(0n)
        ),
        'initialized'
    );

    assert.equal(
        controller.predict('A', 50_000_000n).status,
        'fresh'
    );

    // Switching to live removes synthetic state.
    const liveToken = controller.selectMode('live');

    assert.equal(
        controller.predict('A', 50_000_000n).status,
        'unavailable'
    );

    // Delayed callbacks from synthetic are rejected.
    assert.equal(
        controller.acceptNormalized(
            syntheticToken,
            'synthetic',
            testObservation(60_000_000n)
        ),
        null
    );

    assert.equal(
        controller.markConnecting(liveToken),
        true
    );

    assert.equal(controller.snapshot.status, 'connecting');

    assert.equal(controller.markReady(liveToken), true);

    assert.equal(
        controller.acceptNormalized(
            liveToken,
            'live',
            testObservation(1_000_000_000n)
        ),
        'initialized'
    );

    assert.equal(
        controller.predict('A', 1_050_000_000n).status,
        'fresh'
    );

    // Recorded replay must not inherit live positions.
    const replayToken = controller.selectMode('replay');

    assert.equal(
        controller.predict('A', 0n).status,
        'unavailable'
    );

    assert.equal(
        controller.markReady(liveToken),
        false
    );

    controller.markConnecting(replayToken);
    controller.markReady(replayToken);

    controller.acceptRecorded(
        replayToken,
        testRow(0n, {
            kind: 'trackLoaded',
            generation: 1,
            deck: '1A',
            networkPath: 'test-network-track',
            trackPath
        })
    );

    controller.acceptRecorded(
        replayToken,
        testRow(10_000_000n, {
            kind: 'stateMap',
            generation: 1,
            path: '/Engine/Deck1/PlayState',
            raw: { state: true }
        })
    );

    const replayResult = controller.acceptRecorded(
        replayToken,
        testRow(20_000_000n, {
            kind: 'beatInfo',
            generation: 1,
            deck: 'A',
            samplesRaw: 2_205_000,
            bpm: 128,
            verifiedLive: true
        })
    );

    assert.equal(
        replayResult?.update,
        'initialized'
    );

    assert.equal(
        controller.predict('A', 40_000_000n).status,
        'fresh'
    );

    // A failed source invalidates its existing data.
    assert.equal(
        controller.endSession(
            replayToken,
            'Replay disconnected'
        ),
        true
    );

    assert.equal(controller.snapshot.status, 'failed');

    assert.equal(
        controller.predict('A', 40_000_000n).status,
        'unavailable'
    );

    assert.equal(
        controller.acceptRecorded(
            replayToken,
            testRow(50_000_000n, {
                kind: 'beatInfo'
            })
        ),
        null
    );

    // Simulation remains available after failure.
    controller.selectMode('synthetic');

    assert.equal(controller.snapshot.status, 'ready');

    assert.equal(
        controller.predict('A', 0n).status,
        'unavailable'
    );

    console.log('Stage S3-A - Source Lifecycle');
    console.log('-----------------------------');
    console.log('Synthetic input: PASS');
    console.log('Live-mode selection: PASS');
    console.log('Connection state transitions: PASS');
    console.log('Recorded replay input: PASS');
    console.log('Fresh pipeline on mode change: PASS');
    console.log('Old callback rejection: PASS');
    console.log('Failure invalidation: PASS');
    console.log('Simulation recovery: PASS');
    console.log();
    console.log('Stage S3-A lifecycle validation: PASS');
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(
            'Stage S3-A lifecycle validation FAILED:',
            error
        );

        process.exitCode = 1;
    }
}
