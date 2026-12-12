import { compareS3AssociatedTimingEvidence } from './s3-associated-timing-evidence';
import type { S3AssociatedTimingEvidence } from './s3-associated-timing-evidence';
import type { S3LibraryHandle, StageS3MultiLibraryManager } from './s3-multi-library-manager';
import type { StageS3LibraryAssociations } from './s3-library-association';
import type { S3LocalLibraryResult } from './s3-local-library-acquisition';
import type { S3LiveLibraryContext } from './s3-live-library-resolver';
import type { S3SourceSnapshot } from './s3-source-controller';
import type { S3DashboardDeck } from './s3-dashboard-state';

// F10C4C3: internal, per-deck stored-evidence lifecycle. The trusted host
// owns the source token and real load revisions (including same-path reloads).
// It must call prepare outside telemetry callbacks and supply current acquired
// local results and current remote ownership. No disk/network I/O here, no
// clock correction, grid selection, scheduling or synchronization authority.
type Deck = S3DashboardDeck['deck'];
type Inventory = Pick<StageS3MultiLibraryManager, 'list' | 'readTrackByPath' | 'readTimingSnapshot'>;
type Associations = Pick<StageS3LibraryAssociations, 'resolve'>;
type Matched = Extract<S3AssociatedTimingEvidence, { status: 'matched' }>;
const DECKS: readonly Deck[] = ['A', 'B', 'C', 'D'];
const MAX_CLOCK_AGE_MS = 500; // same conservative bound as the F8G1 preview gate
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type S3TimingDeckObservation = Readonly<{
    deck: Deck;
    sessionToken: number;
    // Must change on every load/unload/identity transition, even A -> B -> A.
    // Never synthesize this from dashboard polling or elapsed playback time.
    loadRevision: number;
    networkPath: string | null;
    songLoaded: boolean | null;
    clockStatus: S3DashboardDeck['clockStatus'];
    clockAgeMs: number | null;
}>;
export type S3LiveTimingEvidenceHost = Readonly<{
    owner: () => S3SourceSnapshot;
    observeDeck: (deck: Deck) => S3TimingDeckObservation | null;
    availableLocals: () => readonly S3LocalLibraryResult[];
    remoteCurrent: (handle: S3LibraryHandle) => boolean;
}>;
type Current = S3TimingDeckObservation & { networkPath: string };
type Cached = Readonly<{ observation: Current; evidence: Matched }>;
function refused(reason: string): S3AssociatedTimingEvidence {
    return Object.freeze({ status: 'refused', reason, timingAuthorized: false });
}
// The decoder returns owned plain objects and arrays. Freeze the complete
// decoded snapshot before caching it; do not freeze manager/association handles.
function freezeSnapshot(value: unknown): void {
    if (value === null || typeof value !== 'object') return;
    for (const child of Object.values(value)) freezeSnapshot(child);
    Object.freeze(value);
}

export class StageS3LiveAssociatedTiming {
    private readonly entries = new Map<Deck, Cached>();
    private readonly context: S3LiveLibraryContext;
    private closed = false;
    public constructor(private readonly manager: Inventory, private readonly associations: Associations,
        context: S3LiveLibraryContext, private readonly ownerToken: number,
        private readonly host: S3LiveTimingEvidenceHost) {
        if (!UUID.test(context.sessionId) || !UUID.test(context.deviceToken) ||
            !Number.isSafeInteger(ownerToken) || ownerToken <= 0) throw Error('Invalid live timing context');
        this.context = Object.freeze({ sessionId: context.sessionId.toLowerCase(), deviceToken: context.deviceToken.toLowerCase() });
    }
    public clear(deck: Deck): void { this.entries.delete(deck); }
    public close(): void { this.closed = true; this.entries.clear(); }
    private ownerReady(): boolean {
        if (this.closed) return false;
        const owner = this.host.owner();
        if (owner.token !== this.ownerToken || owner.mode !== 'live' ||
            owner.status === 'disconnected' || owner.status === 'failed') {
            this.close(); return false;
        }
        if (owner.status !== 'ready') { this.entries.clear(); return false; }
        return true;
    }
    private observation(deck: Deck): Current | null {
        if (!this.ownerReady()) return null;
        const o = this.host.observeDeck(deck);
        if (!o || o.deck !== deck || o.sessionToken !== this.ownerToken ||
            !Number.isSafeInteger(o.loadRevision) || o.loadRevision <= 0 ||
            typeof o.networkPath !== 'string' || o.networkPath.length === 0 || o.networkPath.length > 8192 ||
            o.songLoaded !== true || o.clockStatus !== 'fresh' ||
            typeof o.clockAgeMs !== 'number' || !Number.isFinite(o.clockAgeMs) ||
            o.clockAgeMs < 0 || o.clockAgeMs > MAX_CLOCK_AGE_MS || !this.ownerReady()) return null;
        // Copy scalar fields; a host reusing a mutable observation cannot
        // retroactively change the identity of a cached entry.
        return Object.freeze({ ...o, networkPath: o.networkPath });
    }
    private sameLoad(a: Current, b: Current): boolean {
        return a.deck === b.deck && a.sessionToken === b.sessionToken &&
            a.loadRevision === b.loadRevision && a.networkPath === b.networkPath;
    }
    private evidenceCurrent(e: Matched): boolean {
        if (!this.ownerReady() || e.timingAuthorized !== false ||
            e.remote.scope.kind !== 'remote' || e.local.scope.kind !== 'local' ||
            e.remote.scope.sessionId.toLowerCase() !== this.context.sessionId ||
            e.remote.scope.deviceToken.toLowerCase() !== this.context.deviceToken ||
            !this.host.remoteCurrent(e.remote)) return false;
        const handles = this.manager.list();
        if (!handles.includes(e.remote) || !handles.includes(e.local)) return false;
        const binding = this.associations.resolve(e.remote, this.host.availableLocals());
        return binding.status === 'associated' && binding.timingAuthorized === false &&
            binding.remote === e.remote && binding.local === e.local && binding.association === e.association &&
            this.ownerReady();
    }
    private invalid(deck: Deck, reason: string): S3AssociatedTimingEvidence {
        this.clear(deck); return refused(reason);
    }
    // Explicit preparation. Never retain the old entry on a failed attempt.
    // The host must not invoke this at telemetry or rendering frequency.
    public prepare(deck: Deck): S3AssociatedTimingEvidence {
        if (!DECKS.includes(deck)) return refused('INVALID_DECK');
        this.clear(deck);
        try {
            const before = this.observation(deck);
            if (!before) return refused('LIVE_DECK_UNCONFIRMED');
            const evidence = compareS3AssociatedTimingEvidence(this.manager, this.associations,
                this.host.availableLocals(), this.context, before.networkPath);
            if (evidence.status !== 'matched') return evidence;
            if (evidence.networkPath !== before.networkPath || !this.evidenceCurrent(evidence))
                return refused('EVIDENCE_RETIRED');
            const after = this.observation(deck);
            if (!after || !this.sameLoad(before, after)) return refused('LIVE_DECK_CHANGED');
            freezeSnapshot(evidence.snapshot);
            this.entries.set(deck, Object.freeze({ observation: after, evidence }));
            return evidence;
        } catch { return this.invalid(deck, 'TIMING_LIFECYCLE_FAILED'); }
    }
    // Read-only fast path: no track query, BLOB decode, acquisition or fallback.
    // A stale entry is permanently evicted; only explicit preparation can
    // return a match again. Live-clock/grid alignment is still not established.
    public read(deck: Deck): S3AssociatedTimingEvidence {
        if (!DECKS.includes(deck)) return refused('INVALID_DECK');
        try {
            const before = this.observation(deck);
            if (!before) return this.invalid(deck, 'LIVE_DECK_UNCONFIRMED');
            const cached = this.entries.get(deck);
            if (!cached) return refused('NO_PREPARED_EVIDENCE');
            if (!this.sameLoad(cached.observation, before)) return this.invalid(deck, 'LIVE_DECK_CHANGED');
            if (!this.evidenceCurrent(cached.evidence)) return this.invalid(deck, 'EVIDENCE_RETIRED');
            const after = this.observation(deck);
            if (!after || !this.sameLoad(before, after)) return this.invalid(deck, 'LIVE_DECK_CHANGED');
            return cached.evidence;
        } catch { return this.invalid(deck, 'TIMING_LIFECYCLE_FAILED'); }
    }
}
