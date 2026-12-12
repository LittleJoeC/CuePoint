import * as assert from 'node:assert/strict';
import { S3ProgressCounter } from './s3-processing-progress';
import type { S3ProgressSink } from './s3-processing-progress';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { discoverS3RecordingWav } from './s3-recording-wav-discovery';
import { inspectS3WavFile } from './s3-recording-wav-validator';
import type { S3WavFormat } from './s3-recording-wav-validator';
import { S3_MAX_RECORDING_SECONDS } from './s3-recording-capacity';

// F9C8D4V1: read-only PCM waveform extraction. Call in a background worker,
// never a transport tick. Native WAV frame coordinates, no offset applied.
// Peak pairs are interleaved [Lmin,Lmax,Rmin,Rmax] (mono: [min,max]).
const MAX_BASE_BINS = 131072;
const MAX_DETAIL_BINS = 8192;
const MAX_DETAIL_FRAMES = 192000 * 30;
const MIN_BASE_FRAMES = 128;
const READ_FRAMES = 16384;
export type S3WaveformLevel = Readonly<{
    framesPerBin: number; binCount: number; peaks: Float32Array;
}>;
export type S3Waveform = Readonly<{
    filename: string; format: S3WavFormat; levels: readonly S3WaveformLevel[];
}>;
// Shared timing/peak view for evidence algorithms; no synthetic WAV metadata.
export type S3AnalysisWaveform = Readonly<{
    filename: string;
    format: Pick<S3WavFormat, 'channels' | 'sampleRate' | 'sampleFrames' | 'durationSeconds'>;
    levels: readonly S3WaveformLevel[];
}>;
export type S3WaveformDetail = Readonly<{
    filename: string; format: S3WavFormat; startFrame: number; endFrame: number;
    level: S3WaveformLevel;
}>;
function same(a: fs.Stats, b: fs.Stats): boolean {
    return b.isFile() && !b.isSymbolicLink() && a.dev === b.dev && a.ino === b.ino &&
        a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
function withWav<T>(root: string, recording: string, read: (fd: number, format: S3WavFormat, filename: string) => T, choice?: string): T {
    const found = discoverS3RecordingWav(root, recording, choice);
    assert.ok(found.status === 'available' && found.selectedPath !== null && found.selected !== null,
        found.reason ?? 'No unambiguous WAV.');
    const file = found.selectedPath;
    const before = fs.lstatSync(file);
    assert.ok(before.isFile() && !before.isSymbolicLink() && before.size === found.selected.bytes);
    const validated = inspectS3WavFile(file, before.size);
    assert.ok(validated.status === 'available' && validated.format !== null, validated.reason ?? 'Invalid WAV.');
    assert.ok(same(before, fs.lstatSync(file)), 'WAV changed during validation.');
    const fd = fs.openSync(file, 'r');
    try {
        assert.ok(same(before, fs.fstatSync(fd)), 'WAV changed during open.');
        const result = read(fd, validated.format, found.selected.filename);
        assert.ok(same(before, fs.fstatSync(fd)) && same(before, fs.lstatSync(file)), 'WAV changed during extraction.');
        const after = discoverS3RecordingWav(root, recording, choice);
        assert.ok(after.status === 'available' && after.selectedPath === file && after.selected?.bytes === before.size,
            'WAV admission changed during extraction.');
        return result;
    } finally { fs.closeSync(fd); }
}
function readLevel(fd: number, format: S3WavFormat, start: number, end: number, framesPerBin: number,
    counter?: S3ProgressCounter): S3WaveformLevel {
    const stride = format.channels * 2;
    const binCount = Math.ceil((end - start) / framesPerBin);
    const peaks = new Float32Array(binCount * stride);
    for (let i = 0; i < peaks.length; i += 2) { peaks[i] = Infinity; peaks[i + 1] = -Infinity; }
    const buffer = Buffer.alloc(READ_FRAMES * format.blockAlign);
    const bytesPerSample = format.bitsPerSample / 8;
    const scale = 2 ** (format.bitsPerSample - 1);
    for (let frame = start; frame < end;) {
        const count = Math.min(READ_FRAMES, end - frame);
        const bytes = count * format.blockAlign;
        for (let done = 0; done < bytes;) {
            const n = fs.readSync(fd, buffer, done, bytes - done, format.dataOffset + frame * format.blockAlign + done);
            assert.ok(n > 0, 'Incomplete PCM read.'); done += n;
        }
        for (let i = 0; i < count; i++) {
            const bin = Math.floor((frame + i - start) / framesPerBin) * stride;
            for (let c = 0; c < format.channels; c++) {
                const p = bin + c * 2;
                const value = buffer.readIntLE(i * format.blockAlign + c * bytesPerSample, bytesPerSample) / scale;
                if (value < peaks[p]) peaks[p] = value;
                if (value > peaks[p + 1]) peaks[p + 1] = value;
            }
        }
        frame += count;
        counter?.update(frame - start);
    }
    return Object.freeze({ framesPerBin, binCount, peaks });
}
export function coarsen(level: S3WaveformLevel, channels: number): S3WaveformLevel {
    const stride = channels * 2;
    const binCount = Math.ceil(level.binCount / 2);
    const peaks = new Float32Array(binCount * stride);
    for (let i = 0; i < binCount; i++) {
        const a = i * 2 * stride, b = Math.min(i * 2 + 1, level.binCount - 1) * stride;
        for (let c = 0; c < stride; c += 2) {
            peaks[i * stride + c] = Math.min(level.peaks[a + c], level.peaks[b + c]);
            peaks[i * stride + c + 1] = Math.max(level.peaks[a + c + 1], level.peaks[b + c + 1]);
        }
    }
    return Object.freeze({ framesPerBin: level.framesPerBin * 2, binCount, peaks });
}
export function overviewFramesPerBin(sampleFrames: number): number {
    let frames = MIN_BASE_FRAMES;
    while (Math.ceil(sampleFrames / frames) > MAX_BASE_BINS) frames *= 2;
    return frames;
}
// Adaptive base resolution keeps a full overview bounded even for long WAVs.
// Each coarser level preserves all extrema, including the final partial bin.
export function buildS3RecordingWaveform(root: string, recording: string, choice?: string, progress?: S3ProgressSink): S3Waveform {
    let counter: S3ProgressCounter | undefined;
    const result = withWav(root, recording, (fd, format, filename) => {
        const framesPerBin = overviewFramesPerBin(format.sampleFrames);
        counter = progress ? new S3ProgressCounter(progress,'index_wav',format.sampleFrames,format.sampleRate) : undefined;
        const levels = [readLevel(fd, format, 0, format.sampleFrames, framesPerBin, counter)];
        while (levels[levels.length - 1].binCount > 1) levels.push(coarsen(levels[levels.length - 1], format.channels));
        return Object.freeze({ filename, format, levels: Object.freeze(levels) });
    }, choice);
    counter?.finish(); return result;
}
// R4B2C: preserve the established overview resolution when adequate. Otherwise
// select the largest power-of-two bin no wider than 50 ms. For supported PCM
// rates, this is greater than 25 ms, so six hours needs at most 864,000 bins.
// Analysis needs only the base level, not the display pyramid.
const MAX_ANALYSIS_BINS = S3_MAX_RECORDING_SECONDS * 40;
export function analysisFramesPerBin(sampleFrames: number, sampleRate: number): number {
    let frames = overviewFramesPerBin(sampleFrames);
    while (frames * 20 > sampleRate) frames /= 2;
    assert.ok(Number.isSafeInteger(frames) && frames >= MIN_BASE_FRAMES &&
        frames * 20 <= sampleRate && Math.ceil(sampleFrames / frames) <= MAX_ANALYSIS_BINS,
        'Waveform analysis resolution or bin budget exceeded.');
    return frames;
}
export function buildS3RecordingAnalysisWaveform(root: string, recording: string, choice?: string): S3Waveform {
    return withWav(root, recording, (fd, format, filename) => {
        const framesPerBin = analysisFramesPerBin(format.sampleFrames, format.sampleRate);
        const level = readLevel(fd, format, 0, format.sampleFrames, framesPerBin);
        return Object.freeze({ filename, format, levels: Object.freeze([level]) });
    }, choice);
}
// Exact zoom detail for a bounded native-frame interval. No scan of the rest
// of the WAV. The requested interval is half-open, [startFrame,endFrame).
// Limit both decoded frames and returned bins; one-frame bins are supported.
export function readS3RecordingWaveformDetail(root: string, recording: string,
    startFrame: number, endFrame: number, framesPerBin: number, choice?: string): S3WaveformDetail {
    assert.ok(Number.isSafeInteger(startFrame) && startFrame >= 0 && Number.isSafeInteger(endFrame) && endFrame > startFrame);
    assert.ok(Number.isSafeInteger(framesPerBin) && framesPerBin >= 1 && framesPerBin <= MAX_DETAIL_FRAMES);
    assert.ok(endFrame - startFrame <= MAX_DETAIL_FRAMES && Math.ceil((endFrame - startFrame) / framesPerBin) <= MAX_DETAIL_BINS,
        'Waveform detail request exceeds limits.');
    return withWav(root, recording, (fd, format, filename) => {
        assert.ok(endFrame <= format.sampleFrames, 'Detail range exceeds WAV.');
        return Object.freeze({ filename, format, startFrame, endFrame, level: readLevel(fd, format, startFrame, endFrame, framesPerBin) });
    }, choice);
}

function fixture(bits: number, channels: number, frames: number): Buffer {
    const sampleBytes = bits / 8, align = channels * sampleBytes;
    const dataBytes = frames * align, pad = dataBytes % 2;
    // Odd-sized JUNK chunk plus pad exercises nonstandard data offset.
    const b = Buffer.alloc(56 + dataBytes + pad);
    b.write('RIFF', 0); b.writeUInt32LE(b.length - 8, 4); b.write('WAVE', 8);
    b.write('JUNK', 12); b.writeUInt32LE(3, 16);
    b.write('fmt ', 24); b.writeUInt32LE(16, 28); b.writeUInt16LE(1, 32);
    b.writeUInt16LE(channels, 34); b.writeUInt32LE(44100, 36); b.writeUInt32LE(44100 * align, 40);
    b.writeUInt16LE(align, 44); b.writeUInt16LE(bits, 46); b.write('data', 48); b.writeUInt32LE(dataBytes, 52);
    const scale = 2 ** (bits - 1);
    for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) {
        // Separate channel peaks, opposite polarity and a tail transient.
        const value = i === frames - 1 ? (c === 0 ? -scale : scale / 2) :
            i === 17 ? (c === 0 ? scale / 4 : -scale / 8) :
                i === 19 ? (c === 0 ? -scale / 2 : scale / 4) : 0;
        b.writeIntLE(value, 56 + i * align + c * sampleBytes, sampleBytes);
    }
    return b;
}
function test(): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-waveform-'));
    const session = 'StageS3-2001-02-03T04-15-06-007Z-ab0003';
    const dir = path.join(root, session), recording = path.join(dir, session + '.jsonl');
    const file = path.join(dir, 'Original mix.wav');
    try {
        fs.mkdirSync(dir); fs.writeFileSync(recording, '{}\n');
        for (const bits of [16, 24, 32]) for (const channels of [1, 2]) {
            const frames = 259, bytes = fixture(bits, channels, frames);
            fs.writeFileSync(file, bytes);
            const w = buildS3RecordingWaveform(root, recording), l = w.levels[0];
            assert.equal(w.format.dataOffset, 56); assert.equal(w.format.sampleFrames, frames);
            assert.equal(w.format.bitsPerSample, bits); assert.equal(w.format.channels, channels);
            assert.equal(l.framesPerBin, 128); assert.equal(l.binCount, 3);
            assert.deepEqual(Array.from(l.peaks), channels === 2 ?
                [-.5, .25, -.125, .25, 0, 0, 0, 0, -1, 0, 0, .5] : [-.5, .25, 0, 0, -1, 0]);
            const last = w.levels[w.levels.length - 1];
            assert.equal(last.binCount, 1);
            assert.deepEqual(Array.from(last.peaks), channels === 2 ? [-1, .25, -.125, .5] : [-1, .25]);
            const d = readS3RecordingWaveformDetail(root, recording, 17, 20, 1);
            assert.equal(d.level.binCount, 3); assert.equal(d.startFrame, 17);
            assert.deepEqual(Array.from(d.level.peaks), channels === 2 ?
                [.25, .25, -.125, -.125, 0, 0, 0, 0, -.5, -.5, .25, .25] : [.25, .25, 0, 0, -.5, -.5]);
            assert.deepEqual(fs.readFileSync(file), bytes);
        }
        console.log('F9C8D4V1 native PCM extrema, mono/stereo, padded chunks and partial bins: PASS');
        console.log('F9C8D4V1 multiresolution aggregation and exact frame-range detail: PASS');
        // A short input must keep exactly the original analysis resolution and peaks.
        const short = buildS3RecordingWaveform(root, recording);
        const shortAnalysis = buildS3RecordingAnalysisWaveform(root, recording);
        assert.deepEqual(shortAnalysis.levels, [short.levels[0]]);
        // Test all admitted integer rates at the six-hour planning boundary.
        // Some rates/channel/bit combinations exceed RIFF capacity; this does
        // not bypass the WAV validator's independent file-size restriction.
        for (let rate = 8000; rate <= 192000; rate++) {
            const frames = rate * S3_MAX_RECORDING_SECONDS;
            const bin = analysisFramesPerBin(frames, rate);
            assert.ok(bin * 20 <= rate && Math.ceil(frames / bin) <= MAX_ANALYSIS_BINS);
        }
        // Exercise actual PCM reading beyond the old 50 ms resolution cutoff
        // with a zero-extended 8 kHz mono file, plus a final partial-bin pulse.
        const longFrames = MAX_BASE_BINS * 256 + 1;
        const header = fixture(16, 1, 1).subarray(0, 56);
        header.writeUInt32LE(8000, 36); header.writeUInt32LE(16000, 40);
        header.writeUInt32LE(48 + longFrames * 2, 4);
        header.writeUInt32LE(longFrames * 2, 52);
        const longFile = path.join(dir, 'original.bak');
        fs.renameSync(file, longFile);
        try {
            fs.writeFileSync(file, header); fs.truncateSync(file, 56 + longFrames * 2);
            const fd = fs.openSync(file, 'r+');
            try {
                const pulse = Buffer.alloc(2); pulse.writeInt16LE(-16384);
                assert.equal(fs.writeSync(fd, pulse, 0, 2, 56 + (longFrames - 1) * 2), 2);
            } finally { fs.closeSync(fd); }
            const overview = buildS3RecordingWaveform(root, recording);
            const analysis = buildS3RecordingAnalysisWaveform(root, recording);
            assert.equal(overview.levels[0].framesPerBin, 512);
            assert.equal(analysis.levels.length, 1);
            const level = analysis.levels[0];
            assert.equal(level.framesPerBin, 256);
            assert.equal(level.binCount, MAX_BASE_BINS + 1);
            assert.equal(level.peaks[0], 0);
            assert.deepEqual(Array.from(level.peaks.subarray(-2)), [-.5, -.5]);
            assert.equal(fs.statSync(file).size, 56 + longFrames * 2);
        } finally { fs.rmSync(file, { force: true }); fs.renameSync(longFile, file); }
        console.log('R4B2C analysis resolution, six-hour bin budget, short parity and long PCM tail: PASS (hardware NONE)');
        assert.throws(() => readS3RecordingWaveformDetail(root, recording, 0, 260, 1));
        assert.throws(() => readS3RecordingWaveformDetail(root, recording, 0, 9000, 1));
        assert.throws(() => readS3RecordingWaveformDetail(root, recording, -1, 2, 1));
        fs.writeFileSync(path.join(dir, 'second.wav'), fixture(16, 1, 10));
        assert.throws(() => buildS3RecordingWaveform(root, recording));
        assert.equal(buildS3RecordingWaveform(root, recording, 'second.wav').format.sampleFrames, 10);
        assert.equal(readS3RecordingWaveformDetail(root, recording, 0, 10, 1, 'second.wav').filename, 'second.wav');
        assert.throws(() => readS3RecordingWaveformDetail(root, recording, 0, 11, 1, 'second.wav'));
        fs.unlinkSync(path.join(dir, 'second.wav'));
        fs.writeFileSync(file, Buffer.alloc(44));
        assert.throws(() => buildS3RecordingWaveform(root, recording));
        fs.unlinkSync(file);
        assert.throws(() => buildS3RecordingWaveform(root, recording));
        assert.equal(fs.existsSync(path.join(dir, 'sync.json')), false);
        console.log('F9C8D4V1 bounded detail, missing/ambiguous/malformed WAV and read-only extraction: PASS (hardware NONE)');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
if (require.main === module) {
    try {
        test();
        if (process.argv[2]) {
            const recording = path.resolve(process.argv[2]);
            const root = path.dirname(path.dirname(recording));
            const w = buildS3RecordingWaveform(root, recording);
            console.log(JSON.stringify({
                filename: w.filename, channels: w.format.channels,
                sampleRate: w.format.sampleRate, bitsPerSample: w.format.bitsPerSample,
                sampleFrames: w.format.sampleFrames, durationSeconds: w.format.durationSeconds,
                levels: w.levels.map(l => ({ framesPerBin: l.framesPerBin, binCount: l.binCount }))
            }, null, 2));
        }
    } catch (error) { console.error('F9C8D4V1 waveform FAILED:', error); process.exitCode = 1; }
}
