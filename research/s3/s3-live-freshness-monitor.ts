
import * as assert from 'node:assert/strict';

export type S3LiveFreshnessStatus =
    'waiting' |
    'unverified' |
    'live' |
    'stale';

const MIN_PACKET_MS = 15;
const MAX_PACKET_MS = 200;
const MAX_CLOCK_DIFFERENCE_MS = 50;

const REQUIRED_GOOD_INTERVALS = 3;
const STALE_AFTER_NS = 500_000_000n;

export class StageS3LiveFreshnessMonitor {
    private lastHostNs: bigint | null = null;
    private lastDeviceNs: bigint | null = null;

    private goodIntervals = 0;
    private verified = false;

    public reset(): void {
        this.lastHostNs = null;
        this.lastDeviceNs = null;
        this.goodIntervals = 0;
        this.verified = false;
    }

    public observePacket(
        hostTimeNs: bigint,
        deviceTimeNs: bigint
    ): S3LiveFreshnessStatus {
        if (
            hostTimeNs < 0n ||
            deviceTimeNs < 0n
        ) {
            throw new Error(
                'Packet timestamps must be nonnegative.'
            );
        }

        let believable = false;

        if (
            this.lastHostNs !== null &&
            this.lastDeviceNs !== null
        ) {
            const hostMs = Number(
                hostTimeNs - this.lastHostNs
            ) / 1_000_000;

            const deviceMs = Number(
                deviceTimeNs - this.lastDeviceNs
            ) / 1_000_000;

            believable =
                hostMs >= MIN_PACKET_MS &&
                hostMs <= MAX_PACKET_MS &&
                deviceMs >= MIN_PACKET_MS &&
                deviceMs <= MAX_PACKET_MS &&
                Math.abs(hostMs - deviceMs) <=
                MAX_CLOCK_DIFFERENCE_MS;
        }

        this.lastHostNs = hostTimeNs;
        this.lastDeviceNs = deviceTimeNs;

        this.goodIntervals = believable
            ? this.goodIntervals + 1
            : 0;

        this.verified =
            this.goodIntervals >=
            REQUIRED_GOOD_INTERVALS;

        return this.statusAt(hostTimeNs);
    }

    // Can be queried even when no packets arrive.
    // This is important for a dashboard that
    // continues rendering during a network outage.
    public statusAt(
        hostTimeNs: bigint
    ): S3LiveFreshnessStatus {
        if (hostTimeNs < 0n) {
            throw new Error(
                'Query timestamp must be nonnegative.'
            );
        }

        if (this.lastHostNs === null) {
            return 'waiting';
        }

        if (hostTimeNs < this.lastHostNs) {
            throw new Error(
                'Query time precedes the last packet.'
            );
        }

        if (
            hostTimeNs - this.lastHostNs >
            STALE_AFTER_NS
        ) {
            return 'stale';
        }

        return this.verified
            ? 'live'
            : 'unverified';
    }

    public verifiedAt(
        hostTimeNs: bigint
    ): boolean {
        return this.statusAt(hostTimeNs) === 'live';
    }
}

// ---------------------------------------------
// Hardware-free deterministic tests
// ---------------------------------------------

function ms(value: number): bigint {
    return BigInt(
        Math.round(value * 1_000_000)
    );
}

function testInitialVerification(): void {
    const monitor =
        new StageS3LiveFreshnessMonitor();

    assert.equal(
        monitor.statusAt(ms(0)),
        'waiting'
    );

    assert.equal(
        monitor.observePacket(ms(0), ms(0)),
        'unverified'
    );

    assert.equal(
        monitor.observePacket(ms(40), ms(40)),
        'unverified'
    );

    assert.equal(
        monitor.observePacket(ms(80), ms(80)),
        'unverified'
    );

    assert.equal(
        monitor.observePacket(ms(120), ms(120)),
        'live'
    );

    assert.equal(
        monitor.verifiedAt(ms(120)),
        true
    );

    console.log(
        'Initial clock verification: PASS'
    );
}

function testSilenceAndRecovery(): void {
    const monitor =
        new StageS3LiveFreshnessMonitor();

    for (const time of [0, 40, 80, 120]) {
        monitor.observePacket(
            ms(time),
            ms(time)
        );
    }

    assert.equal(
        monitor.statusAt(ms(370)),
        'live'
    );

    // The monitor must detect silence without
    // requiring another incoming BeatInfo event.
    assert.equal(
        monitor.statusAt(ms(621)),
        'stale'
    );

    assert.equal(
        monitor.verifiedAt(ms(621)),
        false
    );

    // A packet arriving after a long outage
    // cannot immediately restore verification.
    assert.equal(
        monitor.observePacket(
            ms(700),
            ms(700)
        ),
        'unverified'
    );

    assert.equal(
        monitor.observePacket(
            ms(740),
            ms(740)
        ),
        'unverified'
    );

    assert.equal(
        monitor.observePacket(
            ms(780),
            ms(780)
        ),
        'unverified'
    );

    assert.equal(
        monitor.observePacket(
            ms(820),
            ms(820)
        ),
        'live'
    );

    console.log(
        'Silence detection and recovery: PASS'
    );
}

function testBadPackets(): void {
    const monitor =
        new StageS3LiveFreshnessMonitor();

    for (const time of [0, 40, 80, 120]) {
        monitor.observePacket(
            ms(time),
            ms(time)
        );
    }

    assert.equal(
        monitor.statusAt(ms(120)),
        'live'
    );

    // Ordinary timing jitter should be accepted.
    assert.equal(
        monitor.observePacket(
            ms(165),
            ms(160)
        ),
        'live'
    );

    // A duplicate timestamp cannot count
    // as a valid new packet interval.
    assert.equal(
        monitor.observePacket(
            ms(165),
            ms(160)
        ),
        'unverified'
    );

    // A backward device clock must also
    // invalidate the verification sequence.
    assert.equal(
        monitor.observePacket(
            ms(205),
            ms(130)
        ),
        'unverified'
    );

    // Three new consistent intervals
    // are needed to recover.
    assert.equal(
        monitor.observePacket(
            ms(245),
            ms(170)
        ),
        'unverified'
    );

    assert.equal(
        monitor.observePacket(
            ms(285),
            ms(210)
        ),
        'unverified'
    );

    assert.equal(
        monitor.observePacket(
            ms(325),
            ms(250)
        ),
        'live'
    );

    console.log(
        'Duplicate and invalid packet handling: PASS'
    );
}

function testSessionReset(): void {
    const monitor =
        new StageS3LiveFreshnessMonitor();

    for (const time of [0, 40, 80, 120]) {
        monitor.observePacket(
            ms(time),
            ms(time)
        );
    }

    assert.equal(
        monitor.statusAt(ms(120)),
        'live'
    );

    monitor.reset();

    assert.equal(
        monitor.statusAt(ms(1000)),
        'waiting'
    );

    // A new session cannot inherit the
    // previous connection's verification.
    assert.equal(
        monitor.observePacket(
            ms(1000),
            ms(1000)
        ),
        'unverified'
    );

    assert.equal(
        monitor.verifiedAt(ms(1000)),
        false
    );

    assert.throws(() => {
        monitor.statusAt(ms(999));
    });

    assert.throws(() => {
        monitor.observePacket(-1n, 0n);
    });

    console.log(
        'Session reset and timestamp validation: PASS'
    );
}

function main(): void {
    console.log(
        'Stage S3-E3A - Live Freshness Monitor'
    );

    console.log(
        '-----------------------------------'
    );

    testInitialVerification();
    testSilenceAndRecovery();
    testBadPackets();
    testSessionReset();

    console.log();
    console.log(
        'Stage S3-E3A reliability validation: PASS'
    );
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(
            'Stage S3-E3A FAILED:',
            error
        );

        process.exitCode = 1;
    }
}
