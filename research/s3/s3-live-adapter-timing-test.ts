import * as assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { StageS3LiveAdapter } from './s3-live-adapter';
import type { S3LiveTimingObserver } from './s3-live-adapter';
import { StageS3SourceController } from './s3-source-controller';
import type { ClockObservation, ClockUpdateResult } from '../s2/s2-predictive-clock';

// Exercise the actual adapter listeners, normalizer, freshness monitor and
// controller through a disposable in-process emitter. No client.connect(),
// timers, filesystem or hardware. Only the private listener installation is
// accessed by the fixture; no new test-only production interface is needed.
const DEVICE = '12345678-1234-4123-8123-123456789abc';
const OTHER = '11111111-1111-4111-8111-111111111111';
const TRACK = `net://${DEVICE}/Library A (SD)/Engine Library/Music/Same.flac`;
const info = (token: string) => ({ address: 'fixture', port: 1, software: { name: 'fixture' },
    source: 'fixture', token: Buffer.from(token.replace(/-/g, ''), 'hex') });
const sender = info(DEVICE), foreign = info(OTHER);
let now = 1_000_000_000n;
type Wire = EventEmitter & { devices: EventEmitter };
function wire(adapter: StageS3LiveAdapter, controller: StageS3SourceController): Wire {
    const client = Object.assign(new EventEmitter(), { devices: new EventEmitter() });
    assert.equal(controller.markConnecting(adapter.token), true);
    (adapter as unknown as { attachListeners(client: Wire): void }).attachListeners(client);
    return client;
}
function state(client: Wire, field: string, raw: Record<string, unknown>): void {
    client.devices.emit('message', sender, { message: { name: `/Engine/Deck1/Track/${field}`, json: raw } });
}
function load(client: Wire): void {
    client.devices.emit('connected', sender);
    state(client, 'TrackNetworkPath', { string: TRACK });
    state(client, 'SongLoaded', { state: false });
    state(client, 'SampleRate', { value: 48000 });
    state(client, 'SongLoaded', { state: true });
    client.devices.emit('trackLoaded', { deck: '1A', trackNetworkPath: TRACK, title: 'Same', artist: 'Artist' });
}
function beat(client: Wire, device = sender, elapsedMs = 40): void {
    now += BigInt(elapsedMs) * 1_000_000n;
    client.devices.emit('beatMessage', device, { clock: now,
        decks: [{ beat: 1, totalBeats: 10, bpm: 120, samples: Number(now / 1_000_000n) * 48 }] });
}
async function test(): Promise<void> {
    const original = process.hrtime.bigint;
    process.hrtime.bigint = () => now;
    const controller = new StageS3SourceController();
    const events: string[] = [];
    const proofs: { token: number; device: string | null; observation: Readonly<ClockObservation>; result: ClockUpdateResult | null }[] = [];
    let closes = 0, recorderEvents = 0, faultOnClock = false;
    const observer: S3LiveTimingObserver = {
        observeTelemetry: (token, kind, fields, ns) => {
            assert.equal(token, adapter.token); assert.equal(ns, now);
            assert.ok(Object.isFrozen(fields));
            if (kind === 'stateMap') assert.ok(Object.isFrozen(fields.raw));
            events.push(kind);
        },
        observeClock: (token, device, observation, result) => {
            if (faultOnClock) throw Error('intentional clock sidecar failure');
            assert.ok(Object.isFrozen(observation));
            assert.equal(token, adapter.token);
            const prediction = controller.predict(observation.deck, observation.hostTimeNs);
            assert.equal(prediction.trackKey, observation.trackKey);
            assert.equal(prediction.ageMs, 0);
            proofs.push({ token, device, observation, result });
        },
        close: () => { closes++; }
    };
    const adapter = new StageS3LiveAdapter(controller, null, null, () => { recorderEvents++; }, observer);
    try {
        const client = wire(adapter, controller);
        load(client);
        assert.deepEqual(events, ['connected', 'stateMap', 'stateMap', 'stateMap', 'stateMap', 'trackLoaded']);
        assert.equal(recorderEvents, 6);
        for (let i = 0; i < 4; i++) beat(client);
        assert.equal(proofs.length, 0); // first verified packet seeds the normalizer
        beat(client);
        assert.equal(proofs.length, 1);
        assert.equal(proofs[0].result, 'initialized');
        assert.equal(proofs[0].device, DEVICE);
        assert.equal(proofs[0].observation.sourceSampleRate, 48000);
        assert.equal(proofs[0].observation.generation, adapter.token);
        assert.equal(proofs[0].observation.hostTimeNs, now);
        assert.equal(adapter.predictDeck('A', now).status, 'fresh');
        assert.equal(adapter.normalizedCount, 1);
        assert.equal(events.length, 6); // no raw BeatInfo in the timing observer
        assert.equal(recorderEvents, 11);
        console.log('Actual accepted clock proof, immutable copy, session and sender provenance: PASS');
        beat(client, foreign);
        assert.equal(proofs.length, 2); assert.equal(proofs[1].device, OTHER);
        // The sidecar gets the actual sender, even if the old clock accepts it.
        const absentToken = { ...sender, token: Buffer.alloc(0) };
        beat(client, absentToken);
        assert.equal(proofs.length, 3); assert.equal(proofs[2].device, null);
        assert.equal(adapter.normalizedCount, 3);
        console.log('Foreign and absent sender identity remain explicit; clock behavior preserved: PASS');
        faultOnClock = true;
        const count = adapter.normalizedCount;
        beat(client);
        assert.equal(closes, 1); assert.equal(adapter.normalizedCount, count + 1);
        assert.equal(adapter.predictDeck('A', now).status, 'fresh');
        const recorded = recorderEvents;
        beat(client);
        assert.equal(closes, 1); assert.equal(recorderEvents, recorded + 1);
        assert.equal(adapter.normalizedCount, count + 2); assert.equal(proofs.length, 3);
        await adapter.stop(); await adapter.stop();
        assert.equal(closes, 1); assert.equal(controller.snapshot.status, 'disconnected');
        beat(client); assert.equal(proofs.length, 3);
        console.log('Throwing clock observer retires once without interrupting clock/recorder: PASS');
    } finally { await adapter.stop(); process.hrtime.bigint = original; }

    let identityCalls = 0, identityClosed = 0, clockCalls = 0;
    const second = new StageS3SourceController();
    const withoutRecorder = new StageS3LiveAdapter(second, null, null, null, {
        observeTelemetry: () => { identityCalls++; },
        observeClock: () => { clockCalls++; }, close: () => { identityClosed++; }
    });
    const third = new StageS3SourceController();
    let failedClose = 0, recordedAfterFailure = 0;
    const failing = new StageS3LiveAdapter(third, null, null, () => { recordedAfterFailure++; }, {
        observeTelemetry: () => { throw Error('intentional identity sidecar failure'); },
        observeClock: () => { throw Error('retired observer unexpectedly called'); },
        close: () => { failedClose++; throw Error('intentional sidecar cleanup failure'); }
    });
    process.hrtime.bigint = () => now;
    try {
        const client = wire(withoutRecorder, second); load(client);
        assert.equal(identityCalls, 6);
        for (let i = 0; i < 5; i++) beat(client);
        assert.equal(clockCalls, 1);
        await withoutRecorder.stop(); assert.equal(identityClosed, 1);
        beat(client); assert.equal(clockCalls, 1);
        const bad = wire(failing, third); load(bad);
        for (let i = 0; i < 5; i++) beat(bad);
        assert.equal(failedClose, 1); assert.equal(recordedAfterFailure, 11);
        assert.equal(failing.normalizedCount, 1); assert.equal(failing.predictDeck('A', now).status, 'fresh');
        await failing.stop(); assert.equal(failedClose, 1);
        console.log('Recorder-independent observer, shutdown, identity/cleanup fault isolation: PASS');
    } finally { await withoutRecorder.stop(); await failing.stop(); process.hrtime.bigint = original; }
    console.log('S3-F10C4C4C2A live adapter timing observer: PASS (hardware NONE)');
}
if (require.main === module) test().catch(error => { console.error(error); process.exitCode = 1; });
