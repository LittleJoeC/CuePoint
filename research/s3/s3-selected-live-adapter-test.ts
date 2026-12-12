import * as assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ConnectionInfo } from '../../types';
import { Action } from '../../types/common';
import { parseToken } from '../../utils/token';
import { createS3SelectedDevice } from './s3-device-selection';
import { StageS3LiveAdapter } from './s3-live-adapter';
import { StageS3SourceController } from './s3-source-controller';

// Exercise actual adapter listeners and downstream clock, mixer, timing proof,
// and telemetry processing without opening any network or database.
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const info = (id: string, address: string): ConnectionInfo => ({
    token: parseToken(id), address, port: 12345, source: 'Fixture', action: Action.Login,
    software: { name: 'JP20', version: 'fixture' }
});
const selected = info(A, '192.0.2.1'), foreign = info(B, '192.0.2.2');
const track = (id: string) => `net://${id}/Independent Library/Engine Library/Music/Track.flac`;
let now = 1_000_000_000n;
type Wire = EventEmitter & { devices: EventEmitter };
function wire(adapter: StageS3LiveAdapter, controller: StageS3SourceController): Wire {
    const client = Object.assign(new EventEmitter(), { devices: Object.assign(new EventEmitter(), {
        getFileTransferService: (): null => null
    }) });
    assert.ok(controller.markConnecting(adapter.token));
    (adapter as unknown as { attachListeners(client: Wire): void }).attachListeners(client);
    return client;
}
function state(client: Wire, sender: ConnectionInfo, path: string, raw: Record<string, unknown>): void {
    client.devices.emit('message', sender, { message: { name: path, json: raw } });
}
function beat(client: Wire, sender: ConnectionInfo, advance = true): void {
    if (advance) now += 40_000_000n;
    client.devices.emit('beatMessage', sender, { clock: now,
        decks: [{ beat: 1, totalBeats: 10, bpm: 120, samples: Number(now / 1_000_000n) * 48 }] });
}
function load(client: Wire, sender: ConnectionInfo, id: string, mediaDeviceId: string): void {
    const prefix = '/Engine/Deck1/Track/';
    state(client, sender, prefix + 'TrackNetworkPath', { string: track(id) });
    state(client, sender, prefix + 'SongLoaded', { state: false });
    state(client, sender, prefix + 'SampleRate', { value: 48000 });
    state(client, sender, prefix + 'SongLoaded', { state: true });
    client.devices.emit('trackLoaded', { deck: '1A', trackNetworkPath: track(id),
        title: 'Track', artist: 'Fixture', deviceId: `net://${mediaDeviceId}` }, sender);
}
async function main(): Promise<void> {
    const original = process.hrtime.bigint;
    process.hrtime.bigint = () => now;
    const controller = new StageS3SourceController();
    const rows: { kind: string; fields: Readonly<Record<string, unknown>> }[] = [];
    let metadataStarts = 0, proofCount = 0, observerClosed = 0;
    const make = () => new StageS3LiveAdapter(controller, null, () => { metadataStarts++; },
        (kind, fields) => { rows.push({ kind, fields }); }, {
            observeTelemetry: () => { }, observeClock: () => { proofCount++; }, close: () => { observerClosed++; }
        }, createS3SelectedDevice(A));
    const adapter = make();
    let next: StageS3LiveAdapter | null = null;
    try {
        const client = wire(adapter, controller);
        client.devices.emit('connected', foreign);
        load(client, foreign, A, A); beat(client, foreign); beat(client, selected);
        client.devices.emit('ready');
        assert.equal(adapter.packetCount, 0); assert.equal(rows.length, 0); assert.equal(metadataStarts, 0);
        client.devices.emit('connected', selected);
        // The physical origin is valid even when the status's mutable media
        // deviceId is different. A media identifier is never an origin proof.
        load(client, selected, A, B);
        state(client, selected, '/Mixer/CH1faderPosition', { value: 0.635 });
        for (let i = 0; i < 5; i++) beat(client, selected);
        assert.equal(metadataStarts, 1); assert.equal(adapter.packetCount, 5);
        assert.equal(adapter.predictDeck('A', now).status, 'fresh');
        assert.equal(adapter.predictDeck('A', now).trackKey, track(A));
        assert.equal(adapter.getMixerState()?.faders.A, 0.5);
        assert.ok(rows.some(r => r.kind === 'trackLoaded' && r.fields.networkPath === track(A)));
        assert.equal(proofCount, 1);
        const recorded = rows.length, accepted = adapter.normalizedCount;
        // Foreign controller claims the same media path and deviceId as A.
        load(client, foreign, A, A);
        state(client, foreign, '/Mixer/CH1faderPosition', { value: 1.27 });
        state(client, foreign, '/Mixer/ChannelAssignment1', { value: 2 });
        client.devices.emit('nowPlaying', { deck: '1A', trackNetworkPath: track(A), deviceId: `net://${A}` }, foreign);
        client.devices.emit('trackLoaded', { deck: '1A', trackNetworkPath: track(B), deviceId: `net://${A}` });
        beat(client, foreign, false); beat(client, { ...selected }, false);
        client.devices.emit('deviceDisconnected', foreign);
        client.devices.emit('deviceDisconnected', { ...selected });
        assert.equal(rows.length, recorded); assert.equal(adapter.normalizedCount, accepted);
        assert.equal(adapter.packetCount, 5); assert.equal(proofCount, 1);
        assert.equal(adapter.getMixerState()?.faders.A, 0.5); assert.ok(adapter.active);
        beat(client, selected); assert.equal(adapter.normalizedCount, accepted + 1);
        assert.equal(adapter.predictDeck('A', now).trackKey, track(A));
        console.log('R11 physical origin before clock, mixer, metadata, track and telemetry; foreign termination refused: PASS');
        client.devices.emit('deviceDisconnected', selected);
        await adapter.stop(); assert.equal(observerClosed, 1); assert.equal(adapter.active, false);
        assert.equal(controller.snapshot.status, 'failed'); assert.equal(adapter.getMixerState(), null);
        next = make(); const replacement = wire(next, controller);
        const newOrigin = info(A, '192.0.2.3');
        replacement.devices.emit('connected', newOrigin);
        const before = rows.length;
        load(client, selected, B, A); beat(client, selected, false);
        replacement.devices.emit('trackLoaded', { deck: '1A', trackNetworkPath: track(B) }, selected);
        replacement.devices.emit('deviceDisconnected', selected);
        assert.equal(rows.length, before); assert.ok(next.active);
        load(replacement, newOrigin, A, B);
        for (let i = 0; i < 5; i++) beat(replacement, newOrigin);
        assert.equal(next.predictDeck('A', now).status, 'fresh');
        assert.equal(next.predictDeck('A', now).trackKey, track(A));
        console.log('R11 selected termination and retired-session callbacks: PASS (hardware NONE)');
    } finally { await adapter.stop(); await next?.stop(); process.hrtime.bigint = original; }
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
