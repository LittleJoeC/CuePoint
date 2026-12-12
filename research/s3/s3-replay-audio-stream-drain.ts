import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// R7D4B1: destroying an HTTP response/ReadStream is not proof that its
// owned file descriptor has closed. Retain tracking until the close event.
// An error during the lifetime of a stream makes the drain unqualified;
// do not silently treat a failed read/close as proof of resource release.
export class S3ReplayAudioStreamDrain {
    private readonly pending = new Map<fs.ReadStream, {abortResponse: () => void; closed: Promise<void>}>();
    private disposed = false;
    private failure: Error | null = null;
    public get size(): number { return this.pending.size; }

    public track(stream: fs.ReadStream, abortResponse: () => void): void {
        assert.ok(!this.disposed && !stream.destroyed && !stream.closed && !this.pending.has(stream), 'replay_stream_admission_closed');
        const closed = new Promise<void>(resolve => {
            stream.once('close', () => {
                this.pending.delete(stream);
                resolve();
            });
        });
        this.pending.set(stream, {abortResponse, closed});
        stream.on('error', error => {
            this.failure ??= error;
        });
    }

    // Request closure synchronously and stop further admission. Do NOT clear
    // the map; the close event is the descriptor lifetime boundary.
    public dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        for (const [stream, entry] of this.pending) {
            try { entry.abortResponse(); }
            catch (error) { this.failure ??= error instanceof Error ? error : Error(String(error)); }
            finally { stream.destroy(); }
        }
    }

    // Concurrent/repeated callers can await the same streams. An error is
    // sticky even after the last stream has closed. No timeout/force bypass.
    public async disposeAndWait(): Promise<void> {
        this.dispose();
        await Promise.all([...this.pending.values()].map(entry => entry.closed));
        assert.equal(this.pending.size, 0, 'replay_stream_drain_incomplete');
        if (this.failure) throw Error('replay_stream_drain_unverified: ' + this.failure.message);
    }
}

async function selfTest(): Promise<void> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-r7d4b1-stream-'));
    const file = path.join(root, 'audio.bin');
    fs.writeFileSync(file, Buffer.alloc(256 * 1024));
    const drains: S3ReplayAudioStreamDrain[] = [];
    const make = (): S3ReplayAudioStreamDrain => {
        const d = new S3ReplayAudioStreamDrain(); drains.push(d); return d;
    };
    const streams: fs.ReadStream[] = [];
    const open = (): fs.ReadStream => {
        const stream = fs.createReadStream(file, {fd: fs.openSync(file, 'r'), autoClose: true});
        streams.push(stream); return stream;
    };
    try {
        const d = make(), first = open(), second = open();
        let aborted = 0;
        d.track(first, () => { aborted++; }); d.track(second, () => { aborted++; });
        assert.equal(d.size, 2);
        d.dispose();
        assert.equal(aborted, 2);
        // Actual fs.close callbacks cannot complete inside this synchronous call.
        assert.equal(d.size, 2, 'close request discarded pending descriptor tracking');
        const a = d.disposeAndWait(), b = d.disposeAndWait();
        await Promise.all([a,b]);
        assert.ok(first.closed && second.closed); assert.equal(d.size,0);
        await d.disposeAndWait();
        const rejected = open();
        assert.throws(() => d.track(rejected, () => {}), /admission_closed/);
        await new Promise<void>(resolve => { rejected.once('close', resolve); rejected.destroy(); });
        console.log('R7D4B1 real descriptor closure, pending tracking, repeated/concurrent drain and late admission refusal: PASS');

        const natural = make(), completed = open();
        natural.track(completed, () => { throw Error('already closed response should not be aborted'); });
        await new Promise<void>(resolve => { completed.once('close', resolve); completed.resume(); });
        assert.equal(natural.size, 0); await natural.disposeAndWait();
        const failing = make(), bad = open(); failing.track(bad, () => {});
        bad.destroy(Error('injected_stream_error'));
        await assert.rejects(failing.disposeAndWait(), /replay_stream_drain_unverified.*injected_stream_error/);
        assert.equal(failing.size, 0); assert.ok(bad.closed);
        await assert.rejects(failing.disposeAndWait(), /replay_stream_drain_unverified/);
        console.log('R7D4B1 natural stream completion and sticky error refusal: PASS');
        // No descriptor survives the drain, so a Windows rename must work.
        const renamed = path.join(root, 'renamed.bin'); fs.renameSync(file, renamed);
        assert.equal(fs.statSync(renamed).size, 256 * 1024);
        console.log('Stage S3-R7D4B1 audio stream drain: PASS (hardware NONE)');
    } finally {
        for (const stream of streams) if (!stream.closed) stream.destroy();
        await Promise.allSettled(drains.map(d => d.disposeAndWait()));
        await Promise.all(streams.filter(s => !s.closed).map(s => new Promise<void>(resolve => s.once('close', resolve))));
        fs.rmSync(root, {recursive: true, force: true});
    }
}
if (require.main === module) void selfTest().catch(error => {
    console.error('Stage S3-R7D4B1 FAILED:', error); process.exitCode = 1;
});
