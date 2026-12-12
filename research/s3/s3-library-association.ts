import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { S3LibraryHandle, StageS3MultiLibraryManager } from './s3-multi-library-manager';
import type { S3LocalLibraryResult } from './s3-local-library-acquisition';

// F10B1E: explicit operator-confirmed library ownership, NOT track matching,
// metadata sharing, or synchronization authorization. The trusted desktop
// runtime owns the manager and supplies its complete current local results.
// This module serializes configuration only; the runtime will persist it in B2.
type ReadyLocal = Extract<S3LocalLibraryResult, { status: 'ready' }>;
type Inventory = Pick<StageS3MultiLibraryManager, 'list'>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_RECORDS = 256;
const MAX_CONFIG_CHARS = 2_000_000;
export type S3LibraryAssociation = Readonly<{
    deviceToken: string;
    sourceName: string;
    remoteInformationUuid: string;
    localConfigurationId: string;
    localInformationUuid: string;
    localDatabasePath: string;
}>;
export type S3AssociationResult = Readonly<
    {
        status: 'associated'; association: S3LibraryAssociation; remote: S3LibraryHandle;
        local: S3LibraryHandle; timingAuthorized: false
    } |
    { status: 'unassociated' | 'local-unavailable' | 'review-required'; reason: string }
>;

function uuid(value: unknown): string {
    assert.ok(typeof value === 'string' && UUID.test(value), 'Missing or invalid UUID');
    return value.toLowerCase();
}
function name(value: unknown): string {
    assert.ok(typeof value === 'string' && value.length > 0 && value.length <= 128 &&
        value.trim() === value && value !== '.' && value !== '..' &&
        !/[\\/\x00-\x1f\x7f]/.test(value), 'Invalid source name');
    return value;
}
function sourceKey(token: string, source: string): string {
    return JSON.stringify([uuid(token), name(source).normalize('NFC').toLowerCase().normalize('NFC')]);
}
function databasePath(value: unknown): string {
    assert.ok(typeof value === 'string' && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value) &&
        path.isAbsolute(value) && path.normalize(value) === value, 'Invalid canonical local database path');
    assert.equal(path.basename(value).toLowerCase(), 'm.db');
    assert.equal(path.basename(path.dirname(value)).toLowerCase(), 'database2');
    assert.equal(path.basename(path.dirname(path.dirname(value))).toLowerCase(), 'engine library');
    return value;
}
function pathKey(value: string): string {
    const canonical = databasePath(value);
    return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}
function samePath(a: string, b: string): boolean { return pathKey(a) === pathKey(b); }
function parseRecord(value: unknown): S3LibraryAssociation {
    assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value), 'Invalid association record');
    const v = value as Record<string, unknown>;
    const keys = ['deviceToken', 'sourceName', 'remoteInformationUuid', 'localConfigurationId',
        'localInformationUuid', 'localDatabasePath'];
    assert.ok(Object.keys(v).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(v, k)),
        'Unexpected association fields');
    return Object.freeze({
        deviceToken: uuid(v.deviceToken), sourceName: name(v.sourceName),
        remoteInformationUuid: uuid(v.remoteInformationUuid), localConfigurationId: uuid(v.localConfigurationId),
        localInformationUuid: uuid(v.localInformationUuid), localDatabasePath: databasePath(v.localDatabasePath)
    });
}
function validateRecords(records: readonly S3LibraryAssociation[]): void {
    assert.ok(records.length <= MAX_RECORDS, 'Association count limit');
    const remote = new Set<string>(), local = new Set<string>(), folders = new Set<string>();
    for (const record of records) {
        const key = sourceKey(record.deviceToken, record.sourceName);
        const id = uuid(record.localConfigurationId), folder = pathKey(record.localDatabasePath);
        assert.ok(!remote.has(key), 'Duplicate or ambiguous remote association');
        assert.ok(!local.has(id), 'Local configuration already associated with another source');
        assert.ok(!folders.has(folder), 'Local database folder already associated with another source');
        remote.add(key); local.add(id); folders.add(folder);
    }
}
function parseConfiguration(json: string): S3LibraryAssociation[] {
    assert.ok(typeof json === 'string' && json.length <= MAX_CONFIG_CHARS, 'Association configuration size limit');
    const data: unknown = JSON.parse(json);
    assert.ok(data !== null && typeof data === 'object' && !Array.isArray(data), 'Invalid association configuration');
    const v = data as Record<string, unknown>;
    assert.ok(Object.keys(v).length === 2 && v.version === 1 && Array.isArray(v.associations), 'Unsupported association configuration');
    assert.ok(v.associations.length <= MAX_RECORDS, 'Association count limit');
    const records = v.associations.map(parseRecord);
    validateRecords(records);
    return records;
}

export class StageS3LibraryAssociations {
    private records: S3LibraryAssociation[];
    public constructor(private readonly manager: Inventory, savedJson?: string) {
        this.records = savedJson === undefined ? [] : parseConfiguration(savedJson);
    }
    public list(): readonly S3LibraryAssociation[] { return Object.freeze([...this.records]); }
    public serialize(): string { return JSON.stringify({ version: 1, associations: this.records }, null, 2); }
    private currentRemote(remote: S3LibraryHandle): void {
        assert.equal(remote.scope.kind, 'remote', 'Expected remote library');
        if (remote.scope.kind !== 'remote') throw new Error('Expected remote library');
        const { deviceToken, sourceName } = remote.scope;
        const key = sourceKey(deviceToken, sourceName);
        const matches = this.manager.list().filter(h => h.scope.kind === 'remote' &&
            sourceKey(h.scope.deviceToken, h.scope.sourceName) === key);
        // Require the exact current handle, including session and revision.
        // Two simultaneously admitted instances of this locator are ambiguous.
        assert.ok(matches.length === 1 && matches[0] === remote, 'Stale or ambiguous remote handle');
    }
    private currentLocal(local: ReadyLocal, available: readonly S3LocalLibraryResult[]): void {
        const handle = local.handle;
        assert.equal(handle.scope.kind, 'local', 'Expected local library');
        if (handle.scope.kind !== 'local') throw new Error('Expected local library');
        const id = uuid(handle.scope.configurationId);
        const active = this.manager.list();
        assert.ok(active.includes(handle), 'Stale local handle');
        const ready = available.filter((r): r is ReadyLocal => r.status === 'ready');
        const matching = ready.filter(r => r.handle.scope.kind === 'local' && uuid(r.handle.scope.configurationId) === id);
        assert.ok(matching.length === 1 && matching[0] === local, 'Missing or ambiguous local configuration');
        const folder = databasePath(local.paths.databasePath);
        const aliases = ready.filter(r => samePath(r.paths.databasePath, folder));
        assert.ok(aliases.length === 1 && aliases[0] === local, 'Local database folder configured more than once');
        // The future desktop runtime must supply acquired paths, not arbitrary
        // renderer-provided paths, and keep configuration IDs stable per folder.
    }
    // This is the explicit operator-confirmation action. UI must call it only
    // after the user confirms a particular remote source and local folder.
    // Reconfirmation may replace this exact locator, never another binding.
    public confirm(remote: S3LibraryHandle, local: ReadyLocal,
        available: readonly S3LocalLibraryResult[]): S3LibraryAssociation {
        this.currentRemote(remote); this.currentLocal(local, available);
        assert.ok(remote.scope.kind === 'remote' && local.handle.scope.kind === 'local');
        const record = parseRecord({
            deviceToken: remote.scope.deviceToken, sourceName: remote.scope.sourceName,
            remoteInformationUuid: remote.informationUuid, localConfigurationId: local.handle.scope.configurationId,
            localInformationUuid: local.handle.informationUuid, localDatabasePath: local.paths.databasePath
        });
        const key = sourceKey(record.deviceToken, record.sourceName);
        const previous = this.records.find(r => sourceKey(r.deviceToken, r.sourceName) === key);
        assert.ok(!previous || previous.sourceName === record.sourceName, 'Source spelling changed; remove old association before confirming');
        const next = this.records.filter(r => sourceKey(r.deviceToken, r.sourceName) !== key).concat(record);
        validateRecords(next); // Transactional: leave prior configuration intact on failure.
        this.records = next;
        return record;
    }
    public remove(deviceToken: string, sourceName: string): boolean {
        const token = uuid(deviceToken), source = name(sourceName);
        const next = this.records.filter(r => r.deviceToken !== token || r.sourceName !== source);
        if (next.length === this.records.length) return false;
        this.records = next;
        return true;
    }
    // No origin UUID, track, hash or filename searches. Only restore the
    // operator-confirmed association when its identity evidence agrees.
    public resolve(remote: S3LibraryHandle, available: readonly S3LocalLibraryResult[]): S3AssociationResult {
        try {
            this.currentRemote(remote);
            assert.ok(remote.scope.kind === 'remote');
            const key = sourceKey(remote.scope.deviceToken, remote.scope.sourceName);
            const record = this.records.find(r => sourceKey(r.deviceToken, r.sourceName) === key);
            if (!record) return { status: 'unassociated', reason: 'No confirmed association for this device and source' };
            assert.equal(remote.scope.sourceName, record.sourceName, 'Remote source spelling changed');
            assert.equal(uuid(remote.informationUuid), record.remoteInformationUuid, 'Remote database identity changed');
            const matches = available.filter((r): r is ReadyLocal => r.status === 'ready' &&
                r.handle.scope.kind === 'local' && uuid(r.handle.scope.configurationId) === record.localConfigurationId);
            if (!matches.length) return { status: 'local-unavailable', reason: 'Associated local database is not ready' };
            assert.equal(matches.length, 1, 'Ambiguous local configuration');
            const local = matches[0];
            this.currentLocal(local, available);
            assert.ok(samePath(local.paths.databasePath, record.localDatabasePath), 'Local database folder changed');
            assert.equal(uuid(local.handle.informationUuid), record.localInformationUuid, 'Local database identity changed');
            return { status: 'associated', association: record, remote, local: local.handle, timingAuthorized: false };
        } catch (error) {
            return { status: 'review-required', reason: error instanceof Error ? error.message : String(error) };
        }
    }
}

// Pure policy fixtures: no native SQLite, disk writes, hardware or live trust.
// A real acquisition/manager integration test will follow in the startup flow.
function selfTest(): void {
    const device = randomUUID(), localUuid = randomUUID(), remoteUuid = randomUUID();
    const session = randomUUID(), idA = randomUUID(), idB = randomUUID();
    function remote(sourceName: string, informationUuid: string | null = remoteUuid,
        sessionId = session, deviceToken = device, sha256 = 'a'.repeat(64)): S3LibraryHandle {
        return Object.freeze({
            scope: Object.freeze({ kind: 'remote' as const, sessionId, deviceToken, sourceName }),
            revision: randomUUID(), informationUuid, sha256, imageBytes: 4096, timingAuthorized: false as const
        });
    }
    function local(configurationId: string, folder: string, informationUuid: string | null = localUuid,
        sha256 = 'a'.repeat(64)): ReadyLocal {
        const engineLibrary = path.resolve(folder, 'Engine Library');
        return {
            status: 'ready', handle: Object.freeze({
                scope: Object.freeze({ kind: 'local' as const, configurationId }),
                revision: randomUUID(), informationUuid, sha256, imageBytes: 4096, timingAuthorized: false as const
            }),
            paths: { engineLibrary, databasePath: path.join(engineLibrary, 'Database2', 'm.db'), artworkFolder: null }
        };
    }
    const ra = remote('A (SD)'), rb = remote('B (SD)'), la = local(idA, 'Local A'), lb = local(idB, 'Local B');
    let handles: S3LibraryHandle[] = [ra, rb, la.handle, lb.handle];
    const inventory: Inventory = { list: () => handles };
    const associations = new StageS3LibraryAssociations(inventory);
    assert.equal(associations.resolve(ra, [la, lb]).status, 'unassociated');
    associations.confirm(ra, la, [la, lb]);
    assert.equal(associations.resolve(rb, [la, lb]).status, 'unassociated');
    associations.confirm(rb, lb, [la, lb]);
    const first = associations.resolve(ra, [la, lb]), second = associations.resolve(rb, [la, lb]);
    assert.ok(first.status === 'associated' && second.status === 'associated');
    assert.equal(first.local, la.handle); assert.equal(second.local, lb.handle);
    assert.equal(first.timingAuthorized, false); assert.equal(second.timingAuthorized, false);
    console.log('Explicit confirmation; identical UUIDs and hashes remain independent: PASS');

    const saved = associations.serialize();
    const restored = new StageS3LibraryAssociations(inventory, saved);
    const ra2 = remote('A (SD)', remoteUuid, randomUUID(), device, 'b'.repeat(64));
    const la2 = local(idA, 'Local A', localUuid, 'c'.repeat(64));
    handles = [ra2, rb, la2.handle, lb.handle];
    const reconnected = restored.resolve(ra2, [la2, lb]);
    assert.ok(reconnected.status === 'associated' && reconnected.local === la2.handle && reconnected.remote === ra2);
    assert.equal(restored.resolve(ra, [la2, lb]).status, 'review-required');
    assert.equal(restored.resolve(ra2, []).status, 'local-unavailable');
    assert.equal(restored.resolve(ra2, [la, lb]).status, 'review-required');
    assert.equal(restored.serialize(), saved);
    console.log('Serialized configuration, reconnect, content changes and missing/stale local data: PASS');

    const changed = remote('A (SD)', randomUUID()); handles = [changed, rb, la2.handle, lb.handle];
    assert.equal(restored.resolve(changed, [la2, lb]).status, 'review-required');
    const unknown = remote('A (SD)', null); handles = [unknown, rb, la2.handle, lb.handle];
    assert.equal(restored.resolve(unknown, [la2, lb]).status, 'review-required');
    assert.throws(() => restored.confirm(unknown, la2, [la2, lb]));
    const renamed = remote('Renamed (SD)'); handles = [renamed, rb, la2.handle, lb.handle];
    assert.equal(restored.resolve(renamed, [la2, lb]).status, 'unassociated');
    const caseChanged = remote('a (SD)'); handles = [caseChanged, rb, la2.handle, lb.handle];
    assert.equal(restored.resolve(caseChanged, [la2, lb]).status, 'review-required');
    const otherDevice = remote('A (SD)', remoteUuid, session, randomUUID());
    handles = [otherDevice, rb, la2.handle, lb.handle];
    assert.equal(restored.resolve(otherDevice, [la2, lb]).status, 'unassociated');
    const moved = local(idA, 'Other folder'); handles = [ra2, rb, moved.handle, lb.handle];
    assert.equal(restored.resolve(ra2, [moved, lb]).status, 'review-required');
    const changedLocal = local(idA, 'Local A', randomUUID()); handles = [ra2, rb, changedLocal.handle, lb.handle];
    assert.equal(restored.resolve(ra2, [changedLocal, lb]).status, 'review-required');
    const anotherSession = remote('A (SD)', remoteUuid, randomUUID());
    handles = [ra2, anotherSession, rb, la2.handle, lb.handle];
    assert.equal(restored.resolve(ra2, [la2, lb]).status, 'review-required');
    assert.equal(restored.resolve(rb, [la2, lb]).status, 'associated');
    console.log('Changed UUIDs, device/source, folder and competing session refusal: PASS');

    handles = [ra2, rb, la2.handle, lb.handle];
    assert.throws(() => restored.confirm(rb, la2, [la2, lb]), /already associated/);
    const alias = local(randomUUID(), 'Local A'); handles.push(alias.handle);
    assert.throws(() => restored.confirm(rb, alias, [la2, lb, alias]), /configured more than once/);
    assert.equal(restored.resolve(ra2, [la2, lb, alias]).status, 'review-required');
    assert.equal(restored.resolve(rb, [la2, lb, alias]).status, 'associated');
    assert.equal(restored.serialize(), saved);
    assert.equal(restored.remove(device, 'B (SD)'), true);
    assert.equal(restored.remove(device, 'B (SD)'), false);
    assert.equal(restored.resolve(rb, [la2, lb]).status, 'unassociated');
    restored.confirm(rb, lb, [la2, lb]);
    handles = [changed, rb, la2.handle, lb.handle];
    restored.confirm(changed, la2, [la2, lb]);
    assert.equal(restored.resolve(changed, [la2, lb]).status, 'associated');
    assert.equal(restored.resolve(rb, [la2, lb]).status, 'associated');
    console.log('One-to-one ownership, duplicate folder refusal, remove and explicit reconfirmation: PASS');

    const raw = JSON.parse(saved) as { version: number; associations: S3LibraryAssociation[] };
    assert.throws(() => new StageS3LibraryAssociations(inventory, '{broken'));
    assert.throws(() => new StageS3LibraryAssociations(inventory, JSON.stringify({ ...raw, version: 2 })));
    assert.throws(() => new StageS3LibraryAssociations(inventory, JSON.stringify({ ...raw, associations: [raw.associations[0], raw.associations[0]] })));
    assert.throws(() => new StageS3LibraryAssociations(inventory, JSON.stringify({ ...raw, associations: [raw.associations[0], { ...raw.associations[1], localDatabasePath: raw.associations[0].localDatabasePath }] })));
    assert.throws(() => new StageS3LibraryAssociations(inventory, JSON.stringify({ ...raw, associations: [{ ...raw.associations[0], localDatabasePath: '../m.db' }] })));
    console.log('Malformed, unsupported and conflicting saved configuration refusal: PASS');
    console.log('S3-F10B1E explicit library association policy: PASS (hardware NONE)');
}
if (require.main === module) {
    try { selfTest(); } catch (error) { console.error(error); process.exitCode = 1; }
}
