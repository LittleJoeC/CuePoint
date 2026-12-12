import * as assert from 'node:assert/strict';
import type { S3ProgressSink } from './s3-processing-progress';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { discoverS3RecordingAudio } from './s3-recording-audio-discovery';
import type { S3AudioCandidate, S3AudioDiscovery } from './s3-recording-audio-discovery';
import { createS3AudioTimeline, validateS3RecordingAudio } from './s3-recording-audio-validator';
import type { S3AudioValidation } from './s3-recording-audio-validator';
import { auditS3DecodedFrames } from './s3-decoded-frame-audit';
import type { S3DecodedFrameAudit } from './s3-decoded-frame-audit';
import type { S3CompressedDecodeProbe } from './s3-compressed-audio-decode-probe';
import { resolveS3DecoderPaths } from './s3-audio-decoder-runtime';

// R6C1C: session-scoped decoded evidence, not compressed playback admission.
// 'decoded' deliberately cannot satisfy the existing 'available' format gate.
// R6C1E: require physical and decoded-frame audit evidence before returning
// decoded status. Exact content identity and browser timing remain separate.
export type S3AudioIntegrityEvidence = Readonly<Pick<S3DecodedFrameAudit,
    'frameRecords' | 'nativeSampleFormat' | 'extentEvidence' | 'flacDeclaredFrames' | 'mp3TrimmedFrames'>>;
export type S3RecordingAudioInspection = S3AudioValidation | Readonly<{
    status: 'decoded'; reason: null; filename: string;
    candidates: readonly S3AudioCandidate[];
    format: null; evidence: S3CompressedDecodeProbe; integrity: S3AudioIntegrityEvidence;
}>;

type Probe = typeof auditS3DecodedFrames;
function refuse(status: Exclude<S3AudioDiscovery['status'], 'available'>,
    reason: string, candidates: readonly S3AudioCandidate[]): S3AudioValidation {
    return Object.freeze({ status, reason, candidates, filename: null, format: null });
}
function snapshot(file: string, directory = false): string {
    const s = fs.lstatSync(file, { bigint: true });
    if (s.isSymbolicLink() || (directory ? !s.isDirectory() : !s.isFile() || s.size <= 0n))
        throw new Error('audio_inspection_invalid_input');
    return [s.dev, s.ino, s.mode, s.size, s.mtimeNs, s.ctimeNs].join(':');
}
function sameDiscovery(a: S3AudioDiscovery, b: S3AudioDiscovery): boolean {
    return b.status === 'available' && a.selectedPath === b.selectedPath &&
        a.selected?.filename === b.selected?.filename && a.candidates.length === b.candidates.length &&
        a.candidates.every((c, i) => c.filename === b.candidates[i].filename &&
            c.bytes === b.candidates[i].bytes && c.formatHint === b.candidates[i].formatHint);
}

async function inspect(root: string, recording: string, choice: string | undefined,
    decoderDirectory: string | undefined, signal: AbortSignal | undefined,
    probe: Probe, progress?: S3ProgressSink): Promise<S3RecordingAudioInspection> {
    const found = discoverS3RecordingAudio(root, recording, choice);
    const fail = (reason: string) => refuse('refused', reason, found.candidates);
    if (signal?.aborted) return fail('decode_cancelled');
    if (found.status !== 'available') return refuse(found.status,
        found.reason ?? 'audio_discovery_failed', found.candidates);
    const selected = found.selected, file = found.selectedPath;
    if (!selected || !file) return fail('audio_discovery_inconsistent');
    if (selected.formatHint === 'wav') return validateS3RecordingAudio(root, recording, choice);
    if (!decoderDirectory) return fail('compressed_decoder_unavailable');
    try {
        const dir = path.dirname(file);
        const capture = () => [snapshot(dir, true), snapshot(recording), snapshot(file)];
        const before = capture();
        if (fs.lstatSync(file, { bigint: true }).size !== BigInt(selected.bytes) ||
            !sameDiscovery(found, discoverS3RecordingAudio(root, recording, choice)))
            return fail('audio_changed_since_discovery');
        const audit = await probe(decoderDirectory, file, signal, undefined, progress);
        const decoded = audit.decoded;
        if (signal?.aborted) return fail('decode_cancelled');
        const again = discoverS3RecordingAudio(root, recording, choice);
        if (!sameDiscovery(found, again) || capture().some((s, i) => s !== before[i]))
            return fail('audio_changed_during_inspection');
        const t = createS3AudioTimeline(decoded.timeline.channels, decoded.timeline.sampleRate,
            decoded.timeline.sampleFrames);
        if (decoded.kind !== selected.formatHint || decoded.fileBytes !== selected.bytes ||
            decoded.timelinePolicy !== 'ffmpeg_emitted_pcm_frames' ||
            t.durationSeconds !== decoded.timeline.durationSeconds ||
            (decoded.kind === 'flac' && decoded.declaredFlacFrames !== null &&
                decoded.declaredFlacFrames !== t.sampleFrames) ||
            (decoded.kind === 'mp3' && decoded.declaredFlacFrames !== null))
            return fail('compressed_evidence_inconsistent');
        // Cross-check the audit summary against the selected stream. Unknown
        // original extent is evidence, not permission to infer gapless timing.
        if (!Number.isSafeInteger(audit.frameRecords) || audit.frameRecords <= 0 ||
            audit.frameRecords > 8_000_000 || audit.frameRecords > t.sampleFrames ||
            !/^(?:u8|s16|s32|s64|flt|dbl)p?$/.test(audit.nativeSampleFormat))
            return fail('compressed_integrity_inconsistent');
        if (decoded.kind === 'flac') {
            if (audit.mp3 !== null || audit.mp3TrimmedFrames !== null ||
                audit.flacDeclaredFrames !== decoded.declaredFlacFrames ||
                audit.extentEvidence !== (audit.flacDeclaredFrames === null ?
                    'original_extent_unverified' : 'declared_flac_samples_match'))
                return fail('compressed_integrity_inconsistent');
        } else {
            const mp3 = audit.mp3;
            if (!mp3 || audit.flacDeclaredFrames !== null || mp3.fileBytes !== selected.bytes ||
                mp3.sampleRate !== t.sampleRate || mp3.channels !== t.channels ||
                !Number.isSafeInteger(audit.mp3TrimmedFrames) || audit.mp3TrimmedFrames === null ||
                audit.mp3TrimmedFrames < 0 || audit.mp3TrimmedFrames > 8190 ||
                mp3.codedSampleFrames - t.sampleFrames !== audit.mp3TrimmedFrames ||
                (mp3.tag === null && audit.mp3TrimmedFrames !== 0) ||
                audit.extentEvidence !== (mp3.extentEvidence === 'declared_extent_matches' ?
                    'declared_extent_matches' : 'original_extent_unverified'))
                return fail('compressed_integrity_inconsistent');
        }
        const integrity: S3AudioIntegrityEvidence = Object.freeze({
            frameRecords: audit.frameRecords, nativeSampleFormat: audit.nativeSampleFormat,
            extentEvidence: audit.extentEvidence, flacDeclaredFrames: audit.flacDeclaredFrames,
            mp3TrimmedFrames: audit.mp3TrimmedFrames
        });
        // Copy only the expected public fields; never return server paths,
        // raw decoder stderr or an object supplied by an arbitrary caller.
        const evidence: S3CompressedDecodeProbe = Object.freeze({
            kind: decoded.kind, fileBytes: decoded.fileBytes, timeline: t,
            timelinePolicy: decoded.timelinePolicy, decoderVersion: decoded.decoderVersion,
            decoderName: decoded.decoderName, decoderConfiguration: decoded.decoderConfiguration,
            declaredFlacFrames: decoded.declaredFlacFrames
        });
        return Object.freeze({ status: 'decoded', reason: null, filename: selected.filename,
            candidates: found.candidates, format: null, evidence, integrity });
    } catch {
        return fail(signal?.aborted ? 'decode_cancelled' : 'compressed_inspection_failed');
    }
}

// Only for a previously admitted session. decoderDirectory is trusted local
// configuration (never supplied by HTTP). This does not change sync.json.
export function inspectS3RecordingAudio(root: string, recording: string,
    choice?: string, decoderDirectory?: string, signal?: AbortSignal, progress?: S3ProgressSink): Promise<S3RecordingAudioInspection> {
    return inspect(root, recording, choice, decoderDirectory, signal, auditS3DecodedFrames, progress);
}

function wav(): Buffer {
    const b = Buffer.alloc(44 + 88200 * 4);
    b.write('RIFF', 0); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8);
    b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22);
    b.writeUInt32LE(44100, 24); b.writeUInt32LE(176400, 28);
    b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34); b.write('data', 36);
    b.writeUInt32LE(b.length - 44, 40);
    for (let i = 0; i < 88200; i++) {
        b.writeInt16LE(Math.round(10000 * Math.sin(i * 2 * Math.PI * 440 / 44100)), 44 + i * 4);
        b.writeInt16LE(Math.round(9000 * Math.sin(i * 2 * Math.PI * 660 / 44100)), 46 + i * 4);
    }
    return b;
}
async function test(decoderDirectory?: string): Promise<void> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-recording-inspection-'));
    const name = 'StageS3-2000-01-01T00-00-00-000Z-a00001';
    const dir = path.join(root, name), recording = path.join(dir, name + '.jsonl');
    const original = path.join(dir, 'Original.wav'), compressed = path.join(dir, 'Mix.flac');
    try {
        fs.mkdirSync(dir); fs.writeFileSync(recording, '{}\n');
        const pcm = wav(); fs.writeFileSync(original, pcm);
        assert.deepEqual(await inspectS3RecordingAudio(root, recording), validateS3RecordingAudio(root, recording));
        fs.writeFileSync(compressed, 'fixture');
        let calls = 0;
        const fake: Probe = async (_directory, file) => {
            calls++;
            assert.equal(file, compressed);
            return { decoded: { kind: 'flac', fileBytes: 7, timeline: createS3AudioTimeline(2, 44100, 88200),
                timelinePolicy: 'ffmpeg_emitted_pcm_frames', decoderVersion: 'test', decoderName: 'flac',
                decoderConfiguration: 'fixture', declaredFlacFrames: 88200 },
                frameRecords: 20, nativeSampleFormat: 's16', extentEvidence: 'declared_flac_samples_match',
                mp3: null, flacDeclaredFrames: 88200, mp3TrimmedFrames: null };
        };
        const check = (choice?: string, probe = fake, signal?: AbortSignal) =>
            inspect(root, recording, choice, root, signal, probe);
        assert.equal((await check()).status, 'ambiguous');
        assert.equal((await check('../Mix.flac')).reason, 'invalid_audio_selection');
        assert.equal((await check('Original.wav')).status, 'available');
        assert.equal((await inspectS3RecordingAudio(root, recording, 'Mix.flac')).reason, 'compressed_decoder_unavailable');
        assert.equal(calls, 0);
        const result = await check('Mix.flac');
        assert.equal(result.status, 'decoded'); assert.equal(result.format, null);
        assert.ok(!JSON.stringify(result).includes(root));
        if (result.status !== 'decoded') throw new Error('unexpected result');
        assert.ok(Object.isFrozen(result.evidence) && Object.isFrozen(result.evidence.timeline));
        assert.equal(result.evidence.timeline.sampleFrames, 88200);
        const inconsistent = await check('Mix.flac', async (d, f) => {
            const a = await fake(d, f); return { ...a, decoded: { ...a.decoded, fileBytes: 8 } };
        });
        assert.equal(inconsistent.reason, 'compressed_evidence_inconsistent');
        assert.ok(Object.isFrozen(result.integrity));
        assert.equal(result.integrity.extentEvidence, 'declared_flac_samples_match');
        for (const override of [{ frameRecords: 0 }, { nativeSampleFormat: 'unknown' },
            { flacDeclaredFrames: 1 }, { mp3TrimmedFrames: 0 },
            { extentEvidence: 'original_extent_unverified' as const }]) {
            const invalid = await check('Mix.flac', async (d, f) => ({ ...await fake(d, f), ...override }));
            assert.equal(invalid.reason, 'compressed_integrity_inconsistent');
        }
        const unknown = await check('Mix.flac', async (d, f) => {
            const a = await fake(d, f); return { ...a, decoded: { ...a.decoded, declaredFlacFrames: null },
                flacDeclaredFrames: null, extentEvidence: 'original_extent_unverified' };
        });
        assert.equal(unknown.status, 'decoded');
        if (unknown.status !== 'decoded') throw new Error('expected decoded evidence');
        assert.equal(unknown.integrity.extentEvidence, 'original_extent_unverified');
        console.log('R6C1E mandatory integrity evidence, mismatch refusal and unknown extent preservation: PASS');
        console.log('R6C1C native WAV parity, selected compressed evidence and no playback admission: PASS');
        const changed = await check('Mix.flac', async (d, f) => {
            const r = await fake(d, f); fs.appendFileSync(f, 'x'); return r;
        });
        assert.equal(changed.reason, 'audio_changed_during_inspection');
        fs.writeFileSync(compressed, 'fixture');
        const added = await check('Mix.flac', async (d, f) => {
            const r = await fake(d, f); fs.writeFileSync(path.join(dir, 'Other.mp3'), 'other'); return r;
        });
        assert.equal(added.reason, 'audio_changed_during_inspection');
        fs.unlinkSync(path.join(dir, 'Other.mp3'));
        const abort = new AbortController();
        const cancelled = await check('Mix.flac', async (d, f) => {
            const r = await fake(d, f); abort.abort(); return r;
        }, abort.signal);
        assert.equal(cancelled.reason, 'decode_cancelled');
        assert.equal((await check('Mix.flac', async () => { throw new Error(root); })).reason, 'compressed_inspection_failed');
        assert.deepEqual(fs.readFileSync(original), pcm);
        console.log('R6C1C stale source/candidate refusal, cancellation and sanitized errors: PASS');
        if (!decoderDirectory) return;
        const pair = resolveS3DecoderPaths(decoderDirectory);
        fs.unlinkSync(compressed);
        const mp3 = path.join(dir, 'Mix.mp3');
        const env = { ...process.env };
        for (const key of Object.keys(env)) if (key.toUpperCase() === 'FFREPORT') delete env[key];
        for (const [file, args] of [[compressed, ['-c:a', 'flac']], [mp3, ['-c:a', 'libmp3lame', '-q:a', '2']]] as const) {
            execFileSync(pair.ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-n', '-i', original, ...args, file],
                { env, cwd: path.dirname(pair.ffmpeg), windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024 });
            const before = fs.readFileSync(file);
            const r = await inspectS3RecordingAudio(root, recording, path.basename(file), decoderDirectory);
            assert.equal(r.status, 'decoded', r.reason ?? '');
            if (r.status !== 'decoded') throw new Error('decode evidence missing');
            assert.equal(r.evidence.timeline.sampleFrames, 88200);
            assert.equal(r.integrity.extentEvidence, file === compressed ? 'declared_flac_samples_match' : 'declared_extent_matches');
            const cut = path.join(dir, 'Truncated' + path.extname(file));
            fs.writeFileSync(cut, before.subarray(0, before.length - 1));
            assert.equal((await inspectS3RecordingAudio(root, recording, path.basename(cut), decoderDirectory)).status, 'refused');
            fs.unlinkSync(cut);
            assert.deepEqual(fs.readFileSync(file), before);
        }
        const tagless = path.join(dir, 'Tagless.mp3');
        execFileSync(pair.ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-n', '-i', original,
            '-c:a', 'libmp3lame', '-b:a', '192k', '-write_xing', '0', tagless],
            { env, cwd: path.dirname(pair.ffmpeg), windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024 });
        const unverified = await inspectS3RecordingAudio(root, recording, 'Tagless.mp3', decoderDirectory);
        if (unverified.status !== 'decoded') throw new Error(unverified.reason ?? 'tagless decode failed');
        assert.equal(unverified.integrity.extentEvidence, 'original_extent_unverified');
        assert.equal(unverified.integrity.mp3TrimmedFrames, 0);
        assert.equal(unverified.format, null);
        console.log('R6C1E real session FLAC/MP3 integrity, truncation refusal and tagless extent: PASS (hardware NONE)');
        assert.equal((await inspectS3RecordingAudio(root, recording, undefined, decoderDirectory)).status, 'ambiguous');
        fs.copyFileSync(original, path.join(dir, 'Disguised.mp3'));
        assert.equal((await inspectS3RecordingAudio(root, recording, 'Disguised.mp3', decoderDirectory)).status, 'refused');
        assert.deepEqual(fs.readFileSync(original), pcm);
        assert.equal(fs.existsSync(path.join(dir, 'sync.json')), false);
        console.log('R6C1C real session-scoped FLAC/MP3 decode evidence and original preservation: PASS (hardware NONE)');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
if (require.main === module) {
    const args = process.argv.slice(2);
    if (args.length !== 0 && (args.length !== 2 || args[0] !== '--probe')) {
        console.error('Usage: node s3-recording-audio-inspection.js [--probe <absolute decoder directory>]');
        process.exitCode = 1;
    } else void test(args[1]).catch(error => {
        console.error('R6C1C audio inspection FAILED:', error); process.exitCode = 1;
    });
}
