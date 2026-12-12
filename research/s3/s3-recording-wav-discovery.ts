import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readS3GroupedRecordingPathBinding } from './s3-recording-session-resolver';
import { S3_SESSION_IDENTITY_FILENAME } from './s3-recording-session-identity';

// F9C8B2: identify audio candidates in ONE admitted session directory.
// No waveform parsing, playback, clock promotion, or writes to recordings.
// Flat legacy recordings never search the shared recordings root for audio.
// R7C2B1: shared grouped-path admission; no telemetry hashing here.
const MAX_ENTRIES = 4096;

export type S3WavCandidate = Readonly<{ filename: string; bytes: number }>;
export type S3WavDiscovery = Readonly<{
    status: 'available' | 'missing' | 'ambiguous' | 'refused';
    reason: string | null;
    candidates: readonly S3WavCandidate[];
    // Server-side only. Do not expose absolute paths to the browser.
    selectedPath: string | null;
    selected: S3WavCandidate | null;
}>;

function result(status: S3WavDiscovery['status'], reason: string | null,
    candidates: readonly S3WavCandidate[] = [], selectedPath: string | null = null,
    selected: S3WavCandidate | null = null): S3WavDiscovery {
    return Object.freeze({ status, reason, candidates: Object.freeze([...candidates]), selectedPath, selected });
}

function wavName(value: unknown): value is string {
    return typeof value === 'string' && value.length > 4 &&
        !/[\\/\x00-\x1f\x7f:]/.test(value) && /\.wav$/i.test(value);
}

// recordingPath must be the already-admitted JSONL path, not a raw browser
// filename. A supplied choice must match a candidate's exact basename.
export function discoverS3RecordingWav(recordingRoot: string, recordingPath: string,
    choice?: string): S3WavDiscovery {
    try {
        const root = path.resolve(recordingRoot);
        const full = path.resolve(recordingPath);
        const dir = path.dirname(full);
        if (dir === root) return result('missing', 'legacy_flat_recording');
        const binding = readS3GroupedRecordingPathBinding(root, full);
        if (binding === null) {
            return result('refused', 'invalid_session_path');
        }
        const folder = fs.lstatSync(dir);
        const telemetry = fs.lstatSync(full);
        if (!folder.isDirectory() || folder.isSymbolicLink() ||
            !telemetry.isFile() || telemetry.isSymbolicLink() || telemetry.size <= 0) {
            return result('refused', 'invalid_session_or_telemetry');
        }
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        if (entries.length > MAX_ENTRIES) return result('refused', 'session_entry_limit');
        const candidates: S3WavCandidate[] = [];
        const seen = new Set<string>();
        for (const entry of entries) {
            if (entry.name.normalize('NFC').toLowerCase() === S3_SESSION_IDENTITY_FILENAME &&
                entry.name !== S3_SESSION_IDENTITY_FILENAME)
                return result('refused', 'invalid_session_path');
            if (!/\.wav$/i.test(entry.name)) continue;
            if (!wavName(entry.name)) return result('refused', 'invalid_wav_name');
            const key = entry.name.normalize('NFC').toLowerCase();
            if (seen.has(key)) return result('refused', 'duplicate_wav_identity');
            seen.add(key);
            const candidatePath = path.join(dir, entry.name);
            const stat = fs.lstatSync(candidatePath);
            if (!entry.isFile() || !stat.isFile() || stat.isSymbolicLink() ||
                !Number.isSafeInteger(stat.size) || stat.size <= 0) {
                return result('refused', 'wav_not_nonempty_regular_file');
            }
            candidates.push(Object.freeze({ filename: entry.name, bytes: stat.size }));
        }
        if (readS3GroupedRecordingPathBinding(root, full) !== binding)
            return result('refused', 'session_changed_during_discovery');
        candidates.sort((a, b) => a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0);
        if (choice !== undefined) {
            if (!wavName(choice)) return result('refused', 'invalid_wav_selection', candidates);
            const selected = candidates.find(c => c.filename === choice);
            return selected === undefined ? result('refused', 'wav_selection_not_found', candidates) :
                result('available', null, candidates, path.join(dir, selected.filename), selected);
        }
        if (candidates.length === 0) return result('missing', 'no_wav_in_session');
        if (candidates.length > 1) return result('ambiguous', 'multiple_wav_candidates', candidates);
        const selected = candidates[0];
        return result('available', null, candidates, path.join(dir, selected.filename), selected);
    } catch {
        return result('refused', 'session_or_wav_access_failed');
    }
}

function test(): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-wav-discovery-'));
    const name = 'StageS3-2001-02-03T04-05-06-007Z-ab0001';
    const dir = path.join(root, name);
    const recording = path.join(dir, name + '.jsonl');
    const discover = (choice?: string) => discoverS3RecordingWav(root, recording, choice);
    try {
        fs.mkdirSync(dir);
        fs.writeFileSync(recording, '{}\n');
        fs.writeFileSync(path.join(root, 'unrelated.wav'), 'unrelated');
        assert.equal(discover().status, 'missing');
        assert.equal(discoverS3RecordingWav(root, path.join(root, name + '.jsonl')).reason,
            'legacy_flat_recording');
        fs.mkdirSync(path.join(dir, 'artwork'));
        fs.writeFileSync(path.join(dir, 'artwork', 'nested.wav'), 'ignored');
        assert.equal(discover().status, 'missing');
        const original = 'Denon mix – November 24.WAV';
        fs.writeFileSync(path.join(dir, original), 'candidate');
        const single = discover();
        assert.equal(single.status, 'available');
        assert.equal(single.selected?.filename, original);
        assert.equal(single.selectedPath, path.join(dir, original));
        assert.ok(Object.isFrozen(single.candidates) && Object.isFrozen(single.selected));
        assert.equal(single.selected?.bytes, 9);
        fs.writeFileSync(path.join(dir, 'another.wav'), 'second');
        const multiple = discover();
        assert.equal(multiple.status, 'ambiguous');
        assert.equal(multiple.selectedPath, null);
        assert.equal(multiple.candidates.length, 2);
        assert.equal(discover('another.wav').selected?.filename, 'another.wav');
        assert.equal(discover('../unrelated.wav').status, 'refused');
        assert.equal(discover('missing.wav').status, 'refused');
        console.log('F9C8B2 arbitrary WAV names, legacy isolation and explicit selection: PASS');
        fs.unlinkSync(path.join(dir, 'another.wav'));
        fs.writeFileSync(path.join(dir, 'empty.wav'), '');
        assert.equal(discover().status, 'refused');
        fs.unlinkSync(path.join(dir, 'empty.wav'));
        fs.mkdirSync(path.join(dir, 'directory.wav'));
        assert.equal(discover().status, 'refused');
        fs.rmdirSync(path.join(dir, 'directory.wav'));
        assert.equal(discoverS3RecordingWav(root, path.join(dir, 'different.jsonl')).status, 'refused');
        assert.equal(discoverS3RecordingWav(root, path.join(root, 'artwork', name + '.jsonl')).status, 'refused');
        // Windows symlinks can require Developer Mode or elevated rights.
        // Run this control where creation is permitted; do not hide other errors.
        const link = path.join(dir, 'link.wav');
        let linkCreated = false;
        try { fs.symlinkSync(path.join(root, 'unrelated.wav'), link, 'file'); linkCreated = true; }
        catch (error) {
            if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
            console.log('F9C8B2 symbolic-link fixture skipped: platform permission or support');
        }
        if (linkCreated) { assert.equal(discover().status, 'refused'); fs.unlinkSync(link); }
        fs.unlinkSync(path.join(dir, original));
        assert.equal(discover().status, 'missing');
        console.log('F9C8B2 invalid candidates, bounded session scope and removal: PASS (hardware NONE)');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

if (require.main === module) {
    try {
        test();
        if (process.argv[2]) {
            const file = path.resolve(process.argv[2]);
            const root = process.argv[3] ?? path.dirname(path.dirname(file));
            const found = discoverS3RecordingWav(root, file, process.argv[4]);
            console.log(JSON.stringify({
                status: found.status, reason: found.reason,
                candidates: found.candidates, selected: found.selected
            }));
        }
    } catch (error) {
        console.error('F9C8B2 WAV discovery FAILED:', error);
        process.exitCode = 1;
    }
}
