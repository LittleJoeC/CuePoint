import * as assert from 'node:assert/strict';

// Stage S3-F9C3C1: read-only SC Live 4 mixer StateMap projection.
// No network connection, hardware commands, Engine DB access or file writes.
// Physical CH1..CH4 -> dashboard A..D uses the previously tested DEFAULT
// SC Live 4 layout; dynamic channel reassignment is NOT yet certified.
// Any assignment message blocks that mapping until a new source session.
// Only the owning live adapter may publish this data, after its independent
// source/BeatInfo freshness check; quiet stationary faders do not time out.

const RAW_FULL_TRAVEL = 1.27;
const EPSILON = 1e-9;
const CROSSFADER_PATH = '/Mixer/CrossfaderPosition';

const CHANNEL_PATHS = [
    '/Mixer/CH1faderPosition',
    '/Mixer/CH2faderPosition',
    '/Mixer/CH3faderPosition',
    '/Mixer/CH4faderPosition'
] as const;
const ASSIGNMENT_PATHS = [
    '/Mixer/ChannelAssignment1',
    '/Mixer/ChannelAssignment2',
    '/Mixer/ChannelAssignment3',
    '/Mixer/ChannelAssignment4'
] as const;

export type S3MixerDeck = 'A' | 'B' | 'C' | 'D';

export type S3LiveMixerSnapshot = Readonly<{
    // Normalized 0..1 only after bounded, source-pinned raw observations.
    faders: Readonly<Record<S3MixerDeck, number | null>>;
    crossfaderPosition: number | null;
    // Source values are preserved for diagnosis, not another control signal.
    raw: Readonly<{
        faders: Readonly<Record<S3MixerDeck, number | null>>;
        crossfader: number | null;
        fullTravelHypothesis: number;
    }>;
    channelMapping: 'default_sc_live4' | 'refused_assignment';
}>;

function numericValue(input: unknown): number | null {
    const value = input !== null && typeof input === 'object' &&
        !Array.isArray(input)
        ? (input as Record<string, unknown>).value : input;
    return typeof value === 'number' && Number.isFinite(value)
        ? value : null;
}

function boundedRaw(input: unknown): number | null {
    const value = numericValue(input);
    if (value === null || value < -EPSILON ||
        value > RAW_FULL_TRAVEL + EPSILON) return null;
    // Floating-point transport tolerance at exact endpoints only.
    return Math.min(RAW_FULL_TRAVEL, Math.max(0, value));
}

function normalize(value: number | null): number | null {
    return value === null ? null : value / RAW_FULL_TRAVEL;
}

function four(values: readonly (number | null)[]):
    Readonly<Record<S3MixerDeck, number | null>> {
    return {
        A: values[0] ?? null,
        B: values[1] ?? null,
        C: values[2] ?? null,
        D: values[3] ?? null
    };
}

export class StageS3LiveMixerState {
    private readonly channelRaw: (number | null)[] =
        [null, null, null, null];
    private crossfaderRaw: number | null = null;
    private assignmentRefused = false;
    private readonly pinnedDeviceToken: string | null;

    // Unselected research callers cannot publish mixer state.
    public constructor(deviceToken: string | null = null) {
        if (deviceToken !== null)
            assert.ok(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(deviceToken));
        this.pinnedDeviceToken = deviceToken === null ? null : deviceToken.toLowerCase();
    }

    // Use the ALREADY SUBSCRIBED StateMap feed from the owning live adapter.
    // The device token comes from the actual StageLinQ message source.
    // Return true only for a relevant message from the pinned device.
    public observe(deviceToken: string, statePath: string,
        rawMessage: unknown): boolean {
        if (this.pinnedDeviceToken === null || typeof deviceToken !== 'string' ||
            deviceToken.toLowerCase() !== this.pinnedDeviceToken) return false;

        if ((ASSIGNMENT_PATHS as readonly string[]).includes(statePath)) {
            // We have not established the semantics of these fields. An
            // assignment change must never be rendered as the wrong deck.
            this.assignmentRefused = true;
            this.channelRaw.fill(null);
            return true;
        }

        if (statePath === CROSSFADER_PATH) {
            // Invalid or out-of-range updates clear, never retain, a value.
            this.crossfaderRaw = boundedRaw(rawMessage);
            return true;
        }

        const index = (CHANNEL_PATHS as readonly string[])
            .indexOf(statePath);
        if (index < 0) return false;

        if (!this.assignmentRefused) {
            this.channelRaw[index] = boundedRaw(rawMessage);
        }
        return true;
    }

    public snapshot(): S3LiveMixerSnapshot {
        const raw = four(this.channelRaw);
        return {
            faders: {
                A: normalize(raw.A),
                B: normalize(raw.B),
                C: normalize(raw.C),
                D: normalize(raw.D)
            },
            crossfaderPosition: normalize(this.crossfaderRaw),
            raw: {
                faders: raw,
                crossfader: this.crossfaderRaw,
                fullTravelHypothesis: RAW_FULL_TRAVEL
            },
            channelMapping: this.assignmentRefused
                ? 'refused_assignment' : 'default_sc_live4'
        };
    }

    public reset(): void {
        this.channelRaw.fill(null);
        this.crossfaderRaw = null;
        this.assignmentRefused = false;
    }
}

// Pure hardware-free controls. This module never creates a StageLinQ client.
function test(): void {
    const pin = '12345678-1234-4123-8123-123456789abc';
    const unselected = new StageS3LiveMixerState();
    assert.equal(unselected.observe(pin, CHANNEL_PATHS[0], { value: 1.27 }), false);
    assert.equal(unselected.observe(pin, CROSSFADER_PATH, { value: 1.27 }), false);
    assert.equal(unselected.observe(pin, ASSIGNMENT_PATHS[0], { value: 2 }), false);
    assert.deepEqual(Object.values(unselected.snapshot().faders), [null, null, null, null]);
    assert.equal(unselected.snapshot().crossfaderPosition, null);
    assert.equal(unselected.snapshot().channelMapping, 'default_sc_live4');
    unselected.reset();
    assert.equal(unselected.observe(pin, CHANNEL_PATHS[0], { value: 0.5 }), false);
    console.log('Unselected mixer fails closed: PASS');
    const state = new StageS3LiveMixerState(pin);
    const take = (): S3LiveMixerSnapshot => state.snapshot();
    const observe = (p: string, raw: unknown, source = pin): boolean =>
        state.observe(source, p, raw);
    const closeTo = (value: number | null, expected: number): void => {
        assert.notEqual(value, null);
        assert.ok(Math.abs(value! - expected) < 0.000001);
    };

    assert.deepEqual(Object.values(take().faders),
        [null, null, null, null]);
    assert.equal(take().crossfaderPosition, null);
    assert.equal(observe(CROSSFADER_PATH, { value: 0.65 },
        '00000000-0000-0000-0000-000000000000'), false);
    assert.equal(take().crossfaderPosition, null);
    assert.equal(observe('/Mixer/Unknown', { value: 0.4 }), false);
    assert.equal(observe('/Engine/Deck1/ExternalMixerVolume',
        { value: 1 }), false);

    assert.equal(observe(CHANNEL_PATHS[0], { type: 0, value: 1.27 }), true);
    assert.equal(observe(CHANNEL_PATHS[1], { value: 0.635 }), true);
    assert.equal(observe(CHANNEL_PATHS[2], { value: 0 }), true);
    assert.equal(observe(CHANNEL_PATHS[3], { value: 0.25 }), true);
    assert.equal(observe(CROSSFADER_PATH, { type: 0, value: 0.65 }), true);
    assert.equal(take().faders.A, 1);
    closeTo(take().faders.B, 0.5);
    assert.equal(take().faders.C, 0);
    closeTo(take().faders.D, 0.25 / 1.27);
    closeTo(take().crossfaderPosition, 0.65 / 1.27);
    assert.equal(take().raw.crossfader, 0.65);
    assert.equal(take().raw.faders.A, 1.27);
    console.log('Pinned source and raw 1.27 display scale: PASS');

    // Invalid incoming measurements must not leave a stale valid position.
    assert.equal(observe(CHANNEL_PATHS[0], { value: -0.1 }), true);
    assert.equal(take().faders.A, null);
    assert.equal(observe(CHANNEL_PATHS[0], { value: 1.2701 }), true);
    assert.equal(take().faders.A, null);
    assert.equal(observe(CHANNEL_PATHS[0], { value: '1.27' }), true);
    assert.equal(take().faders.A, null);
    assert.equal(observe(CROSSFADER_PATH, { value: NaN }), true);
    assert.equal(take().crossfaderPosition, null);
    assert.equal(take().faders.B, 0.5);
    console.log('Malformed/out-of-range refusal and channel isolation: PASS');

    assert.equal(observe(ASSIGNMENT_PATHS[0], { value: 2 }), true);
    assert.equal(take().channelMapping, 'refused_assignment');
    assert.deepEqual(Object.values(take().faders),
        [null, null, null, null]);
    assert.equal(observe(CHANNEL_PATHS[0], { value: 1.27 }), true);
    assert.equal(take().faders.A, null);
    assert.equal(observe(CROSSFADER_PATH, { value: 1.27 }), true);
    assert.equal(take().crossfaderPosition, 1);
    console.log('Unverified channel assignment refuses fader mapping: PASS');

    state.reset();
    assert.equal(take().channelMapping, 'default_sc_live4');
    assert.deepEqual(Object.values(take().faders),
        [null, null, null, null]);
    assert.equal(take().crossfaderPosition, null);
    assert.equal(observe(CHANNEL_PATHS[0], { value: 0 }), true);
    assert.equal(take().faders.A, 0);
    console.log('Source/session reset and reacquisition: PASS');
    console.log('F9C3C1 pure mixer projection: PASS (hardware NONE)');
}

if (require.main === module) {
    try { test(); }
    catch (error) {
        console.error('F9C3C1 mixer projection FAILED:', error);
        process.exitCode = 1;
    }
}
