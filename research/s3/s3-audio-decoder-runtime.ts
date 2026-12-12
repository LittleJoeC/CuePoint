import { withoutS3LegacyContext } from './s3-legacy-compatibility';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';

// R6C1A: inspect a deliberately selected, trusted FFmpeg pair. Never search
// PATH, accept a browser-supplied executable, download binaries, or run media
// inputs here. Capability listings are not proof of decoding correctness.
const MAX_OUTPUT = 1024 * 1024;
const PROBE_TIMEOUT_MS = 15000;
const SUFFIX = process.platform === 'win32' ? '.exe' : '';

export type S3DecoderPaths = Readonly<{ ffmpeg: string; ffprobe: string }>;
export type S3DecoderCapabilities = Readonly<{
    version: string;
    configuration: string;
    mp3Decoder: 'mp3float' | 'mp3';
    buildFlags: Readonly<{ gpl: boolean; nonfree: boolean; version3: boolean }>;
}>;

function absoluteDirectory(directory: string): string {
    if (!path.isAbsolute(directory) || /[\x00-\x1f\x7f]/.test(directory))
        throw new Error('decoder_directory_not_absolute');
    const full = path.resolve(directory);
    const st = fs.lstatSync(full);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('decoder_directory_not_regular');
    const canonical = fs.realpathSync.native(full);
    const key = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p;
    if (key(canonical) !== key(full)) throw new Error('decoder_directory_redirected');
    return full;
}

function stamp(file: string): string {
    const s = fs.lstatSync(file, { bigint: true });
    if (!s.isFile() || s.isSymbolicLink() || s.size <= 0n) throw new Error('decoder_not_regular_file');
    if (process.platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
    return [s.dev, s.ino, s.mode, s.size, s.mtimeNs, s.ctimeNs].join(':');
}

// The development diagnostic may explicitly select an installed directory.
// Future production callers should supply only the application-owned path.
export function resolveS3DecoderPaths(directory: string): S3DecoderPaths {
    const dir = absoluteDirectory(directory);
    const ffmpeg = path.join(dir, 'ffmpeg' + SUFFIX);
    const ffprobe = path.join(dir, 'ffprobe' + SUFFIX);
    stamp(ffmpeg); stamp(ffprobe);
    return Object.freeze({ ffmpeg, ffprobe });
}

export function s3BundledDecoderDirectory(): string {
    // Compiled location: <backend>/dist/research/s3. No CWD/PATH dependency.
    return path.resolve(__dirname, '../../..', 'runtime', 'audio-decoder');
}

function parseVersion(output: string, tool: 'ffmpeg' | 'ffprobe') {
    const lines = output.split(/\r?\n/);
    const version = new RegExp('^' + tool + ' version ([^\\s]+)(?:\\s|$)').exec(lines[0])?.[1];
    const configuration = lines.find(l => l.startsWith('configuration: '))?.slice('configuration: '.length).trim();
    if (!version || !configuration) throw new Error('decoder_version_output_invalid');
    return { version, configuration };
}

function audioCodec(output: string, codec: string): boolean {
    return output.split(/\r?\n/).some(line => {
        const match = /^\s*A\S{5}\s+(\S+)\s+/.exec(line);
        return match?.[1] === codec;
    });
}

function mediaFormat(output: string, name: string, flag: 'D' | 'E'): boolean {
    return output.split(/\r?\n/).some(line => {
        const match = /^\s*([DE.]+)\s+(\S+)\s+/.exec(line);
        return !!match && match[1].includes(flag) && match[2].split(',').includes(name);
    });
}

function evaluate(ffmpegVersion: string, ffprobeVersion: string, decoders: string,
    demuxers: string, probeDemuxers: string, encoders: string, muxers: string): S3DecoderCapabilities {
    const a = parseVersion(ffmpegVersion, 'ffmpeg'), b = parseVersion(ffprobeVersion, 'ffprobe');
    if (a.version !== b.version || a.configuration !== b.configuration)
        throw new Error('decoder_build_pair_mismatch');
    if (!audioCodec(decoders, 'flac')) throw new Error('decoder_flac_missing');
    const mp3Decoder = audioCodec(decoders, 'mp3float') ? 'mp3float' :
        audioCodec(decoders, 'mp3') ? 'mp3' : null;
    if (mp3Decoder === null) throw new Error('decoder_mp3_missing');
    for (const format of ['flac', 'mp3']) {
        if (!mediaFormat(demuxers, format, 'D') || !mediaFormat(probeDemuxers, format, 'D'))
            throw new Error('decoder_demuxer_missing_' + format);
    }
    if (!audioCodec(encoders, 'pcm_f32le') || !mediaFormat(muxers, 'f32le', 'E'))
        throw new Error('decoder_pcm_output_missing');
    const flag = (name: string) => a.configuration.split(/\s+/).includes('--enable-' + name);
    return Object.freeze({ ...a, mp3Decoder, buildFlags: Object.freeze({
        gpl: flag('gpl'), nonfree: flag('nonfree'), version3: flag('version3')
    }) });
}

// Fixed, bounded diagnostic commands only. A successful launch is not a
// signature check or a security sandbox; trust the binaries before invoking.
function run(file: string, args: readonly string[], signal?:AbortSignal): Promise<string> {
    const env = withoutS3LegacyContext(process.env);
    // FFREPORT can enable persistent report files even without -report.
    for (const key of Object.keys(env)) if (key.toUpperCase() === 'FFREPORT') delete env[key];
    env.AV_LOG_FORCE_NOCOLOR = '1';
    return new Promise((resolve, reject) => {
        execFile(file, [...args], { cwd: path.dirname(file), env, shell: false,
            windowsHide: true, encoding: 'utf8', timeout: PROBE_TIMEOUT_MS,
            maxBuffer: MAX_OUTPUT, killSignal: 'SIGKILL', signal }, (error, stdout) => {
            if(signal?.aborted)reject(Error('decode_cancelled'));
            else if (error) reject(new Error('decoder_probe_failed: ' + (error.code ?? 'unknown')));
            else resolve(stdout);
        });
    });
}

export async function probeS3DecoderRuntime(directory: string,signal?:AbortSignal): Promise<S3DecoderCapabilities> {
    const pair = resolveS3DecoderPaths(directory);
    const before = [stamp(pair.ffmpeg), stamp(pair.ffprobe)];
    const query = async (file: string, ...args: string[]) => {
        assert.ok(!signal?.aborted,'decode_cancelled');
        if (stamp(pair.ffmpeg) !== before[0] || stamp(pair.ffprobe) !== before[1])
            throw new Error('decoder_changed_during_probe');
        const output = await run(file, args,signal);
        assert.ok(!signal?.aborted,'decode_cancelled');
        if (stamp(pair.ffmpeg) !== before[0] || stamp(pair.ffprobe) !== before[1])
            throw new Error('decoder_changed_during_probe');
        return output;
    };
    // Sequential execution keeps the maximum number of child processes at one.
    const ffmpegVersion = await query(pair.ffmpeg, '-version');
    const ffprobeVersion = await query(pair.ffprobe, '-version');
    const decoders = await query(pair.ffmpeg, '-hide_banner', '-decoders');
    const demuxers = await query(pair.ffmpeg, '-hide_banner', '-demuxers');
    const probeDemuxers = await query(pair.ffprobe, '-hide_banner', '-demuxers');
    const encoders = await query(pair.ffmpeg, '-hide_banner', '-encoders');
    const muxers = await query(pair.ffmpeg, '-hide_banner', '-muxers');
    return evaluate(ffmpegVersion, ffprobeVersion, decoders, demuxers, probeDemuxers, encoders, muxers);
}

// Operation-scoped evidence for the exceptional historical FLAC admission path.
// Capture BEFORE inspecting audio. Hash both files only when compatibility is
// actually needed; ordinary exact-identity admission is not an allowlist.
export type S3DecoderFingerprint = Readonly<{version:string;configurationSha256:string;ffmpegSha256:string;ffprobeSha256:string}>;
export class S3DecoderExecution {
    readonly #pair:S3DecoderPaths;
    readonly #before:readonly string[];
    #fingerprint:S3DecoderFingerprint|undefined;
    #invalid=false;
    private constructor(private readonly directory:string){
        this.#pair=resolveS3DecoderPaths(directory);
        this.#before=Object.freeze([stamp(this.#pair.ffmpeg),stamp(this.#pair.ffprobe)]);Object.freeze(this);
    }
    static capture(directory:string):S3DecoderExecution{return new S3DecoderExecution(directory);}
    verify():void{
        assert.ok(!this.#invalid,'decoder_execution_stale');
        try{const pair=resolveS3DecoderPaths(this.directory);
            if(pair.ffmpeg!==this.#pair.ffmpeg||pair.ffprobe!==this.#pair.ffprobe||
                stamp(pair.ffmpeg)!==this.#before[0]||stamp(pair.ffprobe)!==this.#before[1])throw Error('decoder_execution_changed');
        }catch(error){this.#invalid=true;throw error;}
    }
    async authenticate(expected:Pick<S3DecoderFingerprint,'ffmpegSha256'|'ffprobeSha256'>,signal?:AbortSignal):Promise<S3DecoderFingerprint>{
        const verify=()=>{assert.ok(!signal?.aborted,'decode_cancelled');this.verify();};
        const checkHashes=(actual:Pick<S3DecoderFingerprint,'ffmpegSha256'|'ffprobeSha256'>)=>{
            assert.equal(actual.ffmpegSha256,expected.ffmpegSha256,'historical_decoder_fingerprint_mismatch: ffmpeg');
            assert.equal(actual.ffprobeSha256,expected.ffprobeSha256,'historical_decoder_fingerprint_mismatch: ffprobe');
        };
        verify();if(this.#fingerprint){checkHashes(this.#fingerprint);return this.#fingerprint;}
        const hash=async(file:string)=>{
            const h=createHash('sha256');
            for await(const chunk of fs.createReadStream(file,{signal}))h.update(chunk);
            verify();return h.digest('hex');
        };
        const ffmpegSha256=await hash(this.#pair.ffmpeg),ffprobeSha256=await hash(this.#pair.ffprobe);
        // Refuse unqualified bytes before launching any additional capability probes.
        checkHashes({ffmpegSha256,ffprobeSha256});
        const capabilities=await probeS3DecoderRuntime(this.directory,signal);verify();
        return this.#fingerprint=Object.freeze({version:capabilities.version,
            configurationSha256:createHash('sha256').update(capabilities.configuration).digest('hex'),ffmpegSha256,ffprobeSha256});
    }
}

function test(): void {
    const v = (tool: string, ver = '7.1', config = '--enable-gpl --enable-version3') =>
        `${tool} version ${ver} Copyright\r\nconfiguration: ${config}\r\n`;
    const d = ' A....D flac FLAC\n A....D mp3float MP3\n A....D mp3 MP3\n';
    const formats = ' D   flac FLAC\n D.. mp3 MP3\n';
    const enc = ' A....D pcm_f32le PCM\n';
    const mux = '  E  f32le PCM\n';
    const e = (dec = d, dem = formats, pd = formats, encoder = enc, m = mux,
        p = v('ffprobe')) => evaluate(v('ffmpeg'), p, dec, dem, pd, encoder, m);
    const ok = e();
    assert.equal(ok.version, '7.1'); assert.equal(ok.mp3Decoder, 'mp3float');
    assert.deepEqual(ok.buildFlags, { gpl: true, nonfree: false, version3: true });
    assert.ok(Object.isFrozen(ok) && Object.isFrozen(ok.buildFlags));
    assert.equal(e(d.replace(' A....D mp3float MP3\n', '')).mp3Decoder, 'mp3');
    assert.throws(() => e(d.replace(' A....D flac FLAC\n', '')), /decoder_flac_missing/);
    assert.throws(() => e(' A....D flac FLAC\n A....D mp3adu MP3\n'), /decoder_mp3_missing/);
    assert.throws(() => e(d, ' D   flac FLAC\n'), /decoder_demuxer_missing_mp3/);
    assert.throws(() => e(d, formats, ' D   mp3 MP3\n'), /decoder_demuxer_missing_flac/);
    assert.throws(() => e(d, formats, formats, '', mux), /decoder_pcm_output_missing/);
    assert.throws(() => e(d, formats, formats, enc, ' D   f32le PCM\n'), /decoder_pcm_output_missing/);
    assert.throws(() => e(d, formats, formats, enc, mux, v('ffprobe', '8.0')), /decoder_build_pair_mismatch/);
    assert.throws(() => e(d, formats, formats, enc, mux, v('ffprobe', '7.1', '--enable-nonfree')), /decoder_build_pair_mismatch/);
    assert.throws(() => e(d, formats, formats, enc, mux, 'not a version'), /decoder_version_output_invalid/);
    console.log('R6C1A matched build, exact codec/format capability checks and missing capability refusal: PASS');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-decoder-runtime-'));
    try {
        const dir = fs.realpathSync.native(root);
        assert.throws(() => resolveS3DecoderPaths('.'), /decoder_directory_not_absolute/);
        assert.throws(() => resolveS3DecoderPaths(dir));
        const f = path.join(dir, 'ffmpeg' + SUFFIX), p = path.join(dir, 'ffprobe' + SUFFIX);
        fs.writeFileSync(f, 'fixture not executed', { mode: 0o700 });
        assert.throws(() => resolveS3DecoderPaths(dir));
        fs.writeFileSync(p, '', { mode: 0o700 });
        assert.throws(() => resolveS3DecoderPaths(dir), /decoder_not_regular_file/);
        fs.writeFileSync(p, 'fixture not executed', { mode: 0o700 });
        const resolved = resolveS3DecoderPaths(dir);
        assert.deepEqual(resolved, { ffmpeg: f, ffprobe: p });
        assert.ok(Object.isFrozen(resolved));
        fs.unlinkSync(p); fs.mkdirSync(p);
        assert.throws(() => resolveS3DecoderPaths(dir), /decoder_not_regular_file/);
        fs.rmdirSync(p);
        let linked = false;
        try { fs.symlinkSync(f, p, 'file'); linked = true; }
        catch (error) {
            if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
            console.log('R6C1A symlink fixture skipped: platform permission or support');
        }
        if (linked) assert.throws(() => resolveS3DecoderPaths(dir), /decoder_not_regular_file/);
        assert.ok(path.isAbsolute(s3BundledDecoderDirectory()));
        assert.equal(path.basename(s3BundledDecoderDirectory()), 'audio-decoder');
        console.log('R6C1A explicit executable resolution, missing/linked/invalid pair refusal: PASS (hardware NONE)');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

async function main(): Promise<void> {
    test();
    if (process.argv.length === 2) return;
    if (process.argv.length !== 4 || process.argv[2] !== '--probe')
        throw new Error('Usage: node s3-audio-decoder-runtime.js [--probe <absolute trusted decoder directory>]');
    const value = await probeS3DecoderRuntime(process.argv[3]);
    console.log(JSON.stringify(value, null, 2));
    console.log('R6C1A actual FFmpeg/FFprobe capability probe: PASS (hardware NONE)');
}
if (require.main === module) void main().catch(error => {
    console.error('R6C1A decoder runtime FAILED:', error); process.exitCode = 1;
});
