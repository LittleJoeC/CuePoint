import * as assert from 'node:assert/strict';
import { isIP } from 'node:net';
import type { ConnectionInfo } from '../../types';
import { Action } from '../../types/common';
import { formatToken, parseToken } from '../../utils/token';

// R11: the supported hardware semantics are independent of the physical UUID.
// No I/O, persistent settings, timers, connection creation or timing authority.
export const S3_SC_LIVE_4 = Object.freeze({
    profileId: 'sc_live_4' as const, softwareName: 'JP20',
    label: 'Denon DJ SC Live 4', deckCount: 4 as const
});
export type S3SelectedDevice = Readonly<{
    profileId: typeof S3_SC_LIVE_4.profileId;
    deviceToken: string;
}>;
export type S3DiscoveredDevice = S3SelectedDevice & Readonly<{
    address: string; port: number; source: string; firmware: string;
}>;
export type S3DeviceSelection = Readonly<{
    status: 'pending' | 'none' | 'choice_required' | 'saved_unavailable' | 'invalid_preference' | 'invalid_choice' | 'refused';
    devices: readonly S3DiscoveredDevice[];
}> | Readonly<{
    status: 'selected'; devices: readonly S3DiscoveredDevice[]; device: S3DiscoveredDevice;
    selection: S3SelectedDevice;
}>;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MAX_CONTROLLERS = 16;
function token(value: unknown): string | null {
    return typeof value === 'string' && UUID.test(value) &&
        value !== '00000000-0000-0000-0000-000000000000' ? value.toLowerCase() : null;
}
export function createS3SelectedDevice(value: unknown): S3SelectedDevice {
    const deviceToken = token(value);
    assert.ok(deviceToken !== null, 'Invalid selected controller UUID');
    return Object.freeze({ profileId: S3_SC_LIVE_4.profileId, deviceToken });
}
function compatibleToken(info: ConnectionInfo | null | undefined): string | null {
    if (!info || info.software?.name !== S3_SC_LIVE_4.softwareName ||
        !(info.token instanceof Uint8Array) || info.token.length !== 16 ||
        typeof info.address !== 'string' || isIP(info.address) !== 4 ||
        !Number.isInteger(info.port) || info.port < 1 || info.port > 65535) return null;
    return token(formatToken(info.token));
}
export function matchesS3SelectedDevice(info: ConnectionInfo | null | undefined,
    selected: S3SelectedDevice): boolean {
    return selected.profileId === S3_SC_LIVE_4.profileId &&
        token(selected.deviceToken) !== null && compatibleToken(info) === selected.deviceToken;
}
function safeLabel(value: unknown): string | null {
    return typeof value === 'string' && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value) ? value : null;
}

// The discovery owner supplies real announcements and explicitly seals a
// bounded observation window. No first-arrival auto-selection, no partial
// result on overflow, and no fallback when a saved preference is absent.
export class StageS3DeviceInventory {
    private readonly rows = new Map<string, S3DiscoveredDevice>();
    private complete = false;
    private overflow = false;

    public observe(info: ConnectionInfo): void {
        if (this.complete || this.overflow) return;
        const deviceToken = compatibleToken(info);
        if (deviceToken === null) return;
        const key = `${deviceToken}/${info.address}/${info.port}`;
        if (info.action === Action.Logout) { this.rows.delete(key); return; }
        if (info.action !== Action.Login) return;
        const source = safeLabel(info.source), firmware = safeLabel(info.software.version);
        if (source === null || firmware === null) return;
        if (!this.rows.has(key) && this.rows.size >= MAX_CONTROLLERS) {
            this.overflow = true; this.rows.clear(); return;
        }
        this.rows.set(key, Object.freeze({ ...createS3SelectedDevice(deviceToken),
            address: info.address, port: info.port, source, firmware }));
    }

    public seal(): void { this.complete = true; }

    public resolve(preference: unknown = null, choice: unknown = null): S3DeviceSelection {
        const devices = Object.freeze([...this.rows.values()].sort((a, b) =>
            a.deviceToken.localeCompare(b.deviceToken) || a.address.localeCompare(b.address) || a.port - b.port));
        const result = (status: Exclude<S3DeviceSelection['status'], 'selected'>): S3DeviceSelection =>
            Object.freeze({ status, devices });
        if (!this.complete) return result('pending');
        if (this.overflow || new Set(devices.map(d => d.deviceToken)).size !== devices.length)
            return result('refused');
        const select = (d: S3DiscoveredDevice): S3DeviceSelection => Object.freeze({
            status: 'selected' as const, devices, device: d, selection: createS3SelectedDevice(d.deviceToken)
        });
        if (choice !== null) {
            const id = token(choice);
            const found = devices.find(d => d.deviceToken === id);
            return found ? select(found) : result('invalid_choice');
        }
        if (preference !== null) {
            const id = token(preference);
            if (id === null) return result('invalid_preference');
            const found = devices.find(d => d.deviceToken === id);
            return found ? select(found) : result('saved_unavailable');
        }
        return devices.length === 0 ? result('none') : devices.length === 1 ? select(devices[0]) : result('choice_required');
    }
}

function selfTest(): void {
    const a = '11111111-1111-4111-8111-111111111111', b = '22222222-2222-4222-8222-222222222222';
    const announcement = (id: string, address = '192.0.2.1'): ConnectionInfo => ({
        token: parseToken(id), address, port: 12345, source: 'Fixture', action: Action.Login,
        software: { name: 'JP20', version: 'fixture' }
    });
    const one = new StageS3DeviceInventory();
    one.observe(announcement(a)); one.observe(announcement(a));
    one.observe({ ...announcement(b), software: { name: 'OTHER', version: 'fixture' } });
    assert.equal(one.resolve().status, 'pending'); one.seal();
    const selected = one.resolve(); assert.equal(selected.status, 'selected');
    if (selected.status !== 'selected') throw Error('Expected selected');
    assert.deepEqual(selected.selection, createS3SelectedDevice(a));
    assert.ok(Object.isFrozen(selected.selection)); assert.equal(selected.devices.length, 1);
    assert.ok(matchesS3SelectedDevice(announcement(a), selected.selection));
    assert.ok(!matchesS3SelectedDevice(announcement(b), selected.selection));
    assert.ok(!matchesS3SelectedDevice(undefined, selected.selection));
    one.observe(announcement(b)); assert.equal(one.resolve().devices.length, 1);
    assert.equal(one.resolve(b).status, 'saved_unavailable');
    assert.equal(one.resolve('malformed').status, 'invalid_preference');
    assert.equal(one.resolve(b, a).status, 'selected');
    const two = new StageS3DeviceInventory();
    two.observe(announcement(b, '192.0.2.2')); two.observe(announcement(a)); two.seal();
    assert.equal(two.resolve().status, 'choice_required');
    const preferred = two.resolve(b); assert.equal(preferred.status, 'selected');
    if (preferred.status === 'selected') assert.equal(preferred.selection.deviceToken, b);
    assert.equal(two.resolve(null, 'bad').status, 'invalid_choice');
    const conflict = new StageS3DeviceInventory(); conflict.observe(announcement(a));
    conflict.observe(announcement(a, '192.0.2.2')); conflict.seal();
    assert.equal(conflict.resolve(a).status, 'refused');
    const gone = new StageS3DeviceInventory(); gone.observe(announcement(a));
    gone.observe({ ...announcement(a), action: Action.Logout }); gone.seal();
    assert.equal(gone.resolve().status, 'none'); assert.equal(gone.resolve(a).status, 'saved_unavailable');
    const large = new StageS3DeviceInventory();
    for (let i = 1; i <= 17; i++) large.observe(announcement(a, `192.0.2.${i}`));
    large.seal(); assert.equal(large.resolve().status, 'refused');
    assert.throws(() => createS3SelectedDevice('not a UUID'));
    console.log('R11 discovery boundary, compatibility, saved preference, explicit selection, ambiguity and bounds: PASS (hardware NONE)');
}
if (require.main === module) selfTest();
