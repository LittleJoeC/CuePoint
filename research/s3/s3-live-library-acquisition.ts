import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { S3LibraryHandle, S3LibraryTrack, StageS3MultiLibraryManager } from './s3-multi-library-manager';
import type { S3RemoteRefreshResult, StageS3RemoteLibraryAcquisition } from './s3-remote-library-acquisition';
import { resolveS3LiveLibraryTrack } from './s3-live-library-resolver';
import type { S3LiveLibraryContext, S3LiveLibraryResolution } from './s3-live-library-resolver';
import type { S3SourceSnapshot } from './s3-source-controller';

// F10C2: ONE live owner, ONE borrowed FileTransfer acquisition adapter.
// The caller owns the StageLinQ connection and must exclude all other
// FileTransfer users. This coordinator owns its dedicated snapshot manager.
// Closing it does not close the live clock or the StageLinQ connection.
// No disk writes, local fallback, recording changes or timing authorization.
type Manager = Pick<StageS3MultiLibraryManager, 'list' | 'prepareTrackIndex' | 'readTrackByPath' | 'remove' | 'close'>;
type Acquisition = Pick<StageS3RemoteLibraryAcquisition, 'refresh' | 'close'>;
type Phase = 'waiting' | 'loading' | 'ready' | 'failed' | 'closed';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type S3LiveLibraryRow = Readonly<
    {
        sourceName: string; status: 'ready'; informationUuid: string | null; imageBytes: number;
        uniquePaths: number; ambiguousPaths: number; skippedRows: number
    } |
    { sourceName: string; status: 'refused'; reason: string }
>;
export type S3LiveLibraryInventory = Readonly<{
    phase: Phase; reason: string | null; libraries: readonly S3LiveLibraryRow[];
    timingAuthorized: false
}>;
function message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
function nameKey(name: string): string { return name.normalize('NFC').toLowerCase().normalize('NFC'); }

export class StageS3LiveLibraryAcquisition {
    private phase: Phase = 'waiting';
    private failure: string | null = null;
    private rows: readonly S3LiveLibraryRow[] = [];
    private admitted = new Set<S3LibraryHandle>();
    private busy = false;
    private retired = false;
    private readonly context: S3LiveLibraryContext;
    public constructor(private readonly manager: Manager, private readonly acquisition: Acquisition,
        context: S3LiveLibraryContext, private readonly ownerToken: number,
        private readonly getOwner: () => S3SourceSnapshot) {
        assert.ok(UUID.test(context.sessionId) && UUID.test(context.deviceToken), 'Invalid live library context');
        assert.ok(Number.isSafeInteger(ownerToken) && ownerToken > 0, 'Invalid source token');
        assert.equal(manager.list().length, 0, 'Live acquisition requires an empty dedicated manager');
        this.context = Object.freeze({ sessionId: context.sessionId.toLowerCase(), deviceToken: context.deviceToken.toLowerCase() });
    }
    private ownerCurrent(): boolean {
        const owner = this.getOwner();
        return owner.mode === 'live' && owner.token === this.ownerToken &&
            (owner.status === 'connecting' || owner.status === 'ready');
    }
    private retire(phase: 'failed' | 'closed', failure: string | null): void {
        if (this.retired) return;
        this.retired = true; this.phase = phase; this.failure = failure;
        this.rows = []; this.admitted.clear();
        try { this.acquisition.close(); } finally { this.manager.close(); }
    }
    private checkOwner(): boolean {
        if (this.retired) return false;
        if (!this.ownerCurrent()) { this.retire('closed', 'Live source owner ended'); return false; }
        return true;
    }
    private owns(h: S3LibraryHandle): boolean {
        const s = h.scope;
        return s.kind === 'remote' && s.sessionId.toLowerCase() === this.context.sessionId &&
            s.deviceToken.toLowerCase() === this.context.deviceToken;
    }
    // Prepare outside telemetry callbacks. Reads are disabled during refresh.
    // Any failed transport or inconsistent inventory retires this adapter;
    // never issue another request on the possibly poisoned FileTransfer service.
    public async refresh(): Promise<S3LiveLibraryInventory> {
        assert.ok(this.checkOwner(), 'Live library acquisition retired');
        assert.ok(!this.busy, 'Live library refresh already in progress');
        this.busy = true; this.phase = 'loading'; this.failure = null;
        this.rows = []; this.admitted.clear();
        try {
            // Explicitly invalidate old revisions even if the adapter refuses.
            for (const h of this.manager.list()) this.manager.remove(h);
            const result = await this.acquisition.refresh();
            assert.ok(this.checkOwner(), 'Live source owner ended during acquisition');
            const active = this.manager.list();
            const ready = result.libraries.filter((r): r is Extract<S3RemoteRefreshResult['libraries'][number], { status: 'ready' }> => r.status === 'ready');
            assert.ok(active.length === ready.length && new Set(ready.map(r => r.handle)).size === ready.length &&
                ready.every(r => active.includes(r.handle) && this.owns(r.handle) &&
                    r.handle.scope.kind === 'remote' && r.handle.scope.sourceName === r.sourceName), 'Inconsistent remote snapshot inventory');
            const counts = new Map<string, number>();
            for (const row of result.libraries) {
                const key = nameKey(row.sourceName); counts.set(key, (counts.get(key) ?? 0) + 1);
            }
            const next: S3LiveLibraryRow[] = [];
            for (const row of result.libraries) {
                if (row.status === 'refused') { next.push(Object.freeze({ ...row })); continue; }
                const h = row.handle;
                if (counts.get(nameKey(row.sourceName)) !== 1) {
                    this.manager.remove(h);
                    next.push({ sourceName: row.sourceName, status: 'refused', reason: 'Ambiguous source name' }); continue;
                }
                const index = this.manager.prepareTrackIndex(h);
                if (index.status === 'refused') {
                    this.manager.remove(h);
                    next.push({ sourceName: row.sourceName, status: 'refused', reason: index.reason }); continue;
                }
                this.admitted.add(h);
                next.push({
                    sourceName: row.sourceName, status: 'ready', informationUuid: h.informationUuid,
                    imageBytes: h.imageBytes, uniquePaths: index.uniquePaths, ambiguousPaths: index.ambiguousPaths,
                    skippedRows: index.skippedRows
                });
            }
            assert.ok(this.checkOwner(), 'Live source owner ended during indexing');
            this.rows = Object.freeze(next.map(r => Object.freeze(r)));
            this.phase = 'ready';
            return this.snapshot();
        } catch (error) {
            this.retire('failed', message(error));
            throw error;
        } finally { this.busy = false; }
    }
    public snapshot(): S3LiveLibraryInventory {
        this.checkOwner();
        // No raw handles or file paths are exposed through this diagnostic view.
        return Object.freeze({
            phase: this.phase, reason: this.failure,
            libraries: this.rows, timingAuthorized: false as const
        });
    }
    public isCurrent(handle: S3LibraryHandle): boolean {
        return this.checkOwner() && this.phase === 'ready' && this.admitted.has(handle) && this.manager.list().includes(handle);
    }
    public resolve(networkPath: string | null): S3LiveLibraryResolution {
        if (!this.checkOwner() || this.phase !== 'ready') return { status: 'unavailable', reason: 'SOURCE_UNAVAILABLE' };
        const result = resolveS3LiveLibraryTrack(this.manager, this.context, networkPath);
        if (result.status === 'resolved' && !this.isCurrent(result.handle)) return { status: 'unavailable', reason: 'STALE_SNAPSHOT' };
        return result;
    }
    public close(): void { this.retire('closed', null); }
}

// No native SQLite or networking is loaded by the deterministic tests.
async function selfTest(): Promise<void> {
    const sessionId = randomUUID(), deviceToken = randomUUID(), informationUuid = randomUUID();
    const context = { sessionId, deviceToken };
    const ownerToken = 8;
    let owner: S3SourceSnapshot = { mode: 'live', token: ownerToken, status: 'connecting', error: null };
    let handles: S3LibraryHandle[] = [], indexed = new Set<S3LibraryHandle>(), managerClosed = false;
    let closeCount = 0, refreshCount = 0, fail = false, badIndex = false, duplicate = false, wrongScope = false;
    let pause: Promise<void> | null = null;
    const trackPath = 'Music/shared &amp; track.flac';
    const manager: Manager = {
        list: () => handles.slice(),
        remove: h => { const found = handles.includes(h); handles = handles.filter(x => x !== h); indexed.delete(h); return found; },
        close: () => { handles = []; indexed.clear(); managerClosed = true; },
        prepareTrackIndex: h => {
            if (badIndex && h.scope.kind === 'remote' && h.scope.sourceName === 'Library B (SD)') return { status: 'refused', reason: 'Index budget' };
            indexed.add(h); return { status: 'ready', uniquePaths: 1, ambiguousPaths: 0, skippedRows: 0 };
        },
        readTrackByPath: (h, p): S3LibraryTrack | null => indexed.has(h) && handles.includes(h) && p === trackPath && h.scope.kind === 'remote' ?
            { id: 1, path: p, title: h.scope.sourceName, artist: 'Same artist', album: null, artworkId: 1 } : null
    };
    const adapter: Acquisition = {
        close: () => { closeCount++; handles = []; indexed.clear(); },
        refresh: async () => {
            refreshCount++;
            if (pause) await pause;
            if (closeCount) throw Error('Adapter closed');
            if (fail) throw Error('Transport failure');
            const names = duplicate ? ['Library A (SD)', 'library a (SD)', 'Library B (SD)'] : ['Library A (SD)', 'Library B (SD)'];
            const libraries: S3RemoteRefreshResult['libraries'][number][] = names.map(sourceName => {
                const h: S3LibraryHandle = Object.freeze({
                    scope: Object.freeze({
                        kind: 'remote' as const,
                        sessionId: wrongScope ? randomUUID() : sessionId, deviceToken, sourceName
                    }), revision: randomUUID(),
                    informationUuid, sha256: 'a'.repeat(64), imageBytes: 4096, timingAuthorized: false as const
                });
                handles.push(h);
                return { status: 'ready', sourceName, handle: h, databasePath: `/${sourceName}/Engine Library/Database2/m.db` };
            });
            libraries.push({ status: 'refused', sourceName: 'Missing (USB)', reason: 'Missing database' });
            return { libraries, requestedDatabaseBytes: names.length * 4096 };
        }
    };
    const make = () => new StageS3LiveLibraryAcquisition(manager, adapter, context, ownerToken, () => owner);
    const key = (name: string) => `net://${deviceToken}/${name}/Engine Library/${trackPath}`;
    const joe = key('Library A (SD)'), nick = key('Library B (SD)');
    const runtime = make();
    try {
        assert.equal(runtime.resolve(joe).status, 'unavailable');
        let view = await runtime.refresh();
        owner = { ...owner, status: 'ready' };
        assert.deepEqual(view.libraries.map(r => r.status), ['ready', 'ready', 'refused']);
        const a = runtime.resolve(joe), b = runtime.resolve(nick);
        assert.ok(a.status === 'resolved' && b.status === 'resolved');
        assert.notEqual(a.handle, b.handle); assert.equal(a.track.id, b.track.id);
        assert.equal(a.track.title, 'Library A (SD)'); assert.equal(b.track.title, 'Library B (SD)');
        assert.equal(runtime.resolve(nick.replace('&amp;', '&')).status, 'unavailable');
        assert.equal(view.timingAuthorized, false); assert.ok(!JSON.stringify(view).includes('"handle"'));
        console.log('Independent snapshot acquisition, index preparation and exact track resolution: PASS');
        let release!: () => void;
        pause = new Promise<void>(resolve => { release = resolve; });
        const pending = runtime.refresh();
        assert.equal(runtime.snapshot().phase, 'loading'); assert.equal(runtime.resolve(joe).status, 'unavailable');
        assert.equal(runtime.isCurrent(a.handle), false);
        await assert.rejects(runtime.refresh(), /already in progress/);
        release(); await pending; pause = null;
        const replacement = runtime.resolve(joe);
        assert.ok(replacement.status === 'resolved' && replacement.handle !== a.handle);
        assert.equal(runtime.isCurrent(replacement.handle), true);
        console.log('Exclusive refresh, stale revision invalidation and replacement: PASS');
        badIndex = true; view = await runtime.refresh();
        assert.deepEqual(view.libraries.map(r => r.status), ['ready', 'refused', 'refused']);
        assert.equal(runtime.resolve(joe).status, 'resolved'); assert.equal(runtime.resolve(nick).status, 'unavailable');
        badIndex = false; duplicate = true; view = await runtime.refresh();
        assert.deepEqual(view.libraries.map(r => r.status), ['refused', 'refused', 'ready', 'refused']);
        assert.equal(runtime.resolve(joe).status, 'unavailable'); assert.equal(runtime.resolve(nick).status, 'resolved');
        console.log('Index refusal and ambiguous source isolation: PASS');
        fail = true; await assert.rejects(runtime.refresh(), /Transport failure/);
        assert.equal(runtime.snapshot().phase, 'failed'); assert.equal(runtime.resolve(nick).status, 'unavailable');
        assert.equal(handles.length, 0); assert.ok(managerClosed); assert.equal(closeCount, 1);
        const count = refreshCount; await assert.rejects(runtime.refresh(), /retired/); assert.equal(refreshCount, count);
        runtime.close(); assert.equal(closeCount, 1);
        console.log('Transport failure retirement without retry: PASS');
    } finally { runtime.close(); }
    closeCount = 0; fail = false; duplicate = false; managerClosed = false;
    const stale = make();
    try {
        let release!: () => void;
        pause = new Promise<void>(resolve => { release = resolve; });
        const pending = stale.refresh(); const rejected = assert.rejects(pending, /ended|closed/);
        owner = { ...owner, token: ownerToken + 1, status: 'disconnected' };
        assert.equal(stale.snapshot().phase, 'closed'); release(); await rejected; pause = null;
        assert.equal(stale.snapshot().libraries.length, 0); assert.equal(handles.length, 0);
        assert.equal(closeCount, 1); assert.ok(managerClosed);
    } finally { stale.close(); }
    closeCount = 0; owner = { ...owner, token: ownerToken, status: 'ready' }; wrongScope = true;
    const wrong = make();
    try {
        await assert.rejects(wrong.refresh(), /Inconsistent/);
        assert.equal(wrong.snapshot().phase, 'failed'); assert.equal(handles.length, 0);
    } finally { wrong.close(); }
    console.log('Owner transition, late completion and foreign snapshot refusal: PASS');
    console.log('S3-F10C2 live library acquisition coordinator: PASS (hardware NONE)');
}
if (require.main === module) selfTest().catch(error => { console.error(error); process.exitCode = 1; });
