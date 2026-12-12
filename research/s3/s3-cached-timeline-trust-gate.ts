import * as assert from 'node:assert/strict';

import type { S3CachedTrackSnapshot } from './s3-cached-track-snapshot';

// Stage S3-F8G1 — Pure, hardware-free admission and invalidation policy.
// This file DOES NOT read either Engine DJ database or connect to StageLinQ.
// It DOES NOT connect to a live adapter, clock, scene, or C# module.
// A PREVIEW_ONLY result is NOT approval to drive a visualizer or select a grid.
//
// F8D/F8E established equivalence of stored values for specific snapshots.
// Future F8G2 must CONSTRUCT the evidence here from a fresh, bounded, read-only
// SD database image and the local snapshot — never from a filename-only match.
//
// Device token is the StageLinQ device token, not a database UUID. A database
// image SHA-256 is a snapshot provenance check, not media authentication.

type Deck = 'A' | 'B' | 'C' | 'D';
const DECKS: readonly Deck[] = ['A', 'B', 'C', 'D'];
const SHA256 = /^[0-9a-f]{64}$/;
const DEVICE_TOKEN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const MAX_CLOCK_AGE_MS = 500;

export type S3GateLocalSnapshot = Pick<S3CachedTrackSnapshot,
    'originDatabaseUuid' | 'originTrackId' | 'filename' | 'title' | 'artist' |
    'sampleRate' | 'sampleCount' | 'durationSeconds' | 'defaultGrid' |
    'adjustedGrid' | 'gridPreference' | 'stageLinqIdentity'>;

export type S3GateSession = Readonly<{
    sourceToken: number;              // Stage S3 source-controller token
    generation: number;               // increases on every reconnect
    deviceToken: string;              // actual 16-byte StageLinQ device token
    sourceName: string;               // e.g., Library A (SD)
    databasePath: string;             // /<source>/Engine Library/Database2/m.db
    databaseBytes: number;
    databaseSha256: string;           // full SD image hash, computed off callback
}>;

// These fields must eventually be derived from the same, already read-only
// SD image identified by the S3GateSession. They are NOT trusted just because
// an arbitrary caller supplies them. F8G1 only tests policy decisions.
export type S3GateSdTrackEvidence = Readonly<{
    sourceToken: number;
    generation: number;
    databaseSha256: string;
    deviceToken: string;
    sourceName: string;
    originDatabaseUuid: string;
    originTrackId: number;
    filename: string;
    title: string;
    artist: string;
    sampleRate: number;
    sampleCount: number;
    beatDataSha256: string;           // hash of actual compressed beatData blob
    originRowCount: number;           // exact origin matches within SD image
    filenameRowCount: number;         // filename matches within entire SD image
    cuePositionsEqual: boolean;      // independent semantic cue audit
    loopPositionsEqual: boolean;     // independent semantic loop audit
}>;

export type S3GateLiveObservation = Readonly<{
    sourceToken: number;
    generation: number;
    mode: 'live' | 'synthetic' | 'replay';
    deviceToken: string;
    sourceName: string;
    networkPath: string | null;
    title: string | null;
    artist: string | null;
    songLoaded: boolean;
    clockStatus: 'fresh' | 'stale' | 'unavailable';
    clockAgeMs: number;
    liveSampleRate: number | null;
    positionSeconds: number | null;
}>;

export type S3GateAdmission = Readonly<{
    admitted: boolean;
    reason: string;
}>;

export type S3GateDecision = Readonly<{
    status: 'REFUSED' | 'PREVIEW_ONLY';
    reason: string;
    defaultGridInRange: boolean;
    adjustedGridInRange: boolean;
    cuePreviewAvailable: boolean;
    loopPreviewAvailable: boolean;
}>;

function admissionRefused(reason: string): S3GateAdmission {
    return { admitted: false, reason };
}

function refused(reason: string): S3GateDecision {
    return {
        status: 'REFUSED', reason,
        defaultGridInRange: false, adjustedGridInRange: false,
        cuePreviewAvailable: false, loopPreviewAvailable: false
    };
}

function canonical(value: string | null): string {
    return (value ?? '').normalize('NFC').trim().toLowerCase();
}

function validSha(value: string): boolean {
    return SHA256.test(value);
}

function validSource(session: S3GateSession): boolean {
    return Number.isSafeInteger(session.sourceToken) && session.sourceToken >= 0 &&
        Number.isSafeInteger(session.generation) && session.generation >= 1 &&
        DEVICE_TOKEN.test(session.deviceToken) &&
        !!session.sourceName.trim() &&
        !session.sourceName.includes('/') &&
        !session.sourceName.includes('\\') &&
        session.databasePath ===
        `/${session.sourceName}/Engine Library/Database2/m.db` &&
        Number.isSafeInteger(session.databaseBytes) &&
        session.databaseBytes >= 4096 &&
        session.databaseBytes <= 4 * 1024 * 1024 &&
        validSha(session.databaseSha256);
}

// Expect the path from the device itself. The database record only supplies
// the independent filename/title/artist/origin fields, never the path.
function pathMatches(session: S3GateSession, networkPath: string | null,
    filename: string): boolean {
    if (networkPath === null || !filename.trim()) return false;
    const prefix = `net://${session.deviceToken}/${session.sourceName}/Engine Library/Music/`;
    if (!networkPath.startsWith(prefix)) return false;
    const relative = networkPath.slice(prefix.length).replace(/\\/g, '/');
    const parts = relative.split('/');
    if (parts.some(part => part === '' || part === '.' || part === '..')) return false;
    return canonical(parts[parts.length - 1]) === canonical(filename);
}

function inGrid(grid: S3GateLocalSnapshot['defaultGrid'],
    seconds: number): boolean {
    if (!Number.isFinite(seconds)) return false;
    return grid.segments.some(segment =>
        Number.isFinite(segment.startSeconds) &&
        Number.isFinite(segment.endSeconds) &&
        Number.isFinite(segment.fromBeat) &&
        Number.isFinite(segment.toBeat) &&
        Number.isFinite(segment.bpm) && segment.bpm > 0 &&
        segment.endSeconds > segment.startSeconds &&
        segment.toBeat > segment.fromBeat &&
        seconds >= segment.startSeconds && seconds <= segment.endSeconds);
}

type Admitted = Readonly<{
    networkPath: string;
    snapshot: S3GateLocalSnapshot;
    evidence: S3GateSdTrackEvidence;
}>;

export class StageS3CachedTimelineTrustGate {
    private session: S3GateSession | null = null;
    private readonly paths = new Map<Deck, string | null>();
    private readonly songLoaded = new Map<Deck, boolean>();
    private readonly admitted = new Map<Deck, Admitted>();

    public beginSession(session: S3GateSession): boolean {
        this.endSession();
        if (!validSource(session)) return false;
        this.session = Object.freeze({ ...session });
        return true;
    }

    public endSession(): void {
        this.session = null;
        this.paths.clear();
        this.songLoaded.clear();
        this.admitted.clear();
    }

    public observeTrackPath(deck: Deck, networkPath: string | null): void {
        if (!DECKS.includes(deck)) return;
        if (this.paths.get(deck) !== networkPath) {
            this.admitted.delete(deck);
            this.songLoaded.delete(deck);
            this.paths.set(deck, networkPath);
        }
    }

    public observeSongLoaded(deck: Deck, loaded: boolean): void {
        if (!DECKS.includes(deck)) return;
        if (!loaded) this.admitted.delete(deck);
        this.songLoaded.set(deck, loaded);
    }

    public admit(deck: Deck, snapshot: S3GateLocalSnapshot,
        localBeatDataSha256: string,
        evidence: S3GateSdTrackEvidence): S3GateAdmission {
        this.admitted.delete(deck); // every new attempt is fail-closed
        const session = this.session;
        if (session === null) return admissionRefused('NO_SESSION');
        if (this.songLoaded.get(deck) !== true)
            return admissionRefused('SONG_NOT_CONFIRMED_LOADED');
        const path = this.paths.get(deck) ?? null;
        if (!pathMatches(session, path, evidence.filename))
            return admissionRefused('TRACK_PATH_OR_SOURCE_UNCONFIRMED');
        if (evidence.sourceToken !== session.sourceToken ||
            evidence.generation !== session.generation ||
            evidence.deviceToken !== session.deviceToken ||
            evidence.sourceName !== session.sourceName ||
            evidence.databaseSha256 !== session.databaseSha256)
            return admissionRefused('DATABASE_PROVENANCE_MISMATCH');
        if (evidence.originRowCount !== 1 || evidence.filenameRowCount !== 1)
            return admissionRefused('AMBIGUOUS_SD_IDENTITY');
        if (!snapshot.originDatabaseUuid.trim() ||
            canonical(snapshot.originDatabaseUuid) !==
            canonical(evidence.originDatabaseUuid) ||
            !Number.isSafeInteger(snapshot.originTrackId) ||
            snapshot.originTrackId < 0 ||
            snapshot.originTrackId !== evidence.originTrackId)
            return admissionRefused('ORIGIN_IDENTITY_MISMATCH');
        if (canonical(snapshot.filename) !== canonical(evidence.filename) ||
            canonical(snapshot.title) !== canonical(evidence.title) ||
            canonical(snapshot.artist) !== canonical(evidence.artist) ||
            !canonical(snapshot.filename) || !canonical(snapshot.title) ||
            !canonical(snapshot.artist))
            return admissionRefused('TRACK_METADATA_MISMATCH');
        if (snapshot.stageLinqIdentity !== 'not_verified' ||
            snapshot.gridPreference !== 'adjusted_candidate_unverified')
            return admissionRefused('UNSUPPORTED_SNAPSHOT_AUTHORITY');
        if (!Number.isSafeInteger(snapshot.sampleRate) ||
            !Number.isSafeInteger(snapshot.sampleCount) ||
            snapshot.sampleRate < 8000 || snapshot.sampleCount <= 0 ||
            snapshot.sampleRate !== evidence.sampleRate ||
            snapshot.sampleCount !== evidence.sampleCount ||
            !Number.isFinite(snapshot.durationSeconds) ||
            Math.abs(snapshot.durationSeconds -
                snapshot.sampleCount / snapshot.sampleRate) > 0.000001)
            return admissionRefused('SAMPLE_TIMING_MISMATCH');
        if (!validSha(localBeatDataSha256) ||
            !validSha(evidence.beatDataSha256) ||
            localBeatDataSha256 !== evidence.beatDataSha256)
            return admissionRefused('BEAT_DATA_MISMATCH');
        this.admitted.set(deck, {
            networkPath: path!, snapshot, evidence
        });
        return { admitted: true, reason: 'AWAITING_LIVE_CLOCK_AND_GRID_ALIGNMENT' };
    }

    public evaluate(deck: Deck,
        observation: S3GateLiveObservation): S3GateDecision {
        const session = this.session;
        const entry = this.admitted.get(deck);
        if (session === null || entry === undefined)
            return refused('NO_ADMITTED_SD_TRACK');
        if (observation.mode !== 'live' ||
            observation.sourceToken !== session.sourceToken ||
            observation.generation !== session.generation) {
            this.endSession();
            return refused('SESSION_OR_MODE_CHANGED');
        }
        if (observation.deviceToken !== session.deviceToken ||
            observation.sourceName !== session.sourceName) {
            this.endSession();
            return refused('LIVE_MEDIA_SOURCE_CHANGED');
        }
        if (observation.networkPath !== entry.networkPath ||
            this.paths.get(deck) !== entry.networkPath ||
            !observation.songLoaded ||
            canonical(observation.title) !== canonical(entry.snapshot.title) ||
            canonical(observation.artist) !== canonical(entry.snapshot.artist)) {
            this.admitted.delete(deck);
            return refused('LIVE_TRACK_UNCONFIRMED');
        }
        if (observation.clockStatus !== 'fresh' ||
            !Number.isFinite(observation.clockAgeMs) ||
            observation.clockAgeMs < 0 ||
            observation.clockAgeMs > MAX_CLOCK_AGE_MS)
            return refused('CLOCK_NOT_FRESH');
        if (observation.liveSampleRate !== entry.snapshot.sampleRate) {
            this.admitted.delete(deck);
            return refused('LIVE_SAMPLE_RATE_MISMATCH');
        }
        const seconds = observation.positionSeconds;
        if (seconds === null || !Number.isFinite(seconds) ||
            seconds < 0 || seconds > entry.snapshot.durationSeconds)
            return refused('POSITION_OUTSIDE_AUDIO');
        const defaultGridInRange = inGrid(entry.snapshot.defaultGrid, seconds);
        const adjustedGridInRange = inGrid(entry.snapshot.adjustedGrid, seconds);
        if (!defaultGridInRange && !adjustedGridInRange)
            return refused('POSITION_OUTSIDE_STORED_GRIDS');
        return {
            status: 'PREVIEW_ONLY',
            reason: 'GRID_CHOICE_AND_LIVE_ALIGNMENT_NOT_YET_VALIDATED',
            defaultGridInRange, adjustedGridInRange,
            cuePreviewAvailable: entry.evidence.cuePositionsEqual,
            loopPreviewAvailable: entry.evidence.loopPositionsEqual
        };
    }
}

// Deterministic policy checks with synthetic evidence only.
// No hardware, no SQLite, no data copied from the F8D results.
function syntheticTests(): void {
    const hash = (letter: string) => letter.repeat(64);
    const baseSession: S3GateSession = {
        sourceToken: 7, generation: 1,
        deviceToken: '11111111-1111-4111-8111-111111111111',
        sourceName: 'Library A (SD)',
        databasePath: '/Library A (SD)/Engine Library/Database2/m.db',
        databaseBytes: 2_764_800,
        databaseSha256: hash('a')
    };
    const path = `net://${baseSession.deviceToken}/${baseSession.sourceName}` +
        '/Engine Library/Music/11 - San Holo - ENERGY.flac';
    const grid: S3GateLocalSnapshot['defaultGrid'] = {
        markers: [], segments: [{
            fromBeat: 0, toBeat: 64, startSeconds: 0, endSeconds: 32,
            bpm: 120
        }]
    };
    const local: S3GateLocalSnapshot = {
        originDatabaseUuid: 'synthetic-origin', originTrackId: 177,
        filename: '11 - San Holo - ENERGY.flac',
        artist: 'San Holo', title: 'ENERGY',
        sampleRate: 44100, sampleCount: 44100 * 60,
        durationSeconds: 60, defaultGrid: grid, adjustedGrid: grid,
        gridPreference: 'adjusted_candidate_unverified',
        stageLinqIdentity: 'not_verified'
    };
    const sd: S3GateSdTrackEvidence = {
        sourceToken: 7, generation: 1,
        databaseSha256: hash('a'), deviceToken: baseSession.deviceToken,
        sourceName: baseSession.sourceName,
        originDatabaseUuid: 'synthetic-origin', originTrackId: 177,
        filename: local.filename, title: local.title, artist: local.artist,
        sampleRate: 44100, sampleCount: local.sampleCount,
        beatDataSha256: hash('b'), originRowCount: 1,
        filenameRowCount: 1, cuePositionsEqual: true,
        loopPositionsEqual: true
    };
    const live: S3GateLiveObservation = {
        sourceToken: 7, generation: 1, mode: 'live',
        deviceToken: baseSession.deviceToken, sourceName: baseSession.sourceName,
        networkPath: path, title: local.title, artist: local.artist,
        songLoaded: true, clockStatus: 'fresh', clockAgeMs: 20,
        liveSampleRate: 44100, positionSeconds: 8
    };
    const gate = new StageS3CachedTimelineTrustGate();
    assert.equal(gate.evaluate('A', live).status, 'REFUSED');
    assert.equal(gate.beginSession({ ...baseSession, databaseSha256: 'invalid' }), false);
    assert.equal(gate.beginSession(baseSession), true);
    gate.observeTrackPath('A', path);
    assert.equal(gate.admit('A', local, hash('b'), sd).reason,
        'SONG_NOT_CONFIRMED_LOADED');
    gate.observeSongLoaded('A', true);
    assert.equal(gate.admit('A', local, hash('b'), sd).reason,
        'AWAITING_LIVE_CLOCK_AND_GRID_ALIGNMENT');
    assert.equal(gate.evaluate('A', live).status, 'PREVIEW_ONLY');
    assert.equal(gate.evaluate('A', live).cuePreviewAvailable, true);
    assert.equal(gate.evaluate('A', { ...live, clockStatus: 'stale' }).reason,
        'CLOCK_NOT_FRESH');
    assert.equal(gate.evaluate('A', { ...live, clockAgeMs: 900 }).reason,
        'CLOCK_NOT_FRESH');
    assert.equal(gate.evaluate('A', { ...live, liveSampleRate: 48000 }).reason,
        'LIVE_SAMPLE_RATE_MISMATCH');
    assert.equal(gate.evaluate('A', live).reason, 'NO_ADMITTED_SD_TRACK');
    gate.admit('A', local, hash('b'), sd);
    assert.equal(gate.evaluate('A', { ...live, sourceName: 'Library B (SD)' }).reason,
        'LIVE_MEDIA_SOURCE_CHANGED');
    assert.equal(gate.beginSession(baseSession), true);
    gate.observeTrackPath('A', path);
    gate.observeSongLoaded('A', true);
    gate.admit('A', local, hash('b'), sd);
    assert.equal(gate.evaluate('A', { ...live, generation: 2 }).reason,
        'SESSION_OR_MODE_CHANGED');
    assert.equal(gate.beginSession(baseSession), true);
    gate.observeTrackPath('A', path);
    gate.observeSongLoaded('A', true);
    gate.admit('A', local, hash('b'), sd);
    assert.equal(gate.evaluate('A', { ...live, mode: 'replay' }).reason,
        'SESSION_OR_MODE_CHANGED');
    assert.equal(gate.beginSession(baseSession), true);
    gate.observeTrackPath('A', path);
    gate.observeSongLoaded('A', true);
    gate.admit('A', local, hash('b'), sd);
    assert.equal(gate.evaluate('A', { ...live, positionSeconds: 40 }).reason,
        'POSITION_OUTSIDE_STORED_GRIDS');
    assert.equal(gate.evaluate('A', { ...live, positionSeconds: 61 }).reason,
        'POSITION_OUTSIDE_AUDIO');
    assert.equal(gate.evaluate('A', { ...live, networkPath: null }).reason,
        'LIVE_TRACK_UNCONFIRMED');
    assert.equal(gate.evaluate('A', live).reason, 'NO_ADMITTED_SD_TRACK');
    console.log('Live freshness, sample-rate, mode, source and grid bounds: PASS');

    gate.observeTrackPath('A', path.replace('ENERGY', 'Damage'));
    assert.equal(gate.evaluate('A', live).reason, 'NO_ADMITTED_SD_TRACK');
    assert.equal(gate.admit('A', local, hash('b'), sd).reason,
        'SONG_NOT_CONFIRMED_LOADED');
    gate.observeSongLoaded('A', true);
    assert.equal(gate.admit('A', local, hash('b'), sd).reason,
        'TRACK_PATH_OR_SOURCE_UNCONFIRMED');
    gate.observeTrackPath('A', path);
    gate.observeSongLoaded('A', true);
    assert.equal(gate.admit('A', local, hash('b'),
        { ...sd, databaseSha256: hash('c') }).reason,
        'DATABASE_PROVENANCE_MISMATCH');
    assert.equal(gate.admit('A', local, hash('b'),
        { ...sd, generation: 99 }).reason,
        'DATABASE_PROVENANCE_MISMATCH');
    assert.equal(gate.admit('A', local, hash('b'),
        { ...sd, originTrackId: 1777 }).reason,
        'ORIGIN_IDENTITY_MISMATCH');
    assert.equal(gate.admit('A', local, hash('b'),
        { ...sd, originRowCount: 2 }).reason,
        'AMBIGUOUS_SD_IDENTITY');
    assert.equal(gate.admit('A', local, hash('b'),
        { ...sd, filenameRowCount: 2 }).reason,
        'AMBIGUOUS_SD_IDENTITY');
    assert.equal(gate.admit('A', local, hash('b'),
        { ...sd, artist: 'Wrong Artist' }).reason,
        'TRACK_METADATA_MISMATCH');
    assert.equal(gate.admit('A', local, hash('b'),
        { ...sd, sampleCount: local.sampleCount - 1 }).reason,
        'SAMPLE_TIMING_MISMATCH');
    assert.equal(gate.admit('A', local, hash('b'),
        { ...sd, beatDataSha256: hash('d') }).reason,
        'BEAT_DATA_MISMATCH');
    assert.equal(gate.admit('A', local, hash('b'), sd).reason,
        'AWAITING_LIVE_CLOCK_AND_GRID_ALIGNMENT');
    assert.equal(gate.evaluate('A', live).status, 'PREVIEW_ONLY');
    console.log('SD source/hash/origin/uniqueness/metadata/analysis refusal: PASS');

    // A main-cue flag difference does NOT invalidate equal sample positions
    // or a matching beat grid. Cue-display permissions are independent.
    gate.admit('A', local, hash('b'),
        { ...sd, cuePositionsEqual: false, loopPositionsEqual: true });
    const withCueDifference = gate.evaluate('A', live);
    assert.equal(withCueDifference.status, 'PREVIEW_ONLY');
    assert.equal(withCueDifference.cuePreviewAvailable, false);
    assert.equal(withCueDifference.loopPreviewAvailable, true);
    console.log('Independent cue/loop availability; no automatic grid selection: PASS');

    gate.observeSongLoaded('A', false);
    assert.equal(gate.evaluate('A', live).reason, 'NO_ADMITTED_SD_TRACK');
    gate.observeSongLoaded('A', true);
    assert.equal(gate.evaluate('A', live).reason, 'NO_ADMITTED_SD_TRACK');
    gate.endSession();
    assert.equal(gate.evaluate('A', live).status, 'REFUSED');
    assert.equal(gate.beginSession({ ...baseSession, generation: 2 }), true);
    assert.equal(gate.evaluate('A', live).status, 'REFUSED');
    console.log('Track-change, unload, shutdown and reconnect invalidation: PASS');
}

if (require.main === module) {
    try {
        console.log('Stage S3-F8G1 - Cached Timeline Admission Policy (Offline)');
        console.log('--------------------------------------------------------------');
        console.log('Hardware: NONE; databases: NONE; writes: NONE');
        console.log('No adapters, clocks, renderers or production contracts modified.');
        syntheticTests();
        console.log('Only PREVIEW_ONLY or REFUSED outcomes; never live activation.');
        console.log('Stage S3-F8G1 deterministic trust-gate policy: PASS');
    } catch (error) {
        console.error('Stage S3-F8G1 FAILED:', error);
        process.exitCode = 1;
    }
}
