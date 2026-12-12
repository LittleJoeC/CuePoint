import * as assert from 'node:assert/strict';
import { S3ProgressCounter } from './s3-processing-progress';
import type { S3ProgressSink } from './s3-processing-progress';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { S3_MAX_TELEMETRY_BYTES, S3_MAX_TELEMETRY_EVENTS, S3_MAX_RECORDING_DURATION_NS } from './s3-recording-capacity';

// F9C8D4V2: read-only visual calibration evidence. All times are recorded
// host observations, relative to the first JSONL event, not audible timing.
// Raw evidence remains intact. D4D4A adds separately labeled source-motion
// observations, not authenticated Play presses, audible timing or clock promotion.
// Run in a background worker when integrated with the dashboard.
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_LINE = 256 * 1024;
const MAX_NS = 14_400_000_000_000n;
const MAX_EVENTS = 2_000_000;
const MAX_PATHS = 4096;
// Separate compact-timeline evidence budgets. Count every retained object,
// including derived reset/motion points, not merely incoming JSONL events.
// Text is budgeted in UTF-16 code units (conservative two bytes per unit).
// These are admission limits, not a guarantee of exact V8 heap usage.
const MAX_RETAINED_POINTS = 1_000_000;
const MAX_RETAINED_TEXT_UNITS = 32 * 1024 * 1024;
class RetainedEvidenceBudget {
    private points = 0;
    private units = 0;
    constructor(private readonly pointLimit = MAX_RETAINED_POINTS,
        private readonly textLimit = MAX_RETAINED_TEXT_UNITS) { }
    charge(points: number, ...strings: (string | null)[]): void {
        const units = strings.reduce((n, s) => n + (s?.length ?? 0), 0);
        assert.ok(this.points + points <= this.pointLimit, 'Compact timeline retained evidence point limit.');
        assert.ok(this.units + units <= this.textLimit, 'Compact timeline retained evidence text limit.');
        this.points += points; this.units += units;
    }
}
const DECKS = ['A', 'B', 'C', 'D'] as const;
type Deck = typeof DECKS[number];
type Row = Record<string, unknown>;
type Scalar = number | boolean | string | null;
type Timed = Readonly<{ timeNs: string; order: number; bootstrap: boolean }>;
export type S3MixerTimelinePoint = Timed & Readonly<{ value: number | null }>;
export type S3BeatTimelinePoint = Timed & Readonly<{
    beat: number; bpm: number; samplesRaw: number; verifiedLive: boolean;
}>;
export type S3SourceMotionState = 'unknown' | 'stationary' | 'forward' | 'reverse';
export type S3SourceMotionEvent = Timed & Readonly<{
    kind: 'initial' | 'start_resume' | 'pause_stop' | 'direction_change' | 'discontinuity' | 'gap';
    state: S3SourceMotionState;
    previousState: S3SourceMotionState;
    // First observed transition and its preceding packet bound. Confirmation
    // may arrive later: do not confuse it with the observed event timestamp.
    previousTimeNs: string; confirmedTimeNs: string;
    previousSamples: number; samplesRaw: number;
    sampleRateHz: number | null;
}>;
export type S3TrackTimelinePoint = Timed & Readonly<{
    kind: 'trackLoaded' | 'nowPlaying'; deck: Deck; title: string | null;
    artist: string | null; networkPath: string | null;
}>;
export type S3StateTimelinePoint = Timed & Readonly<{ value: Scalar; scalarAvailable: boolean }>;
export type S3StateTimelineLane = Readonly<{
    path: string; observations: number; points: readonly S3StateTimelinePoint[];
}>;
export type S3RecordingActionTimeline<B = readonly S3BeatTimelinePoint[]> = Readonly<{
    filename: string; durationNs: string; eventCount: number;
    // Absent for legacy completed sessions; never synthesize a finished row.
    completion?: 'interrupted';
    mixer: Readonly<Record<Deck | 'crossfader', readonly S3MixerTimelinePoint[]>>;
    beats: Readonly<Record<Deck, B>>;
    tracks: readonly S3TrackTimelinePoint[];
    transport: Readonly<Record<Deck, readonly S3SourceMotionEvent[]>>;
    stateLanes: readonly S3StateTimelineLane[];
    sourceChanges: readonly Timed[];
    ignoredForeignEvents: number; invalidBeatPackets: number;
    mixerAssignmentRefused: boolean;
}>;
// R4B2B1: explicit, read-only compact sequence. Keep the eager array API
// unchanged for existing consumers until their own integration is validated.
export type S3CompactBeatSeries = Readonly<{
    length: number;
    storageBytes: number;
    get(index: number): S3BeatTimelinePoint;
}> & Iterable<S3BeatTimelinePoint>;
export type S3CompactRecordingActionTimeline = S3RecordingActionTimeline<S3CompactBeatSeries>;
const BEAT_PAGE_POINTS = 4096;
const BEAT_POINT_BYTES = 4 * Float64Array.BYTES_PER_ELEMENT + Uint32Array.BYTES_PER_ELEMENT + Uint8Array.BYTES_PER_ELEMENT;
type BeatPage = {
    values: Float64Array; orders: Uint32Array; flags: Uint8Array;
};
class CompactBeatBuilder {
    private readonly pages: BeatPage[] = [];
    private count = 0;
    private sealed = false;
    append(p: S3BeatTimelinePoint): void {
        assert.ok(!this.sealed, 'Compact beat series already sealed.');
        const time = Number(p.timeNs);
        assert.ok(Number.isSafeInteger(time) && time >= 0 && String(time) === p.timeNs &&
            Number.isSafeInteger(p.order) && p.order >= 0 && p.order <= 0xffffffff,
            'Compact beat coordinate outside exact storage range.');
        assert.ok(Number.isFinite(p.beat) && Number.isFinite(p.bpm) && Number.isFinite(p.samplesRaw));
        const i = this.count % BEAT_PAGE_POINTS;
        if (i === 0) this.pages.push({ values: new Float64Array(BEAT_PAGE_POINTS * 4),
            orders: new Uint32Array(BEAT_PAGE_POINTS), flags: new Uint8Array(BEAT_PAGE_POINTS) });
        const page = this.pages[this.pages.length - 1], at = i * 4;
        page.values[at] = time;
        page.values[at + 1] = p.beat;
        page.values[at + 2] = p.bpm;
        page.values[at + 3] = p.samplesRaw;
        page.orders[i] = p.order;
        page.flags[i] = (p.bootstrap ? 1 : 0) | (p.verifiedLive ? 2 : 0);
        this.count++;
    }
    finish(): S3CompactBeatSeries {
        assert.ok(!this.sealed, 'Compact beat series already sealed.');
        this.sealed = true;
        const pages = this.pages, length = this.count;
        const get = (index: number): S3BeatTimelinePoint => {
            assert.ok(Number.isSafeInteger(index) && index >= 0 && index < length, 'Compact beat index outside series.');
            const page = pages[Math.floor(index / BEAT_PAGE_POINTS)], i = index % BEAT_PAGE_POINTS, at = i * 4;
            // Return the original public shape; no view exposes mutable pages.
            return Object.freeze({ timeNs: String(page.values[at]), order: page.orders[i],
                bootstrap: (page.flags[i] & 1) !== 0, beat: page.values[at + 1], bpm: page.values[at + 2],
                samplesRaw: page.values[at + 3], verifiedLive: (page.flags[i] & 2) !== 0 });
        };
        return Object.freeze({ length, storageBytes: pages.length * BEAT_PAGE_POINTS * BEAT_POINT_BYTES,
            get, *[Symbol.iterator](): IterableIterator<S3BeatTimelinePoint> {
                for (let i = 0; i < length; i++) yield get(i);
            } });
    }
}

function text(v: unknown): string | null {
    return typeof v === 'string' && v.length > 0 && v.length <= 4096 ? v : null;
}
function num(v: unknown): number | null {
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
function scalar(raw: unknown): { value: Scalar; scalarAvailable: boolean } {
    const v = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as Row).value : raw;
    if (v === null || typeof v === 'boolean' || num(v) !== null ||
        (typeof v === 'string' && v.length <= 4096)) return { value: v as Scalar, scalarAvailable: true };
    return { value: null, scalarAvailable: false };
}
// StageLinQ's boolean StateMap payload uses `state`, unlike numeric values.
// Limit the interpretation to the two known transport paths.
function stateScalar(name: string, raw: unknown): ReturnType<typeof scalar> {
    if (/^\/Engine\/Deck[1-4]\/(Play|PlayState)$/.test(name) && raw !== null &&
        typeof raw === 'object' && !Array.isArray(raw)) {
        const r = raw as Row;
        if (typeof r.state === 'boolean') {
            if ('value' in r && r.value !== r.state) return { value: null, scalarAvailable: false };
            return { value: r.state, scalarAvailable: true };
        }
    }
    return scalar(raw);
}

// Conservative offline evidence policy; not a claim about device latency.
// Three consecutive intervals confirm motion or stationarity, backdated to
// the first observation. A gap or discontinuity clears the known state.
const MOTION_CONFIRM = 3;
const MAX_MOTION_GAP_NS = 250_000_000n;
const MOTION_EPSILON_SAMPLES = 0.5;
const MAX_MOTION_RATE_MULTIPLE = 16;
type MotionCandidate = {
    state: Exclude<S3SourceMotionState, 'unknown'>;
    before: S3BeatTimelinePoint; first: S3BeatTimelinePoint; count: number
};
class SourceMotionTracker {
    readonly events: S3SourceMotionEvent[] = [];
    private previous: S3BeatTimelinePoint | null = null;
    private state: S3SourceMotionState = 'unknown';
    private candidate: MotionCandidate | null = null;
    private rate: number | null = null;
    constructor(private readonly budget: RetainedEvidenceBudget | null = null) { }
    private event(kind: S3SourceMotionEvent['kind'], state: S3SourceMotionState,
        at: Timed, before: S3BeatTimelinePoint, samples: number, confirmed: Timed): void {
        this.budget?.charge(1, at.timeNs, before.timeNs, confirmed.timeNs);
        this.events.push(Object.freeze({
            ...at, kind, state, previousState: this.state,
            previousTimeNs: before.timeNs, confirmedTimeNs: confirmed.timeNs,
            previousSamples: before.samplesRaw, samplesRaw: samples, sampleRateHz: this.rate
        }));
        this.state = state;
    }
    reset(at: Timed, clearRate = false): void {
        if (this.previous && this.state !== 'unknown')
            this.event('gap', 'unknown', at, this.previous, this.previous.samplesRaw, at);
        this.previous = null; this.candidate = null; this.state = 'unknown';
        if (clearRate) this.rate = null;
    }
    setRate(at: Timed, value: Scalar): void {
        const next = typeof value === 'number' && Number.isSafeInteger(value) &&
            value >= 8000 && value <= 384000 ? value : null;
        if (next !== this.rate) { this.reset(at); this.rate = next; }
    }
    packet(p: S3BeatTimelinePoint): void {
        if (!p.verifiedLive || p.bootstrap) { this.reset(p); return; }
        const before = this.previous;
        if (!before) { this.previous = p; return; }
        const dt = BigInt(p.timeNs) - BigInt(before.timeNs);
        const delta = p.samplesRaw - before.samplesRaw;
        if (dt === 0n && Math.abs(delta) <= MOTION_EPSILON_SAMPLES) return;
        if (dt <= 0n || dt > MAX_MOTION_GAP_NS) {
            this.reset(p); this.previous = p; return;
        }
        this.previous = p;
        // If no verified sample rate is available, do not infer a jump from a
        // guessed rate. Motion is still an observed direction, not a Play press.
        if (this.rate !== null && Math.abs(delta) >
            this.rate * Number(dt) / 1e9 * MAX_MOTION_RATE_MULTIPLE + 256) {
            this.event('discontinuity', 'unknown', p, before, p.samplesRaw, p);
            this.candidate = null; return;
        }
        const direction = Math.abs(delta) <= MOTION_EPSILON_SAMPLES ? 'stationary' : delta > 0 ? 'forward' : 'reverse';
        if (direction === this.state) { this.candidate = null; return; }
        if (this.candidate?.state !== direction)
            this.candidate = { state: direction, before, first: p, count: 1 };
        else this.candidate.count++;
        const c = this.candidate;
        if (c.count < MOTION_CONFIRM) return;
        const kind = this.state === 'unknown' ? 'initial' : direction === 'stationary' ? 'pause_stop' :
            this.state === 'stationary' ? 'start_resume' : 'direction_change';
        this.event(kind, direction, c.first, c.before, c.first.samplesRaw, p);
        this.candidate = null;
    }
}
function mixerValue(raw: unknown): number | null {
    const v = num(scalar(raw).value);
    return v !== null && v >= 0 && v <= 1.27 ? v / 1.27 : null;
}
function deckName(v: unknown): Deck | null {
    return typeof v === 'string' && /^[ABCD]$/.test(v) ? v as Deck : null;
}
function trackDeck(v: unknown): Deck | null {
    return typeof v === 'string' && /^1[ABCD]$/.test(v) ? v[1] as Deck : null;
}
function same(a: fs.Stats, b: fs.Stats): boolean {
    return b.isFile() && !b.isSymbolicLink() && a.dev === b.dev && a.ino === b.ino &&
        a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

// recording must be an admitted server-side path (never browser-supplied).
// R1C: completed or clean, connected generation-1 prefixes. Preserve ordering
// at equal times and stop at the last actual record, not an inferred deck stop.
export function extractS3RecordingActionTimeline(recording: string): S3RecordingActionTimeline;
export function extractS3RecordingActionTimeline(recording: string, storage: 'compact', progress?: S3ProgressSink): S3CompactRecordingActionTimeline;
export function extractS3RecordingActionTimeline(recording: string, storage: 'eager' | 'compact' = 'eager', progress?: S3ProgressSink):
    S3RecordingActionTimeline<readonly S3BeatTimelinePoint[] | S3CompactBeatSeries> {
    assert.ok(storage === 'eager' || storage === 'compact', 'Unsupported timeline storage.');
    const file = path.resolve(recording);
    assert.ok(/\.jsonl$/i.test(file), 'Expected a JSONL recording.');
    const before = fs.lstatSync(file);
    const large = storage === 'compact';
    const maxBytes = large ? S3_MAX_TELEMETRY_BYTES : MAX_BYTES;
    const maxEvents = large ? S3_MAX_TELEMETRY_EVENTS : MAX_EVENTS;
    const maxNs = large ? S3_MAX_RECORDING_DURATION_NS : MAX_NS;
    const budget = large ? new RetainedEvidenceBudget() : null;
    assert.ok(before.isFile() && !before.isSymbolicLink() && before.size > 0 && before.size <= maxBytes);
    const counter = progress ? new S3ProgressCounter(progress,'scan_telemetry',before.size) : undefined;
    const mixer: Record<Deck | 'crossfader', S3MixerTimelinePoint[]> = { A: [], B: [], C: [], D: [], crossfader: [] };
    const beats: Record<Deck, S3BeatTimelinePoint[]> = { A: [], B: [], C: [], D: [] };
    const compact = storage === 'compact' ? { A: new CompactBeatBuilder(), B: new CompactBeatBuilder(),
        C: new CompactBeatBuilder(), D: new CompactBeatBuilder() } : null;
    const tracks: S3TrackTimelinePoint[] = [];
    const motion = {
        A: new SourceMotionTracker(budget), B: new SourceMotionTracker(budget),
        C: new SourceMotionTracker(budget), D: new SourceMotionTracker(budget)
    };
    const sourceChanges: Timed[] = [];
    const lanes = new Map<string, { observations: number; points: S3StateTimelinePoint[] }>();
    let count = 0, first = 0n, last = 0n, finished = false;
    let observedTelemetry = false;
    let token: string | null = null, assignmentRefused = false, everRefused = false;
    let ignoredForeignEvents = 0, invalidBeatPackets = 0;
    const pushMixer = (lane: Deck | 'crossfader', at: Timed, value: number | null): void => {
        const points = mixer[lane];
        if (!points.length || points[points.length - 1].value !== value || at.bootstrap) {
            budget?.charge(1, at.timeNs);
            points.push(Object.freeze({ ...at, value }));
        }
    };
    const resetLanes = (at: Timed): void => {
        for (const lane of [...DECKS, 'crossfader'] as const) pushMixer(lane, at, null);
        // Null with unavailable provenance marks a gap, not a measured value.
        for (const lane of lanes.values()) {
            if (lane.points[lane.points.length - 1]?.scalarAvailable) {
                budget?.charge(1, at.timeNs);
                lane.points.push(Object.freeze({ ...at, value: null, scalarAvailable: false }));
            }
        }
    };
    const row = (bytes: Buffer): void => {
        assert.ok(bytes.length <= MAX_LINE, 'Recording line limit.');
        const line = bytes.toString('utf8').trim();
        if (!line) return;
        assert.ok(!finished && count < maxEvents, 'Event limit or data after finish.');
        const raw: unknown = JSON.parse(line);
        assert.ok(raw !== null && typeof raw === 'object' && !Array.isArray(raw));
        const r = raw as Row;
        assert.ok(r.generation === 1 && typeof r.kind === 'string' &&
            typeof r.localElapsedNs === 'string' && /^(0|[1-9]\d{0,15})$/.test(r.localElapsedNs));
        const ns = BigInt(r.localElapsedNs);
        if (count === 0) {
            assert.equal(r.kind, 'recordingStarted');
            assert.equal(r.format, 'StageS1-compatible-telemetry');
            first = ns;
        } else { assert.notEqual(r.kind, 'recordingStarted'); assert.ok(ns >= last); }
        assert.ok(ns - first <= maxNs);
        const at: Timed = { timeNs: (ns - first).toString(), order: count, bootstrap: r.bootstrapSnapshot === true };
        last = ns;
        if (r.kind === 'finished') {
            assert.equal(r.recordsBeforeFinish, count); finished = true;
        } else if (r.kind === 'connected') {
            const next = text(r.deviceToken);
            if (next !== null && next !== token) {
                if (token !== null) {
                    resetLanes(at);
                    for (const d of DECKS) motion[d].reset(at, true);
                }
                token = next; assignmentRefused = false;
                budget?.charge(1, at.timeNs);
                sourceChanges.push(Object.freeze(at));
            }
        } else if (r.kind === 'trackLoaded' || r.kind === 'nowPlaying') {
            const deck = trackDeck(r.deck);
            const networkPath = text(r.networkPath);
            if (token !== null && deck !== null && networkPath !== null) {
                const title = text(r.title), artist = text(r.artist);
                budget?.charge(1, at.timeNs, title, artist, networkPath);
                tracks.push(Object.freeze({ ...at, kind: r.kind, deck, title, artist, networkPath }));
                if (r.kind === 'trackLoaded') motion[deck].reset(at, true);
            }
        } else if (r.kind === 'stateMap' || r.kind === 'beatInfo') {
            if (token === null || r.deviceToken !== token) ignoredForeignEvents++;
            else if (r.kind === 'beatInfo') {
                const deck = deckName(r.deck), beat = num(r.beat), bpm = num(r.bpm), samples = num(r.samplesRaw);
                if (deck === null || beat === null || bpm === null || bpm <= 0 || samples === null || samples < 0) {
                    invalidBeatPackets++;
                    if (deck !== null) motion[deck].reset(at);
                } else {
                    const packet = Object.freeze({ ...at, beat, bpm, samplesRaw: samples, verifiedLive: r.verifiedLive === true });
                    observedTelemetry = true;
                    if (compact !== null) compact[deck].append(packet);
                    else beats[deck].push(packet);
                    // The unchanged motion tracker still sees every original packet.
                    motion[deck].packet(packet);
                }
            } else {
                const name = text(r.path);
                if (name !== null) {
                    observedTelemetry = true;
                    let lane = lanes.get(name);
                    if (!lane) {
                        assert.ok(lanes.size < MAX_PATHS, 'State path limit.');
                        budget?.charge(1, name);
                        lane = { observations: 0, points: [] }; lanes.set(name, lane);
                    }
                    lane.observations++;
                    const s = stateScalar(name, r.raw), prev = lane.points[lane.points.length - 1];
                    const ratePath = /^\/Engine\/Deck([1-4])\/Track\/SampleRate$/.exec(name);
                    if (ratePath) motion[DECKS[Number(ratePath[1]) - 1]].setRate(at, s.value);
                    if (!prev || prev.value !== s.value || prev.scalarAvailable !== s.scalarAvailable || at.bootstrap) {
                        budget?.charge(1, at.timeNs, typeof s.value === 'string' ? s.value : null);
                        lane.points.push(Object.freeze({ ...at, ...s }));
                    }
                    if (/^\/Mixer\/ChannelAssignment[1-4]$/.test(name)) {
                        assignmentRefused = true; everRefused = true;
                        for (const d of DECKS) pushMixer(d, at, null);
                    } else if (name === '/Mixer/CrossfaderPosition') pushMixer('crossfader', at, mixerValue(r.raw));
                    else {
                        const m = /^\/Mixer\/CH([1-4])faderPosition$/.exec(name);
                        if (m && !assignmentRefused) pushMixer(DECKS[Number(m[1]) - 1], at, mixerValue(r.raw));
                    }
                }
            }
        }
        count++;
    };
    const fd = fs.openSync(file, 'r');
    try {
        assert.ok(same(before, fs.fstatSync(fd)));
        let rest: Buffer = Buffer.alloc(0);
        const buffer = Buffer.alloc(1024 * 1024);
        for (let pos = 0; pos < before.size;) {
            const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, before.size - pos), pos);
            assert.ok(n > 0); pos += n;
            const chunk = Buffer.concat([rest, buffer.subarray(0, n)]);
            let begin = 0;
            for (; ;) {
                const end = chunk.indexOf(10, begin);
                if (end < 0) break;
                row(chunk.subarray(begin, end)); begin = end + 1;
            }
            rest = Buffer.from(chunk.subarray(begin)); assert.ok(rest.length <= MAX_LINE);
            counter?.update(pos);
        }
        // Completed legacy recordings may omit a final LF; an interrupted
        // prefix must end on a complete line and contain source-matched evidence.
        const newlineTerminated = rest.length === 0;
        if (rest.length) row(rest);
        assert.ok(count >= 2 && last > first && token !== null, 'Nonzero connected recording required.');
        if (!finished) {
            assert.ok(newlineTerminated && first === 0n && observedTelemetry,
                'Interrupted recording must end on a complete line and contain connected telemetry.');
        }
        assert.ok(same(before, fs.fstatSync(fd)) && same(before, fs.lstatSync(file)), 'Recording changed during extraction.');
    } finally { fs.closeSync(fd); }
    for (const lane of Object.values(mixer)) Object.freeze(lane);
    for (const lane of Object.values(beats)) Object.freeze(lane);
    const beatSeries = compact === null ? Object.freeze(beats) : Object.freeze({
        A: compact.A.finish(), B: compact.B.finish(), C: compact.C.finish(), D: compact.D.finish()
    });
    const stateLanes = [...lanes.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, lane]) =>
        Object.freeze({ path: name, observations: lane.observations, points: Object.freeze(lane.points) }));
    const transport = Object.freeze({
        A: Object.freeze(motion.A.events), B: Object.freeze(motion.B.events),
        C: Object.freeze(motion.C.events), D: Object.freeze(motion.D.events)
    });
    const result = Object.freeze({
        transport, filename: path.basename(file), durationNs: (last - first).toString(), eventCount: count,
        ...(!finished ? { completion: 'interrupted' as const } : {}),
        mixer: Object.freeze(mixer), beats: beatSeries, tracks: Object.freeze(tracks), stateLanes: Object.freeze(stateLanes),
        sourceChanges: Object.freeze(sourceChanges), ignoredForeignEvents, invalidBeatPackets, mixerAssignmentRefused: everRefused
    });
    counter?.finish(); return result;
}

// Compare the entire public evidence, not only counts. No materialized
// copy of the compact series is needed, even on a real large recording.
function assertCompactParity(eager: S3RecordingActionTimeline, compact: S3CompactRecordingActionTimeline): void {
    const { beats: a, ...restA } = eager, { beats: b, ...restB } = compact;
    assert.deepEqual(restB, restA);
    for (const d of DECKS) {
        assert.equal(b[d].length, a[d].length);
        let i = 0;
        for (const p of b[d]) assert.deepEqual(p, a[d][i++]);
        assert.equal(i, a[d].length);
        assert.equal(b[d].storageBytes, Math.ceil(i / BEAT_PAGE_POINTS) * BEAT_PAGE_POINTS * BEAT_POINT_BYTES);
    }
}
function testCompact(): void {
    const builder = new CompactBeatBuilder();
    const expected: S3BeatTimelinePoint[] = [];
    for (let i = 0; i < BEAT_PAGE_POINTS + 3; i++) {
        const p = Object.freeze({ timeNs: String(21_600_000_000_000 - 8192 + Math.floor(i / 2)),
            order: i * 2, bootstrap: i % 2 === 0, beat: i === 0 ? -0 : i + 0.125,
            bpm: 123.456789012345, samplesRaw: i * 1680.125, verifiedLive: i % 3 === 0 });
        expected.push(p); builder.append(p);
    }
    const series = builder.finish();
    assert.equal(series.length, expected.length);
    assert.equal(series.storageBytes, 2 * BEAT_PAGE_POINTS * 37);
    assert.ok(Object.isFrozen(series));
    for (const i of [0, BEAT_PAGE_POINTS - 1, BEAT_PAGE_POINTS, series.length - 1, 1]) {
        assert.deepEqual(series.get(i), expected[i]);
        assert.ok(Object.isFrozen(series.get(i)));
        assert.notEqual(series.get(i), series.get(i));
    }
    assert.deepEqual(Array.from(series), expected);
    for (const i of [-1, 0.5, NaN, series.length]) assert.throws(() => series.get(i), /outside series/);
    assert.throws(() => builder.append(expected[0]), /sealed/);
    assert.throws(() => builder.finish(), /sealed/);
    const empty = new CompactBeatBuilder().finish();
    assert.equal(empty.length, 0); assert.equal(empty.storageBytes, 0);
    assert.deepEqual(Array.from(empty), []);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3-r4b2b1-'));
    try {
        const file = path.join(dir, 'four-deck.jsonl');
        const rows: Row[] = [{ kind: 'recordingStarted', generation: 1, format: 'StageS1-compatible-telemetry', localElapsedNs: '0' },
            { kind: 'connected', generation: 1, deviceToken: 'fixture', localElapsedNs: '0' }];
        for (let i = 0; i < BEAT_PAGE_POINTS + 3; i++) for (const deck of DECKS) {
            rows.push({ kind: 'beatInfo', generation: 1, deviceToken: 'fixture', deck,
                localElapsedNs: String(i * 35000000), beat: i / 16, bpm: 128.125,
                samplesRaw: i * 1680.5, verifiedLive: i % 13 !== 0, bootstrapSnapshot: i === 0 });
        }
        rows.push({ kind: 'finished', generation: 1, recordsBeforeFinish: rows.length,
            localElapsedNs: String((BEAT_PAGE_POINTS + 3) * 35000000) });
        fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
        const compact = extractS3RecordingActionTimeline(file, 'compact');
        assertCompactParity(extractS3RecordingActionTimeline(file), compact);
        for (const d of DECKS) assert.equal(compact.beats[d].length, BEAT_PAGE_POINTS + 3);
        fs.appendFileSync(file, '{bad');
        assert.throws(() => extractS3RecordingActionTimeline(file, 'compact'));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    console.log('R4B2B1 exact compact BeatInfo, page boundaries, four-deck motion parity and refusal: PASS (hardware NONE)');
}
function compactBenchmark(file: string): void {
    const memory = () => Object.fromEntries(Object.entries(process.memoryUsage()).map(([k, v]) => [k, +(v / 1048576).toFixed(2)]));
    global.gc?.();
    const beforeMiB = memory(), start = performance.now();
    const t = extractS3RecordingActionTimeline(file, 'compact');
    const loadMs = performance.now() - start;
    global.gc?.();
    const afterMiB = memory();
    const beatBytes = DECKS.reduce((n, d) => n + t.beats[d].storageBytes, 0);
    console.log(JSON.stringify({ durationSeconds: Number(t.durationNs) / 1e9, events: t.eventCount,
        completion: t.completion ?? 'completed', loadMs, beforeMiB, afterMiB,
        peakRssMiB: process.resourceUsage().maxRSS / 1024, beatBytes,
        beats: Object.fromEntries(DECKS.map(d => [d, t.beats[d].length])),
        mixer: Object.fromEntries(Object.entries(t.mixer).map(([k,v]) => [k,v.length])),
        transport: Object.fromEntries(DECKS.map(d => [d, t.transport[d].length])), tracks: t.tracks.length,
        sourceChanges: t.sourceChanges.length, statePaths: t.stateLanes.length,
        stateObservations: t.stateLanes.reduce((n,l) => n + l.observations, 0),
        statePoints: t.stateLanes.reduce((n,l) => n + l.points.length, 0) }, null, 2));
}

function testMotion(): void {
    const m = new SourceMotionTracker();
    const point = (ms: number, samplesRaw: number, verifiedLive = true): S3BeatTimelinePoint => ({
        timeNs: String(ms * 1e6), order: ms, bootstrap: false, samplesRaw, beat: 0, bpm: 120, verifiedLive
    });
    m.setRate(point(0, 0), 48000);
    for (const [ms, sample] of [[0, 0], [35, 0], [70, 0], [105, 0], [140, 1000], [175, 2680], [210, 4360],
    [245, 4360], [280, 4360], [315, 4360], [350, 4360], [385, 2680], [420, 1000], [455, 0]]) m.packet(point(ms, sample));
    assert.deepEqual(m.events.map(e => [e.kind, e.state, e.timeNs, e.confirmedTimeNs]), [
        ['initial', 'stationary', '35000000', '105000000'],
        ['start_resume', 'forward', '140000000', '210000000'],
        ['pause_stop', 'stationary', '245000000', '315000000'],
        ['start_resume', 'reverse', '385000000', '455000000']]);
    assert.equal(m.events[1].previousTimeNs, '105000000');
    // A large jump is separate from ordinary movement. No fake start on the
    // next packet, or at the beginning of an already-moving capture.
    m.packet(point(490, 500000));
    assert.equal(m.events[m.events.length - 1].kind, 'discontinuity');
    for (const [ms, sample] of [[525, 501680], [560, 503360], [595, 505040]]) m.packet(point(ms, sample));
    assert.equal(m.events[m.events.length - 1].kind, 'initial');
    m.packet(point(630, 505040)); m.packet(point(665, 506720));
    assert.equal(m.events[m.events.length - 1].kind, 'initial'); // one repeated position is not a pause
    m.packet(point(1000, 523000)); assert.equal(m.events[m.events.length - 1].kind, 'gap');
    const n = m.events.length; m.packet(point(1035, 524680, false)); m.packet(point(1070, 526360));
    assert.equal(m.events.length, n);
    assert.deepEqual(stateScalar('/Engine/Deck1/Play', { state: true, type: 1 }), { value: true, scalarAvailable: true });
    assert.deepEqual(stateScalar('/Engine/Deck1/PlayState', { state: false, type: 1 }), { value: false, scalarAvailable: true });
    assert.equal(stateScalar('/Engine/Deck1/Play', { state: false, value: true }).scalarAvailable, false);
    assert.equal(stateScalar('/Other', { state: true }).scalarAvailable, false);
    console.log('F9C8D4D4A recorded boolean state, confirmed source motion, jump and gap isolation: PASS (hardware NONE)');
}
function test(): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3-action-timeline-'));
    const file = path.join(dir, 'fixture.jsonl');
    try {
        const rows: Row[] = [];
        const add = (ns: number, kind: string, fields: Row = {}): void => {
            rows.push({ generation: 1, localElapsedNs: String(ns), kind, ...fields });
        };
        add(100, 'recordingStarted', { format: 'StageS1-compatible-telemetry' });
        add(100, 'connected', { deviceToken: 'pinned' });
        add(200, 'stateMap', { deviceToken: 'pinned', path: '/Mixer/CH1faderPosition', raw: { value: 0 }, bootstrapSnapshot: true });
        add(300, 'trackLoaded', { deck: '1A', networkPath: 'track', title: 'Test', artist: 'Artist', bootstrapSnapshot: true });
        add(400, 'stateMap', { deviceToken: 'foreign', path: '/Mixer/CH1faderPosition', raw: { value: 1.27 } });
        add(500, 'stateMap', { deviceToken: 'pinned', path: '/Mixer/CH1faderPosition', raw: { value: 0.635 } });
        add(500, 'stateMap', { deviceToken: 'pinned', path: '/Mixer/CH1faderPosition', raw: { value: 0.635 } });
        add(500, 'beatInfo', { deviceToken: 'pinned', deck: 'A', beat: 1.25, bpm: 128, samplesRaw: 123.5, verifiedLive: true });
        add(600, 'beatInfo', { deviceToken: 'pinned', deck: 'A', beat: 2, bpm: 128, samplesRaw: 1000, verifiedLive: false });
        add(700, 'stateMap', { deviceToken: 'pinned', path: '/Mixer/CrossfaderPosition', raw: 1.27 });
        add(800, 'stateMap', { deviceToken: 'pinned', path: '/Mixer/ChannelAssignment1', raw: { value: 2 } });
        add(900, 'stateMap', { deviceToken: 'pinned', path: '/Mixer/CH1faderPosition', raw: 1.27 });
        add(1000, 'stateMap', { deviceToken: 'pinned', path: '/fixture/unclassified', raw: { value: true } });
        add(1100, 'stateMap', { deviceToken: 'pinned', path: '/fixture/unclassified', raw: { other: 1 } });
        add(1200, 'connected', { deviceToken: 'replacement' });
        add(1300, 'stateMap', { deviceToken: 'replacement', path: '/Mixer/CH1faderPosition', raw: { value: 1.27 } });
        add(1400, 'finished', { recordsBeforeFinish: rows.length });
        const write = (data: Row[]): Buffer => { const b = Buffer.from(data.map(r => JSON.stringify(r)).join('\r\n')); fs.writeFileSync(file, b); return b; };
        const original = write(rows);
        const t = extractS3RecordingActionTimeline(file);
        assertCompactParity(t, extractS3RecordingActionTimeline(file, 'compact'));
        assert.equal(t.durationNs, '1300'); assert.equal(t.eventCount, rows.length);
        assert.equal('completion' in t, false);
        assert.deepEqual(t.mixer.A.map(p => [p.timeNs, p.value]), [['100', 0], ['400', 0.5], ['700', null], ['1200', 1]]);
        assert.equal(t.mixer.A[0].bootstrap, true); assert.equal(t.mixer.A[1].order, 5);
        assert.equal(t.tracks[0].bootstrap, true); assert.equal(t.tracks[0].timeNs, '200');
        assert.equal(t.ignoredForeignEvents, 1);
        assert.deepEqual(t.beats.A.map(p => [p.timeNs, p.beat, p.verifiedLive]), [['400', 1.25, true], ['500', 2, false]]);
        assert.equal(t.beats.A[0].order, 7);
        console.log('F9C8D4V2 exact recorded timestamps, bootstrap distinction, mixer and raw BeatInfo: PASS');
        assert.equal(t.mixerAssignmentRefused, true); assert.equal(t.sourceChanges.length, 2);
        assert.deepEqual(t.mixer.crossfader.map(p => p.value), [1, null]);
        const state = t.stateLanes.find(l => l.path === '/fixture/unclassified')!;
        assert.equal(state.observations, 2); assert.equal(state.points[0].value, true); assert.equal(state.points[1].scalarAvailable, false);
        assert.ok(Object.isFrozen(t) && Object.isFrozen(t.mixer.A));
        assert.deepEqual(fs.readFileSync(file), original);
        console.log('F9C8D4V2 foreign source isolation, mixer assignment refusal, raw state lanes and read-only extraction: PASS');
        for (const bad of [rows.slice(0, -1), [...rows, rows[0]], rows.map((r, i) => i === 5 ? { ...r, localElapsedNs: '1' } : r), rows.map((r, i) => i === rows.length - 1 ? { ...r, recordsBeforeFinish: 0 } : r)]) {
            write(bad); assert.throws(() => extractS3RecordingActionTimeline(file));
        }
        fs.writeFileSync(file, '{bad'); assert.throws(() => extractS3RecordingActionTimeline(file));
        console.log('F9C8D4V2 incomplete, malformed, out-of-order and invalid finish refusal: PASS (hardware NONE)');

        // An interrupted capture ends while the source is still moving.
        // Its final observation must not be turned into a Pause/Stop event.
        const prefixRows: Row[] = [
            { generation: 1, kind: 'recordingStarted', format: 'StageS1-compatible-telemetry', localElapsedNs: '0' },
            { generation: 1, kind: 'connected', deviceToken: 'pinned', localElapsedNs: '0' },
            { generation: 1, kind: 'stateMap', deviceToken: 'pinned', path: '/Mixer/CH1faderPosition', raw: 1.27, localElapsedNs: '0' },
            ...[0, 1, 2, 3].map(i => ({ generation: 1, kind: 'beatInfo', deviceToken: 'pinned', deck: 'A',
                beat: i, bpm: 120, samplesRaw: i * 1680, verifiedLive: true, localElapsedNs: String(i * 35000000) }))
        ];
        const encode = (data: readonly Row[]): string => data.map(r => JSON.stringify(r)).join('\n') + '\n';
        const prefix = encode(prefixRows);
        fs.writeFileSync(file, prefix);
        const interrupted = extractS3RecordingActionTimeline(file);
        assertCompactParity(interrupted, extractS3RecordingActionTimeline(file, 'compact'));
        assert.equal(interrupted.completion, 'interrupted');
        assert.equal(interrupted.durationNs, '105000000');
        assert.equal(interrupted.eventCount, prefixRows.length);
        assert.deepEqual(interrupted.transport.A.map(p => [p.kind, p.state]), [['initial', 'forward']]);
        assert.equal(interrupted.beats.A.length, 4);
        assert.equal(interrupted.mixer.A[0].value, 1);
        assert.equal(fs.readFileSync(file, 'utf8'), prefix);
        console.log('R1C interrupted visual timeline, actual final timestamp, no synthetic stop, read-only extraction: PASS');

        for (const bad of [prefix.trimEnd(), prefix + '{bad', prefix + '{bad}\n',
            encode(prefixRows.slice(0, 2)),
            encode([prefixRows[0], prefixRows[1], ...prefixRows.slice(2).map(r => ({ ...r, deviceToken: 'foreign' }))]),
            encode([prefixRows[0], prefixRows[1], { ...prefixRows[3], deck: 'invalid', localElapsedNs: '100' }]),
            encode([...prefixRows, { ...prefixRows[3], localElapsedNs: '1' }]),
            encode([...prefixRows, { ...prefixRows[3], generation: 2, localElapsedNs: '200000000' }]),
            encode(prefixRows.map((r, i) => i === 0 ? { ...r, localElapsedNs: '1' } : r)),
            encode([...prefixRows, { generation: 1, kind: 'finished', recordsBeforeFinish: 0, localElapsedNs: '200000000' }])]) {
            fs.writeFileSync(file, bad); assert.throws(() => extractS3RecordingActionTimeline(file));
        }
        console.log('R1C truncated, malformed, startup-only, foreign-only, invalid packet and invalid finish refusal: PASS (hardware NONE)');
        const limit = S3_MAX_RECORDING_DURATION_NS;
        const long = [...prefixRows, { ...prefixRows[prefixRows.length - 1], localElapsedNs: limit.toString() }];
        fs.writeFileSync(file, encode(long));
        assert.equal(extractS3RecordingActionTimeline(file, 'compact').durationNs, limit.toString());
        assert.throws(() => extractS3RecordingActionTimeline(file));
        fs.writeFileSync(file, encode([...long, { generation: 1, kind: 'finished',
            recordsBeforeFinish: long.length, localElapsedNs: limit.toString() }]));
        assert.equal(extractS3RecordingActionTimeline(file, 'compact').completion, undefined);
        fs.writeFileSync(file, encode([...long, { ...long[long.length - 1], localElapsedNs: (limit + 1n).toString() }]));
        assert.throws(() => extractS3RecordingActionTimeline(file, 'compact'));
        const budget = new RetainedEvidenceBudget(2, 4);
        budget.charge(1, 'ab'); budget.charge(1, 'cd');
        assert.throws(() => budget.charge(1), /point limit/);
        assert.throws(() => budget.charge(0, 'x'), /text limit/);
        const tracker = new SourceMotionTracker(new RetainedEvidenceBudget(0, 1000));
        assert.throws(() => {
            for (let i = 0; i < 4; i++) tracker.packet({
                timeNs: String(i * 35000000), order: i, bootstrap: false,
                beat: i, bpm: 120, samplesRaw: i * 1680, verifiedLive: true
            });
        }, /point limit/);
        console.log('R4B2B2B compact six-hour boundaries and retained evidence budget: PASS (hardware NONE)');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
function main(): void {
    try {
        if (process.argv[2] === '--compact-benchmark' || process.argv[2] === '--compact-equivalence') {
            assert.equal(process.argv.length, 4, 'Supply a recording JSONL path.');
            const file = process.argv[3];
            if (process.argv[2] === '--compact-benchmark') compactBenchmark(file);
            else {
                const eager = extractS3RecordingActionTimeline(file);
                const compact = extractS3RecordingActionTimeline(file, 'compact');
                assertCompactParity(eager, compact);
                console.log(`R4B2B1 supplied recording complete timeline parity: PASS (${compact.eventCount} events)`);
            }
            return;
        }
        test();
        testMotion();
        testCompact();
        if (process.argv[2]) {
            const t = extractS3RecordingActionTimeline(process.argv[2]);
            console.log(JSON.stringify({
                filename: t.filename, durationNs: t.durationNs, eventCount: t.eventCount,
                ...(t.completion ? { completion: t.completion } : {}),
                mixer: Object.fromEntries(Object.entries(t.mixer).map(([key, v]) => [key, v.length])),
                beats: Object.fromEntries(Object.entries(t.beats).map(([key, v]) => [key, { packets: v.length, verifiedLive: v.filter(p => p.verifiedLive).length }])),
                tracks: t.tracks.map(({ networkPath, ...p }) => p),
                transport: t.transport,
                playStates: t.stateLanes.filter(l => /\/Engine\/Deck[1-4]\/(Play|PlayState)$/.test(l.path)),
                statePaths: t.stateLanes.map(l => ({ path: l.path, observations: l.observations, points: l.points.length })),
                ignoredForeignEvents: t.ignoredForeignEvents, invalidBeatPackets: t.invalidBeatPackets, mixerAssignmentRefused: t.mixerAssignmentRefused
            }, null, 2));
        }
    } catch (error) { console.error('F9C8D4V2 action timeline FAILED:', error); process.exitCode = 1; }
}

if (require.main === module) main();
