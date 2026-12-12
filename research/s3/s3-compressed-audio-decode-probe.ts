import { withoutS3LegacyContext } from './s3-legacy-compatibility';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveS3DecoderPaths, probeS3DecoderRuntime } from './s3-audio-decoder-runtime';
import { createS3AudioTimeline } from './s3-recording-audio-validator';
import type { S3AudioTimeline } from './s3-recording-audio-validator';
import { S3_MAX_RECORDING_SECONDS } from './s3-recording-capacity';
import { getS3AudioFormatHint } from './s3-recording-audio-discovery';

// R6C1B: diagnostic only. Count PCM actually emitted by a trusted decoder.
// No session admission, calibration, random seeking or browser binding yet.
// In particular, the emitted MP3 timeline is NOT proof of the source PCM
// timeline, complete compressed input, or stable per-frame format.
const PROBE_LIMIT = 256 * 1024;
const PROBE_TIMEOUT = 30000;
const DECODE_TIMEOUT = 30 * 60 * 1000;
const ALLOC_LIMIT = '67108864'; // individual FFmpeg allocation, not total RSS

type Kind = 'flac' | 'mp3';
type Header = Readonly<{ kind: Kind; index: number; channels: number; sampleRate: number;
    declaredFlacFrames: number | null }>;
export type S3CompressedDecodeProbe = Readonly<{
    kind: Kind; fileBytes: number; timeline: S3AudioTimeline;
    timelinePolicy: 'ffmpeg_emitted_pcm_frames';
    decoderVersion: string; decoderName: string; decoderConfiguration: string;
    declaredFlacFrames: number | null;
}>;

function stamp(file: string): string {
    const st = fs.lstatSync(file, { bigint: true });
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0n || st.size > BigInt(Number.MAX_SAFE_INTEGER))
        throw new Error('decode_not_regular_file');
    return [st.dev, st.ino, st.mode, st.size, st.mtimeNs, st.ctimeNs].join(':');
}

// Fixed command arguments; no shell. All stderr is consumed without retaining
// it. On error/cancellation, settle only after the child and pipes close.
function run(file: string, args: string[], receive: (bytes: Buffer) => void,
    timeout: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new Error('decode_cancelled'));
    const env = withoutS3LegacyContext(process.env);
    for (const key of Object.keys(env)) if (key.toUpperCase() === 'FFREPORT') delete env[key];
    env.AV_LOG_FORCE_NOCOLOR = '1';
    return new Promise((resolve, reject) => {
        const child = spawn(file, args, { cwd: path.dirname(file), env, shell: false,
            windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        let failure: Error | null = null;
        const fail = (error: Error) => {
            if (failure !== null) return;
            failure = error;
            try { child.kill('SIGKILL'); } catch { /* close event owns settlement */ }
        };
        const cancel = () => fail(new Error('decode_cancelled'));
        const timer = setTimeout(() => fail(new Error('decode_timeout')), timeout);
        signal?.addEventListener('abort', cancel, { once: true });
        child.on('error', () => fail(new Error('decoder_process_error')));
        child.stdout.on('error', () => fail(new Error('decoder_stdout_error')));
        child.stderr.on('error', () => fail(new Error('decoder_stderr_error')));
        child.stdout.on('data', (chunk: Buffer) => {
            if (failure !== null) return;
            try { receive(chunk); } catch (error) { fail(error instanceof Error ? error : new Error('decode_output_error')); }
        });
        // All commands use loglevel error. Even an exit-zero decoding error
        // must not silently produce an apparently successful result.
        child.stderr.on('data', (chunk: Buffer) => {
            if (chunk.length) fail(new Error('decoder_reported_error'));
        });
        child.once('close', code => {
            clearTimeout(timer); signal?.removeEventListener('abort', cancel);
            if (failure) reject(failure);
            else if (code !== 0) reject(new Error('decoder_exit_failed'));
            else resolve();
        });
        if (signal?.aborted) cancel();
    });
}

function parseHeader(json: string, expected: Kind): Header {
    const value = JSON.parse(json);
    if (value?.format?.format_name !== expected || !Array.isArray(value.streams))
        throw new Error('compressed_format_mismatch');
    const audio = value.streams.filter((s: any) => s?.codec_type === 'audio');
    if (audio.length !== 1 || value.streams.some((s: any) => s?.codec_type !== 'audio' &&
        !(s?.codec_type === 'video' && s?.disposition?.attached_pic === 1)))
        throw new Error('unsupported_stream_layout');
    const s = audio[0];
    if (s.codec_name !== expected || !Number.isSafeInteger(s.index) || s.index < 0 ||
        typeof s.sample_rate !== 'string' || !/^\d+$/.test(s.sample_rate))
        throw new Error('compressed_codec_or_metadata_invalid');
    const t = createS3AudioTimeline(s.channels, Number(s.sample_rate), 1);
    // FLAC's declared total is useful as an independent consistency check,
    // not a substitute for decode. MP3 duration estimates are never used.
    let declaredFlacFrames: number | null = null;
    if (expected === 'flac' && s.duration_ts !== undefined && s.duration_ts !== 'N/A') {
        if (s.time_base !== `1/${t.sampleRate}` || !Number.isSafeInteger(s.duration_ts) || s.duration_ts < 0)
            throw new Error('flac_duration_metadata_invalid');
        if (s.duration_ts > 0) {
            declaredFlacFrames = s.duration_ts;
            createS3AudioTimeline(t.channels, t.sampleRate, declaredFlacFrames);
        }
    }
    return Object.freeze({ kind: expected, index: s.index, channels: t.channels,
        sampleRate: t.sampleRate, declaredFlacFrames });
}

class FrameCounter {
    private bytes = 0;
    private readonly frameBytes: number;
    private readonly limitBytes: number;
    constructor(private readonly header: Header) {
        this.frameBytes = header.channels * 4;
        this.limitBytes = header.sampleRate * S3_MAX_RECORDING_SECONDS * this.frameBytes;
    }
    public add(bytes: number): void {
        if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.limitBytes - this.bytes)
            throw new Error('decoded_audio_duration_limit');
        this.bytes += bytes;
    }
    public finish(): S3AudioTimeline {
        if (this.bytes % this.frameBytes !== 0) throw new Error('partial_decoded_sample_frame');
        const t = createS3AudioTimeline(this.header.channels, this.header.sampleRate, this.bytes / this.frameBytes);
        if (this.header.declaredFlacFrames !== null && t.sampleFrames !== this.header.declaredFlacFrames)
            throw new Error('flac_decoded_frame_count_mismatch');
        return t;
    }
}

// Shared bounded metadata preparation. No decoded sample count is established here.
async function prepareDecode(directory: string, file: string, signal?: AbortSignal) {
    if (signal?.aborted) throw new Error('decode_cancelled');
    if (!path.isAbsolute(file) || /[\x00-\x1f\x7f]/.test(file)) throw new Error('decode_path_not_absolute');
    const kind = getS3AudioFormatHint(path.basename(file));
    if (kind !== 'flac' && kind !== 'mp3') throw new Error('unsupported_compressed_extension');
    const pair = resolveS3DecoderPaths(directory);
    const inputs = [file, pair.ffmpeg, pair.ffprobe];
    const before = inputs.map(stamp);
    const fileBytes = fs.statSync(file).size;
    const verify = () => {
        if (inputs.some((p, i) => stamp(p) !== before[i])) throw new Error('decode_input_changed');
        if (signal?.aborted) throw new Error('decode_cancelled');
    };
    const capabilities = await probeS3DecoderRuntime(directory);
    verify();
    const chunks: Buffer[] = []; let total = 0;
    await run(pair.ffprobe, ['-v', 'error', '-max_alloc', ALLOC_LIMIT,
        '-protocol_whitelist', 'file', '-format_whitelist', 'flac,mp3',
        '-show_entries', 'format=format_name:stream=index,codec_type,codec_name,sample_rate,channels,duration_ts,time_base:stream_disposition=attached_pic',
        '-of', 'json', '-i', file], chunk => {
        total += chunk.length;
        if (total > PROBE_LIMIT) throw new Error('compressed_probe_output_limit');
        chunks.push(chunk);
    }, PROBE_TIMEOUT, signal);
    verify();
    const header = parseHeader(Buffer.concat(chunks, total).toString('utf8'), kind);
    const decoder = kind === 'flac' ? 'flac' : capabilities.mp3Decoder;
    return { pair, kind, fileBytes, capabilities, header, decoder, verify };
}

// A declared FLAC count is an allocation/validation expectation, NOT decoded
// evidence. The caller must independently match native STREAMINFO, frame logs
// and emitted PCM, and guard source/decoder identity through the full audit.
// Keep the standalone probe and unknown-extent/MP3 paths unchanged.
export type S3DeclaredFlacAuditExpectation = Readonly<Omit<S3CompressedDecodeProbe, 'timeline' | 'timelinePolicy'> & {
    expectedTimeline: S3AudioTimeline;
}>;
export async function readS3DeclaredFlacAuditExpectation(directory: string, file: string,
    signal?: AbortSignal): Promise<S3DeclaredFlacAuditExpectation | null> {
    const { kind, fileBytes, capabilities, header, decoder, verify } = await prepareDecode(directory, file, signal);
    if (kind !== 'flac' || header.declaredFlacFrames === null) return null;
    const expectedTimeline = createS3AudioTimeline(header.channels, header.sampleRate, header.declaredFlacFrames);
    verify();
    return Object.freeze({ kind, fileBytes, expectedTimeline,
        decoderVersion: capabilities.version, decoderName: decoder, decoderConfiguration: capabilities.configuration,
        declaredFlacFrames: header.declaredFlacFrames });
}

// Explicit local diagnostic only. Never pass a raw browser filename or URL.
export async function probeS3CompressedDecode(directory: string, file: string,
    signal?: AbortSignal): Promise<S3CompressedDecodeProbe> {
    const { pair, kind, fileBytes, capabilities, header, decoder, verify } = await prepareDecode(directory, file, signal);
    verify();
    const count = new FrameCounter(header);
    // No explicit resampling or channel conversion. FFmpeg may still negotiate
    // its output format; changes within a stream require a later admission gate.
    await run(pair.ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-xerror',
        '-max_alloc', ALLOC_LIMIT, '-protocol_whitelist', 'file,pipe', '-err_detect', 'explode',
        '-threads', '1', '-f', kind, '-c:a', decoder, '-i', file,
        '-map', `0:${header.index}`, '-vn', '-sn', '-dn', '-c:a', 'pcm_f32le', '-f', 'f32le', 'pipe:1'],
    chunk => count.add(chunk.length), DECODE_TIMEOUT, signal);
    verify();
    const timeline = count.finish();
    return Object.freeze({ kind, fileBytes, timeline, timelinePolicy: 'ffmpeg_emitted_pcm_frames',
        decoderVersion: capabilities.version, decoderName: decoder, decoderConfiguration: capabilities.configuration,
        declaredFlacFrames: header.declaredFlacFrames });
}

function test(): void {
    const header = (kind: Kind = 'flac', duration = 123) => JSON.stringify({
        format: { format_name: kind }, streams: [{ index: 0, codec_type: 'audio', codec_name: kind,
            sample_rate: '44100', channels: 2, duration_ts: duration, time_base: '1/44100' }] });
    const h = parseHeader(header(), 'flac');
    assert.equal(h.declaredFlacFrames, 123);
    assert.equal(parseHeader(header('mp3', 999999999999), 'mp3').declaredFlacFrames, null);
    assert.throws(() => parseHeader(header(), 'mp3'), /compressed_format_mismatch/);
    assert.throws(() => parseHeader(header().replace('"channels":2', '"channels":3'), 'flac'), /unsupported_channel_count/);
    const count = new FrameCounter(h); count.add(3); count.add(981);
    assert.equal(count.finish().sampleFrames, 123);
    const short = new FrameCounter(h); short.add(8); assert.throws(() => short.finish(), /flac_decoded_frame_count_mismatch/);
    const partial = new FrameCounter(h); partial.add(1); assert.throws(() => partial.finish(), /partial_decoded_sample_frame/);
    const max = new FrameCounter(parseHeader(header('mp3'), 'mp3'));
    max.add(44100 * S3_MAX_RECORDING_SECONDS * 8);
    assert.equal(max.finish().durationSeconds, S3_MAX_RECORDING_SECONDS);
    assert.throws(() => max.add(1), /decoded_audio_duration_limit/);
    console.log('R6C1B probe metadata, split PCM chunks, frame count and duration bounds: PASS');
}

// Synthetic diagnostic only: encoders are required for these disposable
// fixtures, not for the production decoder. Never convert user recordings.
async function realTest(directory: string): Promise<void> {
    const pair = resolveS3DecoderPaths(directory);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-compressed-probe-'));
    const frames = 44100 * 2 + 17;
    const raw = path.join(root, 'fixture.pcm');
    try {
        const pcm = Buffer.alloc(frames * 4);
        for (let i = 0; i < frames; i++) {
            pcm.writeInt16LE(Math.round(12000 * Math.sin(i * 2 * Math.PI * 440 / 44100)), i * 4);
            pcm.writeInt16LE(Math.round(10000 * Math.sin(i * 2 * Math.PI * 660 / 44100)), i * 4 + 2);
        }
        fs.writeFileSync(raw, pcm);
        const encode = async (name: string, extra: string[]) => {
            const file = path.join(root, name);
            await run(pair.ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-n',
                '-f', 's16le', '-ar', '44100', '-ac', '2', '-i', raw, ...extra, file],
                () => { throw new Error('unexpected_fixture_stdout'); }, PROBE_TIMEOUT);
            return file;
        };
        const flac = await encode('reference.FLAC', ['-c:a', 'flac']);
        const cbr = await encode('constant bit rate.mp3', ['-c:a', 'libmp3lame', '-b:a', '320k', '-write_xing', '1']);
        const vbr = await encode('variable bit rate.mp3', ['-c:a', 'libmp3lame', '-q:a', '2', '-write_xing', '1']);
        const noTag = await encode('without Xing.mp3', ['-c:a', 'libmp3lame', '-b:a', '192k', '-write_xing', '0']);
        const inspect = (f: string, signal?: AbortSignal) => probeS3CompressedDecode(directory, f, signal);
        for (const f of [flac, cbr, vbr]) {
            const result = await inspect(f);
            assert.deepEqual(result.timeline, createS3AudioTimeline(2, 44100, frames));
            assert.equal(result.declaredFlacFrames, f === flac ? frames : null);
            console.log(`${path.basename(f)}: decoded frames=${result.timeline.sampleFrames}, decoder=${result.decoderName}, version=${result.decoderVersion}`);
        }
        const untrimmed = await inspect(noTag);
        assert.ok(untrimmed.timeline.sampleFrames > frames);
        assert.equal(untrimmed.declaredFlacFrames, null);
        console.log(`No Xing: decoded frames=${untrimmed.timeline.sampleFrames}; original=${frames} (not assumed equivalent)`);
        console.log('R6C1B actual FLAC, gapless CBR/VBR MP3 and untrimmed MP3 timeline: PASS');
        const broken = path.join(root, 'truncated.flac');
        const data = fs.readFileSync(flac); fs.writeFileSync(broken, data.subarray(0, data.length - 100));
        await assert.rejects(inspect(broken));
        const disguised = path.join(root, 'disguised.mp3'); fs.copyFileSync(flac, disguised);
        await assert.rejects(inspect(disguised));
        const cancelled = new AbortController(); cancelled.abort();
        await assert.rejects(inspect(cbr, cancelled.signal), /decode_cancelled/);
        // Test active child cancellation, not just an already-aborted signal.
        const active = new AbortController();
        const running = run(pair.ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-re', '-i', flac,
            '-c:a', 'pcm_f32le', '-f', 'f32le', 'pipe:1'], () => active.abort(), PROBE_TIMEOUT, active.signal);
        await assert.rejects(running, /decode_cancelled/);
        assert.deepEqual(fs.readFileSync(raw), pcm);
        assert.deepEqual(fs.readFileSync(flac), data);
        console.log('R6C1B truncated FLAC, mislabeled input, cancellation and source preservation: PASS (hardware NONE)');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

async function main(): Promise<void> {
    test();
    if (process.argv.length === 2) return;
    if (process.argv.length !== 4 || process.argv[2] !== '--probe')
        throw new Error('Usage: node s3-compressed-audio-decode-probe.js [--probe <absolute decoder directory>]');
    await realTest(process.argv[3]);
}
if (require.main === module) void main().catch(error => {
    console.error('R6C1B compressed decode probe FAILED:', error); process.exitCode = 1;
});
