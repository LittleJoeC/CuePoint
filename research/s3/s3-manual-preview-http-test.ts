import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

// F9C8D4B2: opt-in smoke test against two completed real recordings.
// Starts its own offline server; never writes calibration or recording files.
const base = 'http://127.0.0.1:3768';
async function post(route: string, body: Record<string, unknown>, expected = 200): Promise<any> {
    const r = await fetch(base + '/api/replay/' + route, {
        method: 'POST', headers: {
            'Content-Type': 'application/json',
            'X-S3-Replay-Control': '1', Origin: base
        }, body: JSON.stringify(body), signal: AbortSignal.timeout(180000)
    });
    const text = await r.text();
    assert.equal(r.status, expected, `${route}: ${text.slice(0, 500)}`);
    return expected === 200 ? JSON.parse(text) : text;
}
async function status(): Promise<any> {
    const r = await fetch(base + '/api/replay/status', { signal: AbortSignal.timeout(2000) });
    assert.ok(r.ok);
    return r.json();
}
function near(actual: number, expected: number): void {
    assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) < 0.000001,
        `Expected ${expected}, received ${actual}`);
}
async function main(): Promise<void> {
    assert.equal(process.argv.length, 4, 'Provide uncalibrated JSONL path and calibrated JSONL path.');
    const [uncalibrated, calibrated] = process.argv.slice(2).map(p => path.resolve(p));
    assert.ok(fs.statSync(uncalibrated).isFile() && fs.statSync(calibrated).isFile());
    const missing = path.join(path.dirname(uncalibrated), 'sync.json');
    const saved = path.join(path.dirname(calibrated), 'sync.json');
    assert.ok(!fs.existsSync(missing), 'Use a session with no saved calibration.');
    const original = fs.readFileSync(saved);
    let existing = false;
    try { await fetch(base + '/api/replay/status', { signal: AbortSignal.timeout(1500) }); existing = true; }
    catch { /* no server detected */ }
    assert.ok(!existing, 'Close the running offline dashboard server before this test.');
    const child = spawn(process.execPath, [path.join(__dirname, 's3-dashboard-offline-replay-server.js')], { stdio: 'inherit' });
    let childError: Error | null = null;
    child.on('error', e => { childError = e; });
    try {
        let ready = false;
        for (let i = 0; i < 120; i++) {
            if (childError) throw childError;
            assert.equal(child.exitCode, null, 'Offline server exited during startup.');
            try { await status(); ready = true; break; } catch { await delay(250); }
        }
        assert.ok(ready, 'Offline server did not become ready.');
        const loaded = await post('load', { filename: path.basename(uncalibrated) });
        const token = loaded.sessionToken;
        assert.equal(loaded.audioSource.status, 'available');
        assert.equal(loaded.manualPreview, null);
        const validation = await post('calibration/validate', { sessionToken: token });
        assert.equal(validation.result.status, 'missing');
        assert.equal(validation.result.reason, 'no_calibration');
        const initial = await post('manual/begin', { sessionToken: token, offsetSeconds: '0' });
        const first = initial.manualPreview;
        assert.equal(first.mode, 'preview_only');
        assert.equal(first.state, 'ready');
        assert.equal(first.revision, 1);
        assert.equal(first.draft.calibration.offsetNs, '0');
        assert.equal(initial.audioPlan.state, 'unavailable');
        assert.equal(first.audioPlan.state, 'within_audio');
        assert.equal(first.audioPlan.shouldPlay, false);
        assert.ok(initial.snapshot.durationSeconds > 6 && first.audioPlan.durationSeconds > 6,
            'Test requires at least six seconds of overlapping audio and telemetry.');
        const identity = { sessionToken: token, previewId: first.previewId };
        const seek = await post('seek', { sessionToken: token, seconds: 5 });
        near(seek.manualPreview.audioPlan.targetSeconds, 5);
        const nudged = await post('manual/nudge', { ...identity, revision: 1, deltaMs: 100 });
        assert.equal(nudged.manualPreview.revision, 2);
        assert.equal(nudged.manualPreview.draft.calibration.offsetNs, '100000000');
        near(nudged.manualPreview.audioPlan.targetSeconds, 4.9);
        await post('manual/nudge', { ...identity, revision: 1, deltaMs: 100 }, 400);
        const set = await post('manual/set', { ...identity, revision: 2, offsetSeconds: '-0.2' });
        near(set.manualPreview.audioPlan.targetSeconds, 5.2);
        assert.equal(set.manualPreview.revision, 3);
        await post('manual/set', { ...identity, revision: 3, offsetSeconds: '14400' }, 400);
        assert.equal((await status()).manualPreview.revision, 3);
        assert.equal((await status()).audioIncluded, false);
        assert.ok(!fs.existsSync(missing));
        console.log('F9C8D4B2 HTTP preview-only admission, seek, exact nudges and stale revision refusal: PASS');

        await post('calibration/preview', { sessionToken: token }, 400);
        await post('manual/cancel', { ...identity, previewId: first.previewId + 1 }, 400);
        assert.equal((await post('manual/cancel', identity)).manualPreview, null);
        const again = await post('manual/begin', { sessionToken: token, offsetSeconds: '0' });
        assert.notEqual(again.manualPreview.previewId, first.previewId);
        await post('manual/nudge', { ...identity, revision: 1, deltaMs: 100 }, 400);
        const other = await post('load', { filename: path.basename(calibrated) });
        assert.equal(other.manualPreview, null);
        await post('manual/cancel', { sessionToken: token, previewId: again.manualPreview.previewId }, 400);
        await post('manual/begin', { sessionToken: other.sessionToken, offsetSeconds: '0' }, 400);
        const verified = await post('calibration/validate', { sessionToken: other.sessionToken });
        assert.equal(verified.result.status, 'available');
        assert.notEqual((await status()).audioPlan.state, 'unavailable');
        assert.ok(!fs.existsSync(missing));
        assert.deepEqual(fs.readFileSync(saved), original);
        console.log('F9C8D4B2 cancellation, session isolation, saved calibration protection and normal audio regression: PASS (hardware NONE)');
    } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill();
    }
}
if (require.main === module) {
    void main().catch(error => { console.error('F9C8D4B2 HTTP test FAILED:', error); process.exitCode = 1; });
}
