import * as assert from 'node:assert/strict';
import type { S3ManagementProgressSink } from './s3-management-progress';
import { managementStage, S3ManagementCounter } from './s3-management-progress';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { S3_MAX_TELEMETRY_BYTES } from './s3-recording-capacity';
import Database from 'better-sqlite3-multiple-ciphers';
import { getS3RecordingRoot } from './s3-recording-location';
import { readS3MultiLibraryRecordingMetadata } from './s3-multi-library-recording-metadata-store';
import { extractS3RecordingActionTimeline } from './s3-recording-action-timeline';
import type { S3TrackTimelinePoint } from './s3-recording-action-timeline';
import type { S3RecordingLibraryMetadata, S3MultiLibraryRecordingMetadata } from './s3-multi-library-recording-metadata';
import { StageS3MultiLibraryManager } from './s3-multi-library-manager';
import type { S3LibraryHandle, S3LibraryTrack } from './s3-multi-library-manager';
import { acquireS3LocalLibrary, readS3LocalArtwork, readS3LocalDatabaseImage } from './s3-local-library-acquisition';
import { parseS3LiveNetworkPath } from './s3-live-library-resolver';
import { decodeS3SdDisplayPads } from './s3-sd-display-pad-decoder';
import type { S3SdDisplayTiming } from './s3-sd-display-pad-decoder';
import { s3RecordingPngCandidateAccepted } from './s3-multi-library-recording-artwork-store';
import { jpegCandidateAccepted } from './s3-library-artwork-image';
import { associateLocalBackup, canonical } from './s3-local-backup-association';
import type { DbTrack } from './s3-local-backup-association';
import { loadS3LibrarySettings } from './s3-library-settings';
import type { S3LibraryAssociation } from './s3-library-association';

// R2C1: local-backup candidate acquisition only. No persistence, live hardware,
// original artwork replacement, metadata merging or timing authorization.
// Uses the R2B4 physical audit's two distinct matching routes.
const MAX_ROWS = 100_000;
const MAX_TRACKS = 512;
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
const MAX_TELEMETRY = S3_MAX_TELEMETRY_BYTES;
const SESSION = /^StageS3-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{6}$/;
type RecordedTrack = S3RecordingLibraryMetadata['tracks'][number];
type DesktopRow = DbTrack & { album: string | null };
type Basis = 'exact_recorded_path' | 'unique_local_backup_identity';
type Desktop = { rows: DesktopRow[]; timing: (id: number) => S3SdDisplayTiming | null };
type Local = { handle: S3LibraryHandle; association: S3LibraryAssociation; databasePath: string; desktop: Desktop | null };
type Identity = Readonly<{ networkPath: string; sourceName: string; recordedRevision: string; recordedTrackId: number }>;
export type S3RecoveredArtworkCandidate = Readonly<Identity & {
    matchBasis: Basis; localTrackId: number; localArtworkId: number;
    association: S3LibraryAssociation; localDatabaseSha256: string;
    recordedDatabaseSha256: string; timingMatched: boolean;
    origin: 'embedded' | 'external-local'; mimeType: 'image/png' | 'image/jpeg';
    sha256: string; bytes: Buffer;
}>;
export type S3ArtworkRecoveryUnavailable = Readonly<{ networkPath: string; reason: string }>;
export type S3ArtworkRecoveryCandidates = Readonly<{
    provenance: 'RECOVERED_LOCAL_BACKUP_CANDIDATES_ONLY'; timingAuthorized: false;
    recordingFilename: string; metadataSha256: string; telemetrySha256: string;
    settingsRevision: string; observedTracks: number;
    candidates: readonly S3RecoveredArtworkCandidate[];
    unavailable: readonly S3ArtworkRecoveryUnavailable[];
    libraries: readonly Readonly<{ sourceName: string; status: 'ready' | 'refused'; reason: string | null }>[];
}>;
function digest(bytes: Buffer): string { return createHash('sha256').update(bytes).digest('hex'); }
function samePath(a: string, b: string): boolean { return path.relative(a, b) === ''; }
function stamp(file: string): string {
    const s = fs.lstatSync(file, { bigint: true });
    assert.ok(s.isFile() && !s.isSymbolicLink(), 'Expected a regular telemetry file');
    return [s.dev,s.ino,s.mode,s.size].join(':');
}
// Bounded full-file digest for the future recovery sidecar; no single giant string.
function telemetryDigest(file: string, expected: string): string {
    const fd = fs.openSync(file, 'r');
    try {
        const s = fs.fstatSync(fd, { bigint: true });
        const signature = () => { const a = fs.fstatSync(fd, { bigint: true }); return [a.dev,a.ino,a.mode,a.size,a.mtimeNs,a.ctimeNs].join(':'); };
        const opened=signature();
        assert.ok(s.isFile() && s.size > 0n && s.size <= BigInt(MAX_TELEMETRY));
        assert.equal(signature().split(':').slice(0,4).join(':'),expected); assert.equal(stamp(file),expected);
        const h = createHash('sha256'), b = Buffer.alloc(1024 * 1024);
        let pos = 0;
        while (pos < Number(s.size)) {
            const n = fs.readSync(fd, b, 0, Math.min(b.length, Number(s.size) - pos), pos);
            assert.ok(n > 0, 'Telemetry truncated'); h.update(b.subarray(0,n)); pos += n;
        }
        assert.equal(signature(),opened);assert.equal(stamp(file),expected);
        return h.digest('hex');
    } finally { fs.closeSync(fd); }
}
function associationMatches(a: S3LibraryAssociation, m: S3MultiLibraryRecordingMetadata, lib: S3RecordingLibraryMetadata,
    h: S3LibraryHandle, databasePath: string): boolean {
    return a.deviceToken === m.deviceToken && a.sourceName === lib.sourceName && lib.informationUuid !== null &&
        a.remoteInformationUuid === lib.informationUuid && h.scope.kind === 'local' &&
        h.scope.configurationId === a.localConfigurationId && h.informationUuid === a.localInformationUuid &&
        samePath(databasePath, a.localDatabasePath);
}
function desktopMatch(track: RecordedTrack, relativePath: string, rows: readonly DesktopRow[]): DesktopRow | null {
    const match = associateLocalBackup({ networkPath: track.networkPath, relativePath,
        title: track.title, artist: track.artist, decks: new Set<string>(), observations: 1 }, rows, new Map());
    if (match.basis !== 'unique_local_backup_identity' || !match.row) return null;
    return rows.find(r => r.id === match.row!.id) ?? null;
}
function matchEvidence(track: RecordedTrack, local: S3LibraryTrack, timing: S3SdDisplayTiming | null,
    sameUuid: boolean, exactDatabase: boolean, basis: Basis): { ok: true; timingMatched: boolean } | { ok: false; reason: string } {
    if (sameUuid && local.id !== track.sdTrackId) return { ok: false, reason: 'same_uuid_track_id_conflict' };
    if (local.title !== track.title || local.artist !== track.artist || local.album !== track.album)
        return { ok: false, reason: 'display_metadata_conflict' };
    const timingMatched = track.timingStatus === 'available' && track.timing !== null && timing !== null &&
        timing.sampleRate === track.timing.sampleRate && timing.sampleCount === track.timing.sampleCount;
    if (track.timingStatus === 'available' && !timingMatched) return { ok: false, reason: 'recorded_sample_timing_conflict_or_unavailable' };
    if ((!sameUuid || !exactDatabase || basis === 'unique_local_backup_identity') && !timingMatched)
        return { ok: false, reason: 'changed_database_without_sample_timing_evidence' };
    return { ok: true, timingMatched };
}
function openDesktop(databasePath: string, h: S3LibraryHandle, skippedRows: number, connections: Database.Database[]): Desktop {
    const image = readS3LocalDatabaseImage(databasePath);
    assert.equal(digest(image), h.sha256, 'Local database changed between snapshots');
    const db = new Database(image); connections.push(db);
    db.pragma('trusted_schema = OFF'); db.pragma('query_only = ON');
    assert.equal(db.pragma('query_only', { simple: true }), 1);
    // Refuse oversized strings before bringing the complete inventory into JS.
    const invalid = db.prepare(`SELECT 1 FROM Track WHERE typeof(filename) <> 'text' OR typeof(path) <> 'text'
        OR length(filename) > 4096 OR length(path) > 4096 OR length(title) > 4096 OR length(artist) > 4096
        OR length(album) > 4096 OR length(originDatabaseUuid) > 128 LIMIT 1`).get();
    assert.equal(invalid, undefined, 'Unsupported desktop track fields');
    const rows = db.prepare(`SELECT id, path, filename, title, artist, album, originDatabaseUuid, originTrackId,
        NULL AS artworkHash FROM Track LIMIT ${MAX_ROWS + 1}`).all() as DesktopRow[];
    assert.ok(rows.length <= MAX_ROWS && rows.length === skippedRows, 'Desktop track inventory mismatch');
    let textUnits = 0;
    for (const r of rows) {
        assert.ok(typeof r.filename === 'string' && r.filename.length > 0 && r.filename !== '.' && r.filename !== '..' &&
            !/[\\/\x00-\x1f\x7f]/.test(r.filename) && typeof r.path === 'string' && canonical(r.path) === canonical('../' + r.filename),
            'Unrecognized desktop placeholder layout');
        for (const v of [r.path, r.filename, r.title, r.artist, r.album, r.originDatabaseUuid]) {
            assert.ok(v === null || typeof v === 'string', 'Invalid desktop track fields');
            textUnits += v?.length ?? 0;
        }
        assert.ok(textUnits <= 8_000_000, 'Desktop inventory text budget');
    }
    const q = db.prepare(`SELECT CASE WHEN typeof(trackData) = 'blob' AND length(trackData) BETWEEN 1 AND 131072
        THEN trackData ELSE NULL END AS trackData FROM PerformanceData WHERE trackId = ? LIMIT 2`);
    return { rows, timing: id => { const p = q.all(id) as { trackData: Buffer | null }[];
        return p.length === 1 ? decodeS3SdDisplayPads({ trackData: p[0].trackData, quickCues: null, loops: null }).timing : null; } };
}

export function collectS3ArtworkRecoveryCandidates(recording: string, settingsFile: string, progress?:S3ManagementProgressSink): S3ArtworkRecoveryCandidates {
    assert.ok(path.isAbsolute(recording) && path.isAbsolute(settingsFile), 'Absolute input paths required');
    managementStage(progress,'verify_recording');
    const before = stamp(recording), meta = readS3MultiLibraryRecordingMetadata(recording);
    assert.ok(meta.status === 'available', meta.reason ?? 'Recording metadata unavailable');
    const m = meta.companion;
    const settings = loadS3LibrarySettings(settingsFile);
    assert.ok(settings.status === 'ready', settings.status === 'refused' ? settings.reason : 'Saved associations unavailable');
    const timeline = extractS3RecordingActionTimeline(recording, 'compact');
    assert.equal(timeline.sourceChanges.length, 1, 'Multiple or missing source identities');
    const observed = new Map<string, S3TrackTimelinePoint[]>();
    for (const e of timeline.tracks) if (e.networkPath !== null) {
        const events = observed.get(e.networkPath) ?? [];
        events.push(e); observed.set(e.networkPath, events);
        assert.ok(observed.size <= MAX_TRACKS, 'Recovery observed-track limit');
    }
    const catalog = new Map<string, { lib: S3RecordingLibraryMetadata; track: RecordedTrack }>();
    for (const lib of m.libraries) for (const track of lib.tracks) {
        assert.ok(!catalog.has(track.networkPath), 'Duplicate recorded path'); catalog.set(track.networkPath, { lib, track });
    }
    const manager = new StageS3MultiLibraryManager(), connections: Database.Database[] = [];
    const locals = new Map<string, Local>();
    const libraryReasons = new Map<string, string>();
    const candidates: S3RecoveredArtworkCandidate[] = [], unavailable: S3ArtworkRecoveryUnavailable[] = [];
    let imageBytes = 0;
    try {
        managementStage(progress,'load_artwork_libraries');
        for (const lib of m.libraries) {
            try {
                const a = settings.settings.associations.find(x => x.deviceToken === m.deviceToken && x.sourceName === lib.sourceName);
                assert.ok(a && lib.informationUuid !== null && a.remoteInformationUuid === lib.informationUuid, 'No matching recorded library association');
                const config = settings.settings.localLibraries.find(x => x.configurationId === a.localConfigurationId);
                assert.ok(config, 'Associated local configuration unavailable');
                const result = acquireS3LocalLibrary(manager, config);
                assert.ok(result.status === 'ready', result.status === 'refused' ? result.reason : undefined);
                const h = result.handle;
                assert.ok(associationMatches(a, m, lib, h, result.paths.databasePath), 'Local association identity changed');
                const index = manager.prepareTrackIndex(h);
                assert.ok(index.status === 'ready', index.status === 'refused' ? index.reason : undefined);
                const desktop = index.uniquePaths === 0 && index.ambiguousPaths === 0 && index.skippedRows > 0
                    ? openDesktop(result.paths.databasePath, h, index.skippedRows, connections) : null;
                locals.set(lib.sourceName, { handle: h, association: a, databasePath: result.paths.databasePath, desktop });
            } catch (e) { libraryReasons.set(lib.sourceName, e instanceof Error ? e.message : String(e)); }
        }
        // Same local UUID or canonical folder in two scopes is ambiguous; refuse both.
        const admitted = [...locals.entries()];
        for (const [name, l] of admitted) if (admitted.some(([other, r]) => other !== name &&
            (r.handle.informationUuid === l.handle.informationUuid || samePath(r.databasePath, l.databasePath)))) {
            locals.delete(name); libraryReasons.set(name, 'Ambiguous local library identity');
        }
        const matches=new S3ManagementCounter(progress,'match_artwork',observed.size);
        let started=0;
        for (const [networkPath, events] of observed) {
            if(started++)matches.advance();
            const reject = (reason: string) => { unavailable.push(Object.freeze({ networkPath, reason })); };
            const found = catalog.get(networkPath);
            if (!found) { reject('not_in_recorded_metadata'); continue; }
            const { lib, track } = found, parsed = parseS3LiveNetworkPath(networkPath), local = locals.get(lib.sourceName);
            if (!parsed || parsed.deviceToken !== m.deviceToken || parsed.sourceName !== lib.sourceName) { reject('recorded_path_scope_mismatch'); continue; }
            if (events.some(e => (e.title !== null && e.title !== track.title) || (e.artist !== null && e.artist !== track.artist))) { reject('telemetry_metadata_text_conflict'); continue; }
            if (!local) { reject('local_library_not_admitted'); continue; }
            const h = local.handle;
            let t: S3LibraryTrack | null, timing: S3SdDisplayTiming | null = null;
            let basis: Basis = 'exact_recorded_path';
            if (local.desktop) {
                const matched = desktopMatch(track, parsed.relativePath, local.desktop.rows);
                if (!matched) { reject('desktop_identity_refused'); continue; }
                t = manager.readTrack(h, matched.id);
                if (!t || t.path !== matched.path || t.title !== matched.title || t.artist !== matched.artist || t.album !== matched.album) { reject('desktop_snapshot_row_conflict'); continue; }
                basis = 'unique_local_backup_identity'; timing = local.desktop.timing(t.id);
            } else {
                t = manager.readTrackByPath(h, parsed.relativePath);
                if (!t || t.path !== parsed.relativePath) { reject('exact_path_missing_or_ambiguous'); continue; }
                const p = manager.readPadFields(h, parsed.relativePath);
                if (p.status === 'ready') timing = decodeS3SdDisplayPads(p.fields).timing;
            }
            const evidence = matchEvidence(track, t, timing, h.informationUuid === lib.informationUuid, h.sha256 === lib.imageSha256, basis);
            if (evidence.ok === false) { reject(evidence.reason); continue; }            const art = readS3LocalArtwork(manager, h, t.id);
            if (art.status !== 'ready') { reject('artwork_unavailable: ' + art.reason); continue; }
            if (art.artworkId !== t.artworkId || !((art.origin === 'embedded' && art.mimeType === 'image/png' && s3RecordingPngCandidateAccepted(art.bytes)) ||
                (art.origin === 'external-local' && art.mimeType === 'image/jpeg' && jpegCandidateAccepted(art.bytes)))) { reject('artwork_candidate_refused'); continue; }
            if (imageBytes + art.bytes.length > MAX_IMAGE_BYTES) { reject('recovery_image_budget'); continue; }
            imageBytes += art.bytes.length;
            candidates.push(Object.freeze({ networkPath, sourceName: lib.sourceName, recordedRevision: lib.revision, recordedTrackId: track.sdTrackId,
                matchBasis: basis, localTrackId: t.id, localArtworkId: art.artworkId, association: local.association,
                localDatabaseSha256: h.sha256, recordedDatabaseSha256: lib.imageSha256, timingMatched: evidence.timingMatched,
                origin: art.origin as 'embedded' | 'external-local', mimeType: art.mimeType, sha256: digest(art.bytes), bytes: Buffer.from(art.bytes) }));
        }
        if(started)matches.advance();
        managementStage(progress,'verify_artwork_candidates');
        for (const l of locals.values()) assert.equal(digest(readS3LocalDatabaseImage(l.databasePath)), l.handle.sha256, 'Local database changed during acquisition');
        const current = loadS3LibrarySettings(settingsFile);
        assert.ok(current.status === 'ready' && current.revision === settings.revision, 'Settings changed during acquisition');
        const telemetrySha256 = telemetryDigest(recording, before);
        const after = readS3MultiLibraryRecordingMetadata(recording);
        assert.ok(after.status === 'available' && after.metadataSha256 === meta.metadataSha256 && stamp(recording) === before, 'Recording or metadata changed');
        return Object.freeze({ provenance: 'RECOVERED_LOCAL_BACKUP_CANDIDATES_ONLY', timingAuthorized: false,
            recordingFilename: m.recordingFilename, metadataSha256: meta.metadataSha256, telemetrySha256,
            settingsRevision: settings.revision, observedTracks: observed.size,
            candidates: Object.freeze(candidates), unavailable: Object.freeze(unavailable),
            libraries: Object.freeze(m.libraries.map(l => Object.freeze({ sourceName: l.sourceName,
                status: locals.has(l.sourceName) ? 'ready' as const : 'refused' as const, reason: libraryReasons.get(l.sourceName) ?? null }))) });
    } finally { try { for (const db of connections) db.close(); } finally { manager.close(); } }
}

function selfTest(): void {
    const timing = { sampleRate: 44100, sampleCount: 441000, durationSeconds: 10 };
    const recorded: RecordedTrack = { sdTrackId: 10, networkPath: 'net://fixture/Engine Library/Music/A/test.flac',
        title: 'Test', artist: 'Artist', album: 'Album', performanceStatus: 'unique', timingStatus: 'available', timingReason: null, timing,
        cues: { status: 'missing', reason: 'field_missing', markers: null }, loops: { status: 'missing', reason: 'field_missing', markers: null } };
    const row: DesktopRow = { id: 42, path: '../test.flac', filename: 'test.flac', title: 'Test', artist: 'Artist', album: 'Album',
        originDatabaseUuid: null, originTrackId: null, artworkHash: null };
    assert.equal(desktopMatch(recorded, 'Music/A/test.flac', [row]), row);
    assert.equal(desktopMatch(recorded, 'Music/A/test.flac', [row, { ...row, id: 43, title: 'Different' }]), null);
    assert.equal(desktopMatch(recorded, 'Music/A/test.flac', [row, { ...row, id: 43, filename: 'other.flac', path: '../other.flac' }]), null);
    assert.equal(desktopMatch(recorded, 'Music/A/test.flac', [{ ...row, path: 'Music/A/test.flac' }]), null);
    console.log('R2C1 unique desktop placeholder and ambiguity refusal: PASS');
    const local: S3LibraryTrack = { id: 42, path: row.path!, title: row.title, artist: row.artist, album: row.album, artworkId: 1 };
    assert.deepEqual(matchEvidence(recorded, local, timing, false, false, 'unique_local_backup_identity'), { ok: true, timingMatched: true });
    assert.equal(matchEvidence(recorded, local, timing, true, false, 'exact_recorded_path').ok, false);
    assert.equal(matchEvidence(recorded, { ...local, album: 'Other' }, timing, false, false, 'unique_local_backup_identity').ok, false);
    assert.equal(matchEvidence(recorded, local, { ...timing, sampleCount: 441001 }, false, false, 'unique_local_backup_identity').ok, false);
    assert.equal(matchEvidence(recorded, local, null, false, false, 'unique_local_backup_identity').ok, false);
    console.log('R2C1 scoped IDs, album and sample timing evidence: PASS (hardware NONE)');
}
if (require.main === module) {
    try {
        if (process.argv.length === 2) selfTest();
        else {
            assert.equal(process.argv.length, 4, 'Usage: <session name> <absolute studio-libraries.json path>');
            const session = process.argv[2]; assert.ok(SESSION.test(session), 'Invalid session name');
            const result = collectS3ArtworkRecoveryCandidates(path.join(getS3RecordingRoot(), session, session + '.jsonl'), path.resolve(process.argv[3]));
            console.log(JSON.stringify({ ...result, candidates: result.candidates.map(({ bytes, ...c }) => ({ ...c, imageBytes: bytes.length })),
                summary: { observed: result.observedTracks, candidates: result.candidates.length, unavailable: result.unavailable.length } }, null, 2));
        }
    } catch (e) { console.error(e); process.exitCode = 1; }
}
