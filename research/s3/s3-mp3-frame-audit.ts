import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveS3DecoderPaths } from './s3-audio-decoder-runtime';
import { S3_MAX_RECORDING_SECONDS } from './s3-recording-capacity';

// R6C1D1: conservative physical MPEG Layer III framing audit. No resync
// after junk, no bitrate-derived duration, no claim of payload CRC validation
// or gapless timing. A frame-aligned truncation without declarations cannot
// be distinguished from an intentionally shorter stream.
const READ_BYTES = 128 * 1024;
const MAX_ID3_BYTES = 64 * 1024 * 1024;
const MAX_FRAMES = 2_000_000;
const MPEG1 = [0,32,40,48,56,64,80,96,112,128,160,192,224,256,320];
const MPEG2 = [0,8,16,24,32,40,48,56,64,80,96,112,128,144,160];

type Header = Readonly<{ version: 1 | 2 | 2.5; sampleRate: number; channels: number;
    samples: number; bytes: number; sideOffset: number }>;
export type S3Mp3FrameAudit = Readonly<{
    fileBytes: number; audioBytes: number; version: 1 | 2 | 2.5;
    sampleRate: number; channels: number; samplesPerFrame: number;
    physicalFrames: number; audioFrames: number; codedSampleFrames: number;
    tag: 'Xing' | 'Info' | null; declaredFrames: number | null; declaredBytes: number | null;
    extentEvidence: 'declared_extent_matches' | 'frame_boundaries_only';
}>;
function requireAudit(condition: unknown, reason: string): asserts condition {
    if (!condition) throw new Error(reason);
}
function header(b: Buffer): Header {
    const word = b.readUInt32BE(0);
    requireAudit((word >>> 21) === 0x7ff && ((word >>> 17) & 3) === 1, 'mp3_invalid_layer3_header');
    const v = (word >>> 19) & 3;
    requireAudit(v !== 1, 'mp3_reserved_version');
    const version = v === 3 ? 1 : v === 2 ? 2 : 2.5;
    const bitrate = (word >>> 12) & 15, rate = (word >>> 10) & 3;
    requireAudit(bitrate > 0 && bitrate < 15 && rate < 3 && (word & 3) !== 2, 'mp3_unsupported_header');
    const sampleRate = [44100,48000,32000][rate] / (version === 1 ? 1 : version === 2 ? 2 : 4);
    const channels = ((word >>> 6) & 3) === 3 ? 1 : 2;
    const samples = version === 1 ? 1152 : 576;
    const bytes = Math.floor((version === 1 ? 144000 : 72000) * (version === 1 ? MPEG1 : MPEG2)[bitrate] / sampleRate) + ((word >>> 9) & 1);
    const sideOffset = 4 + (((word >>> 16) & 1) === 0 ? 2 : 0) + (version === 1 ? (channels === 1 ? 17 : 32) : (channels === 1 ? 9 : 17));
    requireAudit(bytes > sideOffset, 'mp3_frame_too_small');
    return { version, sampleRate, channels, samples, bytes, sideOffset };
}
function same(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
    return b.isFile() && !b.isSymbolicLink() && a.dev === b.dev && a.ino === b.ino && a.mode === b.mode &&
        a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

// For an already admitted local path, or a trusted disposable diagnostic.
// This is synchronous bounded I/O; future production callers must use a worker.
export function auditS3Mp3Frames(file: string, expectedBytes?: number): S3Mp3FrameAudit {
    requireAudit(path.isAbsolute(file) && /\.mp3$/i.test(path.basename(file)), 'mp3_invalid_local_path');
    const before = fs.lstatSync(file, { bigint: true });
    requireAudit(before.isFile() && !before.isSymbolicLink() && before.size >= 4n &&
        before.size <= BigInt(Number.MAX_SAFE_INTEGER), 'mp3_not_regular_file');
    const size = Number(before.size);
    requireAudit(expectedBytes === undefined || expectedBytes === size, 'mp3_changed_since_discovery');
    const fd = fs.openSync(file, 'r');
    try {
        requireAudit(same(before, fs.fstatSync(fd, { bigint: true })), 'mp3_changed_during_open');
        const cache = Buffer.alloc(READ_BYTES);
        let base = -1, length = 0;
        function read(pos: number, n: number): Buffer {
            requireAudit(pos >= 0 && n > 0 && n <= cache.length && pos <= size - n, 'mp3_truncated_input');
            if (pos < base || base < 0 || pos + n > base + length) {
                base = pos; length = 0;
                const wanted = Math.min(cache.length, size - pos);
                while (length < wanted) {
                    const got = fs.readSync(fd, cache, length, wanted - length, base + length);
                    requireAudit(got > 0, 'mp3_truncated_input'); length += got;
                }
            }
            return cache.subarray(pos - base, pos - base + n);
        }
        let start = 0, end = size;
        if (read(0, 3).toString('ascii') === 'ID3') {
            const id = read(0, 10);
            // Standard leading ID3v2.2/2.3/2.4 tags; reject footer-bearing
            // tags at this checkpoint rather than guessing their extent.
            requireAudit([2,3,4].includes(id[3]) && id[4] !== 255 &&
                (id[5] & (id[3] === 2 ? 0x3f : 0x1f)) === 0 &&
                [6,7,8,9].every(i => id[i] < 128), 'mp3_unsupported_id3_header');
            const bytes = id[6] * 2097152 + id[7] * 16384 + id[8] * 128 + id[9];
            requireAudit(bytes <= MAX_ID3_BYTES && 10 + bytes <= size - 4, 'mp3_invalid_id3_extent');
            start = 10 + bytes;
        }
        if (end - start >= 132 && read(end - 128, 3).toString('ascii') === 'TAG') end -= 128;
        const first = header(read(start, 4));
        let tag: 'Xing' | 'Info' | null = null;
        let declaredFrames: number | null = null, declaredBytes: number | null = null;
        let pos = start, frames = 0;
        while (pos < end) {
            requireAudit(end - pos >= 4, 'mp3_truncated_frame_header');
            const h = header(read(pos, 4));
            requireAudit(h.version === first.version && h.sampleRate === first.sampleRate && h.channels === first.channels,
                'mp3_frame_format_changed');
            requireAudit(h.bytes <= end - pos, 'mp3_truncated_frame');
            const frame = read(pos, h.bytes);
            const marker = frame.toString('ascii', h.sideOffset, h.sideOffset + 4);
            if (marker === 'Xing' || marker === 'Info') {
                requireAudit(frames === 0, 'mp3_unexpected_midstream_info_tag');
                tag = marker;
                let offset = h.sideOffset + 4;
                const u32 = () => {
                    requireAudit(offset + 4 <= frame.length, 'mp3_truncated_info_tag');
                    const value = frame.readUInt32BE(offset); offset += 4; return value;
                };
                const flags = u32();
                requireAudit((flags >>> 4) === 0, 'mp3_unknown_info_flags');
                if (flags & 1) { declaredFrames = u32(); requireAudit(declaredFrames > 0, 'mp3_invalid_declared_frames'); }
                if (flags & 2) { declaredBytes = u32(); requireAudit(declaredBytes > 0, 'mp3_invalid_declared_bytes'); }
                if (flags & 4) offset += 100;
                if (flags & 8) offset += 4;
                requireAudit(offset <= frame.length, 'mp3_truncated_info_tag');
            } else if (frames === 0 && frame.toString('ascii', 36, 40) === 'VBRI') {
                throw new Error('mp3_vbri_not_supported_yet');
            }
            requireAudit(++frames <= MAX_FRAMES, 'mp3_frame_limit');
            // Allow a small coded-frame overhead for encoder delay/padding;
            // the decoded six-hour cap is enforced independently by R6B2.
            requireAudit(frames * first.samples <= first.sampleRate * (S3_MAX_RECORDING_SECONDS + 2), 'mp3_coded_duration_limit');
            pos += h.bytes;
        }
        const audioFrames = frames - (tag === null ? 0 : 1);
        requireAudit(audioFrames > 0, 'mp3_no_audio_frames');
        requireAudit(declaredFrames === null || declaredFrames === audioFrames, 'mp3_declared_frame_count_mismatch');
        requireAudit(declaredBytes === null || declaredBytes === end - start, 'mp3_declared_byte_count_mismatch');
        requireAudit(same(before, fs.fstatSync(fd, { bigint: true })) && same(before, fs.lstatSync(file, { bigint: true })),
            'mp3_changed_during_audit');
        return Object.freeze({ fileBytes: size, audioBytes: end - start, version: first.version,
            sampleRate: first.sampleRate, channels: first.channels, samplesPerFrame: first.samples,
            physicalFrames: frames, audioFrames, codedSampleFrames: audioFrames * first.samples,
            tag, declaredFrames, declaredBytes, extentEvidence: declaredFrames !== null || declaredBytes !== null ?
                'declared_extent_matches' : 'frame_boundaries_only' });
    } finally { fs.closeSync(fd); }
}

function test(directory?: string): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-mp3-frame-audit-'));
    const file = path.join(root, 'fixture.mp3');
    try {
        const frame = (word = 0xfffb9000) => {
            const b = Buffer.alloc(4); b.writeUInt32BE(word); const h = header(b);
            const data = Buffer.alloc(h.bytes); b.copy(data); return data;
        };
        const a = frame(), b = frame(0xfffb9200), mono = frame(0xfffb90c0), changedRate = frame(0xfffb9400);
        const audit = (...pieces: Buffer[]) => { fs.writeFileSync(file, Buffer.concat(pieces)); return auditS3Mp3Frames(file); };
        const raw = audit(a,b);
        assert.equal(raw.audioFrames, 2); assert.equal(raw.codedSampleFrames, 2304);
        assert.equal(raw.extentEvidence, 'frame_boundaries_only');
        assert.equal(header(frame(0xfff38000)).sampleRate, 22050);
        assert.equal(header(frame(0xffe38000)).sampleRate, 11025);
        assert.throws(() => audit(a,mono), /mp3_frame_format_changed/);
        assert.throws(() => audit(a,changedRate), /mp3_frame_format_changed/);
        assert.throws(() => audit(a,b.subarray(0,b.length-1)), /mp3_truncated_frame/);
        assert.throws(() => audit(a,Buffer.alloc(4),b), /mp3_invalid_layer3_header/);
        const x = frame(); x.write('Xing',36); x.writeUInt32BE(3,40); x.writeUInt32BE(2,44);
        x.writeUInt32BE(x.length+a.length+b.length,48);
        const id = Buffer.from([73,68,51,3,0,0,0,0,0,0]); const tail = Buffer.alloc(128); tail.write('TAG');
        const tagged = audit(id,x,a,b,tail);
        assert.equal(tagged.extentEvidence,'declared_extent_matches'); assert.equal(tagged.physicalFrames,3);
        assert.equal(tagged.audioFrames,2);
        assert.throws(() => audit(x,a), /mp3_declared_frame_count_mismatch/);
        const wrong = Buffer.from(x); wrong.writeUInt32BE(1,48);
        assert.throws(() => audit(wrong,a,b), /mp3_declared_byte_count_mismatch/);
        assert.throws(() => audit(a,x,b), /mp3_unexpected_midstream_info_tag/);
        assert.throws(() => audit(Buffer.from([73,68,51,4,0,16,0,0,0,0]),a), /mp3_unsupported_id3_header/);
        // Many frames cross cache boundaries; no allocation scales with file length in the audit.
        fs.writeFileSync(file, Buffer.concat(Array.from({length:2000}, () => a)));
        assert.equal(auditS3Mp3Frames(file).physicalFrames,2000);
        assert.throws(() => auditS3Mp3Frames(file,1), /mp3_changed_since_discovery/);
        console.log('R6C1D1 MPEG frame bounds, format stability, ID3 scope and declared extent refusal: PASS');
        if (!directory) return;
        const pair = resolveS3DecoderPaths(directory);
        const env = {...process.env}; for (const key of Object.keys(env)) if (key.toUpperCase()==='FFREPORT') delete env[key];
        const run = (out: string, args: string[]) => execFileSync(pair.ffmpeg, ['-hide_banner','-nostdin','-v','error','-n',
            '-f','lavfi','-i','sine=frequency=440:sample_rate=44100:duration=2','-ac','2','-c:a','libmp3lame',...args,out],
            {env,cwd:path.dirname(pair.ffmpeg),windowsHide:true,timeout:30000,maxBuffer:1024*1024});
        for (const [name,args] of [['cbr',['-b:a','320k']],['vbr',['-q:a','2']],['untagged',['-b:a','192k','-write_xing','0']]] as const) {
            const f = path.join(root,name+'.mp3'); run(f,[...args]); const bytes = fs.readFileSync(f);
            const result = auditS3Mp3Frames(f);
            assert.equal(result.sampleRate,44100); assert.equal(result.channels,2);
            assert.equal(result.extentEvidence,name==='untagged'?'frame_boundaries_only':'declared_extent_matches');
            console.log(`${name}: physical frames=${result.physicalFrames}, audio frames=${result.audioFrames}, extent=${result.extentEvidence}`);
            assert.throws(() => audit(bytes.subarray(0,bytes.length-1)), /mp3_truncated_frame/);
            // Remove one complete final frame using the known CBR frame bounds.
            if (name==='cbr') {
                let p = 0; if(bytes.toString('ascii',0,3)==='ID3') p=10+bytes[6]*2097152+bytes[7]*16384+bytes[8]*128+bytes[9];
                let last=p; while(p<bytes.length){last=p;p+=header(bytes.subarray(p,p+4)).bytes;}
                assert.equal(p,bytes.length); assert.throws(() => audit(bytes.subarray(0,last)), /mp3_declared_frame_count_mismatch/);
            }
            assert.deepEqual(fs.readFileSync(f),bytes);
        }
        console.log('R6C1D1 real CBR/VBR/tagless MP3 framing, truncation and source preservation: PASS (hardware NONE)');
    } finally { fs.rmSync(root,{recursive:true,force:true}); }
}
if (require.main === module) {
    try {
        const args = process.argv.slice(2);
        if (args.length && (args.length !== 2 || args[0] !== '--probe')) throw new Error('Usage: s3-mp3-frame-audit.js [--probe <absolute decoder directory>]');
        test(args[1]);
    } catch (error) { console.error('R6C1D1 MP3 frame audit FAILED:',error); process.exitCode=1; }
}
