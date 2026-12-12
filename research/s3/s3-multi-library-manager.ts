import * as assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3-multiple-ciphers';
import { buildS3CachedTrackSnapshot, type S3CachedTrackSnapshot } from './s3-cached-track-snapshot';

// S3-F10B1A: independent in-memory library snapshot registry.
// Source acquisition, local-folder configuration, remote/local association,
// artwork decoding and synchronization authorization are deliberately separate.
const MIB = 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUIRED = {
    Information: ['id', 'uuid'],
    Track: ['id', 'path', 'filename', 'title', 'artist', 'album', 'albumArtId',
        'originDatabaseUuid', 'originTrackId', 'length', 'bpmAnalyzed'],
    PerformanceData: ['trackId', 'trackData', 'beatData', 'quickCues', 'loops'],
    AlbumArt: ['id', 'hash', 'albumArt']
} as const;

export type S3LibraryScope = Readonly<
    { kind: 'local'; configurationId: string } |
    { kind: 'remote'; sessionId: string; deviceToken: string; sourceName: string }
>;
export type S3LibraryHandle = Readonly<{
    scope: S3LibraryScope;
    revision: string;
    informationUuid: string | null;
    sha256: string;
    imageBytes: number;
    // Neither the hash nor Information.uuid grants cross-library identity.
    timingAuthorized: false;
}>;
export type S3LibraryAdmission = Readonly<
    { status: 'ready'; handle: S3LibraryHandle } |
    { status: 'refused'; reason: string }
>;
export type S3LibraryTrack = Readonly<{
    id: number; path: string; title: string | null; artist: string | null;
    album: string | null; artworkId: number | null;
}>;
// F10C4A: saved-pad fields from the selected revision only. Invalid non-null
// values use a numeric sentinel so the existing decoder refuses the field
// instead of mistaking an oversized/malformed value for missing metadata.
const MAX_PAD_FIELD_BYTES = 128 * 1024;
type S3PadField = Buffer | null | 0;
export type S3LibraryPadFields = Readonly<
    { status: 'ready'; track: S3LibraryTrack; fields: Readonly<{
        trackData: S3PadField; quickCues: S3PadField; loops: S3PadField
    }>; timingAuthorized: false } |
    { status: 'missing'; track: S3LibraryTrack; timingAuthorized: false } |
    { status: 'refused'; reason: string; timingAuthorized: false }
>;

// F10B1D2A: descriptors and bounded embedded image candidates only.
// These results do not certify complete image decoding or authorize timing.
const MAX_ARTWORK_BYTES = 2 * MIB;
const MAX_ARTWORK_DIMENSION = 4096;
export type S3LibraryArtwork = Readonly<
    { status: 'embedded'; artworkId: number; mimeType: 'image/png'; bytes: Buffer } |
    { status: 'external'; artworkId: number; mimeType: 'image/jpeg'; filename: string } |
    { status: 'unavailable'; reason: string }
>;
// F10B3B4A: one current revision's referenced external artwork only.
// Repeated references to the exact same filename are coalesced within that
// library, never across libraries. Case collisions cannot be installed safely
// on Windows, so refuse the manifest instead of selecting a winner.
export type S3ExternalArtworkReference = Readonly<{
    trackId: number; artworkId: number; filename: string
}>;
export type S3ExternalArtworkManifest = Readonly<
    { status: 'ready'; files: readonly S3ExternalArtworkReference[];
      embeddedReferences: number; unavailableReferences: number } |
    { status: 'refused'; reason: string }
>;
function pngHeaderAccepted(bytes: Buffer): boolean {
    if (bytes.length < 45 || bytes.length > MAX_ARTWORK_BYTES ||
        !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
        bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') return false;
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    return width > 0 && height > 0 && width <= MAX_ARTWORK_DIMENSION && height <= MAX_ARTWORK_DIMENSION;
}
export type S3LibraryLimits = Readonly<{
    maxLibraries: number; maxImageBytes: number; maxTotalImageBytes: number;
}>;
const DEFAULT_LIMITS: S3LibraryLimits = {
    maxLibraries: 24, maxImageBytes: 128 * MIB, maxTotalImageBytes: 256 * MIB
};

// F10B1D1: bounded per-revision index. No global or cross-library keys.
const MAX_INDEX_ROWS = 100_000;
const MAX_INDEX_PATH_UNITS = 8_000_000;
type PathIndex = Map<string, { id: number; path: string } | null>;
export type S3TrackIndexResult = Readonly<
    { status: 'ready'; uniquePaths: number; ambiguousPaths: number; skippedRows: number } |
    { status: 'refused'; reason: string }
>;
// F10D2A: an immutable, bounded enumeration of one prepared exact-path index.
// Counts refer to index groups, not all SQL rows. No lookup fallback or SQL.
export type S3IndexedTrackPaths = Readonly<
    { status: 'ready'; paths: readonly string[]; excludedIndexPaths: number; skippedRows: number } |
    { status: 'refused'; reason: string }
>;
const MAX_RECORDING_INDEX_PATHS = 50_000;
type Entry = {
    handle: S3LibraryHandle; db: Database.Database;
    pathIndex?: PathIndex; indexResult?: S3TrackIndexResult
};

// Normalization is only for collision detection, NOT a matching fallback.
// Backslashes are considered for collisions but cannot satisfy an exact lookup.
function collisionKey(value: unknown): string | null {
    if (typeof value !== 'string' || value.length === 0 || value.length > 4096 ||
        /[\x00-\x1f\x7f]/.test(value)) return null;
    const parts = value.replace(/\\/g, '/').split('/');
    if (parts.length < 2 || parts[0].toLowerCase() !== 'music' ||
        parts.some(p => p === '' || p === '.' || p === '..')) return null;
    return parts.join('/').normalize('NFC').toLowerCase().normalize('NFC');
}
function scopeKey(scope: S3LibraryScope): string {
    if (scope.kind === 'local') {
        assert.ok(UUID.test(scope.configurationId), 'Invalid configuration ID');
        return JSON.stringify(['local', scope.configurationId.toLowerCase()]);
    }
    assert.equal(scope.kind, 'remote');
    assert.ok(UUID.test(scope.sessionId) && UUID.test(scope.deviceToken), 'Invalid session or device ID');
    const name = scope.sourceName;
    assert.ok(typeof name === 'string' && name.length > 0 && name.length <= 128 &&
        name.trim() === name && name !== '.' && name !== '..' &&
        !/[\\/\x00-\x1f\x7f]/.test(name), 'Invalid source name');
    // Exact source names are supplied by the inventory layer. That layer must
    // refuse ambiguous normalized names before acquiring any snapshots.
    return JSON.stringify(['remote', scope.sessionId.toLowerCase(), scope.deviceToken.toLowerCase(), name]);
}
function checkImage(image: Buffer, maxBytes: number): void {
    assert.ok(Buffer.isBuffer(image) && image.length >= 512 && image.length <= maxBytes,
        'Database image outside configured bounds');
    assert.equal(image.subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
    const encoded = image.readUInt16BE(16);
    const pageSize = encoded === 1 ? 65536 : encoded;
    assert.ok(pageSize >= 512 && pageSize <= 65536 && (pageSize & (pageSize - 1)) === 0);
    assert.equal(image[18], 1, 'WAL or unsupported write format');
    assert.equal(image[19], 1, 'WAL or unsupported read format');
    assert.equal(image.readUInt32BE(24), image.readUInt32BE(92), 'Page count not authoritative');
    assert.ok(image.readUInt32BE(28) > 0);
    assert.equal(image.readUInt32BE(28) * pageSize, image.length, 'Database size mismatch');
}
function inspect(db: Database.Database): string | null {
    db.pragma('temp_store = MEMORY');
    db.pragma('trusted_schema = OFF');
    db.pragma('query_only = ON');
    assert.equal(db.pragma('query_only', { simple: true }), 1);
    const result = db.prepare('PRAGMA quick_check(1)').get() as { quick_check: string } | undefined;
    assert.equal(result?.quick_check, 'ok', 'Database quick_check failed');
    for (const [table, required] of Object.entries(REQUIRED)) {
        const schema = db.prepare("SELECT type FROM sqlite_master WHERE name = ?").all(table) as { type: string }[];
        assert.ok(schema.length === 1 && schema[0].type === 'table', `Missing table ${table}`);
        const columns = db.prepare(`PRAGMA table_info('${table}')`).all() as { name: string; pk: number }[];
        assert.ok(required.every(name => columns.some(c => c.name === name)), `Missing ${table} columns`);
        const primary = columns.filter(c => c.pk > 0);
        assert.ok(primary.length === 1 && primary[0].name === (table === 'PerformanceData' ? 'trackId' : 'id'),
            `Unexpected ${table} primary key`);
    }
    const identities = db.prepare('SELECT uuid FROM Information LIMIT 2').all() as { uuid: unknown }[];
    const candidate = identities.length === 1 ? identities[0].uuid : null;
    return typeof candidate === 'string' && UUID.test(candidate) ? candidate.toLowerCase() : null;
}
// Shared read-only validation for the bounded historical local-backup adapter.
export { checkImage as validateS3LibraryImage, inspect as inspectS3LibraryDatabase };
function nullableText(value: unknown): value is string | null {
    return value === null || (typeof value === 'string' && value.length <= 4096);
}
function validId(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export class StageS3MultiLibraryManager {
    private readonly entries = new Map<string, Entry>();
    private readonly limits: S3LibraryLimits;
    private closed = false;
    public constructor(limits: S3LibraryLimits = DEFAULT_LIMITS) {
        assert.ok(Object.values(limits).every(v => Number.isSafeInteger(v) && v > 0), 'Invalid library limits');
        this.limits = { ...limits };
    }
    public get imageBytes(): number {
        return [...this.entries.values()].reduce((n, e) => n + e.handle.imageBytes, 0);
    }
    public list(): readonly S3LibraryHandle[] {
        return [...this.entries.values()].map(e => e.handle);
    }
    private invalidate(key: string): void {
        const old = this.entries.get(key);
        if (!old) return;
        this.entries.delete(key);
        old.db.close();
    }
    // Acquisition is the caller's responsibility. A ready handle certifies
    // SQLite admission only, not freshness, mounted identity or timing trust.
    // Replacement always invalidates the old handle, even if the new image fails.
    public admit(scope: S3LibraryScope, image: Buffer): S3LibraryAdmission {
        let db: Database.Database | null = null;
        try {
            assert.ok(!this.closed, 'Manager closed');
            const key = scopeKey(scope);
            this.invalidate(key);
            checkImage(image, this.limits.maxImageBytes);
            assert.ok(this.entries.size < this.limits.maxLibraries, 'Library count limit');
            assert.ok(this.imageBytes + image.length <= this.limits.maxTotalImageBytes, 'Aggregate image budget');
            // Independent SQLite connection and owned buffer even for identical images.
            const owned = Buffer.from(image);
            const sha256 = createHash('sha256').update(owned).digest('hex');
            db = new Database(owned);
            const informationUuid = inspect(db);
            const handle: S3LibraryHandle = Object.freeze({
                scope: Object.freeze({ ...scope }), revision: randomUUID(), informationUuid,
                sha256, imageBytes: owned.length, timingAuthorized: false as const
            });
            this.entries.set(key, { handle, db });
            db = null;
            return { status: 'ready', handle };
        } catch (error) {
            if (db !== null) db.close();
            return { status: 'refused', reason: error instanceof Error ? error.message : String(error) };
        }
    }
    private entry(handle: S3LibraryHandle): Entry | null {
        if (this.closed) return null;
        const entry = this.entries.get(scopeKey(handle.scope));
        return entry?.handle === handle ? entry : null;
    }
    // There is deliberately no global track lookup, and no filename/title fallback.
    public readTrack(handle: S3LibraryHandle, id: number): S3LibraryTrack | null {
        const entry = this.entry(handle);
        if (!entry || !validId(id)) return null;
        const rows = entry.db.prepare(`SELECT id, path, title, artist, album, albumArtId AS artworkId
            FROM Track WHERE id = ? LIMIT 2`).all(id) as S3LibraryTrack[];
        if (rows.length !== 1) return null;
        const row = rows[0];
        if (row.id !== id || typeof row.path !== 'string' || row.path.length === 0 || row.path.length > 4096 ||
            !nullableText(row.title) || !nullableText(row.artist) || !nullableText(row.album) ||
            !(row.artworkId === null || validId(row.artworkId))) return null;
        return Object.freeze({ ...row });
    }
    // Prepare at startup, outside the telemetry callback. The immutable database
    // revision owns its index; removing/replacing it releases the index as well.
    public prepareTrackIndex(handle: S3LibraryHandle): S3TrackIndexResult {
        const entry = this.entry(handle);
        if (!entry) return { status: 'refused', reason: 'Stale library handle' };
        if (entry.indexResult) return entry.indexResult;
        try {
            const index: PathIndex = new Map();
            let count = 0, skippedRows = 0, units = 0;
            // Bound returned strings before transferring them from SQLite.
            const statement = entry.db.prepare(`SELECT id,
                CASE WHEN typeof(path) = 'text' AND length(path) <= 4096 THEN path ELSE NULL END AS path
                FROM Track LIMIT ${MAX_INDEX_ROWS + 1}`);
            for (const raw of statement.iterate() as Iterable<{ id: unknown; path: unknown }>) {
                assert.ok(++count <= MAX_INDEX_ROWS, 'Track index row limit');
                const key = collisionKey(raw.path);
                if (key === null) { skippedRows++; continue; }
                const rawPath = raw.path as string;
                units += key.length + rawPath.length;
                assert.ok(units <= MAX_INDEX_PATH_UNITS, 'Track index memory budget');
                // An invalid ID or a second row poisons the entire collision group.
                if (index.has(key) || !validId(raw.id)) { index.set(key, null); continue; }
                index.set(key, { id: raw.id, path: rawPath });
            }
            let uniquePaths = 0, ambiguousPaths = 0;
            for (const item of index.values()) {
                if (item === null) ambiguousPaths++; else uniquePaths++;
            }
            entry.pathIndex = index;
            entry.indexResult = Object.freeze({ status: 'ready', uniquePaths, ambiguousPaths, skippedRows });
        } catch (error) {
            entry.indexResult = Object.freeze({ status: 'refused', reason: error instanceof Error ? error.message : String(error) });
        }
        return entry.indexResult;
    }
    // Recording acquisition enumerates candidates from the SAME collision-aware
    // index. Only exact spelling can be emitted. Never return a truncated list;
    // a caller can enforce a remaining aggregate budget across libraries.
    public listIndexedTrackPaths(handle: S3LibraryHandle, maxPaths: number): S3IndexedTrackPaths {
        try {
            if (!Number.isSafeInteger(maxPaths) || maxPaths < 0 || maxPaths > MAX_RECORDING_INDEX_PATHS)
                return { status: 'refused', reason: 'Invalid recording path budget' };
            const entry = this.entry(handle);
            if (!entry?.pathIndex || entry.indexResult?.status !== 'ready')
                return { status: 'refused', reason: 'No current prepared track index' };
            const paths: string[] = [];
            let excludedIndexPaths = 0;
            for (const item of entry.pathIndex.values()) {
                if (item === null || !item.path.startsWith('Music/') || item.path.includes('\\')) {
                    excludedIndexPaths++; continue;
                }
                if (paths.length >= maxPaths) return { status: 'refused', reason: 'Recording track path budget exceeded' };
                paths.push(item.path);
            }
            return Object.freeze({ status: 'ready', paths: Object.freeze(paths), excludedIndexPaths,
                skippedRows: entry.indexResult.skippedRows });
        } catch { return { status: 'refused', reason: 'Recording path inventory unavailable' }; }
    }
    // Only an exact full relative Music/... path in the selected revision can
    // resolve. No URI decoding, HTML entity decoding, case or filename fallback.
    public readTrackByPath(handle: S3LibraryHandle, relativePath: string): S3LibraryTrack | null {
        const entry = this.entry(handle);
        if (!entry?.pathIndex || typeof relativePath !== 'string' ||
            !relativePath.startsWith('Music/') || relativePath.includes('\\')) return null;
        const key = collisionKey(relativePath);
        if (key === null) return null;
        const match = entry.pathIndex.get(key);
        if (!match || match.path !== relativePath) return null;
        const track = this.readTrack(handle, match.id);
        return track?.path === relativePath ? track : null;
    }
    // F10C4A: the caller must supply an exact indexed path in a current
    // library. No raw row-ID lookup, local fallback, beatData or writes.
    // Bound each BLOB in SQLite before moving it into JavaScript memory.
    public readPadFields(handle: S3LibraryHandle, relativePath: string): S3LibraryPadFields {
        const refused = (reason: string): S3LibraryPadFields => ({ status: 'refused', reason, timingAuthorized: false });
        try {
            const entry = this.entry(handle);
            if (!entry) return refused('Stale library handle');
            const track = this.readTrackByPath(handle, relativePath);
            if (!track) return refused('No exact indexed track');
            const rows = entry.db.prepare(`SELECT trackId,
                CASE WHEN trackData IS NULL THEN NULL
                     WHEN typeof(trackData) = 'blob' AND length(trackData) BETWEEN 1 AND ${MAX_PAD_FIELD_BYTES}
                     THEN trackData ELSE 0 END AS trackData,
                CASE WHEN quickCues IS NULL THEN NULL
                     WHEN typeof(quickCues) = 'blob' AND length(quickCues) BETWEEN 1 AND ${MAX_PAD_FIELD_BYTES}
                     THEN quickCues ELSE 0 END AS quickCues,
                CASE WHEN loops IS NULL THEN NULL
                     WHEN typeof(loops) = 'blob' AND length(loops) BETWEEN 1 AND ${MAX_PAD_FIELD_BYTES}
                     THEN loops ELSE 0 END AS loops
                FROM PerformanceData WHERE trackId = ? LIMIT 2`).all(track.id) as {
                    trackId: unknown; trackData: unknown; quickCues: unknown; loops: unknown
                }[];
            if (rows.length === 0) return { status: 'missing', track, timingAuthorized: false };
            if (rows.length !== 1 || rows[0].trackId !== track.id) return refused('Ambiguous performance row');
            const own = (value: unknown): S3PadField => value === null ? null :
                Buffer.isBuffer(value) && value.length > 0 && value.length <= MAX_PAD_FIELD_BYTES ? Buffer.from(value) : 0;
            const row = rows[0];
            return Object.freeze({ status: 'ready', track, fields: Object.freeze({
                trackData: own(row.trackData), quickCues: own(row.quickCues), loops: own(row.loops)
            }), timingAuthorized: false as const });
        } catch { return refused('Saved-pad query failed'); }
    }
    // F10C4C1: bounded timing evidence from one exact indexed track.
    // Decoding stored timing does not establish live synchronization trust.
    public readTimingSnapshot(
        handle: S3LibraryHandle,
        relativePath: string
    ): Readonly<
        {
            status: 'ready';
            track: S3LibraryTrack;
            snapshot: S3CachedTrackSnapshot;
            beatDataSha256: string;
            timingAuthorized: false;
        } |
        {
            status: 'refused';
            reason: string;
            timingAuthorized: false;
        }
    > {
        const refused = (reason: string) => ({
            status: 'refused' as const,
            reason,
            timingAuthorized: false as const
        });

        try {
            const entry = this.entry(handle);
            if (!entry) return refused('Stale library handle');

            const track = this.readTrackByPath(handle, relativePath);
            if (!track) return refused('No exact indexed track');

            const rows = entry.db.prepare(`
                SELECT t.id, t.path,
                    CASE WHEN typeof(t.filename) = 'text'
                        AND length(t.filename) <= 4096
                        THEN t.filename ELSE NULL END AS filename,
                    CASE WHEN typeof(t.originDatabaseUuid) = 'text'
                        AND length(t.originDatabaseUuid) <= 128
                        THEN t.originDatabaseUuid ELSE NULL END
                        AS originDatabaseUuid,
                    t.originTrackId, t.length, t.bpmAnalyzed,
                    CASE WHEN typeof(p.trackData) = 'blob'
                        AND length(p.trackData) BETWEEN 1 AND ${MAX_PAD_FIELD_BYTES}
                        THEN p.trackData ELSE NULL END AS trackData,
                    CASE WHEN typeof(p.beatData) = 'blob'
                        AND length(p.beatData) BETWEEN 1 AND ${MAX_PAD_FIELD_BYTES}
                        THEN p.beatData ELSE NULL END AS beatData,
                    CASE WHEN typeof(p.quickCues) = 'blob'
                        AND length(p.quickCues) BETWEEN 1 AND ${MAX_PAD_FIELD_BYTES}
                        THEN p.quickCues ELSE NULL END AS quickCues,
                    CASE WHEN typeof(p.loops) = 'blob'
                        AND length(p.loops) BETWEEN 1 AND ${MAX_PAD_FIELD_BYTES}
                        THEN p.loops ELSE NULL END AS loops
                FROM Track AS t
                INNER JOIN PerformanceData AS p
                    ON p.trackId = t.id
                WHERE t.id = ?
                LIMIT 2
            `).all(track.id) as (
                Omit<Parameters<typeof buildS3CachedTrackSnapshot>[0],
                    'title' | 'artist'> & { path: string }
            )[];

            if (rows.length !== 1)
                return refused('Missing or ambiguous timing row');

            const row = rows[0];

            if (row.id !== track.id || row.path !== relativePath)
                return refused('Timing row identity mismatch');

            if (typeof row.originDatabaseUuid !== 'string' ||
                !UUID.test(row.originDatabaseUuid) ||
                !Number.isSafeInteger(row.originTrackId) ||
                row.originTrackId === null ||
                row.originTrackId < 0)
                return refused('Invalid track origin identity');

            if ((row.length !== null &&
                    !Number.isFinite(row.length)) ||
                (row.bpmAnalyzed !== null &&
                    !Number.isFinite(row.bpmAnalyzed)))
                return refused('Invalid numeric timing metadata');

            if (!Buffer.isBuffer(row.beatData))
                return refused('Missing or invalid beatData');

            const snapshot = buildS3CachedTrackSnapshot({
                ...row,
                title: track.title,
                artist: track.artist
            });

            return Object.freeze({
                status: 'ready' as const,
                track,
                snapshot,
                beatDataSha256: createHash('sha256')
                    .update(row.beatData).digest('hex'),
                timingAuthorized: false as const
            });
        } catch (error) {
            return refused(error instanceof Error
                ? error.message : String(error));
        }
    }

    // Only the admitted revision's own Track -> AlbumArt relation is used.
    // No external path or raw artwork ID can be supplied by the caller.
    // A present but unsupported payload fails closed rather than guessing a hash.
    public readArtwork(handle: S3LibraryHandle, trackId: number): S3LibraryArtwork {
        const unavailable = (reason: string): S3LibraryArtwork => ({ status: 'unavailable', reason });
        const entry = this.entry(handle);
        if (!entry) return unavailable('Stale library handle');
        try {
            const track = this.readTrack(handle, trackId);
            if (!track || track.artworkId === null) return unavailable('No track artwork reference');
            const artworkId = track.artworkId;
            // Bound BLOBs in SQL before copying them out of SQLite.
            const row = entry.db.prepare(`SELECT typeof(albumArt) AS payloadType,
                length(albumArt) AS payloadLength,
                CASE WHEN typeof(albumArt) = 'blob' AND length(albumArt) BETWEEN 1 AND ${MAX_ARTWORK_BYTES}
                     THEN albumArt ELSE NULL END AS payload,
                CASE WHEN typeof(hash) = 'blob' AND length(hash) = 20 THEN hash ELSE NULL END AS binaryHash
                FROM AlbumArt WHERE id = ?`).get(artworkId) as {
                    payloadType: string; payloadLength: number | null; payload: unknown; binaryHash: unknown
                } | undefined;
            if (!row) return unavailable('Missing AlbumArt row');
            if (row.payloadType !== 'null' && !(row.payloadType === 'blob' && row.payloadLength === 0)) {
                if (!Buffer.isBuffer(row.payload) || !pngHeaderAccepted(row.payload))
                    return unavailable('Unsupported, oversized or malformed embedded image header');
                return { status: 'embedded', artworkId, mimeType: 'image/png', bytes: Buffer.from(row.payload) };
            }
            if (!Buffer.isBuffer(row.binaryHash) || row.binaryHash.length !== 20)
                return unavailable('No supported external artwork hash');
            const filename = `${row.binaryHash.toString('base64url')}.jpg`;
            if (!/^[A-Za-z0-9_-]{27}\.jpg$/.test(filename)) return unavailable('Invalid artwork filename');
            return { status: 'external', artworkId, mimeType: 'image/jpeg', filename };
        } catch {
            return unavailable('Artwork query failed');
        }
    }
    // Called only by setup/maintenance, not on a dashboard polling callback.
    public listExternalArtwork(handle: S3LibraryHandle): S3ExternalArtworkManifest {
        try {
            const entry = this.entry(handle);
            assert.ok(entry, 'Stale library handle');
            const files = new Map<string, S3ExternalArtworkReference>();
            const names = new Map<string, string>();
            const seen = new Set<number>();
            let embeddedReferences = 0, unavailableReferences = 0;
            // Bound the row scan and returned values, including malformed IDs.
            // Materialize bounded scalar rows before nested readArtwork queries;
            // do not issue another statement while a native iterator is active.
            const rows = entry.db.prepare(`SELECT CASE WHEN typeof(id) = 'integer' THEN id ELSE 0 END AS id,
                CASE WHEN typeof(albumArtId) = 'integer' THEN albumArtId ELSE 0 END AS artworkId
                FROM Track WHERE albumArtId IS NOT NULL ORDER BY id LIMIT ${MAX_INDEX_ROWS + 1}`)
                .all() as { id: unknown; artworkId: unknown }[];
            assert.ok(rows.length <= MAX_INDEX_ROWS, 'Artwork reference row limit');
            for (const row of rows) {
                if (!validId(row.id) || !validId(row.artworkId)) { unavailableReferences++; continue; }
                if (seen.has(row.artworkId)) continue;
                const track = this.readTrack(handle, row.id);
                if (!track || track.artworkId !== row.artworkId) { unavailableReferences++; continue; }
                seen.add(row.artworkId);
                const art = this.readArtwork(handle, row.id);
                if (art.status === 'unavailable') { unavailableReferences++; continue; }
                if (art.status === 'embedded') { embeddedReferences++; continue; }
                const key = art.filename.toLowerCase();
                assert.ok(!names.has(key) || names.get(key) === art.filename, 'Case-colliding artwork filenames');
                names.set(key, art.filename);
                if (!files.has(art.filename)) {
                    assert.ok(files.size < 10_000, 'External artwork file limit');
                    files.set(art.filename, Object.freeze({ trackId: row.id, artworkId: art.artworkId, filename: art.filename }));
                }
            }
            return Object.freeze({ status: 'ready', files: Object.freeze([...files.values()]),
                embeddedReferences, unavailableReferences });
        } catch (error) {
            return { status: 'refused', reason: error instanceof Error ? error.message : String(error) };
        }
    }
    public remove(handle: S3LibraryHandle): boolean {
        if (!this.entry(handle)) return false;
        this.invalidate(scopeKey(handle.scope));
        return true;
    }
    public close(): void {
        if (this.closed) return;
        this.closed = true;
        for (const key of [...this.entries.keys()]) this.invalidate(key);
    }
}

function fixture(title: string, extraPaths: readonly string[] = [],
    artworkHash: Buffer | string | null = Buffer.alloc(20, 7), artworkPayload: Buffer | null = null): Buffer {
    const db = new Database(':memory:');
    try {
        db.exec(`CREATE TABLE Information(id INTEGER PRIMARY KEY, uuid TEXT);
            CREATE TABLE Track(id INTEGER PRIMARY KEY, path TEXT, filename TEXT, title TEXT,
                artist TEXT, album TEXT, albumArtId INTEGER, originDatabaseUuid TEXT,
                originTrackId INTEGER, length REAL, bpmAnalyzed REAL);
            CREATE TABLE PerformanceData(trackId INTEGER PRIMARY KEY, trackData BLOB,
                beatData BLOB, quickCues BLOB, loops BLOB);
            CREATE TABLE AlbumArt(id INTEGER PRIMARY KEY, hash BLOB, albumArt BLOB);`);
        const sameUuid = '11111111-1111-4111-8111-111111111111';
        db.prepare('INSERT INTO Information VALUES(1, ?)').run(sameUuid);
        db.prepare('INSERT INTO Track VALUES(1, ?, ?, ?, ?, ?, 1, ?, 1, 120, 128)')
            .run('Music/shared.flac', 'shared.flac', title, 'Same Artist', 'Same Album', sameUuid);
        const insertExtra = db.prepare('INSERT INTO Track VALUES(?, ?, ?, ?, ?, ?, NULL, ?, ?, 120, 128)');
        extraPaths.forEach((p, i) => insertExtra.run(i + 2, p, 'same.flac', 'Extra', 'Artist', 'Album', sameUuid, i + 2));
        db.prepare('INSERT INTO PerformanceData(trackId) VALUES(1)').run();
        db.prepare('INSERT INTO AlbumArt(id,hash,albumArt) VALUES(1,?,?)').run(artworkHash, artworkPayload);
        return db.serialize();
    } finally { db.close(); }
}
function ready(result: S3LibraryAdmission): S3LibraryHandle {
    if (result.status === 'refused') throw new Error(result.reason);
    return result.handle;
}
function selfTest(): void {
    const a: S3LibraryScope = { kind: 'local', configurationId: randomUUID() };
    const b: S3LibraryScope = { kind: 'local', configurationId: randomUUID() };
    const c: S3LibraryScope = { kind: 'remote', sessionId: randomUUID(), deviceToken: randomUUID(), sourceName: 'Third library (SD)' };
    const imageA = fixture('Library A');
    const imageB = fixture('Library B');
    const manager = new StageS3MultiLibraryManager();
    try {
        const ha = ready(manager.admit(a, imageA));
        const hb = ready(manager.admit(b, imageB));
        assert.equal(ha.informationUuid, hb.informationUuid);
        assert.equal(manager.readTrack(ha, 1)?.title, 'Library A');
        assert.equal(manager.readTrack(hb, 1)?.title, 'Library B');
        assert.equal(manager.readTrack(hb, 2), null);
        assert.equal(ha.timingAuthorized, false);
        console.log('Overlapping track IDs, paths and Information UUID: PASS');
        const hc = ready(manager.admit(c, imageA));
        assert.equal(ha.sha256, hc.sha256);
        assert.notEqual(ha.revision, hc.revision);
        assert.equal(manager.imageBytes, imageA.length * 2 + imageB.length);
        assert.equal(manager.list().length, 3);
        assert.equal(manager.remove(ha), true);
        assert.equal(manager.readTrack(ha, 1), null);
        assert.equal(manager.readTrack(hc, 1)?.title, 'Library A');
        console.log('Identical databases remain independent; third library: PASS');
        const refreshed = ready(manager.admit(b, imageA));
        assert.equal(manager.readTrack(hb, 1), null);
        assert.equal(manager.remove(hb), false);
        assert.equal(manager.readTrack(refreshed, 1)?.title, 'Library A');
        assert.equal(manager.admit(b, Buffer.alloc(4096)).status, 'refused');
        assert.equal(manager.readTrack(refreshed, 1), null);
        assert.equal(manager.readTrack(hc, 1)?.title, 'Library A');
        console.log('Refresh invalidation, malformed replacement and failure isolation: PASS');
        const wal = Buffer.from(imageA); wal[18] = 2;
        assert.equal(manager.admit(a, wal).status, 'refused');
        const short = imageA.subarray(0, imageA.length - 1);
        assert.equal(manager.admit(a, short).status, 'refused');
        assert.equal(manager.readTrack(hc, 1)?.title, 'Library A');
        manager.close(); manager.close();
        assert.equal(manager.imageBytes, 0);
        assert.equal(manager.readTrack(hc, 1), null);
        assert.equal(manager.admit(a, imageA).status, 'refused');
        console.log('WAL/size refusal and idempotent closure: PASS');
    } finally { manager.close(); }
    const limited = new StageS3MultiLibraryManager({ maxLibraries: 2,
        maxImageBytes: imageA.length, maxTotalImageBytes: imageA.length });
    try {
        const handle = ready(limited.admit(a, imageA));
        assert.equal(limited.admit(c, imageA).status, 'refused');
        assert.equal(limited.readTrack(handle, 1)?.title, 'Library A');
    } finally { limited.close(); }
    console.log('Aggregate image budget preserves existing library: PASS');
    console.log('S3-F10B1A independent snapshot manager: PASS (hardware NONE)');
    const indexed = new StageS3MultiLibraryManager();
    try {
        const ha = ready(indexed.admit(a, fixture('A', ['Music/a/same.flac', 'Music/b/same.flac', 'Music/a&b.flac'])));
        const hb = ready(indexed.admit(b, fixture('B')));
        assert.equal(indexed.readTrackByPath(ha, 'Music/shared.flac'), null);
        assert.equal(indexed.prepareTrackIndex(ha).status, 'ready');
        assert.equal(indexed.prepareTrackIndex(hb).status, 'ready');
        assert.equal(indexed.readTrackByPath(ha, 'Music/shared.flac')?.title, 'A');
        assert.equal(indexed.readTrackByPath(hb, 'Music/shared.flac')?.title, 'B');
        assert.equal(indexed.readTrackByPath(ha, 'Music/a/same.flac')?.id, 2);
        assert.equal(indexed.readTrackByPath(ha, 'Music/b/same.flac')?.id, 3);
        for (const p of ['same.flac', 'Music/SHARED.flac', 'Music/a&amp;b.flac', 'Music/../shared.flac', 'Music//shared.flac', 'Music\\shared.flac']) {
            assert.equal(indexed.readTrackByPath(ha, p), null);
        }
        assert.equal(indexed.readTrackByPath(ha, 'Music/a&b.flac')?.id, 4);
        console.log('Independent exact paths, same filenames and no decoding fallback: PASS');
        const replacement = ready(indexed.admit(a, fixture('Collision', [
            'Music/shared.flac', 'Music/Case.flac', 'Music/case.flac',
            'Music/caf\u00e9.flac', 'Music/cafe\u0301.flac',
            'Music/slash.flac', 'Music\\slash.flac', 'Music/unique.flac'
        ])));
        assert.equal(indexed.readTrackByPath(ha, 'Music/shared.flac'), null);
        assert.equal(indexed.prepareTrackIndex(ha).status, 'refused');
        const info = indexed.prepareTrackIndex(replacement);
        assert.equal(info.status, 'ready');
        if (info.status === 'ready') assert.equal(info.ambiguousPaths, 4);
        for (const p of ['Music/shared.flac', 'Music/Case.flac', 'Music/case.flac', 'Music/caf\u00e9.flac', 'Music/slash.flac']) {
            assert.equal(indexed.readTrackByPath(replacement, p), null);
        }
        assert.ok(indexed.readTrackByPath(replacement, 'Music/unique.flac'));
        assert.equal(indexed.readTrackByPath(hb, 'Music/shared.flac')?.title, 'B');
        assert.equal(indexed.remove(replacement), true);
        assert.equal(indexed.readTrackByPath(replacement, 'Music/unique.flac'), null);
        console.log('Duplicate, case, Unicode and separator collisions; stale revision isolation: PASS');
    } finally { indexed.close(); }
    console.log('S3-F10B1D1 independent track path index: PASS (hardware NONE)');
    const artwork = new StageS3MultiLibraryManager();
    try {
        const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=', 'base64');
        const binary = Buffer.alloc(20, 7);
        const ha = ready(artwork.admit(a, fixture('External', [], binary)));
        const hb = ready(artwork.admit(b, fixture('Embedded', [], 'legacy-text-hash', png)));
        const ext = artwork.readArtwork(ha, 1);
        assert.equal(ext.status, 'external');
        if (ext.status !== 'external') throw new Error('Expected external descriptor');
        assert.equal(ext.filename, `${binary.toString('base64url')}.jpg`);
        assert.equal(ext.mimeType, 'image/jpeg');
        const emb = artwork.readArtwork(hb, 1);
        assert.equal(emb.status, 'embedded');
        if (emb.status !== 'embedded') throw new Error('Expected embedded PNG');
        assert.deepEqual(emb.bytes, png);
        assert.equal(emb.mimeType, 'image/png');
        emb.bytes.fill(0);
        const fresh = artwork.readArtwork(hb, 1);
        assert.equal(fresh.status, 'embedded');
        if (fresh.status === 'embedded') assert.deepEqual(fresh.bytes, png);
        assert.equal(artwork.readArtwork(hb, 2).status, 'unavailable');
        console.log('Independent artwork references and embedded PNG ownership: PASS');
        const both = ready(artwork.admit(c, fixture('Both', [], binary, png)));
        assert.equal(artwork.readArtwork(both, 1).status, 'embedded');
        assert.equal(artwork.readArtwork(ha, 1).status, 'external');
        const hugeDimensions = Buffer.from(png); hugeDimensions.writeUInt32BE(4097, 16);
        for (const bad of [Buffer.alloc(12), hugeDimensions, Buffer.alloc(MAX_ARTWORK_BYTES + 1)]) {
            const invalid = ready(artwork.admit(c, fixture('Invalid', [], binary, bad)));
            assert.equal(artwork.readArtwork(invalid, 1).status, 'unavailable');
        }
        const textOnly = ready(artwork.admit(c, fixture('Text only', [], 'abc123', null)));
        assert.equal(artwork.readArtwork(textOnly, 1).status, 'unavailable');
        const empty = ready(artwork.admit(c, fixture('Empty', [], null, null)));
        assert.equal(artwork.readArtwork(empty, 1).status, 'unavailable');
        assert.equal(artwork.readArtwork(both, 1).status, 'unavailable');
        assert.equal(artwork.readArtwork(hb, 1).status, 'embedded');
        assert.equal(artwork.remove(hb), true);
        assert.equal(artwork.readArtwork(hb, 1).status, 'unavailable');
        console.log('Payload precedence, malformed/oversized refusal and stale revision isolation: PASS');
    } finally { artwork.close(); }
    console.log('S3-F10B1D2A library-scoped artwork candidates: PASS (hardware NONE)');

}
if (require.main === module) {
    try { selfTest(); } catch (error) { console.error(error); process.exitCode = 1; }
}
