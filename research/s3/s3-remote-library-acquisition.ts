import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3-multiple-ciphers';
import type { Source, ConnectionInfo } from '../../types';
import { StageS3MultiLibraryManager } from './s3-multi-library-manager';
import type { S3LibraryHandle } from './s3-multi-library-manager';
import { artworkUnavailable, jpegCandidateAccepted, MAX_S3_ARTWORK_BYTES, artworkTestImages } from './s3-library-artwork-image';
import type { S3FetchedArtwork } from './s3-library-artwork-image';

// F10B1C: consumes an EXCLUSIVELY scheduled existing FileTransfer service.
// No second connection, disk cache, identity association or timing authorization.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEADER = 100;
const SOURCE_LOCATIONS = 0x03;
const MIB = 1024 * 1024;
type SourceMessage = { id: number; message: unknown };
export interface S3RemoteFileTransfer {
    getSources(): Promise<Source[]>;
    getFileSize(location: string): Promise<number>;
    getFileRange(location: string, offset: number, length: number): Promise<Buffer>;
    addListener(event: 'message', listener: (message: SourceMessage) => void): unknown;
    removeListener(event: 'message', listener: (message: SourceMessage) => void): unknown;
}
export type S3RemoteAcquisitionLimits = Readonly<{
    maxSources: number; maxDatabaseBytes: number; maxRefreshBytes: number;
}>;
const DEFAULT_LIMITS: S3RemoteAcquisitionLimits = {
    maxSources: 24, maxDatabaseBytes: 128 * MIB, maxRefreshBytes: 256 * MIB
};
export type S3RemoteLibraryResult = Readonly<
    { sourceName: string; status: 'ready'; handle: S3LibraryHandle; databasePath: string } |
    { sourceName: string; status: 'refused'; reason: string }
>;
export type S3RemoteRefreshResult = Readonly<{
    libraries: readonly S3RemoteLibraryResult[]; requestedDatabaseBytes: number;
}>;
function validName(name: string): boolean {
    return name.length > 0 && name.length <= 128 && name.trim() === name &&
        name !== '.' && name !== '..' && !/[\\/\x00-\x1f\x7f]/.test(name);
}
function nameKey(name: string): string { return name.normalize('NFC').toLowerCase(); }
function reason(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function checkHeader(header: Buffer, size: number): void {
    assert.ok(Buffer.isBuffer(header) && header.length === HEADER, 'Incomplete database header');
    assert.equal(header.subarray(0, 16).toString('ascii'), 'SQLite format 3\0', 'Invalid SQLite magic');
    const encoded = header.readUInt16BE(16);
    const page = encoded === 1 ? 65536 : encoded;
    assert.ok(page >= 512 && page <= 65536 && (page & (page - 1)) === 0, 'Invalid page size');
    assert.ok(header[18] === 1 && header[19] === 1, 'WAL or unsupported format');
    assert.equal(header.readUInt32BE(24), header.readUInt32BE(92), 'Page count not authoritative');
    assert.ok(header.readUInt32BE(28) > 0 && header.readUInt32BE(28) * page === size, 'Page count / size mismatch');
}

export class StageS3RemoteLibraryAcquisition {
    private busy = false;
    private closed = false;
    private poisoned = false;
    private readonly limits: S3RemoteAcquisitionLimits;
    private readonly sessionId: string;
    private readonly deviceToken: string;
    public constructor(private readonly manager: StageS3MultiLibraryManager,
        private readonly service: S3RemoteFileTransfer, sessionId: string, deviceToken: string,
        limits: S3RemoteAcquisitionLimits = DEFAULT_LIMITS) {
        assert.ok(UUID.test(sessionId) && UUID.test(deviceToken), 'Invalid remote scope');
        assert.ok(Object.values(limits).every(v => Number.isSafeInteger(v) && v > 0), 'Invalid acquisition limits');
        assert.ok(limits.maxDatabaseBytes >= 512 && limits.maxRefreshBytes >= 512, 'Invalid byte limits');
        this.sessionId = sessionId.toLowerCase(); this.deviceToken = deviceToken.toLowerCase();
        this.limits = { ...limits };
    }
    private invalidate(): void {
        for (const handle of this.manager.list()) {
            const scope = handle.scope;
            if (scope.kind === 'remote' && scope.sessionId.toLowerCase() === this.sessionId &&
                scope.deviceToken.toLowerCase() === this.deviceToken) this.manager.remove(handle);
        }
    }
    private guard(): void {
        assert.ok(!this.closed && !this.poisoned, 'Remote acquisition closed or transport poisoned');
    }
    // A rejected transport operation may leave a late response on the wire.
    // Do not continue issuing requests on this service after such a failure.
    private async request<T>(operation: () => Promise<T>): Promise<T> {
        this.guard();
        let value: T;
        try { value = await operation(); }
        catch (error) {
            this.poisoned = true; this.invalidate();
            throw new Error(`Remote transport failure; retire FileTransfer session: ${reason(error)}`);
        }
        this.guard();
        return value;
    }
    // Call on disconnect or mode transition. The owning runtime is responsible
    // for actually disconnecting FileTransfer, including any pending request.
    public close(): void { this.closed = true; this.invalidate(); }
    // Same exclusive operation guard as refresh. Only a current owned handle
    // and track ID can select an external path. A transport rejection poisons
    // the session exactly as it does for a database range request.
    public async readArtwork(handle: S3LibraryHandle, trackId: number): Promise<S3FetchedArtwork> {
        this.guard();
        assert.ok(!this.busy, 'Remote operation already in progress');
        const scope = handle.scope;
        if (scope.kind !== 'remote' || scope.sessionId.toLowerCase() !== this.sessionId ||
            scope.deviceToken.toLowerCase() !== this.deviceToken || !this.manager.list().includes(handle))
            return artworkUnavailable('Stale or unowned remote library handle');
        this.busy = true;
        try {
            const candidate = this.manager.readArtwork(handle, trackId);
            if (candidate.status === 'unavailable') return candidate;
            if (candidate.status === 'embedded') return { status: 'ready', origin: 'embedded',
                artworkId: candidate.artworkId, mimeType: candidate.mimeType, bytes: candidate.bytes };
            if (!validName(scope.sourceName) || !/^[A-Za-z0-9_-]{27}\.jpg$/.test(candidate.filename))
                return artworkUnavailable('Unsafe artwork path');
            const location = `/${scope.sourceName}/Engine Library/Artwork/${candidate.filename}`;
            const size = await this.request(() => this.service.getFileSize(location));
            if (!Number.isSafeInteger(size) || size < 16 || size > MAX_S3_ARTWORK_BYTES)
                return artworkUnavailable('Missing or oversized artwork');
            if (!this.manager.list().includes(handle)) return artworkUnavailable('Stale library handle');
            const bytes = await this.request(() => this.service.getFileRange(location, 0, size));
            const afterSize = await this.request(() => this.service.getFileSize(location));
            if (!this.manager.list().includes(handle)) return artworkUnavailable('Stale library handle');
            if (!Buffer.isBuffer(bytes) || bytes.length !== size || afterSize !== size || !jpegCandidateAccepted(bytes))
                return artworkUnavailable('Changed, incomplete or malformed JPEG candidate');
            return { status: 'ready', origin: 'external-remote', artworkId: candidate.artworkId,
                mimeType: 'image/jpeg', bytes: Buffer.from(bytes) };
        } finally { this.busy = false; }
    }
    public async refresh(): Promise<S3RemoteRefreshResult> {
        this.guard();
        assert.ok(!this.busy, 'Remote refresh already in progress');
        this.busy = true;
        try {
            // A refresh replaces only THIS device/session inventory. Removed,
            // refused and renamed sources cannot retain previous handles.
            this.invalidate();
            let raw: string[] | null = null;
            let responses = 0;
            const onMessage = (event: SourceMessage): void => {
                if (event.id !== SOURCE_LOCATIONS) return;
                responses++;
                const names = (event.message as { sources?: unknown } | null)?.sources;
                if (Array.isArray(names) && names.length <= this.limits.maxSources &&
                    names.every(name => typeof name === 'string')) raw = names.slice();
            };
            this.service.addListener('message', onMessage);
            let sources: Source[];
            try { sources = await this.request(() => this.service.getSources()); }
            finally { this.service.removeListener('message', onMessage); }
            // getSources only returns sources with positive database stats;
            // raw SourceLocations is needed for missing DBs and name collisions.
            const names = raw as string[] | null;
            assert.ok(responses === 1 && names !== null, 'No unique bounded SourceLocations response');
            assert.ok(sources.length <= this.limits.maxSources && sources.every(s => names.includes(s.name)), 'Unexpected database inventory');
            const counts = new Map<string, number>();
            for (const name of names) counts.set(nameKey(name), (counts.get(nameKey(name)) ?? 0) + 1);
            const results: S3RemoteLibraryResult[] = [];
            let requested = 0;
            for (const name of names) {
                this.guard();
                const matches = sources.filter(s => s.name === name);
                const refuse = (why: string) => results.push({ sourceName: name, status: 'refused', reason: why });
                if (!validName(name) || counts.get(nameKey(name)) !== 1) { refuse('Unsafe or ambiguous source name'); continue; }
                if (matches.length !== 1) { refuse('Missing or ambiguous database stat'); continue; }
                const { location, size } = matches[0].database;
                if (location !== `/${name}/Engine Library/Database2/m.db` || !Number.isSafeInteger(size) ||
                    size < 512 || size > this.limits.maxDatabaseBytes || requested + size > this.limits.maxRefreshBytes) {
                    refuse('Unsupported database location or byte budget'); continue;
                }
                try {
                    const before = await this.request(() => this.service.getFileRange(location, 0, HEADER));
                    checkHeader(before, size);
                    assert.equal(await this.request(() => this.service.getFileSize(location)), size, 'Database size changed before transfer');
                    requested += size;
                    const image = await this.request(() => this.service.getFileRange(location, 0, size));
                    const after = await this.request(() => this.service.getFileRange(location, 0, HEADER));
                    const afterSize = await this.request(() => this.service.getFileSize(location));
                    assert.ok(Buffer.isBuffer(image) && image.length === size, 'Incomplete database image');
                    assert.ok(afterSize === size && after.equals(before) && image.subarray(0, HEADER).equals(before), 'Database changed during transfer');
                    const admission = this.manager.admit({ kind: 'remote', sessionId: this.sessionId,
                        deviceToken: this.deviceToken, sourceName: name }, image);
                    if (admission.status === 'ready') results.push({ sourceName: name, status: 'ready', handle: admission.handle, databasePath: location });
                    else refuse(admission.reason);
                } catch (error) {
                    if (this.closed || this.poisoned) throw error;
                    refuse(reason(error));
                }
            }
            return { libraries: results, requestedDatabaseBytes: requested };
        } finally { this.busy = false; }
    }
}

function fixture(title: string, art: 'none' | 'external' | 'embedded' = 'none'): Buffer {
    const db = new Database(':memory:');
    try {
        db.exec(`CREATE TABLE Information(id INTEGER PRIMARY KEY, uuid TEXT);
            CREATE TABLE Track(id INTEGER PRIMARY KEY, path TEXT, filename TEXT, title TEXT,
                artist TEXT, album TEXT, albumArtId INTEGER, originDatabaseUuid TEXT,
                originTrackId INTEGER, length REAL, bpmAnalyzed REAL);
            CREATE TABLE PerformanceData(trackId INTEGER PRIMARY KEY, trackData BLOB,
                beatData BLOB, quickCues BLOB, loops BLOB);
            CREATE TABLE AlbumArt(id INTEGER PRIMARY KEY, hash BLOB, albumArt BLOB);`);
        const uuid = '11111111-1111-4111-8111-111111111111';
        db.prepare('INSERT INTO Information VALUES(1,?)').run(uuid);
        db.prepare('INSERT INTO Track VALUES(1,?,?,?,?,?,NULL,?,1,120,128)')
            .run('Music/shared.flac', 'shared.flac', title, 'Artist', 'Album', uuid);
        if (art !== 'none') {
            db.exec('UPDATE Track SET albumArtId=1 WHERE id=1');
            db.prepare('INSERT INTO AlbumArt VALUES(1,?,?)').run(
                art === 'external' ? Buffer.alloc(20,7) : 'text-hash', art === 'embedded' ? artworkTestImages().png : null);
        }
        return db.serialize();
    } finally { db.close(); }
}
class FakeTransfer extends EventEmitter implements S3RemoteFileTransfer {
    public names: string[] = [];
    public images = new Map<string, Buffer>();
    public fullReads: string[] = [];
    public artwork = new Map<string, Buffer>();
    public artworkReads: string[] = [];
    public artworkPause: Promise<void> | null = null;
    public failPath: string | null = null;
    public changedPath: string | null = null;
    public pause: Promise<void> | null = null;
    public async getSources(): Promise<Source[]> {
        this.emit('message', { id: SOURCE_LOCATIONS, message: { sources: this.names.slice() } });
        if (this.pause) await this.pause;
        return this.names.filter(n => this.images.has(n)).map(name => ({ name,
            database: { location: `/${name}/Engine Library/Database2/m.db`, size: this.images.get(name)!.length } }));
    }
    private image(location: string): Buffer {
        const name = location.split('/')[1];
        const image = this.images.get(name);
        assert.ok(image, 'Unknown mock path');
        if (this.failPath === name) throw new Error('Synthetic transport failure');
        return image;
    }
    public async getFileSize(location: string): Promise<number> {
        if (location.includes('/Artwork/')) {
            if (this.failPath === location.split('/')[1]) throw new Error('Synthetic artwork transport failure');
            return this.artwork.get(location)?.length ?? 0;
        }
        return this.image(location).length;
    }
    public async getFileRange(location: string, offset: number, length: number): Promise<Buffer> {
        if (location.includes('/Artwork/')) {
            this.artworkReads.push(location);
            if (this.artworkPause) await this.artworkPause;
            return Buffer.from((this.artwork.get(location) ?? Buffer.alloc(0)).subarray(offset, offset + length));
        }
        const image = this.image(location);
        const name = location.split('/')[1];
        if (length !== HEADER) this.fullReads.push(name);
        const result = Buffer.from(image.subarray(offset, offset + length));
        if (length === HEADER && this.changedPath === name && this.fullReads.includes(name)) result[24] ^= 1;
        return result;
    }
}
function ready(result: S3RemoteRefreshResult, name: string): S3LibraryHandle {
    const row = result.libraries.find(r => r.sourceName === name);
    assert.ok(row?.status === 'ready', JSON.stringify(row)); return row.handle;
}
async function selfTest(): Promise<void> {
    const manager = new StageS3MultiLibraryManager();
    const service = new FakeTransfer();
    const session = randomUUID(), device = randomUUID();
    const acquisition = new StageS3RemoteLibraryAcquisition(manager, service, session, device);
    const imageA = fixture('A'), imageB = fixture('B');
    const local = manager.admit({ kind: 'local', configurationId: randomUUID() }, imageA);
    assert.ok(local.status === 'ready');
    try {
        service.names = ['A', 'B', 'C'];
        service.images = new Map([['A', imageA], ['B', imageB], ['C', imageA]]);
        let result = await acquisition.refresh();
        const ha = ready(result, 'A'), hb = ready(result, 'B'), hc = ready(result, 'C');
        assert.equal(ha.sha256, hc.sha256); assert.notEqual(ha.revision, hc.revision);
        assert.equal(manager.readTrack(ha, 1)?.title, 'A'); assert.equal(manager.readTrack(hb, 1)?.title, 'B');
        assert.equal(hc.timingAuthorized, false);
        assert.deepEqual(service.fullReads, ['A', 'B', 'C']);
        console.log('Sequential acquisition, overlapping IDs, identical images and third library: PASS');
        service.names = ['A', 'a', 'B', 'Missing']; service.images.set('a', imageA);
        result = await acquisition.refresh();
        assert.equal(result.libraries.filter(r => r.status === 'refused').length, 3);
        assert.equal(manager.readTrack(ha, 1), null); assert.equal(manager.readTrack(hb, 1), null);
        assert.equal(manager.readTrack(hc, 1), null); assert.equal(manager.readTrack(ready(result, 'B'), 1)?.title, 'B');
        assert.equal(manager.readTrack(local.handle, 1)?.title, 'A');
        console.log('Ambiguous and missing sources, removed library invalidation: PASS');
        service.names = ['A', 'B', 'C']; service.fullReads = []; service.changedPath = 'A';
        service.images.set('C', Buffer.alloc(imageA.length));
        result = await acquisition.refresh();
        assert.equal(result.libraries.filter(r => r.status === 'refused').length, 2);
        const newB = ready(result, 'B'); assert.equal(manager.readTrack(newB, 1)?.title, 'B');
        console.log('Changed and malformed images refuse independently: PASS');
        service.changedPath = null; service.failPath = 'B';
        await assert.rejects(acquisition.refresh(), /retire FileTransfer session/);
        assert.equal(manager.list().length, 1); assert.equal(manager.readTrack(newB, 1), null);
        await assert.rejects(acquisition.refresh(), /poisoned/);
        assert.equal(manager.readTrack(local.handle, 1)?.title, 'A');
        console.log('Transport failure invalidates remote scope and prohibits further requests: PASS');
    } finally { acquisition.close(); }
    const replacementService = new FakeTransfer();
    replacementService.images = new Map([['A', imageA], ['B', imageB]]);
    const next = new StageS3RemoteLibraryAcquisition(manager, replacementService, randomUUID(), device,
        { maxSources: 24, maxDatabaseBytes: imageA.length, maxRefreshBytes: imageA.length });
    try {
        replacementService.names = ['A', 'B']; replacementService.fullReads = [];
        const result = await next.refresh();
        assert.equal(result.requestedDatabaseBytes, imageA.length);
        assert.equal(result.libraries.filter(r => r.status === 'refused').length, 1);
        assert.deepEqual(replacementService.fullReads, ['A']);
        let release!: () => void;
        replacementService.pause = new Promise<void>(resolve => { release = resolve; });
        const pending = next.refresh();
        const rejected = assert.rejects(pending, /closed/);
        await assert.rejects(next.refresh(), /already in progress/);
        next.close(); release(); await rejected;
        assert.equal(replacementService.listenerCount('message'), 0);
        assert.equal(manager.list().length, 1);
        assert.equal(manager.readTrack(local.handle, 1)?.title, 'A');
        console.log('Byte budget, concurrent refresh refusal and late completion after close: PASS');
    } finally { next.close(); manager.close(); }
    console.log('S3-F10B1C remote library acquisition: PASS (hardware NONE)');
    const artManager = new StageS3MultiLibraryManager(), artService = new FakeTransfer();
    const artAcquisition = new StageS3RemoteLibraryAcquisition(artManager, artService, randomUUID(), device);
    try {
        const { jpegA, jpegB, png } = artworkTestImages();
        const filename = Buffer.alloc(20,7).toString('base64url') + '.jpg';
        const pathA = `/A/Engine Library/Artwork/${filename}`, pathB = `/B/Engine Library/Artwork/${filename}`;
        artService.names = ['A','B','C'];
        artService.images = new Map([['A', fixture('A','external')], ['B', fixture('B','external')], ['C', fixture('C','embedded')]]);
        artService.artwork = new Map([[pathA,jpegA],[pathB,jpegB]]);
        const inventory = await artAcquisition.refresh();
        const ha = ready(inventory,'A'), hb = ready(inventory,'B'), hc = ready(inventory,'C');
        const a = await artAcquisition.readArtwork(ha,1), b = await artAcquisition.readArtwork(hb,1), c = await artAcquisition.readArtwork(hc,1);
        assert.ok(a.status === 'ready' && a.origin === 'external-remote'); assert.deepEqual(a.bytes,jpegA);
        assert.ok(b.status === 'ready' && b.origin === 'external-remote'); assert.deepEqual(b.bytes,jpegB);
        assert.ok(c.status === 'ready' && c.origin === 'embedded'); assert.deepEqual(c.bytes,png);
        assert.deepEqual(artService.artworkReads,[pathA,pathB]);
        artService.artwork.set(pathA,Buffer.alloc(32));
        assert.equal((await artAcquisition.readArtwork(ha,1)).status,'unavailable');
        artService.artwork.delete(pathA);
        assert.equal((await artAcquisition.readArtwork(ha,1)).status,'unavailable');
        artService.artwork.set(pathA,Buffer.alloc(MAX_S3_ARTWORK_BYTES+1));
        const reads = artService.artworkReads.length;
        assert.equal((await artAcquisition.readArtwork(ha,1)).status,'unavailable');
        assert.equal(artService.artworkReads.length,reads);
        console.log('Remote artwork source isolation, embedded PNG and bounded/missing/malformed JPEG refusal: PASS');
        artService.artwork.set(pathA,jpegA);
        let release!: () => void;
        artService.artworkPause = new Promise<void>(resolve => { release = resolve; });
        const pending = artAcquisition.readArtwork(ha,1);
        await assert.rejects(artAcquisition.refresh(), /already in progress/);
        await assert.rejects(artAcquisition.readArtwork(hb,1), /already in progress/);
        release(); assert.equal((await pending).status,'ready'); artService.artworkPause = null;
        const refreshed = await artAcquisition.refresh();
        assert.equal((await artAcquisition.readArtwork(ha,1)).status,'unavailable');
        artService.failPath = 'B';
        await assert.rejects(artAcquisition.readArtwork(ready(refreshed,'B'),1), /retire FileTransfer session/);
        assert.equal(artManager.list().length,0);
        await assert.rejects(artAcquisition.refresh(),/poisoned/);
        console.log('Shared remote guard, stale revision and artwork transport failure: PASS');
    } finally { artAcquisition.close(); artManager.close(); }
    console.log('S3-F10B1D2B remote artwork retrieval: PASS (hardware NONE)');
}

// Optional live acceptance uses exactly one client, borrowing its FileTransfer.
// Do not run alongside the dashboard or another client. No hardware changes.
async function liveTest(): Promise<void> {
    const { StageLinqInstance } = await import('../../StageLinq');
    const { ActingAsDevice } = await import('../../types');
    const { formatToken } = await import('../../utils');
    const manager = new StageS3MultiLibraryManager();
    const client = new StageLinqInstance({ actingAs: ActingAsDevice.NowPlaying,
        downloadDbSources: false, enableFileTranfer: true, maxRetries: 3 });
    let acquisition: StageS3RemoteLibraryAcquisition | null = null;
    let active = true, selected = false;
    let resolveDone!: () => void, rejectDone!: (error: unknown) => void;
    const done = new Promise<void>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
    const stop = () => rejectDone(new Error('Operator interrupted acquisition'));
    const onError = (error: unknown) => rejectDone(error);
    process.on('SIGINT', stop); client.on('error', onError);
    const timer = setTimeout(() => rejectDone(new Error('Live acquisition deadline exceeded')), 180_000);
    client.devices.on('connected', (info: ConnectionInfo) => {
        if (!active || selected || info.software.name !== 'JP20') return;
        selected = true;
        void (async () => {
            const token = formatToken(info.token);
            const service = client.devices.getFileTransferService(`net://${token}`);
            assert.ok(service, 'FileTransfer unavailable');
            acquisition = new StageS3RemoteLibraryAcquisition(manager, service, randomUUID(), token);
            const started = process.hrtime.bigint();
            const result = await acquisition.refresh();
            for (const row of result.libraries) console.log(JSON.stringify(row));
            console.log(JSON.stringify({ ready: result.libraries.filter(r => r.status === 'ready').length,
                refused: result.libraries.filter(r => r.status === 'refused').length,
                requestedDatabaseBytes: result.requestedDatabaseBytes, admittedImageBytes: manager.imageBytes,
                elapsedMs: Number(process.hrtime.bigint() - started) / 1e6 }));
            assert.ok(result.libraries.length > 0 && result.libraries.every(r => r.status === 'ready'), 'One or more libraries refused; review evidence');
            if (process.argv.includes('--live-artwork')) {
                // Bounded diagnostic scan of track IDs, not a production search.
                // At most one embedded and one external sample per source.
                for (const row of result.libraries) {
                    if (row.status !== 'ready') continue;
                    const seen = new Set<string>();
                    for (let id = 1; id <= 4096 && seen.size < 2; id++) {
                        const candidate = manager.readArtwork(row.handle,id);
                        if (candidate.status === 'unavailable' || seen.has(candidate.status)) continue;
                        seen.add(candidate.status);
                        const fetched = await acquisition.readArtwork(row.handle,id);
                        console.log(JSON.stringify({ sourceName: row.sourceName, trackId: id,
                            candidate: candidate.status, status: fetched.status,
                            ...(fetched.status === 'ready' ? { origin: fetched.origin, mimeType: fetched.mimeType,
                                bytes: fetched.bytes.length } : { reason: fetched.reason }) }));
                        assert.equal(fetched.status,'ready','Live sample retrieval refused; review evidence');
                    }
                    console.log(JSON.stringify({ sourceName: row.sourceName, sampled: [...seen] }));
                }
                console.log('S3-F10B1D2B live artwork candidate retrieval: PASS (sampled formats only)');
            }
        })().then(resolveDone, rejectDone);
    });
    try {
        await Promise.race([client.connect().then(() => done), done]);
        console.log('S3-F10B1C live acquisition: PASS (snapshot admission only)');
    } finally {
        active = false; clearTimeout(timer); process.removeListener('SIGINT', stop);
        (acquisition as StageS3RemoteLibraryAcquisition | null)?.close();
        manager.close();
        if (client.isConnected) await client.disconnect(); else client.devices.disconnectAll();
        console.log('StageLinQ session disconnected.');
    }
}
async function main(): Promise<void> {
    await selfTest();
    if (process.argv.includes('--live') || process.argv.includes('--live-artwork')) await liveTest();
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
