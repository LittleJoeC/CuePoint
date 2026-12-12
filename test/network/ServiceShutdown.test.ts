import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { NetworkDevice } from '../../network/NetworkDevice';
import { Service } from '../../services/Service';
import type { ConnectionInfo, ServiceMessage, ServicePorts } from '../../types';
import type { ReadContext } from '../../utils/ReadContext';
import * as tcp from '../../utils/tcp';

// All socket I/O is mocked. The actual NetworkDevice and Service lifecycle
// implementations run with controlled TCP and initialization completion.
vi.mock('../../utils/tcp', () => ({ connect: vi.fn() }));

function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

function fakeConnection() {
    const socket = Object.assign(new EventEmitter(), { localPort: 12345 });
    const destroy = vi.fn(() => socket.emit('close'));
    const write = vi.fn(async (bytes: Uint8Array) => bytes.byteLength);
    return { connection: { socket, destroy, write } as unknown as tcp.Connection, destroy, write };
}

let initialization: ReturnType<typeof deferred<void>>;
let initStarted: ReturnType<typeof deferred<void>>;

class ControlledService extends Service<number> {
    protected async init(): Promise<void> {
        initStarted.resolve(undefined);
        await initialization.promise;
    }
    protected parseData(_ctx: ReadContext): ServiceMessage<number> | null { return null; }
    protected messageHandler(_data: ServiceMessage<number>): void { }
}

function fixture() {
    const controller = fakeConnection();
    const service = fakeConnection();
    const device = new NetworkDevice({ address: '127.0.0.1', port: 1234 } as ConnectionInfo);
    const internals = device as unknown as {
        connection: tcp.Connection | null;
        servicePorts: ServicePorts;
        services: Record<string, Service<unknown>>;
        initializingServices: Set<Service<unknown>>;
    };
    internals.connection = controller.connection;
    internals.servicePorts = { ControlledService: 1235 };
    vi.mocked(tcp.connect).mockResolvedValue(service.connection);
    return { device, controller, service, internals };
}

function expectClean(f: ReturnType<typeof fixture>) {
    expect(f.controller.destroy).toHaveBeenCalledTimes(1);
    expect(f.internals.connection).toBeNull();
    expect(Object.keys(f.internals.services)).toHaveLength(0);
    expect(f.internals.initializingServices.size).toBe(0);
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(tcp.connect).mockReset();
    initialization = deferred<void>();
    initStarted = deferred<void>();
});
afterEach(() => { vi.useRealTimers(); });

describe('Service shutdown lifecycle (no hardware)', () => {
    it('cancels before the preliminary connection delay completes', async () => {
        const f = fixture();
        const pending = f.device.connectToService(ControlledService);
        const rejected = expect(pending).rejects.toThrow('Controller disconnected during service setup.');
        f.device.disconnect();
        await vi.advanceTimersByTimeAsync(500);
        await rejected;
        expect(tcp.connect).not.toHaveBeenCalled();
        expect(f.service.destroy).not.toHaveBeenCalled();
        expectClean(f);
    });

    it('closes a TCP socket returned after controller shutdown', async () => {
        const f = fixture();
        const opening = deferred<tcp.Connection>();
        vi.mocked(tcp.connect).mockReturnValueOnce(opening.promise);
        const pending = f.device.connectToService(ControlledService);
        const rejected = expect(pending).rejects.toThrow(/cancelled/);
        await vi.advanceTimersByTimeAsync(500);
        expect(tcp.connect).toHaveBeenCalledTimes(1);
        expect(f.internals.initializingServices.size).toBe(1);
        f.device.disconnect();
        opening.resolve(f.service.connection);
        await rejected;
        expect(f.service.destroy).toHaveBeenCalledTimes(1);
        expect(f.service.write).not.toHaveBeenCalled();
        expectClean(f);
    });

    it('closes the open socket immediately while initialization is still pending', async () => {
        const f = fixture();
        const pending = f.device.connectToService(ControlledService);
        const rejected = expect(pending).rejects.toThrow(/cancelled during initialization/);
        await vi.advanceTimersByTimeAsync(500);
        await initStarted.promise;
        expect(f.internals.initializingServices.size).toBe(1);
        expect(Object.keys(f.internals.services)).toHaveLength(0);
        f.device.disconnect();
        // This is the critical regression assertion: the socket must close now,
        // not only when the blocked initialization operation eventually settles.
        expect(f.service.destroy).toHaveBeenCalledTimes(1);
        expectClean(f);
        initialization.resolve(undefined);
        await rejected;
        expect(f.service.destroy).toHaveBeenCalledTimes(1);
        expectClean(f);
    });

    it('closes a partially initialized socket when initialization rejects', async () => {
        const f = fixture();
        const pending = f.device.connectToService(ControlledService);
        const rejected = expect(pending).rejects.toThrow('synthetic initialization failure');
        await vi.advanceTimersByTimeAsync(500);
        await initStarted.promise;
        initialization.reject(new Error('synthetic initialization failure'));
        await rejected;
        expect(f.service.destroy).toHaveBeenCalledTimes(1);
        expect(f.internals.initializingServices.size).toBe(0);
        expect(Object.keys(f.internals.services)).toHaveLength(0);
        f.device.disconnect();
        expect(f.service.destroy).toHaveBeenCalledTimes(1);
        expectClean(f);
    });

    it('registers a completed service and disconnects it normally', async () => {
        const f = fixture();
        const pending = f.device.connectToService(ControlledService);
        await vi.advanceTimersByTimeAsync(500);
        await initStarted.promise;
        initialization.resolve(undefined);
        const service = await pending;
        expect(f.internals.services.ControlledService).toBe(service);
        expect(f.internals.initializingServices.size).toBe(0);
        expect(f.service.destroy).not.toHaveBeenCalled();
        f.device.disconnect();
        service.disconnect(); // Repeated service cleanup must be safe.
        expect(f.service.destroy).toHaveBeenCalledTimes(1);
        expectClean(f);
    });
});

describe('R11 controller retirement during connection and discovery', () => {
    it('destroys a controller socket returned after retirement', async () => {
        const opening = deferred<tcp.Connection>();
        const controller = fakeConnection();
        const device = new NetworkDevice({ address: '192.0.2.1', port: 1234 } as ConnectionInfo);
        vi.mocked(tcp.connect).mockReturnValueOnce(opening.promise);
        const pending = device.connect();
        const rejected = expect(pending).rejects.toThrow('Controller connection cancelled.');
        device.disconnect();
        opening.resolve(controller.connection);
        await rejected;
        expect(controller.destroy).toHaveBeenCalledTimes(1);
        expect(controller.write).not.toHaveBeenCalled();
    });

    it('cancels the service discovery poll without a late write or retry', async () => {
        const controller = fakeConnection();
        const lost = vi.fn();
        const device = new NetworkDevice({ address: '192.0.2.1', port: 1234 } as ConnectionInfo, undefined, lost);
        vi.mocked(tcp.connect).mockResolvedValueOnce(controller.connection);
        const pending = device.connect();
        const rejected = expect(pending).rejects.toThrow('Controller disconnected during service discovery.');
        await vi.advanceTimersByTimeAsync(0);
        device.disconnect();
        await vi.advanceTimersByTimeAsync(250);
        await rejected;
        expect(controller.destroy).toHaveBeenCalledTimes(1);
        expect(controller.write).not.toHaveBeenCalled();
        expect(lost).not.toHaveBeenCalled();
    });

    it('distinguishes unexpected service close from explicit shutdown', async () => {
        const f = fixture();
        const pending = f.device.connectToService(ControlledService);
        await vi.advanceTimersByTimeAsync(500);
        await initStarted.promise;
        initialization.resolve(undefined);
        const service = await pending;
        const lost = vi.fn(); service.on('connectionLost', lost);
        f.service.connection.socket.emit('close');
        f.service.connection.socket.emit('close');
        expect(lost).toHaveBeenCalledTimes(1);
        f.device.disconnect();
        expect(lost).toHaveBeenCalledTimes(1);
    });
});
