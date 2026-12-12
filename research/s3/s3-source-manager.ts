
import * as assert from 'node:assert/strict';

import { StageS3SourceController }
    from './s3-source-controller';

import { StageS3SyntheticAdapter }
    from './s3-synthetic-adapter';

import { StageS3RecordedAdapter }
    from './s3-recorded-adapter';

import { StageS3LiveAdapter }
    from './s3-live-adapter';

import type { S3SourceMode }
    from './s3-source-controller';

// The manager needs only these two methods
// from the network-owning Live adapter.
export interface S3ManagedLiveSource {
    start(): Promise<boolean>;
    stop(): Promise<void>;
}

type ManagedSource =
    | {
        mode: 'synthetic';
        adapter: StageS3SyntheticAdapter;
    }
    | {
        mode: 'replay';
        adapter: StageS3RecordedAdapter;
    }
    | {
        mode: 'live';
        adapter: S3ManagedLiveSource;
    };

type LiveFactory = (
    controller: StageS3SourceController
) => S3ManagedLiveSource;

export class StageS3SourceManager {
    private current: ManagedSource | null = null;

    // A serialized queue prevents overlapping
    // transitions from opening two Live sources.
    private pending: Promise<void> =
        Promise.resolve();

    public constructor(
        private readonly controller:
            StageS3SourceController,
        private readonly createLive: LiveFactory =
            controller =>
                new StageS3LiveAdapter(controller)
    ) {
    }

    public get activeMode(): S3SourceMode | null {
        return this.current?.mode ?? null;
    }

    public get activeAdapter():
        | StageS3SyntheticAdapter
        | StageS3RecordedAdapter
        | S3ManagedLiveSource
        | null {
        return this.current?.adapter ?? null;
    }

    private schedule<T>(
        action: () => Promise<T>
    ): Promise<T> {
        const operation =
            this.pending.then(action, action);

        // A failed transition must not permanently
        // block later cleanup or recovery requests.
        this.pending = operation.then(
            (): void => { },
            (): void => { }
        );

        return operation;
    }

    private async closeCurrent(): Promise<void> {
        const current = this.current;

        if (current === null) {
            return;
        }

        if (current.mode === 'live') {
            // Do not create another source while
            // the old StageLinQ connection remains
            // in its asynchronous cleanup phase.
            await current.adapter.stop();
        } else {
            // Synthetic/replay stop synchronously.
            current.adapter.stop();
        }

        this.current = null;
    }

    public select(
        mode: S3SourceMode,
        replayFile?: string
    ): Promise<boolean> {
        // Reject an invalid request before
        // stopping the existing source.
        if (
            mode === 'replay' &&
            (
                replayFile === undefined ||
                replayFile.trim().length === 0
            )
        ) {
            return Promise.reject(
                new Error(
                    'Replay mode requires a recording path.'
                )
            );
        }

        return this.schedule(async () => {
            await this.closeCurrent();

            if (mode === 'synthetic') {
                const adapter =
                    new StageS3SyntheticAdapter(
                        this.controller
                    );

                this.current = {
                    mode: 'synthetic',
                    adapter
                };

                return true;
            }

            if (mode === 'replay') {
                const adapter =
                    new StageS3RecordedAdapter(
                        this.controller,
                        replayFile!
                    );

                this.current = {
                    mode: 'replay',
                    adapter
                };

                return true;
            }

            const adapter =
                this.createLive(this.controller);

            this.current = {
                mode: 'live',
                adapter
            };

            try {
                const started =
                    await adapter.start();

                if (!started) {
                    await adapter.stop();
                    this.current = null;
                    return false;
                }

                return true;
            } catch (error) {
                await adapter.stop();
                this.current = null;
                throw error;
            }
        });
    }

    public shutdown(): Promise<void> {
        return this.schedule(async () => {
            await this.closeCurrent();
        });
    }
}

// ---------------------------------------------
// Deterministic hardware-free lifecycle tests
// ---------------------------------------------

class FakeLiveSource implements S3ManagedLiveSource {
    public readonly token: number;

    public startCount = 0;
    public stopCount = 0;
    public closed = false;

    private finishCleanup:
        (() => void) | null = null;

    private stopTask: Promise<void> | null = null;

    private notifyStop!: () => void;

    public readonly stopEntered: Promise<void>;

    public constructor(
        private readonly controller:
            StageS3SourceController,
        public readonly id: number,
        private readonly history: string[]
    ) {
        this.token = controller.selectMode('live');

        this.stopEntered = new Promise<void>(
            resolve => {
                this.notifyStop = resolve;
            }
        );
    }

    public async start(): Promise<boolean> {
        this.startCount++;

        this.controller.markConnecting(
            this.token
        );

        this.controller.markReady(this.token);

        this.history.push(
            `start:${this.id}`
        );

        return true;
    }

    public stop(): Promise<void> {
        if (this.stopTask !== null) {
            return this.stopTask;
        }

        this.stopCount++;

        // This mirrors the real adapter's
        // immediate session invalidation.
        this.controller.endSession(
            this.token
        );

        this.history.push(
            `stop:${this.id}`
        );

        this.notifyStop();

        // Hold cleanup open until the test
        // explicitly releases it.
        this.stopTask = new Promise<void>(
            resolve => {
                this.finishCleanup = resolve;
            }
        ).then(() => {
            this.closed = true;

            this.history.push(
                `closed:${this.id}`
            );
        });

        return this.stopTask;
    }

    public completeCleanup(): void {
        assert.ok(
            this.finishCleanup !== null,
            'Cleanup has not begun.'
        );

        this.finishCleanup();
    }
}

async function main(): Promise<void> {
    console.log(
        'Stage S3-E3C - Safe Source Transitions'
    );

    console.log(
        '------------------------------------'
    );

    const controller =
        new StageS3SourceController();

    const history: string[] = [];
    const lives: FakeLiveSource[] = [];

    const manager =
        new StageS3SourceManager(
            controller,
            currentController => {
                const fake = new FakeLiveSource(
                    currentController,
                    lives.length + 1,
                    history
                );

                lives.push(fake);

                return fake;
            }
        );

    // Begin with an ordinary working
    // synthetic adapter.
    assert.equal(
        await manager.select('synthetic'),
        true
    );

    assert.equal(
        manager.activeMode,
        'synthetic'
    );

    const synthetic =
        manager.activeAdapter as
        StageS3SyntheticAdapter;

    assert.equal(synthetic.tick(), true);

    // Switch into a fake Live connection.
    assert.equal(
        await manager.select('live'),
        true
    );

    assert.equal(
        synthetic.active,
        false
    );

    assert.equal(
        manager.activeMode,
        'live'
    );

    const firstLive = lives[0];

    assert.equal(
        firstLive.startCount,
        1
    );

    console.log(
        'Synthetic to Live transition: PASS'
    );

    // Request a transition while the
    // asynchronous network cleanup is held open.
    const returnToSynthetic =
        manager.select('synthetic');

    await firstLive.stopEntered;

    // The old session is invalidated, but
    // the replacement must not yet exist.
    assert.equal(
        controller.snapshot.status,
        'disconnected'
    );

    assert.equal(
        manager.activeMode,
        'live'
    );

    assert.equal(
        firstLive.closed,
        false
    );

    assert.equal(
        controller.markReady(
            firstLive.token
        ),
        false
    );

    firstLive.completeCleanup();

    assert.equal(
        await returnToSynthetic,
        true
    );

    assert.equal(
        firstLive.closed,
        true
    );

    assert.equal(
        manager.activeMode,
        'synthetic'
    );

    assert.equal(
        controller.snapshot.status,
        'ready'
    );

    console.log(
        'Awaited network cleanup: PASS'
    );

    // Establish another fake Live session.
    assert.equal(
        await manager.select('live'),
        true
    );

    const secondLive = lives[1];

    // Queue two requests while its cleanup
    // is deliberately held open.
    const toSynthetic =
        manager.select('synthetic');

    await secondLive.stopEntered;

    const backToLive =
        manager.select('live');

    // The queued Live constructor must not run
    // until the previous connection is closed.
    assert.equal(
        lives.length,
        2
    );

    secondLive.completeCleanup();

    assert.equal(
        await toSynthetic,
        true
    );

    assert.equal(
        await backToLive,
        true
    );

    assert.equal(
        lives.length,
        3
    );

    assert.equal(
        manager.activeMode,
        'live'
    );

    assert.ok(
        history.indexOf('closed:2') <
        history.indexOf('start:3')
    );

    console.log(
        'Serialized overlapping requests: PASS'
    );

    // Two shutdown requests should share
    // the same underlying cleanup.
    const thirdLive = lives[2];

    const firstShutdown =
        manager.shutdown();

    await thirdLive.stopEntered;

    const secondShutdown =
        manager.shutdown();

    thirdLive.completeCleanup();

    await Promise.all([
        firstShutdown,
        secondShutdown
    ]);

    assert.equal(
        thirdLive.stopCount,
        1
    );

    assert.equal(
        thirdLive.closed,
        true
    );

    assert.equal(
        manager.activeMode,
        null
    );

    assert.equal(
        controller.snapshot.status,
        'disconnected'
    );

    console.log(
        'Idempotent network shutdown: PASS'
    );

    // Invalid replay requests must not
    // disturb a currently active source.
    assert.equal(
        await manager.select('synthetic'),
        true
    );

    await assert.rejects(
        manager.select('replay')
    );

    assert.equal(
        manager.activeMode,
        'synthetic'
    );

    await manager.shutdown();

    assert.equal(
        manager.activeMode,
        null
    );

    console.log(
        'Invalid request isolation: PASS'
    );

    console.log();
    console.log(
        'Stage S3-E3C lifecycle validation: PASS'
    );
}

if (require.main === module) {
    void main().catch(error => {
        console.error(
            'Stage S3-E3C FAILED:',
            error
        );

        process.exitCode = 1;
    });
}
