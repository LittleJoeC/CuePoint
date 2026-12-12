import { describe, expect, it } from 'vitest';
import { ipv4Broadcast } from '../../utils/ipv4Broadcast';

describe('ipv4Broadcast', () => {
  it.each([
    ['10.20.30.40', '255.0.0.0', '10.255.255.255'],
    ['172.20.30.40', '255.255.0.0', '172.20.255.255'],
    ['192.0.2.17', '255.255.255.0', '192.0.2.255'],
    ['198.51.100.66', '255.255.255.192', '198.51.100.127'],
    ['203.0.113.128', '255.255.255.128', '203.0.113.255'],
    ['203.0.113.0', '255.255.255.254', '203.0.113.1'],
    ['203.0.113.1', '255.255.255.254', '203.0.113.1'],
    ['203.0.113.128', '255.255.255.255', '203.0.113.128'],
    ['203.0.113.128', '0.0.0.0', '255.255.255.255'],
    ['255.255.255.255', '255.255.255.255', '255.255.255.255'],
    ['0.0.0.0', '255.255.255.255', '0.0.0.0'],
  ])('calculates %s with %s', (address, mask, expected) => {
    expect(ipv4Broadcast(address, mask)).toBe(expected);
  });

  it.each(['', '192.0.2', '192.0.2.1.5', '192.0.2.256', '192.0.2.-1',
    '192.0.2.01', '192.0.2.0x1', '192.0.2.1e1', '192.0.2.1\n',
    ' 192.0.2.1', '::1', '192..2.1'])('rejects malformed address %j', address => {
    expect(ipv4Broadcast(address, '255.255.255.0')).toBeNull();
  });

  it.each(['', '24', '255.255.255', '255.255.255.256', '255.255.255.00',
    '255.0.255.0', '255.255.127.0', '0.0.0.1', '255.255.255.253',
    '255.255.255.0\n'])('rejects invalid mask %j', mask => {
    expect(ipv4Broadcast('192.0.2.17', mask)).toBeNull();
  });

  it('matches independent integer arithmetic for every mask length', () => {
    for (let prefix = 0; prefix <= 32; prefix++) {
      const mask = 2 ** 32 - 2 ** (32 - prefix);
      const dotted = (v: number) => [24, 16, 8, 0].map(shift => Math.floor(v / 2 ** shift) % 256).join('.');
      for (const address of [0, 1, 0x80000000, 0xcb007181, 0xffffffff]) {
        const size = 2 ** (32 - prefix);
        const expected = Math.floor(address / size) * size + size - 1;
        expect(ipv4Broadcast(dotted(address), dotted(mask))).toBe(dotted(expected));
      }
    }
  });
});
