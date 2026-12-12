import * as assert from 'node:assert/strict';
import { reportS3Progress } from './s3-processing-progress';
import type { S3ProcessingProgress, S3ProgressSink } from './s3-processing-progress';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { buildS3RecordingWaveform, readS3RecordingWaveformDetail } from './s3-recording-waveform';
import type { S3Waveform } from './s3-recording-waveform';
import { extractS3RecordingActionTimeline } from './s3-recording-action-timeline';
import type { S3RecordingActionTimeline, S3CompactRecordingActionTimeline, S3BeatTimelinePoint } from './s3-recording-action-timeline';
import { discoverS3RecordingWav } from './s3-recording-wav-discovery';
import { sourceGuard } from './s3-recording-sync-persistence';
import type { S3SyncAudioIdentity } from './s3-recording-sync-v2';
import type { S3ReconstructionCalibrationContext } from './s3-reconstruction-calibration-draft';
import { S3_MAX_RECORDING_DURATION_NS } from './s3-recording-capacity';

// F9C8D4V3A. Native-coordinate, read-only visual evidence. A worker owns
// the cached index; neither indexing nor detail reads run on the replay loop.
// No clock conversion, playback mutation, draft edits, or sync.json writes.
const TAG = 'S3_VISUAL_CALIBRATION_V1';
const MAX_BINS = 2048;
const MAX_POINTS = 2048;
const MAX_NS = S3_MAX_RECORDING_DURATION_NS;
const DECKS = ['A', 'B', 'C', 'D'] as const;
const MIXER = [...DECKS, 'crossfader'] as const;
type Timed = Readonly<{ timeNs: string; order: number; bootstrap: boolean }>;
type Track = S3RecordingActionTimeline['tracks'][number];
type Motion = S3RecordingActionTimeline['transport']['A'][number];
type MotionSlice = Slice<Motion> & Readonly<{ following: Motion | null; observedThroughNs: string | null }>;
type PublicTrack = Omit<Track, 'networkPath'>;
type Slice<T> = Readonly<{ points: readonly T[]; preceding: T | null; total: number; dense: boolean; stride: number }>;
export type S3VisualWindowRequest = Readonly<{
    sessionToken: number;
    // Null means no overlap with this native timeline in the current viewport.
    audio: Readonly<{ startFrame: number; endFrame: number }> | null;
    telemetry: Readonly<{ startNs: string; endNs: string }> | null;
    bins: number;
}>;
type VisualSummaryBase = Readonly<{
    sessionToken: number; recordingFilename: string;
    sampleRate: number; channels: number; sampleFrames: number;
    telemetryDurationNs: string; eventCount: number; statePaths: readonly string[];
    mixerAssignmentRefused: boolean;
}>;
export type S3VisualSummary = VisualSummaryBase & Readonly<{wavFilename: string; bitsPerSample: number}>;
// Versioned FLAC uses the separately verified compressed waveform worker.
// The telemetry worker never invents WAV metadata or owns a decoder child.
export type S3VersionedVisualSummary = VisualSummaryBase & Readonly<{
    audioFilename: string; audioKind: 'wav' | 'flac'; bitsPerSample: number | null;
}>;
type VisualSummary = S3VisualSummary | S3VersionedVisualSummary;
function stamp(file: string): string {
    const s = fs.lstatSync(file);
    assert.ok(s.isFile() && !s.isSymbolicLink(), 'Visual input not a regular file.');
    return [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(':');
}
function ns(v: unknown): bigint {
    assert.ok(typeof v === 'string' && /^(0|[1-9]\d{0,13})$/.test(v), 'Invalid telemetry time.');
    const n = BigInt(v); assert.ok(n <= MAX_NS); return n;
}
// Access compact beat pages directly; never materialize the full series.
type PointSeries<T> = readonly T[] | Readonly<{ length: number; get(index: number): T }>;
function pointAt<T>(a: PointSeries<T>, index: number): T {
    return 'get' in a ? a.get(index) : a[index];
}
function lower<T extends Timed>(a: PointSeries<T>, n: bigint, inclusiveEnd = false): number {
    let lo = 0, hi = a.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1, t = BigInt(pointAt(a, mid).timeNs);
        if (t < n || (inclusiveEnd && t === n)) lo = mid + 1; else hi = mid;
    }
    return lo;
}
// Never pass sparsely sampled mixer/transport points off as continuous
// exact steps. Dense state/action lanes explicitly request a closer zoom.
// Beat observations may be sampled for overview only, with visible stride.
function slice<T extends Timed>(a: PointSeries<T>, start: bigint, end: bigint,
    carry: boolean, sample: boolean): Slice<T> {
    const i = lower(a, start), j = lower(a, end, true), total = j - i;
    const preceding = carry && i > 0 ? pointAt(a, i - 1) : null;
    const dense = total > MAX_POINTS;
    if (dense && !sample) return { points: [], preceding: null, total, dense, stride: 0 };
    const stride = Math.max(1, Math.ceil(total / MAX_POINTS));
    const points: T[] = [];
    for (let k = i; k < j; k += stride) points.push(pointAt(a, k));
    return { points, preceding, total, dense, stride };
}
// Carry the last confirmed state and the next event so a gap can terminate
// a displayed interval even if its discovery occurs outside the viewport.
function motionSlice(events: readonly Motion[], beats: PointSeries<S3BeatTimelinePoint>,
    start: bigint, end: bigint): MotionSlice {
    const part = slice(events, start, end, true, false);
    return {
        ...part, following: part.dense ? null : events[lower(events, end, true)] ?? null,
        observedThroughNs: beats.length ? pointAt(beats, beats.length - 1).timeNs : null
    };
}
function isVisualState(name: string): boolean {
    return /^\/Engine\/Deck[1-4]\/(Play|PlayState|ExternalMixerVolume)$/.test(name);
}
function publicTrack({ networkPath, ...p }: Track): PublicTrack { return p; }

class VisualIndex {
    readonly summary: VisualSummary;
    private readonly wav: S3Waveform | null;
    private readonly verifyVersioned?: () => void;
    private readonly timeline: S3CompactRecordingActionTimeline;
    private readonly wavPath: string;
    private readonly recordingStamp: string;
    private readonly wavStamp: string;
    constructor(private readonly root: string, private readonly recording: string, private readonly token: number,
        private readonly identity?: S3SyncAudioIdentity, progress?: S3ProgressSink, private readonly audioRecording:string=recording) {
        assert.ok(Number.isSafeInteger(token) && token > 0);
        if (identity) {
            assert.ok(identity.kind === 'wav' || identity.kind === 'flac', 'Unsupported visual audio.');
            const {found, guard} = sourceGuard(root, audioRecording, identity.filename);
            assert.ok(guard && found.selectedPath && guard.selected.bytes === identity.bytes &&
                guard.selected.formatHint === identity.kind, 'Versioned visual source changed.');
            this.wavPath = found.selectedPath;
            this.verifyVersioned = guard.verify;
        } else {
            const found = discoverS3RecordingWav(root, recording);
            assert.ok(found.status === 'available' && found.selectedPath && found.selected, 'No unambiguous session WAV.');
            this.wavPath = found.selectedPath;
        }
        this.recordingStamp = stamp(recording); this.wavStamp = stamp(this.wavPath);
        this.wav = identity?.kind === 'flac' ? null : buildS3RecordingWaveform(root, audioRecording, identity?.filename, progress);
        if (identity && this.wav) {
            const f = this.wav.format;
            assert.equal(this.wav.filename, identity.filename);
            assert.equal(f.fileBytes, identity.bytes);
            assert.equal(f.sampleRate, identity.sampleRate);
            assert.equal(f.sampleFrames, identity.sampleFrames);
            assert.equal(f.channels, identity.channels);
        }
        this.timeline = extractS3RecordingActionTimeline(recording, 'compact', progress);
        this.check();
        const f = this.wav?.format ?? identity!;
        const common: VisualSummaryBase = {
            sessionToken: token, recordingFilename: this.timeline.filename,
            sampleRate: f.sampleRate, channels: f.channels, sampleFrames: f.sampleFrames,
            telemetryDurationNs: this.timeline.durationNs, eventCount: this.timeline.eventCount,
            statePaths: this.timeline.stateLanes.filter(l => isVisualState(l.path)).map(l => l.path),
            mixerAssignmentRefused: this.timeline.mixerAssignmentRefused
        };
        this.summary = identity ? {...common, audioFilename: identity.filename, audioKind: identity.kind as 'wav' | 'flac',
            bitsPerSample: this.wav?.format.bitsPerSample ?? null} :
            {...common, wavFilename: this.wav!.filename, bitsPerSample: this.wav!.format.bitsPerSample};
    }
    check(): void {
        if (this.verifyVersioned) this.verifyVersioned();
        else {
            const found = discoverS3RecordingWav(this.root, this.recording);
            assert.ok(found.status === 'available' && found.selectedPath === this.wavPath,
                'Visual inputs changed; reopen recording.');
        }
        assert.ok(stamp(this.recording) === this.recordingStamp && stamp(this.wavPath) === this.wavStamp,
            'Visual inputs changed; reopen recording.');
    }
    window(req: S3VisualWindowRequest) {
        assert.ok(req && req.sessionToken === this.token, 'Stale visual session.');
        assert.ok(Number.isSafeInteger(req.bins) && req.bins >= 1 && req.bins <= MAX_BINS, 'Invalid bin budget.');
        assert.ok(req.audio !== null || req.telemetry !== null, 'Empty visual window.');
        this.check();
        const wav = this.wav, t = this.timeline;
        let audio: { startFrame: number; endFrame: number; framesPerBin: number; binCount: number; peaks: number[] } | null = null;
        if (req.audio !== null) {
            assert.ok(wav, 'Compressed waveform must use the verified FLAC worker.');
            const f = wav.format;
            const { startFrame: a, endFrame: b } = req.audio;
            assert.ok(Number.isSafeInteger(a) && Number.isSafeInteger(b) && a >= 0 && b > a && b <= f.sampleFrames, 'Invalid audio range.');
            const desired = Math.max(1, Math.ceil((b - a) / req.bins));
            const base = wav.levels[0];
            if (desired < base.framesPerBin && b - a <= 192000 * 30) {
                const d = readS3RecordingWaveformDetail(this.root, this.audioRecording, a, b, desired, this.identity?.filename);
                audio = { startFrame: a, endFrame: b, framesPerBin: desired, binCount: d.level.binCount, peaks: Array.from(d.level.peaks) };
            } else {
                // Include partially visible bins. Preserve their true native
                // coordinates instead of relabeling the first bin as a.
                const l = wav.levels.find(l => Math.ceil(b / l.framesPerBin) - Math.floor(a / l.framesPerBin) <= req.bins)
                    ?? wav.levels[wav.levels.length - 1];
                const i = Math.floor(a / l.framesPerBin), j = Math.min(l.binCount, Math.ceil(b / l.framesPerBin));
                audio = {
                    startFrame: i * l.framesPerBin, endFrame: Math.min(f.sampleFrames, j * l.framesPerBin),
                    framesPerBin: l.framesPerBin, binCount: j - i,
                    peaks: Array.from(l.peaks.subarray(i * f.channels * 2, j * f.channels * 2))
                };
            }
        }
        let telemetry: {
            startNs: string; endNs: string;
            mixer: Record<string, Slice<S3RecordingActionTimeline['mixer']['A'][number]>>;
            beats: Record<string, Slice<S3BeatTimelinePoint>>;
            transport: Record<string, MotionSlice>;
            tracks: Slice<PublicTrack>; sources: Slice<Timed>;
            states: { path: string; data: Slice<S3RecordingActionTimeline['stateLanes'][number]['points'][number]> }[];
        } | null = null;
        if (req.telemetry !== null) {
            const a = ns(req.telemetry.startNs), b = ns(req.telemetry.endNs);
            assert.ok(b > a && b <= ns(t.durationNs), 'Invalid telemetry range.');
            const mixer = Object.fromEntries(MIXER.map(k => [k, slice(t.mixer[k], a, b, true, false)]));
            const beats = Object.fromEntries(DECKS.map(k => [k, slice(t.beats[k], a, b, false, true)]));
            const tracks = slice(t.tracks, a, b, false, false);
            const transport = Object.fromEntries(DECKS.map(k => [k, motionSlice(t.transport[k], t.beats[k], a, b)]));
            telemetry = {
                startNs: a.toString(), endNs: b.toString(), mixer, beats, transport,
                tracks: { ...tracks, points: tracks.points.map(publicTrack), preceding: null },
                sources: slice(t.sourceChanges, a, b, false, false),
                states: t.stateLanes.filter(l => isVisualState(l.path)).map(l => ({ path: l.path, data: slice(l.points, a, b, true, false) }))
            };
        }
        this.check();
        return { sessionToken: this.token, audio, telemetry };
    }
}
export type S3VisualWindow = ReturnType<VisualIndex['window']>;
type Reply = { ok: true; value: VisualSummary | S3VisualWindow } | { ok: false; error: string };
if (!isMainThread && workerData?.tag === TAG) {
    try {
        const progress: S3ProgressSink | undefined = workerData.reportProgress ? value => parentPort!.postMessage({kind:'progress',value}) : undefined;
        const index = new VisualIndex(workerData.root, workerData.recording, workerData.token, workerData.identity, progress, workerData.audioRecording);
        parentPort!.on('message', (req: S3VisualWindowRequest) => {
            try { parentPort!.postMessage({ ok: true, value: index.window(req) } as Reply); }
            catch (e) { parentPort!.postMessage({ ok: false, error: String(e) } as Reply); }
        });
        parentPort!.postMessage({ ok: true, value: index.summary } as Reply);
    } catch (e) {
        parentPort!.postMessage({ ok: false, error: String(e) } as Reply);
        parentPort!.close();
    }
}

// Single outstanding request. Session switching disposes the worker, even
// if indexing is still running. The server will own this lifecycle in V3B.
export class StageS3VisualCalibrationData {
    private worker: Worker | null = null;
    private disposal: Promise<void> | null = null;
    private pending: { resolve: (v: VisualSummary | S3VisualWindow) => void; reject: (e: Error) => void } | null = null;
    private ready = false;
    private reconstructionVerify:(()=>void)|null=null;
    constructor(private readonly token: number) { assert.ok(Number.isSafeInteger(token) && token > 0); }
    private wait(): Promise<VisualSummary | S3VisualWindow> {
        assert.ok(this.pending === null, 'Visual request already in progress.');
        return new Promise((resolve, reject) => { this.pending = { resolve, reject }; });
    }
    private fail(e: Error): void {
        const p = this.pending; this.pending = null; this.ready = false; p?.reject(e);
    }
    async open(root: string, recording: string, progress?: S3ProgressSink): Promise<S3VisualSummary> {
        const result = await this.openInternal(root, recording, undefined, progress);
        assert.ok('wavFilename' in result, 'Unexpected versioned summary.');
        return result;
    }
    async openVersioned(root: string, recording: string, identity: S3SyncAudioIdentity, progress?: S3ProgressSink): Promise<S3VersionedVisualSummary> {
        const result = await this.openInternal(root, recording, identity, progress);
        assert.ok('audioFilename' in result, 'Unexpected legacy summary.');
        return result;
    }
    async openReconstruction(context:S3ReconstructionCalibrationContext,progress?:S3ProgressSink):Promise<S3VersionedVisualSummary>{
        assert.ok(this.worker===null&&this.disposal===null,'Visual worker already open or drain unverified.');
        context.verify();this.reconstructionVerify=context.verify;
        try{
            const result=await this.openInternal(context.root,context.recording,context.audioIdentity,progress,context.audioRecording);
            context.verify();assert.ok('audioFilename' in result,'Unexpected legacy summary.');return result;
        }catch(error){await this.dispose();throw error;}
    }
    private async openInternal(root: string, recording: string, identity?: S3SyncAudioIdentity, progress?: S3ProgressSink,audioRecording?:string): Promise<VisualSummary> {
        assert.ok(this.worker === null && this.disposal === null, 'Visual worker already open or drain unverified.');
        const w = new Worker(__filename, { workerData: { tag: TAG, root, recording, token: this.token, identity, audioRecording, reportProgress: !!progress } });
        this.worker = w;
        const promise = this.wait();
        w.on('message', (reply: Reply | {kind:'progress';value:S3ProcessingProgress}) => {
            if (this.worker !== w) return;
            if ('kind' in reply) { if (!this.ready && this.pending) reportS3Progress(progress, reply.value); return; }
            const p = this.pending; this.pending = null;
            if (!p) return;
            if (reply.ok === true) p.resolve(reply.value); else p.reject(new Error(reply.error));
        });
        w.on('error', e => { if (this.worker === w) this.fail(e instanceof Error ? e : new Error(String(e))); });
        w.on('exit', code => { if (this.worker === w) { this.worker = null; this.fail(new Error('Visual worker exited: ' + code)); } });
        try {
            const result = await promise as VisualSummary;
            assert.ok(this.worker === w && result.sessionToken === this.token);
            this.ready = true; return result;
        } catch (e) { if (this.worker === w) await this.dispose(); throw e; }
    }
    async window(req: S3VisualWindowRequest): Promise<S3VisualWindow> {
        assert.ok(this.worker && this.ready && req.sessionToken === this.token, 'No current visual index.');
        this.reconstructionVerify?.();
        const w = this.worker;
        const result = this.wait();
        try { w.postMessage(req); } catch (e) { this.fail(new Error(String(e))); }
        const value = await result as S3VisualWindow;
        assert.ok(this.worker === w && value.sessionToken === this.token, 'Stale visual response.');
        this.reconstructionVerify?.();return value;
    }
    dispose(): Promise<void> {
        if (this.disposal) return this.disposal;
        const w = this.worker; this.worker = null;this.reconstructionVerify=null;
        this.fail(new Error('Visual session disposed.'));
        if (!w) return Promise.resolve();
        const closing = w.terminate().then(() => {});
        this.disposal = closing;
        // Concurrent callers must await the same worker exit. A failed
        // termination is not proof that a replacement worker is safe.
        void closing.then(() => { if (this.disposal === closing) this.disposal = null; }, () => {});
        return closing;
    }
}

async function test(): Promise<void> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-visual-data-'));
    const name = 'StageS3-2000-01-01T00-00-00-000Z-a00002';
    const dir = path.join(root, name), recording = path.join(dir, name + '.jsonl'), file = path.join(dir, 'test.wav');
    const service = new StageS3VisualCalibrationData(7);
    try {
        fs.mkdirSync(dir);
        const rows: Record<string, unknown>[] = [
            { kind: 'recordingStarted', format: 'StageS1-compatible-telemetry', localElapsedNs: '0' },
            { kind: 'connected', deviceToken: 'test', localElapsedNs: '0' },
            { kind: 'stateMap', deviceToken: 'test', path: '/Mixer/CH1faderPosition', raw: { value: 0 }, bootstrapSnapshot: true, localElapsedNs: '0' },
            { kind: 'trackLoaded', deck: '1A', networkPath: 'private', title: 'Example', localElapsedNs: '100000000' },
            { kind: 'stateMap', deviceToken: 'test', path: '/Mixer/CH1faderPosition', raw: { value: 1.27 }, localElapsedNs: '500000000' },
            { kind: 'stateMap', deviceToken: 'test', path: '/Engine/Deck1/Play', raw: { value: true }, localElapsedNs: '500000000' },
            { kind: 'beatInfo', deviceToken: 'test', deck: 'A', beat: 2, bpm: 120, samplesRaw: 8000, verifiedLive: true, localElapsedNs: '750000000' },
            { kind: 'finished', recordsBeforeFinish: 7, localElapsedNs: '2000000000' }
        ];
        fs.writeFileSync(recording, rows.map(r => JSON.stringify({ generation: 1, ...r })).join('\n') + '\n');
        const frames = 16000, wave = Buffer.alloc(44 + frames * 2);
        wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8); wave.writeUInt32LE(16, 16);
        wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22); wave.writeUInt32LE(8000, 24); wave.writeUInt32LE(16000, 28);
        wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34); wave.write('data', 36); wave.writeUInt32LE(frames * 2, 40);
        wave.writeInt16LE(-16384, 44 + 10 * 2); wave.writeInt16LE(16384, 44 + 11 * 2); fs.writeFileSync(file, wave);
        const progress: S3ProcessingProgress[] = [];
        const s = await service.open(root, recording, value=>progress.push(value));
        for (const [phase,total] of [['index_wav',frames],['scan_telemetry',fs.statSync(recording).size]] as const) {
            const stage=progress.filter(p=>p.phase===phase);
            assert.ok(stage.length>=2);assert.equal(stage[0].completed,0);
            assert.equal(stage[stage.length-1].completed,total);assert.equal(stage[stage.length-1].total,total);
        }
        console.log('R6G1B2A visual worker WAV and telemetry exact progress totals: PASS');
        assert.equal(s.sampleFrames, frames); assert.equal(s.telemetryDurationNs, '2000000000');
        assert.deepEqual(s.statePaths, ['/Engine/Deck1/Play']);
        const req: S3VisualWindowRequest = { sessionToken: 7, bins: 128, audio: { startFrame: 0, endFrame: frames }, telemetry: { startNs: '0', endNs: s.telemetryDurationNs } };
        const v = await service.window(req);
        assert.ok(v.audio && v.audio.binCount <= 128 && v.audio.peaks[0] === -.5 && v.audio.peaks[1] === .5);
        assert.ok(v.telemetry); assert.equal(v.telemetry.mixer.A.points.length, 2);
        assert.ok(!('networkPath' in v.telemetry.tracks.points[0]));
        assert.equal(v.telemetry.beats.A.points[0].timeNs, '750000000');
        const eager = extractS3RecordingActionTimeline(recording);
        const compact = extractS3RecordingActionTimeline(recording, 'compact');
        for (const deck of DECKS) {
            assert.deepEqual(v.telemetry.beats[deck], slice(eager.beats[deck], 0n, 2000000000n, false, true));
            assert.deepEqual(v.telemetry.transport[deck], motionSlice(eager.transport[deck], eager.beats[deck], 0n, 2000000000n));
            assert.deepEqual(slice(compact.beats[deck], 750000000n, 750000000n, false, true),
                slice(eager.beats[deck], 750000000n, 750000000n, false, true));
        }
        console.log('R4B2B2A compact worker overview, equal-time and motion window parity: PASS (hardware NONE)');
        console.log('F9C8D4V3A worker index, bounded native overview and public event lanes: PASS');
        const d = await service.window({ ...req, audio: { startFrame: 10, endFrame: 12 }, telemetry: { startNs: '600000000', endNs: '1000000000' } });
        assert.equal(d.audio?.framesPerBin, 1); assert.deepEqual(d.audio?.peaks, [-.5, -.5, .5, .5]);
        assert.equal(d.telemetry?.mixer.A.preceding?.value, 1); assert.equal(d.telemetry?.mixer.A.points.length, 0);
        assert.equal(d.telemetry?.states[0].data.preceding?.value, true);
        assert.equal(ns(S3_MAX_RECORDING_DURATION_NS.toString()), S3_MAX_RECORDING_DURATION_NS);
        assert.throws(() => ns((S3_MAX_RECORDING_DURATION_NS + 1n).toString()));
        const dense = Array.from({ length: 5000 }, (_, i) => ({ timeNs: String(i), order: i, bootstrap: false }));
        assert.equal(slice(dense, 0n, 5000n, true, false).points.length, 0);
        assert.equal(slice(dense, 0n, 5000n, true, false).dense, true);
        assert.ok(slice(dense, 0n, 5000n, false, true).points.length <= MAX_POINTS);
        let reads = 0;
        const indexed = { length: dense.length, get: (i: number) => { reads++; return dense[i]; } };
        assert.deepEqual(slice(indexed, 0n, 5000n, false, true), slice(dense, 0n, 5000n, false, true));
        assert.ok(reads <= MAX_POINTS + 32, 'Compact overview must not expand the whole series.');
        assert.deepEqual(slice(indexed, 1000n, 1001n, true, false), slice(dense, 1000n, 1001n, true, false));
        console.log('F9C8D4V3A sample detail, preceding state and dense lane disclosure: PASS');
        const point = (n: number, kind: Motion['kind'], state: Motion['state']): Motion => ({
            timeNs: String(n), order: n, bootstrap: false, kind, state, previousState: 'unknown',
            previousTimeNs: String(n - 1), confirmedTimeNs: String(n + 1), previousSamples: 0, samplesRaw: 1, sampleRateHz: 8000
        });
        const events = [point(10, 'initial', 'stationary'), point(20, 'start_resume', 'forward'), point(90, 'gap', 'unknown')];
        const view = motionSlice(events, [{ timeNs: '100', order: 100, bootstrap: false, beat: 1, bpm: 120, samplesRaw: 1, verifiedLive: true }], 30n, 80n);
        assert.equal(view.preceding?.timeNs, '20'); assert.equal(view.following?.timeNs, '90');
        assert.equal(view.observedThroughNs, '100'); assert.equal(view.points.length, 0);
        assert.deepEqual(motionSlice(events, [], 0n, 20n).points.map(p => p.kind), ['initial', 'start_resume']);
        assert.equal(motionSlice(Array.from({ length: 2050 }, (_, i) => point(i + 1, 'gap', 'unknown')), [], 0n, 3000n).dense, true);
        assert.ok(v.telemetry?.transport.A); assert.equal(v.telemetry?.transport.A.observedThroughNs, '750000000');
        console.log('F9C8D4D4B transport window, preceding and following bounds, dense refusal: PASS (hardware NONE)');
        await assert.rejects(service.window({ ...req, sessionToken: 6 }));
        await assert.rejects(service.window({ ...req, bins: 9999 }));
        const pending = service.window(req); await assert.rejects(service.window(req)); await pending;
        fs.appendFileSync(file, Buffer.from([0])); await assert.rejects(service.window(req));
        await service.dispose(); await assert.rejects(service.window(req));
        assert.equal(fs.readdirSync(dir).length, 2);
        console.log('F9C8D4V3A stale, concurrent, changed-input and disposed request refusal: PASS (hardware NONE)');
    } finally { await service.dispose(); fs.rmSync(root, { recursive: true, force: true }); }
}
async function main(): Promise<void> {
    await test();
    if (process.argv[2]) {
        const recording = path.resolve(process.argv[2]);
        const service = new StageS3VisualCalibrationData(1);
        try {
            const s = await service.open(path.dirname(path.dirname(recording)), recording);
            const v = await service.window({
                sessionToken: 1, bins: 1024,
                audio: { startFrame: 0, endFrame: s.sampleFrames }, telemetry: { startNs: '0', endNs: s.telemetryDurationNs }
            });
            console.log(JSON.stringify({
                summary: s, audioBins: v.audio?.binCount,
                framesPerBin: v.audio?.framesPerBin,
                mixer: Object.fromEntries(Object.entries(v.telemetry?.mixer ?? {}).map(([k, l]) => [k, { total: l.total, dense: l.dense }])),
                beats: Object.fromEntries(Object.entries(v.telemetry?.beats ?? {}).map(([k, l]) => [k, { total: l.total, returned: l.points.length, stride: l.stride }])),
                stateLanes: v.telemetry?.states.map(l => ({ path: l.path, total: l.data.total, dense: l.data.dense }))
            }, null, 2));
        } finally { await service.dispose(); }
    }
}
if (isMainThread && require.main === module) main().catch(e => { console.error('F9C8D4V3A visual calibration data FAILED:', e); process.exitCode = 1; });
