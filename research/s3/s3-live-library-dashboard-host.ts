import * as assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { Script } from 'node:vm';
import type { S3LibraryHandle, S3LibraryTrack, StageS3MultiLibraryManager } from './s3-multi-library-manager';
import type { S3RemoteFileTransfer, S3RemoteRefreshResult, StageS3RemoteLibraryAcquisition } from './s3-remote-library-acquisition';
import type { S3SourceSnapshot } from './s3-source-controller';
import type { S3DashboardState, S3DashboardDeck } from './s3-dashboard-state';
import type { S3LivePresentationIdentity } from './s3-live-track-load-identity';
import { StageS3LiveLibraryPads } from './s3-live-library-pads';
import type { S3SdDashboardPadBanks } from './s3-dashboard-sd-display-projection';
import { StageS3LiveLibraryAcquisition } from './s3-live-library-acquisition';
import { StageS3LiveLibraryTransfer } from './s3-live-library-transfer';
import { StageS3LiveLibraryDisplay } from './s3-live-library-display';
import type { S3DisplayDeck, S3LiveDisplayImage, S3LiveLibraryDisplay } from './s3-live-library-display';
import { artworkTestImages } from './s3-library-artwork-image';
import { StageS3DashboardTimingBridge } from './s3-dashboard-timing-bridge';
import type { S3DashboardTimingView } from './s3-dashboard-timing-bridge';
import type { StageS3DashboardLocalTiming } from './s3-dashboard-local-timing';
import type { S3LiveTimingObserver } from './s3-live-adapter';
import type { ClockPrediction, S2Deck } from '../s2/s2-predictive-clock';
import type { S3LiveLibraryContext, S3LiveLibraryResolution } from './s3-live-library-resolver';
import type { S3PreparedRecordingLibraries } from './s3-recording-library-metadata-acquisition';
import type { S3MultiLibraryRecordingArtworkSource } from './s3-multi-library-recording-artwork-collector';
import type { S3FetchedArtwork } from './s3-library-artwork-image';

// F10C3B2: the existing live adapter owns StageLinQ. This host borrows its
// FileTransfer once. No second client, retry or synchronization authority.
// Optional F10C4C4C2B associated timing comparison owns local snapshots separately.
// The legacy single-library recording/pad catalog receives only its admitted RAM image.
type Manager = Pick<StageS3MultiLibraryManager, 'list' | 'prepareTrackIndex' | 'readTrackByPath' | 'readPadFields' | 'remove' | 'close'> &
    Partial<Pick<StageS3MultiLibraryManager, 'readTimingSnapshot' | 'listIndexedTrackPaths'>>;
type Remote = Pick<StageS3RemoteLibraryAcquisition, 'refresh' | 'close' | 'readArtwork'>;
export type S3LegacyLibraryService = NonNullable<ReturnType<StageS3LiveLibraryTransfer['legacyService']>>;
type Resources = { manager: Manager; createRemote: (service: S3RemoteFileTransfer, sessionId: string, deviceToken: string) => Remote };
type Phase = 'waiting' | 'loading' | 'ready' | 'failed' | 'closed';
type TimingLocal = Pick<StageS3DashboardLocalTiming, 'bindRemote' | 'close'>;
type TimingPredict = (deck: S2Deck, nowNs: bigint) => ClockPrediction;
type TimingConfig = { local: TimingLocal; predict: TimingPredict; now: () => bigint };
type RecordingManager = Pick<StageS3MultiLibraryManager, 'list' | 'listIndexedTrackPaths' | 'readPadFields'>;
type RecordingAccess = Readonly<{ manager: RecordingManager; acquisition: StageS3LiveLibraryAcquisition;
    transfer: StageS3LiveLibraryTransfer; remote: Remote; context: S3LiveLibraryContext; token: number }>;
type PreparedRecording = Extract<S3PreparedRecordingLibraries, { status: 'ready' }>;
function recordingUnavailable(status: 'missing' | 'refused', reason: string): S3PreparedRecordingLibraries {
    return Object.freeze({ status, reason, timingAuthorized: false });
}
const EMPTY: S3LiveLibraryDisplay = Object.freeze({ title: null, artist: null, album: null, artworkUrl: null,
    metadataStatus: 'unavailable', sourceName: null, timingAuthorized: false });
function realResources(): Resources {
    // Load native SQLite only for a real live host, not deterministic tests.
    const { StageS3MultiLibraryManager } = require('./s3-multi-library-manager') as typeof import('./s3-multi-library-manager');
    const { StageS3RemoteLibraryAcquisition } = require('./s3-remote-library-acquisition') as typeof import('./s3-remote-library-acquisition');
    const manager = new StageS3MultiLibraryManager();
    return { manager, createRemote: (service, sessionId, token) => new StageS3RemoteLibraryAcquisition(manager, service, sessionId, token) };
}
export class StageS3LiveLibraryDashboardHost {
    private phase: Phase = 'waiting';
    private ownerToken: number | null = null;
    private transfer: StageS3LiveLibraryTransfer | null = null;
    private acquisition: StageS3LiveLibraryAcquisition | null = null;
    private display: StageS3LiveLibraryDisplay | null = null;
    private pads: StageS3LiveLibraryPads | null = null;
    private legacyAvailable = false;
    private timingConfig: TimingConfig | null = null;
    private timingBridge: StageS3DashboardTimingBridge | null = null;
    private timingToken: number | null = null;
    private timingRetired = false;
    // F10D4A: borrowed remote resources, never exposed to the browser.
    private recordingAccess: RecordingAccess | null = null;
    private recordingPreparation: Promise<S3PreparedRecordingLibraries> | null = null;
    private recordingPrepared: PreparedRecording | null = null;
    public constructor(private readonly deviceToken: string, private readonly legacySourceName: string | null,
        private readonly owner: () => S3SourceSnapshot, private readonly readState: () => S3DashboardState,
        private readonly resources: () => Resources = realResources,
        private readonly readPresentationIdentity?: (deck: S3DisplayDeck) => S3LivePresentationIdentity | null) { }
    // The caller acquires local snapshots BEFORE starting telemetry. The
    // returned observer belongs to the adapter; closing it must not close
    // remote metadata, FileTransfer, or the playback clock.
    public configureTiming(local: TimingLocal, predict: TimingPredict,
        now: () => bigint = () => process.hrtime.bigint()): S3LiveTimingObserver {
        assert.ok(this.phase === 'waiting' && this.timingConfig === null && !this.timingRetired,
            'Timing configuration already supplied or retired');
        this.timingConfig = { local, predict, now };
        const observer: S3LiveTimingObserver = {
            observeTelemetry: (token, kind, fields, ns) => {
                if (!this.timingConfig || this.timingRetired) return;
                // The actual adapter token is passed by the adapter itself.
                // Its controller is already connecting when connected arrives.
                const owner = this.owner();
                if (owner.mode !== 'live' || owner.token !== token ||
                    (owner.status !== 'connecting' && owner.status !== 'ready')) return;
                if (this.timingToken !== null && this.timingToken !== token) {
                    this.retireTiming(); return;
                }
                if (!this.timingBridge) {
                    if (kind !== 'connected' || fields.deviceToken !== this.deviceToken.toLowerCase()) return;
                    const config = this.timingConfig;
                    this.timingBridge = new StageS3DashboardTimingBridge(this.deviceToken, token,
                        this.owner, config.predict, config.now);
                    this.timingToken = token;
                }
                this.timingBridge.observeTelemetry(token, kind, fields, ns);
            },
            observeClock: (token, device, observation, result) => {
                this.timingBridge?.observeClock(token, device, observation, result);
            },
            close: () => this.retireTiming()
        };
        return Object.freeze(observer);
    }
    private retireTiming(): void {
        if (this.timingRetired) return;
        this.timingRetired = true;
        const bridge = this.timingBridge, config = this.timingConfig;
        this.timingBridge = null; this.timingConfig = null; this.timingToken = null;
        try { bridge?.close(); }
        catch (error) { console.warn('F10C4C4C2B timing bridge close failed:', String(error)); }
        try { config?.local.close(); }
        catch (error) { console.warn('F10C4C4C2B local timing close failed:', String(error)); }
    }
    private attachTiming(manager: Manager, context: S3LiveLibraryContext,
        acquisition: StageS3LiveLibraryAcquisition): void {
        if (!this.timingConfig || this.timingRetired) return;
        try {
            assert.ok(this.timingBridge && this.timingToken === this.ownerToken &&
                typeof manager.readTimingSnapshot === 'function', 'No current timing observer or reader');
            const readTiming = manager.readTimingSnapshot.bind(manager);
            const bound = this.timingConfig.local.bindRemote({
                list: () => manager.list().filter(h => acquisition.isCurrent(h)),
                readTrackByPath: (h, p) => acquisition.isCurrent(h) ? manager.readTrackByPath(h, p) : null,
                readTimingSnapshot: (h, p) => acquisition.isCurrent(h) ? readTiming(h, p) :
                    { status: 'refused', reason: 'Remote timing revision retired', timingAuthorized: false }
            });
            this.timingBridge.attach(bound, context, h => this.status === 'ready' && acquisition.isCurrent(h));
        } catch (error) {
            console.warn('F10C4C4C2B associated timing unavailable (display and clock independent):', String(error));
            this.retireTiming();
        }
    }
    // Invoke only on the existing low-rate host maintenance tick. No SQLite
    // queries are issued from telemetry callbacks or readTiming().
    public refreshTiming(): void {
        try {
            if (this.status === 'ready') this.timingBridge?.refresh();
        } catch (error) {
            console.warn('F10C4C4C2B timing refresh failed:', String(error));
            this.retireTiming();
        }
    }
    public readTiming(deck: S3DashboardDeck, state: S3DashboardState): S3DashboardTimingView | null {
        try {
            if (this.status !== 'ready' || !this.timingBridge || state.mode !== 'live' ||
                state.sourceStatus !== 'ready' || state.sessionToken !== this.ownerToken ||
                deck.clockStatus !== 'fresh' || deck.trackKey === null ||
                this.currentPath(deck.deck) !== deck.trackKey) return null;
            const result = this.timingBridge.read(deck.deck);
            return this.status === 'ready' && this.currentPath(deck.deck) === deck.trackKey ? result : null;
        } catch (error) {
            console.warn('F10C4C4C2B timing projection failed:', String(error));
            this.retireTiming(); return null;
        }
    }
    private recordingCurrent(access: RecordingAccess): boolean {
        const owner = this.owner();
        return this.status === 'ready' && this.recordingAccess === access &&
            owner.mode === 'live' && owner.status === 'ready' && owner.token === access.token;
    }
    // Call outside telemetry callbacks. A single preparation per current
    // inventory is shared by concurrent callers and subsequent recordings.
    // Native decoding is loaded only if the real manager supports enumeration.
    public prepareRecordingLibraries(): Promise<S3PreparedRecordingLibraries> {
        try {
            const access = this.recordingAccess;
            if (!access || !this.recordingCurrent(access))
                return Promise.resolve(recordingUnavailable('missing', 'REMOTE_INVENTORY_UNAVAILABLE'));
            if (this.recordingPrepared && this.isRecordingLibrariesCurrent(this.recordingPrepared))
                return Promise.resolve(this.recordingPrepared);
            if (this.recordingPreparation) return this.recordingPreparation;
            this.recordingPrepared = null;
            const { acquireS3RecordingLibraries } = require('./s3-recording-library-metadata-acquisition') as
                typeof import('./s3-recording-library-metadata-acquisition');
            const work = acquireS3RecordingLibraries(access.context, access.token, access.manager, access.acquisition, this.owner)
                .then(result => {
                    if (!this.recordingCurrent(access)) return recordingUnavailable('refused', 'RECORDING_INVENTORY_RETIRED');
                    if (result.status === 'ready') this.recordingPrepared = result;
                    return result;
                }).catch(() => recordingUnavailable('refused', 'RECORDING_PREPARATION_FAILED'))
                .finally(() => { if (this.recordingPreparation === work) this.recordingPreparation = null; });
            this.recordingPreparation = work;
            return work;
        } catch { return Promise.resolve(recordingUnavailable('refused', 'RECORDING_PREPARATION_FAILED')); }
    }
    public isRecordingLibrariesCurrent(value: S3PreparedRecordingLibraries): boolean {
        try {
            const access = this.recordingAccess;
            if (!access || value.status !== 'ready' || value !== this.recordingPrepared || !this.recordingCurrent(access)) return false;
            const { isS3PreparedRecordingLibrariesCurrent } = require('./s3-recording-library-metadata-acquisition') as
                typeof import('./s3-recording-library-metadata-acquisition');
            return isS3PreparedRecordingLibrariesCurrent(value, access.manager, access.acquisition, this.owner);
        } catch { return false; }
    }
    // Trusted collector only: exact admitted track keys and handles, no raw
    // transport or arbitrary filesystem path. The same transfer queue used
    // by live display serializes every recording artwork transaction.
    public recordingArtworkSource(prepared: PreparedRecording): S3MultiLibraryRecordingArtworkSource | null {
        try {
            const access = this.recordingAccess;
            if (!access || !this.isRecordingLibrariesCurrent(prepared)) return null;
            const paths = new Map<string, { handle: S3LibraryHandle; id: number }>();
            const ids = new Map<S3LibraryHandle, Set<number>>();
            for (const input of prepared.inputs) {
                const set = new Set<number>(); ids.set(input.handle, set);
                for (const entry of input.entries) {
                    const m = entry.metadata; set.add(m.sdTrackId);
                    paths.set(m.networkPath, { handle: input.handle, id: m.sdTrackId });
                }
            }
            const current = (h: S3LibraryHandle): boolean => ids.has(h) &&
                this.isRecordingLibrariesCurrent(prepared) && access.acquisition.isCurrent(h);
            const missing = (): S3FetchedArtwork => ({ status: 'unavailable', reason: 'Recording artwork source unavailable' });
            const unavailable = (): S3LiveLibraryResolution => ({ status: 'unavailable', reason: 'STALE_SNAPSHOT' });
            const source: S3MultiLibraryRecordingArtworkSource = {
                isCurrent: current,
                resolve: key => {
                    const admission = key === null ? undefined : paths.get(key);
                    if (!admission || !current(admission.handle)) return unavailable();
                    const result = access.acquisition.resolve(key);
                    return result.status === 'resolved' && result.handle === admission.handle &&
                        result.networkPath === key && result.track.id === admission.id && current(admission.handle) ? result : unavailable();
                },
                readArtwork: async (h, id) => {
                    if (!current(h) || !ids.get(h)?.has(id)) return missing();
                    const result = await access.transfer.artwork(async () =>
                        current(h) ? access.remote.readArtwork(h, id) : missing());
                    return current(h) ? result : missing();
                }
            };
            return Object.freeze(source);
        } catch { return null; }
    }
    private current(): boolean {
        const owner = this.owner();
        return this.ownerToken !== null && owner.token === this.ownerToken && owner.mode === 'live' &&
            (owner.status === 'connecting' || owner.status === 'ready');
    }
    private retire(phase: 'failed' | 'closed'): void {
        this.phase = phase; this.legacyAvailable = false;
        this.recordingAccess = null; this.recordingPrepared = null; this.recordingPreparation = null;
        this.retireTiming();
        this.pads?.close(); this.pads = null;
        try { this.transfer?.close(); }
        finally { try { this.display?.close(); } finally { this.acquisition?.close(); } }
    }
    public get status(): Phase {
        if ((this.phase === 'loading' || this.phase === 'ready') && !this.current()) this.retire('closed');
        if (this.phase === 'ready' && (!this.transfer?.ready || this.acquisition?.snapshot().phase !== 'ready')) this.retire('failed');
        return this.phase;
    }
    public get legacyReady(): boolean {
        return this.status === 'ready' && this.legacyAvailable && this.transfer?.legacyService() != null;
    }
    public presentationIdentity(deck: S3DisplayDeck): S3LivePresentationIdentity | null {
        const owner = this.owner();
        if (!this.readPresentationIdentity || owner.mode !== 'live' || owner.status !== 'ready' ||
            owner.token !== this.ownerToken || this.phase === 'closed') return null;
        const id = this.readPresentationIdentity(deck);
        return id && id.deck === deck && id.sessionToken === owner.token &&
            id.deviceToken === this.deviceToken.toLowerCase() && id.timingAuthorized === false ? id : null;
    }
    private currentPath(deck: S3DisplayDeck): string | null {
        if (this.status !== 'ready') return null;
        if (this.readPresentationIdentity) return this.presentationIdentity(deck)?.networkPath ?? null;
        const state = this.readState();
        if (state.mode !== 'live' || state.sourceStatus !== 'ready' || state.sessionToken !== this.ownerToken) return null;
        const row = state.decks.find(d => d.deck === deck);
        return row?.clockStatus === 'fresh' ? row.trackKey : null;
    }
    // Called only for the existing pinned hardware, from its live connection
    // callback. A duplicate callback cannot restart or replace this session.
    public async start(raw: S3RemoteFileTransfer | null, prepareLegacy?: (service: S3LegacyLibraryService) => Promise<void>): Promise<void> {
        if (this.phase !== 'waiting') return;
        this.ownerToken = this.owner().token;
        this.phase = 'loading';
        let unownedManager: Manager | null = null;
        try {
            assert.ok(raw && this.current(), 'No current FileTransfer service');
            const sessionId = randomUUID();
            const { manager, createRemote } = this.resources(); unownedManager = manager;
            const transfer = new StageS3LiveLibraryTransfer(raw, { sessionId, deviceToken: this.deviceToken,
                legacySourceName: this.legacySourceName }, () => this.current() && this.phase !== 'closed' && this.phase !== 'failed',
                h => this.acquisition?.isCurrent(h) === true);
            this.transfer = transfer;
            const remote = createRemote(transfer.service, sessionId, this.deviceToken);
            const acquisition = new StageS3LiveLibraryAcquisition(manager, remote, { sessionId, deviceToken: this.deviceToken },
                this.ownerToken, this.owner);
            this.acquisition = acquisition; unownedManager = null;
            this.pads = new StageS3LiveLibraryPads(acquisition, manager);
            this.display = new StageS3LiveLibraryDisplay(acquisition, {
                readArtwork: (h, id) => transfer.artwork(() => remote.readArtwork(h, id))
            }, deck => this.currentPath(deck), deck => this.readPresentationIdentity
                ? this.presentationIdentity(deck)?.loadRevision ?? null : 0);
            const inventory = await transfer.refresh(() => acquisition.refresh(), () => {
                if (this.legacySourceName === null || !prepareLegacy) return null;
                const matches = manager.list().filter(h => h.scope.kind === 'remote' && h.scope.sourceName === this.legacySourceName && acquisition.isCurrent(h));
                return matches.length === 1 ? matches[0] : null;
            });
            assert.ok(this.current() && transfer.ready && acquisition.snapshot().phase === 'ready', 'Live library owner ended');
            this.phase = 'ready';
            if (typeof manager.listIndexedTrackPaths === 'function') {
                this.recordingAccess = Object.freeze({
                    manager: { list: () => manager.list(), listIndexedTrackPaths: manager.listIndexedTrackPaths.bind(manager),
                        readPadFields: manager.readPadFields.bind(manager) }, acquisition, transfer, remote,
                    context: Object.freeze({ sessionId, deviceToken: this.deviceToken.toLowerCase() }), token: this.ownerToken
                });
            }
            this.attachTiming(manager, { sessionId, deviceToken: this.deviceToken }, acquisition);
            console.log('F10C3B2 live library inventory: ' + JSON.stringify(inventory));
            const legacy = transfer.legacyService();
            if (legacy && prepareLegacy) {
                this.legacyAvailable = true;
                try { await prepareLegacy(legacy); }
                catch (error) { this.legacyAvailable = false; console.warn('F10C3B2 legacy catalog unavailable:', String(error)); }
            }
        } catch (error) {
            unownedManager?.close();
            if ((this.phase as Phase) !== 'closed') this.retire('failed');
            console.warn('F10C3B2 live libraries unavailable (clock independent):', String(error));
        }
    }
    public lookup(deck: S3DisplayDeck, expectedPath: string | null): S3LiveLibraryDisplay {
        if (this.status !== 'ready' || !this.display) return EMPTY;
        // Always update/revoke a ticket, even for an unloaded deck. Compare
        // against the state being rendered before publishing a result.
        const path = this.currentPath(deck);
        const result = this.display.lookup(deck);
        return path !== null && path === expectedPath ? result : EMPTY;
    }
    public readPads(deck: S3DashboardDeck, state: S3DashboardState): S3SdDashboardPadBanks | null {
        if (this.status !== 'ready' || !this.pads) return null;
        const projector = this.pads, independent = this.readPresentationIdentity !== undefined;
        if (state.mode !== 'live' || state.sourceStatus !== 'ready' || state.sessionToken !== this.ownerToken ||
            (!independent && deck.clockStatus !== 'fresh') || deck.trackKey === null || this.currentPath(deck.deck) !== deck.trackKey) {
            projector.clear(deck.deck); return null;
        }
        const pads = projector.read(deck, independent);
        return this.status === 'ready' && this.currentPath(deck.deck) === deck.trackKey ? pads : null;
    }
    public async getImage(id: string): Promise<S3LiveDisplayImage | null> {
        if (this.status !== 'ready' || !this.display) return null;
        const image = await this.display.getImage(id);
        return this.status === 'ready' ? image : null;
    }
    public close(): void { this.retire('closed'); }
}

// Adapt only the live browser response, not the shared/offline source file.
// Keep the original UI's generation check, image errors and pad/timeline code.
export function wireS3LibraryArtworkBrowser(source: string): string {
    const old = String.raw`/^\/api\/artwork\/[A-Za-z0-9_-]{27}\.jpg$/.test(url)`;
    const next = String.raw`/^\/api\/library-artwork\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(url)`;
    const oldHint = '(display.album ? `SD metadata · ${display.album}` : "SD display metadata")';
    const newHint = '`SD metadata · ${display.sourceName || "Mounted library"}${display.album ? " · " + display.album : ""}`';
    assert.equal(source.split(old).length, 2, 'Live artwork URL anchor changed');
    assert.equal(source.split(oldHint).length, 2, 'Live metadata hint anchor changed');
    const result = source.replace(old, next).replace(oldHint, newHint);
    new Script(result, { filename: 's3-dashboard-artwork.js' });
    return result;
}

// Uses real coordinator/transfer/resolver/display with an injected in-memory
// inventory and wire. Native SQLite and actual dashboard remain user tests.
async function selfTest(): Promise<void> {
    const device = randomUUID(), joe = 'Fixture Library A (SD)', nick = 'Fixture Library B (SD)';
    const imageA = Buffer.alloc(4096, 1), imageB = Buffer.alloc(8192, 2);
    const databasePath = (source: string): string => `/${source}/Engine Library/Database2/m.db`;
    const path = (source: string): string => `net://${device}/${source}/Engine Library/Music/Same.flac`;
    let owner: S3SourceSnapshot = { mode: 'live', token: 2, status: 'connecting', error: null };
    let state: S3DashboardState = { mode: 'live', sourceStatus: 'connecting', sessionToken: 2, crossfaderPosition: null, decks: [] };
    const setDeck = (deck: S3DisplayDeck, trackKey: string | null): void => {
        state = { ...state, decks: [...state.decks.filter(d => d.deck !== deck), { deck, trackKey,
            clockStatus: trackKey ? 'fresh' : 'unavailable', positionSeconds: null, ageMs: null, beat: null, bpm: null, faderPosition: null }] };
    };
    const images = artworkTestImages(), jpegPath = `/${joe}/Engine Library/Artwork/${'A'.repeat(27)}.jpg`;
    const files = new Map([[databasePath(joe), imageA], [databasePath(nick), imageB], [jpegPath, images.jpegA]]);
    let reads = 0, managerClosed = 0, failed = false, pause: Promise<void> | null = null;
    const wire: S3RemoteFileTransfer = {
        getSources: async () => [joe,nick].map(name => ({ name, database: { location: databasePath(name), size: files.get(databasePath(name))!.length } })),
        getFileSize: async p => files.get(p)?.length ?? 0,
        getFileRange: async (p, offset, length) => { reads++; if (pause) await pause; if (failed) throw Error('Wire failed'); return Buffer.from(files.get(p)?.subarray(offset,offset+length) ?? Buffer.alloc(0)); },
        addListener: (): void => { }, removeListener: (): void => { }
    };
    const factory = (): Resources => {
        const rows = new Map<S3LibraryHandle, S3LibraryTrack>();
        const manager: Manager = {
            list: () => [...rows.keys()], prepareTrackIndex: () => ({ status: 'ready', uniquePaths: 1, ambiguousPaths: 0, skippedRows: 0 }),
            readTrackByPath: (h, p) => rows.get(h)?.path === p ? rows.get(h)! : null,
            readPadFields: (h, p) => {
                const track = rows.get(h);
                return track && track.path === p ? { status: 'missing', track, timingAuthorized: false } :
                    { status: 'refused', reason: 'Unknown track', timingAuthorized: false };
            },
            remove: h => rows.delete(h), close: () => { managerClosed++; rows.clear(); }
        };
        return { manager, createRemote: (service, sessionId, token) => ({
            close: (): void => { rows.clear(); },
            refresh: async (): Promise<S3RemoteRefreshResult> => {
                const sources = await service.getSources(); const libraries: S3RemoteRefreshResult['libraries'][number][] = [];
                for (const source of sources) {
                    const bytes = await service.getFileRange(source.database.location, 0, source.database.size);
                    const h: S3LibraryHandle = { scope: { kind: 'remote', sessionId, deviceToken: token, sourceName: source.name },
                        revision: randomUUID(), informationUuid: null, sha256: createHash('sha256').update(bytes).digest('hex'), imageBytes: bytes.length, timingAuthorized: false };
                    rows.set(h, { id: 1, path: 'Music/Same.flac', title: source.name, artist: 'Artist', album: null, artworkId: 1 });
                    libraries.push({ status: 'ready', handle: h, sourceName: source.name, databasePath: source.database.location });
                }
                return { libraries, requestedDatabaseBytes: imageA.length + imageB.length };
            },
            readArtwork: async (h, id) => {
                assert.equal(id, 1);
                if (h.scope.kind === 'remote' && h.scope.sourceName === nick) return { status: 'ready', origin: 'embedded', mimeType: 'image/png', artworkId: id, bytes: images.png };
                const bytes = await service.getFileRange(jpegPath, 0, images.jpegA.length);
                return { status: 'ready', origin: 'external-remote', mimeType: 'image/jpeg', artworkId: id, bytes };
            }
        }) };
    };
    const presentation = new Map<S3DisplayDeck, S3LivePresentationIdentity>();
    let revision = 0;
    const present = (deck: S3DisplayDeck, networkPath: string | null): void => {
        if (networkPath === null) presentation.delete(deck);
        else presentation.set(deck, { deck, deviceToken: device, sessionToken: owner.token,
            loadRevision: ++revision, networkPath, identityChangedNs: 0n, timingAuthorized: false });
        setDeck(deck, networkPath);
    };
    const host = new StageS3LiveLibraryDashboardHost(device, joe, () => owner, () => state, factory,
        deck => presentation.get(deck) ?? null);
    let legacy: S3LegacyLibraryService | null = null;
    await host.start(wire, async service => {
        legacy = service;
        assert.deepEqual(await service.getFileRange(databasePath(joe), 0, imageA.length), imageA);
        assert.equal((await service.getFileRange(databasePath(nick), 0, imageB.length)).length, 0);
    });
    assert.equal(reads, 2); assert.equal(host.status, 'ready'); assert.ok(host.legacyReady);
    await host.start(wire, async (): Promise<void> => { throw Error('Duplicate connection'); }); assert.equal(reads, 2);
    owner = { ...owner, status: 'ready' }; state = { ...state, sourceStatus: 'ready' };
    present('A', path(joe)); present('B', path(nick));
    const a = host.lookup('A', path(joe)), b = host.lookup('B', path(nick));
    const deckA = state.decks.find(d => d.deck === 'A')!;
    assert.equal(host.readPads(deckA, { ...state, sessionToken: 999 }), null);
    assert.equal(host.readPads({ ...deckA, trackKey: path(nick) }, state), null);
    const duringLoss: S3DashboardDeck = { ...deckA, clockStatus: 'stale', positionSeconds: null };
    const staticPads = host.readPads(duringLoss, state);
    assert.equal(staticPads?.cueStatus, 'missing');
    state = { ...state, decks: state.decks.map((d): S3DashboardDeck => ({ ...d, clockStatus: 'unavailable', trackKey: null, positionSeconds: null })) };
    assert.equal(host.lookup('A', path(joe)).artworkUrl, a.artworkUrl);
    assert.equal(host.lookup('B', path(nick)).artworkUrl, b.artworkUrl);
    assert.equal(host.readPads(duringLoss, state)?.cueStatus, 'missing');
    const missingPads = host.readPads(deckA, state);
    assert.equal(missingPads?.cueStatus, 'missing'); assert.equal(missingPads?.loopStatus, 'missing');
    assert.equal(missingPads?.timeline, null); assert.equal(missingPads?.cue, null);
    console.log('F10C4B dashboard pad projection session, path and missing-row guards: PASS');
    assert.equal(a.sourceName, joe); assert.equal(b.sourceName, nick); assert.notEqual(a.artworkUrl, b.artworkUrl);
    assert.ok(a.artworkUrl && b.artworkUrl && legacy); const ai = a.artworkUrl.split('/').pop()!, bi = b.artworkUrl.split('/').pop()!;
    const [jpg, png, size] = await Promise.all([host.getImage(ai),host.getImage(bi),(legacy as S3LegacyLibraryService).getFileSize(jpegPath)]);
    assert.deepEqual(jpg?.bytes, images.jpegA); assert.equal(jpg?.mimeType, 'image/jpeg');
    assert.deepEqual(png?.bytes, images.png); assert.equal(png?.mimeType, 'image/png'); assert.equal(size,images.jpegA.length);
    assert.deepEqual(await (legacy as S3LegacyLibraryService).getFileRange(jpegPath,0,size),images.jpegA);
    console.log('Shared transfer, scoped display and legacy image reuse: PASS');
    present('A', null); assert.equal(host.lookup('A',null).artworkUrl,null); assert.equal(await host.getImage(ai),null);
    present('A',path(joe)); const fresh = host.lookup('A',path(joe)).artworkUrl; assert.ok(fresh);
    let release!: () => void; pause = new Promise<void>(resolve => { release = resolve; });
    const pending = host.getImage(fresh.split('/').pop()!); await Promise.resolve(); await Promise.resolve();
    present('A',path(nick)); host.lookup('A',path(nick)); release(); assert.equal(await pending,null); pause=null;
    assert.equal(host.lookup('A',path(joe)).metadataStatus,'unavailable');
    console.log('Current deck path, ticket revocation and late image refusal: PASS');
    present('A',path(joe)); const fresh2=host.lookup('A',path(joe)).artworkUrl; assert.ok(fresh2); failed=true;
    assert.equal(await host.getImage(fresh2.split('/').pop()!),null); assert.equal(host.status,'failed'); assert.equal(host.legacyReady,false);
    assert.equal(await host.getImage(bi),null); assert.equal(owner.status,'ready'); host.close(); assert.equal(managerClosed,1);
    const second=new StageS3LiveLibraryDashboardHost(device,joe,()=>owner,()=>state,factory); failed=false;
    pause=new Promise<void>(resolve=>{release=resolve;}); const starting=second.start(wire,async (): Promise<void>=>{throw Error('Late legacy callback');});
    await Promise.resolve(); await Promise.resolve(); owner={...owner,token:3,status:'disconnected'}; release(); await starting; second.close(); assert.equal(managerClosed,2);
    console.log('Transport retirement and owner transition keep clock independent: PASS');
    owner={...owner,token:4,status:'connecting'};
    state={...state,sessionToken:4,sourceStatus:'connecting',decks:[]};
    presentation.clear(); pause=null;
    const neutral=new StageS3LiveLibraryDashboardHost(device,null,()=>owner,()=>state,factory,deck=>presentation.get(deck)??null);
    await neutral.start(wire);
    owner={...owner,status:'ready'}; state={...state,sourceStatus:'ready'};
    present('A',path(joe)); present('B',path(nick));
    assert.equal(neutral.legacyReady,false);
    const neutralA=neutral.lookup('A',path(joe)), neutralB=neutral.lookup('B',path(nick));
    assert.equal(neutralA.title,joe); assert.equal(neutralB.title,nick);
    assert.ok(neutralA.artworkUrl && neutralB.artworkUrl && neutralA.artworkUrl!==neutralB.artworkUrl);
    assert.ok(await neutral.getImage(neutralA.artworkUrl.split('/').pop()!));
    assert.ok(await neutral.getImage(neutralB.artworkUrl.split('/').pop()!));
    neutral.close(); assert.equal(managerClosed,3);
    console.log('No preferred library: independent display and artwork: PASS');
    const browser = String.raw`const url=''; const valid = /^\/api\/artwork\/[A-Za-z0-9_-]{27}\.jpg$/.test(url);` +
        ' const display={}; const hint = (display.album ? `SD metadata · ${display.album}` : "SD display metadata");';
    const adapted=wireS3LibraryArtworkBrowser(browser);
    assert.ok(adapted.includes('library-artwork'));
    assert.throws(()=>wireS3LibraryArtworkBrowser('const x=1;'),/anchor/);
    console.log('Live browser URL and provenance anchors: PASS');
    console.log('S3-F10C3B2 dashboard library host: PASS (hardware NONE)');
}
if (require.main === module) selfTest().catch(error => { console.error(error); process.exitCode=1; });
