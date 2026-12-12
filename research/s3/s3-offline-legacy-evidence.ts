import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { scanS3ReplayRecording } from './s3-streaming-replay-reader';
import { parseS3LiveNetworkPath } from './s3-live-library-resolver';

// R11C: original-recording evidence only; never use current hardware or a
// recovered/inferred media path as the originating controller. This optional
// fallback cannot authenticate the historical contents of an Engine DJ library.
export type S3LegacyTrack = Readonly<{
    networkPath: string; sourceName: string; relativePath: string; title: string; artist: string;
}>;
export type S3LegacyDbTrack = {
    id: number; path: string | null; filename: string | null; title: string | null;
    artist: string | null; album: string | null; artworkHash: Buffer | null;
};
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function device(value: unknown): string | null {
    return typeof value === 'string' && UUID.test(value) && value !== '00000000-0000-0000-0000-000000000000'
        ? value.toLowerCase() : null;
}
export function canonicalLegacyLabel(value: string): string {
    return value.normalize('NFC').replace(/\\/g, '/').trim().toLowerCase();
}
function validLabel(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0 && value.length <= 300 && !/[\x00-\x1f\x7f]/.test(value);
}
export function collectS3LegacyEvidence(file: string): Readonly<{
    deviceToken: string | null; tracks: readonly S3LegacyTrack[]; binding: { bytes: number; sha256: string };
}> {
    let current: string | null = null, sole: string | null = null, ambiguous = false;
    let generation: number | null = null;
    const found = new Map<string, S3LegacyTrack>(), conflicts = new Set<string>();
    const scan = scanS3ReplayRecording(file, ({record: r}) => {
        if (typeof r.generation === 'number' && Number.isSafeInteger(r.generation) && r.generation >= 0 && generation !== r.generation) {
            current = null; generation = r.generation;
        }
        if (r.kind === 'connected') {
            current = device(r.deviceToken);
            if (current === null || (sole !== null && current !== sole)) ambiguous = true;
            else sole = current;
            return;
        }
        if (r.kind === 'finished' || r.kind === 'stageLinqError') { current = null; return; }
        if (r.kind !== 'trackLoaded' || !current || ambiguous || typeof r.deck !== 'string' || !/^1[ABCD]$/.test(r.deck)) return;
        if (r.deviceToken !== undefined && device(r.deviceToken) !== current) return;
        const parsed = parseS3LiveNetworkPath(r.networkPath);
        if (!parsed || parsed.deviceToken !== current || parsed.relativePath !== r.trackPath ||
            !validLabel(r.title) || !validLabel(r.artist) || typeof r.networkPath !== 'string') return;
        const key = r.networkPath;
        if (conflicts.has(key)) return;
        const old = found.get(key);
        if (old && (old.title !== r.title || old.artist !== r.artist)) {
            found.delete(key); conflicts.add(key); return;
        }
        if (!old) {
            assert.ok(found.size + conflicts.size < 4096, 'Legacy recording track identity limit');
            found.set(key, {networkPath:key, sourceName:parsed.sourceName, relativePath:parsed.relativePath, title:r.title, artist:r.artist});
        }
    });
    return { deviceToken: ambiguous ? null : sole, tracks: ambiguous ? [] : [...found.values()],
        binding: {bytes:scan.fileBytes, sha256:scan.sha256} };
}

// Preserve the historical provisional association rule, but only WITHIN one
// independently admitted library. A case-normalized collision never wins;
// the ../filename convention is compared as text, never resolved as a path.
export function matchS3LegacyTrack(track: S3LegacyTrack, rows: readonly S3LegacyDbTrack[]): Readonly<{
    row: S3LegacyDbTrack; basis: 'exact_recorded_path' | 'unique_local_backup_identity';
}> | null {
    const c = canonicalLegacyLabel;
    const labels = (r: S3LegacyDbTrack): boolean => typeof r.title === 'string' && typeof r.artist === 'string' &&
        c(r.title) === c(track.title) && c(r.artist) === c(track.artist);
    const exact = rows.filter(r => typeof r.path === 'string' && c(r.path) === c(track.relativePath));
    if (exact.length) return exact.length === 1 && labels(exact[0]) ? {row:exact[0], basis:'exact_recorded_path'} : null;
    const filename = c(path.posix.basename(track.relativePath));
    const names = rows.filter(r => typeof r.filename === 'string' && c(r.filename) === filename);
    const labelled = rows.filter(labels);
    if (names.length !== 1 || labelled.length !== 1 || names[0].id !== labelled[0].id) return null;
    const row = names[0], name = row.filename;
    if (!name || name === '.' || name === '..' || /[\\/]/.test(name) || typeof row.path !== 'string' || c(row.path) !== c('../'+name)) return null;
    return {row, basis:'unique_local_backup_identity'};
}
