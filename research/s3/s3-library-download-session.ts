import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3-multiple-ciphers';
import { StageS3MultiLibraryManager } from './s3-multi-library-manager';
import { StageS3LibraryStartupRuntime } from './s3-library-startup-runtime';
import type { S3StartupView } from './s3-library-startup-runtime';
import { StageS3MaintenanceCapture, selectS3Download } from './s3-library-maintenance-capture';
import type { S3DownloadSelection, S3DownloadCandidate } from './s3-library-maintenance-capture';
import { inspectS3DownloadFolder, installS3DownloadedLibrary } from './s3-library-download-install';
import type { S3DownloadInstallation } from './s3-library-download-install';
import { acquireS3LocalLibrary } from './s3-local-library-acquisition';
import type { S3LocalLibraryConfig } from './s3-local-library-acquisition';
import { inspectS3MaintenanceTarget, listS3DatabaseBackups } from './s3-local-library-maintenance';
import { StageS3RemoteLibraryAcquisition } from './s3-remote-library-acquisition';
import type { S3RemoteFileTransfer } from './s3-remote-library-acquisition';
import type { S3LibrarySettings } from './s3-library-settings';
import type { Source } from '../../types';

import { StageS3LibraryArtworkBatch } from './s3-library-artwork-batch';
import type { S3ArtworkBatchProgress } from './s3-library-artwork-batch';
import { StageS3LibraryArtworkInstall } from './s3-library-artwork-install';
import { createS3ArtworkCheckpoint, readS3ArtworkCheckpoint } from './s3-library-artwork-checkpoint';
import { artworkTestImages } from './s3-library-artwork-image';

// F10B3B3B1: trusted setup-only download approval. The host serializes ALL
// setup operations, excludes dashboard/other database writers, and obtains
// explicit approval for the exact preview before execute. No renderer bytes,
// music files, SD writes or timing authority. Combined execution also requires
// explicit approval for artwork acquisition and local recovery copies.
type Runtime = Pick<StageS3LibraryStartupRuntime, 'snapshot' | 'registerDownloadedLibrary'>;
type Inventory = Pick<StageS3MultiLibraryManager, 'list' | 'listExternalArtwork'>;
type ArtworkReader = Pick<StageS3RemoteLibraryAcquisition, 'readArtwork'>;
export type S3DownloadPreview = Readonly<{
    planId: string; configurationId: string; selectedFolder: string;
    databasePath: string; deviceToken: string; sourceName: string; informationUuid: string;
    sha256: string; imageBytes: number; expiresAt: number; timingAuthorized: false
}>;
export type S3DownloadExecution = Readonly<{
    installation: S3DownloadInstallation; view: S3StartupView; timingAuthorized: false
}>;
export type S3CombinedDownloadExecution = S3DownloadExecution & Readonly<{
    initialCheckpoint: 'verified' | 'unavailable';
    artwork: Readonly<{
        status: 'complete' | 'partial'; installed: number; replaced: number; unchanged: number;
        unavailable: number; retained: number; countsComplete: boolean; reason: string | null;
        timingAuthorized: false
    }>;
}>;
type Pending = {
    preview: S3DownloadPreview; config: S3LocalLibraryConfig;
    candidate: S3DownloadCandidate; ownerCurrent: () => boolean
};
const LIFETIME_MS = 5 * 60 * 1000;
export class StageS3LibraryDownloadSession {
    private pending: Pending | null = null;
    private preparing = false;
    private executing = false;
    private closed = false;
    public constructor(private readonly runtime: Runtime, private readonly inventory: Inventory) { }
    private guard(): void { assert.ok(!this.closed, 'Download session closed'); }
    private start(): void {
        this.guard();
        if (this.pending && Date.now() >= this.pending.preview.expiresAt) this.pending = null;
        assert.ok(!this.preparing && !this.executing && this.pending === null, 'Download already pending');
    }
    private check(candidate: S3DownloadCandidate, ownerCurrent: () => boolean): void {
        this.guard();
        const a = selectS3Download(this.runtime.snapshot(), candidate.selection);
        const h = candidate.handle;
        assert.ok(ownerCurrent() && this.inventory.list().includes(h) && h.scope.kind === 'remote' &&
            h.scope.deviceToken === a.deviceToken && h.scope.sourceName === a.sourceName &&
            h.informationUuid === a.remoteInformationUuid && h.timingAuthorized === false &&
            candidate.timingAuthorized === false, 'Remote owner or snapshot retired');
    }
    public async prepare(selection: S3DownloadSelection, selectedFolder: string,
        capture: Pick<StageS3MaintenanceCapture, 'captureDownload'>,
        refresh: () => Promise<S3StartupView>, ownerCurrent: () => boolean): Promise<S3DownloadPreview> {
        this.start(); this.preparing = true;
        try {
            assert.ok(ownerCurrent(), 'Remote owner retired');
            const view = this.runtime.snapshot();
            const a = selectS3Download(view, selection);
            const folder = inspectS3DownloadFolder(selectedFolder);
            const key = (p: string) => process.platform === 'win32' ? path.normalize(p).toLowerCase() : path.normalize(p);
            assert.ok(!view.localLibraries.some(l => key(l.selectedFolder) === key(folder)), 'Destination already configured');
            const config = Object.freeze({ configurationId: randomUUID(), selectedFolder: folder });
            const candidate = await capture.captureDownload(view, a, refresh);
            this.check(candidate, ownerCurrent);
            assert.ok(candidate.selection.deviceToken === a.deviceToken && candidate.selection.sourceName === a.sourceName &&
                candidate.selection.remoteInformationUuid === a.remoteInformationUuid, 'Captured source changed');
            assert.equal(inspectS3DownloadFolder(folder), folder, 'Destination changed');
            const preview: S3DownloadPreview = Object.freeze({
                planId: randomUUID(), configurationId: config.configurationId,
                selectedFolder: folder, databasePath: path.join(folder, 'Engine Library', 'Database2', 'm.db'),
                deviceToken: a.deviceToken, sourceName: a.sourceName, informationUuid: a.remoteInformationUuid,
                sha256: candidate.handle.sha256, imageBytes: candidate.handle.imageBytes,
                expiresAt: Date.now() + LIFETIME_MS, timingAuthorized: false
            });
            this.pending = { preview, config, candidate, ownerCurrent };
            return preview;
        } finally { this.preparing = false; }
    }
    public cancel(planId: string): void {
        this.guard(); assert.ok(this.pending?.preview.planId === planId, 'Unknown download plan');
        this.pending = null;
    }
    private consume(planId: string): Pending {
        this.guard();
        assert.ok(!this.executing, 'Download already in progress');
        const p = this.pending;
        assert.ok(p && p.preview.planId === planId, 'Unknown download plan');
        this.pending = null;
        assert.ok(Date.now() < p.preview.expiresAt, 'Download plan expired');
        this.check(p.candidate, p.ownerCurrent);
        return p;
    }
    private installAndRegister(p: Pending): S3DownloadExecution {
        this.check(p.candidate, p.ownerCurrent);
        const installation = installS3DownloadedLibrary(this.runtime.snapshot(), this.inventory,
            p.candidate, p.config, p.ownerCurrent);
        // Install has already verified both the active image and recovery copy.
        // Never delete either if registration cannot complete.
        try {
            this.check(p.candidate, p.ownerCurrent);
            const view = this.runtime.registerDownloadedLibrary(installation, p.candidate.handle);
            return Object.freeze({ installation, view, timingAuthorized: false });
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            throw Error(`${reason}; downloaded database and initial backup retained at ${installation.databasePath}; configuration ID ${p.config.configurationId}; backup ${installation.backupName}; inspect before retrying`);
        }
    }
    // Preserve the original database-only interface until the worker opts in.
    public execute(planId: string): S3DownloadExecution {
        return this.installAndRegister(this.consume(planId));
    }
    // Register the protected database first. A registration failure must never
    // start artwork transfer. A later failure must not disguise a committed
    // registration as a failed download or delete the installed files.
    public async executeWithArtwork(planId: string, reader: ArtworkReader,
        progress?: (value: S3ArtworkBatchProgress) => void): Promise<S3CombinedDownloadExecution> {
        const p = this.consume(planId);
        this.executing = true;
        try {
            assert.ok(reader && typeof reader.readArtwork === 'function', 'Remote artwork reader required');
            const manifest = this.inventory.listExternalArtwork(p.candidate.handle);
            assert.ok(manifest.status === 'ready', manifest.status === 'refused' ? manifest.reason : 'Artwork manifest refused');
            const db = this.installAndRegister(p);
            const remote = p.candidate.handle, config = db.installation.configuration;
            let installed = 0, replaced = 0, unchanged = 0, unavailable = 0;
            let countsComplete = true;
            let status: S3CombinedDownloadExecution['artwork']['status'] = 'complete';
            let initialCheckpoint: S3CombinedDownloadExecution['initialCheckpoint'] = 'unavailable';
            const reasons: string[] = [];
            const reportError = (error: unknown): void => {
                status = 'partial'; reasons.push(error instanceof Error ? error.message : String(error));
            };
            const localConfigCurrent = (): boolean => {
                if (this.closed) return false;
                const view = this.runtime.snapshot();
                const rows = view.localLibraries.filter(l => l.configurationId === config.configurationId);
                return rows.length === 1 && rows[0].selectedFolder === config.selectedFolder && rows[0].status === 'ready' &&
                    rows[0].databasePath === db.installation.databasePath && rows[0].informationUuid === db.installation.informationUuid;
            };
            const current = (): boolean => {
                if (!p.ownerCurrent() || !localConfigCurrent() || !this.inventory.list().includes(remote)) return false;
                const a = this.runtime.snapshot().savedAssociations.filter(a => a.localConfigurationId === config.configurationId);
                return a.length === 1 && a[0].deviceToken === p.candidate.selection.deviceToken &&
                    a[0].sourceName === p.candidate.selection.sourceName && a[0].remoteInformationUuid === db.installation.informationUuid &&
                    a[0].localInformationUuid === db.installation.informationUuid && a[0].localDatabasePath === db.installation.databasePath;
            };
            try {
                const local = this.inventory.list().filter(h => h.scope.kind === 'local' && h.scope.configurationId === config.configurationId);
                assert.equal(local.length, 1, 'Installed local snapshot missing or ambiguous');
                const installer = new StageS3LibraryArtworkInstall(this.inventory, config, remote, local[0], db.installation.databasePath, current, planId);
                const batch = new StageS3LibraryArtworkBatch(this.inventory, reader, current);
                try {
                    const transfer = await batch.retrieve(remote, file => {
                        const result = installer.install(file);
                        if (result.status === 'installed') installed++;
                        else if (result.status === 'replaced') replaced++;
                        else unchanged++;
                    }, value => { unavailable = value.unavailable; progress?.(value); });
                    unavailable = transfer.unavailable + transfer.unavailableReferences;
                    if (unavailable > 0) reportError('Some remote artwork unavailable; downloaded files retained');
                } finally { batch.close(); installer.close(); }
            } catch (error) { countsComplete = false; reportError(error); }
            // The initial database backup already exists. Record the actual
            // available artwork, even after an interrupted transfer, without
            // falsely declaring a complete remote copy. No remote connection is
            // needed to capture a stable local recovery checkpoint.
            try {
                assert.ok(localConfigCurrent(), 'Local download configuration retired');
                const expected = { databasePath: db.installation.databasePath, sha256: db.installation.sha256, bytes: db.installation.imageBytes };
                const target = inspectS3MaintenanceTarget(config);
                assert.deepEqual(target, expected, 'Downloaded database changed before checkpoint');
                const checkpoint = createS3ArtworkCheckpoint(config, expected, db.installation.backupName);
                assert.equal(checkpoint.databaseSha256, expected.sha256, 'Initial checkpoint database mismatch');
                initialCheckpoint = 'verified';
            } catch (error) { reportError(error); }
            return Object.freeze({
                ...db, view: this.runtime.snapshot(), initialCheckpoint, artwork: Object.freeze({
                    status, installed, replaced, unchanged, unavailable, retained: 0, countsComplete,
                    reason: reasons.length ? reasons.join('; ') : null, timingAuthorized: false as const
                })
            });
        } finally { this.executing = false; }
    }
    public close(): void { this.closed = true; this.pending = null; }
}

async function selfTest(): Promise<void> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-download-session-'));
    const manager = new StageS3MultiLibraryManager();
    const token = randomUUID(), session = randomUUID();
    const { jpegA, jpegB, png } = artworkTestImages();
    const hashA = Buffer.alloc(20, 7), hashB = Buffer.alloc(20, 8);
    const filenameA = hashA.toString('base64url') + '.jpg', filenameB = hashB.toString('base64url') + '.jpg';
    const fixture = (title: string, uuid: string, art = false): Buffer => {
        const db = new Database(':memory:');
        try {
            db.exec(`CREATE TABLE Information(id INTEGER PRIMARY KEY, uuid TEXT);
                CREATE TABLE Track(id INTEGER PRIMARY KEY,path TEXT,filename TEXT,title TEXT,artist TEXT,album TEXT,albumArtId INTEGER,originDatabaseUuid TEXT,originTrackId INTEGER,length REAL,bpmAnalyzed REAL);
                CREATE TABLE PerformanceData(trackId INTEGER PRIMARY KEY,trackData BLOB,beatData BLOB,quickCues BLOB,loops BLOB);
                CREATE TABLE AlbumArt(id INTEGER PRIMARY KEY,hash BLOB,albumArt BLOB);`);
            db.prepare('INSERT INTO Information VALUES(1,?)').run(uuid);
            db.prepare('INSERT INTO Track(id,path,title) VALUES(1,?,?)').run('Music/Same.flac', title);
            if (art) {
                db.prepare('UPDATE Track SET albumArtId=1 WHERE id=1').run();
                db.prepare('INSERT INTO Track(id,path,albumArtId) VALUES(2,?,2)').run('Music/Second.flac');
                db.prepare('INSERT INTO Track(id,path,albumArtId) VALUES(3,?,3)').run('Music/Embedded.flac');
                const insert = db.prepare('INSERT INTO AlbumArt VALUES(?,?,?)');
                insert.run(1, hashA, null); insert.run(2, hashB, null); insert.run(3, null, png);
            }
            return db.serialize();
        } finally { db.close(); }
    };
    const selection = (sourceName: string): S3DownloadSelection => ({ deviceToken: token, sourceName, remoteInformationUuid: randomUUID() });
    const A = selection('A (SD)'), B = selection('B (SD)'), C = selection('C (SD)');
    const a = fixture('A', A.remoteInformationUuid), b = fixture('B', B.remoteInformationUuid), c = fixture('C', C.remoteInformationUuid);
    const files = new Map([[`/${A.sourceName}/Engine Library/Database2/m.db`, a], [`/${B.sourceName}/Engine Library/Database2/m.db`, b], [`/${C.sourceName}/Engine Library/Database2/m.db`, c]]);
    const D = selection('D (SD)'), E = selection('E (SD)'), F = selection('F (SD)'), G = selection('G (SD)');
    const H = selection('H (SD)'), I = selection('I (SD)');
    for (const sel of [D, E, F, G, H, I]) files.set(`/${sel.sourceName}/Engine Library/Database2/m.db`, fixture(sel.sourceName, sel.remoteInformationUuid, true));
    const artPath = (sel: S3DownloadSelection, filename: string) => `/${sel.sourceName}/Engine Library/Artwork/${filename}`;
    const artworks = new Map<string, Buffer>([[artPath(D, filenameA), jpegA], [artPath(D, filenameB), jpegB],
    [artPath(E, filenameA), jpegB], [artPath(F, filenameA), jpegA], [artPath(F, filenameB), jpegB],
    [artPath(G, filenameA), jpegA], [artPath(G, filenameB), jpegB],
    [artPath(H, filenameA), jpegA], [artPath(H, filenameB), jpegB], [artPath(I, filenameA), jpegA], [artPath(I, filenameB), jpegB]]);
    const artReads: string[] = [];
    let saved: S3LibrarySettings = { version: 1, localLibraries: [], associations: [] };
    let saves = 0, fail = false, owner = true;
    const runtime = new StageS3LibraryStartupRuntime(manager, config => acquireS3LocalLibrary(manager, config), saved,
        next => { if (fail) throw Error('Injected settings failure'); saved = next; saves++; });
    const emitter = new EventEmitter();
    const raw: S3RemoteFileTransfer = {
        getSources: async (): Promise<Source[]> => {
            const sources = [...files].map(([location, bytes]) => ({ name: location.split('/')[1], database: { location, size: bytes.length } }));
            emitter.emit('message', { id: 3, message: { sources: sources.map(s => s.name) } }); return sources;
        },
        getFileSize: async p => (files.get(p) ?? artworks.get(p))?.length ?? 0,
        getFileRange: async (p, o, n) => {
            if (p.includes('/Artwork/')) artReads.push(p);
            return Buffer.from((files.get(p) ?? artworks.get(p))!.subarray(o, o + n));
        },
        addListener: (event, listener) => emitter.addListener(event, listener),
        removeListener: (event, listener) => emitter.removeListener(event, listener)
    };
    const capture = new StageS3MaintenanceCapture(raw, manager, () => owner);
    const remote = new StageS3RemoteLibraryAcquisition(manager, capture.service, session, token);
    const refresh = () => runtime.refreshRemote(remote);
    const downloads = new StageS3LibraryDownloadSession(runtime, manager);
    const prepare = (s: S3DownloadSelection, folder: string) => downloads.prepare(s, path.join(root, folder), capture, refresh, () => owner);
    try {
        await refresh();
        const p = await prepare(A, 'A'); assert.equal(fs.existsSync(p.selectedFolder), false); assert.equal(saves, 0);
        assert.throws(() => downloads.execute(randomUUID()), /Unknown/);
        await assert.rejects(prepare(B, 'B'), /pending/);
        downloads.cancel(p.planId); assert.throws(() => downloads.execute(p.planId), /Unknown/);
        const stale = await prepare(A, 'A'); await refresh(); assert.throws(() => downloads.execute(stale.planId), /retired/);
        const offline = await prepare(A, 'A'); owner = false; assert.throws(() => downloads.execute(offline.planId), /retired/); owner = true;
        const occupied = await prepare(A, 'A'); fs.mkdirSync(occupied.selectedFolder); assert.throws(() => downloads.execute(occupied.planId), /already exists/); fs.rmdirSync(occupied.selectedFolder);
        assert.equal(saves, 0); assert.equal(fs.existsSync(p.selectedFolder), false);
        console.log('Read-only preview, cancellation, stale connection and occupied destination refusal: PASS');
        const pa = await prepare(A, 'A'); const ra = downloads.execute(pa.planId);
        assert.equal(saves, 1); assert.equal(saved.localLibraries[0].configurationId, pa.configurationId);
        assert.equal(saved.associations[0].localConfigurationId, pa.configurationId);
        assert.equal(ra.view.remoteLibraries.find(r => r.sourceName === A.sourceName)?.association?.status, 'associated');
        assert.deepEqual(fs.readFileSync(ra.installation.databasePath), a);
        const backups = listS3DatabaseBackups(ra.installation.configuration); assert.equal(backups.length, 1);
        assert.deepEqual(fs.readFileSync(path.join(path.dirname(ra.installation.databasePath), backups[0].name)), a);
        assert.throws(() => downloads.execute(pa.planId), /Unknown/);
        await assert.rejects(prepare(A, 'Duplicate'), /already has an association/);
        const rb = downloads.execute((await prepare(B, 'B')).planId);
        assert.equal(saves, 2); assert.equal(saved.localLibraries.length, 2); assert.equal(saved.associations.length, 2);
        assert.deepEqual(fs.readFileSync(rb.installation.databasePath), b); assert.deepEqual(fs.readFileSync(ra.installation.databasePath), a);
        console.log('Independent downloads, one atomic settings save per library and permanent backup IDs: PASS');
        const pc = await prepare(C, 'C'); fail = true;
        assert.throws(() => downloads.execute(pc.planId), /settings failure.*initial backup retained/);
        assert.equal(saved.localLibraries.length, 2); assert.equal(runtime.snapshot().savedAssociations.length, 2);
        assert.ok(!manager.list().some(h => h.scope.kind === 'local' && h.scope.configurationId === pc.configurationId));
        assert.deepEqual(fs.readFileSync(pc.databasePath), c);
        const recovery = listS3DatabaseBackups({ configurationId: pc.configurationId, selectedFolder: pc.selectedFolder });
        assert.equal(recovery.length, 1); assert.deepEqual(fs.readFileSync(path.join(path.dirname(pc.databasePath), recovery[0].name)), c);
        console.log('Settings failure preserves database and verified backup without publishing partial configuration: PASS');
        fail = false;
        // The original database-only path is unchanged. Exercise the combined
        // path with real manifests and the existing synthetic remote adapter.
        const pd = await prepare(D, 'D'); const progress: number[] = [];
        let release!: () => void, entered!: () => void;
        const pause = new Promise<void>(resolve => { release = resolve; });
        const started = new Promise<void>(resolve => { entered = resolve; });
        const delayed: ArtworkReader = { readArtwork: async (h, id) => { entered(); await pause; return remote.readArtwork(h, id); } };
        const transfer = downloads.executeWithArtwork(pd.planId, delayed, v => progress.push(v.processed));
        await started;
        try { await assert.rejects(prepare(E, 'E'), /pending/); assert.throws(() => downloads.execute(pd.planId), /in progress/); }
        finally { release(); }
        const rd = await transfer;
        assert.equal(rd.artwork.status, 'complete'); assert.equal(rd.artwork.installed, 2); assert.equal(rd.initialCheckpoint, 'verified');
        assert.deepEqual(progress, [0, 1, 2]); assert.equal(saves, 3);
        const checkpoint = (r: S3CombinedDownloadExecution) => readS3ArtworkCheckpoint(r.installation.configuration, r.installation.backupName);
        const recoveryPath = (r: S3CombinedDownloadExecution, name: string) => path.join(path.dirname(r.installation.databasePath), r.installation.backupName + '.artwork', name);
        assert.equal(checkpoint(rd).embeddedReferences, 1); assert.equal(checkpoint(rd).files.length, 2);
        assert.deepEqual(fs.readFileSync(recoveryPath(rd, filenameA)), jpegA);
        assert.deepEqual(fs.readFileSync(recoveryPath(rd, filenameB)), jpegB);
        const re = await downloads.executeWithArtwork((await prepare(E, 'E')).planId, remote);
        assert.equal(re.artwork.status, 'partial'); assert.equal(re.artwork.unavailable, 1); assert.equal(re.artwork.countsComplete, true);
        assert.equal(re.initialCheckpoint, 'verified'); assert.equal(checkpoint(re).files[1].sha256, null);
        assert.deepEqual(fs.readFileSync(recoveryPath(re, filenameA)), jpegB);
        assert.deepEqual(fs.readFileSync(recoveryPath(rd, filenameA)), jpegA);
        assert.deepEqual(artReads, [artPath(D, filenameA), artPath(D, filenameB), artPath(E, filenameA)]);
        console.log('Combined independent first-time downloads, progress, embedded exclusion and verified initial checkpoints: PASS');
        let attempts = 0;
        const interrupted: ArtworkReader = { readArtwork: async (h, id) => { if (++attempts === 2) throw Error('Injected artwork interruption'); return remote.readArtwork(h, id); } };
        const rf = await downloads.executeWithArtwork((await prepare(F, 'F')).planId, interrupted);
        assert.equal(rf.artwork.status, 'partial'); assert.equal(rf.artwork.countsComplete, false); assert.equal(rf.artwork.installed, 1);
        assert.match(rf.artwork.reason ?? '', /Injected artwork interruption/); assert.equal(rf.initialCheckpoint, 'verified');
        assert.equal(checkpoint(rf).files[1].sha256, null); assert.equal(rf.view.savedAssociations.length, 5);
        assert.deepEqual(fs.readFileSync(recoveryPath(rf, filenameA)), jpegA);
        console.log('Interrupted artwork download retains registered database, available artwork and partial recovery checkpoint: PASS');
        const pg = await prepare(G, 'G'); fail = true; const readsBefore = artReads.length;
        await assert.rejects(downloads.executeWithArtwork(pg.planId, remote), /settings failure.*initial backup retained/);
        assert.equal(artReads.length, readsBefore); assert.equal(saved.localLibraries.length, 5);
        assert.equal(fs.readdirSync(path.join(pg.selectedFolder, 'Engine Library', 'Artwork')).length, 0);
        console.log('Combined settings failure prevents artwork transfer and preserves database recovery: PASS');
        fail = false;
        const ph = await prepare(H, 'H');
        const rh = await downloads.executeWithArtwork(ph.planId, remote, v => {
            if (v.processed === v.total) {
                const backups = listS3DatabaseBackups({ configurationId: ph.configurationId, selectedFolder: ph.selectedFolder });
                assert.equal(backups.length, 1);
                fs.mkdirSync(path.join(path.dirname(ph.databasePath), backups[0].name + '.artwork'));
            }
        });
        assert.equal(rh.artwork.installed, 2); assert.equal(rh.artwork.countsComplete, true); assert.equal(rh.artwork.status, 'partial');
        assert.equal(rh.initialCheckpoint, 'unavailable'); assert.match(rh.artwork.reason ?? '', /EEXIST/);
        assert.throws(() => checkpoint(rh), /Incomplete/); assert.equal(saved.localLibraries.length, 6);
        const pi = await prepare(I, 'I');
        const ri = await downloads.executeWithArtwork(pi.planId, remote, v => { if (v.processed === 1) owner = false; });
        assert.equal(ri.artwork.status, 'partial'); assert.equal(ri.artwork.countsComplete, false); assert.equal(ri.artwork.installed, 1);
        assert.equal(ri.initialCheckpoint, 'verified'); assert.equal(checkpoint(ri).files[1].sha256, null);
        owner = true;
        console.log('Checkpoint failure reports partial success; retired remote permits local recovery only: PASS');
        const pending = await prepare(C, 'Closed'); downloads.close();
        assert.throws(() => downloads.execute(pending.planId), /closed/); assert.equal(fs.existsSync(pending.selectedFolder), false);
        console.log('Closed session invalidates pending download: PASS');
    } finally { downloads.close(); capture.close(); runtime.close(); fs.rmSync(root, { recursive: true, force: true }); }
    console.log('S3-F10B3B3B1 download confirmation and registration: PASS (temporary fixtures, hardware NONE)');
    console.log('S3-F10B3B4C3B2 combined first-time downloads: PASS (temporary fixtures, hardware NONE)');
}
if (require.main === module) selfTest().catch(error => { console.error(error); process.exitCode = 1; });
