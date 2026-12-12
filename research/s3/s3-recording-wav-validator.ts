import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { discoverS3RecordingWav } from './s3-recording-wav-discovery';
import { S3_MAX_RECORDING_SECONDS } from './s3-recording-capacity';

// F9C8C1: bounded, read-only RIFF/WAVE header inspection. No audio decode,
// resampling, synchronization, streaming endpoint, or recording changes.
// Initially admit conventional mono/stereo integer PCM only. Other formats
// (including RF64, float and extensible PCM) are deliberately unsupported.
const MAX_RIFF_BYTES = 0xffffffff + 8;
const MAX_CHUNKS = 4096;
const MAX_DURATION_SECONDS = S3_MAX_RECORDING_SECONDS;

export type S3WavFormat = Readonly<{
    encoding: 'PCM_INTEGER';
    channels: number;
    sampleRate: number;
    bitsPerSample: number;
    blockAlign: number;
    byteRate: number;
    dataOffset: number;
    dataBytes: number;
    sampleFrames: number;
    durationSeconds: number;
    fileBytes: number;
}>;
export type S3WavValidation = Readonly<{
    status: 'available' | 'missing' | 'ambiguous' | 'refused';
    reason: string | null;
    filename: string | null;
    format: S3WavFormat | null;
}>;
type Pcm = Omit<S3WavFormat, 'dataOffset' | 'dataBytes' | 'sampleFrames' | 'durationSeconds' | 'fileBytes'>;

class InvalidWav extends Error { }
function requireWav(condition: unknown, reason: string): asserts condition {
    if (!condition) throw new InvalidWav(reason);
}
function unavailable(status: Exclude<S3WavValidation['status'], 'available'>,
    reason: string): S3WavValidation {
    return Object.freeze({ status, reason, filename: null, format: null });
}
function exactRead(fd: number, size: number, offset: number): Buffer {
    const bytes = Buffer.alloc(size);
    let read = 0;
    while (read < size) {
        const n = fs.readSync(fd, bytes, read, size - read, offset + read);
        requireWav(n > 0, 'truncated_chunk');
        read += n;
    }
    return bytes;
}
function sameFile(a: fs.Stats, b: fs.Stats): boolean {
    return b.isFile() && a.dev === b.dev && a.ino === b.ino &&
        a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
function parseFmt(b: Buffer): Pcm {
    requireWav(b.readUInt16LE(0) === 1, 'unsupported_wave_encoding');
    requireWav(b.length === 16 || (b.length === 18 && b.readUInt16LE(16) === 0), 'unsupported_pcm_fmt_extension');
    const channels = b.readUInt16LE(2);
    const sampleRate = b.readUInt32LE(4);
    const byteRate = b.readUInt32LE(8);
    const blockAlign = b.readUInt16LE(12);
    const bitsPerSample = b.readUInt16LE(14);
    requireWav(channels === 1 || channels === 2, 'unsupported_channel_count');
    requireWav(sampleRate >= 8000 && sampleRate <= 192000, 'unsupported_sample_rate');
    requireWav([16, 24, 32].includes(bitsPerSample), 'unsupported_pcm_bit_depth');
    requireWav(blockAlign === channels * bitsPerSample / 8 && byteRate === sampleRate * blockAlign,
        'inconsistent_pcm_alignment_or_byte_rate');
    return { encoding: 'PCM_INTEGER', channels, sampleRate, bitsPerSample, blockAlign, byteRate };
}

// Explicit local diagnostic path, or a path already admitted by discovery.
// Never call this with an arbitrary browser-supplied path.
export function inspectS3WavFile(wavPath: string, expectedBytes?: number): S3WavValidation {
    try {
        requireWav(/\.wav$/i.test(path.basename(wavPath)), 'invalid_wav_filename');
        const before = fs.lstatSync(wavPath);
        requireWav(before.isFile() && !before.isSymbolicLink(), 'wav_not_regular_file');
        requireWav(before.size >= 44 && before.size <= MAX_RIFF_BYTES, 'invalid_riff_file_size');
        requireWav(expectedBytes === undefined || before.size === expectedBytes, 'wav_changed_since_discovery');
        const fd = fs.openSync(wavPath, 'r');
        try {
            const opened = fs.fstatSync(fd);
            requireWav(sameFile(before, opened), 'wav_changed_during_open');
            const h = exactRead(fd, 12, 0);
            requireWav(h.toString('ascii', 0, 4) === 'RIFF' && h.toString('ascii', 8, 12) === 'WAVE', 'unsupported_riff_container');
            requireWav(h.readUInt32LE(4) + 8 === opened.size, 'riff_size_mismatch');
            let fmt: Pcm | null = null;
            let dataOffset = 0;
            let dataBytes = 0;
            let cursor = 12;
            let chunks = 0;
            while (cursor < opened.size) {
                requireWav(++chunks <= MAX_CHUNKS, 'riff_chunk_limit');
                requireWav(cursor + 8 <= opened.size, 'truncated_chunk_header');
                const header = exactRead(fd, 8, cursor);
                const id = header.toString('latin1', 0, 4);
                const size = header.readUInt32LE(4);
                const start = cursor + 8;
                const end = start + size + (size % 2);
                requireWav(end <= opened.size, 'truncated_or_unpadded_chunk');
                if (id === 'fmt ') {
                    requireWav(fmt === null && dataOffset === 0, 'duplicate_or_late_fmt');
                    requireWav(size === 16 || size === 18, 'unsupported_fmt_size');
                    fmt = parseFmt(exactRead(fd, size, start));
                } else if (id === 'data') {
                    requireWav(fmt !== null && dataOffset === 0, 'missing_fmt_or_duplicate_data');
                    requireWav(size > 0 && size % fmt.blockAlign === 0, 'empty_or_partial_pcm_frame');
                    dataOffset = start; dataBytes = size;
                }
                // Unknown chunks are skipped, not loaded. Include RIFF word padding.
                cursor = end;
            }
            requireWav(fmt !== null && dataOffset > 0, 'missing_fmt_or_data');
            const sampleFrames = dataBytes / fmt.blockAlign;
            const durationSeconds = sampleFrames / fmt.sampleRate;
            requireWav(durationSeconds <= MAX_DURATION_SECONDS, 'wav_duration_limit');
            requireWav(sameFile(opened, fs.fstatSync(fd)) && sameFile(opened, fs.lstatSync(wavPath)),
                'wav_changed_during_inspection');
            const format: S3WavFormat = Object.freeze({
                ...fmt, dataOffset, dataBytes,
                sampleFrames, durationSeconds, fileBytes: opened.size
            });
            return Object.freeze({ status: 'available', reason: null, filename: path.basename(wavPath), format });
        } finally { fs.closeSync(fd); }
    } catch (error) {
        return unavailable('refused', error instanceof InvalidWav ? error.message : 'wav_access_or_read_failed');
    }
}

export function validateS3RecordingWav(recordingRoot: string, recordingPath: string,
    choice?: string): S3WavValidation {
    const found = discoverS3RecordingWav(recordingRoot, recordingPath, choice);
    if (found.status !== 'available') return unavailable(found.status, found.reason ?? 'wav_discovery_failed');
    if (found.selectedPath === null || found.selected === null) return unavailable('refused', 'wav_discovery_inconsistent');
    return inspectS3WavFile(found.selectedPath, found.selected.bytes);
}

function chunk(id: string, bytes: Buffer): Buffer {
    const h = Buffer.alloc(8); h.write(id, 0, 4, 'ascii'); h.writeUInt32LE(bytes.length, 4);
    return Buffer.concat([h, bytes, Buffer.alloc(bytes.length % 2)]);
}
function riff(chunks: readonly Buffer[]): Buffer {
    const body = Buffer.concat([Buffer.from('WAVE'), ...chunks]);
    const h = Buffer.alloc(8); h.write('RIFF'); h.writeUInt32LE(body.length, 4);
    return Buffer.concat([h, body]);
}
function pcmFmt(channels = 2, rate = 44100, bits = 24): Buffer {
    const b = Buffer.alloc(16); const align = channels * bits / 8;
    b.writeUInt16LE(1, 0); b.writeUInt16LE(channels, 2); b.writeUInt32LE(rate, 4);
    b.writeUInt32LE(rate * align, 8); b.writeUInt16LE(align, 12); b.writeUInt16LE(bits, 14);
    return b;
}
function test(): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-wav-validator-'));
    const session = 'StageS3-2001-02-03T04-05-06-007Z-ab0001';
    const dir = path.join(root, session); const recording = path.join(dir, session + '.jsonl');
    const file = path.join(dir, 'Original Denon Recording.WAV');
    try {
        fs.mkdirSync(dir); fs.writeFileSync(recording, '{}\n');
        assert.equal(validateS3RecordingWav(root, recording).status, 'missing');
        const fmt = chunk('fmt ', pcmFmt());
        const data = chunk('data', Buffer.alloc(44100 * 6));
        const good = riff([fmt, data]);
        const inspect = (b: Buffer): S3WavValidation => { fs.writeFileSync(file, b); return inspectS3WavFile(file); };
        const normal = inspect(good);
        assert.equal(normal.status, 'available');
        assert.deepEqual(normal.format, {
            encoding: 'PCM_INTEGER', channels: 2, sampleRate: 44100,
            bitsPerSample: 24, blockAlign: 6, byteRate: 264600, dataOffset: 44,
            dataBytes: 264600, sampleFrames: 44100, durationSeconds: 1, fileBytes: good.length
        });
        assert.deepEqual(validateS3RecordingWav(root, recording), normal);
        assert.ok(Object.isFrozen(normal.format));
        assert.equal(inspectS3WavFile(file, good.length + 1).status, 'refused');
        const odd = inspect(riff([chunk('JUNK', Buffer.alloc(3)), fmt, data, chunk('LIST', Buffer.alloc(7))]));
        assert.equal(odd.format?.dataOffset, 56); assert.equal(odd.format?.durationSeconds, 1);
        const mono = inspect(riff([chunk('fmt ', pcmFmt(1, 48000, 16)), chunk('data', Buffer.alloc(96000))]));
        assert.equal(mono.format?.sampleFrames, 48000);
        const wide = inspect(riff([chunk('fmt ', Buffer.concat([pcmFmt(2, 96000, 32), Buffer.alloc(2)])), chunk('data', Buffer.alloc(800))]));
        assert.equal(wide.format?.sampleFrames, 100);
        console.log('F9C8C1 PCM format, sample-frame count, padded chunks and session binding: PASS');
        const float = pcmFmt(); float.writeUInt16LE(3, 0);
        const wrong = pcmFmt(); wrong.writeUInt32LE(1, 8);
        const bads = [good.subarray(0, good.length - 1), Buffer.concat([good, Buffer.alloc(1)]),
        riff([chunk('fmt ', float), data]), riff([chunk('fmt ', wrong), data]),
        riff([fmt, fmt, data]), riff([fmt, data, data]), riff([data, fmt]),
        riff([fmt, chunk('data', Buffer.alloc(7))]), riff([fmt, chunk('data', Buffer.alloc(0))]),
        riff([fmt, chunk('JUNK', Buffer.alloc(16))]),
        riff([fmt, ...Array.from({ length: MAX_CHUNKS }, () => chunk('JUNK', Buffer.alloc(0))), data])];
        for (const b of bads) assert.equal(inspect(b).status, 'refused');
        inspect(good); fs.writeFileSync(path.join(dir, 'second.wav'), good);
        assert.equal(validateS3RecordingWav(root, recording).status, 'ambiguous');
        assert.equal(validateS3RecordingWav(root, recording, path.basename(file)).status, 'available');
        assert.equal(validateS3RecordingWav(root, recording, '../second.wav').status, 'refused');
        fs.unlinkSync(file); assert.equal(inspectS3WavFile(file).status, 'refused');
        console.log('F9C8C1 malformed, unsupported, missing and ambiguous audio refusal: PASS (hardware NONE)');
        // Header-only construction plus file extension: never allocate the
        // six-hour PCM payload in RAM. The validator skips the data chunk.
        const longWav = (frames: number): void => {
            const header = riff([chunk('fmt ', pcmFmt(1, 8000, 16)), chunk('data', Buffer.alloc(0))]);
            const dataBytes = frames * 2;
            header.writeUInt32LE(dataBytes + 36, 4);
            header.writeUInt32LE(dataBytes, 40);
            fs.writeFileSync(file, header);
            fs.truncateSync(file, header.length + dataBytes);
        };
        longWav(8000 * MAX_DURATION_SECONDS);
        assert.equal(inspectS3WavFile(file).format?.durationSeconds, MAX_DURATION_SECONDS);
        longWav(8000 * MAX_DURATION_SECONDS + 1);
        assert.equal(inspectS3WavFile(file).reason, 'wav_duration_limit');
        console.log('R4B2A six-hour PCM admission and duration boundary refusal: PASS (hardware NONE)');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
if (require.main === module) {
    try {
        test();
        if (process.argv[2]) {
            const value = inspectS3WavFile(path.resolve(process.argv[2]));
            console.log(JSON.stringify(value));
            if (value.status !== 'available') process.exitCode = 1;
        }
    } catch (error) { console.error('F9C8C1 WAV validation FAILED:', error); process.exitCode = 1; }
}
