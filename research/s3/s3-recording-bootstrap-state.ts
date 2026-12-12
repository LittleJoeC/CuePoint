import * as assert from 'node:assert/strict';

import type { S3DashboardState } from './s3-dashboard-state';
import type { S3LiveMixerSnapshot } from './s3-live-mixer-state';
import type { S3RecordingEventKind } from './s3-live-event-recorder';

// Stage S3-F9C4A3: in-memory, read-only recording start context.
// This observer shares the EXISTING StageLinQ callback; no device access,
// extra network subscription, Engine DB writes, or audio capture.
// Track-loaded events lack a device token in this StageLinQ library. A
// matching fresh clock or a matching pinned positive load observation can
// corroborate identity; it remains SESSION-INFERRED, not source-authenticated.

const DECKS = ['A', 'B', 'C', 'D'] as const;
type Deck = typeof DECKS[number];
const MAX_STRING = 2048;
const MAX_RAW_JSON = 2048;
const FADER_PATHS = [
    '/Mixer/CH1faderPosition',
    '/Mixer/CH2faderPosition',
    '/Mixer/CH3faderPosition',
    '/Mixer/CH4faderPosition'
] as const;
const CROSSFADER_PATH = '/Mixer/CrossfaderPosition';
const ASSIGNMENT_PATH = /^\/Mixer\/ChannelAssignment[1-4]$/;
const TRANSPORT_PATH = /^\/Engine\/Deck([1-4])\/(Play|PlayState)$/;
const TRACK_TIMING_PATH = /^\/Engine\/Deck([1-4])\/Track\/(TrackNetworkPath|SongLoaded|SampleRate)$/;

export type S3BootstrapSeed = Readonly<{
    kind: 'trackLoaded' | 'stateMap';
    fields: Readonly<Record<string, unknown>>;
}>;

export type S3BootstrapResult = Readonly<{
    manifest: Readonly<Record<string, unknown>>;
    seeds: readonly S3BootstrapSeed[];
}>;

type ObservedTrack = Readonly<{
    networkPath: string;
    trackPath: string | null;
    title: string | null;
    artist: string | null;
    trackUri: string | null;
    trackLengthRaw: number | null;
    source: string | null;
    dbSourceName: string | null;
    observedNs: bigint;
}>;

type ObservedState = Readonly<{
    path: string;
    raw: unknown;
    observedNs: bigint;
}>;

type PinnedTrackIdentity = {
    networkPath: string | null;
    readyNs: bigint | null;
    unloaded: boolean;
    lastNs: bigint;
};

// C2: a rate is tied to a deck load, not merely the deck number.
// Pre-load admission requires a pinned path, a load transition, and a
// matching trackLoaded confirmation. Post-load C1 admission is retained.
type RateContext = {
    networkPath: string;
    phase: 'announced' | 'startup_announced' | 'startup_ready' |
    'startup_refused' | 'loading' | 'ready' | 'confirmed';
    pinnedPath: boolean;
    rate: ObservedState | null;
    lastNs: bigint;
};

// F9C6B2B: bounded evidence of initial and most recent identity/timing
// observations, independent of the existing admission decisions.
const TRACE_EDGE_LIMIT = 8;
type StartupObservation = Readonly<{
    field: string;
    observedHostHrtimeNs: string;
    value: string | number | boolean | null;
    trackPathPresent?: boolean;
    ignoredInterval?: number;
}>;
type StartupTrace = {
    count: number;
    first: StartupObservation[];
    recent: StartupObservation[];
};

function traceValue(value: unknown): string | number | boolean | null {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= 1024 &&
        !/[\x00-\x1f\x7f]/.test(value)) return value;
    return null;
}

function safeString(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 &&
        value.length <= MAX_STRING ? value : null;
}

function rawCopy(value: unknown): unknown | undefined {
    try {
        const serialized = JSON.stringify(value);
        if (typeof serialized !== 'string' ||
            Buffer.byteLength(serialized, 'utf8') > MAX_RAW_JSON) return undefined;
        return JSON.parse(serialized) as unknown;
    } catch {
        return undefined;
    }
}

export class StageS3RecordingBootstrapState {
    private connected = false;
    private readonly tracks = new Map<Deck, ObservedTrack>();
    private readonly states = new Map<string, ObservedState>();
    private readonly rates = new Map<Deck, RateContext>();
    // Separate identity evidence from rate and predictive-clock admission.
    private readonly pinnedIdentities = new Map<Deck, PinnedTrackIdentity>();
    private readonly startupTraces = new Map<Deck, StartupTrace>();
    private readonly seenIdentityTiming = new Set<Deck>();

    private trace(deck: Deck, observation: StartupObservation): void {
        let trace = this.startupTraces.get(deck);
        if (!trace) {
            trace = { count: 0, first: [], recent: [] };
            this.startupTraces.set(deck, trace);
        }
        trace.count++;
        if (trace.first.length < TRACE_EDGE_LIMIT) {
            trace.first.push(observation);
        } else {
            trace.recent.push(observation);
            if (trace.recent.length > TRACE_EDGE_LIMIT) trace.recent.shift();
        }
    }

    public constructor(private readonly pinnedDeviceToken: string) {
        if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
            .test(pinnedDeviceToken)) {
            throw new Error('A pinned StageLinQ device token is required.');
        }
    }

    public reset(): void {
        this.connected = false;
        this.tracks.clear();
        this.states.clear();
        this.rates.clear();
        this.pinnedIdentities.clear();
        this.startupTraces.clear();
        this.seenIdentityTiming.clear();
    }

    public get sourceObserved(): boolean {
        return this.connected;
    }

    // Observe even while NOT recording, so the eventual Record click can
    // reconstruct the current state without inventing earlier packets.
    public observe(kind: S3RecordingEventKind,
        fields: Readonly<Record<string, unknown>>,
        receivedNs: bigint = process.hrtime.bigint()): void {
        if (kind === 'connected') {
            if (fields.deviceToken === this.pinnedDeviceToken) {
                // A new pinned connection cannot inherit older deck state.
                this.reset();
                this.connected = true;
            }
            return;
        }
        if (!this.connected) return;

        if (kind === 'trackLoaded') {
            const deckMatch = typeof fields.deck === 'string'
                ? /^1([ABCD])$/.exec(fields.deck) : null;
            if (deckMatch === null) return;
            const deck = deckMatch[1] as Deck;
            this.seenIdentityTiming.add(deck);
            this.trace(deck, {
                field: 'trackLoaded',
                observedHostHrtimeNs: receivedNs.toString(),
                value: traceValue(fields.networkPath),
                trackPathPresent: safeString(fields.trackPath) !== null
            });
            const prior = this.rates.get(deck);
            const pinned = this.pinnedIdentities.get(deck);
            if ((prior && receivedNs < prior.lastNs) ||
                (pinned && receivedNs < pinned.lastNs)) return;
            // A load invalidates the earlier identity AND transport state.
            this.tracks.delete(deck);
            const index = DECKS.indexOf(deck) + 1;
            for (const name of this.states.keys()) {
                if (name.startsWith(`/Engine/Deck${index}/`)) {
                    this.states.delete(name);
                }
            }
            const networkPath = safeString(fields.networkPath);
            if (networkPath === null) {
                this.rates.delete(deck);
                return;
            }
            // A conflicting session-inferred load cannot override an explicit
            // pinned path or carry its sample rate into another track.
            if (prior?.pinnedPath && prior.networkPath !== networkPath) {
                this.rates.set(deck, {
                    ...prior,
                    phase: prior.phase === 'startup_ready' || prior.phase === 'startup_announced'
                        ? 'startup_refused' : prior.phase,
                    rate: null, lastNs: receivedNs
                });
            } else {
                const preserve = (prior?.phase === 'ready' ||
                    prior?.phase === 'startup_ready') &&
                    prior.networkPath === networkPath && prior.lastNs <= receivedNs;
                this.rates.set(deck, {
                    networkPath, phase: 'confirmed',
                    pinnedPath: prior?.pinnedPath === true && prior.networkPath === networkPath,
                    rate: preserve ? prior.rate : null,
                    lastNs: receivedNs
                });
            }
            this.tracks.set(deck, {
                networkPath,
                trackPath: safeString(fields.trackPath),
                title: safeString(fields.title),
                artist: safeString(fields.artist),
                trackUri: safeString(fields.trackUri),
                trackLengthRaw: typeof fields.trackLengthRaw === 'number' &&
                    Number.isFinite(fields.trackLengthRaw)
                    ? fields.trackLengthRaw : null,
                source: safeString(fields.source),
                dbSourceName: safeString(fields.dbSourceName),
                observedNs: receivedNs
            });
            return;
        }

        if (kind !== 'stateMap' ||
            fields.deviceToken !== this.pinnedDeviceToken ||
            typeof fields.path !== 'string') return;
        const name = fields.path;
        const timing = TRACK_TIMING_PATH.exec(name);
        if (timing !== null) {
            const deck = DECKS[Number(timing[1]) - 1];
            const raw = rawCopy(fields.raw);
            // F9C6B3B: StateMap also delivers numeric subscription interval
            // messages. The live adapter forwards json ?? interval ?? null.
            // The observed bare -1 on track-path subscriptions is not a
            // JSON track state, and must not erase a confirmed load/rate.
            // Real empty paths, SongLoaded=false and invalid JSON rate values
            // continue to use the existing conservative invalidation rules.
            if (timing[2] === 'TrackNetworkPath' && raw === -1) {
                this.trace(deck, {
                    field: timing[2], observedHostHrtimeNs: receivedNs.toString(),
                    value: null, ignoredInterval: -1
                });
                return;
            }
            const payload = raw !== null && typeof raw === 'object' &&
                !Array.isArray(raw) ? raw as Record<string, unknown> : null;
            this.trace(deck, {
                field: timing[2], observedHostHrtimeNs: receivedNs.toString(),
                value: traceValue(timing[2] === 'TrackNetworkPath' ? payload?.string :
                    timing[2] === 'SongLoaded' ? payload?.state : payload?.value)
            });
            this.observeTrackTiming(deck, timing[2], name, raw, receivedNs);
            return;
        }
        if (!FADER_PATHS.includes(name as typeof FADER_PATHS[number]) &&
            name !== CROSSFADER_PATH &&
            !ASSIGNMENT_PATH.test(name) &&
            !TRANSPORT_PATH.test(name)) return;
        const raw = rawCopy(fields.raw);
        if (raw === undefined) return;
        this.states.set(name, { path: name, raw, observedNs: receivedNs });
    }

    private observeTrackTiming(deck: Deck, field: string, name: string,
        raw: unknown, receivedNs: bigint): void {
        const payload = raw !== null && typeof raw === 'object' &&
            !Array.isArray(raw) ? raw as Record<string, unknown> : null;
        const prior = this.rates.get(deck);
        const pinned = this.pinnedIdentities.get(deck);
        // An out-of-order observation may not reintroduce a superseded load or rate.
        if ((prior && receivedNs < prior.lastNs) ||
            (pinned && receivedNs < pinned.lastNs)) return;

        if (field === 'TrackNetworkPath') {
            const next = safeString(payload?.string);
            const same = next !== null && pinned?.networkPath === next;
            this.pinnedIdentities.set(deck, {
                networkPath: next, readyNs: same ? pinned.readyNs : null,
                unloaded: next === null || (same && pinned.unloaded),
                lastNs: receivedNs
            });
        } else if (field === 'SongLoaded') {
            const ready = payload?.state === true && pinned?.networkPath != null;
            this.pinnedIdentities.set(deck, {
                networkPath: pinned?.networkPath ?? null,
                readyNs: ready ? pinned.readyNs ?? receivedNs : null,
                unloaded: !ready,
                lastNs: receivedNs
            });
        }

        const first = !this.seenIdentityTiming.has(deck);
        this.seenIdentityTiming.add(deck);
        if (field === 'TrackNetworkPath') {
            const next = safeString(payload?.string);
            if (next === null) {
                this.rates.delete(deck);
                this.tracks.delete(deck);
                return;
            }
            if (prior?.networkPath === next) {
                prior.pinnedPath = true;
                prior.lastNs = receivedNs;
                return;
            }
            this.tracks.delete(deck);
            this.rates.set(deck, {
                networkPath: next, phase: first ? 'startup_announced' : 'announced',
                pinnedPath: true,
                rate: null, lastNs: receivedNs
            });
            return;
        }
        if (field === 'SongLoaded') {
            if (payload?.state === false) {
                // The incoming path may have been announced before the
                // outgoing track's unload. Keep only that pending identity.
                this.tracks.delete(deck);
                if (prior?.phase === 'announced' || prior?.phase === 'loading' ||
                    prior?.phase === 'startup_announced') {
                    prior.phase = 'loading';
                    prior.rate = null;
                    prior.lastNs = receivedNs;
                } else {
                    this.rates.delete(deck);
                }
            } else if (payload?.state === true && prior) {
                if (prior.phase === 'loading') prior.phase = 'ready';
                else if (prior.phase === 'startup_announced')
                    prior.phase = 'startup_ready';
                prior.lastNs = receivedNs;
            } else if (payload?.state !== true && prior) {
                if (prior.phase === 'startup_announced' || prior.phase === 'startup_ready')
                    prior.phase = 'startup_refused';
                prior.rate = null;
                prior.lastNs = receivedNs;
            }
            return;
        }
        if (!prior) return; // No known load: empty decks can report default rates.
        prior.lastNs = receivedNs;
        const rate = payload?.value;
        if (prior.phase === 'announced' || prior.phase === 'startup_announced' ||
            prior.phase === 'startup_refused' ||
            typeof rate !== 'number' || !Number.isInteger(rate) ||
            rate < 8000 || rate > 384000) {
            if (prior.phase === 'startup_ready') prior.phase = 'startup_refused';
            prior.rate = null;
            return;
        }
        if (prior.phase === 'startup_ready' && prior.rate !== null &&
            (prior.rate.raw as { value: number }).value !== rate) {
            prior.phase = 'startup_refused';
            prior.rate = null;
            return;
        }
        prior.rate = { path: name, raw, observedNs: receivedNs };
    }

    public snapshot(
        dashboard: S3DashboardState,
        mixer: S3LiveMixerSnapshot | null,
        sourceSessionToken: number
    ): S3BootstrapResult {
        if (!this.connected || dashboard.mode !== 'live' ||
            dashboard.sourceStatus !== 'ready' ||
            dashboard.sessionToken !== sourceSessionToken) {
            throw new Error('Refused bootstrap from an unverified source session.');
        }

        const seeds: S3BootstrapSeed[] = [];
        const deckContexts: Record<string, unknown>[] = [];
        let trackSeeds = 0;
        let transportSeeds = 0;
        let mixerSeeds = 0;

        for (const deck of DECKS) {
            const live = dashboard.decks.find(item => item.deck === deck);
            const saved = this.tracks.get(deck);
            const reported = safeString(live?.trackKey);
            const current = live?.clockStatus === 'fresh' ? reported : null;
            const pinned = this.pinnedIdentities.get(deck);
            const corroborated = saved !== undefined && pinned !== undefined &&
                pinned.networkPath === saved.networkPath && pinned.readyNs !== null &&
                saved.observedNs >= pinned.readyNs && !pinned.unloaded;
            const conflict = saved !== undefined && pinned !== undefined &&
                (pinned.networkPath !== saved.networkPath || pinned.unloaded ||
                    (pinned.readyNs !== null && saved.observedNs < pinned.readyNs));
            // Do not confuse a missing/stale predicted playhead with an
            // absent track. A tokenless callback alone is insufficient on
            // the stale-clock path; require the independently pinned load.
            const matches = saved !== undefined && !conflict &&
                (current === saved.networkPath ||
                    (current === null && corroborated &&
                        (reported === null || reported === saved.networkPath)));
            const canSeed = matches && saved.trackPath !== null;
            deckContexts.push({
                deck,
                trackKey: matches ? saved.networkPath : current,
                clockStatus: live?.clockStatus ?? 'unavailable',
                positionSeconds: live?.clockStatus === 'fresh' && current !== null
                    ? live.positionSeconds : null,
                positionProvenance: 'dashboard_prediction_not_raw_beat',
                cachedTrackLoadMatch: matches,
                seededTrackLoaded: canSeed,
                identityProvenance: matches
                    ? 'session_inferred_no_device_token'
                    : 'unavailable'
            });
            if (!canSeed) continue;
            seeds.push({
                kind: 'trackLoaded',
                fields: {
                    deck: `1${deck}`, networkPath: saved.networkPath,
                    trackPath: saved.trackPath,
                    title: saved.title, artist: saved.artist,
                    trackUri: saved.trackUri,
                    trackLengthRaw: saved.trackLengthRaw,
                    source: saved.source, dbSourceName: saved.dbSourceName,
                    bootstrapSnapshot: true,
                    bootstrapProvenance: 'session_inferred_no_device_token',
                    observedHostHrtimeNs: saved.observedNs.toString()
                }
            });
            trackSeeds++;
            const index = DECKS.indexOf(deck) + 1;
            for (const suffix of ['Play', 'PlayState']) {
                const stored = this.states.get(`/Engine/Deck${index}/${suffix}`);
                if (!stored || stored.observedNs < saved.observedNs) continue;
                seeds.push(this.stateSeed(stored));
                transportSeeds++;
            }
            const timing = this.rates.get(deck);
            if (timing?.phase === 'confirmed' && timing.networkPath === saved.networkPath && timing.rate !== null) {
                // Emit AFTER trackLoaded for the replay reader, but preserve the
                // true host observation timestamp even if it preceded the load.
                seeds.push(this.stateSeed(timing.rate));
                transportSeeds++;
            }
        }

        // Mixer output is taken from the CURRENT validated projection,
        // not from unbounded or potentially stale StateMap samples.
        if (mixer !== null) {
            const rawFaders = [mixer.raw.faders.A, mixer.raw.faders.B,
            mixer.raw.faders.C, mixer.raw.faders.D];
            if (mixer.channelMapping === 'default_sc_live4') {
                for (let i = 0; i < rawFaders.length; i++) {
                    const value = rawFaders[i];
                    if (value === null || !Number.isFinite(value)) continue;
                    seeds.push(this.syntheticMixerSeed(FADER_PATHS[i], value));
                    mixerSeeds++;
                }
            } else {
                // Preserve the fact of a rejected channel assignment;
                // never fabricate any unverified channel mapping.
                for (let i = 1; i <= 4; i++) {
                    const stored = this.states.get(`/Mixer/ChannelAssignment${i}`);
                    if (stored) {
                        seeds.push(this.stateSeed(stored));
                        mixerSeeds++;
                    }
                }
            }
            const cross = mixer.raw.crossfader;
            if (cross !== null && Number.isFinite(cross)) {
                seeds.push(this.syntheticMixerSeed(CROSSFADER_PATH, cross));
                mixerSeeds++;
            }
        }

        return {
            manifest: {
                schema: 'StageS3-F9C4A3-bootstrap-v1',
                bootstrapSnapshot: true,
                sourceSessionToken,
                sourceDeviceToken: this.pinnedDeviceToken,
                replayAdmission: 'PROVISIONAL_ONLY',
                audioIncluded: false,
                deckContexts,
                mixerMapping: mixer?.channelMapping ?? 'unavailable',
                startupEvidence: DECKS.map(deck => {
                    const trace = this.startupTraces.get(deck);
                    const rate = this.rates.get(deck);
                    return {
                        deck,
                        count: trace?.count ?? 0,
                        omitted: trace ? trace.count - trace.first.length - trace.recent.length : 0,
                        observations: [...(trace?.first ?? []), ...(trace?.recent ?? [])],
                        admissionPhase: rate?.phase ?? null,
                        pinnedPath: rate?.pinnedPath ?? false,
                        cachedRate: rate !== undefined && rate.rate !== null
                    };
                }),
                trackSeeds, transportSeeds, mixerSeeds,
                totalSeeds: seeds.length,
                explanation: 'S1 event names reconstructed from cached live ' +
                    'observations. Bootstrap events are not new hardware packets.'
            },
            seeds
        };
    }

    private stateSeed(stored: ObservedState): S3BootstrapSeed {
        return {
            kind: 'stateMap',
            fields: {
                deviceToken: this.pinnedDeviceToken,
                path: stored.path,
                raw: stored.raw,
                bootstrapSnapshot: true,
                bootstrapProvenance: 'last_pinned_state_map_observation',
                observedHostHrtimeNs: stored.observedNs.toString()
            }
        };
    }

    private syntheticMixerSeed(path: string, raw: number): S3BootstrapSeed {
        return {
            kind: 'stateMap',
            fields: {
                deviceToken: this.pinnedDeviceToken,
                path, raw: { value: raw }, bootstrapSnapshot: true,
                bootstrapProvenance: 'validated_current_mixer_projection'
            }
        };
    }
}

// Pure tests: no controller, StageLinQ network, or disk writes.
function test(): void {
    const token = '12345678-1234-4123-8123-123456789abc';
    const tracker = new StageS3RecordingBootstrapState(token);
    const ready: S3DashboardState = {
        mode: 'live', sourceStatus: 'ready', sessionToken: 42,
        crossfaderPosition: 0.5,
        decks: DECKS.map(deck => ({
            deck, clockStatus: 'fresh', positionSeconds: 120,
            ageMs: 2, trackKey: deck === 'A' ? 'net://a.flac' : null,
            beat: 10, bpm: 128, faderPosition: null as number | null
        }))
    };
    const send = (kind: S3RecordingEventKind,
        fields: Record<string, unknown>, ns: bigint): void =>
        tracker.observe(kind, fields, ns);

    assert.throws(() => tracker.snapshot(ready, null, 42));
    send('connected', { deviceToken: token }, 10n);
    send('trackLoaded', {
        deck: '1A', networkPath: 'net://previous.flac',
        trackPath: 'Music/previous.flac'
    }, 11n);
    send('stateMap', {
        deviceToken: token,
        path: '/Engine/Deck1/Play', raw: { state: true }
    }, 12n);
    let s = tracker.snapshot(ready, null, 42);
    assert.equal(s.manifest.trackSeeds, 0);
    assert.equal(s.seeds.length, 0);
    send('trackLoaded', {
        deck: '1A', networkPath: 'net://a.flac',
        trackPath: 'Music/a.flac', title: 'Track A'
    }, 13n);
    s = tracker.snapshot(ready, null, 42);
    assert.equal(s.manifest.trackSeeds, 1);
    assert.equal(s.manifest.transportSeeds, 0);
    assert.equal(s.seeds[0].kind, 'trackLoaded');
    assert.equal(s.seeds[0].fields.bootstrapSnapshot, true);
    send('stateMap', {
        deviceToken: '00000000-0000-0000-0000-000000000000',
        path: '/Engine/Deck1/Play', raw: { state: true }
    }, 14n);
    assert.equal(tracker.snapshot(ready, null, 42).manifest.transportSeeds, 0);
    send('stateMap', {
        deviceToken: token,
        path: '/Engine/Deck1/Play', raw: { state: true }
    }, 15n);
    assert.equal(tracker.snapshot(ready, null, 42).manifest.transportSeeds, 1);
    console.log('Track key cross-check, invalidation, pinned transport: PASS');

    const mixer: S3LiveMixerSnapshot = {
        faders: { A: 0.5, B: null, C: 0, D: 1 },
        crossfaderPosition: 0.5,
        raw: {
            faders: { A: 0.635, B: null, C: 0, D: 1.27 },
            crossfader: 0.635, fullTravelHypothesis: 1.27
        },
        channelMapping: 'default_sc_live4'
    };
    s = tracker.snapshot(ready, mixer, 42);
    assert.equal(s.manifest.mixerSeeds, 4);
    assert.equal(s.seeds.filter(item => item.kind === 'stateMap').length, 5);
    assert.equal(s.seeds[s.seeds.length - 1]?.fields.path, CROSSFADER_PATH);
    assert.equal(s.manifest.replayAdmission, 'PROVISIONAL_ONLY');
    console.log('Current validated faders and crossfader seeding: PASS');

    send('stateMap', {
        deviceToken: token,
        path: '/Mixer/ChannelAssignment1', raw: { value: 3 }
    }, 16n);
    const refused = tracker.snapshot(ready, {
        ...mixer,
        channelMapping: 'refused_assignment',
        faders: { A: null, B: null, C: null, D: null },
        raw: {
            ...mixer.raw,
            faders: { A: null, B: null, C: null, D: null }
        }
    }, 42);
    assert.equal(refused.seeds.some(item => item.fields.path === FADER_PATHS[0]), false);
    assert.equal(refused.seeds.some(item =>
        item.fields.path === '/Mixer/ChannelAssignment1'), true);
    assert.equal(refused.seeds.some(item =>
        item.fields.path === CROSSFADER_PATH), true);
    console.log('Unverified assignment refuses channel bootstrap: PASS');

    assert.throws(() => tracker.snapshot({ ...ready, sessionToken: 41 }, mixer, 42));
    assert.throws(() => tracker.snapshot({ ...ready, sourceStatus: 'disconnected' }, mixer, 42));
    tracker.reset();
    assert.throws(() => tracker.snapshot(ready, mixer, 42));
    console.log('Stale session refusal and reset: PASS');
    console.log('F9C4A3 bootstrap snapshot projection: PASS (hardware NONE)');

    // C1 regression: an unassociated pre-load rate remains refused.
    const ratePath = '/Engine/Deck1/Track/SampleRate';
    const rateSeed = (): S3BootstrapSeed | undefined =>
        tracker.snapshot(ready, null, 42).seeds.find(item =>
            item.kind === 'stateMap' && item.fields.path === ratePath);
    const loadA = (ns: bigint): void => send('trackLoaded', {
        deck: '1A', networkPath: 'net://a.flac', trackPath: 'Music/a.flac'
    }, ns);
    send('connected', { deviceToken: token }, 100n);
    send('stateMap', {
        deviceToken: token, path: ratePath, raw: { value: 44100 }
    }, 101n);
    loadA(102n);
    assert.equal(rateSeed(), undefined);
    send('stateMap', {
        deviceToken: token, path: '/Engine/Deck1/SampleRate', raw: { value: 48000 }
    }, 103n);
    assert.equal(rateSeed(), undefined);
    send('stateMap', {
        deviceToken: token, path: ratePath, raw: { value: 48000 }
    }, 104n);
    assert.deepEqual(rateSeed()?.fields.raw, { value: 48000 });
    assert.equal(rateSeed()?.fields.observedHostHrtimeNs, '104');
    assert.equal(rateSeed()?.fields.bootstrapSnapshot, true);
    assert.equal(rateSeed()?.fields.deviceToken, token);
    send('stateMap', {
        deviceToken: '00000000-0000-0000-0000-000000000000',
        path: ratePath, raw: { value: 44100 }
    }, 105n);
    assert.deepEqual(rateSeed()?.fields.raw, { value: 48000 });
    let invalidNs = 106n;
    for (const invalid of [-1, 0, 44100.5, 384001, '48000', null]) {
        send('stateMap', {
            deviceToken: token, path: ratePath, raw: { value: 48000 }
        }, invalidNs++);
        send('stateMap', {
            deviceToken: token, path: ratePath, raw: { value: invalid }
        }, invalidNs++);
        assert.equal(rateSeed(), undefined);
    }
    send('stateMap', {
        deviceToken: token, path: ratePath, raw: { value: 44100 }
    }, 118n);
    assert.deepEqual(rateSeed()?.fields.raw, { value: 44100 });
    loadA(119n);
    assert.equal(rateSeed(), undefined);
    send('stateMap', {
        deviceToken: token, path: ratePath, raw: { value: 48000 }
    }, 120n);
    send('connected', { deviceToken: token }, 121n);
    loadA(122n);
    assert.equal(rateSeed(), undefined);
    console.log('F9C5A4C1 actual sample-rate path and conservative refusal: PASS');

    const trackPath = '/Engine/Deck1/Track/TrackNetworkPath';
    const songPath = '/Engine/Deck1/Track/SongLoaded';
    const state = (name: string, raw: unknown, ns: bigint): void =>
        send('stateMap', { deviceToken: token, path: name, raw }, ns);
    const start = (ns: bigint): void => {
        send('connected', { deviceToken: token }, ns);
        send('trackLoaded', {
            deck: '1A', networkPath: 'net://previous.flac', trackPath: 'Music/previous.flac'
        }, ns + 1n);
        state(ratePath, { value: 44100 }, ns + 2n);
        state(trackPath, { string: 'net://a.flac' }, ns + 3n);
        state(songPath, { state: false }, ns + 4n);
    };
    start(200n);
    state(ratePath, { value: 48000 }, 205n);
    assert.equal(rateSeed(), undefined);
    state(songPath, { state: true }, 206n);
    assert.equal(rateSeed(), undefined);
    loadA(207n);
    const ordered = tracker.snapshot(ready, null, 42);
    assert.equal(ordered.seeds[0].kind, 'trackLoaded');
    assert.equal(ordered.seeds[1].fields.path, ratePath);
    assert.deepEqual(rateSeed()?.fields.raw, { value: 48000 });
    assert.equal(rateSeed()?.fields.observedHostHrtimeNs, '205');
    assert.equal(rateSeed()?.fields.bootstrapSnapshot, true);
    assert.equal(ordered.seeds[0].fields.observedHostHrtimeNs, '207');
    state(trackPath, { string: 'net://a.flac' }, 208n);
    assert.deepEqual(rateSeed()?.fields.raw, { value: 48000 });
    // Unloading clears even a same-path previously confirmed rate.
    state(songPath, { state: false }, 209n);
    assert.equal(rateSeed(), undefined);
    loadA(210n);
    assert.equal(rateSeed(), undefined);
    console.log('F9C5A4C2 incoming rate survives confirmed load with original timestamp: PASS');

    start(300n);
    state(ratePath, { value: 48000 }, 305n);
    loadA(306n); // no SongLoaded=true: no pre-load association
    assert.equal(rateSeed(), undefined);
    start(400n);
    state(ratePath, { value: 48000 }, 405n);
    state(songPath, { state: true }, 406n);
    state(trackPath, { string: 'net://other.flac' }, 407n);
    loadA(408n); // mismatched pinned path
    state(ratePath, { value: 44100 }, 409n);
    assert.equal(rateSeed(), undefined);
    start(500n);
    state(ratePath, { value: 48000 }, 505n);
    state(ratePath, { value: -1 }, 506n);
    state(songPath, { state: true }, 507n);
    loadA(508n);
    assert.equal(rateSeed(), undefined);
    start(600n);
    send('stateMap', {
        deviceToken: '00000000-0000-0000-0000-000000000000',
        path: ratePath, raw: { value: 48000 }
    }, 605n);
    state('/Engine/Deck2/Track/SampleRate', { value: 44100 }, 606n);
    state(songPath, { state: true }, 607n);
    loadA(608n);
    assert.equal(rateSeed(), undefined);
    start(700n);
    state(ratePath, { value: 48000 }, 705n);
    state(songPath, { state: true }, 706n);
    send('connected', { deviceToken: token }, 707n);
    loadA(708n);
    assert.equal(rateSeed(), undefined);
    start(800n);
    state(ratePath, { value: 48000 }, 805n);
    state(songPath, { state: true }, 806n);
    state(ratePath, { value: 44100 }, 804n); // older observation
    loadA(807n);
    assert.deepEqual(rateSeed()?.fields.raw, { value: 48000 });
    loadA(804n); // stale trackLoaded observation cannot overwrite the current load
    assert.deepEqual(rateSeed()?.fields.raw, { value: 48000 });
    loadA(808n); // duplicate load without a fresh transition
    assert.equal(rateSeed(), undefined);
    console.log('F9C5A4C2 ambiguous, invalid, foreign and stale rate refusal: PASS');
    console.log('F9C5A4C2 load-order lifecycle: PASS (hardware NONE)');

    // Initial loaded state remains withheld until matching trackLoaded.
    send('connected', { deviceToken: token }, 900n);
    state(trackPath, { string: 'net://a.flac' }, 901n);
    state(songPath, { state: true }, 902n);
    state(ratePath, { value: 44100 }, 903n);
    const evidence = () => tracker.snapshot(ready, null, 42).manifest.startupEvidence as
        {
            deck: Deck; count: number; omitted: number; observations: StartupObservation[];
            admissionPhase: string | null; pinnedPath: boolean; cachedRate: boolean
        }[];
    assert.equal(tracker.snapshot(ready, null, 42).manifest.trackSeeds, 0);
    assert.equal(rateSeed(), undefined);
    assert.deepEqual(evidence()[0].observations.map(x => [x.field, x.value]), [
        ['TrackNetworkPath', 'net://a.flac'], ['SongLoaded', true], ['SampleRate', 44100]
    ]);
    assert.equal(evidence()[0].admissionPhase, 'startup_ready');
    assert.equal(evidence()[0].pinnedPath, true);
    assert.equal(evidence()[0].cachedRate, true);
    send('stateMap', { deviceToken: 'foreign', path: ratePath, raw: { value: 48000 } }, 904n);
    assert.equal(evidence()[0].count, 3);
    for (let i = 0; i < 40; i++) state(ratePath, { value: 44100 }, 905n + BigInt(i));
    const bounded = evidence()[0];
    assert.equal(bounded.count, 43);
    assert.equal(bounded.omitted, 27);
    assert.equal(bounded.observations.length, 16);
    assert.equal(bounded.observations[0].observedHostHrtimeNs, '901');
    assert.equal(bounded.observations[15].observedHostHrtimeNs, '944');
    assert.equal(evidence()[1].count, 0);
    assert.equal(tracker.snapshot(ready, null, 42).manifest.trackSeeds, 0);
    assert.equal(rateSeed(), undefined);
    send('connected', { deviceToken: token }, 950n);
    assert.equal(evidence()[0].count, 0);
    loadA(951n);
    assert.equal(evidence()[0].observations[0].field, 'trackLoaded');
    assert.equal(evidence()[0].observations[0].trackPathPresent, true);
    assert.equal(tracker.snapshot(ready, null, 42).manifest.trackSeeds, 1);
    console.log('F9C6B2B startup evidence and bounded history: PASS');

    // F9C6B2C: exact observed startup ordering; no synthetic rate.
    const beginStartup = (ns: bigint): void => {
        send('connected', { deviceToken: token }, ns);
        state(trackPath, { string: 'net://a.flac' }, ns + 1n);
        state(songPath, { state: true }, ns + 2n);
    };
    beginStartup(1000n);
    state(ratePath, { value: 44100 }, 1003n);
    assert.equal(rateSeed(), undefined);
    loadA(1004n);
    assert.deepEqual(rateSeed()?.fields.raw, { value: 44100 });
    assert.equal(rateSeed()?.fields.observedHostHrtimeNs, '1003');
    assert.equal(tracker.snapshot(ready, null, 42).seeds[0].kind, 'trackLoaded');
    loadA(1005n);
    assert.equal(rateSeed(), undefined);
    // No startup exception after another load, even with a new path.
    state(trackPath, { string: 'net://other.flac' }, 1006n);
    state(songPath, { state: true }, 1007n);
    state(ratePath, { value: 96000 }, 1008n);
    send('trackLoaded', {
        deck: '1A', networkPath: 'net://other.flac',
        trackPath: 'Music/other.flac'
    }, 1009n);
    const other = {
        ...ready, decks: ready.decks.map(d => d.deck === 'A' ?
            { ...d, trackKey: 'net://other.flac' } : d)
    };
    assert.equal(tracker.snapshot(other, null, 42).seeds.some(x => x.fields.path === ratePath), false);
    beginStartup(1100n);
    state(ratePath, { value: 44100 }, 1103n);
    state(ratePath, { value: 96000 }, 1104n);
    state(ratePath, { value: 44100 }, 1105n);
    loadA(1106n);
    assert.equal(rateSeed(), undefined);
    beginStartup(1200n);
    state(ratePath, { value: 44100 }, 1203n);
    state(songPath, { state: false }, 1204n);
    loadA(1205n);
    assert.equal(rateSeed(), undefined);
    beginStartup(1300n);
    state(ratePath, { value: 44100 }, 1303n);
    send('trackLoaded', {
        deck: '1A', networkPath: 'net://other.flac',
        trackPath: 'Music/other.flac'
    }, 1304n);
    state(ratePath, { value: 44100 }, 1305n);
    loadA(1306n);
    assert.equal(rateSeed(), undefined);
    beginStartup(1400n);
    state(ratePath, { value: 44100 }, 1403n);
    send('connected', { deviceToken: token }, 1404n);
    loadA(1405n);
    assert.equal(rateSeed(), undefined);
    console.log('F9C6B2C preloaded startup rates and conservative lifecycle refusal: PASS (hardware NONE)');

    // F9C6B3B: interval frames arrive after the initial load confirmation.
    // Preserve the original rate observation, not the later interval time.
    beginStartup(1500n);
    state(ratePath, { value: 44100 }, 1503n);
    loadA(1504n);
    state(trackPath, -1, 1505n);
    assert.equal(tracker.snapshot(ready, null, 42).manifest.trackSeeds, 1);
    assert.deepEqual(rateSeed()?.fields.raw, { value: 44100 });
    assert.equal(rateSeed()?.fields.observedHostHrtimeNs, '1503');
    assert.equal(evidence()[0].observations[4].ignoredInterval, -1);
    assert.equal(evidence()[0].admissionPhase, 'confirmed');
    // The interval must not count as the first identity/timing observation.
    send('connected', { deviceToken: token }, 1600n);
    state(trackPath, -1, 1601n);
    state(trackPath, { string: 'net://a.flac' }, 1602n);
    state(songPath, { state: true }, 1603n);
    state(ratePath, { value: 96000 }, 1604n);
    loadA(1605n);
    assert.deepEqual(rateSeed()?.fields.raw, { value: 96000 });
    // The genuine empty path remains an invalidation, not an interval.
    state(trackPath, { string: '' }, 1606n);
    assert.equal(tracker.snapshot(ready, null, 42).manifest.trackSeeds, 0);
    assert.equal(rateSeed(), undefined);
    state(trackPath, -1, 1607n);
    assert.equal(tracker.snapshot(ready, null, 42).manifest.trackSeeds, 0);
    // Invalid rates inside JSON still invalidate, and unloads still clear.
    beginStartup(1700n);
    state(ratePath, { value: 44100 }, 1703n);
    loadA(1704n);
    state(trackPath, -1, 1705n);
    state(ratePath, { value: -1 }, 1706n);
    assert.equal(rateSeed(), undefined);
    state(songPath, { state: false }, 1707n);
    assert.equal(tracker.snapshot(ready, null, 42).manifest.trackSeeds, 0);
    console.log('F9C6B3B track-path interval preservation and genuine unload refusal: PASS (hardware NONE)');
}

if (require.main === module) {
    try { test(); }
    catch (error) {
        console.error('F9C4A3 bootstrap projection FAILED:', error);
        process.exitCode = 1;
    }
}
