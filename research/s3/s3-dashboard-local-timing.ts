import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { StageS3MultiLibraryManager } from './s3-multi-library-manager';
import type { S3LibraryHandle } from './s3-multi-library-manager';
import { StageS3LibraryAssociations } from './s3-library-association';
import { acquireS3LocalLibrary, resolveS3LocalLibraryFolder } from './s3-local-library-acquisition';
import type { S3LocalLibraryResult } from './s3-local-library-acquisition';
import type { S3DashboardLibrarySettings } from './s3-dashboard-library-settings';
import { validateS3LibrarySettings } from './s3-library-settings';

// F10C4C4B: startup-only local snapshots, independently owned. The trusted
// desktop excludes maintenance while the live dashboard runs. No disk or
// SQLite acquisition in telemetry callbacks. Restart to adopt settings or
// local DB changes. No remote ownership, writes or timing authorization.
type Inventory = Pick<StageS3MultiLibraryManager, 'list' | 'readTrackByPath' | 'readTimingSnapshot'>;
type ReadyLocal = Extract<S3LocalLibraryResult, { status: 'ready' }>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ASSOCIATED = 24; // existing manager's library count limit
export type S3DashboardLocalTimingRow = Readonly<{
    configurationId: string; sourceName: string; status: 'ready' | 'refused'; reason: string | null;
}>;
export type S3DashboardLocalTimingStatus = Readonly<{
    status: 'ready' | 'missing' | 'not-configured' | 'refused' | 'closed';
    reason: string | null; rows: readonly S3DashboardLocalTimingRow[]; timingAuthorized: false;
}>;
export type S3DashboardTimingInventory = Readonly<{
    inventory: Inventory;
    associations: Pick<StageS3LibraryAssociations, 'resolve'>;
    availableLocals: () => readonly S3LocalLibraryResult[];
}>;
function reason(error: unknown): string { return error instanceof Error ? error.message : String(error); }

export class StageS3DashboardLocalTiming {
    private readonly manager = new StageS3MultiLibraryManager();
    private readonly locals: ReadyLocal[] = [];
    private readonly deviceToken: string;
    private policyJson = JSON.stringify({ version: 1, associations: [] });
    private view: S3DashboardLocalTimingStatus;
    private closed = false;
    private bound = false;

    // Construct before starting the live adapter, not in its connection or
    // telemetry callback. All disk work is synchronous and bounded by the
    // existing acquisition limits; OS/network filesystem timeouts still apply.
    public constructor(settings: S3DashboardLibrarySettings, deviceToken: string) {
        assert.ok(UUID.test(deviceToken), 'Expected pinned device UUID');
        this.deviceToken = deviceToken.toLowerCase();
        const rows: S3DashboardLocalTimingRow[] = [];
        let status: S3DashboardLocalTimingStatus['status'] = settings.status;
        let failure: string | null = settings.status === 'refused' ? settings.reason : null;
        try {
            if (settings.status === 'ready') {
                const saved = validateS3LibrarySettings(settings.settings);
                const bindings = saved.associations.filter(a => a.deviceToken === this.deviceToken);
                assert.ok(bindings.length <= MAX_ASSOCIATED, 'Associated local library count exceeds startup budget');
                this.policyJson = JSON.stringify({ version: 1, associations: bindings });
                for (const binding of bindings) {
                    let candidate: S3LibraryHandle | null = null;
                    try {
                        const config = saved.localLibraries.find(c => c.configurationId === binding.localConfigurationId);
                        assert.ok(config, 'Associated configuration absent');
                        const paths = resolveS3LocalLibraryFolder(config.selectedFolder);
                        assert.equal(path.relative(paths.databasePath, binding.localDatabasePath), '', 'Associated local database path changed');
                        const result = acquireS3LocalLibrary(this.manager, config);
                        if (result.status !== 'ready') throw Error(result.reason);
                        candidate = result.handle;
                        assert.equal(path.relative(result.paths.databasePath, binding.localDatabasePath), '', 'Associated local database path changed during acquisition');
                        assert.equal(candidate.informationUuid, binding.localInformationUuid, 'Associated local database identity changed');
                        const index = this.manager.prepareTrackIndex(candidate);
                        if (index.status !== 'ready') throw Error(index.reason);
                        this.locals.push(Object.freeze(result));
                        rows.push({ configurationId: binding.localConfigurationId, sourceName: binding.sourceName, status: 'ready', reason: null });
                    } catch (error) {
                        if (candidate) this.manager.remove(candidate);
                        rows.push({ configurationId: binding.localConfigurationId, sourceName: binding.sourceName, status: 'refused', reason: reason(error) });
                    }
                }
            }
        } catch (error) {
            // Configuration-wide refusal, unlike a missing individual library.
            this.locals.length = 0;
            for (const h of this.manager.list()) this.manager.remove(h);
            this.policyJson = JSON.stringify({ version: 1, associations: [] });
            rows.length = 0; status = 'refused'; failure = reason(error);
        }
        this.view = Object.freeze({ status, reason: failure, rows: Object.freeze(rows.map(r => Object.freeze(r))), timingAuthorized: false });
    }

    public snapshot(): S3DashboardLocalTimingStatus { return this.view; }
    public availableLocals(): readonly S3LocalLibraryResult[] {
        if (this.closed) return [];
        const current = this.manager.list();
        return Object.freeze(this.locals.filter(r => current.includes(r.handle)));
    }

    // One borrowed, read-only remote inventory. The remote acquisition host
    // retains all ownership and cleanup. Only exact current object handles can
    // be dispatched, never a guessed scope, hash, UUID or row ID.
    public bindRemote(remote: Inventory): S3DashboardTimingInventory {
        assert.ok(!this.closed && !this.bound, 'Local timing inventory already bound or closed');
        this.bound = true;
        const remoteHandles = () => remote.list().filter(h => h.scope.kind === 'remote' &&
            h.scope.deviceToken.toLowerCase() === this.deviceToken);
        const list = (): readonly S3LibraryHandle[] => this.closed ? [] : Object.freeze([
            ...remoteHandles(), ...this.manager.list()
        ]);
        const select = (h: S3LibraryHandle): Inventory | null => {
            if (this.closed) return null;
            if (h.scope.kind === 'local') return this.manager.list().includes(h) ? this.manager : null;
            return remoteHandles().includes(h) ? remote : null;
        };
        const inventory: Inventory = Object.freeze({
            list,
            readTrackByPath: (h: S3LibraryHandle, p: string) => select(h)?.readTrackByPath(h, p) ?? null,
            readTimingSnapshot: (h: S3LibraryHandle, p: string): ReturnType<Inventory['readTimingSnapshot']> => {
                const reader = select(h);
                return reader ? reader.readTimingSnapshot(h, p) : { status: 'refused', reason: 'Stale or foreign timing handle', timingAuthorized: false };
            }
        });
        const policy = new StageS3LibraryAssociations(inventory, this.policyJson);
        // Expose resolution only, not association mutations.
        const associations = Object.freeze({ resolve: policy.resolve.bind(policy) });
        return Object.freeze({ inventory, associations, availableLocals: () => this.availableLocals() });
    }

    public close(): void {
        if (this.closed) return;
        this.closed = true; this.locals.length = 0;
        this.view = Object.freeze({ status: 'closed', reason: null, rows: Object.freeze([]), timingAuthorized: false });
        this.manager.close();
    }
}
