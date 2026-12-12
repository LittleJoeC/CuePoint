import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { StageS3LibraryAssociations } from './s3-library-association';
import type { S3LibraryAssociation, S3AssociationResult } from './s3-library-association';
import { emptyS3LibrarySettings, loadS3LibrarySettings, validateS3LibrarySettings } from './s3-library-settings';
import type { S3LibrarySettings } from './s3-library-settings';
import type { S3LibraryHandle, StageS3MultiLibraryManager } from './s3-multi-library-manager';
import type { S3LocalLibraryConfig, S3LocalLibraryResult } from './s3-local-library-acquisition';
import type { S3RemoteLibraryResult, S3RemoteRefreshResult, StageS3RemoteLibraryAcquisition } from './s3-remote-library-acquisition';
import type { ConnectionInfo } from '../../types';

// F10B2B/C1: startup inventory and explicit setup configuration coordinator. The caller owns the
// StageLinQ connection and must retire it after a transport failure. This
// coordinator owns its snapshot manager and ONE borrowed acquisition adapter.
// Optional trusted persistence callback; no dashboard changes, IPC, or timing authorization.
type Manager = Pick<StageS3MultiLibraryManager, 'list' | 'remove' | 'close'>;
type Remote = Pick<StageS3RemoteLibraryAcquisition, 'refresh' | 'close'>;
type LocalLoader = (config: S3LocalLibraryConfig) => S3LocalLibraryResult;
type ReadyLocal = Extract<S3LocalLibraryResult, { status: 'ready' }>;
type LocalRow = Readonly<{ config: S3LocalLibraryConfig; result: S3LocalLibraryResult }>;
type RemotePhase = 'offline' | 'refreshing' | 'ready' | 'failed' | 'closed';
type AssociationView = Readonly<{
    status: S3AssociationResult['status']; reason: string | null; localConfigurationId: string | null
}>;
export type S3StartupLocalView = Readonly<{
    configurationId: string; selectedFolder: string; status: 'not-loaded' | 'ready' | 'refused';
    reason: string | null; informationUuid: string | null; imageBytes: number | null;
    databasePath: string | null; artworkFolder: string | null
}>;
export type S3StartupRemoteView = Readonly<{
    sourceName: string; status: 'ready' | 'refused'; reason: string | null;
    deviceToken: string | null; informationUuid: string | null; imageBytes: number | null;
    association: AssociationView | null
}>;
export type S3StartupView = Readonly<{
    remotePhase: RemotePhase; remoteError: string | null;
    localLibraries: readonly S3StartupLocalView[]; remoteLibraries: readonly S3StartupRemoteView[];
    savedAssociations: readonly S3LibraryAssociation[]; timingAuthorized: false
}>;
function reason(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function associationView(result: S3AssociationResult): AssociationView {
    return result.status === 'associated' ? { status: result.status, reason: null,
        localConfigurationId: result.association.localConfigurationId } :
        { status: result.status, reason: result.reason, localConfigurationId: null };
}
export class StageS3LibraryStartupRuntime {
    private settings: S3LibrarySettings;
    private policy: StageS3LibraryAssociations;
    private local: LocalRow[] = [];
    private remote: readonly S3RemoteLibraryResult[] = [];
    private acquisition: Remote | null = null;
    private remotePhase: RemotePhase = 'offline';
    private remoteError: string | null = null;
    private busy = false;
    private closed = false;
    public constructor(private readonly manager: Manager, private readonly loadLocal: LocalLoader,
        settings: S3LibrarySettings, private readonly persistSettings?: (settings: S3LibrarySettings) => void) {
        assert.equal(manager.list().length, 0, 'Startup requires an empty owned snapshot manager');
        this.settings = validateS3LibrarySettings(settings);
        this.policy = new StageS3LibraryAssociations(manager, JSON.stringify({ version: 1, associations: this.settings.associations }));
    }
    private guard(): void { assert.ok(!this.closed, 'Startup runtime closed'); }
    // Configuration mutations are available only to the trusted setup host.
    // The persistence callback must atomically save against its last revision,
    // and throw on failure. Publish state only after persistence succeeds.
    private editGuard(): void {
        this.guard();
        assert.ok(!this.busy, 'Remote refresh in progress');
        assert.ok(this.persistSettings, 'Startup configuration is read-only');
    }
    private commitSettings(candidate: S3LibrarySettings): void {
        this.editGuard();
        const next = validateS3LibrarySettings(candidate);
        const policy = new StageS3LibraryAssociations(this.manager,
            JSON.stringify({ version: 1, associations: next.associations }));
        this.persistSettings!(next);
        this.settings = next; this.policy = policy;
    }
    private currentLocals(): S3LocalLibraryResult[] {
        const active = new Set(this.manager.list());
        return this.local.map(row => row.result.status === 'ready' && !active.has(row.result.handle) ?
            { status: 'refused', reason: 'Stale local snapshot' } : row.result);
    }
    private removeLocalHandle(id: string): void {
        for (const h of this.manager.list()) {
            if (h.scope.kind === 'local' && h.scope.configurationId.toLowerCase() === id) this.manager.remove(h);
        }
    }
    // A replacement gets a new configuration ID. Its previous associations
    // are removed only after the new folder is admitted AND saved. The UI must
    // explicitly confirm this consequence before requesting replacement.
    public chooseLocalFolder(selectedFolder: string, replaceId?: string): S3StartupView {
        this.editGuard();
        const old = replaceId === undefined ? undefined : this.settings.localLibraries.find(c => c.configurationId === replaceId);
        assert.ok(replaceId === undefined || old, 'Unknown local configuration');
        const config = { configurationId: randomUUID(), selectedFolder };
        const next = validateS3LibrarySettings({ version: 1,
            localLibraries: this.settings.localLibraries.filter(c => c !== old).concat(config),
            associations: this.settings.associations.filter(a => a.localConfigurationId !== replaceId) });
        const normalized = next.localLibraries.find(c => c.configurationId === config.configurationId)!;
        let committed = false;
        try {
            const result = this.loadLocal(normalized);
            assert.ok(result.status === 'ready', result.status === 'refused' ? result.reason : 'Local folder refused');
            const h = result.handle;
            assert.ok(h.scope.kind === 'local' && h.scope.configurationId === config.configurationId &&
                this.manager.list().includes(h), 'Unexpected local acquisition handle');
            const key = (p: string) => process.platform === 'win32' ? path.normalize(p).toLowerCase() : path.normalize(p);
            const database = key(result.paths.databasePath);
            // Canonical resolved database path catches root/Engine Library/Database2 aliases.
            assert.ok(!this.currentLocals().some(r => r.status === 'ready' && key(r.paths.databasePath) === database),
                'Local database already configured');
            assert.ok(!this.settings.associations.some(a => key(a.localDatabasePath) === database),
                'Local database already associated');
            this.commitSettings(next); committed = true;
            this.local = this.local.filter(row => row.config !== old && row.config.configurationId !== replaceId);
            this.local.push({ config: normalized, result });
            if (old) this.removeLocalHandle(old.configurationId);
            return this.snapshot();
        } finally { if (!committed) this.removeLocalHandle(config.configurationId); }
    }
    // F10B3B3B1: trusted setup-only registration of a verified new download.
    // Preserve the permanent configuration ID used by its recovery copy.
    // The caller must have explicitly approved this exact source and folder.
    // Persist both the local configuration and association in ONE settings save.
    public registerDownloadedLibrary(installation: import('./s3-library-download-install').S3DownloadInstallation,
        remote: S3LibraryHandle): S3StartupView {
        this.editGuard();
        assert.equal(this.remotePhase, 'ready', 'Remote inventory not ready');
        assert.ok(remote.scope.kind === 'remote' && remote.timingAuthorized === false &&
            installation.timingAuthorized === false && this.manager.list().includes(remote) &&
            this.remote.some(row => row.status === 'ready' && row.handle === remote), 'Remote snapshot retired');
        assert.ok(remote.informationUuid !== null && installation.informationUuid === remote.informationUuid &&
            installation.sha256 === remote.sha256 && installation.imageBytes === remote.imageBytes, 'Installation identity mismatch');
        assert.equal(this.policy.resolve(remote, this.currentLocals()).status, 'unassociated', 'Remote already associated');
        const config = installation.configuration;
        assert.ok(!this.settings.localLibraries.some(c => c.configurationId === config.configurationId), 'Configuration already registered');
        const draft = validateS3LibrarySettings({ ...this.settings,
            localLibraries: this.settings.localLibraries.concat(config) });
        const normalized = draft.localLibraries.find(c => c.configurationId === config.configurationId);
        assert.ok(normalized, 'Invalid permanent configuration ID');
        let committed = false;
        try {
            const local = this.loadLocal(normalized);
            assert.ok(local.status === 'ready', local.status === 'refused' ? local.reason : 'Downloaded library refused');
            const h = local.handle;
            assert.ok(h.scope.kind === 'local' && h.scope.configurationId === config.configurationId &&
                this.manager.list().includes(h) && h.timingAuthorized === false &&
                h.sha256 === remote.sha256 && h.imageBytes === remote.imageBytes &&
                h.informationUuid === remote.informationUuid && local.paths.databasePath === installation.databasePath,
                'Installed database changed before registration');
            const available = this.currentLocals().concat(local);
            const policy = new StageS3LibraryAssociations(this.manager, this.policy.serialize());
            policy.confirm(remote, local, available);
            this.commitSettings({ ...draft, associations: policy.list() });
            committed = true;
            this.local.push({ config: normalized, result: local });
            return this.snapshot();
        } finally { if (!committed) this.removeLocalHandle(config.configurationId); }
    }
    public removeLocalFolder(configurationId: string): S3StartupView {
        this.editGuard();
        assert.ok(this.settings.localLibraries.some(c => c.configurationId === configurationId), 'Unknown local configuration');
        this.commitSettings({ version: 1,
            localLibraries: this.settings.localLibraries.filter(c => c.configurationId !== configurationId),
            associations: this.settings.associations.filter(a => a.localConfigurationId !== configurationId) });
        this.local = this.local.filter(row => row.config.configurationId !== configurationId);
        this.removeLocalHandle(configurationId);
        return this.snapshot();
    }
    // The host captures the identity fields from the view the operator confirmed.
    // A refresh/change between selection and confirmation must not bind a new identity.
    public confirmAssociation(deviceToken: string, sourceName: string, configurationId: string,
        expectedRemoteUuid: string, expectedLocalUuid: string, expectedDatabasePath: string): S3StartupView {
        this.editGuard();
        assert.equal(this.remotePhase, 'ready', 'Remote inventory not ready');
        const matches = this.remote.filter((row): row is Extract<S3RemoteLibraryResult, { status: 'ready' }> =>
            row.status === 'ready' && row.handle.scope.kind === 'remote' && row.handle.scope.deviceToken === deviceToken && row.sourceName === sourceName);
        assert.equal(matches.length, 1, 'Remote source missing or ambiguous');
        const remote = matches[0].handle;
        const available = this.currentLocals();
        const locals = available.filter((r): r is ReadyLocal => r.status === 'ready' &&
            r.handle.scope.kind === 'local' && r.handle.scope.configurationId === configurationId);
        assert.equal(locals.length, 1, 'Local folder missing or ambiguous');
        const local = locals[0];
        assert.ok(typeof expectedRemoteUuid === 'string' && typeof expectedLocalUuid === 'string' &&
            remote.informationUuid === expectedRemoteUuid && local.handle.informationUuid === expectedLocalUuid &&
            local.paths.databasePath === expectedDatabasePath, 'Library identity changed since confirmation');
        const policy = new StageS3LibraryAssociations(this.manager, this.policy.serialize());
        policy.confirm(remote, local, available);
        this.commitSettings({ ...this.settings, associations: policy.list() });
        return this.snapshot();
    }
    public removeAssociation(deviceToken: string, sourceName: string): S3StartupView {
        this.editGuard();
        const policy = new StageS3LibraryAssociations(this.manager, this.policy.serialize());
        assert.ok(policy.remove(deviceToken, sourceName), 'Unknown association');
        this.commitSettings({ ...this.settings, associations: policy.list() });
        return this.snapshot();
    }
    // Synchronous startup-only work, never called on a telemetry callback.
    public refreshLocal(): S3StartupView {
        this.guard(); assert.ok(!this.busy, 'Remote refresh in progress');
        for (const h of this.manager.list()) if (h.scope.kind === 'local') this.manager.remove(h);
        this.local = [];
        for (const config of this.settings.localLibraries) {
            let result: S3LocalLibraryResult;
            try {
                result = this.loadLocal(config);
                if (result.status === 'ready') {
                    const h = result.handle;
                    assert.ok(h.scope.kind === 'local' && h.scope.configurationId.toLowerCase() === config.configurationId &&
                        this.manager.list().includes(h), 'Unexpected local acquisition handle');
                }
            } catch (error) { result = { status: 'refused', reason: reason(error) }; }
            this.local.push({ config, result });
        }
        return this.snapshot();
    }
    // Reuse the SAME acquisition adapter while connected. The owner is
    // responsible for ensuring no other users of its FileTransfer service.
    public async refreshRemote(acquisition: Remote): Promise<S3StartupView> {
        this.guard(); assert.ok(!this.busy, 'Remote refresh in progress');
        assert.ok(this.acquisition === null || this.acquisition === acquisition, 'Disconnect previous remote acquisition first');
        this.acquisition = acquisition; this.busy = true;
        this.remote = []; this.remotePhase = 'refreshing'; this.remoteError = null;
        try {
            const result: S3RemoteRefreshResult = await acquisition.refresh();
            this.guard(); assert.equal(this.acquisition, acquisition, 'Remote acquisition detached');
            this.remote = result.libraries.slice(); this.remotePhase = 'ready';
        } catch (error) {
            // A late completion after detach/close cannot republish inventory.
            if (!this.closed && this.acquisition === acquisition) {
                this.acquisition = null; this.remote = []; this.remotePhase = 'failed'; this.remoteError = reason(error);
                acquisition.close();
            }
            throw error;
        } finally { this.busy = false; }
        return this.snapshot();
    }
    public disconnectRemote(): void {
        if (this.closed) return;
        const acquisition = this.acquisition;
        this.acquisition = null; this.remote = []; this.remotePhase = 'offline'; this.remoteError = null;
        acquisition?.close();
    }
    public snapshot(): S3StartupView {
        const active = new Set(this.manager.list());
        // Stale results are not allowed to participate in association resolution.
        const available = this.local.map(row => row.result.status === 'ready' && !active.has(row.result.handle) ?
            { status: 'refused' as const, reason: 'Stale local snapshot' } : row.result);
        const localLibraries = this.settings.localLibraries.map((config): S3StartupLocalView => {
            const row = this.local.find(r => r.config.configurationId === config.configurationId);
            const result = row?.result;
            const base = { configurationId: config.configurationId, selectedFolder: config.selectedFolder };
            if (result?.status === 'ready' && active.has(result.handle)) return { ...base, status: 'ready', reason: null,
                informationUuid: result.handle.informationUuid, imageBytes: result.handle.imageBytes,
                databasePath: result.paths.databasePath, artworkFolder: result.paths.artworkFolder };
            return { ...base, status: result ? 'refused' : 'not-loaded', reason: result?.status === 'refused' ? result.reason :
                result ? 'Stale local snapshot' : null, informationUuid: null, imageBytes: null, databasePath: null, artworkFolder: null };
        });
        const remoteLibraries = this.remote.map((row): S3StartupRemoteView => {
            if (row.status === 'ready' && active.has(row.handle) && row.handle.scope.kind === 'remote' &&
                row.handle.scope.sourceName === row.sourceName) return { sourceName: row.sourceName, status: 'ready', reason: null,
                deviceToken: row.handle.scope.deviceToken, informationUuid: row.handle.informationUuid,
                imageBytes: row.handle.imageBytes, association: associationView(this.policy.resolve(row.handle, available)) };
            return { sourceName: row.sourceName, status: 'refused', reason: row.status === 'refused' ? row.reason : 'Stale or invalid remote snapshot',
                deviceToken: null, informationUuid: null, imageBytes: null, association: null };
        });
        return { remotePhase: this.remotePhase, remoteError: this.remoteError, localLibraries, remoteLibraries,
            savedAssociations: this.policy.list(), timingAuthorized: false };
    }
    public close(): void {
        if (this.closed) return;
        this.closed = true;
        const acquisition = this.acquisition; this.acquisition = null;
        this.remote = []; this.local = []; this.remotePhase = 'closed'; this.remoteError = null;
        try { acquisition?.close(); } finally { this.manager.close(); }
    }
}

// Pure coordinator tests. Real acquisition is exercised only with explicit CLI
// arguments. No synthetic test loads native SQLite or contacts hardware.
async function selfTest(): Promise<void> {
    const idA = randomUUID(), idB = randomUUID(), device = randomUUID(), uuidA = randomUUID(), uuidRemote = randomUUID();
    const folderA = path.resolve('Fixture A'), folderB = path.resolve('Fixture B');
    const dbPath = path.join(folderA, 'Engine Library', 'Database2', 'm.db');
    const settings: S3LibrarySettings = { version: 1, localLibraries: [
        { configurationId: idA, selectedFolder: folderA }, { configurationId: idB, selectedFolder: folderB }
    ], associations: [{ deviceToken: device, sourceName: 'A (SD)', remoteInformationUuid: uuidRemote,
        localConfigurationId: idA, localInformationUuid: uuidA, localDatabasePath: dbPath }] };
    let handles: S3LibraryHandle[] = [], localMissing = false, localUuid = uuidA, managerClosed = false;
    const manager: Manager = { list: () => handles, remove: h => { const found = handles.includes(h); handles = handles.filter(x => x !== h); return found; },
        close: () => { handles = []; managerClosed = true; } };
    function handle(scope: S3LibraryHandle['scope'], informationUuid: string): S3LibraryHandle {
        const h: S3LibraryHandle = { scope, informationUuid, revision: randomUUID(), sha256: 'a'.repeat(64), imageBytes: 4096, timingAuthorized: false };
        handles.push(h); return h;
    }
    const runtime = new StageS3LibraryStartupRuntime(manager, config => {
        if (config.configurationId === idB) throw Error('NAS unavailable');
        if (localMissing) return { status: 'refused', reason: 'Backup unavailable' };
        const result: ReadyLocal = { status: 'ready', handle: handle({ kind: 'local', configurationId: idA }, localUuid),
            paths: { engineLibrary: path.dirname(path.dirname(dbPath)), databasePath: dbPath, artworkFolder: null } };
        return result;
    }, settings);
    let session = randomUUID(), remoteUuid = uuidRemote, fail = false, pause: Promise<void> | null = null, retired = false;
    const adapter: Remote = { close: () => { retired = true; handles = handles.filter(h => h.scope.kind !== 'remote'); },
        refresh: async () => {
            handles = handles.filter(h => h.scope.kind !== 'remote');
            if (pause) await pause;
            if (retired) throw Error('Adapter closed');
            if (fail) throw Error('Transport failure');
            return { requestedDatabaseBytes: 8192, libraries: [
                { status: 'ready', sourceName: 'A (SD)', handle: handle({ kind: 'remote', sessionId: session, deviceToken: device, sourceName: 'A (SD)' }, remoteUuid), databasePath: '/A (SD)/Engine Library/Database2/m.db' },
                { status: 'ready', sourceName: 'B (SD)', handle: handle({ kind: 'remote', sessionId: session, deviceToken: device, sourceName: 'B (SD)' }, remoteUuid), databasePath: '/B (SD)/Engine Library/Database2/m.db' },
                { status: 'refused', sourceName: 'Missing', reason: 'No database' }
            ] };
        } };
    try {
        assert.equal(runtime.snapshot().localLibraries[0].status, 'not-loaded');
        let state = runtime.refreshLocal();
        assert.deepEqual(state.localLibraries.map(r => r.status), ['ready', 'refused']);
        assert.equal(state.remotePhase, 'offline'); assert.equal(state.savedAssociations.length, 1);
        console.log('Offline startup, local failure isolation and saved association retention: PASS');
        state = await runtime.refreshRemote(adapter);
        assert.deepEqual(state.remoteLibraries.map(r => r.association?.status ?? r.status), ['associated', 'unassociated', 'refused']);
        assert.equal(state.remoteLibraries[0].association?.localConfigurationId, idA);
        assert.equal(state.timingAuthorized, false);
        assert.ok(!JSON.stringify(state).includes('"revision"') && !JSON.stringify(state).includes('"handle"'));
        console.log('Combined inventory, explicit association restoration and safe status projection: PASS');
        localMissing = true; state = runtime.refreshLocal();
        assert.equal(state.remoteLibraries[0].association?.status, 'local-unavailable');
        localMissing = false; localUuid = randomUUID(); state = runtime.refreshLocal();
        assert.equal(state.remoteLibraries[0].association?.status, 'review-required');
        localUuid = uuidA; runtime.refreshLocal();
        remoteUuid = randomUUID(); state = await runtime.refreshRemote(adapter);
        assert.equal(state.remoteLibraries[0].association?.status, 'review-required');
        remoteUuid = uuidRemote; session = randomUUID(); state = await runtime.refreshRemote(adapter);
        assert.equal(state.remoteLibraries[0].association?.status, 'associated');
        console.log('Unavailable backups, identity changes and reconnect revalidation: PASS');
        let release!: () => void;
        pause = new Promise<void>(resolve => { release = resolve; });
        const pending = runtime.refreshRemote(adapter); const rejected = assert.rejects(pending, /closed|detached/);
        assert.equal(runtime.snapshot().remotePhase, 'refreshing');
        assert.equal(runtime.snapshot().remoteLibraries.length, 0);
        await assert.rejects(runtime.refreshRemote(adapter), /in progress/);
        assert.throws(() => runtime.refreshLocal(), /in progress/);
        runtime.disconnectRemote(); release(); await rejected;
        assert.equal(runtime.snapshot().remotePhase, 'offline'); assert.equal(runtime.snapshot().remoteLibraries.length, 0);
        assert.equal(runtime.snapshot().localLibraries[0].status, 'ready');
        console.log('Concurrent operation refusal and late completion after detach: PASS');
        // A fresh adapter after retirement; no actual transport reused.
        retired = false; pause = null; fail = true;
        const next: Remote = { refresh: () => adapter.refresh(), close: () => adapter.close() };
        await assert.rejects(runtime.refreshRemote(next), /Transport failure/);
        state = runtime.snapshot(); assert.equal(state.remotePhase, 'failed'); assert.equal(state.remoteLibraries.length, 0);
        assert.equal(state.localLibraries[0].status, 'ready'); assert.ok(retired);
        runtime.close(); runtime.close(); assert.ok(managerClosed); assert.equal(handles.length, 0);
        assert.equal(runtime.snapshot().remotePhase, 'closed'); assert.throws(() => runtime.refreshLocal(), /closed/);
        console.log('Remote failure isolation, retirement and idempotent runtime closure: PASS');
    } finally { runtime.close(); }
    console.log('S3-F10B2B startup discovery runtime: PASS (hardware NONE)');
}

// F10B2C1: configuration actions with a fake trusted persistence callback.
async function setupActionsTest(): Promise<void> {
    const device = randomUUID(), remoteUuid = randomUUID(), localUuid = randomUUID(), session = randomUUID();
    let handles: S3LibraryHandle[] = [], failSave = false, saves = 0;
    let persisted = emptyS3LibrarySettings();
    const manager: Manager = {
        list: () => handles,
        remove: h => { const found = handles.includes(h); handles = handles.filter(x => x !== h); return found; },
        close: () => { handles = []; }
    };
    const make = (scope: S3LibraryHandle['scope'], informationUuid: string): S3LibraryHandle => {
        const h: S3LibraryHandle = { scope, informationUuid, revision: randomUUID(), sha256: 'a'.repeat(64), imageBytes: 4096, timingAuthorized: false };
        handles.push(h); return h;
    };
    const folderA = path.resolve('Setup A'), folderB = path.resolve('Setup B');
    const folderBad = path.resolve('Missing');
    const runtime = new StageS3LibraryStartupRuntime(manager, config => {
        if (config.selectedFolder === folderBad) return { status: 'refused', reason: 'Missing backup' };
        const root = config.selectedFolder === path.join(folderA, 'Engine Library') ? folderA : config.selectedFolder;
        const engineLibrary = path.join(root, 'Engine Library');
        return { status: 'ready', handle: make({ kind: 'local', configurationId: config.configurationId }, localUuid),
            paths: { engineLibrary, databasePath: path.join(engineLibrary, 'Database2', 'm.db'), artworkFolder: null } };
    }, persisted, next => { if (failSave) throw Error('Save failed'); persisted = next; saves++; });
    const adapter: Remote = {
        close: () => { handles = handles.filter(h => h.scope.kind !== 'remote'); },
        refresh: async () => {
            handles = handles.filter(h => h.scope.kind !== 'remote');
            return { requestedDatabaseBytes: 8192, libraries: ['A (SD)', 'B (SD)'].map(sourceName => ({ status: 'ready' as const, sourceName,
                handle: make({ kind: 'remote', sessionId: session, deviceToken: device, sourceName }, remoteUuid), databasePath: `/${sourceName}/Engine Library/Database2/m.db` })) };
        }
    };
    try {
        let state = runtime.chooseLocalFolder(folderA);
        const a = state.localLibraries[0], id = a.configurationId, db = a.databasePath!;
        assert.equal(saves, 1); assert.equal(persisted.localLibraries[0].configurationId, id);
        assert.throws(() => runtime.chooseLocalFolder(folderA));
        assert.throws(() => runtime.chooseLocalFolder(path.join(folderA, 'Engine Library')), /already configured/);
        assert.throws(() => runtime.chooseLocalFolder(folderBad), /Missing backup/);
        assert.equal(handles.length, 1); assert.equal(saves, 1);
        console.log('Folder admission, duplicate alias refusal and failed candidate cleanup: PASS');
        await runtime.refreshRemote(adapter);
        assert.throws(() => runtime.confirmAssociation(device, 'A (SD)', id, randomUUID(), localUuid, db), /identity changed/);
        failSave = true;
        assert.throws(() => runtime.confirmAssociation(device, 'A (SD)', id, remoteUuid, localUuid, db), /Save failed/);
        assert.equal(runtime.snapshot().remoteLibraries[0].association?.status, 'unassociated');
        failSave = false;
        state = runtime.confirmAssociation(device, 'A (SD)', id, remoteUuid, localUuid, db);
        assert.equal(state.remoteLibraries[0].association?.status, 'associated');
        assert.throws(() => runtime.confirmAssociation(device, 'B (SD)', id, remoteUuid, localUuid, db), /already associated/);
        assert.equal(persisted.associations.length, 1);
        console.log('Explicit confirmation, identity revalidation and failed-save isolation: PASS');
        failSave = true;
        assert.throws(() => runtime.chooseLocalFolder(folderB, id), /Save failed/);
        assert.throws(() => runtime.removeLocalFolder(id), /Save failed/);
        assert.throws(() => runtime.removeAssociation(device, 'A (SD)'), /Save failed/);
        assert.equal(handles.length, 3);
        assert.equal(runtime.snapshot().remoteLibraries[0].association?.status, 'associated');
        failSave = false;
        state = runtime.chooseLocalFolder(folderB, id);
        const b = state.localLibraries[0];
        assert.notEqual(b.configurationId, id); assert.equal(state.savedAssociations.length, 0);
        assert.equal(state.remoteLibraries[0].association?.status, 'unassociated');
        assert.equal(handles.length, 3);
        runtime.confirmAssociation(device, 'B (SD)', b.configurationId, remoteUuid, localUuid, b.databasePath!);
        runtime.disconnectRemote();
        state = runtime.removeAssociation(device, 'B (SD)');
        assert.equal(state.savedAssociations.length, 0);
        state = runtime.removeLocalFolder(b.configurationId);
        assert.equal(state.localLibraries.length, 0); assert.equal(handles.length, 0);
        assert.deepEqual(persisted, emptyS3LibrarySettings());
        console.log('Transactional folder replacement, offline unbind and removal: PASS');
    } finally { runtime.close(); }
    console.log('S3-F10B2C1 startup configuration actions: PASS (hardware NONE)');
}

// Optional read-only integration harness. The normal desktop still has its
// existing launcher; this test borrows a single temporary StageLinQ session.
async function integration(args: readonly string[]): Promise<void> {
    let settings = emptyS3LibrarySettings(), live = false, chosen = false;
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--live') { assert.ok(!live, 'Duplicate --live'); live = true; }
        else if (arg === '--local' || arg === '--settings') {
            assert.ok(!chosen && i + 1 < args.length, 'Specify one local folder or settings file'); chosen = true;
            const value = args[++i]; assert.ok(path.isAbsolute(value), 'Expected absolute path');
            if (arg === '--local') settings = validateS3LibrarySettings({ version: 1,
                localLibraries: [{ configurationId: randomUUID(), selectedFolder: value }], associations: [] });
            else { const loaded = loadS3LibrarySettings(value); assert.ok(loaded.status !== 'refused', loaded.status === 'refused' ? loaded.reason : ''); settings = loaded.settings; }
        } else throw Error(`Unknown option: ${arg}`);
    }
    const { StageS3MultiLibraryManager } = await import('./s3-multi-library-manager');
    const { acquireS3LocalLibrary } = await import('./s3-local-library-acquisition');
    const manager = new StageS3MultiLibraryManager();
    const runtime = new StageS3LibraryStartupRuntime(manager, config => acquireS3LocalLibrary(manager, config), settings);
    try {
        const local = runtime.refreshLocal();
        console.log(JSON.stringify({ event: 'startup-local', ...local }, null, 2));
        assert.ok(local.localLibraries.every(r => r.status === 'ready'), 'One or more local folders refused; review startup-local');
        if (!live) return;
        const { StageLinqInstance } = await import('../../StageLinq');
        const { ActingAsDevice } = await import('../../types');
        const { formatToken } = await import('../../utils');
        const { StageS3RemoteLibraryAcquisition } = await import('./s3-remote-library-acquisition');
        const client = new StageLinqInstance({ actingAs: ActingAsDevice.NowPlaying, downloadDbSources: false, enableFileTranfer: true, maxRetries: 3 });
        let active = true, selected = false;
        let resolveDone!: () => void, rejectDone!: (error: unknown) => void;
        const done = new Promise<void>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
        const stop = () => rejectDone(Error('Startup integration interrupted'));
        const onError = (error: unknown) => rejectDone(error);
        process.on('SIGINT', stop); client.on('error', onError);
        const timer = setTimeout(() => rejectDone(Error('Startup integration deadline exceeded')), 180_000);
        client.devices.on('connected', (info: ConnectionInfo) => {
            if (!active || selected || info.software.name !== 'JP20') return;
            selected = true;
            void (async () => {
                const token = formatToken(info.token), service = client.devices.getFileTransferService(`net://${token}`);
                assert.ok(service, 'FileTransfer unavailable');
                const state = await runtime.refreshRemote(new StageS3RemoteLibraryAcquisition(manager, service, randomUUID(), token));
                if (!active) return;
                console.log(JSON.stringify({ event: 'startup-combined', ...state }, null, 2));
                assert.ok(state.remoteLibraries.length > 0 && state.remoteLibraries.every(r => r.status === 'ready'), 'Remote inventory refused; review startup-combined');
            })().then(resolveDone, rejectDone);
        });
        try {
            await Promise.race([client.connect().then(() => done), done]);
            console.log('S3-F10B2B live startup inventory: PASS (no associations changed)');
        } finally {
            active = false; clearTimeout(timer); process.removeListener('SIGINT', stop);
            runtime.disconnectRemote();
            if (client.isConnected) await client.disconnect(); else client.devices.disconnectAll();
            console.log('StageLinQ session disconnected.');
        }
    } finally { runtime.close(); }
}
async function main(): Promise<void> {
    await selfTest();
    await setupActionsTest();
    const args = process.argv.slice(2);
    if (args.length) await integration(args);
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
