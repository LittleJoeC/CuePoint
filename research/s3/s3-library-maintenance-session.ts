import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3-multiple-ciphers';
import { createS3DatabaseRecoveryBackup, inspectS3MaintenanceTarget, listS3DatabaseBackups, restoreS3LocalFromBackup, updateS3LocalWithRemote } from './s3-local-library-maintenance';
import type { S3DatabaseBackup, S3MaintenanceTarget, S3MaintenanceResult } from './s3-local-library-maintenance';
import { StageS3MaintenanceCapture, selectS3MaintenanceAssociation } from './s3-library-maintenance-capture';
import type { S3MaintenanceCandidate } from './s3-library-maintenance-capture';
import type { S3LibraryAssociation } from './s3-library-association';
import { StageS3LibraryStartupRuntime } from './s3-library-startup-runtime';
import type { S3StartupView } from './s3-library-startup-runtime';
import { acquireS3LocalLibrary } from './s3-local-library-acquisition';
import type { S3LocalLibraryConfig } from './s3-local-library-acquisition';
import { StageS3MultiLibraryManager } from './s3-multi-library-manager';
import { StageS3RemoteLibraryAcquisition } from './s3-remote-library-acquisition';
import type { S3RemoteFileTransfer } from './s3-remote-library-acquisition';
import type { Source } from '../../types';
import { createS3ArtworkCheckpoint, readS3ArtworkCheckpoint } from './s3-library-artwork-checkpoint';
import { restoreS3ArtworkFromCheckpoint } from './s3-library-artwork-restore';
import { StageS3LibraryArtworkBatch } from './s3-library-artwork-batch';
import type { S3ArtworkBatchProgress } from './s3-library-artwork-batch';
import { StageS3LibraryArtworkInstall } from './s3-library-artwork-install';
import { artworkTestImages } from './s3-library-artwork-image';

// F10B3B2A: trusted setup-only maintenance session. No renderer paths or bytes,
// no auto-sync, SD writes, settings writes or timing authority. The setup worker
// must serialize requests and require explicit operator approval with Engine DJ
// closed. A plan is single-use; only its public preview leaves this session.
type Runtime = Pick<StageS3LibraryStartupRuntime, 'snapshot' | 'refreshLocal'>;
type Inventory = Pick<StageS3MultiLibraryManager, 'list' | 'listExternalArtwork'>;
type ArtworkReader = Pick<StageS3RemoteLibraryAcquisition, 'readArtwork'>;
export type S3CombinedMaintenanceExecution = S3MaintenanceExecution & Readonly<{
    recoveryBackupName: string;
    outgoingCheckpoint: 'verified' | 'database-unreadable';
    artwork: Readonly<{
        status: 'complete' | 'partial' | 'database-only';
        installed: number; replaced: number; unchanged: number; unavailable: number;
        retained: number; countsComplete: boolean; reason: string | null; timingAuthorized: false
    }>;
}>;
// Only ENOENT means an older backup has no artwork checkpoint. An existing
// incomplete or tampered checkpoint must be refused before changing m.db.
function hasCheckpoint(databasePath: string, backupName: string): boolean {
    try { fs.lstatSync(path.join(path.dirname(databasePath), backupName + '.artwork')); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
// Distinguish an unreadable outgoing DB from a failed artwork checkpoint.
// Verify the already-created backup again before attempting SQLite admission.
// No external writers may be active; the recovery primitive owns the backup.
function outgoingDatabaseReadable(config: S3LocalLibraryConfig, target: S3MaintenanceTarget, backup: S3DatabaseBackup): boolean {
    const file = path.join(path.dirname(target.databasePath), backup.name);
    assert.equal(path.relative(fs.realpathSync(file), file), '', 'Recovery backup redirected');
    const fd = fs.openSync(file, 'r');
    let image: Buffer;
    try {
        const before = fs.fstatSync(fd, { bigint: true });
        assert.ok(before.isFile() && before.size === BigInt(backup.bytes), 'Recovery backup changed');
        image = Buffer.alloc(backup.bytes);
        for (let offset = 0; offset < image.length;) {
            const count = fs.readSync(fd, image, offset, image.length - offset, offset);
            assert.ok(count > 0, 'Recovery backup truncated'); offset += count;
        }
        const after = fs.fstatSync(fd, { bigint: true });
        assert.ok(before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs,
            'Recovery backup changed');
        assert.equal(createHash('sha256').update(image).digest('hex'), backup.sha256, 'Recovery backup hash mismatch');
    } finally { fs.closeSync(fd); }
    const manager = new StageS3MultiLibraryManager();
    try { return manager.admit({ kind: 'local', configurationId: config.configurationId }, image).status === 'ready'; }
    finally { manager.close(); }
}
const PLAN_LIFETIME_MS = 5 * 60 * 1000;
export type S3MaintenancePreview = Readonly<{
    planId: string; operation: 'update' | 'restore'; configurationId: string;
    databasePath: string; previousSha256: string; previousBytes: number;
    candidateSha256: string; candidateBytes: number; sourceName: string | null;
    backupName: string | null; expiresAt: number; timingAuthorized: false
}>;
export type S3MaintenanceExecution = Readonly<{
    result: S3MaintenanceResult; view: S3StartupView; timingAuthorized: false
}>;
type Pending = { preview: S3MaintenancePreview; config: S3LocalLibraryConfig; target: S3MaintenanceTarget } &
    ({ kind: 'update'; candidate: S3MaintenanceCandidate; ownerCurrent: () => boolean } |
    { kind: 'restore'; backup: S3DatabaseBackup });
function equalAssociation(a: S3LibraryAssociation, b: S3LibraryAssociation): boolean {
    return a.deviceToken === b.deviceToken && a.sourceName === b.sourceName &&
        a.remoteInformationUuid === b.remoteInformationUuid && a.localConfigurationId === b.localConfigurationId &&
        a.localInformationUuid === b.localInformationUuid && a.localDatabasePath === b.localDatabasePath;
}
function configuration(view: S3StartupView, id: string): S3LocalLibraryConfig {
    const matches = view.localLibraries.filter(l => l.configurationId === id);
    assert.equal(matches.length, 1, 'Selected local configuration missing or ambiguous');
    return Object.freeze({ configurationId: id, selectedFolder: matches[0].selectedFolder });
}
function sameTarget(a: S3MaintenanceTarget, b: S3MaintenanceTarget): boolean {
    return a.databasePath === b.databasePath && a.sha256 === b.sha256 && a.bytes === b.bytes;
}
export class StageS3LibraryMaintenanceSession {
    private pending: Pending | null = null;
    private preparing = false;
    private executing = false;
    private closed = false;
    public constructor(private readonly runtime: Runtime, private readonly inventory: Inventory) { }
    private guard(): void { assert.ok(!this.closed, 'Maintenance session closed'); }
    private start(): void {
        this.guard();
        if (this.pending && Date.now() >= this.pending.preview.expiresAt) this.pending = null;
        assert.ok(!this.preparing && !this.executing && !this.pending, 'Maintenance operation already pending');
    }
    private checkLocal(view: S3StartupView, config: S3LocalLibraryConfig, expected: S3MaintenanceTarget,
        association: S3LibraryAssociation): void {
        assert.equal(configuration(view, config.configurationId).selectedFolder, config.selectedFolder, 'Local configuration changed');
        assert.ok(equalAssociation(association, selectS3MaintenanceAssociation(view, config.configurationId)), 'Association changed');
        assert.equal(expected.databasePath, association.localDatabasePath, 'Local database path changed');
        const local = this.inventory.list().filter(h => h.scope.kind === 'local' && h.scope.configurationId === config.configurationId);
        assert.equal(local.length, 1, 'Local snapshot missing or ambiguous');
        assert.ok(local[0].sha256 === expected.sha256 && local[0].imageBytes === expected.bytes &&
            local[0].informationUuid === association.localInformationUuid && local[0].timingAuthorized === false,
            'Local snapshot does not match the selected destination');
        assert.ok(sameTarget(expected, inspectS3MaintenanceTarget(config)), 'Destination changed since preparation');
    }
    private checkRemote(candidate: S3MaintenanceCandidate, ownerCurrent: () => boolean): void {
        assert.ok(ownerCurrent() && this.inventory.list().includes(candidate.handle), 'Remote owner or snapshot retired');
        const s = candidate.handle.scope, a = candidate.association;
        assert.ok(s.kind === 'remote' && s.deviceToken === a.deviceToken && s.sourceName === a.sourceName &&
            candidate.handle.informationUuid === a.remoteInformationUuid && candidate.timingAuthorized === false &&
            candidate.handle.timingAuthorized === false, 'Remote candidate identity changed');
    }
    public async prepareUpdate(configurationId: string, capture: Pick<StageS3MaintenanceCapture, 'capture'>,
        refreshRemote: () => Promise<S3StartupView>, ownerCurrent: () => boolean): Promise<S3MaintenancePreview> {
        this.start(); this.preparing = true;
        try {
            assert.ok(ownerCurrent(), 'Remote owner retired');
            const initial = this.runtime.refreshLocal();
            const config = configuration(initial, configurationId);
            const association = selectS3MaintenanceAssociation(initial, configurationId);
            const target = inspectS3MaintenanceTarget(config);
            this.checkLocal(initial, config, target, association);
            const candidate = await capture.capture(initial, configurationId, refreshRemote);
            this.guard();
            assert.ok(equalAssociation(association, candidate.association), 'Captured association changed');
            this.checkRemote(candidate, ownerCurrent);
            this.checkLocal(this.runtime.snapshot(), config, target, association);
            const preview: S3MaintenancePreview = Object.freeze({
                planId: randomUUID(), operation: 'update', configurationId, databasePath: target.databasePath,
                previousSha256: target.sha256, previousBytes: target.bytes, candidateSha256: candidate.handle.sha256,
                candidateBytes: candidate.handle.imageBytes, sourceName: association.sourceName, backupName: null,
                expiresAt: Date.now() + PLAN_LIFETIME_MS, timingAuthorized: false
            });
            this.pending = { kind: 'update', preview, config, target, candidate, ownerCurrent };
            return preview;
        } finally { this.preparing = false; }
    }
    public listBackups(configurationId: string): readonly S3DatabaseBackup[] {
        this.guard();
        return listS3DatabaseBackups(configuration(this.runtime.snapshot(), configurationId));
    }
    public prepareRestore(configurationId: string, backupName: string): S3MaintenancePreview {
        this.start();
        const config = configuration(this.runtime.snapshot(), configurationId);
        const target = inspectS3MaintenanceTarget(config);
        const matches = listS3DatabaseBackups(config).filter(b => b.name === backupName);
        assert.equal(matches.length, 1, 'Backup not listed for selected configuration');
        const backup = matches[0];
        const preview: S3MaintenancePreview = Object.freeze({
            planId: randomUUID(), operation: 'restore', configurationId, databasePath: target.databasePath,
            previousSha256: target.sha256, previousBytes: target.bytes, candidateSha256: backup.sha256,
            candidateBytes: backup.bytes, sourceName: null, backupName: backup.name,
            expiresAt: Date.now() + PLAN_LIFETIME_MS, timingAuthorized: false
        });
        this.pending = { kind: 'restore', preview, config, target, backup };
        return preview;
    }
    public cancel(planId: string): void {
        this.guard(); assert.ok(this.pending && this.pending.preview.planId === planId, 'Unknown maintenance plan');
        this.pending = null;
    }
    // Single-use approval consumed before any disk mutation. The same checks
    // protect database-only callers and the combined setup-only workflow.
    private consume(planId: string): Pending {
        this.guard();
        assert.ok(!this.executing, 'Maintenance operation already in progress');
        const p = this.pending;
        assert.ok(p && p.preview.planId === planId, 'Unknown maintenance plan');
        this.pending = null;
        this.validatePending(p);
        return p;
    }
    private validatePending(p: Pending): void {
        this.guard();
        assert.ok(Date.now() < p.preview.expiresAt, 'Maintenance plan expired');
        const view = this.runtime.snapshot();
        assert.equal(configuration(view, p.config.configurationId).selectedFolder, p.config.selectedFolder, 'Local configuration changed');
        assert.ok(sameTarget(p.target, inspectS3MaintenanceTarget(p.config)), 'Destination changed since preparation');
        if (p.kind === 'update') {
            this.checkRemote(p.candidate, p.ownerCurrent);
            this.checkLocal(view, p.config, p.target, p.candidate.association);
        } else {
            const backups = listS3DatabaseBackups(p.config).filter(b => b.name === p.backup.name);
            assert.ok(backups.length === 1 && backups[0].bytes === p.backup.bytes && backups[0].sha256 === p.backup.sha256,
                'Selected backup changed since preparation');
        }
    }
    private executeDatabase(p: Pending, recoveryBackupName?: string): S3MaintenanceExecution {
        this.validatePending(p);
        let result: S3MaintenanceResult;
        try {
            result = p.kind === 'update' ? updateS3LocalWithRemote(p.config, p.target, p.candidate.handle, p.candidate.bytes, recoveryBackupName) :
                restoreS3LocalFromBackup(p.config, p.target, p.backup.name, recoveryBackupName);
        } catch (error) { this.runtime.refreshLocal(); throw error; }
        return Object.freeze({ result, view: this.runtime.refreshLocal(), timingAuthorized: false });
    }
    // Existing database-only interface retained until the setup worker opts in.
    public execute(planId: string): S3MaintenanceExecution {
        return this.executeDatabase(this.consume(planId));
    }
    // Trusted setup host only. Explicit approval must cover database AND artwork.
    // Pre-mutation failures refuse the entire operation. After database commit,
    // artwork failures return partial success with the exact undo backup.
    public async executeWithArtwork(planId: string, reader?: ArtworkReader,
        progress?: (value: S3ArtworkBatchProgress) => void): Promise<S3CombinedMaintenanceExecution> {
        const p = this.consume(planId);
        this.executing = true;
        try {
            let restoreArtwork = false;
            if (p.kind === 'restore') {
                restoreArtwork = hasCheckpoint(p.target.databasePath, p.backup.name);
                if (restoreArtwork) readS3ArtworkCheckpoint(p.config, p.backup.name);
            } else {
                assert.ok(reader, 'Remote artwork reader required');
                const manifest = this.inventory.listExternalArtwork(p.candidate.handle);
                assert.ok(manifest.status === 'ready', manifest.status === 'refused' ? manifest.reason : 'Artwork manifest refused');
            }
            const recovery = createS3DatabaseRecoveryBackup(p.config, p.target);
            const readable = outgoingDatabaseReadable(p.config, p.target, recovery);
            assert.ok(readable || p.kind === 'restore', 'Outgoing database unreadable');
            if (readable) createS3ArtworkCheckpoint(p.config, p.target, recovery.name);
            const db = this.executeDatabase(p, recovery.name);
            let installed = 0, replaced = 0, unchanged = 0, unavailable = 0, retained = 0;
            let status: S3CombinedMaintenanceExecution['artwork']['status'] = 'complete';
            let reason: string | null = null;
            let countsComplete = true;
            try {
                if (p.kind === 'restore') {
                    if (!restoreArtwork) {
                        status = 'database-only'; reason = 'Selected backup has no artwork checkpoint; existing artwork retained';
                    } else {
                        const restored = restoreS3ArtworkFromCheckpoint(p.config, inspectS3MaintenanceTarget(p.config), p.backup.name, planId);
                        for (const row of restored.files) {
                            if (row.status === 'installed') installed++;
                            else if (row.status === 'replaced') replaced++;
                            else if (row.status === 'unchanged') unchanged++;
                            else if (row.status === 'missing-retained') retained++;
                            else unavailable++;
                        }
                        if (unavailable > 0 || retained > 0) {
                            status = 'partial';
                            reason = 'Checkpoint contained missing artwork; existing files retained';
                        }
                    }
                } else {
                    const remote = p.candidate.handle;
                    const local = this.inventory.list().filter(h => h.scope.kind === 'local' && h.scope.configurationId === p.config.configurationId);
                    assert.equal(local.length, 1, 'Installed local snapshot missing or ambiguous');
                    const current = (): boolean => !this.closed && p.ownerCurrent();
                    const installer = new StageS3LibraryArtworkInstall(this.inventory, p.config, remote, local[0], db.result.databasePath, current, planId);
                    const batch = new StageS3LibraryArtworkBatch(this.inventory, reader!, current);
                    try {
                        const transfer = await batch.retrieve(remote, file => {
                            const r = installer.install(file);
                            if (r.status === 'installed') installed++;
                            else if (r.status === 'replaced') replaced++;
                            else unchanged++;
                        }, value => { unavailable = value.unavailable; progress?.(value); });
                        unavailable = transfer.unavailable + transfer.unavailableReferences;
                        if (unavailable > 0) { status = 'partial'; reason = 'Some remote artwork unavailable; local files retained'; }
                    } finally { batch.close(); installer.close(); }
                }
            } catch (error) {
                status = 'partial'; countsComplete = false; reason = error instanceof Error ? error.message : String(error);
            }
            return Object.freeze({
                ...db, view: this.runtime.snapshot(), recoveryBackupName: recovery.name,
                outgoingCheckpoint: readable ? 'verified' : 'database-unreadable', artwork: Object.freeze({
                    status, installed, replaced, unchanged, unavailable, retained, countsComplete, reason, timingAuthorized: false as const
                })
            });
        } finally { this.executing = false; }
    }
    public close(): void { this.closed = true; this.pending = null; }
}

async function selfTest(): Promise<void> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-maintenance-session-'));
    const manager = new StageS3MultiLibraryManager();
    const token = randomUUID(), sessionId = randomUUID();
    const fixture = (title: string, uuid: string): Buffer => {
        const db = new Database(':memory:');
        try {
            db.exec(`CREATE TABLE Information(id INTEGER PRIMARY KEY, uuid TEXT);
                CREATE TABLE Track(id INTEGER PRIMARY KEY,path TEXT,filename TEXT,title TEXT,artist TEXT,album TEXT,albumArtId INTEGER,originDatabaseUuid TEXT,originTrackId INTEGER,length REAL,bpmAnalyzed REAL);
                CREATE TABLE PerformanceData(trackId INTEGER PRIMARY KEY,trackData BLOB,beatData BLOB,quickCues BLOB,loops BLOB);
                CREATE TABLE AlbumArt(id INTEGER PRIMARY KEY,hash BLOB,albumArt BLOB);`);
            db.prepare('INSERT INTO Information VALUES(1,?)').run(uuid);
            db.prepare('INSERT INTO Track(id,path,title,albumArtId) VALUES(1,?,?,1)').run('Music/Same.flac', title);
            db.prepare('INSERT INTO AlbumArt(id,hash) VALUES(1,?)').run(Buffer.alloc(20, 7));
            return db.serialize();
        } finally { db.close(); }
    };
    const localUuidA = randomUUID(), remoteUuidA = randomUUID(), localUuidB = randomUUID(), remoteUuidB = localUuidB;
    const a = fixture('Local A', localUuidA), b = fixture('Local B', localUuidB), ra = fixture('Remote A', remoteUuidA), rb = b;
    const create = (name: string, image: Buffer) => {
        const selectedFolder = path.join(root, name), dir = path.join(selectedFolder, 'Engine Library', 'Database2');
        fs.mkdirSync(dir, { recursive: true }); const file = path.join(dir, 'm.db'); fs.writeFileSync(file, image);
        return { config: { configurationId: randomUUID(), selectedFolder }, file };
    };
    const A = create('A', a), B = create('B', b);
    const bindings: S3LibraryAssociation[] = [
        {
            deviceToken: token, sourceName: 'A (SD)', remoteInformationUuid: remoteUuidA, localConfigurationId: A.config.configurationId,
            localInformationUuid: localUuidA, localDatabasePath: fs.realpathSync(A.file)
        },
        {
            deviceToken: token, sourceName: 'B (SD)', remoteInformationUuid: remoteUuidB, localConfigurationId: B.config.configurationId,
            localInformationUuid: localUuidB, localDatabasePath: fs.realpathSync(B.file)
        }
    ];
    const runtime = new StageS3LibraryStartupRuntime(manager, c => acquireS3LocalLibrary(manager, c),
        { version: 1, localLibraries: [A.config, B.config], associations: bindings });
    const emitter = new EventEmitter();
    const files = new Map([['/A (SD)/Engine Library/Database2/m.db', ra], ['/B (SD)/Engine Library/Database2/m.db', rb]]);
    let owner = true;
    const service: S3RemoteFileTransfer = {
        getSources: async (): Promise<Source[]> => {
            emitter.emit('message', { id: 3, message: { sources: ['A (SD)', 'B (SD)'] } });
            return [...files].map(([location, bytes]) => ({ name: location.split('/')[1], database: { location, size: bytes.length } }));
        },
        getFileSize: async location => files.get(location)?.length ?? 0,
        getFileRange: async (location, offset, length) => Buffer.from(files.get(location)!.subarray(offset, offset + length)),
        addListener: (event, listener) => emitter.addListener(event, listener),
        removeListener: (event, listener) => emitter.removeListener(event, listener)
    };
    const capture = new StageS3MaintenanceCapture(service, manager, () => owner);
    const remote = new StageS3RemoteLibraryAcquisition(manager, capture.service, sessionId, token);
    const refresh = () => runtime.refreshRemote(remote);
    const maintenance = new StageS3LibraryMaintenanceSession(runtime, manager);
    const idA = A.config.configurationId, idB = B.config.configurationId;
    const prepare = () => maintenance.prepareUpdate(idA, capture, refresh, () => owner);
    try {
        runtime.refreshLocal(); await refresh();
        const first = await prepare(); assert.equal(first.sourceName, 'A (SD)');
        assert.deepEqual(fs.readFileSync(A.file), a); assert.equal(maintenance.listBackups(idA).length, 0);
        assert.throws(() => maintenance.execute(randomUUID()), /Unknown/);
        await assert.rejects(prepare(), /already pending/);
        maintenance.cancel(first.planId); assert.throws(() => maintenance.execute(first.planId), /Unknown/);
        const stale = await prepare(); fs.writeFileSync(A.file, fixture('Local edited', localUuidA));
        assert.throws(() => maintenance.execute(stale.planId), /Destination changed/);
        assert.equal(maintenance.listBackups(idA).length, 0); fs.writeFileSync(A.file, a);
        console.log('Read-only preview, explicit single-use confirmation, cancellation and stale destination refusal: PASS');
        const retired = await prepare(); owner = false;
        assert.throws(() => maintenance.execute(retired.planId), /retired/); owner = true;
        const changed = await prepare(); await refresh();
        assert.throws(() => maintenance.execute(changed.planId), /retired/);
        const p = await prepare(); const result = maintenance.execute(p.planId);
        assert.equal(result.result.status, 'replaced'); assert.ok(result.result.backupName);
        assert.deepEqual(fs.readFileSync(A.file), ra); assert.deepEqual(fs.readFileSync(B.file), b);
        assert.deepEqual(fs.readFileSync(path.join(path.dirname(A.file), result.result.backupName)), a);
        assert.equal(result.view.remoteLibraries.find(r => r.sourceName === 'A (SD)')?.association?.status, 'review-required');
        assert.equal(result.view.remoteLibraries.find(r => r.sourceName === 'B (SD)')?.association?.status, 'associated');
        assert.throws(() => maintenance.execute(p.planId), /Unknown/);
        console.log('Fresh associated update, retired remote refusal, verified backup and independent UUID review: PASS');
        runtime.disconnectRemote(); owner = false;
        assert.throws(() => maintenance.prepareRestore(idB, result.result.backupName!), /not listed/);
        const restore = maintenance.prepareRestore(idA, result.result.backupName);
        assert.deepEqual(fs.readFileSync(A.file), ra);
        const recovered = maintenance.execute(restore.planId); assert.ok(recovered.result.backupName);
        assert.deepEqual(fs.readFileSync(A.file), a); assert.deepEqual(fs.readFileSync(B.file), b);
        assert.deepEqual(fs.readFileSync(path.join(path.dirname(A.file), recovered.result.backupName)), ra);
        assert.equal(maintenance.listBackups(idA).length, 2); assert.equal(maintenance.listBackups(idB).length, 0);
        fs.writeFileSync(A.file, Buffer.alloc(0)); runtime.refreshLocal();
        const repair = maintenance.execute(maintenance.prepareRestore(idA, result.result.backupName).planId);
        assert.ok(repair.result.backupName); assert.equal(fs.statSync(path.join(path.dirname(A.file), repair.result.backupName)).size, 0);
        assert.deepEqual(fs.readFileSync(A.file), a);
        console.log('Offline restore, undo backup, corrupt destination recovery and foreign backup refusal: PASS');
        // Legacy controls above used database-only calls. Exercise the new
        // combined path without altering those contracts or real libraries.
        owner = true;
        const { jpegA, jpegB } = artworkTestImages();
        const filename = Buffer.alloc(20, 7).toString('base64url') + '.jpg';
        const artworkFolder = path.join(path.dirname(path.dirname(A.file)), 'Artwork');
        fs.mkdirSync(artworkFolder);
        const artwork = path.join(artworkFolder, filename);
        fs.writeFileSync(artwork, jpegA);
        // The previous disconnect closes the original acquisition. Re-admit
        // using a fresh synthetic adapter on the same explicit source.
        const nextCapture = new StageS3MaintenanceCapture(service, manager, () => owner);
        const nextRemote = new StageS3RemoteLibraryAcquisition(manager, nextCapture.service, randomUUID(), token);
        const nextRefresh = () => runtime.refreshRemote(nextRemote);
        const nextPrepare = () => maintenance.prepareUpdate(idA, nextCapture, nextRefresh, () => owner);
        let fetches = 0, failArtwork = false;
        const reader: ArtworkReader = {
            readArtwork: async (handle, trackId) => {
                assert.ok(handle.scope.kind === 'remote' && ['A (SD)', 'B (SD)'].includes(handle.scope.sourceName));
                assert.equal(trackId, 1); fetches++;
                if (failArtwork) throw Error('Injected artwork failure');
                return { status: 'ready', origin: 'external-remote', artworkId: 1, mimeType: 'image/jpeg', bytes: jpegB };
            }
        };
        try {
            await nextRefresh();
            const preview = await nextPrepare();
            const combined = await maintenance.executeWithArtwork(preview.planId, reader);
            assert.equal(combined.artwork.status, 'complete'); assert.equal(combined.artwork.replaced, 1);
            assert.equal(combined.outgoingCheckpoint, 'verified'); assert.equal(combined.result.backupName, combined.recoveryBackupName);
            assert.deepEqual(fs.readFileSync(A.file), ra); assert.deepEqual(fs.readFileSync(artwork), jpegB);
            assert.deepEqual(fs.readFileSync(B.file), b); assert.equal(fetches, 1);
            const back = maintenance.prepareRestore(idA, combined.recoveryBackupName);
            const undone = await maintenance.executeWithArtwork(back.planId);
            assert.equal(undone.artwork.status, 'complete'); assert.equal(undone.artwork.replaced, 1);
            assert.deepEqual(fs.readFileSync(A.file), a); assert.deepEqual(fs.readFileSync(artwork), jpegA);
            assert.equal(readS3ArtworkCheckpoint(A.config, undone.recoveryBackupName).files[0].sha256, createHash('sha256').update(jpegB).digest('hex'));
            console.log('Combined update and offline artwork restore, linked undo checkpoint and independent libraries: PASS');
            failArtwork = true;
            const partial = await maintenance.executeWithArtwork((await nextPrepare()).planId, reader);
            assert.equal(partial.artwork.status, 'partial'); assert.equal(partial.artwork.countsComplete, false); assert.match(partial.artwork.reason!, /Injected artwork failure/);
            assert.deepEqual(fs.readFileSync(A.file), ra); assert.deepEqual(fs.readFileSync(artwork), jpegA);
            assert.equal(readS3ArtworkCheckpoint(A.config, partial.recoveryBackupName).files[0].sha256, createHash('sha256').update(jpegA).digest('hex'));
            await maintenance.executeWithArtwork(maintenance.prepareRestore(idA, partial.recoveryBackupName).planId);
            console.log('Combined partial transfer retains database, original artwork and verified recovery: PASS');
            failArtwork = false;
            const bFolder = path.join(path.dirname(path.dirname(B.file)), 'Artwork');
            fs.mkdirSync(bFolder); const bArt = path.join(bFolder, filename); fs.writeFileSync(bArt, jpegA);
            const bp = await maintenance.prepareUpdate(idB, nextCapture, nextRefresh, () => owner);
            const artOnly = await maintenance.executeWithArtwork(bp.planId, reader);
            assert.equal(artOnly.result.status, 'unchanged'); assert.equal(artOnly.result.backupName, null);
            assert.equal(artOnly.artwork.replaced, 1); assert.equal(artOnly.outgoingCheckpoint, 'verified');
            assert.deepEqual(fs.readFileSync(B.file), b); assert.deepEqual(fs.readFileSync(bArt), jpegB);
            const bUndo = await maintenance.executeWithArtwork(maintenance.prepareRestore(idB, artOnly.recoveryBackupName).planId);
            assert.equal(bUndo.result.status, 'unchanged'); assert.equal(bUndo.artwork.replaced, 1);
            assert.deepEqual(fs.readFileSync(bArt), jpegA);
            console.log('Artwork-only update and restore preserve unchanged database and create distinct recovery checkpoints: PASS');
            const tamperPath = path.join(path.dirname(B.file), artOnly.recoveryBackupName + '.artwork', filename);
            fs.writeFileSync(tamperPath, jpegB);
            const count = maintenance.listBackups(idB).length;
            await assert.rejects(maintenance.executeWithArtwork(maintenance.prepareRestore(idB, artOnly.recoveryBackupName).planId), /hash mismatch/);
            assert.equal(maintenance.listBackups(idB).length, count);
            assert.deepEqual(fs.readFileSync(bArt), jpegA);
            // A legacy database-only backup must not silently invent artwork.
            const legacy = await maintenance.executeWithArtwork(maintenance.prepareRestore(idA, result.result.backupName).planId);
            assert.equal(legacy.artwork.status, 'database-only'); assert.deepEqual(fs.readFileSync(artwork), jpegA);
            fs.writeFileSync(A.file, Buffer.alloc(0)); runtime.refreshLocal();
            const corrupt = await maintenance.executeWithArtwork(maintenance.prepareRestore(idA, combined.recoveryBackupName).planId);
            assert.equal(corrupt.outgoingCheckpoint, 'database-unreadable');
            assert.equal(fs.statSync(path.join(path.dirname(A.file), corrupt.recoveryBackupName)).size, 0);
            assert.deepEqual(fs.readFileSync(A.file), a); assert.deepEqual(fs.readFileSync(artwork), jpegA);
            console.log('Tampered checkpoint refusal, legacy database-only restore and corrupt outgoing database recovery: PASS');
        } finally { nextCapture.close(); runtime.disconnectRemote(); }
        const closed = maintenance.prepareRestore(idA, result.result.backupName); maintenance.close();
        assert.throws(() => maintenance.execute(closed.planId), /closed/);
        console.log('Closed session invalidates pending approval: PASS');
    } finally { maintenance.close(); capture.close(); runtime.close(); fs.rmSync(root, { recursive: true, force: true }); }
    console.log('S3-F10B3B2A maintenance session: PASS (temporary fixtures, hardware NONE)');
}
if (require.main === module) selfTest().catch(error => { console.error(error); process.exitCode = 1; });
