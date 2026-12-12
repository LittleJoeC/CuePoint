import * as assert from 'node:assert/strict';
import { S3ProgressCounter, reportS3Indeterminate } from './s3-processing-progress';
import type { S3ProgressSink } from './s3-processing-progress';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { discoverS3RecordingAudio } from './s3-recording-audio-discovery';
import { inspectS3RecordingAudio } from './s3-recording-audio-inspection';
import { createS3AudioTimeline } from './s3-recording-audio-validator';
import { audioToTelemetryNs, hashFile, telemetryIdentity, validateCalibration,
    previewS3RecordingSync, saveS3RecordingSync, readS3RecordingSync } from './s3-recording-sync-contract';
import type { S3RecordingSync, S3SyncCalibration } from './s3-recording-sync-contract';
import { resolveS3DecoderPaths, S3DecoderExecution } from './s3-audio-decoder-runtime';
import { admitS3HistoricalAudio } from './s3-flac-decoder-compatibility';

// R6D1A: read-only portable v2 preview/revalidation. A binding is not
// playback authority. No sync.json writes, auto migration, or browser input
// paths. Run hashing and inspection in an existing background worker.
const BILLION = 1_000_000_000n;
const MAX_WAV = 0xffffffff + 8;
// Covers six hours of 192 kHz stereo 32-bit PCM plus compressed framing and
// metadata overhead. A separate decoded-duration limit still applies.
const MAX_COMPRESSED_BYTES = 64 * 1024 * 1024 * 1024;
const MAX_SYNC_BYTES = 16 * 1024;
type AudioBase = Readonly<{
    filename: string; bytes: number; sha256: string;
    channels: number; sampleRate: number; sampleFrames: number;
}>;
export type S3SyncAudioIdentity = AudioBase & (Readonly<{
    kind: 'wav'; timelinePolicy: 'native_pcm_frames';
    extentEvidence: 'native_pcm_extent'; decoder: null;
}> | Readonly<{
    kind: 'flac' | 'mp3'; timelinePolicy: 'ffmpeg_emitted_pcm_frames';
    extentEvidence: 'declared_extent_matches' | 'declared_flac_samples_match' | 'original_extent_unverified';
    decoder: Readonly<{ version: string; name: string; configurationSha256: string;
        nativeSampleFormat: string; flacDeclaredFrames: number | null; mp3TrimmedFrames: number | null }>;
}>);
export type S3RecordingSyncV2 = Readonly<{
    format: 'StageS3-recording-sync'; version: 2;
    telemetry: S3RecordingSync['telemetry']; audio: S3SyncAudioIdentity;
    calibration: S3SyncCalibration;
}>;
function stamp(file: string, directory = false): string {
    const s = fs.lstatSync(file, { bigint: true });
    assert.ok(!s.isSymbolicLink() && (directory ? s.isDirectory() : s.isFile() && s.size > 0n), 'sync_v2_invalid_source');
    return (directory ? [s.dev, s.ino, s.mode] : [s.dev, s.ino, s.mode, s.size, s.mtimeNs, s.ctimeNs]).join(':');
}
function notCancelled(signal?: AbortSignal): void { assert.ok(!signal?.aborted, 'decode_cancelled'); }
function overlap(telemetry: S3RecordingSync['telemetry'], audio: S3SyncAudioIdentity, c: S3SyncCalibration): void {
    const end = audioToTelemetryNs(BigInt(audio.sampleFrames) * BILLION / BigInt(audio.sampleRate), c);
    const start = audioToTelemetryNs(0n, c);
    assert.ok(start < BigInt(telemetry.durationNs) && end > 0n && end > start, 'sync_v2_no_overlap');
}

// Explicit selection is a basename. The stored binding is never a path
// resolver. Snapshots span hashing and decoding; no trust in cached hashes
// or caller-supplied sample counts. Cancellation of synchronous hashing is
// observed at boundaries; the worker must not be a transport tick.
export async function previewS3RecordingSyncV2(root: string, recording: string, calibration: S3SyncCalibration,
    choice?: string, decoderDirectory?: string, signal?: AbortSignal, progress?: S3ProgressSink): Promise<S3RecordingSyncV2> {
    notCancelled(signal);
    const c = validateCalibration(calibration);
    root = path.resolve(root); recording = path.resolve(recording);
    const found = discoverS3RecordingAudio(root, recording, choice);
    assert.ok(found.status === 'available' && found.selected && found.selectedPath, found.reason ?? 'sync_v2_audio_unavailable');
    const selected = found.selected, file = found.selectedPath;
    const max = selected.formatHint === 'wav' ? MAX_WAV : MAX_COMPRESSED_BYTES;
    assert.ok(selected.bytes <= max, 'sync_v2_audio_byte_limit');
    const capture = () => [stamp(path.dirname(file), true), stamp(recording), stamp(file)];
    const before = capture();
    const verify = () => {
        notCancelled(signal);
        const again = discoverS3RecordingAudio(root, recording, choice);
        assert.ok(again.status === 'available' && again.selectedPath === file &&
            again.selected?.filename === selected.filename &&
            again.candidates.length === found.candidates.length &&
            again.candidates.every((item, i) => item.filename === found.candidates[i].filename &&
                item.bytes === found.candidates[i].bytes && item.formatHint === found.candidates[i].formatHint) &&
            capture().every((s, i) => s === before[i]), 'sync_v2_source_changed');
    };
    verify();
    reportS3Indeterminate(progress,'validate_telemetry');
    const telemetry = telemetryIdentity(recording);
    assert.ok(telemetry.completion !== 'interrupted' || c.method === 'manual_offset', 'Interrupted recording requires a manual offset.');
    verify();
    let hashed = 0;
    const counter = progress ? new S3ProgressCounter(progress,'hash_audio',selected.bytes) : undefined;
    const identity = hashFile(file, max, counter ? b=>{hashed+=b.length;counter.update(hashed);} : undefined);
    assert.equal(identity.filename, selected.filename); assert.equal(identity.bytes, selected.bytes);
    verify();
    counter?.finish();
    const inspected = await inspectS3RecordingAudio(root, recording, choice, decoderDirectory, signal, progress);
    verify();
    let audio: S3SyncAudioIdentity;
    if (inspected.status === 'available') {
        const f = inspected.format, t = createS3AudioTimeline(f.timeline.channels, f.timeline.sampleRate, f.timeline.sampleFrames);
        assert.ok(selected.formatHint === 'wav' && f.kind === 'wav' && f.fileBytes === identity.bytes && inspected.filename === identity.filename,
            'sync_v2_wav_identity_mismatch');
        audio = Object.freeze({ ...identity, channels: t.channels, sampleRate: t.sampleRate, sampleFrames: t.sampleFrames,
            kind: 'wav', timelinePolicy: 'native_pcm_frames', extentEvidence: 'native_pcm_extent', decoder: null });
    } else if (inspected.status === 'decoded') {
        const e = inspected.evidence, integrity = inspected.integrity;
        const t = createS3AudioTimeline(e.timeline.channels, e.timeline.sampleRate, e.timeline.sampleFrames);
        assert.ok(e.kind === selected.formatHint && e.fileBytes === identity.bytes && inspected.filename === identity.filename,
            'sync_v2_compressed_identity_mismatch');
        assert.ok(/^[\x21-\x7e]{1,256}$/.test(e.decoderVersion) &&
            (e.kind === 'flac' ? e.decoderName === 'flac' : e.decoderName === 'mp3' || e.decoderName === 'mp3float') &&
            e.decoderConfiguration.length > 0, 'sync_v2_decoder_provenance_invalid');
        // Hash build configuration instead of exposing potentially local
        // build paths. This is provenance, not executable authentication.
        const decoder = Object.freeze({ version: e.decoderVersion, name: e.decoderName,
            configurationSha256: createHash('sha256').update(e.decoderConfiguration).digest('hex'),
            nativeSampleFormat: integrity.nativeSampleFormat, flacDeclaredFrames: integrity.flacDeclaredFrames,
            mp3TrimmedFrames: integrity.mp3TrimmedFrames });
        audio = Object.freeze({ ...identity, channels: t.channels, sampleRate: t.sampleRate, sampleFrames: t.sampleFrames,
            kind: e.kind, timelinePolicy: e.timelinePolicy, extentEvidence: integrity.extentEvidence, decoder });
    } else throw new Error(inspected.reason ?? 'sync_v2_audio_validation_failed');
    reportS3Indeterminate(progress,'finalize_calibration');
    overlap(telemetry, audio, c);
    verify();
    const result: S3RecordingSyncV2 = Object.freeze({ format: 'StageS3-recording-sync', version: 2, telemetry, audio, calibration: c });
    assert.ok(Buffer.byteLength(JSON.stringify(result, null, 2) + '\n') <= MAX_SYNC_BYTES, 'sync_v2_size_limit');
    return result;
}

// Compare an already parsed v2 object to an independently rebuilt binding.
// Later persistence can use this gate. It does not read/write any sidecar.
export async function verifyS3RecordingSyncV2Preview(root: string, recording: string, value: unknown,
    choice?: string, decoderDirectory?: string, signal?: AbortSignal, progress?: S3ProgressSink): Promise<S3RecordingSyncV2> {
    assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value), 'sync_v2_invalid_object');
    const raw = value as Record<string, unknown>;
    assert.ok(raw.format === 'StageS3-recording-sync' && raw.version === 2, 'sync_v2_invalid_version');
    const expected = await previewS3RecordingSyncV2(root, recording, validateCalibration(raw.calibration), choice, decoderDirectory, signal, progress);
    assert.deepEqual(raw, expected, 'sync_v2_binding_mismatch');
    return expected;
}

// Read-only historical admission. Keep the original document, and separately
// return independently inspected current evidence to trusted backend callers.
// Strict preview validation above remains unchanged for all new writes.
export async function verifyS3HistoricalSyncV2(root:string,recording:string,value:unknown,
    choice?:string,directory?:string,signal?:AbortSignal,progress?:S3ProgressSink){
    assert.ok(value!==null&&typeof value==='object'&&!Array.isArray(value),'sync_v2_invalid_object');
    const raw=value as S3RecordingSyncV2;
    assert.equal(raw.format,'StageS3-recording-sync');assert.equal(raw.version,2);
    const execution=raw.audio?.kind==='flac'&&directory?S3DecoderExecution.capture(directory):undefined;
    const current=await previewS3RecordingSyncV2(root,recording,validateCalibration(raw.calibration),choice,directory,signal,progress);
    // The proof binds immutable identities by reference. Parsed historical bytes
    // are still compared as a complete object; freezing changes no values.
    if(raw.audio){if(raw.audio.decoder)Object.freeze(raw.audio.decoder);Object.freeze(raw.audio);}
    const compatibility=await admitS3HistoricalAudio(raw.audio,current.audio,execution,signal);
    // Compare the complete schema, including unexpected properties. The only
    // exception has already been proven on the audio identity above.
    assert.deepEqual(raw,{...current,audio:compatibility?raw.audio:current.audio},'sync_v2_binding_mismatch');
    compatibility?.verify();notCancelled(signal);
    if(compatibility){Object.freeze(raw.telemetry);Object.freeze(raw.calibration);Object.freeze(raw.audio.decoder);Object.freeze(raw.audio);Object.freeze(raw);}
    const historical=compatibility?raw:current;
    return {historical,current,compatibility};
}

async function test(directory?: string): Promise<void> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-sync-v2-'));
    const name = 'StageS3-2000-01-01T00-00-00-000Z-a00001';
    const dir = path.join(root, name), recording = path.join(dir, name + '.jsonl'), wav = path.join(dir, 'Mix.wav');
    const sidecar = path.join(dir, 'sync.json');
    const c: S3SyncCalibration = { method: 'manual_offset', offsetNs: '-100000000', rateCorrectionPpb: 0 };
    const drift: S3SyncCalibration = { method: 'manual_two_point', offsetNs: '0', rateCorrectionPpb: 100000 };
    const rows = [{ kind: 'recordingStarted', generation: 1, format: 'StageS1-compatible-telemetry', localElapsedNs: '0' },
        { kind: 'finished', generation: 1, recordsBeforeFinish: 1, localElapsedNs: '10000000000' }];
    const encode = (value: unknown[]) => value.map(r => JSON.stringify(r)).join('\n') + '\n';
    const complete = encode(rows);
    const preview = (choice?: string, calibration = c, signal?: AbortSignal) => previewS3RecordingSyncV2(root, recording, calibration, choice, directory, signal);
    try {
        fs.mkdirSync(dir); fs.writeFileSync(recording, complete);
        const frames = 88217, pcm = Buffer.alloc(44 + frames * 4);
        pcm.write('RIFF', 0); pcm.writeUInt32LE(pcm.length - 8, 4); pcm.write('WAVEfmt ', 8);
        pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(2, 22);
        pcm.writeUInt32LE(44100, 24); pcm.writeUInt32LE(176400, 28); pcm.writeUInt16LE(4, 32);
        pcm.writeUInt16LE(16, 34); pcm.write('data', 36); pcm.writeUInt32LE(frames * 4, 40);
        for (let i = 0; i < frames; i++) {
            pcm.writeInt16LE(Math.round(12000 * Math.sin(i * .11)), 44 + i * 4);
            pcm.writeInt16LE(Math.round(8000 * Math.cos(i * .07)), 46 + i * 4);
        }
        fs.writeFileSync(wav, pcm);
        const v1 = saveS3RecordingSync(root, recording, c), old = fs.readFileSync(sidecar);
        const v2 = await preview();
        assert.deepEqual(v2.telemetry, v1.telemetry); assert.deepEqual(v2.calibration, v1.calibration);
        assert.deepEqual(v2.audio, { ...v1.wav, channels: 2, kind: 'wav', timelinePolicy: 'native_pcm_frames', extentEvidence: 'native_pcm_extent', decoder: null });
        assert.deepEqual(await verifyS3RecordingSyncV2Preview(root, recording, JSON.parse(JSON.stringify(v2))), v2);
        assert.deepEqual(readS3RecordingSync(root, recording).sync, v1);
        assert.deepEqual(fs.readFileSync(sidecar), old);
        assert.deepEqual(previewS3RecordingSync(root, recording, c), v1);
        await assert.rejects(verifyS3RecordingSyncV2Preview(root, recording, v1), /invalid_version/);
        await assert.rejects(verifyS3RecordingSyncV2Preview(root, recording, { ...v2, audio: { ...v2.audio, sampleFrames: 1 } }), /binding_mismatch/);
        await assert.rejects(preview(undefined, { ...c, offsetNs: '10000000000' }), /no_overlap/);
        const changed = Buffer.from(pcm); changed[44] ^= 1; fs.writeFileSync(wav, changed);
        await assert.rejects(verifyS3RecordingSyncV2Preview(root, recording, v2), /binding_mismatch/);
        fs.writeFileSync(wav, pcm); fs.appendFileSync(recording, '\n');
        await assert.rejects(verifyS3RecordingSyncV2Preview(root, recording, v2), /binding_mismatch/);
        fs.writeFileSync(recording, complete);
        fs.renameSync(wav, path.join(dir, 'Renamed.wav'));
        await assert.rejects(verifyS3RecordingSyncV2Preview(root, recording, v2), /binding_mismatch/);
        fs.renameSync(path.join(dir, 'Renamed.wav'), wav);
        const interrupted = encode([rows[0], { kind: 'connected', generation: 1, deviceToken: 'test', localElapsedNs: '1' },
            { kind: 'beatInfo', generation: 1, deviceToken: 'test', localElapsedNs: '1000000000' }]);
        fs.writeFileSync(recording, interrupted);
        assert.equal((await preview()).telemetry.completion, 'interrupted');
        await assert.rejects(preview(undefined, drift), /manual offset/);
        fs.writeFileSync(recording, interrupted.trimEnd()); await assert.rejects(preview());
        fs.writeFileSync(recording, complete);
        const abort = new AbortController(); abort.abort(); await assert.rejects(preview(undefined, c, abort.signal), /decode_cancelled/);
        assert.deepEqual(fs.readFileSync(sidecar), old);
        console.log('R6D1A v1 compatibility, WAV v2 identity, stale binding, overlap and interrupted-prefix refusal: PASS');
        if (!directory) return;
        const pair = resolveS3DecoderPaths(directory), env = { ...process.env };
        for (const key of Object.keys(env)) if (key.toUpperCase() === 'FFREPORT') delete env[key];
        for (const [filename, args] of [['Lossless.flac', ['-c:a', 'flac']], ['CBR.mp3', ['-c:a', 'libmp3lame', '-b:a', '320k']],
            ['VBR.mp3', ['-c:a', 'libmp3lame', '-q:a', '2']], ['Tagless.mp3', ['-c:a', 'libmp3lame', '-b:a', '192k', '-write_xing', '0']]] as const) {
            const file = path.join(dir, filename);
            execFileSync(pair.ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-n', '-i', wav, ...args, file],
                { env, cwd: path.dirname(pair.ffmpeg), windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024 });
            const original = fs.readFileSync(file);
            await assert.rejects(preview(), /multiple_audio_candidates/);
            const p = await preview(filename);
            assert.equal(p.audio.filename, filename); assert.equal(p.audio.bytes, original.length);
            assert.equal(p.audio.sha256, createHash('sha256').update(original).digest('hex'));
            assert.ok(p.audio.kind !== 'wav' && p.audio.decoder && /^[a-f0-9]{64}$/.test(p.audio.decoder.configurationSha256));
            assert.equal(p.audio.timelinePolicy, 'ffmpeg_emitted_pcm_frames');
            assert.equal(p.audio.sampleRate, 44100); assert.equal(p.audio.channels, 2);
            if (filename === 'Tagless.mp3') {
                assert.equal(p.audio.extentEvidence, 'original_extent_unverified'); assert.ok(p.audio.sampleFrames > frames);
            } else assert.equal(p.audio.sampleFrames, frames);
            assert.deepEqual(await verifyS3RecordingSyncV2Preview(root, recording, JSON.parse(JSON.stringify(p)), filename, directory), p);
            await assert.rejects(verifyS3RecordingSyncV2Preview(root, recording, p, 'Mix.wav', directory), /binding_mismatch/);
            assert.deepEqual(fs.readFileSync(file), original);
            assert.ok(!JSON.stringify(p).includes(root));
            console.log(`${filename}: v2 identity, ${p.audio.sampleFrames} decoded frames, ${p.audio.extentEvidence}`);
        }
        assert.deepEqual(fs.readFileSync(sidecar), old); assert.deepEqual(fs.readFileSync(wav), pcm);
        assert.equal(fs.readFileSync(recording, 'utf8'), complete);
        console.log('R6D1A real FLAC/CBR/VBR/tagless identity, explicit selection and read-only preservation: PASS (hardware NONE)');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
async function main(): Promise<void> {
    const args = process.argv.slice(2);
    assert.ok(args.length === 0 || (args.length === 2 && args[0] === '--probe'), 'Usage: s3-recording-sync-v2.js [--probe <absolute decoder directory>]');
    await test(args[1]);
}
if (require.main === module) void main().catch(error => { console.error('R6D1A sync v2 FAILED:', error); process.exitCode = 1; });
