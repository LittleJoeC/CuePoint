import * as assert from 'node:assert/strict';
import { parseS3LiveNetworkPath } from './s3-live-library-resolver';
import type { S3DashboardDeck } from './s3-dashboard-state';

// F10C4C4A: passive, bounded identity tracker fed by the existing live
// adapter's telemetry observer. The caller supplies the actual adapter token,
// never a token derived from a newer controller session. No clock mutation,
// SQLite, disk, network or timing authorization. The host must separately
// require a fresh matching clock derived after identityChangedNs.
const DECKS = ['A', 'B', 'C', 'D'] as const;
type Deck = typeof DECKS[number];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRACK_STATE = /^\/Engine\/Deck([1-4])\/Track\/(TrackNetworkPath|SongLoaded|SampleRate)$/;
type State = {
    revision: number;
    networkPath: string | null;
    phase: 'empty' | 'announced' | 'loading' | 'ready' | 'confirmed';
    sampleRate: number | null;
    lastNs: bigint;
    changedNs: bigint;
};
export type S3LiveTrackLoadIdentity = Readonly<{
    deck: Deck;
    sessionToken: number;
    loadRevision: number;
    networkPath: string;
    songLoaded: true;
    sampleRate: number;
    identityChangedNs: bigint;
    timingAuthorized: false;
}>;
export type S3LivePresentationIdentity = Readonly<{
    deck: Deck; deviceToken: string; sessionToken: number; loadRevision: number;
    networkPath: string; identityChangedNs: bigint; timingAuthorized: false;
}>;

// Derived HTTP presentation only. The original prediction and recording
// snapshot remain untouched. Use a conservative timestamp taken BEFORE the
// prediction read; its age can never make a predecessor packet look newer.
export function projectS3LivePresentation(deck: S3DashboardDeck,
    identity: S3LivePresentationIdentity | null, sessionToken: number,
    readStartedNs: bigint): S3DashboardDeck & { presentationRevision: number | null } {
    const current = identity && identity.deck === deck.deck && identity.sessionToken === sessionToken &&
        identity.timingAuthorized === false ? identity : null;
    const ageNs = typeof deck.ageMs === 'number' && Number.isFinite(deck.ageMs) && deck.ageMs >= 0
        ? Math.ceil(deck.ageMs * 1e6) : NaN;
    const timing = current !== null && deck.clockStatus === 'fresh' && deck.trackKey === current.networkPath &&
        Number.isSafeInteger(ageNs) && readStartedNs - BigInt(ageNs) > current.identityChangedNs;
    return { ...deck, trackKey: current?.networkPath ?? null, presentationRevision: current?.loadRevision ?? null,
        clockStatus: !timing && deck.clockStatus === 'fresh' ? 'unverified' : deck.clockStatus,
        positionSeconds: timing ? deck.positionSeconds : null, beat: timing ? deck.beat : null,
        bpm: timing ? deck.bpm : null };
}

function blank(revision = 0, time = 0n): State {
    return { revision, networkPath: null, phase: 'empty', sampleRate: null, lastNs: time, changedNs: time };
}

export class StageS3LiveTrackLoadIdentity {
    private readonly rows = new Map<Deck, State>(DECKS.map(d => [d, blank()]));
    private readonly deviceToken: string;
    private connected = false;
    private closed = false;
    private connectionNs = 0n;
    public constructor(deviceToken: string, private readonly sessionToken: number,
        private readonly presentationOnly = false) {
        assert.ok(UUID.test(deviceToken) && Number.isSafeInteger(sessionToken) && sessionToken > 0,
            'Invalid pinned live load identity context');
        this.deviceToken = deviceToken.toLowerCase();
    }
    // No relaxed library matching. Opaque non-library identities are usable
    // only in this display tracker and only from independently pinned state.
    private presentationPath(value: unknown): string | null {
        const parsed = parseS3LiveNetworkPath(value);
        if (parsed) return parsed.deviceToken === this.deviceToken && typeof value === 'string' ? value : null;
        if (!this.presentationOnly || typeof value !== 'string' || !value.length || value.length > 8192 ||
            /[\x00-\x1f\x7f]/.test(value)) return null;
        if (/^net:/i.test(value)) {
            const owner = /^net:\/\/([^/]+)\/.+$/i.exec(value);
            if (!owner || owner[1].toLowerCase() !== this.deviceToken || /\/Engine Library\//i.test(value)) return null;
        }
        return value;
    }
    private bump(s: State, ns: bigint): void {
        // Exhaustion must not wrap into an old identity.
        if (s.revision >= Number.MAX_SAFE_INTEGER) { this.close(); return; }
        s.revision++; s.changedNs = ns;
    }
    private clear(s: State, ns: bigint): void {
        this.bump(s, ns);
        s.networkPath = null; s.phase = 'empty'; s.sampleRate = null;
    }
    public close(): void { this.closed = true; this.connected = false; this.rows.clear(); }

    public observe(adapterToken: number, kind: string, fields: Readonly<Record<string, unknown>>, ns: bigint): void {
        if (this.closed || adapterToken !== this.sessionToken || typeof ns !== 'bigint' || ns < 0n) return;
        if (kind === 'connected') {
            if (fields.deviceToken !== this.deviceToken || ns < this.connectionNs ||
                [...this.rows.values()].some(s => ns < s.lastNs)) return;
            // A repeated connection notification cannot inherit old load identities.
            for (const d of DECKS) {
                const s = this.rows.get(d)!;
                this.bump(s, ns);
                if (this.closed) return;
                this.rows.set(d, blank(s.revision, ns));
            }
            this.connectionNs = ns; this.connected = true; return;
        }
        if (!this.connected || ns < this.connectionNs) return;
        if (kind === 'trackLoaded') {
            const match = typeof fields.deck === 'string' ? /^1([ABCD])$/.exec(fields.deck) : null;
            if (!match) return;
            const s = this.rows.get(match[1] as Deck)!;
            if (ns < s.lastNs) return;
            const parsed = parseS3LiveNetworkPath(fields.networkPath);
            // Tokenless load notices are session-inferred only. Foreign paths
            // cannot affect a pinned deck; malformed/contradictory ones cannot
            // establish a load. Require independently pinned state first.
            if (parsed && parsed.deviceToken !== this.deviceToken) return;
            const path = this.presentationPath(fields.networkPath);
            s.lastNs = ns;
            // Player's confirmed callback can follow a positive-before-path
            // batch. A matching pinned announcement admits display only;
            // the existing timing tracker still requires its ready phase.
            if (path === null || path !== s.networkPath ||
                (s.phase !== 'ready' && !(this.presentationOnly && s.phase === 'announced'))) {
                // Even a same-path notice after confirmation is a possible
                // reload. Refuse until new pinned state and a matching notice.
                this.clear(s, ns); return;
            }
            // The positive pinned path already established presentation.
            // Confirmation of that same load must not replace its artwork.
            if (!this.presentationOnly || s.phase !== 'ready') this.bump(s, ns);
            s.phase = 'confirmed'; return;
        }
        if (kind !== 'stateMap' || fields.deviceToken !== this.deviceToken || typeof fields.path !== 'string') return;
        const match = TRACK_STATE.exec(fields.path);
        if (!match) return;
        // The adapter forwards json ?? interval ?? null. Bare numeric
        // subscription intervals (notably -1) are not track state.
        if (fields.raw === null || typeof fields.raw !== 'object' || Array.isArray(fields.raw)) return;
        const raw = fields.raw as Record<string, unknown>;
        const s = this.rows.get(DECKS[Number(match[1]) - 1])!;
        if (ns < s.lastNs) return;
        s.lastNs = ns;
        if (match[2] === 'TrackNetworkPath') {
            const path = this.presentationPath(raw.string);
            if (path === null) {
                this.clear(s, ns); return;
            }
            if (s.networkPath !== path) {
                const wasLoading = s.phase === 'loading';
                this.bump(s, ns); s.networkPath = path; s.sampleRate = null;
                s.phase = wasLoading ? 'loading' : 'announced';
            }
            return;
        }
        if (match[2] === 'SongLoaded') {
            if (raw.state === false) {
                // New path may precede old unload. Retain only the pinned
                // candidate path, not the previous confirmation or rate.
                this.bump(s, ns); s.sampleRate = null; s.phase = 'loading';
            } else if (raw.state === true && s.networkPath !== null) {
                if (s.phase === 'announced' || s.phase === 'loading') {
                    this.bump(s, ns); s.phase = 'ready';
                }
            } else if (raw.state !== true) {
                this.clear(s, ns);
            }
            return;
        }
        // The display-only instance has no sample-rate authority and must
        // not regenerate static artwork/timelines on rate refinements.
        if (this.presentationOnly) return;
        // A rate prior to any load transition/positive loaded state can be
        // the default or outgoing song's rate. Do not admit it.
        if (s.networkPath === null || s.phase === 'empty' || s.phase === 'announced') return;
        const value = raw.value;
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 8000 || value > 384000) {
            this.bump(s, ns); s.sampleRate = null;
            if (s.phase === 'confirmed') s.phase = 'ready';
            return;
        }
        if (s.sampleRate !== value) {
            // A conflicting rate after confirmation needs another matching
            // load notice, not just a new numeric value.
            if (s.sampleRate !== null && s.phase === 'confirmed') s.phase = 'ready';
            this.bump(s, ns); s.sampleRate = value;
        }
    }

    // Static presentation uses the same pinned lifecycle state, independently
    // of both the callback/sample-rate timing proof and BeatInfo freshness.
    public readPresentation(deck: Deck): S3LivePresentationIdentity | null {
        if (this.closed || !this.connected) return null;
        const s = this.rows.get(deck);
        if (!s || (s.phase !== 'ready' && s.phase !== 'confirmed') || s.networkPath === null) return null;
        return Object.freeze({ deck, deviceToken: this.deviceToken, sessionToken: this.sessionToken,
            loadRevision: s.revision, networkPath: s.networkPath,
            identityChangedNs: s.changedNs, timingAuthorized: false as const });
    }

    public read(deck: Deck): S3LiveTrackLoadIdentity | null {
        if (this.presentationOnly || this.closed || !this.connected) return null;
        const s = this.rows.get(deck);
        if (!s || s.phase !== 'confirmed' || s.networkPath === null || s.sampleRate === null) return null;
        return Object.freeze({
            deck, sessionToken: this.sessionToken, loadRevision: s.revision,
            networkPath: s.networkPath, songLoaded: true as const, sampleRate: s.sampleRate,
            identityChangedNs: s.changedNs, timingAuthorized: false as const
        });
    }
}

// Deterministic controls use the live adapter's actual telemetry field names.
// These are synthetic ordering tests, not new physical-device evidence.
function selfTest(): void {
    const device = '11111111-1111-4111-8111-111111111111';
    const foreign = '22222222-2222-4222-8222-222222222222';
    const token = 7;
    const p = (source: string, file = 'Same.flac', id = device) => `net://${id}/${source}/Engine Library/Music/${file}`;
    const a = p('Library A (SD)'), b = p('Library B (SD)');
    const t = new StageS3LiveTrackLoadIdentity(device, token);
    let now = 0n;
    const event = (kind: string, fields: Readonly<Record<string, unknown>>, owner = token) => t.observe(owner, kind, fields, ++now);
    const state = (deck: Deck, field: string, raw: unknown, id = device) => event('stateMap', { deviceToken: id, path: `/Engine/Deck${DECKS.indexOf(deck) + 1}/Track/${field}`, raw });
    const loaded = (deck: Deck, networkPath: string) => event('trackLoaded', { deck: `1${deck}`, networkPath });
    const confirm = (deck: Deck, networkPath: string, rate: number, unload = true) => {
        state(deck, 'TrackNetworkPath', { string: networkPath });
        if (unload) { state(deck, 'SongLoaded', { state: false }); state(deck, 'SampleRate', { value: rate }); }
        state(deck, 'SongLoaded', { state: true });
        if (!unload) state(deck, 'SampleRate', { value: rate });
        loaded(deck, networkPath);
        const r = t.read(deck); assert.ok(r); assert.equal(r.networkPath, networkPath); assert.equal(r.sampleRate, rate);
        assert.equal(r.timingAuthorized, false); return r;
    };
    loaded('A', a); assert.equal(t.read('A'), null);
    event('connected', { deviceToken: foreign }); assert.equal(t.read('A'), null);
    event('connected', { deviceToken: device });
    const firstA = confirm('A', a, 48000, false), firstB = confirm('B', b, 44100);
    const firstC = confirm('C', a, 48000), firstD = confirm('D', b, 44100);
    assert.ok(Object.isFrozen(firstA)); assert.equal(firstA.sessionToken, token);
    state('A', 'TrackNetworkPath', { string: a }); state('A', 'SongLoaded', { state: true });
    state('A', 'SampleRate', { value: 48000 }); state('A', 'TrackNetworkPath', -1);
    assert.deepEqual(t.read('A'), firstA);
    for (const deck of DECKS) {
        const id = t.readPresentation(deck); assert.ok(id);
        const row: S3DashboardDeck = { deck, trackKey: id.networkPath, clockStatus: 'fresh',
            ageMs: 1, positionSeconds: 2, beat: 5, bpm: 120, faderPosition: 0.5 };
        const at = id.identityChangedNs + 2_000_000n;
        assert.equal(projectS3LivePresentation(row, id, token, at).positionSeconds, 2);
        const lost = projectS3LivePresentation({ ...row, clockStatus: 'unavailable', trackKey: null }, id, token, at);
        assert.equal(lost.trackKey, id.networkPath); assert.equal(lost.presentationRevision, id.loadRevision);
        assert.equal(lost.positionSeconds, null); assert.equal(lost.beat, null); assert.equal(lost.bpm, null);
        assert.equal(projectS3LivePresentation(row, id, token, id.identityChangedNs + 500_000n).positionSeconds, null);
        assert.equal(projectS3LivePresentation({ ...row, trackKey: 'old track' }, id, token, at).positionSeconds, null);
        assert.equal(projectS3LivePresentation(row, id, token + 1, at).trackKey, null);
    }
    console.log('BUG-02 four-deck static identity, clock loss and predecessor timing refusal: PASS');
    console.log('Pinned startup, four independent decks, duplicate state and interval messages: PASS');

    const changed = confirm('A', b, 44100); assert.ok(changed.loadRevision > firstA.loadRevision);
    const back = confirm('A', a, 48000); assert.ok(back.loadRevision > changed.loadRevision);
    state('A', 'SongLoaded', { state: false }); assert.equal(t.read('A'), null);
    assert.equal(t.readPresentation('A'), null);
    // Same-path reload need not change the pinned path string.
    state('A', 'SampleRate', { value: 48000 }); state('A', 'SongLoaded', { state: true });
    assert.ok(t.readPresentation('A')); // positive pinned load, without clock/callback authority
    loaded('A', a);
    const same = t.read('A'); assert.ok(same && same.loadRevision > back.loadRevision);
    assert.ok(same.identityChangedNs > back.identityChangedNs);
    loaded('A', a); assert.equal(t.read('A'), null); // uncorroborated load notice
    assert.equal(t.readPresentation('A'), null);
    assert.deepEqual(t.read('B'), firstB); assert.deepEqual(t.read('C'), firstC); assert.deepEqual(t.read('D'), firstD);
    console.log('Path-before-unload, A-to-B-to-A, same-path reload and per-deck invalidation: PASS');

    state('A', 'TrackNetworkPath', { string: a }); state('A', 'SampleRate', { value: 44100 });
    state('A', 'SongLoaded', { state: true }); loaded('A', a);
    assert.equal(t.read('A'), null); // pre-load rate was ignored
    state('A', 'SampleRate', { value: 48000 }); const current = t.read('A'); assert.ok(current);
    state('A', 'SampleRate', { value: 44100 }); assert.equal(t.read('A'), null);
    loaded('A', a); assert.equal(t.read('A')?.sampleRate, 44100);
    state('A', 'SampleRate', { value: -1 }); assert.equal(t.read('A'), null);
    state('A', 'SampleRate', { value: 48000 }); assert.equal(t.read('A'), null);
    loaded('A', a); assert.equal(t.read('A')?.sampleRate, 48000);
    loaded('A', b); assert.equal(t.read('A'), null);
    const fresh = confirm('A', a, 48000);
    state('A', 'SongLoaded', { state: false }, foreign); loaded('A', p('Other (SD)', 'Same.flac', foreign));
    event('stateMap', { deviceToken: device, path: '/Engine/Deck1/Track/SongLoaded', raw: { state: false } }, token + 1);
    t.observe(token, 'stateMap', { deviceToken: device, path: '/Engine/Deck1/Track/SongLoaded', raw: { state: false } }, 1n);
    assert.deepEqual(t.read('A'), fresh);
    state('A', 'TrackNetworkPath', { string: p('Other (SD)', '../bad.flac') }); assert.equal(t.read('A'), null);
    assert.deepEqual(t.read('B'), firstB);
    console.log('Rate provenance, conflicting/malformed identities, foreign token and old event refusal: PASS');

    event('connected', { deviceToken: device });
    for (const d of DECKS) { assert.equal(t.read(d), null); assert.equal(t.readPresentation(d), null); }
    const reconnected = confirm('B', b, 44100); assert.ok(reconnected.loadRevision > firstB.loadRevision);
    t.close(); t.close(); event('connected', { deviceToken: device }); assert.equal(t.read('B'), null);
    assert.equal(t.readPresentation('B'), null);
    const displayOnly = new StageS3LiveTrackLoadIdentity(device, token, true);
    const send = (kind: string, fields: Readonly<Record<string, unknown>>) => displayOnly.observe(token, kind, fields, ++now);
    const raw = (field: string, value: unknown) => send('stateMap', { deviceToken: device, path: '/Engine/Deck1/Track/' + field, raw: value });
    send('connected', { deviceToken: device });
    raw('SongLoaded', { state: true }); raw('TrackNetworkPath', { string: a });
    assert.equal(displayOnly.readPresentation('A'), null);
    send('trackLoaded', { deck: '1A', networkPath: a });
    assert.equal(displayOnly.readPresentation('A')?.networkPath, a);
    raw('SampleRate', { value: 48000 }); assert.equal(displayOnly.read('A'), null);
    raw('TrackNetworkPath', { string: b }); assert.equal(displayOnly.readPresentation('A'), null);
    send('trackLoaded', { deck: '1A', networkPath: a }); assert.equal(displayOnly.readPresentation('A'), null);
    const opaque = 'streaming:fixture'; raw('TrackNetworkPath', { string: opaque }); raw('SongLoaded', { state: true });
    assert.equal(displayOnly.readPresentation('A')?.networkPath, opaque); assert.equal(displayOnly.read('A'), null);
    raw('TrackNetworkPath', { string: p('Other (SD)', '../bad.flac') }); assert.equal(displayOnly.readPresentation('A'), null);
    displayOnly.close(); console.log('BUG-02 display-only callback ordering and opaque identity guards: PASS');
    console.log('Connection reset and permanent closure: PASS');
    console.log('S3-F10C4C4A pinned live load identity: PASS (hardware NONE)');
}
if (require.main === module) { try { selfTest(); } catch (error) { console.error(error); process.exitCode = 1; } }
