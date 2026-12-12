import * as assert from 'node:assert/strict';
import * as os from 'node:os';
import type { IncomingHttpHeaders } from 'node:http';

// Opt-in LAN access for the live artwork dashboard only. Direct IPv4
// connections on attached RFC1918 subnets; no proxy or forwarded headers.
// Same-origin checks are browser protections, NOT user authentication.
type RequestEvidence = Readonly<{
    headers: IncomingHttpHeaders;
    socket: Readonly<{ localAddress?: string; remoteAddress?: string }>;
}>;
type InterfaceAddress = Readonly<{ address: string; netmask: string; family: string; internal: boolean }>;
type Interfaces = Readonly<Record<string, readonly InterfaceAddress[] | undefined>>;

function ipv4(value: string | undefined): number | null {
    if (!value || !/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(value)) return null;
    const octets = value.split('.').map(Number);
    if (octets.some(x => x > 255)) return null;
    return octets.reduce((n, x) => n * 256 + x, 0) >>> 0;
}
function privateIpv4(n: number): boolean {
    const a = n >>> 24, b = (n >>> 16) & 255;
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
function validMask(n: number): boolean {
    const inverse = (~n) >>> 0;
    return n !== 0 && (inverse & (inverse + 1)) === 0;
}

export function createS3LiveDashboardAccess(port: number, lan: boolean,
    interfaces: Interfaces = os.networkInterfaces()) {
    assert.ok(Number.isInteger(port) && port >= 1 && port <= 65535, 'Invalid dashboard port.');
    const local = new Map<string, number[]>();
    if (lan) {
        for (const entries of Object.values(interfaces)) {
            for (const entry of entries ?? []) {
                if (entry.internal || entry.family !== 'IPv4') continue;
                const address = ipv4(entry.address), mask = ipv4(entry.netmask);
                if (address === null || !privateIpv4(address) || mask === null || !validMask(mask)) continue;
                const masks = local.get(entry.address) ?? [];
                masks.push(mask); local.set(entry.address, masks);
            }
        }
        assert.ok(local.size > 0, 'LAN mode requires an active private IPv4 interface.');
    }
    const urls = Object.freeze([
        `http://127.0.0.1:${port}`,
        ...Array.from(local.keys()).sort().map(address => `http://${address}:${port}`)
    ]);
    function allowedRequest(request: RequestEvidence): boolean {
        const host = request.headers.host;
        const address = request.socket.localAddress;
        const peer = request.socket.remoteAddress;
        // Do not accept a LAN peer claiming localhost in its Host header.
        if (address === '127.0.0.1' && peer === '127.0.0.1') {
            return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
        }
        if (!lan || !address || host !== `${address}:${port}`) return false;
        const masks = local.get(address), localIp = ipv4(address), peerIp = ipv4(peer);
        if (!masks || localIp === null || peerIp === null || !privateIpv4(peerIp)) return false;
        return masks.some(mask => (localIp & mask) === (peerIp & mask));
    }
    function allowedRecordingControl(request: RequestEvidence): boolean {
        return allowedRequest(request) &&
            request.headers.origin === `http://${request.headers.host}` &&
            request.headers['x-s3-recording-control'] === '1';
    }
    return Object.freeze({
        listenHost: lan ? '0.0.0.0' : '127.0.0.1', urls,
        allowsRequest: allowedRequest, allowsRecordingControl: allowedRecordingControl
    });
}

function test(): void {
    const interfaces: Interfaces = {
        Ethernet: [{ address: '192.168.50.20', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
        VPN: [{ address: '10.40.0.2', netmask: '255.255.255.252', family: 'IPv4', internal: false }],
        Public: [{ address: '203.0.113.10', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
        Invalid: [{ address: '172.16.0.3', netmask: '255.0.255.0', family: 'IPv4', internal: false }]
    };
    function request(address: string, peer: string, host = `${address}:3767`,
        origin = `http://${host}`, header = '1'): RequestEvidence {
        return {
            socket: { localAddress: address, remoteAddress: peer },
            headers: { host, origin, 'x-s3-recording-control': header }
        };
    }
    const loop = createS3LiveDashboardAccess(3767, false, interfaces);
    const lan = createS3LiveDashboardAccess(3767, true, interfaces);
    const own = request('127.0.0.1', '127.0.0.1');
    const client = request('192.168.50.20', '192.168.50.55');
    assert.equal(loop.listenHost, '127.0.0.1');
    assert.deepEqual(loop.urls, ['http://127.0.0.1:3767']);
    assert.ok(loop.allowsRequest(own) && loop.allowsRecordingControl(own));
    assert.ok(loop.allowsRecordingControl(request('127.0.0.1', '127.0.0.1', 'localhost:3767')));
    assert.ok(!loop.allowsRequest(client));
    assert.equal(lan.listenHost, '0.0.0.0');
    assert.deepEqual(lan.urls, ['http://127.0.0.1:3767', 'http://10.40.0.2:3767', 'http://192.168.50.20:3767']);
    assert.ok(lan.allowsRecordingControl(own) && lan.allowsRecordingControl(client));
    assert.ok(!lan.allowsRequest(request('192.168.50.20', '192.168.51.55')));
    assert.ok(!lan.allowsRequest(request('192.168.50.20', '203.0.113.55')));
    assert.ok(!lan.allowsRequest(request('203.0.113.10', '203.0.113.55')));
    assert.ok(!lan.allowsRequest(request('192.168.50.20', '192.168.50.55', 'localhost:3767')));
    assert.ok(!lan.allowsRequest(request('192.168.50.20', '192.168.50.55', 'other.example:3767')));
    assert.ok(!lan.allowsRequest(request('192.168.50.20', '192.168.50.55', '192.168.50.20:3768')));
    assert.ok(!lan.allowsRecordingControl(request('192.168.50.20', '192.168.50.55', undefined, 'http://other.example')));
    assert.ok(!lan.allowsRecordingControl(request('192.168.50.20', '192.168.50.55', undefined, undefined, '')));
    assert.ok(!lan.allowsRequest({ socket: {}, headers: {} }));
    assert.throws(() => createS3LiveDashboardAccess(3767, true, {}));
    console.log('Live dashboard access: localhost default, private subnet, Host/Origin/header refusal: PASS (hardware NONE)');
}
if (require.main === module) test();
