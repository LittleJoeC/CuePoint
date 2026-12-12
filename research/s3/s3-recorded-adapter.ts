
import * as assert from 'node:assert/strict';
import { readS2ResearchReferences } from '../s2/s2-recorded-observation-adapter';

import { StageS2RecordedReplay }
    from '../s2/s2-recorded-replay';

import { StageS3SourceController }
    from './s3-source-controller';

import type { ReplayObservation }
    from '../s2/s2-recorded-replay';

export class StageS3RecordedAdapter {
    public readonly token: number;

    private readonly replay: StageS2RecordedReplay;

    private pending: ReplayObservation | null = null;
    private reachedEnd = false;
    private virtualTimeNs = 0n;

    private processed = 0;
    private accepted = 0;
    private jumps = 0;
    private lastAcceptedNs: bigint | null = null;

    public constructor(
        private readonly controller: StageS3SourceController,
        filePath: string
    ) {
        this.token = controller.selectMode('replay');
        controller.markConnecting(this.token);

        try {
            this.replay = new StageS2RecordedReplay(
                filePath
            );

            controller.markReady(this.token);
        } catch (error) {
            const message = error instanceof Error
                ? error.message
                : String(error);

            controller.endSession(
                this.token,
                message
            );

            throw error;
        }
    }

    public get active(): boolean {
        const state = this.controller.snapshot;

        return state.token === this.token &&
            state.mode === 'replay' &&
            state.status === 'ready';
    }

    public get timeNs(): bigint {
        return this.virtualTimeNs;
    }

    public get durationNs(): bigint {
        return this.replay.durationNs;
    }

    public get eventCount(): number {
        return this.replay.eventCount;
    }

    public get processedRecords(): number {
        return this.processed;
    }

    public get acceptedObservations(): number {
        return this.accepted;
    }

    public get jumpCount(): number {
        return this.jumps;
    }

    public get lastAcceptedTimeNs(): bigint | null {
        return this.lastAcceptedNs;
    }

    public get completed(): boolean {
        return this.reachedEnd;
    }

    // Read one future record into a pending buffer.
    // It must NOT enter the predictive clock until
    // the virtual consumer time reaches its timestamp.
    private prepareNext(): void {
        if (
            this.pending !== null ||
            this.reachedEnd
        ) {
            return;
        }

        const available = this.replay.step(row => {
            this.pending = row;
        });

        if (!available) {
            this.reachedEnd = true;
        }
    }

    public advanceTo(targetNs: bigint): number {
        if (!this.active) {
            return 0;
        }

        if (
            targetNs < 0n ||
            targetNs < this.virtualTimeNs
        ) {
            throw new Error(
                'Replay time must advance monotonically.'
            );
        }

        this.virtualTimeNs = targetNs;

        let delivered = 0;

        this.prepareNext();

        while (
            this.pending !== null &&
            (this.pending as ReplayObservation)
                .virtualTimeNs <= targetNs
        ) {
            const row: ReplayObservation =
                this.pending;

            this.pending = null;

            const result = this.controller.acceptRecorded(
                this.token,
                row
            );

            this.processed++;
            delivered++;

            if (result !== null) {
                this.accepted++;
                this.lastAcceptedNs =
                    result.observation.hostTimeNs;

                if (result.update === 'jump') {
                    this.jumps++;
                }
            }

            this.prepareNext();
        }

        return delivered;
    }

    public stop(): boolean {
        return this.controller.endSession(this.token);
    }
}

// -------------------------------------------
// Stage S3-C recorded replay validation
// -------------------------------------------

function main(): void {
    assert.equal(process.argv.length, 4, 'Usage: <reference JSON> <dynamic recording>');
    const filePath = process.argv[3];
    const controller = new StageS3SourceController(readS2ResearchReferences(process.argv[2]));

    const replay = new StageS3RecordedAdapter(
        controller,
        filePath
    );

    assert.equal(controller.snapshot.mode, 'replay');
    assert.equal(controller.snapshot.status, 'ready');

    // No future observations may enter the clock.
    replay.advanceTo(0n);

    assert.equal(replay.acceptedObservations, 0);

    assert.equal(
        controller.predict('A', 0n).status,
        'unavailable'
    );

    // Advance into the recorded performance.
    replay.advanceTo(40_000_000_000n);

    assert.ok(replay.acceptedObservations > 0);
    assert.ok(replay.lastAcceptedTimeNs !== null);

    assert.equal(
        controller.predict(
            'A',
            replay.lastAcceptedTimeNs!
        ).status,
        'fresh'
    );

    // Complete the entire known dynamic recording.
    replay.advanceTo(replay.durationNs);

    assert.equal(
        replay.processedRecords,
        replay.eventCount
    );

    assert.equal(replay.completed, true);
    assert.equal(replay.acceptedObservations, 1856);
    assert.equal(replay.jumpCount, 2);

    // Switching modes invalidates the old adapter.
    const oldToken = replay.token;

    controller.selectMode('synthetic');

    assert.equal(replay.active, false);
    assert.equal(replay.stop(), false);

    assert.equal(
        replay.advanceTo(replay.durationNs),
        0
    );

    assert.equal(
        controller.predict('A', replay.timeNs).status,
        'unavailable'
    );

    assert.notEqual(
        controller.snapshot.token,
        oldToken
    );

    // Replay can restart without restarting the app.
    const restarted = new StageS3RecordedAdapter(
        controller,
        filePath
    );

    assert.equal(restarted.active, true);
    assert.equal(restarted.processedRecords, 0);

    restarted.advanceTo(40_000_000_000n);

    assert.ok(restarted.acceptedObservations > 0);

    assert.equal(restarted.stop(), true);

    assert.equal(
        controller.snapshot.status,
        'disconnected'
    );

    // Missing recordings must fail cleanly.
    assert.throws(() => {
        new StageS3RecordedAdapter(
            controller,
            'ReplayData/__missing_s3_test__.jsonl'
        );
    });

    assert.equal(controller.snapshot.status, 'failed');

    // A failed replay must not prevent simulation.
    controller.selectMode('synthetic');

    assert.equal(controller.snapshot.status, 'ready');

    console.log('Stage S3-C - Recorded Replay Adapter');
    console.log('------------------------------------');
    console.log('Recorded file loading: PASS');
    console.log('Causal event delivery: PASS');
    console.log('Hardware clock integration: PASS');
    console.log('Complete recording replay: PASS');
    console.log('Two real hot cues: PASS');
    console.log('Old source invalidation: PASS');
    console.log('Replay restart: PASS');
    console.log('Missing-file failure handling: PASS');
    console.log('Simulation recovery: PASS');

    console.log();
    console.log('Accepted observations: 1856');
    console.log('Recorded hot-cue jumps: 2');

    console.log();
    console.log('Stage S3-C recorded validation: PASS');
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(
            'Stage S3-C recorded validation FAILED:',
            error
        );

        process.exitCode = 1;
    }
}
