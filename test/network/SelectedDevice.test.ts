import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionInfo } from '../../types';
import { Action } from '../../types/common';
import { parseToken } from '../../utils/token';
import { createS3SelectedDevice, matchesS3SelectedDevice } from '../../research/s3/s3-device-selection';

// Actual scoped StageLinqDevices scheduling and forwarding; mock only the
// socket-facing NetworkDevice, services, Player and database dependencies.
const fixtures = vi.hoisted(() => ({ devices: [] as any[], players: [] as any[], pending: null as Promise<void> | null }));
vi.mock('../../Databases', () => ({ Databases: class {} }));
vi.mock('../../services', () => ({ FileTransfer: class FileTransfer {}, StateMap: class StateMap {}, BeatInfo: class BeatInfo {} }));
vi.mock('../../devices/Player', async () => {
    const { EventEmitter } = await import('node:events');
    return { Player: class extends EventEmitter { constructor() { super(); fixtures.players.push(this); } } };
});
vi.mock('../../network', async () => {
    const { EventEmitter } = await import('node:events');
    return { NetworkDevice: class {
        readonly services = new Map<string, InstanceType<typeof EventEmitter>>();
        readonly disconnect = vi.fn();
        constructor(readonly info: ConnectionInfo, _logger: unknown, readonly lost?: () => void) { fixtures.devices.push(this); }
        async connect() { if (fixtures.pending) await fixtures.pending; }
        async connectToService(service: { name: string }) {
            const emitter = new EventEmitter(); this.services.set(service.name, emitter); return emitter;
        }
    } };
});
import { StageLinqDevices } from '../../network/StageLinqDevices';
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const info = (id: string, address = '192.0.2.1'): ConnectionInfo => ({
    token: parseToken(id), address, port: 12345, source: 'Fixture', action: Action.Login,
    software: { name: 'JP20', version: 'fixture' }
});
const make = () => new StageLinqDevices({ enableFileTranfer: true, downloadDbSources: false,
    deviceFilter: i => matchesS3SelectedDevice(i, createS3SelectedDevice(A)) });
let devices: StageLinqDevices;
beforeEach(() => { vi.useFakeTimers(); fixtures.devices.length = fixtures.players.length = 0; fixtures.pending = null; devices = make(); });
afterEach(async () => { devices.disconnectAll(); await devices.drainScopedConnections(); vi.useRealTimers(); });
describe('R11 selected physical connection', () => {
    it('filters before FileTransfer and forwards original Player origin, never its media deviceId', async () => {
        const selected = info(A), other = info(B, '192.0.2.2');
        const track = vi.fn(), state = vi.fn(), beat = vi.fn(), ended = vi.fn();
        devices.on('trackLoaded', track); devices.on('message', state); devices.on('beatMessage', beat);
        devices.on('deviceDisconnected', ended);
        await devices.handleDevice(other); expect(fixtures.devices).toHaveLength(0);
        await devices.handleDevice(selected); await devices.drainScopedConnections();
        await devices.handleDevice({ ...selected }); await devices.handleDevice(info(A, '192.0.2.9'));
        expect(fixtures.devices).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(3000); await devices.drainScopedConnections();
        expect(fixtures.players).toHaveLength(1);
        const dev = fixtures.devices[0], player = fixtures.players[0];
        const status = { deck: '1A', deviceId: `net://${B}` };
        player.emit('trackLoaded', status); expect(track).toHaveBeenCalledWith(status, selected);
        dev.services.get('StateMap').emit('message', {}); expect(state).toHaveBeenCalledWith(selected, {});
        dev.services.get('BeatInfo').emit('beatMessage', {}); expect(beat).toHaveBeenCalledWith(selected, {});
        await devices.handleDevice({ ...other, action: Action.Logout });
        await devices.handleDevice({ ...selected, address: '192.0.2.9', action: Action.Logout });
        expect(ended).not.toHaveBeenCalled();
        await devices.handleDevice({ ...selected, action: Action.Logout });
        expect(ended).toHaveBeenCalledExactlyOnceWith(selected);
        expect(dev.disconnect).toHaveBeenCalled();
        player.emit('trackLoaded', status); dev.services.get('StateMap').emit('message', {});
        dev.services.get('BeatInfo').emit('beatMessage', {}); dev.lost();
        expect(track).toHaveBeenCalledTimes(1); expect(state).toHaveBeenCalledTimes(1);
        expect(beat).toHaveBeenCalledTimes(1); expect(ended).toHaveBeenCalledTimes(1);
        expect(devices.getFileTransferService(`net://${A}`)).toBeNull();
        await devices.handleDevice(selected); expect(fixtures.devices).toHaveLength(1);
    });
    it('retires the actual selected controller on unexpected controller close', async () => {
        const selected = info(A), ended = vi.fn(); devices.on('deviceDisconnected', ended);
        await devices.handleDevice(selected); await devices.drainScopedConnections();
        fixtures.devices[0].lost(); fixtures.devices[0].lost();
        expect(ended).toHaveBeenCalledExactlyOnceWith(selected);
        expect(devices.getFileTransferService(`net://${A}`)).toBeNull();
    });
    it('retires a lost StateMap connection, but not a BeatInfo-only interruption', async () => {
        const selected = info(A), ended = vi.fn(); devices.on('deviceDisconnected', ended);
        await devices.handleDevice(selected); await devices.drainScopedConnections();
        await vi.advanceTimersByTimeAsync(3000); await devices.drainScopedConnections();
        const dev = fixtures.devices[0];
        dev.services.get('BeatInfo').emit('connectionLost'); expect(ended).not.toHaveBeenCalled();
        dev.services.get('StateMap').emit('connectionLost'); expect(ended).toHaveBeenCalledExactlyOnceWith(selected);
    });
    it('drains a cancelled connection attempt without publishing it', async () => {
        let release!: () => void; fixtures.pending = new Promise<void>(resolve => { release = resolve; });
        const connected = vi.fn(); devices.on('connected', connected);
        await devices.handleDevice(info(A)); expect(fixtures.devices).toHaveLength(1);
        devices.disconnectAll(); expect(fixtures.devices[0].disconnect).toHaveBeenCalled();
        release(); await devices.drainScopedConnections();
        expect(connected).not.toHaveBeenCalled();
        expect(fixtures.devices[0].services.size).toBe(0);
    });
});
