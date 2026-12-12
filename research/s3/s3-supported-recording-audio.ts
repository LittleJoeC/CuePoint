import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { discoverS3RecordingAudio, getS3AudioFormatHint } from './s3-recording-audio-discovery';
import type { S3AudioCandidate, S3AudioFileKind } from './s3-recording-audio-discovery';

// R6E3B: product selection policy, not a decoder or playback admission gate.
// Research discovery intentionally retains MP3 for independent diagnostics.
// The session owner must forward the exact selected basename to every
// downstream inspection, calibration, waveform and delivery operation,
// revalidate on source/session changes, and apply a separate timing gate.
export type S3SupportedAudioKind = 'wav' | 'flac';
export function isS3SupportedAudioKind(kind: S3AudioFileKind | null): kind is S3SupportedAudioKind {
    return kind === 'wav' || kind === 'flac';
}
export type S3SupportedAudioCandidate = S3AudioCandidate & Readonly<{ formatHint: S3SupportedAudioKind }>;
export type S3SupportedAudioSelection = Readonly<{
    status: 'available' | 'missing' | 'ambiguous' | 'refused' | 'unsupported';
    reason: string | null;
    candidates: readonly S3SupportedAudioCandidate[];
    unsupportedCandidates: readonly S3AudioCandidate[];
    selected: S3SupportedAudioCandidate | null;
}>;
export const S3_UNSUPPORTED_RECORDING_AUDIO_MESSAGE =
    'MP3 recording audio is unsupported because accurate telemetry synchronization cannot be guaranteed. Provide a WAV or FLAC recording instead. Your original recording has not been modified.';

export function selectS3SupportedRecordingAudio(root: string, recording: string,
    choice?: string): S3SupportedAudioSelection {
    const found = discoverS3RecordingAudio(root, recording);
    const candidates = Object.freeze(found.candidates.filter(
        (c): c is S3SupportedAudioCandidate => isS3SupportedAudioKind(c.formatHint)));
    const unsupportedCandidates = Object.freeze(found.candidates.filter(c => !isS3SupportedAudioKind(c.formatHint)));
    const result = (status: S3SupportedAudioSelection['status'], reason: string | null,
        selected: S3SupportedAudioCandidate | null = null): S3SupportedAudioSelection =>
        Object.freeze({ status, reason, candidates, unsupportedCandidates, selected });
    // Preserve all existing filesystem, identity and session integrity refusals.
    if (found.status === 'refused') return result('refused', found.reason);
    if (choice !== undefined) {
        if (getS3AudioFormatHint(choice) === null) return result('refused', 'invalid_audio_selection');
        const selected = candidates.find(c => c.filename === choice);
        if (selected) return result('available', null, selected);
        if (unsupportedCandidates.some(c => c.filename === choice))
            return result('unsupported', 'unsupported_recording_audio_format');
        return result('refused', 'audio_selection_not_found');
    }
    if (candidates.length === 1) return result('available', null, candidates[0]);
    if (candidates.length > 1) return result('ambiguous', 'multiple_supported_audio_candidates');
    if (unsupportedCandidates.length > 0) return result('unsupported', 'unsupported_recording_audio_format');
    return result('missing', found.reason ?? 'no_audio_in_session');
}

function test(): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-supported-audio-'));
    const name = 'StageS3-2001-02-03T04-05-06-007Z-ab0001';
    const dir = path.join(root, name), recording = path.join(dir, name + '.jsonl');
    const select = (choice?: string) => selectS3SupportedRecordingAudio(root, recording, choice);
    const write = (name: string) => fs.writeFileSync(path.join(dir, name), 'fixture');
    try {
        fs.mkdirSync(dir); fs.writeFileSync(recording, '{}\n');
        assert.equal(select().status, 'missing');
        assert.equal(selectS3SupportedRecordingAudio(root, path.join(root, name+'.jsonl')).reason, 'legacy_flat_recording');
        write('Mix.MP3');
        const unsupported = select();
        assert.equal(unsupported.status, 'unsupported');
        assert.equal(unsupported.reason, 'unsupported_recording_audio_format');
        assert.equal(unsupported.selected, null);
        assert.deepEqual(unsupported.candidates, []);
        assert.deepEqual(unsupported.unsupportedCandidates.map(c => c.filename), ['Mix.MP3']);
        assert.equal(select('Mix.MP3').status, 'unsupported');
        assert.equal(discoverS3RecordingAudio(root, recording).selected?.formatHint, 'mp3');
        write('Mix.FLAC');
        const lossless = select();
        assert.equal(lossless.status, 'available');
        assert.equal(lossless.selected?.filename, 'Mix.FLAC');
        assert.equal(lossless.unsupportedCandidates.length, 1);
        assert.ok(Object.isFrozen(lossless) && Object.isFrozen(lossless.candidates) &&
            Object.isFrozen(lossless.unsupportedCandidates) && Object.isFrozen(lossless.selected));
        assert.ok(!JSON.stringify(lossless).includes(root));
        assert.equal(discoverS3RecordingAudio(root, recording, lossless.selected?.filename).selected?.formatHint, 'flac');
        assert.equal(select('Mix.MP3').status, 'unsupported');
        write('Mix.WAV');
        assert.equal(select().status, 'ambiguous');
        assert.deepEqual(select().candidates.map(c=>c.filename), ['Mix.FLAC','Mix.WAV']);
        assert.equal(select('Mix.WAV').selected?.formatHint, 'wav');
        assert.equal(select('Mix.FLAC').selected?.formatHint, 'flac');
        assert.equal(select('Mix.MP3').status, 'unsupported');
        assert.equal(select('mix.flac').reason, 'audio_selection_not_found');
        assert.equal(select('Missing.wav').reason, 'audio_selection_not_found');
        for (const invalid of ['../Mix.FLAC', 'x.wav:stream', 'Mix.MP3\n', 'x.ogg', ''])
            assert.equal(select(invalid).reason, 'invalid_audio_selection');
        fs.unlinkSync(path.join(dir,'Mix.FLAC'));
        assert.equal(select().selected?.filename,'Mix.WAV');
        console.log('R6E3B WAV/FLAC-only selection, MP3 explanation, mixed candidates, exact choice and research parity: PASS');
        fs.writeFileSync(path.join(dir,'Empty.mp3'), '');
        assert.equal(select('Mix.WAV').reason, 'audio_not_nonempty_regular_file');
        fs.unlinkSync(path.join(dir,'Empty.mp3'));
        fs.mkdirSync(path.join(dir,'Invalid.flac'));
        assert.equal(select().status, 'refused');
        fs.rmdirSync(path.join(dir,'Invalid.flac'));
        assert.equal(selectS3SupportedRecordingAudio(root, path.join(dir,'wrong.jsonl')).reason, 'invalid_session_path');
        assert.equal(fs.readFileSync(path.join(dir,'Mix.MP3'),'utf8'), 'fixture');
        assert.equal(fs.readFileSync(path.join(dir,'Mix.WAV'),'utf8'), 'fixture');
        assert.equal(fs.readFileSync(recording,'utf8'), '{}\n');
        console.log('R6E3B existing integrity refusals, no path exposure and original preservation: PASS (hardware NONE)');
    } finally { fs.rmSync(root, {recursive:true,force:true}); }
}
if (require.main === module) {
    try { test(); } catch (error) { console.error('R6E3B supported audio selection FAILED:', error); process.exitCode=1; }
}
