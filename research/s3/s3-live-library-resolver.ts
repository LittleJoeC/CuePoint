import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { S3LibraryHandle, S3LibraryScope, S3LibraryTrack, StageS3MultiLibraryManager }
    from './s3-multi-library-manager';

// F10C1: display-track identity only. The live owner supplies its CURRENT
// session/device and the unmodified TrackNetworkPath for the deck. Indexes
// must already have been prepared outside telemetry callbacks. No local
// fallback, timing authorization, network I/O, or cross-library matching.
type Inventory = Pick<StageS3MultiLibraryManager, 'list' | 'readTrackByPath'>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL = /[\x00-\x1f\x7f]/;
export type S3LiveLibraryContext = Readonly<{ sessionId: string; deviceToken: string }>;
export type S3LiveNetworkPath = Readonly<{
    deviceToken: string; sourceName: string; relativePath: string
}>;
export type S3LiveLibraryResolution = Readonly<
    {
        status: 'resolved'; networkPath: string; handle: S3LibraryHandle;
        track: S3LibraryTrack; timingAuthorized: false
    } |
    {
        status: 'unavailable'; reason: 'NO_TRACK' | 'INVALID_CONTEXT' | 'INVALID_PATH' |
            'DEVICE_MISMATCH' | 'SOURCE_UNAVAILABLE' | 'SOURCE_AMBIGUOUS' |
            'TRACK_UNAVAILABLE' | 'STALE_SNAPSHOT' | 'QUERY_FAILED'
    }
>;
function validUuid(value: unknown): value is string {
    return typeof value === 'string' && UUID.test(value);
}
function sourceKey(name: string): string {
    // Collision detection only. Exact source spelling is required to resolve.
    return name.normalize('NFC').toLowerCase().normalize('NFC');
}
export function parseS3LiveNetworkPath(value: unknown): S3LiveNetworkPath | null {
    if (typeof value !== 'string' || value.length > 8192 || CONTROL.test(value) || value.includes('\\')) return null;
    // StageLinQ reports literal paths, not percent-encoded HTTP URLs. Never
    // use URL(), decodeURIComponent(), HTML decoding, trim, or case folding
    // to transform the source name or track path into a matching candidate.
    const match = /^net:\/\/([^/]+)\/([^/]+)\/Engine Library\/(Music\/.+)$/.exec(value);
    if (!match) return null;
    const [, deviceToken, sourceName, relativePath] = match;
    if (!validUuid(deviceToken) || sourceName.length > 128 || sourceName.trim() !== sourceName ||
        sourceName === '.' || sourceName === '..' || relativePath.length > 4096 ||
        relativePath.split('/').some(part => part === '' || part === '.' || part === '..')) return null;
    return Object.freeze({ deviceToken: deviceToken.toLowerCase(), sourceName, relativePath });
}

export function resolveS3LiveLibraryTrack(manager: Inventory, context: S3LiveLibraryContext,
    networkPath: string | null): S3LiveLibraryResolution {
    const unavailable = (reason: Extract<S3LiveLibraryResolution, { status: 'unavailable' }>['reason']): S3LiveLibraryResolution =>
    ({ status: 'unavailable', reason });
    if (!context || !validUuid(context.sessionId) || !validUuid(context.deviceToken)) return unavailable('INVALID_CONTEXT');
    if (networkPath === null || networkPath === '') return unavailable('NO_TRACK');
    const parsed = parseS3LiveNetworkPath(networkPath);
    if (!parsed) return unavailable('INVALID_PATH');
    const deviceToken = context.deviceToken.toLowerCase(), sessionId = context.sessionId.toLowerCase();
    if (parsed.deviceToken !== deviceToken) return unavailable('DEVICE_MISMATCH');
    try {
        const matches = manager.list().filter(h => h.scope.kind === 'remote' &&
            h.scope.sessionId.toLowerCase() === sessionId && h.scope.deviceToken.toLowerCase() === deviceToken &&
            sourceKey(h.scope.sourceName) === sourceKey(parsed.sourceName));
        if (matches.length > 1) return unavailable('SOURCE_AMBIGUOUS');
        const handle = matches[0];
        if (!handle || handle.scope.kind !== 'remote' || handle.scope.sourceName !== parsed.sourceName)
            return unavailable('SOURCE_UNAVAILABLE');
        const track = manager.readTrackByPath(handle, parsed.relativePath);
        if (!manager.list().includes(handle)) return unavailable('STALE_SNAPSHOT');
        if (!track || track.path !== parsed.relativePath) return unavailable('TRACK_UNAVAILABLE');
        // Internal result only. Never expose the handle to untrusted clients.
        // Asynchronous consumers must recheck the live owner, deck identity,
        // and exact snapshot revision before publishing or fetching artwork.
        return Object.freeze({ status: 'resolved', networkPath, handle, track, timingAuthorized: false as const });
    } catch { return unavailable('QUERY_FAILED'); }
}

function resolved(result: S3LiveLibraryResolution): Extract<S3LiveLibraryResolution, { status: 'resolved' }> {
    if (result.status !== 'resolved') throw Error(result.reason);
    assert.equal(result.timingAuthorized, false);
    return result;
}
function selfTest(): void {
    const sessionId = randomUUID(), deviceToken = randomUUID(), uuid = randomUUID();
    const context = { sessionId, deviceToken };
    const a = 'Library A (SD)', b = 'Library B (SD)';
    const common = 'Music/Artist/Shared.flac', literal = 'Music/Artist/A &amp; B%20.flac';
    const net = (source: string, relative = common, device = deviceToken): string =>
        `net://${device}/${source}/Engine Library/${relative}`;
    function handle(scope: S3LibraryScope): S3LibraryHandle {
        return Object.freeze({
            scope: Object.freeze(scope), revision: randomUUID(), informationUuid: uuid,
            sha256: 'a'.repeat(64), imageBytes: 4096, timingAuthorized: false as const
        });
    }
    const remote = (sourceName: string, session = sessionId, token = deviceToken): S3LibraryHandle =>
        handle({ kind: 'remote', sessionId: session, deviceToken: token, sourceName });
    const ha = remote(a), hb = remote(b), foreign = remote(a, randomUUID()),
        otherDevice = remote(a, sessionId, randomUUID()), local = handle({ kind: 'local', configurationId: randomUUID() });
    let handles = [ha, hb, foreign, otherDevice, local];
    const rows = new Map<S3LibraryHandle, Map<string, S3LibraryTrack>>();
    function add(h: S3LibraryHandle, title: string, trackPath = common): void {
        const table = rows.get(h) ?? new Map<string, S3LibraryTrack>();
        table.set(trackPath, { id: 1, path: trackPath, title, artist: 'Artist', album: null, artworkId: 1 });
        rows.set(h, table);
    }
    add(ha, 'Joe'); add(hb, 'Nick'); add(foreign, 'Old session'); add(otherDevice, 'Other device'); add(local, 'Local');
    add(hb, 'Literal', literal);
    let lookups: S3LibraryHandle[] = [], invalidateDuringQuery = false, queryFailure = false;
    const manager: Inventory = {
        list: () => handles.slice(),
        readTrackByPath: (h, p) => {
            lookups.push(h);
            if (queryFailure) throw Error('query failed');
            if (invalidateDuringQuery) handles = handles.filter(x => x !== h);
            return rows.get(h)?.get(p) ?? null;
        }
    };
    const lookup = (p: string | null) => resolveS3LiveLibraryTrack(manager, context, p);
    const first = resolved(lookup(net(a))), second = resolved(lookup(net(b)));
    assert.equal(first.handle, ha); assert.equal(second.handle, hb);
    assert.equal(first.track.title, 'Joe'); assert.equal(second.track.title, 'Nick');
    assert.equal(first.track.id, second.track.id); assert.equal(first.track.artworkId, second.track.artworkId);
    assert.equal(first.handle.sha256, second.handle.sha256); assert.equal(first.handle.informationUuid, second.handle.informationUuid);
    assert.deepEqual(lookups, [ha, hb]);
    console.log('Independent source selection with identical UUIDs, hashes, track and artwork IDs: PASS');

    lookups = [];
    assert.deepEqual(lookup(null), { status: 'unavailable', reason: 'NO_TRACK' });
    assert.deepEqual(lookup(net('Unknown (SD)')), { status: 'unavailable', reason: 'SOURCE_UNAVAILABLE' });
    assert.deepEqual(lookup(net(a, common, randomUUID())), { status: 'unavailable', reason: 'DEVICE_MISMATCH' });
    assert.deepEqual(lookup(net(a.toLowerCase())), { status: 'unavailable', reason: 'SOURCE_UNAVAILABLE' });
    assert.deepEqual(lookups, []);
    for (const invalid of [net(a, 'Music/../secret'), net(a, 'Music//secret'), net(a, 'Music/folder\\file.flac'),
    net(a, 'Music/a\0.flac'), net(a, 'Music/'), net(a, 'Music/.').replace('Music/.', 'Music/./x'),
    net(a, 'Music/' + 'x'.repeat(4096)), 'file:///Music/x', net(a).replace('/Engine Library/', '/engine library/')]) {
        assert.deepEqual(lookup(invalid), { status: 'unavailable', reason: 'INVALID_PATH' });
    }
    assert.deepEqual(lookup(net(a, literal)), { status: 'unavailable', reason: 'TRACK_UNAVAILABLE' });
    assert.equal(lookups[0], ha); // No search of Nick even though Nick owns this exact path.
    assert.equal(resolved(lookup(net(b, literal))).track.title, 'Literal');
    assert.equal(lookup(net(b, literal.replace('&amp;', '&'))).status, 'unavailable');
    assert.equal(lookup(net(b, literal.replace('%20', ' '))).status, 'unavailable');
    assert.equal(lookup(net(a, common.toLowerCase())).status, 'unavailable');
    assert.equal(lookup(net(a, 'Music/Shared.flac')).status, 'unavailable');
    console.log('Exact raw paths, malformed inputs, unknown devices and no cross-library fallback: PASS');

    const alias = remote(a.toLowerCase()); handles.push(alias);
    lookups = [];
    assert.deepEqual(lookup(net(a)), { status: 'unavailable', reason: 'SOURCE_AMBIGUOUS' });
    assert.equal(lookups.length, 0);
    assert.equal(resolved(lookup(net(b))).handle, hb);
    handles = handles.filter(h => h !== alias && h !== ha);
    assert.deepEqual(lookup(net(a)), { status: 'unavailable', reason: 'SOURCE_UNAVAILABLE' });
    const replacement = remote(a); add(replacement, 'Replacement'); handles.push(replacement);
    assert.equal(resolved(lookup(net(a))).handle, replacement);
    assert.equal(resolved(lookup(net(a))).track.title, 'Replacement');
    assert.equal(resolveS3LiveLibraryTrack(manager, { ...context, sessionId: randomUUID() }, net(a)).status, 'unavailable');
    invalidateDuringQuery = true;
    assert.deepEqual(lookup(net(a)), { status: 'unavailable', reason: 'STALE_SNAPSHOT' });
    invalidateDuringQuery = false; queryFailure = true;
    assert.deepEqual(lookup(net(b)), { status: 'unavailable', reason: 'QUERY_FAILED' });
    queryFailure = false;
    assert.equal(resolved(lookup(net(b))).handle, hb);
    console.log('Ambiguous source refusal, revision replacement, stale reads and failure isolation: PASS');
    console.log('S3-F10C1 live library path resolver: PASS (synthetic inventory; hardware NONE)');
}

// Run with --sqlite to exercise the actual snapshot manager and its exact
// path indexes. All databases are in-memory fixtures; no user files or devices.
async function sqliteTest(): Promise<void> {
    const { default: Database } = await import('better-sqlite3-multiple-ciphers');
    const { StageS3MultiLibraryManager } = await import('./s3-multi-library-manager');
    const manager = new StageS3MultiLibraryManager();
    const context = { sessionId: randomUUID(), deviceToken: randomUUID() }, identity = randomUUID();
    const common = 'Music/Artist/Shared.flac', collision = 'Music/Artist/Collision.flac';
    function image(title: string): Buffer {
        const db = new Database(':memory:');
        try {
            db.exec(`CREATE TABLE Information(id INTEGER PRIMARY KEY, uuid TEXT);
                CREATE TABLE Track(id INTEGER PRIMARY KEY, path TEXT, filename TEXT, title TEXT,
                    artist TEXT, album TEXT, albumArtId INTEGER, originDatabaseUuid TEXT,
                    originTrackId INTEGER, length REAL, bpmAnalyzed REAL);
                CREATE TABLE PerformanceData(trackId INTEGER PRIMARY KEY, trackData BLOB,
                    beatData BLOB, quickCues BLOB, loops BLOB);
                CREATE TABLE AlbumArt(id INTEGER PRIMARY KEY, hash BLOB, albumArt BLOB);`);
            db.prepare('INSERT INTO Information VALUES(1,?)').run(identity);
            const insert = db.prepare('INSERT INTO Track VALUES(?,?,?,?,?,?,NULL,?,?,120,128)');
            insert.run(1, common, 'Shared.flac', title, 'Artist', 'Album', identity, 1);
            insert.run(2, collision, 'Collision.flac', title, 'Artist', 'Album', identity, 2);
            insert.run(3, collision.toLowerCase(), 'collision.flac', title, 'Artist', 'Album', identity, 3);
            return db.serialize();
        } finally { db.close(); }
    }
    function admit(sourceName: string, bytes: Buffer): S3LibraryHandle {
        const result = manager.admit({ kind: 'remote', ...context, sourceName }, bytes);
        if (result.status === 'refused') throw Error(result.reason);
        return result.handle;
    }
    const lookup = (source: string, p = common): S3LiveLibraryResolution =>
        resolveS3LiveLibraryTrack(manager, context, `net://${context.deviceToken}/${source}/Engine Library/${p}`);
    try {
        const a = admit('A (SD)', image('A')), b = admit('B (SD)', image('B'));
        assert.equal(lookup('A (SD)').status, 'unavailable'); // No lazy index creation.
        for (const h of [a, b]) {
            const result = manager.prepareTrackIndex(h);
            assert.ok(result.status === 'ready' && result.uniquePaths === 1 && result.ambiguousPaths === 1);
        }
        assert.equal(resolved(lookup('A (SD)')).track.title, 'A');
        assert.equal(resolved(lookup('B (SD)')).track.title, 'B');
        assert.equal(lookup('A (SD)', collision).status, 'unavailable');
        assert.equal(lookup('A (SD)', collision.toLowerCase()).status, 'unavailable');
        const next = admit('A (SD)', image('A refreshed'));
        assert.equal(lookup('A (SD)').status, 'unavailable');
        assert.equal(manager.readTrack(a, 1), null);
        assert.equal(resolved(lookup('B (SD)')).handle, b);
        assert.equal(manager.prepareTrackIndex(next).status, 'ready');
        assert.equal(resolved(lookup('A (SD)')).track.title, 'A refreshed');
        assert.equal(manager.remove(next), true);
        assert.equal(lookup('A (SD)').status, 'unavailable');
        assert.equal(resolved(lookup('B (SD)')).handle, b);
        console.log('Real SQLite snapshots, exact index collisions, refresh and library removal: PASS (hardware NONE)');
    } finally { manager.close(); }
}
async function main(): Promise<void> {
    const args = process.argv.slice(2);
    assert.ok(args.length === 0 || (args.length === 1 && args[0] === '--sqlite'), 'Use --sqlite for real in-memory database fixtures');
    selfTest();
    if (args.length) await sqliteTest();
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
