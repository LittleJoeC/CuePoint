import * as assert from 'node:assert/strict';
import type { ClockObservation, ClockPrediction, ClockUpdateResult, S2Deck } from '../s2/s2-predictive-clock';
import type { S3SourceSnapshot } from './s3-source-controller';
import type { S3LibraryHandle } from './s3-multi-library-manager';
import type { S3DashboardTimingInventory } from './s3-dashboard-local-timing';
import { StageS3LiveTrackLoadIdentity } from './s3-live-track-load-identity';
import { StageS3LiveAssociatedTiming } from './s3-live-associated-timing';
import type { S3TimingDeckObservation } from './s3-live-associated-timing';
import type { S3AssociatedTimingEvidence } from './s3-associated-timing-evidence';
import type { S3LiveLibraryContext } from './s3-live-library-resolver';

// F10C4C4C1: optional live dashboard bridge. The trusted adapter supplies
// actual accepted normalized observations, not raw BeatInfo or an inferred
// load revision. All database comparisons run only in explicit refresh().
// No playback correction, grid selection, recording mutation or I/O here.
const DECKS: readonly S2Deck[] = ['A', 'B', 'C', 'D'];
const MAX_PREDICTION_NS = 250_000_000n; // existing S2 predictive clock limit
const ACCEPTED: readonly ClockUpdateResult[] = ['initialized', 'steady', 'jump', 'reacquired', 'generationChanged', 'trackChanged'];
type Proof = Readonly<{ revision: number; path: string; rate: number; observedNs: bigint }>;
type Attempt = Readonly<{ revision: number; refusal: string | null }>;
export type S3DashboardTimingView = Readonly<{
    status: 'matched' | 'refused'; reason: string | null;
    sampleRate: number | null; durationSeconds: number | null;
    cuePositionsEqual: boolean | null; loopPositionsEqual: boolean | null;
    timingAuthorized: false;
}>;
function refusal(reason: string): S3DashboardTimingView {
    return Object.freeze({ status: 'refused', reason, sampleRate: null, durationSeconds: null,
        cuePositionsEqual: null, loopPositionsEqual: null, timingAuthorized: false });
}
export class StageS3DashboardTimingBridge {
    private readonly identity: StageS3LiveTrackLoadIdentity;
    private readonly deviceToken: string;
    private readonly proofs = new Map<S2Deck, Proof>();
    private readonly attempts = new Map<S2Deck, Attempt>();
    private lifecycle: StageS3LiveAssociatedTiming | null = null;
    private closed = false;
    public constructor(deviceToken: string, private readonly token: number,
        private readonly owner: () => S3SourceSnapshot,
        private readonly predict: (deck: S2Deck, nowNs: bigint) => ClockPrediction,
        private readonly now: () => bigint = () => process.hrtime.bigint()) {
        this.identity = new StageS3LiveTrackLoadIdentity(deviceToken, token);
        this.deviceToken = deviceToken.toLowerCase();
    }
    private clear(deck: S2Deck): void {
        this.attempts.delete(deck); this.lifecycle?.clear(deck);
    }
    private forget(deck: S2Deck): void { this.proofs.delete(deck); this.clear(deck); }
    private current(): boolean {
        if (this.closed) return false;
        const owner = this.owner();
        if (owner.token !== this.token || owner.mode !== 'live' || owner.status === 'failed' || owner.status === 'disconnected') {
            this.close(); return false;
        }
        return true;
    }
    public attach(bound: S3DashboardTimingInventory, context: S3LiveLibraryContext,
        remoteCurrent: (handle: S3LibraryHandle) => boolean): void {
        assert.ok(this.current() && this.lifecycle === null, 'Timing bridge already attached or retired');
        assert.equal(context.deviceToken.toLowerCase(), this.deviceToken, 'Timing bridge device mismatch');
        this.lifecycle = new StageS3LiveAssociatedTiming(bound.inventory, bound.associations, context, this.token, {
            owner: this.owner, observeDeck: d => this.observation(d), availableLocals: bound.availableLocals, remoteCurrent
        });
    }
    // Called in the existing telemetry callback; scalar work only, no lookup.
    public observeTelemetry(adapterToken: number, kind: string, fields: Readonly<Record<string, unknown>>, ns: bigint): void {
        if (adapterToken !== this.token || (kind !== 'connected' && kind !== 'trackLoaded' && kind !== 'stateMap') || !this.current()) return;
        this.identity.observe(adapterToken, kind, fields, ns);
        for (const deck of DECKS) {
            const proof = this.proofs.get(deck), identity = this.identity.read(deck);
            if (proof && (!identity || proof.revision !== identity.loadRevision)) this.forget(deck);
        }
    }
    // Call AFTER controller.acceptNormalized, with the actual BeatInfo
    // sender token and result. Ignored observations cannot replace proof.
    public observeClock(adapterToken: number, deviceToken: string | null,
        o: ClockObservation, result: ClockUpdateResult | null): void {
        if (adapterToken !== this.token || !this.current() || !DECKS.includes(o.deck) ||
            result === null || result === 'ignoredOldGeneration' || result === 'ignoredOutOfOrder') return;
        const id = this.identity.read(o.deck);
        if (deviceToken?.toLowerCase() !== this.deviceToken || !ACCEPTED.includes(result) || !o.verifiedLive ||
            !id || o.generation !== this.token || o.trackKey !== id.networkPath || o.sourceSampleRate !== id.sampleRate ||
            o.hostTimeNs <= id.identityChangedNs || !Number.isFinite(o.sourcePositionSeconds) || o.sourcePositionSeconds < 0) {
            this.forget(o.deck); return;
        }
        const prior = this.proofs.get(o.deck);
        if (prior && o.hostTimeNs <= prior.observedNs) { this.forget(o.deck); return; }
        // A gap can cross the clock's freshness bound between dashboard polls.
        if (!prior || prior.revision !== id.loadRevision || o.hostTimeNs - prior.observedNs > MAX_PREDICTION_NS)
            this.clear(o.deck);
        this.proofs.set(o.deck, Object.freeze({ revision: id.loadRevision, path: id.networkPath,
            rate: id.sampleRate, observedNs: o.hostTimeNs }));
    }
    private observation(deck: S2Deck): S3TimingDeckObservation | null {
        if (!this.current() || this.owner().status !== 'ready') return null;
        const id = this.identity.read(deck), proof = this.proofs.get(deck);
        if (!id || !proof || proof.revision !== id.loadRevision || proof.path !== id.networkPath || proof.rate !== id.sampleRate ||
            proof.observedNs <= id.identityChangedNs) return null;
        const now = this.now(), elapsed = now - proof.observedNs;
        if (elapsed < 0n || elapsed > MAX_PREDICTION_NS) return null;
        const p = this.predict(deck, now);
        // Exact same observation must still be backing the predictive clock.
        // The S2 prediction's age is computed from its stored hostTimeNs.
        if (p.status !== 'fresh' || p.generation !== this.token || p.trackKey !== id.networkPath ||
            p.ageMs !== Number(elapsed) / 1_000_000 || p.positionSeconds === null ||
            !Number.isFinite(p.positionSeconds) || p.positionSeconds < 0) return null;
        return { deck, sessionToken: this.token, loadRevision: id.loadRevision, networkPath: id.networkPath,
            songLoaded: true, clockStatus: 'fresh', clockAgeMs: p.ageMs };
    }
    private project(deck: S2Deck, result: S3AssociatedTimingEvidence): S3DashboardTimingView {
        if (result.status !== 'matched') return refusal(result.reason);
        const proof = this.proofs.get(deck);
        if (!proof || result.snapshot.sampleRate !== proof.rate) {
            this.lifecycle?.clear(deck); return refusal('LIVE_SAMPLE_RATE_MISMATCH');
        }
        return Object.freeze({ status: 'matched', reason: null, sampleRate: result.snapshot.sampleRate,
            durationSeconds: result.snapshot.durationSeconds, cuePositionsEqual: result.cuePositionsEqual,
            loopPositionsEqual: result.loopPositionsEqual, timingAuthorized: false });
    }
    // Explicit bounded work, called at a low-rate host maintenance tick only.
    // Failed evidence is attempted once per fresh load epoch, not every poll.
    public refresh(): void {
        for (const deck of DECKS) {
            try {
                const observation = this.observation(deck), life = this.lifecycle;
                if (!observation) { this.forget(deck); continue; }
                if (!life) continue;
                const attempt = this.attempts.get(deck);
                if (attempt?.revision === observation.loadRevision) { this.read(deck); continue; }
                this.clear(deck);
                const view = this.project(deck, life.prepare(deck));
                this.attempts.set(deck, { revision: observation.loadRevision, refusal: view.reason });
            } catch { this.forget(deck); }
        }
    }
    // Safe dashboard projection; no database queries or internal handles.
    public read(deck: S2Deck): S3DashboardTimingView {
        if (!DECKS.includes(deck)) return refusal('INVALID_DECK');
        try {
            if (!this.current() || !this.lifecycle) return refusal('TIMING_INVENTORY_UNAVAILABLE');
            const o = this.observation(deck);
            if (!o) { this.forget(deck); return refusal('LIVE_CLOCK_OR_LOAD_UNCONFIRMED'); }
            const attempt = this.attempts.get(deck);
            if (!attempt || attempt.revision !== o.loadRevision) { this.clear(deck); return refusal('NO_PREPARED_EVIDENCE'); }
            if (attempt.refusal !== null) return refusal(attempt.refusal);
            const view = this.project(deck, this.lifecycle.read(deck));
            if (view.status === 'refused') this.attempts.set(deck, { revision: o.loadRevision, refusal: view.reason });
            return view;
        } catch { this.forget(deck); return refusal('TIMING_BRIDGE_FAILED'); }
    }
    public close(): void {
        if (this.closed) return;
        this.closed = true; this.identity.close(); this.lifecycle?.close(); this.lifecycle = null;
        this.proofs.clear(); this.attempts.clear();
    }
}
