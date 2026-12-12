import * as path from 'node:path';

// Pure local-backup matching shared with the historical preflight.
// Callers own library admission; these rules never authorize timing.

type RecordTrack = {
    networkPath: string;
    relativePath: string;
    artist: string;
    title: string;
    decks: Set<string>;
    observations: number;
};

type DbTrack = {
    id: number;
    path: string | null;
    filename: string | null;
    title: string | null;
    artist: string | null;
    originDatabaseUuid: string | null;
    originTrackId: number | null;
    artworkHash: Buffer | null;
};

function canonical(value: string): string {
    return value.normalize('NFC').replace(/\\/g, '/').trim().toLowerCase();
}

// A title/artist match against the local backup is useful evidence, but it
// cannot authenticate the SD's historical contents.
function sameDisplay(value: string | null, recorded: string): boolean {
    return value !== null && canonical(value) === canonical(recorded);
}

// A desktop Engine DJ backup can use Track.path as "../<filename>".
// This is only a database string convention: NEVER resolve
// it as a filesystem path and NEVER equate it to the recorded SD Music/ path.
function localPlaceholderPath(row: DbTrack): boolean {
    const filename = row.filename;
    return filename !== null && filename.length > 0 &&
        filename !== '.' && filename !== '..' &&
        !filename.includes('/') && !filename.includes('\\') &&
        row.path !== null &&
        canonical(row.path) === canonical(`../${filename}`);
}

type Association = Readonly<{
    row: DbTrack | null;
    basis: 'exact_recorded_path' | 'unique_local_backup_identity' | 'refused';
    reason: string;
}>;

function associateLocalBackup(track: RecordTrack, rows: readonly DbTrack[],
    byPath: ReadonlyMap<string, readonly DbTrack[]>): Association {
    const exact = byPath.get(canonical(track.relativePath)) ?? [];
    if (exact.length > 1) {
        return { row: null, basis: 'refused', reason: 'ambiguous exact paths' };
    }
    if (exact.length === 1) {
        const row = exact[0];
        return sameDisplay(row.title, track.title) &&
            sameDisplay(row.artist, track.artist)
            ? { row, basis: 'exact_recorded_path', reason: 'exact path and labels' }
            : { row: null, basis: 'refused', reason: 'exact path labels disagree' };
    }
    // The backup's ../basename strings do NOT identify the directory on SD.
    // Admit a provisional local-only reference only when EACH independent
    // key is unique across the ENTIRE local Track table and points to one row.
    const recordedFilename = canonical(path.posix.basename(track.relativePath));
    const sameFilename = rows.filter(row =>
        row.filename !== null &&
        canonical(row.filename) === recordedFilename);
    const sameLabels = rows.filter(row =>
        sameDisplay(row.title, track.title) &&
        sameDisplay(row.artist, track.artist));
    if (sameFilename.length !== 1 || sameLabels.length !== 1 ||
        sameFilename[0].id !== sameLabels[0].id ||
        !localPlaceholderPath(sameFilename[0])) {
        return {
            row: null, basis: 'refused',
            reason: `local filename matches=${sameFilename.length}; ` +
                `artist/title matches=${sameLabels.length}; ` +
                'same row and recognized local path placeholder required'
        };
    }
    return {
        row: sameFilename[0], basis: 'unique_local_backup_identity',
        reason: 'unique filename and artist/title; local placeholder path only'
    };
}

export { associateLocalBackup, canonical, sameDisplay };
export type { DbTrack, RecordTrack };
