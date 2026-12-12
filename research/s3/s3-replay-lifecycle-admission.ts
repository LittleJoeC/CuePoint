import * as assert from 'node:assert/strict';

// R7D4B2: in-process replay admission and retirement tracking. This does
// NOT grant cross-process or NAS ownership. The dashboard closes admission
// before draining; management may proceed only while the barrier is held.
type Phase = 'open' | 'draining' | 'held' | 'failed';
export class S3ReplayLifecycleAdmission {
    private phase: Phase = 'open';
    private readonly commands = new Set<Promise<void>>();
    private readonly retiring = new Set<Promise<void>>();
    private retirementFailure: Error | null = null;
    private holding: Promise<void> | null = null;
    get admitting(): boolean { return this.phase === 'open'; }

    // Track the whole request, including a body that has not arrived yet.
    // The caller must recheck admission after reading that body.
    trackCommand(task: Promise<void>): void {
        assert.ok(this.admitting, 'replay_admission_closed');
        this.commands.add(task);
        void task.then(() => { this.commands.delete(task); }, () => { this.commands.delete(task); });
    }

    // Start revocation synchronously, but retain the disposal until it really
    // completes. Failures are sticky, even after the promise leaves the set.
    retire(dispose: () => Promise<void>): void {
        assert.ok(this.phase === 'open' || this.phase === 'draining', 'replay_retirement_not_admitted');
        let task: Promise<void>;
        try { task = Promise.resolve(dispose()); }
        catch (error) { task = Promise.reject(error); }
        this.retiring.add(task);
        void task.then(() => { this.retiring.delete(task); }, error => {
            this.retirementFailure ??= error instanceof Error ? error : Error(String(error));
            this.retiring.delete(task);
        });
    }

    // Close the barrier before any asynchronous work. Cancellation must be
    // cooperative; pending saves are allowed to settle. The unload callback
    // clears the actual replay state only after admitted commands have ended.
    hold(unload: () => void, cancel: () => void): Promise<void> {
        assert.ok(this.admitting, 'replay_admission_closed');
        this.phase = 'draining';
        this.holding = Promise.resolve().then(async () => {
            this.retire(async () => { cancel(); });
            await Promise.allSettled([...this.commands]);
            assert.equal(this.commands.size, 0, 'replay_commands_not_drained');
            this.retire(async () => { unload(); });
            // Disposal may already be running from a previous source switch.
            // Wait for every tracked retirement, including those added by
            // admitted command continuations and by unload itself.
            while (this.retiring.size) await Promise.allSettled([...this.retiring]);
            if (this.retirementFailure) throw Error('replay_retirement_unverified: ' + this.retirementFailure.message);
            this.phase = 'held';
            this.assertHeld();
        }).catch(error => { this.phase = 'failed'; throw error; });
        // Shutdown may join this same drain later. Do not leave an unobserved
        // rejected promise when a client disconnects.
        void this.holding.catch(() => {});
        return this.holding;
    }
    holdOrJoin(unload: () => void, cancel: () => void): Promise<void> {
        if (this.admitting) return this.hold(unload, cancel);
        assert.ok(this.holding, 'replay_drain_missing');
        return this.holding;
    }
    assertHeld(): void {
        assert.ok(this.phase === 'held' && !this.commands.size && !this.retiring.size && !this.retirementFailure,
            'replay_drain_unverified');
    }
    resume(): void {
        this.assertHeld(); this.holding = null; this.phase = 'open';
    }
}

function deferred(): {promise: Promise<void>; finish: () => void} {
    let finish!: () => void;
    const promise = new Promise<void>(resolve => { finish = resolve; });
    return {promise, finish};
}
async function selfTest(): Promise<void> {
    const gate = new S3ReplayLifecycleAdmission(), command = deferred(), old = deferred(), current = deferred();
    let cancelled = false, unloaded = false, held = false;
    gate.trackCommand(command.promise);
    gate.retire(() => old.promise);
    const pending = gate.hold(() => {
        assert.ok(cancelled); unloaded = true; gate.retire(() => current.promise);
    }, () => { cancelled = true; });
    void pending.then(() => { held = true; });
    assert.equal(gate.admitting, false);
    assert.throws(() => gate.trackCommand(Promise.resolve()), /admission_closed/);
    assert.throws(() => gate.hold(() => {}, () => {}), /admission_closed/);
    assert.throws(gate.assertHeld.bind(gate), /drain_unverified/);
    assert.equal(gate.holdOrJoin(() => { throw Error('double unload'); }, () => {}), pending);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(cancelled && !unloaded && !held);
    command.finish(); await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(unloaded && !held); old.finish(); await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(!held); current.finish(); await pending; gate.assertHeld();
    assert.throws(() => gate.retire(async () => {}), /not_admitted/);
    gate.resume(); assert.ok(gate.admitting);
    // Ordinary command failures are not resource failures; their work has
    // settled. The request handler owns error reporting.
    gate.trackCommand(Promise.reject(Error('invalid request')));
    await gate.hold(() => {}, () => {}); gate.assertHeld();
    console.log('R7D4B2 command admission, prior/current retirement, single drain, verified hold and resume: PASS');

    const bad = new S3ReplayLifecycleAdmission(), late = deferred();
    bad.retire(() => Promise.reject(Error('old resource closure failed')));
    await new Promise<void>(resolve => setImmediate(resolve));
    bad.retire(() => late.promise);
    const failed = bad.hold(() => {}, () => {});
    let settled = false; void failed.catch(() => { settled = true; });
    await new Promise<void>(resolve => setImmediate(resolve)); assert.ok(!settled);
    late.finish(); await assert.rejects(failed, /retirement_unverified.*old resource closure failed/);
    assert.ok(!bad.admitting); assert.throws(() => bad.resume(), /drain_unverified/);
    await assert.rejects(bad.holdOrJoin(() => {}, () => {}), /retirement_unverified/);
    const cancelFailure = new S3ReplayLifecycleAdmission();
    await assert.rejects(cancelFailure.hold(() => {}, () => { throw Error('cancel failed'); }), /retirement_unverified.*cancel failed/);
    assert.ok(!cancelFailure.admitting);
    const unloadFailure = new S3ReplayLifecycleAdmission(), pendingClose = deferred();
    const refused = unloadFailure.hold(() => {
        unloadFailure.retire(() => pendingClose.promise);
        throw Error('unload failed');
    }, () => {});
    let finished = false; void refused.catch(() => { finished = true; });
    await new Promise<void>(resolve => setImmediate(resolve)); assert.ok(!finished);
    pendingClose.finish(); await assert.rejects(refused, /retirement_unverified.*unload failed/);
    assert.ok(!unloadFailure.admitting);
    console.log('R7D4B2 sticky retirement failure, complete pending drain and failed cancellation refusal: PASS');
    console.log('Stage S3-R7D4B2 replay lifecycle admission: PASS (hardware NONE)');
}
if (require.main === module) void selfTest().catch(error => {
    console.error('Stage S3-R7D4B2 FAILED:', error); process.exitCode = 1;
});
