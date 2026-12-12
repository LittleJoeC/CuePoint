
import * as assert from 'node:assert/strict';

import { StageS3SourceController }
    from './s3-source-controller';

import { StageS3SourceManager }
    from './s3-source-manager';

import { StageS3SyntheticAdapter }
    from './s3-synthetic-adapter';

import { StageS3LiveAdapter }
    from './s3-live-adapter';

const LIVE_OBSERVATION_MS = 6000;
const POST_CLEANUP_MS = 500;

function delay(milliseconds: number): Promise<void> {
    return new Promise<void>(resolve => {
        setTimeout(resolve, milliseconds);
    });
}

async function acquireLive(
    manager: StageS3SourceManager,
    session: number
): Promise<StageS3LiveAdapter> {
    console.log();
    console.log(`Opening Live session ${session}...`);

    const started = await manager.select('live');

    assert.equal(
        started,
        true,
        `Live session ${session} did not start.`
    );

    const adapter = manager.activeAdapter;

    assert.ok(
        adapter instanceof StageS3LiveAdapter,
        'Expected the real Live adapter.'
    );

    assert.equal(adapter.active, true);

    await delay(LIVE_OBSERVATION_MS);

    console.log(
        `Session ${session} BeatInfo packets: ` +
        adapter.packetCount
    );

    console.log(
        `Session ${session} normalized: ` +
        adapter.normalizedCount
    );

    // This integration test needs actual
    // StageLinQ traffic, not simulated packets.
    assert.ok(
        adapter.packetCount > 5,
        `Session ${session} received too few packets. ` +
        'Check controller/network availability.'
    );

    assert.ok(
        adapter.normalizedCount > 0,
        `Session ${session} received BeatInfo, ` +
        'but no calibrated playhead observations.'
    );

    return adapter;
}

async function verifyClosed(
    adapter: StageS3LiveAdapter,
    label: string
): Promise<void> {
    assert.equal(
        adapter.active,
        false,
        `${label} remains active.`
    );

    assert.equal(
        adapter.getDeck('A'),
        null,
        `${label} exposes an old deck snapshot.`
    );

    assert.equal(
        adapter.predictDeck('A').status,
        'unavailable',
        `${label} exposes an old prediction.`
    );

    const packetCount = adapter.packetCount;

    await delay(POST_CLEANUP_MS);

    assert.equal(
        adapter.packetCount,
        packetCount,
        `${label} accepted packets after shutdown.`
    );

    console.log(
        `${label} callback and clock isolation: PASS`
    );
}

async function main(): Promise<void> {
    console.log(
        'Stage S3-E3D - Real Live Source Switching'
    );

    console.log(
        '-------------------------------------'
    );

    const controller =
        new StageS3SourceController();

    const manager =
        new StageS3SourceManager(controller);

    try {
        // Start with the existing simulated
        // four-deck source.
        assert.equal(
            await manager.select('synthetic'),
            true
        );

        const initial = manager.activeAdapter;

        assert.ok(
            initial instanceof StageS3SyntheticAdapter
        );

        assert.equal(initial.tick(), true);

        console.log(
            'Initial synthetic source: PASS'
        );

        // First real StageLinQ session.
        const firstLive =
            await acquireLive(manager, 1);

        assert.equal(
            initial.active,
            false
        );

        // This call must await real StageLinQ
        // disconnect before installing synthetic.
        console.log();
        console.log(
            'Switching Live -> Synthetic...'
        );

        assert.equal(
            await manager.select('synthetic'),
            true
        );

        assert.equal(
            manager.activeMode,
            'synthetic'
        );

        const replacement =
            manager.activeAdapter;

        assert.ok(
            replacement instanceof
            StageS3SyntheticAdapter
        );

        assert.equal(
            replacement.tick(),
            true
        );

        await verifyClosed(
            firstLive,
            'First Live session'
        );

        console.log(
            'Live -> Synthetic transition: PASS'
        );

        // Reconnect to the same real device.
        // A new source token and fresh clock
        // calibration must be established.
        const secondLive =
            await acquireLive(manager, 2);

        assert.equal(
            replacement.active,
            false
        );

        assert.notEqual(
            secondLive.token,
            firstLive.token
        );

        console.log(
            'New Live session acquisition: PASS'
        );

        // Final real network shutdown.
        console.log();
        console.log(
            'Shutting down second Live session...'
        );

        await manager.shutdown();

        assert.equal(
            manager.activeMode,
            null
        );

        assert.equal(
            manager.activeAdapter,
            null
        );

        assert.equal(
            controller.snapshot.status,
            'disconnected'
        );

        await verifyClosed(
            secondLive,
            'Second Live session'
        );

        console.log(
            'Real Live session shutdown: PASS'
        );

        console.log();
        console.log(
            'Stage S3-E3D integration validation: PASS'
        );
    } finally {
        // Safe even if the test fails midway.
        await manager.shutdown();
    }
}

if (require.main === module) {
    void main().catch(error => {
        console.error(
            'Stage S3-E3D FAILED:',
            error
        );

        process.exitCode = 1;
    });
}
