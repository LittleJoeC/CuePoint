import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readS3GroupedRecordingPathBinding } from './s3-recording-session-resolver';
import { S3_SESSION_IDENTITY_FILENAME } from './s3-recording-session-identity';

// R6B1: candidate discovery only. An extension is a hint, never a
// validated container, decoded timeline, content identity or clock binding.
// R7C2B1: use shared grouped-path admission; no telemetry hashing here.
const MAX_ENTRIES = 4096;
const MAX_DISCOVERY_ATTEMPTS = 3;
const AUDIO_EXTENSION = /\.(wav|flac|mp3)$/i;

export type S3AudioFileKind = 'wav' | 'flac' | 'mp3';
export type S3AudioCandidate = Readonly<{
    filename: string;
    bytes: number;
    formatHint: S3AudioFileKind;
}>;
export type S3AudioDiscovery = Readonly<{
    status: 'available' | 'missing' | 'ambiguous' | 'refused';
    reason: string | null;
    candidates: readonly S3AudioCandidate[];
    // Server-side only: never serialize this path to a browser response.
    selectedPath: string | null;
    selected: S3AudioCandidate | null;
}>;

export function getS3AudioFormatHint(value: unknown): S3AudioFileKind | null {
    if (typeof value !== 'string' || /[\\/\x00-\x1f\x7f:]/.test(value)) return null;
    const match = AUDIO_EXTENSION.exec(value);
    if (!match || match.index === 0) return null;
    switch (match[1].toLowerCase()) {
        case 'wav': return 'wav';
        case 'flac': return 'flac';
        case 'mp3': return 'mp3';
        default: return null;
    }
}

function result(status: S3AudioDiscovery['status'], reason: string | null,
    candidates: readonly S3AudioCandidate[] = [], selectedPath: string | null = null,
    selected: S3AudioCandidate | null = null): S3AudioDiscovery {
    return Object.freeze({ status, reason, candidates: Object.freeze([...candidates]), selectedPath, selected });
}

function sameSnapshot(a: fs.Stats, b: fs.Stats): boolean {
    return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
        a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

// recordingPath must already have been admitted by the replay/session owner.
// A choice is an exact candidate basename, not a filesystem path. Preserve
// the current grouped-session layout; flat legacy recordings remain isolated.
// The next stage must reopen and validate the selected file independently.
export function discoverS3RecordingAudio(recordingRoot: string, recordingPath: string,
    choice?: string): S3AudioDiscovery {
    return discoverWithStat(recordingRoot, recordingPath, choice, file => fs.lstatSync(file));
}

// NAS directory metadata can change as a sidecar is created or flushed.
// Retry the entire bounded scan only for mutable directory metadata. Never
// accept a partial scan, a changed telemetry snapshot, or a replaced folder.
function discoverWithStat(recordingRoot: string, recordingPath: string,
    choice: string | undefined, statFile: (file: string) => fs.Stats): S3AudioDiscovery {
    try {
        const root = path.resolve(recordingRoot);
        const full = path.resolve(recordingPath);
        const dir = path.dirname(full);
        if (dir === root) return result('missing', 'legacy_flat_recording');
        const binding = readS3GroupedRecordingPathBinding(root, full);
        if (binding === null) {
            return result('refused', 'invalid_session_path');
        }
        let originalFolder: fs.Stats | undefined, originalTelemetry: fs.Stats | undefined;
        for (let attempt = 0; attempt < MAX_DISCOVERY_ATTEMPTS; attempt++) {
            const folder = statFile(dir);
            const telemetry = statFile(full);
            if (!folder.isDirectory() || folder.isSymbolicLink() ||
                !telemetry.isFile() || telemetry.isSymbolicLink() || telemetry.size <= 0) {
                return result('refused', 'invalid_session_or_telemetry');
            }
            if (originalFolder && (folder.dev !== originalFolder.dev || folder.ino !== originalFolder.ino ||
                folder.mode !== originalFolder.mode || !originalTelemetry || !sameSnapshot(telemetry, originalTelemetry))) {
                return result('refused', 'session_changed_during_discovery');
            }
            originalFolder ??= folder;
            originalTelemetry ??= telemetry;
            const candidates: S3AudioCandidate[] = [];
            const seen = new Set<string>();
            // Do not allocate an unbounded directory listing before checking the cap.
            const entries = fs.opendirSync(dir);
            try {
                let count = 0;
                for (let entry = entries.readSync(); entry !== null; entry = entries.readSync()) {
                    if (++count > MAX_ENTRIES) return result('refused', 'session_entry_limit');
                    if (entry.name.normalize('NFC').toLowerCase() === S3_SESSION_IDENTITY_FILENAME &&
                        entry.name !== S3_SESSION_IDENTITY_FILENAME)
                        return result('refused', 'invalid_session_path');
                    if (!AUDIO_EXTENSION.test(entry.name)) continue;
                    const formatHint = getS3AudioFormatHint(entry.name);
                    if (formatHint === null) return result('refused', 'invalid_audio_name');
                    const key = entry.name.normalize('NFC').toLowerCase();
                    if (seen.has(key)) return result('refused', 'duplicate_audio_identity');
                    seen.add(key);
                    const stat = statFile(path.join(dir, entry.name));
                    if (!entry.isFile() || !stat.isFile() || stat.isSymbolicLink() ||
                        !Number.isSafeInteger(stat.size) || stat.size <= 0) {
                        return result('refused', 'audio_not_nonempty_regular_file');
                    }
                    candidates.push(Object.freeze({ filename: entry.name, bytes: stat.size, formatHint }));
                }
            } finally { entries.closeSync(); }
            const afterFolder = statFile(dir);
            const afterTelemetry = statFile(full);
            if (!afterFolder.isDirectory() || afterFolder.isSymbolicLink() ||
                !afterTelemetry.isFile() || afterTelemetry.isSymbolicLink() ||
                folder.dev !== afterFolder.dev || folder.ino !== afterFolder.ino || folder.mode !== afterFolder.mode ||
                !sameSnapshot(telemetry, afterTelemetry)) {
                return result('refused', 'session_changed_during_discovery');
            }
            if (!sameSnapshot(folder, afterFolder)) continue;
            if (readS3GroupedRecordingPathBinding(root, full) !== binding)
                return result('refused', 'session_changed_during_discovery');
            candidates.sort((a, b) => a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0);
            if (choice !== undefined) {
                if (getS3AudioFormatHint(choice) === null) return result('refused', 'invalid_audio_selection', candidates);
                const selected = candidates.find(c => c.filename === choice);
                return selected === undefined ? result('refused', 'audio_selection_not_found', candidates) :
                    result('available', null, candidates, path.join(dir, selected.filename), selected);
            }
            if (candidates.length === 0) return result('missing', 'no_audio_in_session');
            if (candidates.length > 1) return result('ambiguous', 'multiple_audio_candidates', candidates);
            const selected = candidates[0];
            return result('available', null, candidates, path.join(dir, selected.filename), selected);
        }
        return result('refused', 'session_changed_during_discovery');
    } catch {
        return result('refused', 'session_or_audio_access_failed');
    }
}

function test(): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-audio-discovery-'));
    const name = 'StageS3-2001-02-03T04-05-06-007Z-ab0001';
    const dir = path.join(root, name);
    const recording = path.join(dir, name + '.jsonl');
    const discover = (choice?: string) => discoverS3RecordingAudio(root, recording, choice);
    const write = (filename: string) => fs.writeFileSync(path.join(dir, filename), 'not decoded');
    const remove = (filename: string) => fs.unlinkSync(path.join(dir, filename));
    try {
        fs.mkdirSync(dir);
        fs.writeFileSync(recording, '{}\n');
        fs.writeFileSync(path.join(root, 'unrelated.mp3'), 'unrelated');
        fs.mkdirSync(path.join(dir, 'artwork'));
        fs.writeFileSync(path.join(dir, 'artwork', 'nested.flac'), 'ignored');
        write('deferred.m4a'); write('deferred.ogg'); write('notes.txt');
        assert.equal(discover().status, 'missing');
        assert.equal(discoverS3RecordingAudio(root, path.join(root, name + '.jsonl')).reason, 'legacy_flat_recording');
        const filenames = ['Original mix – November.WAV', 'Lossless.FLAC', 'Small mix.Mp3'];
        const kinds: S3AudioFileKind[] = ['wav', 'flac', 'mp3'];
        for (let i = 0; i < filenames.length; i++) {
            const filename = filenames[i];
            write(filename);
            const found = discover();
            assert.equal(found.status, 'available');
            assert.deepEqual(found.selected, { filename, bytes: 11, formatHint: kinds[i] });
            assert.equal(found.selectedPath, path.join(dir, filename));
            assert.ok(Object.isFrozen(found) && Object.isFrozen(found.candidates) && Object.isFrozen(found.selected));
            remove(filename);
        }
        for (const filename of filenames) write(filename);
        const multiple = discover();
        assert.equal(multiple.status, 'ambiguous');
        assert.equal(multiple.selected, null); assert.equal(multiple.selectedPath, null);
        assert.deepEqual(multiple.candidates.map(c => c.filename), [...filenames].sort());
        for (const filename of filenames) assert.equal(discover(filename).selected?.filename, filename);
        for (const invalid of ['../unrelated.mp3', '..\\unrelated.mp3', 'C:\\mix.wav', 'x.wav:stream',
            'x.mp3\n', '.flac', 'deferred.m4a', 'deferred.ogg', 'notes.txt', '']) {
            assert.equal(discover(invalid).reason, 'invalid_audio_selection', invalid);
        }
        assert.equal(discover('lossless.flac').reason, 'audio_selection_not_found');
        assert.equal(discover('missing.mp3').reason, 'audio_selection_not_found');
        console.log('R6B1 WAV/FLAC/MP3 hints, mixed-format ambiguity, exact choice and legacy isolation: PASS');

        // Invalid supported-format entries fail closed even with an explicit
        // valid choice. Deferred extensions are not interpreted as audio.
        fs.writeFileSync(path.join(dir, 'empty.flac'), '');
        assert.equal(discover(filenames[0]).reason, 'audio_not_nonempty_regular_file');
        remove('empty.flac');
        fs.mkdirSync(path.join(dir, 'directory.mp3'));
        assert.equal(discover().reason, 'audio_not_nonempty_regular_file');
        fs.rmdirSync(path.join(dir, 'directory.mp3'));
        write('.wav'); assert.equal(discover().reason, 'invalid_audio_name'); remove('.wav');
        assert.equal(discoverS3RecordingAudio(root, path.join(dir, 'different.jsonl')).reason, 'invalid_session_path');
        assert.equal(discoverS3RecordingAudio(root, path.join(dir, 'artwork', name + '.jsonl')).reason, 'invalid_session_path');
        let linkCreated = false;
        try { fs.symlinkSync(path.join(root, 'unrelated.mp3'), path.join(dir, 'link.mp3'), 'file'); linkCreated = true; }
        catch (error) {
            if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
            console.log('R6B1 symlink fixture skipped: platform permission or support');
        }
        if (linkCreated) { assert.equal(discover().reason, 'audio_not_nonempty_regular_file'); remove('link.mp3'); }
        // Use exclusive creation to avoid overwriting the original on a
        // case-insensitive filesystem. If both names exist, reject both.
        write('collision.mp3');
        let distinct = false;
        try { fs.writeFileSync(path.join(dir, 'COLLISION.MP3'), 'other', { flag: 'wx' }); distinct = true; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        if (distinct) { assert.equal(discover().reason, 'duplicate_audio_identity'); remove('COLLISION.MP3'); }
        remove('collision.mp3');
        console.log('R6B1 invalid candidates, case collision, exact session scope and path refusal: PASS');

        // Reproduce a network share exposing a sidecar-related metadata
        // update between the initial and final directory stat calls.
        // The adapter changes only returned metadata, never real inputs.
        let folderReads = 0, telemetryReads = 0;
        const simulated = (change: (file: string, stat: fs.Stats) => void) => {
            folderReads = 0; telemetryReads = 0;
            return discoverWithStat(root, recording, filenames[0], file => {
                const stat = fs.lstatSync(file);
                if (file === dir) folderReads++;
                if (file === recording) telemetryReads++;
                change(file, stat);
                return stat;
            });
        };
        const transient = (file: string, stat: fs.Stats) => {
            if (file === dir && folderReads >= 2) { stat.mtimeMs += 1000; stat.ctimeMs += 1000; }
        };
        assert.equal(simulated(transient).selected?.filename, filenames[0]);
        assert.equal(folderReads, 4, 'retry must finish a fresh scan');
        assert.equal(simulated((file, stat) => {
            if (file === dir) stat.mtimeMs += folderReads * 1000;
        }).reason, 'session_changed_during_discovery');
        assert.equal(folderReads, MAX_DISCOVERY_ATTEMPTS * 2);
        assert.equal(simulated((file, stat) => {
            if (file === recording && telemetryReads === 2) stat.mtimeMs += 1000;
        }).reason, 'session_changed_during_discovery');
        assert.equal(folderReads, 2, 'telemetry changes must not retry');
        assert.equal(simulated((file, stat) => {
            // Windows file IDs can exceed Number.MAX_SAFE_INTEGER. Adding one
            // may round back to the original value and fail to simulate a change.
            if (file === dir && folderReads === 2) stat.ino = stat.ino === 0 ? 1 : 0;
        }).reason, 'session_changed_during_discovery');
        assert.equal(folderReads, 2, 'directory replacement must not retry');
        // Exercise the same refusal with a synthetic large Windows file ID.
        const largeId = 2 ** 54;
        assert.equal(largeId + 1, largeId);
        assert.equal(simulated((file, stat) => {
            if (file === dir) stat.ino = folderReads === 2 ? 0 : largeId;
        }).reason, 'session_changed_during_discovery');
        assert.equal(folderReads, 2, 'large directory identity change must not retry');
        assert.equal(simulated((file, stat) => {
            transient(file, stat);
            if (file === recording && telemetryReads >= 3) stat.ctimeMs += 1000;
        }).reason, 'session_changed_during_discovery');
        assert.equal(folderReads, 3, 'telemetry change between attempts must refuse');
        // A candidate added after the first scan must appear in the new scan;
        // callers of sourceGuard will reject a changed candidate set.
        try {
            const retried = simulated((file, stat) => {
                transient(file, stat);
                if (file === dir && folderReads === 2) write('Added.flac');
            });
            assert.equal(retried.status, 'available');
            assert.ok(retried.candidates.some(c => c.filename === 'Added.flac'));
        } finally { remove('Added.flac'); }
        console.log('R6G4 NAS directory metadata retry, bounded refusal, telemetry/folder identity and fresh candidates: PASS (simulated metadata)');


        // Count ALL directory entries, including non-audio files. Create
        // exactly the allowed boundary, then one entry beyond it.
        const existing = fs.readdirSync(dir).length;
        for (let i = existing; i < MAX_ENTRIES; i++) write(`cap-${i}.txt`);
        assert.equal(discover(filenames[1]).status, 'available');
        write('one-too-many.txt');
        assert.equal(discover(filenames[1]).reason, 'session_entry_limit');
        console.log('R6B1 bounded directory scan, exact entry limit and overflow refusal: PASS (hardware NONE)');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

if (require.main === module) {
    try { test(); }
    catch (error) { console.error('R6B1 audio discovery FAILED:', error); process.exitCode = 1; }
}
