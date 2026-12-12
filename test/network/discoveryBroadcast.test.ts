import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  interfaces: {} as Record<string, {family: string; internal: boolean; address: string; netmask: string}[]>,
  sockets: [] as {local: string | undefined; broadcasts: boolean; closed: boolean; sends: string[]}[],
}));
vi.mock('os', () => ({ platform: () => 'win32', networkInterfaces: () => state.interfaces }));
vi.mock('dgram', () => ({
  createSocket: () => {
    const handlers: Record<string, (...args: unknown[]) => void> = {};
    const socket = { local: undefined as string | undefined, broadcasts: false, closed: false, sends: [] as string[] };
    state.sockets.push(socket);
    return {
      on(event: string, cb: (...args: unknown[]) => void) { handlers[event] = cb; },
      bind(_port?: number, address?: string) { socket.local = address; handlers.listening?.(); },
      setBroadcast(enabled: boolean) { socket.broadcasts = enabled; },
      send(_message: unknown, _port: number, address: string, cb: (err?: Error) => void) {
        if (socket.closed || !socket.broadcasts) throw Error('Socket not available');
        socket.sends.push(address); cb();
      },
      close() { socket.closed = true; },
    };
  },
}));

const entry = (address: string, netmask = '255.255.255.0', internal = false, family = 'IPv4') =>
  ({address, netmask, internal, family});
const invalid = () => [entry('192.0.2.1', '255.0.255.0'), entry('198.51.100.256'),
  entry('169.254.7.9'), entry('127.0.0.1', '255.0.0.0', true), entry('::1', '::', false, 'IPv6')];
const mixed = () => ({
  ignored: invalid(),
  adapterA: [entry('192.0.2.17')],
  adapterB: [entry('198.51.100.66', '255.255.255.192')],
});

beforeEach(() => {
  state.interfaces = {};
  state.sockets.length = 0;
  vi.resetModules();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe('IPv4 discovery integration (simulated network interfaces and sockets)', () => {
  it('Windows StageLinQ uses only valid adapters, binds each socket and retires it on shutdown', async () => {
    state.interfaces = mixed();
    const { announce, unannounce, createDiscoveryMessage } = await import('../../network/announce');
    const options = { name: 'Fixture', version: '1', source: 'Fixture', token: new Uint8Array(16) };
    const message = createDiscoveryMessage('DISCOVERER_HOWDY_', options);
    try {
      await announce(message);
      expect(state.sockets.map(s => [s.local, s.sends])).toEqual([
        ['192.0.2.17', ['192.0.2.255']], ['198.51.100.66', ['198.51.100.127']],
      ]);
    } finally { await unannounce(createDiscoveryMessage('DISCOVERER_EXIT__', options)); }
    expect(state.sockets.every(s => s.closed && s.sends.length === 2)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('Windows StageLinQ starts without usable interfaces and resumes on an arriving adapter', async () => {
    state.interfaces = { ignored: invalid() };
    const { announce, unannounce, createDiscoveryMessage } = await import('../../network/announce');
    const options = { name: 'Fixture', version: '1', source: 'Fixture', token: new Uint8Array(16) };
    const message = createDiscoveryMessage('DISCOVERER_HOWDY_', options);
    try {
      await announce(message);
      expect(state.sockets).toHaveLength(0);
      state.interfaces = mixed();
      await vi.advanceTimersByTimeAsync(1000);
      expect(state.sockets.map(s => s.sends)).toEqual([['192.0.2.255'], ['198.51.100.127']]);
      state.interfaces = { ignored: invalid() };
      await vi.advanceTimersByTimeAsync(1000);
      expect(state.sockets.map(s => s.sends)).toEqual([['192.0.2.255'], ['198.51.100.127']]);
      state.interfaces = mixed();
      await vi.advanceTimersByTimeAsync(1000);
      expect(state.sockets.map(s => s.sends.length)).toEqual([2, 2]);
    } finally { await unannounce(createDiscoveryMessage('DISCOVERER_EXIT__', options)); }
    expect(state.sockets.every(s => s.closed)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('EAAS retains one broadcast socket, skips invalid adapters and resumes after interface recovery', async () => {
    state.interfaces = { ignored: invalid() };
    const { EAASDiscoverer } = await import('../../eaas/discoverer');
    const discovery = new EAASDiscoverer({ scanInterval: 100 });
    try {
      await discovery.startScanning();
      expect(state.sockets).toHaveLength(1);
      expect(state.sockets[0].local).toBeUndefined();
      expect(state.sockets[0].sends).toEqual([]);
      state.interfaces = mixed();
      await vi.advanceTimersByTimeAsync(100);
      expect(state.sockets[0].sends).toEqual(['192.0.2.255', '198.51.100.127']);
      state.interfaces = {};
      await vi.advanceTimersByTimeAsync(100);
      expect(state.sockets[0].sends).toHaveLength(2);
      state.interfaces = mixed();
      await vi.advanceTimersByTimeAsync(100);
      expect(state.sockets[0].sends).toEqual(['192.0.2.255', '198.51.100.127', '192.0.2.255', '198.51.100.127']);
    } finally { discovery.stopScanning(); }
    expect(state.sockets[0].closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
