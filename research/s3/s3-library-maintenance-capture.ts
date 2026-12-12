import * as assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import type { Source } from '../../types';
import type { S3RemoteFileTransfer } from './s3-remote-library-acquisition';
import type { S3StartupView } from './s3-library-startup-runtime';
import type { S3LibraryAssociation } from './s3-library-association';
import type { S3LibraryHandle, StageS3MultiLibraryManager } from './s3-multi-library-manager';

// F10B3B1: setup-only capture of one selected remote database during the
// existing validated inventory refresh. The caller owns the connection and
// serializes ALL operations; normal refreshes do not retain extra bytes.
// No database replacement, settings changes, SD writes or timing authority.
const MAX_BYTES = 128 * 1024 * 1024;
type Inventory = Pick<StageS3MultiLibraryManager, 'list'>;
type Capture = { location: string; sourceName: string; inventorySeen: boolean; expectedSize: number; image: Buffer | null; reads: number };
export type S3MaintenanceCandidate = Readonly<{
    association: S3LibraryAssociation; handle: S3LibraryHandle; bytes: Buffer; timingAuthorized: false
}>;
export type S3DownloadSelection = Readonly<{ deviceToken: string; sourceName: string; remoteInformationUuid: string }>;
export type S3DownloadCandidate = Readonly<{
    selection: S3DownloadSelection; handle: S3LibraryHandle; bytes: Buffer; timingAuthorized: false
}>;
// New-download selection is deliberately separate from maintenance association.
// A saved association, including review-required, blocks first-time download.
export function selectS3Download(view: S3StartupView, selection: S3DownloadSelection): S3DownloadSelection {
    assert.equal(view.remotePhase, 'ready', 'Remote inventory not ready');
    const key = (name: string) => name.normalize('NFC').toLowerCase();
    const matches = view.remoteLibraries.filter(r => r.deviceToken === selection.deviceToken &&
        key(r.sourceName) === key(selection.sourceName));
    assert.equal(matches.length, 1, 'Remote source missing or ambiguous');
    const row = matches[0];
    assert.ok(row.status === 'ready' && row.sourceName === selection.sourceName &&
        row.informationUuid === selection.remoteInformationUuid && row.informationUuid !== null,
        'Remote download identity changed');
    assert.ok(row.association?.status === 'unassociated' && !view.savedAssociations.some(a =>
        a.deviceToken === selection.deviceToken && key(a.sourceName) === key(selection.sourceName)),
        'Remote source already has an association');
    return Object.freeze({ deviceToken: selection.deviceToken, sourceName: selection.sourceName,
        remoteInformationUuid: selection.remoteInformationUuid });
}
function sameAssociation(a: S3LibraryAssociation, b: S3LibraryAssociation): boolean {
    return a.deviceToken === b.deviceToken && a.sourceName === b.sourceName &&
        a.remoteInformationUuid === b.remoteInformationUuid && a.localConfigurationId === b.localConfigurationId &&
        a.localInformationUuid === b.localInformationUuid && a.localDatabasePath === b.localDatabasePath;
}
// Only trusted runtime views can be supplied here, never renderer-selected
// file paths or arbitrary remote names. The actual handle is checked below.
export function selectS3MaintenanceAssociation(view: S3StartupView, configurationId: string): S3LibraryAssociation {
    assert.equal(view.remotePhase, 'ready', 'Remote inventory not ready');
    const bindings = view.savedAssociations.filter(a => a.localConfigurationId === configurationId);
    assert.equal(bindings.length, 1, 'Expected one saved association for the selected local library');
    const a = bindings[0];
    const locals = view.localLibraries.filter(l => l.configurationId === configurationId);
    assert.equal(locals.length, 1, 'Selected local configuration missing or ambiguous');
    const local = locals[0];
    assert.ok(local.status === 'ready' && local.databasePath === a.localDatabasePath &&
        local.informationUuid === a.localInformationUuid, 'Local identity requires review');
    const remotes = view.remoteLibraries.filter(r => r.deviceToken === a.deviceToken && r.sourceName === a.sourceName);
    assert.equal(remotes.length, 1, 'Associated remote source missing or ambiguous');
    const remote = remotes[0];
    assert.ok(remote.status === 'ready' && remote.informationUuid === a.remoteInformationUuid &&
        remote.association?.status === 'associated' && remote.association.localConfigurationId === configurationId,
        'Remote identity or association requires review');
    return Object.freeze({ ...a });
}
export class StageS3MaintenanceCapture {
    private active: Capture | null = null;
    private closed = false;
    public readonly service: S3RemoteFileTransfer;
    public constructor(raw: S3RemoteFileTransfer, private readonly inventory: Inventory,
        private readonly ownerCurrent: () => boolean) {
        this.service = Object.freeze({
            getSources: async (): Promise<Source[]> => {
                this.guard();
                const c = this.active;
                const sources = await raw.getSources(); this.guard();
                if (c && this.active === c) {
                    assert.ok(!c.inventorySeen, 'Duplicate capture inventory'); c.inventorySeen = true;
                    const matches = sources.filter(s => s.name === c.sourceName && s.database.location === c.location);
                    const size = matches.length === 1 ? matches[0].database.size : 0;
                    c.expectedSize = Number.isSafeInteger(size) && size >= 512 && size <= MAX_BYTES ? size : 0;
                }
                return sources;
            },
            getFileSize: async (location: string): Promise<number> => {
                this.guard(); const size = await raw.getFileSize(location); this.guard(); return size;
            },
            getFileRange: async (location: string, offset: number, length: number): Promise<Buffer> => {
                this.guard();
                const c = this.active;
                const bytes = await raw.getFileRange(location, offset, length); this.guard();
                if (c && this.active === c && c.inventorySeen && location === c.location && offset === 0 &&
                    c.expectedSize > 0 && length === c.expectedSize) {
                    c.reads++;
                    c.image = c.reads === 1 && Buffer.isBuffer(bytes) && bytes.length === length ? Buffer.from(bytes) : null;
                }
                return bytes;
            },
            addListener: (event: 'message', listener: (message: { id: number; message: unknown }) => void): unknown => {
                this.guard(); return raw.addListener(event, listener);
            },
            removeListener: (event: 'message', listener: (message: { id: number; message: unknown }) => void): unknown => raw.removeListener(event, listener)
        });
    }
    private guard(): void { assert.ok(!this.closed && this.ownerCurrent(), 'Maintenance transport owner retired'); }
    public async capture(view: S3StartupView, configurationId: string,
        refresh: () => Promise<S3StartupView>): Promise<S3MaintenanceCandidate> {
        const a = selectS3MaintenanceAssociation(view, configurationId);
        const result = await this.captureSelected(a, refresh, next => {
            assert.ok(sameAssociation(a, selectS3MaintenanceAssociation(next, configurationId)), 'Association changed during refresh');
        });
        return Object.freeze({ association: a, handle: result.handle, bytes: result.bytes, timingAuthorized: false });
    }
    public async captureDownload(view: S3StartupView, selection: S3DownloadSelection,
        refresh: () => Promise<S3StartupView>): Promise<S3DownloadCandidate> {
        const a = selectS3Download(view, selection);
        const result = await this.captureSelected(a, refresh, next => { selectS3Download(next, a); });
        return Object.freeze({ selection: a, handle: result.handle, bytes: result.bytes, timingAuthorized: false });
    }
    private async captureSelected(a: S3DownloadSelection, refresh: () => Promise<S3StartupView>,
        checkView: (view: S3StartupView) => void): Promise<{ handle: S3LibraryHandle; bytes: Buffer }> {
        assert.ok(!this.closed && this.ownerCurrent() && this.active === null, 'Capture busy or retired');
        assert.ok(a.sourceName.length > 0 && a.sourceName.length <= 128 && a.sourceName.trim() === a.sourceName &&
            a.sourceName !== '.' && a.sourceName !== '..' && !/[\\/\x00-\x1f\x7f]/.test(a.sourceName), 'Invalid source name');
        const previous = new Set(this.inventory.list());
        const c: Capture = { location: `/${a.sourceName}/Engine Library/Database2/m.db`, sourceName: a.sourceName,
            inventorySeen: false, expectedSize: 0, image: null, reads: 0 };
        this.active = c;
        try {
            const next = await refresh();
            assert.ok(!this.closed && this.active === c && this.ownerCurrent(), 'Capture owner retired');
            checkView(next);
            const matches = this.inventory.list().filter(h => h.scope.kind === 'remote' &&
                h.scope.deviceToken === a.deviceToken && h.scope.sourceName === a.sourceName);
            assert.equal(matches.length, 1, 'Remote snapshot missing or ambiguous');
            const h = matches[0];
            assert.ok(!previous.has(h) && h.informationUuid === a.remoteInformationUuid && h.timingAuthorized === false,
                'Remote snapshot not newly admitted or identity changed');
            const image = c.image;
            assert.ok(c.inventorySeen && c.reads === 1 && image && image.length === h.imageBytes &&
                createHash('sha256').update(image).digest('hex') === h.sha256, 'Captured bytes do not match admitted remote snapshot');
            return { handle: h, bytes: image };
        } finally { c.image = null; if (this.active === c) this.active = null; }
    }
    public close(): void { this.closed = true; if (this.active) this.active.image = null; this.active = null; }
}

// Synthetic transport and trusted runtime fixtures. No native SQLite, real
// database files, StageLinQ hardware or maintenance writes in these controls.
async function selfTest(): Promise<void> {
    const token = randomUUID(), session = randomUUID(), localA = randomUUID(), localB = randomUUID();
    const joe = 'Library A (SD)', nick = 'Library B (SD)';
    const bindings: S3LibraryAssociation[] = [joe, nick].map((sourceName, i) => ({ deviceToken: token, sourceName,
        remoteInformationUuid: randomUUID(), localConfigurationId: i === 0 ? localA : localB,
        localInformationUuid: randomUUID(), localDatabasePath: `/fixture/${i}/Engine Library/Database2/m.db` }));
    const location = (name: string): string => `/${name}/Engine Library/Database2/m.db`;
    const files = new Map([[location(joe), Buffer.alloc(4096, 11)], [location(nick), Buffer.alloc(8192, 22)]]);
    let handles: S3LibraryHandle[] = [], owner = true, fullReads = 0, duplicate = false, mismatch = false, retain = false;
    let changeBinding = false, retire = false;
    const view = (): S3StartupView => ({ remotePhase: 'ready', remoteError: null,
        localLibraries: bindings.map<S3StartupView['localLibraries'][number]>(a => ({ configurationId: a.localConfigurationId, selectedFolder: a.localDatabasePath,
            status: 'ready', reason: null, informationUuid: a.localInformationUuid, imageBytes: 4096,
            databasePath: a.localDatabasePath, artworkFolder: null })),
        remoteLibraries: bindings.map<S3StartupView['remoteLibraries'][number]>(a => ({ sourceName: a.sourceName, status: 'ready', reason: null, deviceToken: token,
            informationUuid: a.remoteInformationUuid, imageBytes: files.get(location(a.sourceName))!.length,
            association: { status: 'associated', reason: null, localConfigurationId: a.localConfigurationId } })),
        savedAssociations: bindings, timingAuthorized: false });
    const raw: S3RemoteFileTransfer = {
        getSources: async () => [...files].map(([p, bytes]) => ({ name: p.split('/')[1], database: { location: p, size: bytes.length } })),
        getFileSize: async p => files.get(p)?.length ?? 0,
        getFileRange: async (p, o, n) => { if (n === files.get(p)?.length) fullReads++; return Buffer.from(files.get(p)?.subarray(o, o + n) ?? Buffer.alloc(0)); },
        addListener: (): void => { }, removeListener: (): void => { }
    };
    const host = new StageS3MaintenanceCapture(raw, { list: () => handles }, () => owner);
    const refresh = async (): Promise<S3StartupView> => {
        const sources = await host.service.getSources(); const next: S3LibraryHandle[] = [];
        for (const s of sources) {
            const { location: p, size } = s.database;
            await host.service.getFileRange(p, 0, 100);
            const image = await host.service.getFileRange(p, 0, size);
            if (duplicate && s.name === joe) await host.service.getFileRange(p, 0, size);
            const a = bindings.find(b => b.sourceName === s.name)!;
            next.push({ scope: { kind: 'remote', sessionId: session, deviceToken: token, sourceName: s.name },
                revision: randomUUID(), informationUuid: a.remoteInformationUuid, imageBytes: image.length,
                sha256: mismatch && s.name === joe ? '0'.repeat(64) : createHash('sha256').update(image).digest('hex'), timingAuthorized: false });
        }
        if (!retain) handles = next;
        if (retire) owner = false;
        if (changeBinding) {
            const v = view(); const changed = { ...bindings[0], localInformationUuid: randomUUID() };
            return { ...v, savedAssociations: [changed, bindings[1]], localLibraries: v.localLibraries.map(l => l.configurationId === localA ? { ...l, informationUuid: changed.localInformationUuid } : l) };
        }
        return view();
    };
    await refresh(); const count = fullReads;
    const a = await host.capture(view(), localA, refresh);
    assert.equal(fullReads - count, 2); assert.equal(a.association.sourceName, joe);
    assert.deepEqual(a.bytes, files.get(location(joe))); a.bytes.fill(0);
    const b = await host.capture(view(), localB, refresh);
    assert.deepEqual(b.bytes, files.get(location(nick))); assert.equal(b.association.sourceName, nick);
    assert.notEqual(a.handle, b.handle); assert.equal(b.timingAuthorized, false);
    console.log('Selected library capture, independent bytes and no additional transfer: PASS');
    await assert.rejects(host.capture(view(), randomUUID(), refresh), /saved association/);
    const v = view(); await assert.rejects(host.capture({ ...v, remotePhase: 'offline' }, localA, refresh), /not ready/);
    await assert.rejects(host.capture({ ...v, localLibraries: v.localLibraries.map<S3StartupView['localLibraries'][number]>(l => ({ ...l, informationUuid: null })) }, localA, refresh), /identity/);
    changeBinding = true; await assert.rejects(host.capture(view(), localA, refresh), /Association changed/); changeBinding = false;
    console.log('Missing, stale and changed association refusal: PASS');
    retain = true; await assert.rejects(host.capture(view(), localA, refresh), /not newly admitted/); retain = false;
    mismatch = true; await assert.rejects(host.capture(view(), localA, refresh), /Captured bytes/); mismatch = false;
    duplicate = true; await assert.rejects(host.capture(view(), localA, refresh), /Captured bytes/); duplicate = false;
    assert.deepEqual((await host.capture(view(), localA, refresh)).bytes, files.get(location(joe)));
    console.log('Stale handle, hash mismatch and duplicate full-read refusal: PASS');
    const selection = { deviceToken: token, sourceName: joe, remoteInformationUuid: bindings[0].remoteInformationUuid };
    const unassociated = (v: S3StartupView): S3StartupView => ({ ...v,
        savedAssociations: v.savedAssociations.filter(a => a.sourceName !== joe),
        remoteLibraries: v.remoteLibraries.map<S3StartupView['remoteLibraries'][number]>(r => r.sourceName === joe ? {
            ...r, association: { status: 'unassociated', reason: 'No association', localConfigurationId: null }
        } : r)
    });
    const firstDownload = () => host.captureDownload(unassociated(view()), selection, async () => unassociated(await refresh()));
    const downloadCount = fullReads;
    const downloaded = await firstDownload();
    assert.equal(fullReads - downloadCount, 2); assert.deepEqual(downloaded.bytes, files.get(location(joe)));
    assert.equal(downloaded.selection.sourceName, joe); assert.equal(downloaded.timingAuthorized, false);
    await assert.rejects(host.captureDownload(view(), selection, refresh), /already has an association/);
    await assert.rejects(host.captureDownload(unassociated(view()), { ...selection, remoteInformationUuid: randomUUID() }, refresh), /identity changed/);
    await assert.rejects(host.captureDownload(unassociated(view()), selection, refresh), /already has an association/);
    retain = true; await assert.rejects(firstDownload(), /not newly admitted/); retain = false;
    mismatch = true; await assert.rejects(firstDownload(), /Captured bytes/); mismatch = false;
    console.log('First-time download: exact unassociated source, fresh bytes and changed association refusal: PASS');
    let release!: () => void; const pause = new Promise<void>(resolve => { release = resolve; });
    const pending = host.capture(view(), localA, async () => { await pause; return refresh(); });
    await assert.rejects(host.capture(view(), localB, refresh), /busy or retired/);
    retire = true; release(); await assert.rejects(pending, /owner retired/);
    host.close(); owner = true; await assert.rejects(host.capture(view(), localA, refresh), /busy or retired/);
    const finalCount = fullReads;
    await assert.rejects(host.service.getSources(), /owner retired/);
    await assert.rejects(host.service.getFileRange(location(joe), 0, 4096), /owner retired/);
    assert.equal(fullReads, finalCount);
    console.log('Concurrent capture and retired owner refusal: PASS');
    console.log('S3-F10B3B1 selected remote maintenance capture: PASS (hardware NONE)');
}
if (require.main === module) selfTest().catch(error => { console.error(error); process.exitCode = 1; });
