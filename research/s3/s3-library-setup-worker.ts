import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { StageLinqInstance } from '../../StageLinq';
import type { ConnectionInfo } from '../../types';
import { createS3SelectedDevice, matchesS3SelectedDevice } from './s3-device-selection';
import type { StageS3RemoteLibraryAcquisition } from './s3-remote-library-acquisition';
import { StageS3MultiLibraryManager } from './s3-multi-library-manager';
import { acquireS3LocalLibrary } from './s3-local-library-acquisition';
import { loadS3LibrarySettings, saveS3LibrarySettings } from './s3-library-settings';
import { StageS3LibraryStartupRuntime } from './s3-library-startup-runtime';
import type { S3StartupView } from './s3-library-startup-runtime';
import { StageS3MaintenanceCapture } from './s3-library-maintenance-capture';
import { StageS3LibraryMaintenanceSession } from './s3-library-maintenance-session';
import type { S3MaintenancePreview, S3CombinedMaintenanceExecution } from './s3-library-maintenance-session';
import type { S3DatabaseBackup, S3MaintenanceResult } from './s3-local-library-maintenance';
import { StageS3LibraryDownloadSession } from './s3-library-download-session';
import type { S3DownloadPreview, S3CombinedDownloadExecution } from './s3-library-download-session';
import type { S3DownloadInstallation } from './s3-library-download-install';

import type { S3ArtworkBatchProgress } from './s3-library-artwork-batch';
import type { S3LibraryHandle } from './s3-multi-library-manager';

type MaintenanceReply = Readonly<
    { kind: 'backups'; backups: readonly S3DatabaseBackup[] } |
    { kind: 'preview'; preview: S3MaintenancePreview } |
    { kind: 'cancelled'; planId: string } |
    { kind: 'executed'; result: S3MaintenanceResult; recoveryBackupName: string; outgoingCheckpoint: S3CombinedMaintenanceExecution['outgoingCheckpoint']; artwork: S3CombinedMaintenanceExecution['artwork'] }
>;
type DownloadReply = Readonly<
    { kind: 'preview'; preview: S3DownloadPreview } |
    { kind: 'cancelled'; planId: string } |
    { kind: 'executed'; planId: string; installation: S3DownloadInstallation; initialCheckpoint: S3CombinedDownloadExecution['initialCheckpoint']; artwork: S3CombinedDownloadExecution['artwork'] }
>;
type SetupReply = S3StartupView & { maintenance?: MaintenanceReply; download?: DownloadReply };
type Approval = { kind: 'maintenance' | 'download'; planId: string; expiresAt: number };

// F10B2C2B: private IPC and one explicitly requested SC Live 4 session.
// No dashboard listener. The parent owns this child until OS close, and must
// exclude dashboard launch while it exists. A failed session is never reused.
function reason(error: unknown): string {
    return (error instanceof Error ? error.message : String(error)).slice(0, 4096);
}
function fields(value: unknown, names: readonly string[]): Record<string, unknown> {
    assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value), 'Invalid IPC object');
    const record = value as Record<string, unknown>;
    assert.ok(Object.keys(record).length === names.length && names.every(k => Object.prototype.hasOwnProperty.call(record, k)), 'Invalid IPC fields');
    return record;
}
function str(value: unknown, max = 4096): string {
    assert.ok(typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value), 'Invalid IPC string');
    return value;
}
function id(value: unknown): string {
    const s = str(value, 36);
    assert.ok(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s), 'Invalid UUID');
    return s;
}
function main(): void {
    assert.ok(process.send && process.connected, 'Library setup worker requires private Node IPC');
    assert.ok(process.argv.length === 3 || process.argv.length === 4, 'Expected settings file and optional selected controller');
    const file = process.argv[2];
    assert.ok(path.isAbsolute(file), 'Expected absolute settings path');
    const selected = process.argv.length === 4 ? createS3SelectedDevice(process.argv[3]) : null;
    let runtime: StageS3LibraryStartupRuntime | null = null;
    let manager: StageS3MultiLibraryManager | null = null;
    let closing = false, busy = false;
    let client: StageLinqInstance | null = null;
    let connecting: Promise<void> | null = null;
    let acquisition: StageS3RemoteLibraryAcquisition | null = null;
    let capture: StageS3MaintenanceCapture | null = null;
    let maintenance: StageS3LibraryMaintenanceSession | null = null;
    let downloads: StageS3LibraryDownloadSession | null = null;
    // Both sessions share this worker, inventory and transfer service. Only
    // one outstanding approval may retain bytes or authorize any mutation.
    let approval: Approval | null = null;

    function remoteCurrent(): boolean {
        return !closing && !retirement && !remoteFailure && client?.isConnected === true &&
            acquisition !== null && capture !== null;
    }
    let attempted = false;
    let retirement: Promise<void> | null = null;
    let remoteFailure: Error | null = null;
    let cancelDiscovery: ((error: Error) => void) | null = null;

    function retireRemote(): Promise<void> {
        if (retirement) return retirement;
        // Invalidate the inventory immediately, before awaiting network cleanup.
        capture?.close(); capture = null;
        runtime?.disconnectRemote();
        acquisition?.close(); acquisition = null;
        cancelDiscovery?.(Error('Discovery stopped'));
        const owned = client;
        if (!owned) return Promise.resolve();
        retirement = (async () => {
            try { await connecting; } catch { /* still clean up the failed attempt */ }
            if (owned.isConnected) await owned.disconnect();
            else { owned.devices.disconnectAll(); await owned.devices.drainScopedConnections(); }
            console.log('Library setup StageLinQ session disconnected.');
        })();
        return retirement;
    }
    function networkFailure(error: unknown): void {
        if (closing || retirement) return;
        remoteFailure = Error(reason(error));
        cancelDiscovery?.(remoteFailure);
        void retireRemote().catch(e => { console.error(reason(e)); process.exitCode = 1; });
    }
    async function discover(): Promise<void> {
        assert.ok(selected, 'Select a currently discovered controller before remote library setup');
        assert.ok(!attempted, 'Remote session retired; close and reopen library setup to retry');
        attempted = true;
        const { StageLinqInstance } = await import('../../StageLinq');
        const { ActingAsDevice } = await import('../../types');
        const { formatToken } = await import('../../utils');
        const { StageS3RemoteLibraryAcquisition } = await import('./s3-remote-library-acquisition');
        assert.ok(!closing && manager, 'Library setup closing');
        const owner = manager;
        const owned = new StageLinqInstance({ actingAs: ActingAsDevice.NowPlaying,
            downloadDbSources: false, enableFileTranfer: true, maxRetries: 3,
            deviceFilter: info => matchesS3SelectedDevice(info, selected) });
        client = owned;
        let selectedToken: string | null = null;
        let resolveFound!: () => void, rejectFound!: (error: Error) => void;
        const found = new Promise<void>((resolve, reject) => { resolveFound = resolve; rejectFound = reject; });
        // Connect may still be pending when an error or shutdown rejects discovery.
        // Install a rejection handler immediately, even before awaiting connect.
        void found.catch((): void => { });
        cancelDiscovery = rejectFound;
        const timer = setTimeout(() => rejectFound(Error('Selected SC Live 4 not connected within 20 seconds')), 20_000);
        owned.on('error', networkFailure);
        owned.devices.on('deviceDisconnected', info => {
            if (matchesS3SelectedDevice(info, selected)) networkFailure(Error('Selected controller disconnected'));
        });
        owned.devices.on('connected', (info: ConnectionInfo) => {
            if (closing || retirement || !matchesS3SelectedDevice(info, selected)) return;
            try {
                const token = formatToken(info.token);
                if (selectedToken !== null) return;
                selectedToken = token;
                const service = owned.devices.getFileTransferService(`net://${token}`);
                assert.ok(service, 'FileTransfer unavailable');
                // Capture observes the same exclusive FileTransfer service. No
                // new connection or additional download is needed for maintenance.
                capture = new StageS3MaintenanceCapture(service, owner, remoteCurrent);
                acquisition = new StageS3RemoteLibraryAcquisition(owner, capture.service, randomUUID(), token);
                resolveFound();
            } catch (error) { networkFailure(error); }
        });
        try {
            connecting = owned.connect();
            await Promise.all([connecting, found]);
            assert.ok(!closing && !retirement && acquisition, 'Remote discovery retired');
        } finally { clearTimeout(timer); cancelDiscovery = null; }
    }
    async function refreshRemote(r: StageS3LibraryStartupRuntime): Promise<S3StartupView> {
        try {
            assert.ok(!retirement && !remoteFailure, 'Remote session retired; close and reopen library setup');
            if (!acquisition) await discover();
            assert.ok(!closing && !retirement && acquisition, 'Remote session retired; reopen library setup');
            const view = await r.refreshRemote(acquisition);
            assert.ok(!closing && !retirement, 'Remote session retired during refresh');
            return view;
        } catch (error) {
            const failure = remoteFailure ?? error;
            await retireRemote();
            throw failure;
        }
    }
    function getRuntime(): StageS3LibraryStartupRuntime {
        if (runtime) return runtime;
        const loaded = loadS3LibrarySettings(file);
        if (loaded.status === 'refused') throw Error(loaded.reason);
        let revision = loaded.revision;
        const owner = new StageS3MultiLibraryManager();
        try {
            const next = new StageS3LibraryStartupRuntime(owner, config => acquireS3LocalLibrary(owner, config),
                loaded.settings, settings => { revision = saveS3LibrarySettings(file, settings, revision).revision; });
            next.refreshLocal();
            maintenance = new StageS3LibraryMaintenanceSession(next, owner);
            downloads = new StageS3LibraryDownloadSession(next, owner);
            manager = owner; runtime = next; return next;
        } catch (error) { owner.close(); throw error; }
    }
    // One acquisition adapter, including artwork. A transport failure retires
    // the owner even when the combined session returns partial success.
    const artworkReader = {
        readArtwork: async (handle: S3LibraryHandle, trackId: number) => {
            const owned = acquisition;
            assert.ok(owned && remoteCurrent(), 'Remote artwork owner retired');
            try { return await owned.readArtwork(handle, trackId); }
            catch (error) {
                try { await retireRemote(); } catch (failure) { console.error(reason(failure)); process.exitCode = 1; }
                throw error;
            }
        }
    };
    async function dispatch(op: string, args: unknown, progress: (value: S3ArtworkBatchProgress) => void): Promise<SetupReply> {
        const r = getRuntime();
        const m = maintenance;
        const d = downloads;
        assert.ok(m && d, 'Maintenance or download session unavailable');
        if (approval && Date.now() >= approval.expiresAt) {
            if (approval.kind === 'maintenance') m.cancel(approval.planId);
            else d.cancel(approval.planId);
            approval = null;
        }
        if (approval && op !== 'snapshot' && op !== 'maintenance-list-backups') {
            assert.ok(op === `${approval.kind}-cancel` || op === `${approval.kind}-execute`,
                'Another operation awaits confirmation; execute or cancel it first');
        }
        const requireApproval = (kind: Approval['kind'], planId: string): void => {
            assert.ok(approval?.kind === kind && approval.planId === planId, 'Unknown or expired operation plan');
        };
        switch (op) {
            case 'snapshot': fields(args, []); return r.snapshot();
            case 'refresh-local': fields(args, []); return r.refreshLocal();
            case 'refresh-remote': fields(args, []); return refreshRemote(r);
            case 'choose-folder': {
                const a = fields(args, ['folder', 'replaceId']);
                return r.chooseLocalFolder(str(a.folder), a.replaceId === null ? undefined : id(a.replaceId));
            }
            case 'remove-folder': {
                const a = fields(args, ['configurationId']); return r.removeLocalFolder(id(a.configurationId));
            }
            case 'confirm-association': {
                const a = fields(args, ['deviceToken', 'sourceName', 'configurationId', 'remoteUuid', 'localUuid', 'databasePath']);
                const token = id(a.deviceToken), source = str(a.sourceName, 128), config = id(a.configurationId);
                const remoteUuid = id(a.remoteUuid), localUuid = id(a.localUuid), databasePath = str(a.databasePath);
                assert.ok(acquisition && !retirement, 'Discover remote libraries before confirmation');
                // Reacquire both sides immediately before confirmation; no cached
                // snapshot alone may establish a newly saved relationship.
                await refreshRemote(r);
                assert.ok(!closing && !retirement, 'Remote session retired before confirmation');
                r.refreshLocal();
                return r.confirmAssociation(token, source, config, remoteUuid, localUuid, databasePath);
            }
            case 'remove-association': {
                const a = fields(args, ['deviceToken', 'sourceName']);
                return r.removeAssociation(id(a.deviceToken), str(a.sourceName, 128));
            }
            case 'maintenance-list-backups': {
                const a = fields(args, ['configurationId']);
                const backups = m.listBackups(id(a.configurationId));
                return { ...r.snapshot(), maintenance: { kind: 'backups', backups } };
            }
            case 'maintenance-prepare-update': {
                const a = fields(args, ['configurationId']);
                const selected = id(a.configurationId);
                assert.ok(capture && remoteCurrent(), 'Discover remote libraries before update');
                const preview = await m.prepareUpdate(selected, capture, () => refreshRemote(r), remoteCurrent);
                approval = { kind: 'maintenance', planId: preview.planId, expiresAt: preview.expiresAt };
                return { ...r.snapshot(), maintenance: { kind: 'preview', preview } };
            }
            case 'maintenance-prepare-restore': {
                const a = fields(args, ['configurationId', 'backupName']);
                const preview = m.prepareRestore(id(a.configurationId), str(a.backupName, 256));
                approval = { kind: 'maintenance', planId: preview.planId, expiresAt: preview.expiresAt };
                return { ...r.snapshot(), maintenance: { kind: 'preview', preview } };
            }
            case 'maintenance-cancel': {
                const a = fields(args, ['planId']); const planId = id(a.planId);
                requireApproval('maintenance', planId);
                m.cancel(planId); approval = null;
                return { ...r.snapshot(), maintenance: { kind: 'cancelled', planId } };
            }
            case 'maintenance-execute': {
                // Only the trusted parent may issue this after the user approves
                // the exact preview and confirms all external writers are closed.
                const a = fields(args, ['planId', 'confirmed', 'writersClosed']);
                const planId = id(a.planId);
                assert.ok(a.confirmed === true && a.writersClosed === true, 'Explicit confirmation and closed database writers required');
                requireApproval('maintenance', planId); approval = null;
                const execution = await m.executeWithArtwork(planId, artworkReader, progress);
                return { ...execution.view, maintenance: { kind: 'executed', result: execution.result,
                    recoveryBackupName: execution.recoveryBackupName, outgoingCheckpoint: execution.outgoingCheckpoint, artwork: execution.artwork } };
            }
            case 'download-prepare': {
                const a = fields(args, ['deviceToken', 'sourceName', 'remoteUuid', 'selectedFolder']);
                const selection = { deviceToken: id(a.deviceToken), sourceName: str(a.sourceName, 128),
                    remoteInformationUuid: id(a.remoteUuid) };
                const folder = str(a.selectedFolder);
                assert.ok(capture && remoteCurrent(), 'Discover remote libraries before download');
                const preview = await d.prepare(selection, folder, capture, () => refreshRemote(r), remoteCurrent);
                approval = { kind: 'download', planId: preview.planId, expiresAt: preview.expiresAt };
                return { ...r.snapshot(), download: { kind: 'preview', preview } };
            }
            case 'download-cancel': {
                const a = fields(args, ['planId']); const planId = id(a.planId);
                requireApproval('download', planId);
                d.cancel(planId); approval = null;
                return { ...r.snapshot(), download: { kind: 'cancelled', planId } };
            }
            case 'download-execute': {
                const a = fields(args, ['planId', 'confirmed', 'writersClosed']);
                const planId = id(a.planId);
                assert.ok(a.confirmed === true && a.writersClosed === true, 'Explicit confirmation and closed database writers required');
                requireApproval('download', planId); approval = null;
                const execution = await d.executeWithArtwork(planId, artworkReader, progress);
                return { ...execution.view, download: { kind: 'executed', planId, installation: execution.installation,
                    initialCheckpoint: execution.initialCheckpoint, artwork: execution.artwork } };
            }
            default: throw Error('Unsupported setup operation');
        }
    }
    function close(): void {
        if (closing) return;
        closing = true;
        maintenance?.close(); maintenance = null;
        downloads?.close(); downloads = null; approval = null;
        const cleanup = retireRemote();
        try { runtime?.close(); }
        catch (error) { console.error(reason(error)); process.exitCode = 1; }
        void cleanup.catch(error => { console.error(reason(error)); process.exitCode = 1; })
            .finally(() => { if (process.connected) process.disconnect?.(); });
    }
    process.on('disconnect', close);
    process.on('message', async (message: unknown) => {
        if (closing) return;
        let requestId: number | null = null;
        let response: unknown;
        let ownsBusy = false;
        try {
            const m = fields(message, ['id', 'op', 'args']);
            assert.ok(typeof m.id === 'number' && Number.isSafeInteger(m.id) && m.id > 0, 'Invalid request ID');
            requestId = m.id;
            const op = str(m.op, 64);
            assert.ok(!busy, 'Library setup request already in progress');
            if (op === 'close') { fields(m.args, []); close(); return; }
            busy = true; ownsBusy = true;
            const progress = (value: S3ArtworkBatchProgress): void => {
                if (!closing && process.connected && process.send)
                    process.send({ id: requestId, progress: value }, undefined, undefined, (error: Error | null) => { if (error) close(); });
            };
            response = { id: requestId, ok: true, view: await dispatch(op, m.args, progress) };
        } catch (error) {
            if (requestId === null) { close(); return; }
            response = { id: requestId, ok: false, error: reason(error) };
        } finally { if (ownsBusy) busy = false; }
        if (!closing && process.connected && process.send) process.send(response as object, undefined, undefined, (error: Error | null) => { if (error) close(); });
    });
}
if (require.main === module) {
    try { main(); } catch (error) { console.error(reason(error)); process.exitCode = 1; if (process.connected) process.disconnect?.(); }
}
