import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { discoverS3RecordingAudio } from './s3-recording-audio-discovery';
import type { S3AudioCandidate, S3AudioDiscovery } from './s3-recording-audio-discovery';
import { inspectS3WavFile } from './s3-recording-wav-validator';
import type { S3WavFormat } from './s3-recording-wav-validator';
import { S3_MAX_RECORDING_SECONDS } from './s3-recording-capacity';

// R6B2: a shared native sample-frame timeline, not a calibration or content
// identity. For compressed audio the count must come from validated decoding,
// not a container duration, bitrate estimate, or filename extension.
export type S3AudioTimeline = Readonly<{
    channels: number;
    sampleRate: number;
    sampleFrames: number;
    durationSeconds: number;
}>;

export function createS3AudioTimeline(channels: number, sampleRate: number,
    sampleFrames: number): S3AudioTimeline {
    if (channels !== 1 && channels !== 2) throw new Error('unsupported_channel_count');
    if (!Number.isSafeInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000)
        throw new Error('unsupported_sample_rate');
    if (!Number.isSafeInteger(sampleFrames) || sampleFrames <= 0)
        throw new Error('invalid_sample_frame_count');
    if (sampleFrames > sampleRate * S3_MAX_RECORDING_SECONDS)
        throw new Error('audio_duration_limit');
    return Object.freeze({ channels, sampleRate, sampleFrames, durationSeconds: sampleFrames / sampleRate });
}

// Only native PCM WAV can construct an available format at this checkpoint.
// Future compressed variants must supply their own validated timeline policy.
export type S3ValidatedAudioFormat = Readonly<{
    kind: 'wav';
    mimeType: 'audio/wav';
    fileBytes: number;
    timelinePolicy: 'native_pcm_frames';
    timeline: S3AudioTimeline;
    wav: S3WavFormat;
}>;
export type S3AudioValidation = Readonly<{
    candidates: readonly S3AudioCandidate[];
}> & (Readonly<{
    status: 'available';
    reason: null;
    filename: string;
    format: S3ValidatedAudioFormat;
}> | Readonly<{
    status: Exclude<S3AudioDiscovery['status'], 'available'>;
    reason: string;
    filename: null;
    format: null;
}>);

function unavailable(status: Exclude<S3AudioDiscovery['status'], 'available'>,
    reason: string, candidates: readonly S3AudioCandidate[]): S3AudioValidation {
    return Object.freeze({ status, reason, candidates, filename: null, format: null });
}

function sameSnapshot(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
    return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode &&
        a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

// Only call with an admitted recording path and an optional exact basename.
// No paths are exposed in the result. File snapshots detect ordinary changes
// during inspection; they do not replace later SHA-256 calibration binding.
export function validateS3RecordingAudio(root: string, recording: string,
    choice?: string): S3AudioValidation {
    const found = discoverS3RecordingAudio(root, recording, choice);
    const refuse = (reason: string) => unavailable('refused', reason, found.candidates);
    if (found.status !== 'available')
        return unavailable(found.status, found.reason ?? 'audio_discovery_failed', found.candidates);
    const selected = found.selected;
    const file = found.selectedPath;
    if (selected === null || file === null) return refuse('audio_discovery_inconsistent');
    if (selected.formatHint !== 'wav') return refuse('compressed_decoder_not_implemented');
    try {
        const dir = path.dirname(file);
        const folder = fs.lstatSync(dir, { bigint: true });
        const telemetry = fs.lstatSync(recording, { bigint: true });
        const audio = fs.lstatSync(file, { bigint: true });
        if (!folder.isDirectory() || folder.isSymbolicLink() ||
            !telemetry.isFile() || telemetry.isSymbolicLink() || telemetry.size <= 0n ||
            !audio.isFile() || audio.isSymbolicLink() || audio.size !== BigInt(selected.bytes))
            return refuse('audio_changed_since_discovery');
        const validated = inspectS3WavFile(file, selected.bytes);
        if (validated.status !== 'available' || validated.format === null)
            return refuse(validated.reason ?? 'wav_validation_failed');
        // Repeat discovery so a changed candidate set cannot silently make an
        // implicit selection ambiguous between discovery and validation.
        const again = discoverS3RecordingAudio(root, recording, choice);
        if (again.status !== 'available' || again.selectedPath !== file ||
            again.selected?.filename !== selected.filename || again.selected.bytes !== selected.bytes ||
            again.candidates.length !== found.candidates.length ||
            !again.candidates.every((c, i) => c.filename === found.candidates[i].filename &&
                c.bytes === found.candidates[i].bytes && c.formatHint === found.candidates[i].formatHint) ||
            !sameSnapshot(folder, fs.lstatSync(dir, { bigint: true })) ||
            !sameSnapshot(telemetry, fs.lstatSync(recording, { bigint: true })) ||
            !sameSnapshot(audio, fs.lstatSync(file, { bigint: true })))
            return refuse('audio_changed_during_validation');
        const wav = validated.format;
        if (validated.filename !== selected.filename || wav.fileBytes !== selected.bytes)
            return refuse('audio_validation_inconsistent');
        const timeline = createS3AudioTimeline(wav.channels, wav.sampleRate, wav.sampleFrames);
        const format: S3ValidatedAudioFormat = Object.freeze({ kind: 'wav', mimeType: 'audio/wav',
            fileBytes: wav.fileBytes, timelinePolicy: 'native_pcm_frames', timeline, wav });
        return Object.freeze({ status: 'available', reason: null, filename: selected.filename,
            candidates: found.candidates, format });
    } catch {
        return refuse('audio_validation_failed');
    }
}

function fixture(channels: number, rate: number, bits: number, frames: number): Buffer {
    const align = channels * bits / 8;
    const data = frames * align;
    const b = Buffer.alloc(44 + data + data % 2);
    b.write('RIFF', 0); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8);
    b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(channels, 22);
    b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * align, 28);
    b.writeUInt16LE(align, 32); b.writeUInt16LE(bits, 34);
    b.write('data', 36); b.writeUInt32LE(data, 40);
    return b;
}

function test(): void {
    for (const rate of [8000, 44100, 48000, 192000]) {
        const max = rate * S3_MAX_RECORDING_SECONDS;
        const t = createS3AudioTimeline(2, rate, max);
        assert.equal(t.durationSeconds, S3_MAX_RECORDING_SECONDS);
        assert.equal(t.sampleFrames, max);
        assert.ok(Object.isFrozen(t));
        assert.throws(() => createS3AudioTimeline(2, rate, max + 1), /audio_duration_limit/);
    }
    for (const frames of [0, -1, .5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
        assert.throws(() => createS3AudioTimeline(1, 44100, frames), /invalid_sample_frame_count/);
    for (const rate of [7999, 192001, 44100.5, NaN, Infinity])
        assert.throws(() => createS3AudioTimeline(1, rate, 1), /unsupported_sample_rate/);
    assert.throws(() => createS3AudioTimeline(3, 48000, 1), /unsupported_channel_count/);
    assert.equal(createS3AudioTimeline(1, 44100, 1).durationSeconds, 1 / 44100);
    console.log('R6B2 exact sample-frame timeline, six-hour boundary and invalid metadata refusal: PASS');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-audio-validator-'));
    const name = 'StageS3-2001-02-03T04-05-06-007Z-ab0001';
    const dir = path.join(root, name), recording = path.join(dir, name + '.jsonl');
    const filename = 'Original mix.WAV', file = path.join(dir, filename);
    const validate = (choice?: string) => validateS3RecordingAudio(root, recording, choice);
    try {
        fs.mkdirSync(dir); fs.writeFileSync(recording, '{}\n');
        assert.equal(validate().status, 'missing');
        assert.equal(validateS3RecordingAudio(root, path.join(root, name + '.jsonl')).reason, 'legacy_flat_recording');
        for (const [channels, rate, bits, frames] of [[1, 8000, 16, 127], [1, 44100, 24, 129],
            [2, 48000, 16, 1001], [2, 192000, 32, 153]]) {
            const pcm = fixture(channels, rate, bits, frames); fs.writeFileSync(file, pcm);
            const value = validate();
            if (value.status !== 'available') throw new Error(value.reason);
            assert.equal(value.filename, filename);
            assert.equal(value.format.kind, 'wav');
            assert.equal(value.format.mimeType, 'audio/wav');
            assert.equal(value.format.timelinePolicy, 'native_pcm_frames');
            assert.equal(value.format.fileBytes, pcm.length);
            assert.deepEqual(value.format.timeline, { channels, sampleRate: rate, sampleFrames: frames,
                durationSeconds: frames / rate });
            assert.deepEqual(value.format.wav, inspectS3WavFile(file).format);
            assert.ok(Object.isFrozen(value) && Object.isFrozen(value.format) && Object.isFrozen(value.format.timeline));
            assert.ok(!JSON.stringify(value).includes(root));
        }
        console.log('R6B2 native WAV validation, PCM metadata parity and path-free result: PASS');
        const pcm = fixture(2, 44100, 16, 123);
        fs.writeFileSync(file, pcm.subarray(0, pcm.length - 1));
        assert.equal(validate().reason, 'riff_size_mismatch');
        assert.equal(validate().format, null);
        fs.writeFileSync(file, 'fLaC'); assert.equal(validate().status, 'refused');
        fs.writeFileSync(file, pcm);
        for (const compressed of ['Mix.flac', 'Mix.mp3']) {
            const other = path.join(dir, compressed);
            fs.writeFileSync(other, pcm); // extension alone cannot establish format
            assert.equal(validate().status, 'ambiguous');
            assert.equal(validate(filename).status, 'available');
            const refused = validate(compressed);
            assert.equal(refused.reason, 'compressed_decoder_not_implemented');
            assert.equal(refused.filename, null); assert.equal(refused.format, null);
            fs.unlinkSync(file);
            assert.equal(validate().reason, 'compressed_decoder_not_implemented');
            fs.writeFileSync(file, pcm); fs.unlinkSync(other);
        }
        assert.equal(validate('../elsewhere.wav').reason, 'invalid_audio_selection');
        assert.equal(validate('missing.wav').reason, 'audio_selection_not_found');
        assert.deepEqual(fs.readFileSync(file), pcm);
        assert.deepEqual(fs.readdirSync(dir).sort(), [filename, name + '.jsonl'].sort());
        console.log('R6B2 corrupt WAV refusal, explicit mixed-format selection and compressed decoder gate: PASS (hardware NONE)');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

if (require.main === module) {
    try { test(); }
    catch (error) { console.error('R6B2 audio validation FAILED:', error); process.exitCode = 1; }
}
