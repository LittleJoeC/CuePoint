import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { S3PreparedRecordingLibraries } from './s3-recording-library-metadata-acquisition';
import type { StageS3LiveLibraryDashboardHost } from './s3-live-library-dashboard-host';
import { S3MultiLibraryRecordingArtworkCollector } from './s3-multi-library-recording-artwork-collector';
import type { S3MultiLibraryArtworkReceipt } from './s3-multi-library-recording-artwork-store';
import { saveS3MultiLibraryRecordingMetadata, readS3MultiLibraryRecordingMetadata } from './s3-multi-library-recording-metadata-store';
import type { S3MultiLibraryRecordingReceipt } from './s3-multi-library-recording-metadata-store';
import { StageS3LiveEventRecorder } from './s3-live-event-recorder';
import type { S3RecordingStatus } from './s3-live-event-recorder';
import { artworkTestImages } from './s3-library-artwork-image';
import type { S3SdDisplayPadEntry } from './s3-sd-display-types';
import type { S3LibraryHandle } from './s3-multi-library-manager';

// F10D4B: asynchronous preparation precedes recorder.start. Once the
// source is revalidated, opening the recorder and emitting its startup
// receipt/seeds is a single synchronous transaction in the HTTP handler.
// No await between those events; no metadata-dependent clock changes.
export class StageS3RecordingStartGate {
    private running = false;
    public get pending(): boolean { return this.running; }
    public async run<T extends object>(adapter: T, current: () => T | null,
        prepare: () => Promise<S3PreparedRecordingLibraries>,
        start: (prepared: S3PreparedRecordingLibraries) => void): Promise<'started' | 'busy' | 'source_changed'> {
        if (this.running) return 'busy';
        if (current() !== adapter) return 'source_changed';
        this.running = true;
        try {
            let prepared: S3PreparedRecordingLibraries;
            try { prepared = await prepare(); }
            catch { prepared = { status: 'refused', reason: 'RECORDING_PREPARATION_FAILED', timingAuthorized: false }; }
            // Also covers shutdown, request cancellation and loss of freshness.
            if (current() !== adapter) return 'source_changed';
            start(prepared);
            return 'started';
        } finally { this.running = false; }
    }
}

type Host = Pick<StageS3LiveLibraryDashboardHost, 'isRecordingLibrariesCurrent' | 'recordingArtworkSource'>;
export type S3LiveRecordingArtworkCapture = Readonly<{
    observe(key: unknown, token: number): void;
    finish(): Promise<S3MultiLibraryArtworkReceipt>;
    revoke(): void;
}>;
// R5B: check duration even when no new telemetry packet arrives.
export function needsS3LiveRecordingFinalization(recorder: Pick<StageS3LiveEventRecorder, 'checkDuration' | 'snapshot'>,
    owned: boolean, nowNs: bigint = process.hrtime.bigint()): boolean {
    recorder.checkDuration(nowNs);
    const state = recorder.snapshot(nowNs).state;
    return state === 'stopping' || (state === 'error' && owned);
}

// Publish artwork only after successful telemetry closure. Revoke even
// when optional artwork export fails.
export async function finishS3LiveRecordingArtwork(result: S3RecordingStatus,
    collector: Pick<S3LiveRecordingArtworkCapture, 'finish' | 'revoke'> | null): Promise<S3MultiLibraryArtworkReceipt | null> {
    if (collector === null) return null;
    try {
        if (result.state === 'idle' &&
            (result.completion === 'completed' || result.completion === 'capacity_limited')) {
            return await collector.finish();
        }
        return null;
    } finally { collector.revoke(); }
}
// No legacy fallback. Only a saved v2 companion and the exact current
// host-prepared catalog permit artwork capture. The per-recording gate
// revokes pending transfers on a telemetry error without closing the host.
export function createS3LiveRecordingArtwork(directory: string, recordingFilename: string,
    token: number, deviceToken: string, prepared: S3PreparedRecordingLibraries,
    receipt: S3MultiLibraryRecordingReceipt, host: Host): S3LiveRecordingArtworkCapture | null {
    if (prepared.status !== 'ready' || receipt.status !== 'saved' ||
        receipt.librarySessionId !== prepared.context.sessionId || receipt.filename !== recordingFilename.replace(/\.jsonl$/, '.metadata.json') ||
        !host.isRecordingLibrariesCurrent(prepared)) return null;
    const source = host.recordingArtworkSource(prepared);
    if (!source) return null;
    let enabled = true;
    const collector = new S3MultiLibraryRecordingArtworkCollector(directory, {
        recordingFilename, sourceSessionToken: token, deviceToken,
        librarySessionId: receipt.librarySessionId, metadataSha256: receipt.sha256
    }, prepared, {
        isCurrent: handle => enabled && source.isCurrent(handle),
        resolve: key => enabled ? source.resolve(key) : { status: 'unavailable', reason: 'STALE_SNAPSHOT' },
        readArtwork: (handle, id) => enabled ? source.readArtwork(handle, id) :
            Promise.resolve({ status: 'unavailable', reason: 'Recording artwork capture revoked' })
    });
    return Object.freeze({
        observe: (key: unknown, owner: number) => { if (enabled) collector.observe(key, owner); },
        finish: () => collector.finish(),
        revoke: () => { enabled = false; }
    });
}

async function selfTest(): Promise<void> {
    const gate = new StageS3RecordingStartGate();
    const adapter = {}, replacement = {};
    let active: object | null = adapter;
    const missing: S3PreparedRecordingLibraries = { status: 'missing', reason: 'NO_CURRENT_REMOTE_LIBRARIES', timingAuthorized: false };
    let calls = 0, starts = 0, release!: (v: S3PreparedRecordingLibraries) => void;
    const first = gate.run(adapter, () => active, () => { calls++; return new Promise(resolve => { release = resolve; }); },
        p => { assert.equal(p, missing); starts++; });
    assert.equal(gate.pending, true);
    assert.equal(await gate.run(adapter, () => active, async () => { calls++; return missing; }, () => { starts++; }), 'busy');
    assert.equal(calls, 1); assert.equal(starts, 0);
    active = replacement; release(missing); assert.equal(await first, 'source_changed'); assert.equal(starts, 0);
    assert.equal(gate.pending, false);
    active = adapter;
    assert.equal(await gate.run(adapter, () => active, async () => { throw Error('optional'); }, p => {
        assert.equal(p.status, 'refused'); starts++;
    }), 'started');
    assert.equal(starts, 1);
    await assert.rejects(gate.run(adapter, () => active, async () => missing, () => { throw Error('startup write failed'); }));
    assert.equal(gate.pending, false);
    assert.equal(await gate.run(adapter, () => active, async () => { active = null; return missing; }, () => { starts++; }), 'source_changed');
    assert.equal(starts, 1);
    console.log('Single start reservation, source revalidation, optional failure and cleanup: PASS');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-live-recording-start-'));
    const recorder = new StageS3LiveEventRecorder(root, 'session');
    const token = 7, context = { deviceToken: randomUUID(), sessionId: randomUUID() };
    const handles: S3LibraryHandle[] = ['A (SD)', 'B (USB)'].map((sourceName): S3LibraryHandle => ({
        scope: { kind: 'remote', ...context, sourceName }, revision: randomUUID(), informationUuid: null,
        sha256: 'a'.repeat(64), imageBytes: 4096, timingAuthorized: false
    }));
    const keys = ['A (SD)', 'B (USB)'].map(n => `net://${context.deviceToken}/${n}/Engine Library/Music/Same.flac`);
    const prepared: S3PreparedRecordingLibraries = { status: 'ready', context, sourceSessionToken: token,
        inputs: handles.map((handle, i): { handle: S3LibraryHandle; entries: S3SdDisplayPadEntry[] } => ({ handle, entries: [{ metadata: {
            sdTrackId: 1, networkPath: keys[i], title: 'Track', artist: 'Test', album: null,
            performanceStatus: 'missing' as const, hasTrackData: false, hasQuickCues: false, hasLoops: false,
            provenance: 'SD_IMAGE_DISPLAY_ONLY' as const
        }, pads: null }] })), summaries: [], refusedLibraries: 0, timingAuthorized: false };
    const images = artworkTestImages();
    let reads = 0, enabled = true;
    const host: Host = {
        isRecordingLibrariesCurrent: p => enabled && p === prepared,
        recordingArtworkSource: p => p === prepared ? {
            isCurrent: h => enabled && handles.includes(h),
            resolve: key => {
                const i = keys.indexOf(key ?? '');
                return i < 0 ? { status: 'unavailable', reason: 'TRACK_UNAVAILABLE' } : {
                    status: 'resolved', handle: handles[i], networkPath: keys[i], timingAuthorized: false,
                    track: { id: 1, path: 'Music/Same.flac', title: 'Track', artist: 'Test', album: null, artworkId: 1 }
                };
            },
            readArtwork: async h => { reads++; return h === handles[0] ? {
                status: 'ready', artworkId: 1, origin: 'external-remote', mimeType: 'image/jpeg', bytes: images.jpegA
            } : { status: 'ready', artworkId: 1, origin: 'embedded', mimeType: 'image/png', bytes: images.png }; }
        } : null
    };
    const open = (catalog: S3PreparedRecordingLibraries) => {
        const started = recorder.start(token), dir = recorder.recordingDirectory!, name = started.filename!;
        const receipt = saveS3MultiLibraryRecordingMetadata(dir, name, token, context.deviceToken, catalog, host.isRecordingLibrariesCurrent);
        assert.ok(recorder.record('connected', { deviceToken: context.deviceToken, bootstrapSnapshot: true }));
        assert.ok(recorder.record('bootstrapSnapshot', { sourceSessionToken: token, sourceDeviceToken: context.deviceToken,
            schema: 'StageS3-F9C4A3-bootstrap-v1', bootstrapSnapshot: true, recordingMetadata: receipt }));
        const capture = createS3LiveRecordingArtwork(dir, name, token, context.deviceToken, catalog, receipt, host);
        return { dir, name, receipt, capture };
    };
    try {
        const first = open(prepared); assert.equal(first.receipt.status, 'saved'); assert.ok(first.capture);
        for (const key of keys) { assert.ok(recorder.record('trackLoaded', { networkPath: key })); first.capture.observe(key, token); }
        const completed = await recorder.stop();
        assert.equal(completed.state, 'idle');
        const art = await finishS3LiveRecordingArtwork(completed, first.capture);
        assert.ok(art);
        assert.equal(art.savedTracks, 2); assert.equal(art.uniqueImages, 2); assert.equal(reads, 2);
        const telemetry = path.join(first.dir, first.name);
        assert.equal(readS3MultiLibraryRecordingMetadata(telemetry).status, 'available');
        const events = fs.readFileSync(telemetry, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        assert.deepEqual(events.map(e => e.kind), ['recordingStarted', 'connected', 'bootstrapSnapshot', 'trackLoaded', 'trackLoaded', 'finished']);
        console.log('Real v2 receipt, startup order and independent JPEG/PNG companion capture: PASS');
        const second = open(missing); assert.equal(second.receipt.status, 'missing'); assert.equal(second.capture, null);
        await recorder.stop(); assert.equal(readS3MultiLibraryRecordingMetadata(path.join(second.dir, second.name)).reason, 'writer_current_library_catalog_unavailable');
        const third = open(prepared); assert.ok(third.capture);
        third.capture.observe(keys[0], token); third.capture.revoke();
        third.capture.observe(keys[1], token); await new Promise<void>(resolve => setImmediate(resolve));
        await recorder.stop(); assert.equal(reads, 2);
        assert.ok(!fs.existsSync(path.join(third.dir, third.name.replace(/\.jsonl$/, '.artwork'))));
        enabled = false; const fourth = open(prepared); assert.equal(fourth.receipt.status, 'refused'); assert.equal(fourth.capture, null);
        await recorder.stop();
        console.log('Telemetry-only fallback, revoked artwork and stale catalog refusal: PASS');

        enabled = true;
        const fifth = open(prepared); assert.ok(fifth.capture);
        for (const key of keys) {
            assert.ok(recorder.record('trackLoaded', { networkPath: key }));
            fifth.capture.observe(key, token);
        }
        assert.equal(needsS3LiveRecordingFinalization(recorder, true), false);
        assert.equal(needsS3LiveRecordingFinalization(recorder, true,
            process.hrtime.bigint() + 21600000000001n), true);
        assert.equal(recorder.snapshot().state, 'stopping');
        assert.throws(() => recorder.start(token));
        const closed = await recorder.stop();
        assert.equal(closed.completion, 'capacity_limited');
        assert.equal(closed.stopReason, 'duration_limit');
        assert.equal(recorder.snapshot(process.hrtime.bigint() + 1000000000n).elapsedSeconds, closed.elapsedSeconds);
        const capacityArt = await finishS3LiveRecordingArtwork(closed, fifth.capture);
        assert.ok(capacityArt);
        assert.equal(capacityArt.savedTracks, 2);
        assert.equal(capacityArt.uniqueImages, 2);
        assert.equal(readS3MultiLibraryRecordingMetadata(path.join(fifth.dir, fifth.name)).status, 'available');
        assert.equal(needsS3LiveRecordingFinalization(recorder, false), false);
        let revoked = 0, attempted = 0;
        await assert.rejects(finishS3LiveRecordingArtwork(closed, {
            finish: async () => { attempted++; throw Error('Injected artwork export failure'); },
            revoke: () => { revoked++; }
        }), /Injected artwork/);
        assert.equal(revoked, 1);
        assert.equal(attempted, 1);
        const sixth = open(missing); assert.equal(sixth.capture, null);
        assert.equal(recorder.record('stateMap', { raw: 'x'.repeat(256 * 1024) }), false);
        assert.equal(needsS3LiveRecordingFinalization(recorder, true), true);
        const failed = await recorder.stop();
        assert.equal(failed.completion, 'failed');
        assert.equal(await finishS3LiveRecordingArtwork(failed, {
            finish: async () => { attempted++; throw Error('Unexpected publication'); },
            revoke: () => { revoked++; }
        }), null);
        assert.equal(revoked, 2);
        assert.equal(attempted, 1);
        assert.equal(needsS3LiveRecordingFinalization(recorder, false), false);
        console.log('R5B quiet capacity stop, artwork publication, export failure isolation and failed-session revocation: PASS (hardware NONE)');
    } finally { await recorder.stop(); fs.rmSync(root, { recursive: true, force: true }); }
    console.log('S3-F10D4B live recording activation controls: PASS (hardware NONE)');
}
if (require.main === module) void selfTest().catch(error => { console.error(error); process.exitCode = 1; });
