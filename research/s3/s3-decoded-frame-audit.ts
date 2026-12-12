import { withoutS3LegacyContext } from './s3-legacy-compatibility';
import * as assert from 'node:assert/strict';
import { S3ProgressCounter, reportS3AudioProbe } from './s3-processing-progress';
import type { S3ProgressSink } from './s3-processing-progress';
import type { S3ProcessingProgress } from './s3-processing-progress';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { resolveS3DecoderPaths } from './s3-audio-decoder-runtime';
import { probeS3CompressedDecode, readS3DeclaredFlacAuditExpectation } from './s3-compressed-audio-decode-probe';
import type { S3CompressedDecodeProbe } from './s3-compressed-audio-decode-probe';
import { auditS3Mp3Frames } from './s3-mp3-frame-audit';
import type { S3Mp3FrameAudit } from './s3-mp3-frame-audit';
import { S3_MAX_RECORDING_SECONDS } from './s3-recording-capacity';

// R6C1D2: independent read-only integrity evidence, not session/playback admission.
// Inspect frames before output PCM conversion; cross-check the sample count with
// the emitted PCM and the earlier decode. No seek, resample, or persistent cache.
const MAX_LINE = 32768;
const MAX_RECORDS = 8_000_000;
const TIMEOUT = 30 * 60 * 1000;
type Extent = 'declared_extent_matches' | 'declared_flac_samples_match' | 'original_extent_unverified';
export type S3DecodedFrameAudit = Readonly<{
    decoded: S3CompressedDecodeProbe;
    frameRecords: number;
    nativeSampleFormat: string;
    extentEvidence: Extent;
    mp3: S3Mp3FrameAudit | null;
    flacDeclaredFrames: number | null;
    mp3TrimmedFrames: number | null;
}>;
function requireAudit(condition: unknown, reason: string): asserts condition {
    if (!condition) throw new Error(reason);
}
function stamp(file: string): string {
    const s = fs.lstatSync(file, { bigint: true });
    requireAudit(s.isFile() && !s.isSymbolicLink() && s.size > 0n, 'frame_audit_invalid_file');
    return [s.dev, s.ino, s.mode, s.size, s.mtimeNs, s.ctimeNs].join(':');
}
function cleanEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...withoutS3LegacyContext(process.env), AV_LOG_FORCE_NOCOLOR: '1' };
    for (const k of Object.keys(env)) if (k.toUpperCase() === 'FFREPORT') delete env[k];
    return env;
}

class FrameLog {
    private pending = '';
    private count = 0;
    private samples = 0;
    private format = '';
    private filter = '';
    constructor(private readonly rate: number, private readonly channels: number) {}
    public add(chunk: Buffer): void {
        const text = chunk.toString('utf8');
        let start = 0;
        for (;;) {
            const end = text.indexOf('\n', start);
            const piece = end === -1 ? text.slice(start) : text.slice(start, end);
            requireAudit(this.pending.length + piece.length <= MAX_LINE, 'frame_audit_log_line_limit');
            this.pending += piece;
            if (end === -1) break;
            this.line(this.pending.trimEnd()); this.pending = ''; start = end + 1;
        }
    }
    private line(line: string): void {
        // Explicit loglevel prefixes, not localized error message matching.
        if (/^(?:\[[^\]\r\n]+\] )*\[(?:error|fatal|panic)\]/.test(line))
            throw new Error('frame_audit_decoder_error');
        if (!/^\[Parsed_ashowinfo_\d+ @ /.test(line)) return;
        const m = /^(\[Parsed_ashowinfo_\d+ @ [^\]]+\]) \[info\] n:(\d+)\s+.*?\bfmt:(\S+)\s+channels:(\d+)\s+.*?\brate:(\d+)\s+nb_samples:(\d+)\s+/.exec(line);
        requireAudit(m !== null, 'frame_audit_unrecognized_frame_log');
        const n = Number(m[2]), channels = Number(m[4]), rate = Number(m[5]), samples = Number(m[6]);
        requireAudit(n === this.count && (this.count === 0 || m[1] === this.filter), 'frame_audit_filter_reset');
        requireAudit(channels === this.channels && rate === this.rate &&
            (this.count === 0 || m[3] === this.format), 'frame_audit_format_changed');
        requireAudit(Number.isSafeInteger(samples) && samples > 0 &&
            samples <= this.rate * S3_MAX_RECORDING_SECONDS - this.samples, 'frame_audit_sample_limit');
        requireAudit(++this.count <= MAX_RECORDS, 'frame_audit_record_limit');
        this.samples += samples; this.format = m[3]; this.filter = m[1];
    }
    public finish(expectedFrames: number, pcmBytes: number): Readonly<{ frameRecords: number; nativeSampleFormat: string }> {
        if (this.pending.length) { this.line(this.pending.trimEnd()); this.pending = ''; }
        requireAudit(this.count > 0 && this.samples === expectedFrames &&
            pcmBytes === this.samples * this.channels * 4, 'frame_audit_sample_count_mismatch');
        return Object.freeze({ frameRecords: this.count, nativeSampleFormat: this.format });
    }
}

// Native FLAC STREAMINFO is read independently of FFprobe duration estimates.
// Zero means no declared sample extent. Other metadata/payload checks belong
// to the strict decoder; this header alone is not proof of file completeness.
function flacStreamInfo(file: string, decoded: S3CompressedDecodeProbe): number | null {
    const fd = fs.openSync(file, 'r');
    try {
        const b = Buffer.alloc(42); let n = 0;
        while (n < b.length) {
            const got = fs.readSync(fd, b, n, b.length - n, n);
            requireAudit(got > 0, 'flac_streaminfo_truncated'); n += got;
        }
        requireAudit(b.toString('ascii', 0, 4) === 'fLaC' && (b[4] & 127) === 0 &&
            b.readUIntBE(5, 3) === 34, 'flac_native_streaminfo_required');
        const packed = b.readBigUInt64BE(18);
        const rate = Number(packed >> 44n), channels = Number((packed >> 41n) & 7n) + 1;
        const frames = Number(packed & ((1n << 36n) - 1n));
        requireAudit(rate === decoded.timeline.sampleRate && channels === decoded.timeline.channels,
            'flac_streaminfo_format_mismatch');
        requireAudit(frames === 0 || (frames === decoded.timeline.sampleFrames &&
            frames === decoded.declaredFlacFrames), 'flac_streaminfo_count_mismatch');
        return frames || null;
    } finally { fs.closeSync(fd); }
}

function auditDecode(executable: string, file: string, decoded: S3CompressedDecodeProbe,
    signal?: AbortSignal, receive?: (chunk: Buffer) => void, counter?: S3ProgressCounter): Promise<ReturnType<FrameLog['finish']>> {
    if (signal?.aborted) return Promise.reject(new Error('decode_cancelled'));
    const t = decoded.timeline, log = new FrameLog(t.sampleRate, t.channels);
    return new Promise((resolve, reject) => {
        const child = spawn(executable, ['-hide_banner', '-nostdin', '-nostats', '-loglevel', 'repeat+level+info',
            '-xerror', '-max_alloc', '67108864', '-protocol_whitelist', 'file,pipe',
            '-err_detect', 'crccheck+explode', '-threads', '1', '-f', decoded.kind,
            '-c:a', decoded.decoderName, '-i', file, '-map', '0:a:0', '-vn', '-sn', '-dn',
            '-filter_threads', '1', '-af', 'ashowinfo', '-c:a', 'pcm_f32le', '-f', 'f32le', 'pipe:1'],
            { cwd: path.dirname(executable), env: cleanEnv(), shell: false, windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe'] });
        let failure: Error | null = null, pcmBytes = 0;
        const fail = (err: Error) => {
            if (failure !== null) return;
            failure = err;
            try { child.kill('SIGKILL'); } catch { /* close owns settlement */ }
        };
        const cancel = () => fail(new Error('decode_cancelled'));
        const timer = setTimeout(() => fail(new Error('frame_audit_timeout')), TIMEOUT);
        signal?.addEventListener('abort', cancel, { once: true });
        child.on('error', () => fail(new Error('frame_audit_process_error')));
        child.stdout.on('error', () => fail(new Error('frame_audit_stdout_error')));
        child.stderr.on('error', () => fail(new Error('frame_audit_stderr_error')));
        child.stdout.on('data', (chunk: Buffer) => {
            if (failure !== null) return;
            pcmBytes += chunk.length;
            if (pcmBytes > t.sampleFrames * t.channels * 4) {
                fail(new Error('frame_audit_sample_count_mismatch')); return;
            }
            try { receive?.(chunk); counter?.update(Math.floor(pcmBytes / (t.channels * 4))); } catch (err) {
                fail(err instanceof Error ? err : new Error('frame_audit_pcm_consumer_failed'));
            }
        });
        child.stderr.on('data', (chunk: Buffer) => {
            if (failure !== null) return;
            try { log.add(chunk); } catch (err) { fail(err instanceof Error ? err : new Error('frame_audit_log_error')); }
        });
        child.once('close', code => {
            clearTimeout(timer); signal?.removeEventListener('abort', cancel);
            if (failure !== null) { reject(failure); return; }
            if (code !== 0) { reject(new Error('frame_audit_exit_failed')); return; }
            try { resolve(log.finish(t.sampleFrames, pcmBytes)); } catch (err) { reject(err); }
        });
        if (signal?.aborted) cancel();
    });
}

// Trusted local path only. MP3 physical scanning is synchronous bounded I/O;
// call from a dedicated worker in future production integration, not HTTP.
export async function auditS3DecodedFrames(directory: string, file: string,
    signal?: AbortSignal,
    // Trusted synchronous consumer only. Samples are provisional until this
    // promise resolves; do not publish them or retain unbounded chunks.
    createConsumer?: (decoded: S3CompressedDecodeProbe) => (chunk: Buffer) => void,
    progress?: S3ProgressSink): Promise<S3DecodedFrameAudit> {
    requireAudit(!signal?.aborted, 'decode_cancelled');
    requireAudit(path.isAbsolute(file) && /\.(flac|mp3)$/i.test(file) && !/[\x00-\x1f\x7f]/.test(file), 'frame_audit_invalid_path');
    const pair = resolveS3DecoderPaths(directory);
    const files = [file, pair.ffmpeg, pair.ffprobe], before = files.map(stamp);
    const verify = () => {
        requireAudit(!signal?.aborted, 'decode_cancelled');
        requireAudit(files.every((f, i) => stamp(f) === before[i]), 'frame_audit_input_changed');
    };
    reportS3AudioProbe(progress);
    const mp3 = /\.mp3$/i.test(file) ? auditS3Mp3Frames(file) : null;
    verify();
    // For a positive native FLAC declaration, the strict audit itself can
    // count the emitted PCM. Use metadata only as a provisional expectation;
    // never publish it until the full native frame log and PCM counts agree.
    // Unknown extent and MP3 retain the original independent decode pass.
    let expected: S3CompressedDecodeProbe | null = null;
    if (mp3 === null) {
        const hint = await readS3DeclaredFlacAuditExpectation(directory, file, signal);
        verify();
        if (hint !== null) {
            const {expectedTimeline, ...metadata} = hint;
            const provisional: S3CompressedDecodeProbe = Object.freeze({ ...metadata,
                timeline: expectedTimeline, timelinePolicy: 'ffmpeg_emitted_pcm_frames' });
            if (flacStreamInfo(file, provisional) !== null) expected = provisional;
        }
    }
    const decoded = expected ?? await probeS3CompressedDecode(directory, file, signal);
    verify();
    const t = decoded.timeline;
    let extentEvidence: Extent = 'original_extent_unverified';
    let flacDeclaredFrames: number | null = null, mp3TrimmedFrames: number | null = null;
    if (mp3 !== null) {
        requireAudit(decoded.kind === 'mp3' && mp3.fileBytes === decoded.fileBytes &&
            mp3.sampleRate === t.sampleRate && mp3.channels === t.channels, 'mp3_audit_format_mismatch');
        mp3TrimmedFrames = mp3.codedSampleFrames - t.sampleFrames;
        requireAudit(mp3TrimmedFrames >= 0 && mp3TrimmedFrames <= 8190 &&
            (mp3.tag !== null || mp3TrimmedFrames === 0), 'mp3_audit_coded_count_mismatch');
        if (mp3.extentEvidence === 'declared_extent_matches') extentEvidence = 'declared_extent_matches';
    } else {
        requireAudit(decoded.kind === 'flac', 'flac_audit_format_mismatch');
        flacDeclaredFrames = flacStreamInfo(file, decoded);
        if (flacDeclaredFrames !== null) extentEvidence = 'declared_flac_samples_match';
    }
    verify();
    const receive = createConsumer?.(decoded);
    verify();
    const counter = progress ? new S3ProgressCounter(progress,'decode_audio',t.sampleFrames,t.sampleRate) : undefined;
    const audit = await auditDecode(pair.ffmpeg, file, decoded, signal, receive, counter);
    // auditDecode must close successfully and FrameLog.finish must match
    // emitted byte count, native sample count and the expected extent.
    // Only now can the provisional FLAC timeline be returned as evidence.
    verify();
    counter?.finish();
    return Object.freeze({ decoded, ...audit, extentEvidence, mp3, flacDeclaredFrames, mp3TrimmedFrames });
}

function testLog(): void {
    const row = (n: number, rate = 44100, channels = 2, samples = 1152, fmt = 'fltp') =>
        `[Parsed_ashowinfo_0 @ 0x123] [info] n:${n} pts:0 pts_time:0 fmt:${fmt} channels:${channels} chlayout:stereo rate:${rate} nb_samples:${samples} checksum:0000\r\n`;
    const log = new FrameLog(44100, 2);
    const b = Buffer.from(row(0) + row(1, 44100, 2, 47));
    for (let i = 0; i < b.length; i += 7) log.add(b.subarray(i, i + 7));
    assert.deepEqual(log.finish(1199, 1199 * 8), { frameRecords: 2, nativeSampleFormat: 'fltp' });
    const reject = (second: string, reason: RegExp) => {
        const x = new FrameLog(44100, 2); x.add(Buffer.from(row(0)));
        assert.throws(() => x.add(Buffer.from(second)), reason);
    };
    reject(row(0), /filter_reset/); reject(row(1, 48000), /format_changed/);
    reject(row(1, 44100, 1), /format_changed/); reject(row(1, 44100, 2, 1, 's16'), /format_changed/);
    reject('[flac @ 0x123] [error] bad data\n', /decoder_error/);
    reject('x'.repeat(MAX_LINE + 1), /log_line_limit/);
    const empty = new FrameLog(44100, 2); assert.throws(() => empty.finish(0, 0), /sample_count_mismatch/);
    const wrong = new FrameLog(44100, 2); wrong.add(Buffer.from(row(0)));
    assert.throws(() => wrong.finish(1152, 1), /sample_count_mismatch/);
    console.log('R6C1D2 bounded decoded-frame logs, format/reset/error refusal and PCM count parity: PASS');
}

async function realTest(directory: string): Promise<void> {
    const pair = resolveS3DecoderPaths(directory);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-frame-audit-'));
    try {
        const encode = (name: string, rate: number, channels: number, extra: string[]) => {
            const out = path.join(root, name);
            execFileSync(pair.ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-n', '-f', 'lavfi', '-i',
                `sine=frequency=440:sample_rate=${rate}:duration=2`, '-ac', String(channels), ...extra, out],
                { cwd: path.dirname(pair.ffmpeg), env: cleanEnv(), windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024 });
            return out;
        };
        const flac = encode('reference.flac', 44100, 2, ['-c:a', 'flac']);
        const cbr = encode('reference cbr.mp3', 44100, 2, ['-c:a', 'libmp3lame', '-b:a', '320k']);
        const vbr = encode('reference vbr.mp3', 44100, 2, ['-c:a', 'libmp3lame', '-q:a', '2']);
        const raw = encode('tagless.mp3', 44100, 2, ['-c:a', 'libmp3lame', '-b:a', '192k', '-write_xing', '0', '-id3v2_version', '0']);
        const other = encode('rate.mp3', 48000, 2, ['-c:a', 'libmp3lame', '-b:a', '192k', '-write_xing', '0', '-id3v2_version', '0']);
        const inspect = (f: string, signal?: AbortSignal) => auditS3DecodedFrames(directory, f, signal);
        for (const f of [flac, cbr, vbr, raw]) {
            const before = fs.readFileSync(f);
            const r = await inspect(f);
            assert.equal(r.decoded.timeline.sampleRate, 44100); assert.equal(r.decoded.timeline.channels, 2);
            assert.ok(r.frameRecords > 0);
            if (f === raw) {
                assert.equal(r.extentEvidence, 'original_extent_unverified');
                assert.equal(r.mp3TrimmedFrames, 0); assert.ok(r.decoded.timeline.sampleFrames > 88200);
            } else {
                assert.equal(r.decoded.timeline.sampleFrames, 88200);
                assert.equal(r.extentEvidence, f === flac ? 'declared_flac_samples_match' : 'declared_extent_matches');
            }
            console.log(`${path.basename(f)}: records=${r.frameRecords}, samples=${r.decoded.timeline.sampleFrames}, extent=${r.extentEvidence}`);
            assert.deepEqual(fs.readFileSync(f), before);
        }
        console.log('R6C1D2 real FLAC and CBR/VBR/tagless MP3 decoded-frame consistency: PASS');
        // Compare the optimized audit with the original standalone PCM probe.
        const reference = await probeS3CompressedDecode(directory, flac);
        let emitted = 0; const progress: S3ProcessingProgress[] = [];
        const singlePass = await auditS3DecodedFrames(directory, flac, undefined, provisional => {
            assert.deepEqual(provisional, reference);
            return chunk => { emitted += chunk.length; };
        }, value=>progress.push(value));
        assert.equal(progress[0].phase,'probe_audio');
        const decodedProgress=progress.filter(p=>p.phase==='decode_audio');
        assert.equal(decodedProgress[0].completed,0);
        assert.equal(decodedProgress[decodedProgress.length-1].completed,reference.timeline.sampleFrames);
        assert.ok(decodedProgress.every((p,i)=>p.total===reference.timeline.sampleFrames&&p.sampleRate===44100&&
            (i===0||p.completed>decodedProgress[i-1].completed)));
        assert.deepEqual(singlePass.decoded, reference);
        assert.equal(emitted, reference.timeline.sampleFrames * reference.timeline.channels * 4);
        const originalFlac = fs.readFileSync(flac);
        const extentMask = (1n << 36n) - 1n;
        for (const count of [88199n, 88201n]) {
            const wrong = Buffer.from(originalFlac);
            wrong.writeBigUInt64BE((wrong.readBigUInt64BE(18) & ~extentMask) | count, 18);
            const changed = path.join(root, `wrong-extent-${count}.flac`);
            fs.writeFileSync(changed, wrong);
            const failedProgress:S3ProcessingProgress[]=[];
            await assert.rejects(auditS3DecodedFrames(directory,changed,undefined,undefined,p=>failedProgress.push(p)));
            assert.ok(!failedProgress.some(p=>p.total!==null&&p.completed===p.total));
            assert.deepEqual(fs.readFileSync(changed), wrong);
        }
        const noExtent = Buffer.from(originalFlac);
        noExtent.writeBigUInt64BE(noExtent.readBigUInt64BE(18) & ~extentMask, 18);
        const unknown = path.join(root, 'unknown-extent.flac');
        fs.writeFileSync(unknown, noExtent);
        const unknownReference = await probeS3CompressedDecode(directory, unknown);
        const unknownAudit = await inspect(unknown);
        assert.deepEqual(unknownAudit.decoded, unknownReference);
        assert.equal(unknownAudit.flacDeclaredFrames, null);
        assert.equal(unknownAudit.extentEvidence, 'original_extent_unverified');
        assert.deepEqual(fs.readFileSync(unknown), noExtent);
        assert.deepEqual(fs.readFileSync(flac), originalFlac);
        console.log('R6G1 declared FLAC single-pass PCM parity, false extent refusal and unknown-extent fallback: PASS');
        console.log('R6G1B1 real decoded-frame progress, exact extent and no false completion on malformed FLAC: PASS');
        const mixed = path.join(root, 'mixed.mp3'); fs.writeFileSync(mixed, Buffer.concat([fs.readFileSync(raw), fs.readFileSync(other)]));
        await assert.rejects(inspect(mixed), /mp3_frame_format_changed/);
        const broken = path.join(root, 'broken.flac'), bytes = fs.readFileSync(flac);
        fs.writeFileSync(broken, bytes.subarray(0, bytes.length - 100)); await assert.rejects(inspect(broken));
        const cut = path.join(root, 'cut.mp3'), mp3 = fs.readFileSync(cbr);
        fs.writeFileSync(cut, mp3.subarray(0, mp3.length - 1)); await assert.rejects(inspect(cut), /mp3_truncated_frame/);
        const abort = new AbortController(); abort.abort(); await assert.rejects(inspect(flac, abort.signal), /decode_cancelled/);
        assert.deepEqual(fs.readFileSync(flac), bytes); assert.deepEqual(fs.readFileSync(cbr), mp3);
        console.log('R6C1D2 changed-rate stream, truncated input and cancellation refusal: PASS (hardware NONE)');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
async function main(): Promise<void> {
    testLog();
    if (process.argv.length === 2) return;
    requireAudit(process.argv.length === 4 && process.argv[2] === '--probe', 'Usage: s3-decoded-frame-audit.js [--probe <absolute decoder directory>]');
    await realTest(process.argv[3]);
}
if (require.main === module) void main().catch(err => {
    console.error('R6C1D2 decoded frame audit FAILED:', err); process.exitCode = 1;
});
