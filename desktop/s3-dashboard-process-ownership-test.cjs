'use strict';
// R7D4B3: exercise the actual offline dashboard and the live dashboard's
// pre-runtime gate. The live probe exits BEFORE hardware initialization.
// Only empty disposable recording roots are supplied to these processes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const {spawn} = require('node:child_process');
const BASE = 'http://127.0.0.1:3768';
const READY = 'F9C5A2 offline dashboard: ' + BASE;
const LIVE_PROBE = 'R7D4B3 live dashboard ownership probe: PASS (hardware NONE)';
const CLEAN = 'F9C9B offline dashboard shutdown complete.';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function deadline(promise, label, ms = 180000) {
    let timer;
    return Promise.race([promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(label + ' timeout')), ms);
    })]).finally(() => clearTimeout(timer));
}
async function main() {
    assert.equal(process.platform, 'win32', 'Windows named-pipe integration test required');
    assert.equal(process.argv.length, 2);
    const backend = path.resolve(__dirname, '..');
    const compiled = path.join(backend, 'dist', 'research', 's3');
    const {acquireS3DashboardProcessOwnership} = require(path.join(compiled, 's3-dashboard-process-ownership.js'));
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 's3-r7d4b3-ownership-'));
    const roots = [path.join(temp, 'Recording Root A'), path.join(temp, 'Recording Root B')];
    const children = [];
    const blocker = net.createServer(socket => socket.destroy());
    let parentOwner = null;
    const env = {...process.env};
    for (const key of Object.keys(env)) {
        if (['S3_DESKTOP_RECORDING_ROOT', 'S3_DESKTOP_LIBRARY_SETTINGS', 'S3_DESKTOP_REPLAY_RUNTIME',
            'ELECTRON_RUN_AS_NODE', 'FFREPORT'].includes(key.toUpperCase())) delete env[key];
    }
    function launch(mode, root) {
        const live = mode === 'live-probe';
        assert.ok(live || mode === 'offline');
        assert.ok(roots.includes(root));
        const script = path.join(compiled, live ? 's3-dashboard-live-artwork-server.js' : 's3-dashboard-offline-replay-server.js');
        const child = spawn(process.execPath, [script, '--desktop', ...(live ? ['--ownership-probe-only'] : [])], {
            cwd: backend, env: {...env, S3_DESKTOP_RECORDING_ROOT: root},
            stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true
        });
        const entry = {child, mode, log: '', ready: false, error: null, exited: null};
        children.push(entry);
        child.stdin.on('error', () => {});
        child.on('error', e => { entry.error = e; });
        let partial = '';
        child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
        child.stdout.on('data', chunk => {
            entry.log = (entry.log + chunk).slice(-64000);
            const lines = (partial + chunk).split(/\r?\n/); partial = lines.pop().slice(-4096);
            if (lines.some(line => line.trim() === READY)) entry.ready = true;
        });
        child.stderr.on('data', chunk => { entry.log = (entry.log + chunk).slice(-64000); });
        entry.exited = new Promise(resolve => child.once('close', (code, signal) => resolve({code, signal})));
        return entry;
    }
    async function expectExit(entry, code, evidence) {
        const result = await deadline(entry.exited, entry.mode + ' exit');
        assert.ifError(entry.error);
        assert.equal(result.signal, null, entry.log);
        assert.equal(result.code, code, entry.log);
        assert.match(entry.log, evidence);
    }
    async function expectContended(mode, root) {
        const entry = launch(mode, root);
        await expectExit(entry, 1, /EADDRINUSE|EACCES/);
        assert.match(entry.log, /StageLinQ-Research-Studio-Lifecycle-v1/);
        assert.equal(entry.ready, false, entry.log);
        assert.ok(!entry.log.includes(LIVE_PROBE), entry.log);
    }
    async function waitReady(entry) {
        await deadline((async () => {
            while (!entry.ready) {
                if (entry.error || entry.child.exitCode !== null || entry.child.signalCode !== null)
                    throw Error('Offline dashboard exited before readiness: ' + entry.log);
                await sleep(30);
            }
        })(), 'offline dashboard readiness');
    }
    async function assertParentRefused() {
        await assert.rejects(async () => {
            const unexpected = await acquireS3DashboardProcessOwnership();
            await unexpected.release(() => {});
            throw Error('Unexpected competing process ownership');
        }, e => e.code === 'EADDRINUSE' || e.code === 'EACCES');
    }
    async function getStatus() {
        const response = await fetch(BASE + '/api/replay/status', {signal: AbortSignal.timeout(10000)});
        assert.equal(response.status, 200);
        return response.json();
    }
    try {
        for (const root of roots) fs.mkdirSync(root);
        // Preflight: refuse to interfere with an already running Studio.
        parentOwner = await acquireS3DashboardProcessOwnership();
        await parentOwner.release(() => {}); parentOwner = null;
        await new Promise((resolve, reject) => {
            blocker.once('error', reject); blocker.listen(3768, '127.0.0.1', resolve);
        });
        const failed = launch('offline', roots[0]);
        await expectExit(failed, 1, /EADDRINUSE/);
        assert.match(failed.log, /127\.0\.0\.1:3768/);
        assert.equal(failed.ready, false);
        // A failed HTTP bind must drain and release its named pipe; a
        // leaked referenced listener would prevent the process from exiting.
        parentOwner = await acquireS3DashboardProcessOwnership();
        await parentOwner.release(() => {}); parentOwner = null;
        await new Promise((resolve, reject) => blocker.close(e => e ? reject(e) : resolve()));
        console.log('R7D4B3 failed HTTP startup, no readiness, clean gate reacquisition: PASS');

        const active = launch('offline', roots[0]);
        await waitReady(active);
        let status = await getStatus(); assert.equal(status.loaded, false);
        await assertParentRefused();
        await expectContended('offline', roots[1]);
        await expectContended('live-probe', roots[1]);
        console.log('R7D4B3 actual offline dashboard excludes independent offline and live startup across roots: PASS');

        const unload = await fetch(BASE + '/api/replay/unload', {
            method: 'POST', headers: {'Content-Type':'application/json', 'Origin':BASE, 'X-S3-Replay-Control':'1'},
            body: JSON.stringify({sessionToken:status.sessionToken}), signal: AbortSignal.timeout(10000)
        });
        assert.equal(unload.status, 200); const next = await unload.json();
        assert.equal(next.loaded, false); assert.notEqual(next.sessionToken, status.sessionToken);
        status = await getStatus(); assert.equal(status.sessionToken, next.sessionToken);
        await assertParentRefused();
        assert.equal((await fetch(BASE + '/', {signal: AbortSignal.timeout(10000)})).status, 200);
        console.log('R7D4B3 unload retains exclusive process ownership and dashboard availability: PASS');

        active.child.stdin.end('quit\n');
        await expectExit(active, 0, /F9C9B offline dashboard shutdown complete\./);
        assert.ok(active.log.includes(CLEAN));
        const probe = launch('live-probe', roots[1]);
        await expectExit(probe, 0, /R7D4B3 live dashboard ownership probe: PASS/);
        parentOwner = await acquireS3DashboardProcessOwnership();
        await parentOwner.release(() => {}); parentOwner = null;
        for (const root of roots) assert.deepEqual(fs.readdirSync(root), [], 'Unexpected recording-root mutation');
        console.log('R7D4B3 verified offline shutdown, live probe reacquisition and untouched recording roots: PASS');
        console.log('Stage S3-R7D4B3 dashboard ownership activation: PASS (hardware NONE)');
    } catch (error) {
        for (const p of children) console.error('[' + p.mode + ']\n' + p.log);
        throw error;
    } finally {
        if (parentOwner) await parentOwner.release(() => {});
        if (blocker.listening) await new Promise(resolve => blocker.close(resolve));
        for (const p of children) {
            if (p.child.exitCode === null && p.child.signalCode === null) p.child.stdin.end('quit\n');
            try { await deadline(p.exited, 'fixture cleanup', 30000); }
            catch (error) {
                // Failure-only fallback for OWNED, hardware-free test children
                // with empty disposable recording roots. Never kill a real
                // Research Studio process or a backend using user recordings.
                p.child.kill(); await p.exited; throw error;
            }
        }
        fs.rmSync(temp, {recursive:true, force:true});
    }
}
main().catch(error => { console.error('Stage S3-R7D4B3 FAILED:', error); process.exitCode = 1; });
