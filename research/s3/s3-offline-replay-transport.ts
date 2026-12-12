import * as assert from 'node:assert/strict';

// F9C7A: transport only. The replay engine remains responsible for event
// reconstruction. No timers, browser, audio, database or StageLinQ access.
// A future server owns the tick cadence; elapsed host time owns playback.
export interface S3ReplayTransportTarget {
    readonly durationNs: bigint;
    readonly virtualTimeNs: bigint;
    advanceTo(targetNs: bigint): number;
    seekTo(targetNs: bigint): number;
}

export type S3ReplaySpeed = 0.25 | 0.5 | 1 | 2 | 4;
export type S3ReplayTransportState = 'paused' | 'playing' | 'ended';
export type S3ReplayTransportSnapshot = Readonly<{
    state: S3ReplayTransportState;
    speed: S3ReplaySpeed;
    elapsedNs: bigint;
    durationNs: bigint;
}>;

const SPEEDS: readonly S3ReplaySpeed[] = [0.25, 0.5, 1, 2, 4];

export class StageS3OfflineReplayTransport {
    private state: S3ReplayTransportState = 'paused';
    private speed: S3ReplaySpeed = 1;
    private hostAnchor: bigint | null = null;
    private replayAnchor = 0n;
    private lastHost: bigint | null = null;

    public constructor(private readonly target: S3ReplayTransportTarget,
        private readonly now: () => bigint = () => process.hrtime.bigint()) {
        assert.ok(target.durationNs >= 0n && target.virtualTimeNs >= 0n &&
            target.virtualTimeNs <= target.durationNs);
        this.replayAnchor = target.virtualTimeNs;
    }

    // Once attached, only this transport may mutate the target. Reading the
    // underlying replay snapshot is safe and never advances the clock.
    public snapshot(): S3ReplayTransportSnapshot {
        return Object.freeze({
            state: this.state, speed: this.speed,
            elapsedNs: this.target.virtualTimeNs, durationNs: this.target.durationNs
        });
    }

    private readHost(): bigint {
        const value = this.now();
        if (typeof value !== 'bigint' || value < 0n ||
            (this.lastHost !== null && value < this.lastHost)) {
            throw new Error('Replay transport requires a monotonic host clock.');
        }
        this.lastHost = value;
        return value;
    }

    private reanchor(host: bigint): void {
        this.hostAnchor = this.state === 'playing' ? host : null;
        this.replayAnchor = this.target.virtualTimeNs;
    }

    private advance(host: bigint): void {
        if (this.state !== 'playing') return;
        assert.ok(this.hostAnchor !== null);
        // All supported rates are multiples of 1/4. Integer arithmetic
        // avoids floating-point time drift and per-tick rounding buildup.
        const scaled = (host - this.hostAnchor) * BigInt(this.speed * 4) / 4n;
        const desired = this.replayAnchor + scaled;
        const end = this.target.durationNs;
        const destination = desired < end ? desired : end;
        if (destination > this.target.virtualTimeNs) this.target.advanceTo(destination);
        if (destination === end) {
            this.state = 'ended';
            this.reanchor(host);
        }
    }

    public tick(): S3ReplayTransportSnapshot {
        this.advance(this.readHost());
        return this.snapshot();
    }

    public play(): S3ReplayTransportSnapshot {
        const host = this.readHost();
        if (this.state === 'playing') {
            this.advance(host);
            return this.snapshot();
        }
        // End does not silently wrap. Restart or seek backward explicitly.
        if (this.state === 'ended') return this.snapshot();
        // Admit actual timestamp-zero events, including zero-duration files.
        this.target.advanceTo(this.target.virtualTimeNs);
        this.state = this.target.virtualTimeNs === this.target.durationNs ? 'ended' : 'playing';
        this.reanchor(host);
        return this.snapshot();
    }

    public pause(): S3ReplayTransportSnapshot {
        const host = this.readHost();
        this.advance(host);
        if (this.state === 'playing') this.state = 'paused';
        this.reanchor(host);
        return this.snapshot();
    }

    public setSpeed(speed: S3ReplaySpeed): S3ReplayTransportSnapshot {
        if (!SPEEDS.includes(speed)) throw new Error('Unsupported replay speed.');
        const host = this.readHost();
        // Finish the interval at the old speed before switching rates.
        this.advance(host);
        if (speed !== this.speed) {
            this.speed = speed;
            this.reanchor(host);
        }
        return this.snapshot();
    }

    public seek(targetNs: bigint): S3ReplayTransportSnapshot {
        if (typeof targetNs !== 'bigint' || targetNs < 0n || targetNs > this.target.durationNs) {
            throw new Error('Replay seek outside recording duration.');
        }
        const host = this.readHost();
        // Seek replaces the current position. Preserve active playback, but
        // a backward seek from the end leaves the transport paused.
        this.target.seekTo(targetNs);
        this.state = targetNs === this.target.durationNs ? 'ended' :
            this.state === 'playing' ? 'playing' : 'paused';
        this.reanchor(host);
        return this.snapshot();
    }

    public restart(): S3ReplayTransportSnapshot {
        const host = this.readHost();
        this.target.seekTo(0n);
        this.state = this.target.durationNs === 0n ? 'ended' : 'paused';
        this.reanchor(host);
        return this.snapshot();
    }
}

// Deterministic fake target with a chronological event stream. No sleeping,
// network or hardware. The actual engine integration is a separate checkpoint.
class TestTarget implements S3ReplayTransportTarget {
    public virtualTimeNs = 0n;
    public delivered: bigint[] = [];
    private next = 0;
    public constructor(public readonly durationNs: bigint,
        private readonly events: readonly bigint[]) { }
    public advanceTo(target: bigint): number {
        assert.ok(target >= this.virtualTimeNs && target <= this.durationNs);
        const before = this.next;
        while (this.next < this.events.length && this.events[this.next] <= target) {
            this.delivered.push(this.events[this.next++]);
        }
        this.virtualTimeNs = target;
        return this.next - before;
    }
    public seekTo(target: bigint): number {
        this.virtualTimeNs = 0n;
        this.next = 0;
        this.delivered = [];
        return this.advanceTo(target);
    }
}

function test(): void {
    let host = 100n;
    const target = new TestTarget(1000n, [0n, 10n, 20n, 100n, 200n, 500n, 1000n]);
    const transport = new StageS3OfflineReplayTransport(target, () => host);
    assert.equal(transport.snapshot().state, 'paused');
    host += 1000n;
    assert.equal(transport.tick().elapsedNs, 0n);
    transport.play();
    assert.deepEqual(target.delivered, [0n]);
    host += 100n;
    assert.equal(transport.snapshot().elapsedNs, 0n); // reads do not tick
    assert.equal(transport.tick().elapsedNs, 100n);
    assert.deepEqual(target.delivered, [0n, 10n, 20n, 100n]);
    host += 100n;
    assert.equal(transport.pause().elapsedNs, 200n);
    host += 999n;
    assert.equal(transport.tick().elapsedNs, 200n);
    transport.play();
    host += 50n;
    assert.equal(transport.setSpeed(2).elapsedNs, 250n);
    host += 125n;
    assert.equal(transport.tick().elapsedNs, 500n);
    assert.deepEqual(target.delivered, [0n, 10n, 20n, 100n, 200n, 500n]);
    console.log('F9C7A monotonic transport, pause/resume and speed continuity: PASS');

    assert.equal(transport.seek(10n).state, 'playing');
    assert.deepEqual(target.delivered, [0n, 10n]);
    host += 5n;
    assert.equal(transport.tick().elapsedNs, 20n);
    host += 1000n;
    assert.equal(transport.tick().state, 'ended');
    assert.equal(transport.snapshot().elapsedNs, 1000n);
    assert.equal(transport.play().state, 'ended');
    assert.equal(transport.seek(100n).state, 'paused');
    assert.deepEqual(target.delivered, [0n, 10n, 20n, 100n]);
    transport.play();
    assert.equal(transport.restart().state, 'paused');
    assert.deepEqual(target.delivered, [0n]);
    assert.throws(() => transport.seek(-1n));
    assert.throws(() => transport.seek(1001n));
    assert.throws(() => transport.setSpeed(3 as S3ReplaySpeed));
    assert.equal(transport.snapshot().elapsedNs, 0n);
    host -= 1n;
    assert.throws(() => transport.tick());
    console.log('F9C7A seek, restart, end clamp and invalid input refusal: PASS');

    let time = 0n;
    const frequent = new StageS3OfflineReplayTransport(new TestTarget(10000n, []), () => time);
    const sparse = new StageS3OfflineReplayTransport(new TestTarget(10000n, []), () => time);
    frequent.setSpeed(0.25); sparse.setSpeed(0.25);
    frequent.play(); sparse.play();
    for (let i = 0; i < 1003; i++) { time++; frequent.tick(); }
    assert.equal(frequent.snapshot().elapsedNs, 250n);
    assert.deepEqual(frequent.snapshot(), sparse.tick());
    const zero = new TestTarget(0n, [0n]);
    const empty = new StageS3OfflineReplayTransport(zero, () => time);
    assert.equal(empty.play().state, 'ended');
    assert.deepEqual(zero.delivered, [0n]);
    console.log('F9C7A tick cadence independence and zero-duration boundary: PASS (hardware NONE)');
}

if (require.main === module) {
    try { test(); }
    catch (error) { console.error('F9C7A transport FAILED:', error); process.exitCode = 1; }
}
