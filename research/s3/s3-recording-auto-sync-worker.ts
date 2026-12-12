import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { discoverS3RecordingWav } from './s3-recording-wav-discovery';
import { evaluateS3AutoSync } from './s3-recording-auto-sync-proposal';
import type { S3AutoSyncEvaluation } from './s3-recording-auto-sync-proposal';

// F9C8D5E2: read-only worker for the unified estimator. The caller owns
// admission, session identity, cancellation and the existing manual draft.
// Never persist a proposal or pass a browser-supplied file path here.
type Input = Readonly<{ root: string; recording: string; wav: string; telemetryStamp: string; wavStamp: string }>;
type Reply = { ok: true; result: S3AutoSyncEvaluation } | { ok: false; error: string };
function stamp(file: string): string {
    const s = fs.lstatSync(file, { bigint: true });
    assert.ok(s.isFile() && !s.isSymbolicLink() && s.size > 0n, 'Recording input is not a regular file.');
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
}
function capture(root: string, recording: string): Input {
    const found = discoverS3RecordingWav(root, recording);
    assert.ok(found.status === 'available' && found.selectedPath && found.selected, found.reason ?? 'WAV unavailable.');
    return { root, recording, wav: found.selectedPath, telemetryStamp: stamp(recording), wavStamp: stamp(found.selectedPath) };
}
function check(i: Input, result: S3AutoSyncEvaluation): void {
    assert.deepEqual(capture(i.root, i.recording), i, 'Recording inputs changed during automatic estimation.');
    assert.equal(result.recording, path.basename(i.recording));
    assert.equal(result.wav, path.basename(i.wav));
    assert.equal(result.telemetryStamp, i.telemetryStamp);
    assert.equal(result.wavStamp, i.wavStamp);
    assert.equal(result.proposal.requiresVisualAcceptance, true);
    if (result.proposal.status === 'proposed') {
        assert.ok(typeof result.proposal.offsetNs === 'string' && /^-?(0|[1-9]\d*)$/.test(result.proposal.offsetNs));
        assert.ok(result.proposal.method !== null);
    } else assert.equal(result.proposal.offsetNs, null);
}
// Recheck after the manual preview worker finishes, before publishing it.
export function verifyS3AutoSyncEvaluation(root: string, recording: string, result: S3AutoSyncEvaluation): void {
    check(capture(root, recording), result);
}
export function evaluateS3AutoSyncInWorker(root: string, recording: string): Promise<S3AutoSyncEvaluation> {
    const input = capture(root, recording);
    return new Promise((resolve, reject) => {
        const worker = new Worker(__filename, { workerData: input });
        let reply: Reply | null = null;
        let failure: Error | null = null;
        worker.once('message', (message: Reply) => { reply = message; });
        worker.once('error', error => { failure = error instanceof Error ? error : new Error(String(error)); });
        worker.once('exit', code => {
            if (failure !== null) { reject(failure); return; }
            if (code !== 0 || reply === null) { reject(new Error('Automatic synchronization worker failed.')); return; }
            if (reply.ok !== true) { reject(new Error(reply.error)); return; }
            try { check(input, reply.result); resolve(reply.result); }
            catch (error) { reject(error); }
        });
    });
}
if (!isMainThread && require.main === module) {
    let reply: Reply;
    try {
        const input = workerData as Input;
        assert.deepEqual(capture(input.root, input.recording), input, 'Recording inputs changed before worker start.');
        const result = evaluateS3AutoSync(input.root, input.recording);
        check(input, result);
        reply = { ok: true, result };
    } catch (error) { reply = { ok: false, error: String(error) }; }
    parentPort?.postMessage(reply);
} else if (isMainThread && require.main === module) {
    // Diagnostic CLI also admits saved recordings for read-only regression.
    // The dashboard requires missing sync.json BEFORE opening a new draft.
    void (async () => {
        for (const arg of process.argv.slice(2)) {
            const recording = path.resolve(arg), root = path.dirname(path.dirname(recording));
            const evaluated = await evaluateS3AutoSyncInWorker(root, recording);
            verifyS3AutoSyncEvaluation(root, recording, evaluated);
            console.log(JSON.stringify({
                recording: evaluated.recording, proposal: evaluated.proposal,
                decision: 'worker_proposal_only_no_calibration_written'
            }, null, 2));
        }
    })().catch(error => { console.error('F9C8D5E2 automatic worker FAILED:', error); process.exitCode = 1; });
}
