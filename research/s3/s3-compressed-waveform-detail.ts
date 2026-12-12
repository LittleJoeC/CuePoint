import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { auditS3DecodedFrames } from './s3-decoded-frame-audit';
import type { S3DecodedFrameAudit } from './s3-decoded-frame-audit';
import { createS3AudioTimeline } from './s3-recording-audio-validator';
import type { S3AudioTimeline } from './s3-recording-audio-validator';
import type { S3WaveformLevel } from './s3-recording-waveform';
import { readS3RecordingWaveformDetail } from './s3-recording-waveform';
import { resolveS3DecoderPaths } from './s3-audio-decoder-runtime';

// R6C2B: correctness reference for exact compressed zoom. Full audited decode,
// not a random-access or latency-qualified implementation. Run in a worker.
// Never publish provisional peaks, and never pass an HTTP-supplied path.
const MAX_DETAIL_BINS = 8192;
const MAX_DETAIL_FRAMES = 192000 * 30;
export type S3CompressedWaveformDetail = Readonly<{
    filename: string; audit: S3DecodedFrameAudit;
    startFrame: number; endFrame: number; level: S3WaveformLevel;
}>;
function checkRange(start: number, end: number, framesPerBin: number): void {
    assert.ok(Number.isSafeInteger(start) && start >= 0 && Number.isSafeInteger(end) && end > start,
        'detail_invalid_range');
    assert.ok(Number.isSafeInteger(framesPerBin) && framesPerBin >= 1 && framesPerBin <= MAX_DETAIL_FRAMES &&
        end - start <= MAX_DETAIL_FRAMES && Math.ceil((end - start) / framesPerBin) <= MAX_DETAIL_BINS,
        'detail_request_limit');
}
class DetailAccumulator {
    private readonly frameBytes: number;
    private readonly totalBytes: number;
    private readonly startByte: number;
    private readonly endByte: number;
    private readonly carry: Buffer;
    private readonly level: S3WaveformLevel;
    private received = 0;
    private frames = 0;
    private pending = 0;
    private finished = false;
    constructor(t: S3AudioTimeline, start: number, end: number, framesPerBin: number) {
        checkRange(start, end, framesPerBin);
        const timeline = createS3AudioTimeline(t.channels, t.sampleRate, t.sampleFrames);
        assert.ok(end <= timeline.sampleFrames, 'detail_range_exceeds_audio');
        this.frameBytes = timeline.channels * 4;
        this.totalBytes = timeline.sampleFrames * this.frameBytes;
        this.startByte = start * this.frameBytes; this.endByte = end * this.frameBytes;
        this.carry = Buffer.alloc(this.frameBytes);
        const binCount = Math.ceil((end - start) / framesPerBin);
        const peaks = new Float32Array(binCount * timeline.channels * 2);
        for (let i = 0; i < peaks.length; i += 2) { peaks[i] = Infinity; peaks[i + 1] = -Infinity; }
        this.level = Object.freeze({ framesPerBin, binCount, peaks });
    }
    private frame(buffer: Buffer, offset: number): void {
        const channels = this.frameBytes / 4;
        const bin = Math.floor(this.frames / this.level.framesPerBin) * channels * 2;
        for (let c = 0; c < channels; c++) {
            const v = buffer.readFloatLE(offset + c * 4), p = bin + c * 2;
            assert.ok(Number.isFinite(v), 'detail_nonfinite_pcm');
            if (v < this.level.peaks[p]) this.level.peaks[p] = v;
            if (v > this.level.peaks[p + 1]) this.level.peaks[p + 1] = v;
        }
        this.frames++;
    }
    public add(chunk: Buffer): void {
        assert.ok(!this.finished, 'detail_already_finished');
        assert.ok(chunk.length <= this.totalBytes - this.received, 'detail_pcm_overrun');
        // Intersect the byte stream with the requested native frame interval.
        // No per-sample loop or retained PCM outside the requested interval.
        const start = Math.max(0, this.startByte - this.received);
        const end = Math.min(chunk.length, this.endByte - this.received);
        this.received += chunk.length;
        if (start >= end) return;
        let offset = start;
        if (this.pending) {
            const take = Math.min(this.frameBytes - this.pending, end - offset);
            chunk.copy(this.carry, this.pending, offset, offset + take);
            this.pending += take; offset += take;
            if (this.pending === this.frameBytes) { this.frame(this.carry, 0); this.pending = 0; }
        }
        while (offset + this.frameBytes <= end) { this.frame(chunk, offset); offset += this.frameBytes; }
        if (offset < end) { this.pending = end - offset; chunk.copy(this.carry, 0, offset, end); }
    }
    public finish(): S3WaveformLevel {
        assert.ok(!this.finished, 'detail_already_finished');
        assert.ok(this.received === this.totalBytes && this.pending === 0 &&
            this.frames === (this.endByte - this.startByte) / this.frameBytes, 'detail_pcm_count_mismatch');
        this.finished = true;
        return this.level;
    }
}
export async function readS3CompressedWaveformDetailReference(directory: string, file: string,
    startFrame: number, endFrame: number, framesPerBin: number, signal?: AbortSignal): Promise<S3CompressedWaveformDetail> {
    checkRange(startFrame, endFrame, framesPerBin);
    let accumulator: DetailAccumulator | undefined;
    const audit = await auditS3DecodedFrames(directory, file, signal, decoded => {
        const a = new DetailAccumulator(decoded.timeline, startFrame, endFrame, framesPerBin);
        accumulator = a;
        return chunk => a.add(chunk);
    });
    assert.ok(!signal?.aborted, 'decode_cancelled');
    assert.ok(accumulator !== undefined, 'detail_consumer_missing');
    return Object.freeze({ filename: path.basename(file), audit, startFrame, endFrame, level: accumulator.finish() });
}
function oracle(raw: Buffer, channels: number, start: number, end: number, bin: number): S3WaveformLevel {
    const binCount = Math.ceil((end - start) / bin), peaks = new Float32Array(binCount * channels * 2);
    for (let b = 0; b < binCount; b++) for (let c = 0; c < channels; c++) {
        let min = Infinity, max = -Infinity;
        for (let i = start + b * bin; i < Math.min(end, start + (b + 1) * bin); i++) {
            const v = raw.readFloatLE((i * channels + c) * 4);
            min = Math.min(min, v); max = Math.max(max, v);
        }
        peaks[(b * channels + c) * 2] = min; peaks[(b * channels + c) * 2 + 1] = max;
    }
    return { framesPerBin: bin, binCount, peaks };
}
function equalLevel(a: S3WaveformLevel, b: S3WaveformLevel): void {
    assert.equal(a.binCount, b.binCount); assert.equal(a.framesPerBin, b.framesPerBin);
    assert.equal(a.peaks.length, b.peaks.length);
    assert.ok(a.peaks.every((v, i) => v === b.peaks[i]), 'detail_peak_mismatch');
}
function test(): void {
    for (const channels of [1, 2]) {
        const t = createS3AudioTimeline(channels, 44100, 259), raw = Buffer.alloc(259 * channels * 4);
        for (let i = 0; i < 259 * channels; i++) raw.writeFloatLE((i % 31 - 15) / 8, i * 4);
        for (const [start, end, bin] of [[0,1,1],[17,20,1],[18,258,13],[257,259,7],[0,259,128]]) {
            for (const chunk of [1, 3, 7, 64, 1024]) {
                const a = new DetailAccumulator(t, start, end, bin);
                for (let i = 0; i < raw.length; i += chunk) a.add(raw.subarray(i, i + chunk));
                equalLevel(a.finish(), oracle(raw, channels, start, end, bin));
                assert.throws(() => a.add(Buffer.alloc(0)), /already_finished/);
            }
        }
        const short = new DetailAccumulator(t, 0, 1, 1); short.add(raw.subarray(0, -1));
        assert.throws(() => short.finish(), /count_mismatch/);
        assert.throws(() => new DetailAccumulator(t, 0, 1, 1).add(Buffer.alloc(raw.length + 1)), /overrun/);
        assert.throws(() => new DetailAccumulator(t, 0, 260, 1), /exceeds_audio/);
        const bad = Buffer.from(raw); bad.writeFloatLE(NaN, channels * 4);
        assert.throws(() => new DetailAccumulator(t, 1, 2, 1).add(bad), /nonfinite/);
    }
    checkRange(0, MAX_DETAIL_FRAMES, Math.ceil(MAX_DETAIL_FRAMES / MAX_DETAIL_BINS));
    assert.throws(() => checkRange(0, MAX_DETAIL_FRAMES + 1, 1000), /request_limit/);
    assert.throws(() => checkRange(0, 8193, 1), /request_limit/);
    assert.throws(() => checkRange(-1, 1, 1), /invalid_range/);
    console.log('R6C2B exact half-open detail, arbitrary byte splits, count and bounds refusal: PASS');
}
async function realTest(directory: string): Promise<void> {
    const pair = resolveS3DecoderPaths(directory), root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-detail-reference-'));
    const session = 'StageS3-2001-02-03T04-15-06-007Z-ab0003';
    const dir = path.join(root, session), recording = path.join(dir, session + '.jsonl'), wav = path.join(dir, 'Reference.wav');
    const env = { ...process.env }; for (const k of Object.keys(env)) if (k.toUpperCase() === 'FFREPORT') delete env[k];
    const run = (args: string[]) => execFileSync(pair.ffmpeg, ['-hide_banner','-nostdin','-v','error',...args],
        { env, cwd: path.dirname(pair.ffmpeg), windowsHide: true, timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
    try {
        fs.mkdirSync(dir); fs.writeFileSync(recording, '{}\n');
        const frames = 88217, b = Buffer.alloc(44 + frames * 4);
        b.write('RIFF',0); b.writeUInt32LE(b.length-8,4); b.write('WAVEfmt ',8); b.writeUInt32LE(16,16);
        b.writeUInt16LE(1,20); b.writeUInt16LE(2,22); b.writeUInt32LE(44100,24); b.writeUInt32LE(176400,28);
        b.writeUInt16LE(4,32); b.writeUInt16LE(16,34); b.write('data',36); b.writeUInt32LE(frames*4,40);
        for(let i=0;i<frames;i++) { b.writeInt16LE(Math.round(10000*Math.sin(i*.123)),44+i*4); b.writeInt16LE(Math.round(8000*Math.cos(i*.052)),46+i*4); }
        fs.writeFileSync(wav,b);
        for (const [name, args] of [['Reference.flac',['-c:a','flac']],['CBR.mp3',['-c:a','libmp3lame','-b:a','320k']],
            ['VBR.mp3',['-c:a','libmp3lame','-q:a','2']],['Tagless.mp3',['-c:a','libmp3lame','-b:a','192k','-write_xing','0']]] as const) {
            const file=path.join(dir,name); run(['-n','-i',wav,...args,file]); const original=fs.readFileSync(file);
            const first=await readS3CompressedWaveformDetailReference(directory,file,17,2049,13);
            const t=first.audit.decoded.timeline;
            const raw=run(['-c:a',first.audit.decoded.decoderName,'-i',file,'-map','0:a:0','-c:a','pcm_f32le','-f','f32le','pipe:1']);
            assert.equal(raw.length,t.sampleFrames*t.channels*4);
            equalLevel(first.level,oracle(raw,t.channels,17,2049,13));
            for(const [start,end,bin] of [[0,19,1],[44101,44523,7],[t.sampleFrames-259,t.sampleFrames,17]]) {
                const d=await readS3CompressedWaveformDetailReference(directory,file,start,end,bin);
                equalLevel(d.level,oracle(raw,t.channels,start,end,bin));
                if(name.endsWith('.flac')) equalLevel(d.level,readS3RecordingWaveformDetail(root,recording,start,end,bin).level);
            }
            assert.deepEqual(fs.readFileSync(file),original);
            console.log(`${name}: exact start/middle/tail detail matches decoded PCM`);
        }
        const flac=path.join(dir,'Reference.flac'), broken=path.join(dir,'Broken.flac');
        fs.writeFileSync(broken,fs.readFileSync(flac).subarray(0,-1));
        await assert.rejects(readS3CompressedWaveformDetailReference(directory,broken,0,10,1));
        await assert.rejects(readS3CompressedWaveformDetailReference(directory,flac,frames,frames+1,1),/exceeds_audio/);
        const cancel=new AbortController(); cancel.abort();
        await assert.rejects(readS3CompressedWaveformDetailReference(directory,flac,0,10,1,cancel.signal),/decode_cancelled/);
        assert.deepEqual(fs.readFileSync(wav),b);
        assert.equal(fs.existsSync(path.join(dir,'sync.json')),false);
        console.log('R6C2B real FLAC/WAV parity, CBR/VBR/tagless MP3 detail, refusal and source preservation: PASS (hardware NONE)');
    } finally { fs.rmSync(root,{recursive:true,force:true}); }
}
async function main(): Promise<void> {
    test();
    if (process.argv.length===2) return;
    assert.ok(process.argv.length===4 && process.argv[2]==='--probe','Usage: s3-compressed-waveform-detail.js [--probe <absolute decoder directory>]');
    await realTest(process.argv[3]);
}
if(require.main===module) void main().catch(error=>{console.error('R6C2B detail reference FAILED:',error);process.exitCode=1;});
