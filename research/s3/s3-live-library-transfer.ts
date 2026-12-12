import * as assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import type { Source } from '../../types';
import type { S3LibraryHandle } from './s3-multi-library-manager';
import type { S3RemoteFileTransfer } from './s3-remote-library-acquisition';
import { artworkTestImages, jpegCandidateAccepted, MAX_S3_ARTWORK_BYTES } from './s3-library-artwork-image';

// F10C3B1: one borrowed transport, one initial inventory acquisition, and
// serialized artwork transactions. The legacy pinned catalog gets only an
// owned, hash-verified copy of its own admitted database. It never downloads
// the database again, never sees another library, and never owns the wire.
// No new StageLinQ session, file writes, cross-library cache or timing trust.
type LegacyService = Pick<S3RemoteFileTransfer, 'getSources' | 'getFileSize' | 'getFileRange'>;
type Context = Readonly<{ sessionId: string; deviceToken: string; legacySourceName: string | null }>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_LEGACY_DB = 4 * 1024 * 1024; // existing F9B8 catalog limit
const HEADER = 100;
const JPEG_NAME = /^[A-Za-z0-9_-]{27}\.jpg$/;
const MAX_QUEUED = 16;

export class StageS3LiveLibraryTransfer {
    private readonly dbPath: string;
    private readonly artRoot: string;
    private readonly context: Context;
    private state: 'waiting' | 'refreshing' | 'ready' | 'closed' = 'waiting';
    private phase: 'refresh' | 'artwork' | null = null;
    private queue: Promise<void> = Promise.resolve();
    private queued = 0;
    private expectedSize = 0;
    private captured: Buffer | null = null;
    private legacy: { handle: S3LibraryHandle; image: Buffer } | null = null;
    private stagedJpeg: { path: string; bytes: Buffer } | null = null;
    public readonly service: S3RemoteFileTransfer;

    public constructor(raw: S3RemoteFileTransfer, context: Context,
        private readonly ownerCurrent: () => boolean,
        private readonly handleCurrent: (h: S3LibraryHandle) => boolean) {
        assert.ok(UUID.test(context.sessionId) && UUID.test(context.deviceToken), 'Invalid transfer context');
        const name = context.legacySourceName;
        assert.ok(name === null || (name.length > 0 && name.length <= 128 && name.trim() === name && name !== '.' && name !== '..' &&
            !/[\\/\x00-\x1f\x7f]/.test(name)), 'Invalid legacy source name');
        this.context = Object.freeze({ ...context, sessionId: context.sessionId.toLowerCase(), deviceToken: context.deviceToken.toLowerCase() });
        this.dbPath = name === null ? '' : `/${name}/Engine Library/Database2/m.db`;
        this.artRoot = name === null ? '' : `/${name}/Engine Library/Artwork/`;
        this.service = Object.freeze({
            getSources: async (): Promise<Source[]> => {
                this.guard('refresh');
                const rows = await raw.getSources(); this.guard('refresh');
                const matching = name === null ? [] : rows.filter(r => r.name === name && r.database.location === this.dbPath);
                const size = matching.length === 1 ? matching[0].database.size : 0;
                this.expectedSize = Number.isSafeInteger(size) && size >= 4096 && size <= MAX_LEGACY_DB ? size : 0;
                this.captured = null;
                return rows;
            },
            getFileSize: async (location: string): Promise<number> => {
                this.guard(); const size = await raw.getFileSize(location); this.guard(); return size;
            },
            getFileRange: async (location: string, offset: number, length: number): Promise<Buffer> => {
                this.guard(); const bytes = await raw.getFileRange(location, offset, length); this.guard();
                if (this.phase === 'refresh' && location === this.dbPath && offset === 0 &&
                    this.expectedSize > 0 && length === this.expectedSize && Buffer.isBuffer(bytes) && bytes.length === length) {
                    this.captured = Buffer.from(bytes);
                }
                return bytes;
            },
            addListener: (event: 'message', listener: (message: { id: number; message: unknown }) => void): unknown => {
                this.guard('refresh'); return raw.addListener(event, listener);
            },
            // Removal must still work after a failed or retired request.
            removeListener: (event: 'message', listener: (message: { id: number; message: unknown }) => void): unknown =>
                raw.removeListener(event, listener)
        });
    }
    private current(): boolean {
        if (this.state === 'closed') return false;
        if (!this.ownerCurrent()) { this.close(); return false; }
        return true;
    }
    public get ready(): boolean { return this.current() && this.state === 'ready'; }
    private guard(expected?: 'refresh' | 'artwork'): void {
        assert.ok(this.current() && this.phase !== null && (!expected || this.phase === expected), 'FileTransfer not owned by a current transaction');
    }
    // The acquisition coordinator uses service ONLY inside this operation.
    // resolveLegacyHandle must select a CURRENT, admitted/indexed handle
    // from the exact initial acquisition. Null preserves other libraries.
    public async refresh<T>(operation: () => Promise<T>, resolveLegacyHandle: () => S3LibraryHandle | null): Promise<T> {
        assert.ok(this.current() && this.state === 'waiting', 'Initial library refresh already attempted or retired');
        this.state = 'refreshing'; this.phase = 'refresh';
        try {
            const result = await operation(); this.guard('refresh');
            const handle = resolveLegacyHandle();
            const image = this.captured;
            if (handle && image && handle.scope.kind === 'remote' &&
                handle.scope.sessionId.toLowerCase() === this.context.sessionId &&
                handle.scope.deviceToken.toLowerCase() === this.context.deviceToken &&
                handle.scope.sourceName === this.context.legacySourceName &&
                handle.imageBytes === image.length && this.handleCurrent(handle) &&
                createHash('sha256').update(image).digest('hex') === handle.sha256) {
                this.legacy = { handle, image };
            }
            this.guard('refresh'); this.state = 'ready'; return result;
        } catch (error) { this.close(); throw error; }
        finally { this.captured = null; this.expectedSize = 0; this.phase = null; }
    }
    // The display adapter wraps acquisition.readArtwork in this function.
    // Entire transactions, not merely individual RPCs, are serialized.
    // A rejected operation retires the borrowed transport for metadata use.
    public artwork<T>(operation: () => Promise<T>): Promise<T> {
        if (!this.current() || this.state !== 'ready') return Promise.reject(Error('Live library transfer not ready'));
        if (this.queued >= MAX_QUEUED) return Promise.reject(Error('Live library transfer queue full'));
        this.queued++;
        const work = this.queue.then(async (): Promise<T> => {
            assert.ok(this.current() && this.state === 'ready', 'Live library transfer retired');
            this.phase = 'artwork';
            try { const result = await operation(); this.guard('artwork'); return result; }
            catch (error) { this.close(); throw error; }
            finally { this.phase = null; }
        }).finally(() => { this.queued--; });
        this.queue = work.then((): void => { }, (): void => { });
        return work;
    }
    private legacyCurrent(): boolean {
        return this.current() && this.state === 'ready' && this.legacy !== null && this.handleCurrent(this.legacy.handle);
    }
    private legacyArtworkPath(location: string): boolean {
        return location.startsWith(this.artRoot) && JPEG_NAME.test(location.slice(this.artRoot.length));
    }
    // Trusted old sidecar only. This is NOT a general FileTransfer proxy.
    // The old sidecar independently verifies row membership and JPEG names.
    // Its size+range protocol is emulated from one bounded full read so it
    // cannot interleave physical requests with a new display transaction.
    public legacyService(): LegacyService | null {
        if (!this.legacyCurrent()) return null;
        return Object.freeze({
            getSources: async (): Promise<Source[]> => this.legacyCurrent() ? [{
                name: this.context.legacySourceName,
                database: { location: this.dbPath, size: this.legacy!.image.length }
            }] : [],
            getFileSize: async (location: string): Promise<number> => {
                this.stagedJpeg = null;
                if (!this.legacyCurrent()) return 0;
                if (location === this.dbPath) return this.legacy!.image.length;
                if (!this.legacyArtworkPath(location)) return 0;
                return this.artwork(async (): Promise<number> => {
                    if (!this.legacyCurrent()) return 0;
                    const size = await this.service.getFileSize(location);
                    if (!Number.isSafeInteger(size) || size < 16 || size > MAX_S3_ARTWORK_BYTES) return 0;
                    const bytes = await this.service.getFileRange(location, 0, size);
                    const after = await this.service.getFileSize(location);
                    if (!this.legacyCurrent() || !Buffer.isBuffer(bytes) || bytes.length !== size || after !== size || !jpegCandidateAccepted(bytes)) return 0;
                    this.stagedJpeg = { path: location, bytes: Buffer.from(bytes) }; return size;
                });
            },
            getFileRange: async (location: string, offset: number, length: number): Promise<Buffer> => {
                if (!this.legacyCurrent() || offset !== 0) return Buffer.alloc(0);
                if (location === this.dbPath && (length === HEADER || length === this.legacy!.image.length))
                    return Buffer.from(this.legacy!.image.subarray(0, length));
                const staged = this.stagedJpeg; this.stagedJpeg = null;
                if (!this.legacyArtworkPath(location) || !staged || staged.path !== location || staged.bytes.length !== length) return Buffer.alloc(0);
                return Buffer.from(staged.bytes);
            }
        });
    }
    public close(): void {
        this.state = 'closed'; this.captured = null; this.expectedSize = 0; this.legacy = null; this.stagedJpeg = null;
    }
}

async function selfTest(): Promise<void> {
    const context = { sessionId: randomUUID(), deviceToken: randomUUID(), legacySourceName: 'Library A (SD)' };
    const dbPath = '/Library A (SD)/Engine Library/Database2/m.db';
    const otherPath = '/Library B (SD)/Engine Library/Database2/m.db';
    const artPath = '/Library A (SD)/Engine Library/Artwork/' + 'A'.repeat(27) + '.jpg';
    const nickArt = artPath.replace('Library A', 'Library B');
    const image = Buffer.alloc(4096, 1), other = Buffer.alloc(8192, 2);
    const jpeg = artworkTestImages().jpegA;
    const h: S3LibraryHandle = {
        scope: { kind: 'remote', sessionId: context.sessionId, deviceToken: context.deviceToken, sourceName: context.legacySourceName },
        revision: randomUUID(), informationUuid: randomUUID(), sha256: createHash('sha256').update(image).digest('hex'), imageBytes: image.length, timingAuthorized: false
    };
    let owner = true, handle = true, fail = false, pause: Promise<void> | null = null, reads = 0, inFlight = 0, peak = 0;
    const files = new Map([[dbPath, image], [otherPath, other], [artPath, jpeg], [nickArt, artworkTestImages().jpegB]]);
    const raw: S3RemoteFileTransfer = {
        getSources: async () => [{ name: context.legacySourceName, database: { location: dbPath, size: image.length } },
        { name: 'Library B (SD)', database: { location: otherPath, size: other.length } }],
        getFileSize: async location => files.get(location)?.length ?? 0,
        getFileRange: async (location, offset, length) => {
            reads++; peak = Math.max(peak, ++inFlight);
            try { if (pause) await pause; if (fail) throw Error('Wire failure'); return Buffer.from(files.get(location)?.subarray(offset, offset + length) ?? Buffer.alloc(0)); }
            finally { inFlight--; }
        },
        addListener: (): void => { }, removeListener: (): void => { }
    };
    const make = (current: S3LibraryHandle = h) => new StageS3LiveLibraryTransfer(raw, context, () => owner, candidate => handle && candidate === current);
    async function initialize(t: StageS3LiveLibraryTransfer, candidate: S3LibraryHandle | null = h): Promise<void> {
        await t.refresh(async (): Promise<void> => {
            await t.service.getSources(); await t.service.getFileRange(dbPath, 0, image.length);
            await t.service.getFileRange(otherPath, 0, other.length);
        }, () => candidate);
    }
    const t = make();
    await assert.rejects(t.service.getSources(), /not owned/);
    await initialize(t);
    const old = t.legacyService(); assert.ok(old);
    const initialReads = reads;
    assert.deepEqual(await old.getSources(), [{ name: context.legacySourceName, database: { location: dbPath, size: image.length } }]);
    const owned = await old.getFileRange(dbPath, 0, image.length); owned.fill(0);
    assert.deepEqual(await old.getFileRange(dbPath, 0, image.length), image);
    assert.deepEqual(await old.getFileRange(dbPath, 0, HEADER), image.subarray(0, HEADER));
    assert.equal((await old.getFileRange(otherPath, 0, other.length)).length, 0);
    assert.equal(await old.getFileSize(nickArt), 0); assert.equal(reads, initialReads);
    await assert.rejects(t.refresh(async (): Promise<void> => { }, () => h), /already attempted/);
    console.log('Verified pinned snapshot reuse, independent sources and no second database download: PASS');
    let release!: () => void; pause = new Promise<void>(r => { release = r; });
    const first = t.artwork(async () => t.service.getFileRange(nickArt, 0, files.get(nickArt)!.length));
    await Promise.resolve();
    const second = old.getFileSize(artPath); await Promise.resolve();
    assert.equal(inFlight, 1); release();
    assert.deepEqual(await first, files.get(nickArt)); assert.equal(await second, jpeg.length);
    assert.deepEqual(await old.getFileRange(artPath, 0, jpeg.length), jpeg);
    assert.equal((await old.getFileRange(artPath, 0, jpeg.length)).length, 0);
    assert.equal(peak, 1); pause = null;
    console.log('Serialized full artwork transactions, legacy JPEG staging and replay refusal: PASS');
    handle = false; assert.equal(await old.getFileSize(dbPath), 0); assert.equal(t.legacyService(), null);
    handle = true; t.close();
    const wrongHash = { ...h, sha256: '0'.repeat(64) };
    const invalid = make(wrongHash); await initialize(invalid, wrongHash);
    assert.equal(invalid.legacyService(), null); assert.ok(invalid.ready); invalid.close();
    const foreign: S3LibraryHandle = { ...h, scope: { kind: 'remote', sessionId: context.sessionId, deviceToken: context.deviceToken, sourceName: 'Library B (SD)' } };
    const wrongScope = make(foreign); await initialize(wrongScope, foreign);
    assert.equal(wrongScope.legacyService(), null); assert.ok(wrongScope.ready); wrongScope.close();
    console.log('Stale and mismatched legacy snapshot refusal: PASS');
    const broken = make(); await initialize(broken); fail = true;
    const pending = broken.artwork(() => broken.service.getFileRange(nickArt, 0, 1));
    const blocked = broken.artwork(() => broken.service.getFileRange(artPath, 0, 1));
    const results = await Promise.allSettled([pending, blocked]); assert.ok(results.every(r => r.status === 'rejected'));
    assert.equal(broken.legacyService(), null); assert.equal(broken.ready, false); fail = false;
    const ended = make(); await initialize(ended);
    pause = new Promise<void>(r => { release = r; });
    const late = ended.artwork(() => ended.service.getFileRange(nickArt, 0, 1));
    await Promise.resolve(); owner = false; release(); await assert.rejects(late, /not owned/);
    assert.equal(ended.legacyService(), null);
    console.log('Transport failure retirement and late completion rejection: PASS');
    console.log('S3-F10C3B1 exclusive live library transfer: PASS (hardware NONE)');
}
if (require.main === module) selfTest().catch(error => { console.error(error); process.exitCode = 1; });
