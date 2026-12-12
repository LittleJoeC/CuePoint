import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { discoverS3RecordingWav } from './s3-recording-wav-discovery';
import { inspectS3WavFile } from './s3-recording-wav-validator';
import type { S3WavFormat } from './s3-recording-wav-validator';
import type { S3SyncCalibration } from './s3-recording-sync-contract';
import { S3_MAX_TELEMETRY_BYTES, S3_MAX_RECORDING_SECONDS, S3_MAX_TELEMETRY_EVENTS }
    from './s3-recording-capacity';

// F9C8C3A: diagnostic-only offset proposal. No clock promotion or writes.
// Silence markers require deliberate all-channel fader gating. This is NOT
// general-purpose song matching, or a measurement of sub-frame clock drift.
const MAX_BYTES = S3_MAX_TELEMETRY_BYTES;
const MAX_LINE = 256 * 1024;
const MAX_SECONDS = S3_MAX_RECORDING_SECONDS;
const MAX_MARKERS = 256;
const MAX_OFFSET = 120;
const MAX_RESIDUAL = 0.24;
const MIN_SPAN = 20;
const MIN_MARKERS = 6;
const RMS_THRESHOLD = 0.0001;
const FADER_THRESHOLD = 0.01;
const HOLD_SECONDS = 0.5;
export type S3OffsetMarker = Readonly<{ seconds: number; audible: boolean }>;
type Marker = S3OffsetMarker;
type Match = Readonly<{ telemetrySeconds: number; audioSeconds: number; audible: boolean; residualMs: number }>;
export type S3OffsetEstimate = Readonly<{
    status: 'estimated' | 'insufficient' | 'ambiguous' | 'refused';
    reason: string | null;
    calibration: S3SyncCalibration | null;
    audioMarkers: number; telemetryMarkers: number;
    matches: readonly Match[];
    maxResidualMs: number | null;
}>;
function result(status: S3OffsetEstimate['status'], reason: string | null,
    a = 0, t = 0, calibration: S3SyncCalibration | null = null,
    matches: readonly Match[] = [], maxResidualMs: number | null = null): S3OffsetEstimate {
    return Object.freeze({
        status, reason, calibration, audioMarkers: a, telemetryMarkers: t,
        matches: Object.freeze([...matches]), maxResidualMs
    });
}
function same(a: fs.Stats, b: fs.Stats): boolean {
    return b.isFile() && !b.isSymbolicLink() && a.dev === b.dev && a.ino === b.ino &&
        a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
function stableRead<T>(file: string, before: fs.Stats, read: (fd: number) => T): T {
    assert.ok(before.isFile() && !before.isSymbolicLink());
    const fd = fs.openSync(file, 'r');
    try {
        assert.ok(same(before, fs.fstatSync(fd)));
        const value = read(fd);
        assert.ok(same(before, fs.fstatSync(fd)) && same(before, fs.lstatSync(file)));
        return value;
    } finally { fs.closeSync(fd); }
}
function add(markers: Marker[], seconds: number, audible: boolean): void {
    assert.ok(markers.length < MAX_MARKERS, 'marker_limit');
    markers.push(Object.freeze({ seconds, audible }));
}
function telemetryMarkers(file: string, before: fs.Stats): { markers: Marker[]; duration: number } {
    assert.ok(before.size > 0 && before.size <= MAX_BYTES);
    return stableRead(file, before, fd => {
        const markers: Marker[] = [];
        const faders: (number | null)[] = [null, null, null, null];
        let count = 0, last = 0n, finished = false, connected = false, bootstrap = false;
        let token: string | null = null, audible: boolean | null = null;
        let rest = Buffer.alloc(0);
        const line = (bytes: Buffer): void => {
            assert.ok(bytes.length <= MAX_LINE);
            const text = bytes.toString('utf8').trim();
            if (!text) return;
            assert.ok(!finished && count < S3_MAX_TELEMETRY_EVENTS, 'Event limit or data after finish.');
            const row = JSON.parse(text) as Record<string, unknown>;
            assert.ok(row && row.generation === 1 && typeof row.kind === 'string' &&
                typeof row.localElapsedNs === 'string' && /^(0|[1-9]\d{0,15})$/.test(row.localElapsedNs));
            const ns = BigInt(row.localElapsedNs);
            assert.ok(ns >= last && ns <= BigInt(MAX_SECONDS) * 1000000000n);
            if (count === 0) {
                assert.equal(row.kind, 'recordingStarted');
                assert.equal(row.format, 'StageS1-compatible-telemetry');
                assert.equal(ns, 0n);
            } else assert.notEqual(row.kind, 'recordingStarted');
            if (row.kind === 'connected') {
                assert.ok(!connected && row.bootstrapSnapshot === true && typeof row.deviceToken === 'string' && row.deviceToken.length > 0);
                connected = true; token = row.deviceToken;
            }
            if (row.kind === 'bootstrapSnapshot') {
                assert.ok(connected && !bootstrap && row.sourceDeviceToken === token && row.mixerMapping === 'default_sc_live4');
                bootstrap = true;
            }
            assert.notEqual(row.kind, 'stageLinqError');
            if (row.kind === 'stateMap' && typeof row.path === 'string') {
                const m = /^\/Mixer\/CH([1-4])faderPosition$/.exec(row.path);
                if (m) {
                    assert.ok(bootstrap && row.deviceToken === token);
                    const raw = row.raw as { value?: unknown } | null;
                    const v = raw?.value;
                    assert.ok(typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1.28);
                    faders[Number(m[1]) - 1] = v;
                    if (faders.every(x => x !== null)) {
                        const next = faders.some(x => x! > FADER_THRESHOLD);
                        if (audible !== null && audible !== next && row.bootstrapSnapshot !== true)
                            add(markers, Number(ns) / 1e9, next);
                        audible = next;
                    }
                }
                // A routing change invalidates the simple all-faders model.
                if (/\/Mixer\/.*(?:Assign|Assignment)/i.test(row.path) && row.bootstrapSnapshot !== true)
                    throw new Error('mixer_routing_changed');
            }
            if (row.kind === 'finished') {
                assert.equal(row.recordsBeforeFinish, count);
                finished = true;
            }
            last = ns; count++;
        };
        const buffer = Buffer.alloc(1024 * 1024);
        for (let pos = 0; pos < before.size;) {
            const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, before.size - pos), pos);
            assert.ok(n > 0); pos += n;
            const chunk = Buffer.concat([rest, buffer.subarray(0, n)]);
            let start = 0;
            for (; ;) {
                const end = chunk.indexOf(10, start);
                if (end < 0) break;
                line(chunk.subarray(start, end)); start = end + 1;
            }
            rest = Buffer.from(chunk.subarray(start)); assert.ok(rest.length <= MAX_LINE);
        }
        if (rest.length) line(rest);
        assert.ok(finished && bootstrap && audible !== null && last > 0n);
        return { markers, duration: Number(last) / 1e9 };
    });
}
// R6D2B1: common 10 ms window / 500 ms hold state machine. Keep the
// original floating-point timing, RMS threshold and bounded marker policy.
// Call once per COMPLETE native-rate window; omit a partial final window.
export class S3RmsMarkerDetector {
    public readonly framesPerWindow: number;
    private readonly markers: Marker[] = [];
    private current: boolean | null = null;
    private pending: boolean | null = null;
    private pendingStart = 0;
    private frames = 0;
    constructor(private readonly sampleRate: number, private readonly channels: number) {
        assert.ok(Number.isSafeInteger(sampleRate) && sampleRate >= 8000 && sampleRate <= 192000 &&
            (channels === 1 || channels === 2), 'invalid_rms_format');
        this.framesPerWindow = Math.round(sampleRate / 100);
    }
    addWindow(energy: number): void {
        assert.ok(Number.isFinite(energy) && energy >= 0 &&
            this.frames + this.framesPerWindow <= this.sampleRate * MAX_SECONDS, 'invalid_rms_window');
        const next = energy / (this.framesPerWindow * this.channels) > RMS_THRESHOLD ** 2;
        const time = this.frames / this.sampleRate;
        if (next !== this.pending) { this.pending = next; this.pendingStart = time; }
        if (next !== this.current && time + this.framesPerWindow / this.sampleRate - this.pendingStart >= HOLD_SECONDS) {
            if (this.current !== null) add(this.markers, this.pendingStart, next);
            this.current = next;
        }
        this.frames += this.framesPerWindow;
    }
    finish(): readonly S3OffsetMarker[] { return Object.freeze([...this.markers]); }
}
function audioMarkers(file: string, before: fs.Stats, format: S3WavFormat): readonly Marker[] {
    return stableRead(file, before, fd => {
        const detector = new S3RmsMarkerDetector(format.sampleRate, format.channels);
        const framesPerWindow = detector.framesPerWindow;
        const windowBytes = framesPerWindow * format.blockAlign;
        const windowsPerRead = 100;
        const buffer = Buffer.alloc(windowBytes * windowsPerRead);
        const sampleBytes = format.bitsPerSample / 8;
        const scale = 2 ** (format.bitsPerSample - 1);
        let frame = 0;
        while (frame + framesPerWindow <= format.sampleFrames) {
            const windows = Math.min(windowsPerRead, Math.floor((format.sampleFrames - frame) / framesPerWindow));
            const bytes = windows * windowBytes;
            for (let pos = 0; pos < bytes;) {
                const n = fs.readSync(fd, buffer, pos, bytes - pos, format.dataOffset + frame * format.blockAlign + pos);
                assert.ok(n > 0); pos += n;
            }
            for (let w = 0; w < windows; w++) {
                let energy = 0;
                for (let p = w * windowBytes; p < (w + 1) * windowBytes; p += sampleBytes) {
                    const sample = buffer.readIntLE(p, sampleBytes) / scale;
                    energy += sample * sample;
                }
                detector.addWindow(energy);
            }
            frame += windows * framesPerWindow;
        }
        return detector.finish();
    });
}
function median(values: readonly number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const i = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[i] : (sorted[i - 1] + sorted[i]) / 2;
}
// All debounced audio transitions must correspond to a contiguous ordered
// telemetry subsequence, including direction. No best-score guessing when
// two distinct subsequences qualify. Initial/terminal fader-only motion may
// occur while a track is not playing, so those observations aren't markers.
function match(a: readonly Marker[], t: readonly Marker[], duration: number, audioDuration: number): S3OffsetEstimate {
    if (a.length < MIN_MARKERS || t.length < a.length || a[a.length - 1].seconds - a[0].seconds < MIN_SPAN)
        return result('insufficient', 'not_enough_matching_transition_evidence', a.length, t.length);
    const candidates: { offset: number; matches: Match[]; max: number }[] = [];
    for (let start = 0; start + a.length <= t.length; start++) {
        const group = t.slice(start, start + a.length);
        if (a.some((m, i) => m.audible !== group[i].audible)) continue;
        const offsets = a.map((m, i) => group[i].seconds - m.seconds);
        const offset = median(offsets);
        if (Math.abs(offset) > MAX_OFFSET || offset >= duration || offset + audioDuration <= 0) continue;
        const max = Math.max(...offsets.map(x => Math.abs(x - offset)));
        if (max > MAX_RESIDUAL) continue;
        // Require most observed fader transitions to be explained as well.
        if (a.length / t.length < 0.75) continue;
        candidates.push({
            offset, max, matches: a.map((m, i) => Object.freeze({
                audioSeconds: m.seconds, telemetrySeconds: group[i].seconds, audible: m.audible,
                residualMs: (offsets[i] - offset) * 1000
            }))
        });
    }
    if (!candidates.length) return result('insufficient', 'no_consistent_transition_alignment', a.length, t.length);
    if (candidates.length !== 1) return result('ambiguous', 'multiple_consistent_alignments', a.length, t.length);
    const c = candidates[0];
    const calibration: S3SyncCalibration = Object.freeze({
        method: 'fader_transition_estimate',
        offsetNs: String(Math.round(c.offset * 1e9)), rateCorrectionPpb: 0
    });
    return result('estimated', null, a.length, t.length, calibration, c.matches, c.max * 1000);
}
// Trusted audited audio markers only, never a browser-supplied estimate.
// The same completed telemetry parser and matching/refusal policy apply.
export function estimateS3OffsetFromAudioMarkers(recording: string, markers: readonly S3OffsetMarker[],
    audioDuration: number): S3OffsetEstimate {
    try {
        assert.ok(Number.isFinite(audioDuration) && audioDuration > 0 && audioDuration <= MAX_SECONDS &&
            markers.length <= MAX_MARKERS && markers.every((m, i) => Number.isFinite(m.seconds) &&
                m.seconds >= 0 && m.seconds < audioDuration && typeof m.audible === 'boolean' &&
                (i === 0 || m.seconds > markers[i - 1].seconds && m.audible !== markers[i - 1].audible)),
            'invalid_audio_markers');
        const t = telemetryMarkers(recording, fs.lstatSync(recording));
        return match(markers, t.markers, t.duration, audioDuration);
    } catch { return result('refused', 'invalid_changed_or_unsupported_evidence'); }
}
export function estimateS3RecordingOffset(root: string, recording: string, choice?: string): S3OffsetEstimate {
    try {
        const found = discoverS3RecordingWav(root, recording, choice);
        if (found.status !== 'available' || found.selectedPath === null || found.selected === null)
            return result(found.status === 'ambiguous' ? 'ambiguous' : 'refused', found.reason ?? 'wav_unavailable');
        const wav = found.selectedPath;
        const before = fs.lstatSync(wav), telemetryBefore = fs.lstatSync(recording);
        const validation = inspectS3WavFile(wav, found.selected.bytes);
        if (validation.status !== 'available' || validation.format === null)
            return result('refused', validation.reason ?? 'wav_invalid');
        const format = validation.format;
        const t = telemetryMarkers(recording, telemetryBefore);
        const a = audioMarkers(wav, before, format);
        assert.ok(same(telemetryBefore, fs.lstatSync(recording)) && same(before, fs.lstatSync(wav)));
        return match(a, t.markers, t.duration, format.durationSeconds);
    } catch { return result('refused', 'invalid_changed_or_unsupported_evidence'); }
}
function test(): void {
    const a = [2, 5, 9, 13, 18, 24, 30, 36].map((seconds, i) => ({ seconds, audible: i % 2 === 0 }));
    const t = a.map(m => ({ seconds: m.seconds + 2.77, audible: m.audible }));
    assert.equal(match(a, t, 45, 45).calibration?.offsetNs, '2770000000');
    assert.equal(match(a, a.map(m => ({ ...m, seconds: m.seconds - 1 })), 45, 45).calibration?.offsetNs, '-1000000000');
    assert.equal(match(a.slice(0, 4), t, 45, 45).status, 'insufficient');
    assert.equal(match(a, t.map((m, i) => ({ ...m, seconds: m.seconds + (i === 4 ? 0.8 : 0) })), 45, 45).status, 'insufficient');
    assert.equal(match(a, t.map(m => ({ ...m, audible: !m.audible })), 45, 45).status, 'insufficient');
    const periodic = Array.from({ length: 6 }, (_, i) => ({ seconds: 5 + i * 5, audible: i % 2 === 0 }));
    const ambiguous = Array.from({ length: 8 }, (_, i) => ({ seconds: 5 + i * 5, audible: i % 2 === 0 }));
    assert.equal(match(periodic, ambiguous, 50, 50).status, 'ambiguous');
    console.log('F9C8C3A signed offset, insufficient evidence, inconsistent and ambiguous marker refusal: PASS');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-offset-'));
    try {
        const name = 'StageS3-2001-02-03T04-05-06-007Z-ab0001';
        const dir = path.join(root, name); fs.mkdirSync(dir);
        const recording = path.join(dir, name + '.jsonl'), wav = path.join(dir, 'Original.WAV');
        const rows: Record<string, unknown>[] = [];
        const row = (seconds: number, kind: string, fields: Record<string, unknown> = {}): void => {
            rows.push({ generation: 1, kind, localElapsedNs: String(Math.round(seconds * 1e9)), ...fields });
        };
        row(0, 'recordingStarted', { format: 'StageS1-compatible-telemetry' });
        row(0, 'connected', { bootstrapSnapshot: true, deviceToken: 'test' });
        row(0, 'bootstrapSnapshot', { sourceDeviceToken: 'test', mixerMapping: 'default_sc_live4' });
        for (let i = 1; i <= 4; i++) row(0, 'stateMap', { path: `/Mixer/CH${i}faderPosition`, raw: { value: 0 }, deviceToken: 'test', bootstrapSnapshot: true });
        for (const m of t) row(m.seconds, 'stateMap', { path: '/Mixer/CH1faderPosition', raw: { value: m.audible ? 1.27 : 0 }, deviceToken: 'test' });
        row(45, 'finished', { recordsBeforeFinish: rows.length });
        fs.writeFileSync(recording, rows.map(x => JSON.stringify(x)).join('\n') + '\n');
        const rate = 8000, frames = rate * 45, data = Buffer.alloc(frames * 2), h = Buffer.alloc(44);
        h.write('RIFF'); h.writeUInt32LE(data.length + 36, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16);
        h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28);
        h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
        let on = false, i = 0;
        for (let f = 0; f < frames; f++) {
            if (i < a.length && f >= a[i].seconds * rate) { on = a[i].audible; i++; }
            if (on) data.writeInt16LE(f % 2 ? 2000 : -2000, f * 2);
        }
        fs.writeFileSync(wav, Buffer.concat([h, data]));
        assert.equal(estimateS3RecordingOffset(root, recording).calibration?.offsetNs, '2770000000');
        assert.ok(!fs.existsSync(path.join(dir, 'sync.json')));
        fs.writeFileSync(wav, Buffer.concat([h, Buffer.alloc(data.length)]));
        assert.equal(estimateS3RecordingOffset(root, recording).status, 'insufficient');
        fs.writeFileSync(recording, rows.slice(0, -1).map(x => JSON.stringify(x)).join('\n'));
        assert.equal(estimateS3RecordingOffset(root, recording).status, 'refused');
        console.log('F9C8C3A PCM and telemetry integration, silent and incomplete recording refusal, no writes: PASS (hardware NONE)');
        const finish = rows[rows.length - 1];
        const boundary = BigInt(MAX_SECONDS) * 1000000000n;
        finish.localElapsedNs = boundary.toString();
        fs.writeFileSync(recording, rows.map(x => JSON.stringify(x)).join('\n') + '\n');
        const admitted = telemetryMarkers(recording, fs.lstatSync(recording));
        assert.equal(admitted.duration, MAX_SECONDS);
        assert.equal(admitted.markers.length, t.length);
        finish.localElapsedNs = (boundary + 1n).toString();
        fs.writeFileSync(recording, rows.map(x => JSON.stringify(x)).join('\n') + '\n');
        assert.throws(() => telemetryMarkers(recording, fs.lstatSync(recording)));
        console.log('R4B2A six-hour automatic-estimator telemetry admission and refusal: PASS (hardware NONE)');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
if (require.main === module) {
    try {
        test();
        if (process.argv[2]) {
            const recording = path.resolve(process.argv[2]);
            const root = path.dirname(path.dirname(recording));
            const estimate = estimateS3RecordingOffset(root, recording, process.argv[3]);
            console.log(JSON.stringify(estimate, null, 2));
        }
    } catch (error) { console.error(error); process.exitCode = 1; }
}
