import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { analysisFramesPerBin, overviewFramesPerBin, coarsen,
    buildS3RecordingWaveform, buildS3RecordingAnalysisWaveform } from './s3-recording-waveform';
import type { S3WaveformLevel } from './s3-recording-waveform';
import { auditS3DecodedFrames } from './s3-decoded-frame-audit';
import type { S3DecodedFrameAudit } from './s3-decoded-frame-audit';
import { createS3AudioTimeline } from './s3-recording-audio-validator';
import type { S3AudioTimeline } from './s3-recording-audio-validator';
import { resolveS3DecoderPaths } from './s3-audio-decoder-runtime';
import { S3_MAX_RECORDING_SECONDS } from './s3-recording-capacity';

// R6C2A: accumulate extrema from the already audited interleaved f32le pass.
// No persistent PCM file, sample-rate conversion, clipping, or extra decode.
// A result is provisional until the audit and exact sample count both pass.
export type S3CompressedWaveform = Readonly<{
    filename: string;
    audit: S3DecodedFrameAudit;
    levels: readonly S3WaveformLevel[];
    analysis: S3WaveformLevel;
}>;

export class PeakAccumulator {
    private readonly timeline: S3AudioTimeline;
    private readonly frameBytes: number;
    private readonly carry: Buffer;
    private pending = 0;
    private frames = 0;
    private finished = false;
    private readonly overview: S3WaveformLevel;
    private readonly analysis: S3WaveformLevel;
    constructor(t: S3AudioTimeline) {
        this.timeline = createS3AudioTimeline(t.channels, t.sampleRate, t.sampleFrames);
        this.frameBytes = t.channels * 4;
        this.carry = Buffer.alloc(this.frameBytes);
        const create = (framesPerBin: number): S3WaveformLevel => {
            const binCount = Math.ceil(t.sampleFrames / framesPerBin);
            const peaks = new Float32Array(binCount * t.channels * 2);
            for (let i = 0; i < peaks.length; i += 2) { peaks[i] = Infinity; peaks[i + 1] = -Infinity; }
            return Object.freeze({ framesPerBin, binCount, peaks });
        };
        this.overview = create(overviewFramesPerBin(t.sampleFrames));
        const bins = analysisFramesPerBin(t.sampleFrames, t.sampleRate);
        this.analysis = bins === this.overview.framesPerBin ? this.overview : create(bins);
    }
    private frame(buffer: Buffer, offset: number): void {
        const channels = this.timeline.channels;
        const a = Math.floor(this.frames / this.overview.framesPerBin) * channels * 2;
        const b = Math.floor(this.frames / this.analysis.framesPerBin) * channels * 2;
        for (let c = 0; c < channels; c++) {
            const value = buffer.readFloatLE(offset + c * 4);
            assert.ok(Number.isFinite(value), 'waveform_nonfinite_pcm');
            const p = a + c * 2, q = b + c * 2;
            if (value < this.overview.peaks[p]) this.overview.peaks[p] = value;
            if (value > this.overview.peaks[p + 1]) this.overview.peaks[p + 1] = value;
            if (this.analysis !== this.overview) {
                if (value < this.analysis.peaks[q]) this.analysis.peaks[q] = value;
                if (value > this.analysis.peaks[q + 1]) this.analysis.peaks[q + 1] = value;
            }
        }
        this.frames++;
    }
    public add(chunk: Buffer): void {
        assert.ok(!this.finished, 'waveform_already_finished');
        assert.ok(chunk.length <= (this.timeline.sampleFrames - this.frames) * this.frameBytes - this.pending,
            'waveform_pcm_overrun');
        let offset = 0;
        if (this.pending > 0) {
            const take = Math.min(this.frameBytes - this.pending, chunk.length);
            chunk.copy(this.carry, this.pending, 0, take); this.pending += take; offset += take;
            if (this.pending === this.frameBytes) { this.frame(this.carry, 0); this.pending = 0; }
        }
        while (offset + this.frameBytes <= chunk.length) {
            this.frame(chunk, offset); offset += this.frameBytes;
        }
        if (offset < chunk.length) {
            this.pending = chunk.length - offset; chunk.copy(this.carry, 0, offset);
        }
    }
    public finish(): Pick<S3CompressedWaveform, 'levels' | 'analysis'> {
        assert.ok(!this.finished, 'waveform_already_finished');
        assert.ok(this.pending === 0 && this.frames === this.timeline.sampleFrames, 'waveform_pcm_count_mismatch');
        this.finished = true;
        const levels = [this.overview];
        while (levels[levels.length - 1].binCount > 1) levels.push(coarsen(levels[levels.length - 1], this.timeline.channels));
        return Object.freeze({ levels: Object.freeze(levels), analysis: this.analysis });
    }
}

// Trusted local path only, not a browser input. Must run in a worker before
// dashboard integration. The session-binding layer is a later checkpoint.
export async function buildS3CompressedWaveform(directory: string, file: string,
    signal?: AbortSignal): Promise<S3CompressedWaveform> {
    let accumulator: PeakAccumulator | undefined;
    const audit = await auditS3DecodedFrames(directory, file, signal, decoded => {
        const current = new PeakAccumulator(decoded.timeline);
        accumulator = current;
        return chunk => current.add(chunk);
    });
    assert.ok(accumulator !== undefined, 'waveform_consumer_missing');
    assert.ok(!signal?.aborted, 'decode_cancelled');
    return Object.freeze({ filename: path.basename(file), audit, ...accumulator.finish() });
}

function testAccumulator(): void {
    for (const channels of [1, 2]) {
        const timeline = createS3AudioTimeline(channels, 44100, 259);
        const bytes = Buffer.alloc(timeline.sampleFrames * channels * 4);
        for (let i = 0; i < timeline.sampleFrames; i++) for (let c = 0; c < channels; c++) {
            const v = i === 258 ? (c === 0 ? -1 : 1.25) : i === 17 ? (c === 0 ? .25 : -.125) :
                i === 19 ? (c === 0 ? -.5 : .25) : 0;
            bytes.writeFloatLE(v, (i * channels + c) * 4);
        }
        const a = new PeakAccumulator(timeline);
        for (let i = 0; i < bytes.length; i += 7) a.add(bytes.subarray(i, i + 7));
        const result = a.finish();
        assert.equal(result.levels[0].framesPerBin, 128);
        assert.deepEqual(Array.from(result.levels[0].peaks), channels === 2 ?
            [-.5,.25,-.125,.25,0,0,0,0,-1,0,0,1.25] : [-.5,.25,0,0,-1,0]);
        assert.deepEqual(Array.from(result.levels[result.levels.length - 1].peaks), channels === 2 ? [-1,.25,-.125,1.25] : [-1,.25]);
        assert.equal(result.analysis, result.levels[0]);
        assert.throws(() => a.add(Buffer.alloc(0)), /already_finished/);
        const partial = new PeakAccumulator(timeline); partial.add(bytes.subarray(0, -1));
        assert.throws(() => partial.finish(), /count_mismatch/);
        const excess = new PeakAccumulator(timeline); assert.throws(() => excess.add(Buffer.alloc(bytes.length + 1)), /overrun/);
        const bad = Buffer.from(bytes); bad.writeFloatLE(NaN, 0);
        assert.throws(() => new PeakAccumulator(timeline).add(bad), /nonfinite/);
    }
    for (const rate of [8000, 44100, 48000, 192000]) {
        const count = rate * S3_MAX_RECORDING_SECONDS;
        assert.ok(Math.ceil(count / overviewFramesPerBin(count)) <= 131072);
        assert.ok(Math.ceil(count / analysisFramesPerBin(count, rate)) <= 864000);
        assert.ok(analysisFramesPerBin(count, rate) * 20 <= rate);
    }
    console.log('R6C2A split PCM frames, extrema, partial bins, nonfinite refusal and six-hour bin budgets: PASS');
}

async function realTest(directory: string): Promise<void> {
    const pair = resolveS3DecoderPaths(directory);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-compressed-waveform-'));
    const session = 'StageS3-2001-02-03T04-15-06-007Z-ab0003';
    const dir = path.join(root, session), recording = path.join(dir, session + '.jsonl');
    const wav = path.join(dir, 'Reference.wav');
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.toUpperCase() === 'FFREPORT') delete env[key];
    const run = (args: string[]) => execFileSync(pair.ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', ...args],
        { env, cwd: path.dirname(pair.ffmpeg), windowsHide: true, timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
    try {
        fs.mkdirSync(dir); fs.writeFileSync(recording, '{}\n');
        // Exact 16-bit reference, different signals per channel, partial last bin.
        const frames = 88217, b = Buffer.alloc(44 + frames * 4);
        b.write('RIFF', 0); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8);
        b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22);
        b.writeUInt32LE(44100, 24); b.writeUInt32LE(176400, 28); b.writeUInt16LE(4, 32);
        b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(frames * 4, 40);
        for (let i = 0; i < frames; i++) {
            b.writeInt16LE(i === frames - 1 ? -32768 : Math.round(12000 * Math.sin(i * 2 * Math.PI * 440 / 44100)), 44 + i * 4);
            b.writeInt16LE(i === frames - 1 ? 16384 : Math.round(8000 * Math.sin(i * 2 * Math.PI * 660 / 44100)), 46 + i * 4);
        }
        fs.writeFileSync(wav, b);
        const expected = buildS3RecordingWaveform(root, recording);
        const expectedAnalysis = buildS3RecordingAnalysisWaveform(root, recording);
        const flac = path.join(dir, 'Reference.FLAC');
        run(['-n', '-i', wav, '-c:a', 'flac', flac]);
        const f = await buildS3CompressedWaveform(directory, flac);
        assert.equal(f.audit.decoded.timeline.sampleFrames, frames);
        assert.deepEqual(f.levels, expected.levels);
        assert.deepEqual(f.analysis, expectedAnalysis.levels[0]);
        console.log('R6C2A real lossless FLAC waveform equals native WAV at every level: PASS');
        for (const [name, extra] of [['CBR.mp3', ['-b:a', '320k']], ['VBR.mp3', ['-q:a', '2']],
            ['Tagless.mp3', ['-b:a', '192k', '-write_xing', '0']]] as const) {
            const file = path.join(dir, name);
            run(['-n', '-i', wav, '-c:a', 'libmp3lame', ...extra, file]);
            const original = fs.readFileSync(file);
            const r = await buildS3CompressedWaveform(directory, file);
            const t = r.audit.decoded.timeline;
            const raw = run(['-c:a', r.audit.decoded.decoderName, '-i', file, '-map', '0:a:0', '-c:a', 'pcm_f32le', '-f', 'f32le', 'pipe:1']);
            assert.equal(raw.length, t.sampleFrames * t.channels * 4);
            const l = r.levels[0];
            // Independent bin oracle over the small disposable decoded fixture.
            for (let bin = 0; bin < l.binCount; bin++) for (let c = 0; c < t.channels; c++) {
                let min = Infinity, max = -Infinity;
                for (let i = bin * l.framesPerBin; i < Math.min(t.sampleFrames, (bin + 1) * l.framesPerBin); i++) {
                    const v = raw.readFloatLE((i * t.channels + c) * 4); min = Math.min(min, v); max = Math.max(max, v);
                }
                // Numeric equality tolerates signed zero but no amplitude error.
                assert.ok(l.peaks[(bin * t.channels + c) * 2] === min);
                assert.ok(l.peaks[(bin * t.channels + c) * 2 + 1] === max);
            }
            assert.deepEqual(fs.readFileSync(file), original);
            if (name === 'Tagless.mp3') assert.equal(r.audit.extentEvidence, 'original_extent_unverified');
            else assert.equal(t.sampleFrames, frames);
        }
        const broken = path.join(dir, 'Broken.flac'); const originalFlac = fs.readFileSync(flac);
        fs.writeFileSync(broken, originalFlac.subarray(0, -1));
        await assert.rejects(buildS3CompressedWaveform(directory, broken));
        const abort = new AbortController(); abort.abort();
        await assert.rejects(buildS3CompressedWaveform(directory, flac, abort.signal), /decode_cancelled/);
        await assert.rejects(auditS3DecodedFrames(directory, flac, undefined, () => () => { throw new Error('fixture_consumer_failure'); }), /fixture_consumer_failure/);
        assert.deepEqual(fs.readFileSync(flac), originalFlac); assert.deepEqual(fs.readFileSync(wav), b);
        assert.equal(fs.existsSync(path.join(dir, 'sync.json')), false);
        console.log('R6C2A real CBR/VBR/tagless MP3 extrema, audit refusal, cancellation and source preservation: PASS (hardware NONE)');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
async function main(): Promise<void> {
    testAccumulator();
    if (process.argv.length === 2) return;
    assert.ok(process.argv.length === 4 && process.argv[2] === '--probe', 'Usage: s3-compressed-waveform.js [--probe <absolute decoder directory>]');
    await realTest(process.argv[3]);
}
if (require.main === module) void main().catch(error => {
    console.error('R6C2A compressed waveform FAILED:', error); process.exitCode = 1;
});
