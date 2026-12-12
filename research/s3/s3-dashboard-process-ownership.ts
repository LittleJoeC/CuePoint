import * as assert from 'node:assert/strict';
import * as net from 'node:net';

// R7D4A: machine-local process exclusion, independent of recording paths.
// A single namespace intentionally covers all recording roots and aliases.
// This is not a NAS-wide lock, proof of remote owner death, or management
// admission by itself. No dashboard or management writer calls it yet.
const WINDOWS_PIPE = '\\\\.\\pipe\\StageLinQ-Research-Studio-Lifecycle-v1';
export type S3DashboardProcessOwnership = Readonly<{
    verify: () => void;
    release: (assertDrained: () => void) => Promise<void>;
}>;

// No application data or commands are accepted on the pipe. Its existence
// is the operating-system arbitration primitive, not an IPC control surface.
// The server stays referenced until its owner has drained all admitted work.
function acquire(endpoint: string): Promise<S3DashboardProcessOwnership> {
    return new Promise((resolve, reject) => {
        const server = net.createServer({pauseOnConnect: true}, socket => {
            socket.on('error', () => {});
            socket.destroy();
        });
        let state: 'starting' | 'owned' | 'closing' | 'closed' | 'failed' = 'starting';
        server.on('error', error => {
            const starting = state === 'starting';
            state = 'failed';
            if (starting) reject(error);
            // Unexpected errors invalidate admission. Never reacquire or
            // voluntarily drop exclusion while previously admitted work exists.
        });
        server.on('close', () => { if (state !== 'closing') state = 'failed'; });
        const verify = (): void => {
            assert.ok(state === 'owned' && server.listening && server.address() === endpoint,
                'dashboard_process_ownership_lost');
        };
        const release = async (assertDrained: () => void): Promise<void> => {
            assert.ok(typeof assertDrained === 'function', 'dashboard_drain_proof_required');
            verify();
            // A rejected drain check keeps ownership; this is not permission
            // to force shutdown. Concurrent release calls cannot both proceed.
            const result = assertDrained();
            assert.equal(result, undefined, 'dashboard_drain_proof_must_be_synchronous');
            verify();
            state = 'closing';
            await new Promise<void>((done, fail) => {
                server.close(error => {
                    if (error) { state = 'failed'; fail(error); }
                    else if (state !== 'closing') fail(Error('dashboard_process_ownership_lost'));
                    else { state = 'closed'; done(); }
                });
            });
        };
        try {
            server.listen({path: endpoint, exclusive: true}, () => {
                if (state !== 'starting') return;
                state = 'owned';
                try { verify(); resolve(Object.freeze({verify, release})); }
                catch (error) { state = 'failed'; server.close(); reject(error); }
            });
        } catch (error) { state = 'failed'; reject(error); }
    });
}

// The Windows named-pipe namespace is local to the host. The qualified
// Windows runtime must verify contention and crash-release behavior. A fixed
// name avoids a split gate for mapped drives, UNC paths or alternate roots.
export function acquireS3DashboardProcessOwnership(): Promise<S3DashboardProcessOwnership> {
    assert.equal(process.platform, 'win32', 'dashboard_process_ownership_requires_windows');
    // Do not allow inherited libuv pending-instance tuning to alter admission.
    assert.ok(!Object.keys(process.env).some(k => k.toUpperCase() === 'NODE_PENDING_PIPE_INSTANCES'),
        'dashboard_process_ownership_pending_instances_override');
    return acquire(WINDOWS_PIPE);
}

// Synthetic controls use the production pipe on Windows. Linux uses an
// abstract local socket (no filesystem residue) solely for isolated tests.
// No production caller can choose a different endpoint.
async function testAcquire(): Promise<S3DashboardProcessOwnership> {
    if (process.platform === 'win32') return acquireS3DashboardProcessOwnership();
    assert.equal(process.platform, 'linux', 'unsupported_test_platform');
    return acquire('\0StageLinQ-Research-Studio-Lifecycle-v1-test');
}

async function selfTest(): Promise<void> {
    const {spawn, spawnSync} = await import('node:child_process');
    const childArgs = (mode: string): string[] => [__filename, mode];
    const contender = (expected: number): void => {
        const r = spawnSync(process.execPath, childArgs('--contender'), {encoding:'utf8', timeout:30000, windowsHide:true});
        assert.equal(r.status, expected, r.stderr || String(r.error));
    };
    const owner = await testAcquire();
    try {
        owner.verify();
        await assert.rejects(testAcquire(), (e: NodeJS.ErrnoException) => e.code === 'EADDRINUSE' || e.code === 'EACCES');
        contender(3);
        await assert.rejects(owner.release(() => { throw Error('worker_still_active'); }), /worker_still_active/);
        owner.verify(); contender(3);
        console.log('R7D4A same-process and separate-process exclusion; refused drain retains ownership: PASS');
    } finally { await owner.release(() => {}); }
    assert.throws(owner.verify, /ownership_lost/);
    await assert.rejects(owner.release(() => {}), /ownership_lost/);
    contender(0);
    console.log('R7D4A explicit drained release and independent reacquisition: PASS');

    const child = spawn(process.execPath, childArgs('--holder'), {stdio:['ignore','pipe','pipe'], windowsHide:true});
    const closed = new Promise<void>((done, fail) => {
        child.once('error', fail); child.once('close', () => done());
    });
    let log = '', stderr = '';
    child.stderr.setEncoding('utf8'); child.stderr.on('data', s => { stderr += s; });
    try {
        await new Promise<void>((done, fail) => {
            const timer = setTimeout(() => fail(Error('ownership holder startup timeout: '+stderr)), 30000);
            const complete = (error?: Error): void => {
                clearTimeout(timer);
                if (error) fail(error); else done();
            };
            child.stdout.setEncoding('utf8');
            child.stdout.on('data', s => { log += s; if(log.split(/\r?\n/).includes('HOLDER READY')) complete(); });
            child.once('error', complete);
            child.once('close', () => complete(Error('holder exited before readiness: '+stderr)));
        });
        contender(3);
        // Force termination ONLY of this synthetic child, with no recording,
        // decoder, journal or real dashboard resources. Never do this to a
        // real Research Studio server.
        assert.ok(child.kill('SIGKILL'), 'synthetic_holder_termination_failed');
        await closed;
        contender(0);
        console.log('R7D4A OS releases process ownership after terminated synthetic owner: PASS');
    } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await closed;
    }
    console.log('Stage S3-R7D4A dashboard process ownership: PASS (hardware NONE)');
}

async function main(): Promise<void> {
    if (process.argv[2] === '--contender') {
        try { const gate = await testAcquire(); gate.verify(); await gate.release(() => {}); }
        catch (e) {
            const code = (e as NodeJS.ErrnoException).code;
            if (code !== 'EADDRINUSE' && code !== 'EACCES') throw e;
            process.exitCode = 3;
        }
    } else if (process.argv[2] === '--holder') {
        const gate = await testAcquire(); gate.verify(); console.log('HOLDER READY');
        // The referenced listener keeps this synthetic process alive.
    } else { assert.equal(process.argv.length, 2); await selfTest(); }
}
if (require.main === module) void main().catch(error => {
    console.error('Stage S3-R7D4A FAILED:', error); process.exitCode = 1;
});
