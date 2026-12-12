import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { S3LibraryHandle } from './s3-multi-library-manager';
import type { StageS3LiveLibraryAcquisition } from './s3-live-library-acquisition';
import { parseS3LiveNetworkPath } from './s3-live-library-resolver';
import type { S3PreparedRecordingLibraries } from './s3-recording-library-metadata-acquisition';
import { artworkTestImages } from './s3-library-artwork-image';
import type { S3FetchedArtwork } from './s3-library-artwork-image';
import {
    saveS3MultiLibraryRecordingArtwork, readS3MultiLibraryRecordingArtwork,
    s3RecordingArtworkCandidateAccepted, S3ArtworkMetadataAdmissionError
} from './s3-multi-library-recording-artwork-store';
import type {
    S3MultiLibraryArtworkBinding, S3MultiLibraryArtworkInput,
    S3MultiLibraryArtworkReceipt
} from './s3-multi-library-recording-artwork-store';
import { saveS3MultiLibraryRecordingMetadata } from './s3-multi-library-recording-metadata-store';
import { StageS3LiveEventRecorder } from './s3-live-event-recorder';
import type { S3SdDisplayPadEntry } from './s3-sd-display-types';

// F10D3B: one optional collector per recording. observe() only queues an
// exact admitted path. All SQLite lookups and transfer work occur later.
// The host supplies the SAME serialized FileTransfer transaction wrapper
// as live display. No new connection, local fallback or browser dependency.
// Closing a collector never closes its borrowed host or transport.
const MAX_TRACKS = 512;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_DRAIN_MS = 8000;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const HASH = /^[0-9a-f]{64}$/;
const NAME = /^StageS3-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{6}\.jsonl$/;
type Prepared = Extract<S3PreparedRecordingLibraries, { status: 'ready' }>;
type Identity = Pick<S3MultiLibraryArtworkInput, 'networkPath' | 'sourceName' | 'revision' | 'sdTrackId'>;
type Admission = Readonly<{ identity: Identity; handle: S3LibraryHandle; relativePath: string }>;
type Payload = Omit<Extract<S3MultiLibraryArtworkInput, { status: 'ready' }>, keyof Identity> |
    Readonly<{ status: 'missing' | 'refused'; reason: string }>;
export type S3MultiLibraryRecordingArtworkSource = Readonly<{
    // Must check the current live owner AND exact remote snapshot handle.
    isCurrent(handle: S3LibraryHandle): boolean;
    resolve: StageS3LiveLibraryAcquisition['resolve'];
    // Must go through the host's shared serialized artwork transaction.
    readArtwork(handle: S3LibraryHandle, trackId: number): Promise<S3FetchedArtwork>;
}>;
function unavailable(status: 'missing' | 'refused', reason: string): Payload { return { status, reason }; }
function integer(value: number): boolean { return Number.isSafeInteger(value) && value > 0; }

// A short, bounded asynchronous retry budget applies ONLY before any
// artwork publication. Keep the sealed collected images through the retries.
const METADATA_RETRY_DELAYS_MS = [100, 250, 500, 1000] as const;
async function exportWithMetadataRetry(save: () => S3MultiLibraryArtworkReceipt,
    delay: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
    warn: (message: string) => void = message => console.warn(message)): Promise<S3MultiLibraryArtworkReceipt> {
    for (let attempt = 0; ; attempt++) {
        try { return save(); }
        catch (error) {
            if (!(error instanceof S3ArtworkMetadataAdmissionError) || !error.retryable ||
                attempt >= METADATA_RETRY_DELAYS_MS.length) throw error;
            const ms = METADATA_RETRY_DELAYS_MS[attempt];
            warn('R5B2 artwork metadata retry ' + (attempt + 1) + ': ' + error.message + '; delay=' + ms + 'ms');
            await delay(ms);
        }
    }
}
export class S3MultiLibraryRecordingArtworkCollector {
    private readonly admitted = new Map<string, Admission>();
    private readonly observed = new Map<string, S3MultiLibraryArtworkInput>();
    private readonly images = new Map<string, Payload>();
    private readonly queue: Admission[] = [];
    private readonly binding: S3MultiLibraryArtworkBinding;
    private bytes = 0;
    private worker: Promise<void> | null = null;
    private accepting = true;
    private sealed = false;
    private finishTask: Promise<S3MultiLibraryArtworkReceipt> | null = null;
    public constructor(private readonly directory: string, binding: S3MultiLibraryArtworkBinding,
        prepared: Prepared, private readonly source: S3MultiLibraryRecordingArtworkSource) {
        assert.ok(NAME.test(binding.recordingFilename) && HASH.test(binding.metadataSha256) &&
            UUID.test(binding.deviceToken) && UUID.test(binding.librarySessionId) && integer(binding.sourceSessionToken));
        assert.ok(prepared.status === 'ready' && prepared.timingAuthorized === false &&
            prepared.context.deviceToken === binding.deviceToken && prepared.context.sessionId === binding.librarySessionId &&
            prepared.sourceSessionToken === binding.sourceSessionToken && prepared.inputs.length <= 24);
        this.binding = Object.freeze({ ...binding });
        const revisions = new Set<string>(), sources = new Set<string>();
        for (const { handle, entries } of prepared.inputs) {
            const s = handle.scope;
            assert.ok(s.kind === 'remote' && s.deviceToken === binding.deviceToken &&
                s.sessionId === binding.librarySessionId && handle.timingAuthorized === false && UUID.test(handle.revision));
            const sourceKey = s.sourceName.normalize('NFC').toLowerCase().normalize('NFC');
            assert.ok(!revisions.has(handle.revision) && !sources.has(sourceKey));
            revisions.add(handle.revision); sources.add(sourceKey);
            const ids = new Set<number>(), paths = new Set<string>();
            for (const { metadata: m } of entries) {
                assert.ok(this.admitted.size < 50000 && m.provenance === 'SD_IMAGE_DISPLAY_ONLY' && integer(m.sdTrackId));
                const p = parseS3LiveNetworkPath(m.networkPath);
                assert.ok(p && p.deviceToken === binding.deviceToken && p.sourceName === s.sourceName);
                const canonical = p.relativePath.normalize('NFC').toLowerCase().normalize('NFC');
                assert.ok(!this.admitted.has(m.networkPath) && !ids.has(m.sdTrackId) && !paths.has(canonical));
                ids.add(m.sdTrackId); paths.add(canonical);
                const identity = Object.freeze({
                    networkPath: m.networkPath, sourceName: s.sourceName,
                    revision: handle.revision, sdTrackId: m.sdTrackId
                });
                this.admitted.set(m.networkPath, Object.freeze({ identity, handle, relativePath: p.relativePath }));
            }
        }
    }
    // No database, network or disk operations on the telemetry callback.
    public observe(key: unknown, token: number): void {
        if (!this.accepting || token !== this.binding.sourceSessionToken || typeof key !== 'string' ||
            this.observed.has(key) || this.observed.size >= MAX_TRACKS) return;
        const item = this.admitted.get(key); if (!item) return;
        this.observed.set(key, { ...item.identity, status: 'missing', reason: 'collection_not_completed' });
        this.queue.push(item); this.startWorker();
    }
    private current(h: S3LibraryHandle): boolean {
        try { return !this.sealed && this.source.isCurrent(h); } catch { return false; }
    }
    private async collect(item: Admission): Promise<Payload> {
        if (!this.current(item.handle)) return unavailable('refused', 'library_revision_retired');
        const match = this.source.resolve(item.identity.networkPath);
        if (!this.current(item.handle)) return unavailable('refused', 'library_revision_retired');
        if (match.status !== 'resolved') return unavailable('missing', 'track_unavailable');
        if (match.handle !== item.handle || match.networkPath !== item.identity.networkPath ||
            match.track.id !== item.identity.sdTrackId || match.track.path !== item.relativePath ||
            match.timingAuthorized !== false) return unavailable('refused', 'track_identity_mismatch');
        const id = match.track.artworkId;
        if (id === null) return unavailable('missing', 'artwork_not_indexed');
        if (!integer(id)) return unavailable('refused', 'invalid_artwork_identity');
        const key = `${item.handle.revision}:${id}`;
        const existing = this.images.get(key);
        if (existing) return existing;
        let result: S3FetchedArtwork;
        try { result = await this.source.readArtwork(item.handle, match.track.id); }
        catch { result = { status: 'unavailable', reason: 'transfer_failed' }; }
        // Even an otherwise valid result is unusable after stop timeout,
        // disconnect or replacement. Previously accepted images stay owned.
        if (!this.current(item.handle)) return unavailable('refused', 'library_revision_retired');
        let payload: Payload;
        if (result.status !== 'ready') payload = unavailable('missing', 'image_unavailable');
        else if (result.artworkId !== id ||
            !((result.origin === 'external-remote' && result.mimeType === 'image/jpeg') ||
                (result.origin === 'embedded' && result.mimeType === 'image/png')) ||
            !Buffer.isBuffer(result.bytes) ||
            !s3RecordingArtworkCandidateAccepted(result.mimeType, result.origin, result.bytes)) {
            payload = unavailable('refused', 'invalid_image_or_origin');
        } else if (this.bytes + result.bytes.length > MAX_BYTES) {
            payload = unavailable('refused', 'artwork_budget_exceeded');
        } else {
            payload = {
                status: 'ready', artworkId: id, mimeType: result.mimeType,
                origin: result.origin, bytes: Buffer.from(result.bytes)
            };
            this.bytes += payload.bytes.length;
        }
        // Reserve results (including failure) within this revision only.
        // No repeated requests for the same artwork on one recording.
        this.images.set(key, payload); return payload;
    }
    private startWorker(): void {
        if (this.sealed || this.worker !== null) return;
        this.worker = (async (): Promise<void> => {
            while (!this.sealed && this.queue.length > 0) {
                // Yield even when the image is embedded or already cached.
                await new Promise<void>(resolve => setImmediate(resolve));
                if (this.sealed) break;
                const item = this.queue.shift(); if (!item) break;
                let payload: Payload;
                try { payload = await this.collect(item); }
                catch { payload = unavailable('refused', 'artwork_collection_failed'); }
                if (!this.sealed) this.observed.set(item.identity.networkPath, { ...item.identity, ...payload });
            }
        })().finally(() => {
            this.worker = null;
            if (!this.sealed && this.queue.length > 0) this.startWorker();
        });
    }
    // Called AFTER recorder.stop(). A bounded drain never waits indefinitely
    // for FileTransfer. Sealed late results cannot modify the exported files.
    public finish(waitMs = MAX_DRAIN_MS): Promise<S3MultiLibraryArtworkReceipt> {
        if (this.finishTask !== null) return this.finishTask;
        assert.ok(Number.isInteger(waitMs) && waitMs >= 0 && waitMs <= MAX_DRAIN_MS);
        this.accepting = false;
        this.finishTask = this.finalize(waitMs); return this.finishTask;
    }
    private async finalize(waitMs: number): Promise<S3MultiLibraryArtworkReceipt> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            if (this.worker !== null && waitMs > 0) {
                await Promise.race([this.worker, new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); })]);
            }
        } finally {
            this.sealed = true; this.queue.length = 0;
            if (timer !== undefined) clearTimeout(timer);
        }
        try {
            const inputs = [...this.observed.values()];
            return await exportWithMetadataRetry(() => saveS3MultiLibraryRecordingArtwork(this.directory, this.binding, inputs));
        } finally {
            this.observed.clear(); this.admitted.clear(); this.images.clear(); this.bytes = 0;
        }
    }
}

// Hardware-free tests use the real recorder, v2 writer and v2 artwork
// reader. The borrowed live resolver and serialized transfer are fixtures.
async function selfTest(): Promise<void> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-v2-art-collector-'));
    const recorder = new StageS3LiveEventRecorder(root, 'session');
    const token = 7, context = { deviceToken: randomUUID(), sessionId: randomUUID() }, info = randomUUID();
    const sources = ['Library A (SD)', 'Library B (SD)', 'Identical (USB)'];
    const handles: S3LibraryHandle[] = sources.map(sourceName => Object.freeze({
        scope: Object.freeze({ kind: 'remote' as const, ...context, sourceName }), revision: randomUUID(),
        informationUuid: info, sha256: 'a'.repeat(64), imageBytes: 4096, timingAuthorized: false
    }));
    const key = (lib: number, name: string): string => `net://${context.deviceToken}/${sources[lib]}/Engine Library/Music/${name}.flac`;
    const names = [['Same', 'Shared', 'Other', 'NoArt', 'BadId', 'BadOrigin', 'Missing', 'Throw'], ['Same'], ['Same']];
    const inputs = handles.map((handle, i) => ({
        handle, entries: names[i].map((name, j): S3SdDisplayPadEntry => ({
            metadata: {
                sdTrackId: j + 1, networkPath: key(i, name), title: name, artist: 'Fixture', album: null,
                performanceStatus: 'missing', hasTrackData: false, hasQuickCues: false, hasLoops: false,
                provenance: 'SD_IMAGE_DISPLAY_ONLY'
            }, pads: null
        }))
    }));
    const prepared: Prepared = {
        status: 'ready', context, sourceSessionToken: token, inputs,
        summaries: [], refusedLibraries: 0, timingAuthorized: false
    };
    const fixtureImages = artworkTestImages();
    let active = handles.slice(), mismatch = false, calls = 0, inFlight = 0, peak = 0;
    let block: Promise<void> | null = null, notify: (() => void) | null = null;
    let resolves = 0;
    const source: S3MultiLibraryRecordingArtworkSource = {
        isCurrent: h => active.includes(h),
        resolve: p => {
            resolves++;
            for (const lib of inputs) {
                const e = lib.entries.find(x => x.metadata.networkPath === p);
                if (!e) continue;
                const m = e.metadata;
                return {
                    status: 'resolved', networkPath: m.networkPath, handle: mismatch ? handles[1] : lib.handle,
                    timingAuthorized: false, track: {
                        id: m.sdTrackId, path: `Music/${m.title}.flac`, title: m.title,
                        artist: m.artist, album: null, artworkId: m.title === 'NoArt' ? null : m.title === 'Shared' ? 1 : m.sdTrackId
                    }
                };
            }
            return { status: 'unavailable', reason: 'TRACK_UNAVAILABLE' };
        },
        readArtwork: async (h, id) => {
            calls++; peak = Math.max(peak, ++inFlight); notify?.();
            try {
                if (block) await block;
                if (h === handles[0] && id === 8) throw Error('fixture transfer failure');
                if (h === handles[0] && id === 7) return { status: 'unavailable', reason: 'fixture missing' };
                if (h === handles[0] && id === 6) return { status: 'ready', artworkId: id, origin: 'external-local', mimeType: 'image/jpeg', bytes: fixtureImages.jpegA };
                if (h === handles[0] && id === 5) return { status: 'ready', artworkId: 99, origin: 'external-remote', mimeType: 'image/jpeg', bytes: fixtureImages.jpegA };
                if (h === handles[1]) return { status: 'ready', artworkId: id, origin: 'embedded', mimeType: 'image/png', bytes: fixtureImages.png };
                return { status: 'ready', artworkId: id, origin: 'external-remote', mimeType: 'image/jpeg', bytes: id === 3 ? fixtureImages.jpegB : fixtureImages.jpegA };
            } finally { inFlight--; }
        }
    };
    function start() {
        const started = recorder.start(token), filename = started.filename!, directory = recorder.recordingDirectory!;
        const receipt = saveS3MultiLibraryRecordingMetadata(directory, filename, token, context.deviceToken, prepared, p => p === prepared);
        assert.ok(receipt.status === 'saved');
        assert.ok(recorder.record('connected', { deviceToken: context.deviceToken, bootstrapSnapshot: true }));
        assert.ok(recorder.record('bootstrapSnapshot', {
            sourceSessionToken: token, sourceDeviceToken: context.deviceToken,
            schema: 'StageS3-F9C4A3-bootstrap-v1', bootstrapSnapshot: true, recordingMetadata: receipt
        }));
        const binding: S3MultiLibraryArtworkBinding = {
            recordingFilename: filename, sourceSessionToken: token,
            deviceToken: context.deviceToken, librarySessionId: context.sessionId, metadataSha256: receipt.sha256
        };
        return {
            collector: new S3MultiLibraryRecordingArtworkCollector(directory, binding, prepared, source),
            file: path.join(directory, filename), directory
        };
    }
    try {
        const first = start(), c = first.collector;
        c.observe(key(0, 'Same'), token + 1); c.observe(key(0, 'Unknown'), token);
        c.observe(key(0, 'same'), token); assert.equal(resolves, 0);
        for (const [i, group] of names.entries()) for (const name of group) c.observe(key(i, name), token);
        c.observe(key(0, 'Same'), token);
        assert.equal(resolves, 0); assert.equal(calls, 0); // no I/O from observe
        assert.equal((await recorder.stop()).state, 'idle');
        const finishing = c.finish(); assert.equal(c.finish(), finishing);
        const result = await finishing;
        assert.equal(result.tracks, 10); assert.equal(result.savedTracks, 5); assert.equal(result.uniqueImages, 4);
        assert.equal(calls, 8); assert.equal(peak, 1);
        const loaded = readS3MultiLibraryRecordingArtwork(first.file); assert.equal(loaded.status, 'available');
        const joe = loaded.lookup(key(0, 'Same'))!, nick = loaded.lookup(key(1, 'Same'))!, other = loaded.lookup(key(2, 'Same'))!;
        assert.equal(joe.artworkName, loaded.lookup(key(0, 'Shared'))?.artworkName);
        assert.notEqual(joe.artworkName, other.artworkName); assert.equal(joe.sha256, other.sha256);
        assert.equal(nick.mimeType, 'image/png'); assert.equal(joe.mimeType, 'image/jpeg');
        assert.deepEqual(loaded.artworkBytes(nick.artworkName!)?.bytes, fixtureImages.png);
        assert.equal(loaded.lookup(key(0, 'NoArt'))?.status, 'missing');
        assert.equal(loaded.lookup(key(0, 'BadId'))?.status, 'refused');
        assert.equal(loaded.lookup(key(0, 'BadOrigin'))?.status, 'refused');
        assert.equal(loaded.lookup(key(0, 'Missing'))?.status, 'missing');
        assert.equal(loaded.lookup(key(0, 'Throw'))?.status, 'missing');
        console.log('Observed-only collection, serialized reads, scoped reuse and independent JPEG/PNG persistence: PASS');
        // Wrong handle is rejected before a transfer. A retired library
        // cannot supply an image, but other current libraries remain usable.
        const second = start(); mismatch = true; calls = 0;
        second.collector.observe(key(0, 'Same'), token);
        await new Promise<void>(resolve => setImmediate(resolve));
        mismatch = false; active = [handles[1], handles[2]];
        second.collector.observe(key(0, 'Shared'), token); second.collector.observe(key(1, 'Same'), token);
        await recorder.stop(); await second.collector.finish();
        const isolated = readS3MultiLibraryRecordingArtwork(second.file);
        assert.equal(isolated.lookup(key(0, 'Same'))?.reason, 'track_identity_mismatch');
        assert.equal(isolated.lookup(key(0, 'Shared'))?.reason, 'library_revision_retired');
        assert.equal(isolated.lookup(key(1, 'Same'))?.status, 'saved'); assert.equal(calls, 1);
        console.log('Wrong identity, retired revision and optional image failure isolation: PASS');
        active = handles.slice();
        const third = start(); let release!: () => void;
        block = new Promise<void>(r => { release = r; });
        const entered = new Promise<void>(r => { notify = r; });
        third.collector.observe(key(0, 'Same'), token); await entered; notify = null;
        third.collector.observe(key(1, 'Same'), token);
        await recorder.stop();
        const expired = await third.collector.finish(0);
        const dir = path.join(third.directory, expired.directory), manifest = path.join(dir, 'manifest.json');
        const before = fs.readFileSync(manifest); assert.equal(expired.savedTracks, 0); assert.equal(expired.tracks, 2);
        release(); block = null; await new Promise<void>(r => setImmediate(r));
        third.collector.observe(key(2, 'Same'), token);
        assert.deepEqual(fs.readFileSync(manifest), before); assert.deepEqual(fs.readdirSync(dir), ['manifest.json']);
        const fourth = start(); let releaseRetired!: () => void;
        block = new Promise<void>(r => { releaseRetired = r; });
        const enteredRetired = new Promise<void>(r => { notify = r; });
        fourth.collector.observe(key(0, 'Same'), token); await enteredRetired; notify = null;
        active = [handles[1], handles[2]]; releaseRetired(); block = null;
        await recorder.stop(); await fourth.collector.finish();
        assert.equal(readS3MultiLibraryRecordingArtwork(fourth.file).lookup(key(0, 'Same'))?.reason, 'library_revision_retired');
        console.log('Idempotent finish, bounded drain, late responses and session retirement: PASS');
        let attempts = 0;
        const delays: number[] = [], warnings: string[] = [];
        const pause = async (ms: number): Promise<void> => { delays.push(ms); };
        const warn = (s: string): void => { warnings.push(s); };
        assert.equal(await exportWithMetadataRetry(() => {
            if (++attempts <= 2) throw new S3ArtworkMetadataAdmissionError('telemetry_read_transient_ebusy');
            return result;
        }, pause, warn), result);
        assert.equal(attempts, 3); assert.deepEqual(delays, [100, 250]); assert.equal(warnings.length, 2);
        attempts = 0; delays.length = 0;
        await assert.rejects(exportWithMetadataRetry(() => {
            attempts++; throw new S3ArtworkMetadataAdmissionError('companion_read_transient_snapshot_changed');
        }, pause, warn), /snapshot_changed/);
        assert.equal(attempts, 5); assert.deepEqual(delays, [100, 250, 500, 1000]);
        attempts = 0; delays.length = 0;
        for (const error of [new S3ArtworkMetadataAdmissionError('companion_integrity_validation_failed'),
            new Error('post-publication failure')]) {
            await assert.rejects(exportWithMetadataRetry(() => { attempts++; throw error; }, pause, warn), error);
        }
        assert.equal(attempts, 2); assert.deepEqual(delays, []);
        console.log('R5B2 bounded metadata retry, exhaustion and nonretryable refusal: PASS (hardware NONE)');
    } finally { await recorder.stop(); fs.rmSync(root, { recursive: true, force: true }); }
    console.log('S3-F10D3B independent recording artwork collector: PASS (hardware NONE)');
}
if (require.main === module) void selfTest().catch(error => { console.error(error); process.exitCode = 1; });
