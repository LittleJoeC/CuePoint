import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { StageS3LibraryAssociations } from './s3-library-association';
import type { S3LibraryAssociation } from './s3-library-association';
import type { S3LocalLibraryConfig } from './s3-local-library-acquisition';

// F10B2A: settings only. No Electron dependency, native SQLite import,
// network connection, folder probing, or metadata authorization.
// The trusted desktop process must be the sole writer. Revision checks
// detect stale saves but are not a cross-process compare-and-swap lock.
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_FOLDERS = 256;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type S3LibrarySettings = Readonly<{
    version: 1;
    localLibraries: readonly S3LocalLibraryConfig[];
    associations: readonly S3LibraryAssociation[];
}>;
export type S3LibrarySettingsLoad = Readonly<
    { status: 'missing'; revision: null; settings: S3LibrarySettings } |
    { status: 'ready'; revision: string; settings: S3LibrarySettings } |
    { status: 'refused'; reason: string }
>;
function record(value: unknown, fields: readonly string[]): Record<string, unknown> {
    assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value), 'Expected configuration object');
    const r = value as Record<string, unknown>;
    assert.ok(Object.keys(r).length === fields.length && fields.every(k => Object.prototype.hasOwnProperty.call(r, k)), 'Unexpected configuration fields');
    return r;
}
function folder(value: unknown): string {
    assert.ok(typeof value === 'string' && value.length > 0 && value.length <= 4096 &&
        !/[\x00-\x1f\x7f]/.test(value) && path.isAbsolute(value), 'Expected an absolute library folder');
    if (process.platform === 'win32') {
        assert.ok(/^[A-Za-z]:[\\/]/.test(value) ||
            /^\\\\[^\\/?\.][^\\/]*\\[^\\/]+(?:[\\/]|$)/.test(value), 'Expected a drive or UNC share folder');
    }
    // Do not require existence: removable media and NAS backups may be offline.
    let normalized = path.normalize(value);
    const root = path.parse(normalized).root;
    while (normalized.length > root.length && normalized.endsWith(path.sep)) normalized = normalized.slice(0, -1);
    return normalized;
}
function folderKey(value: string): string {
    return process.platform === 'win32' ? value.toLowerCase() : value;
}
export function validateS3LibrarySettings(value: unknown): S3LibrarySettings {
    const data = record(value, ['version', 'localLibraries', 'associations']);
    assert.equal(data.version, 1, 'Unsupported library settings version');
    assert.ok(Array.isArray(data.localLibraries) && data.localLibraries.length <= MAX_FOLDERS, 'Invalid local library list');
    const ids = new Set<string>(), folders = new Set<string>();
    const localLibraries = data.localLibraries.map((item: unknown) => {
        const r = record(item, ['configurationId', 'selectedFolder']);
        assert.ok(typeof r.configurationId === 'string' && UUID.test(r.configurationId), 'Invalid configuration ID');
        const configurationId = r.configurationId.toLowerCase();
        const selectedFolder = folder(r.selectedFolder);
        const key = folderKey(selectedFolder);
        assert.ok(!ids.has(configurationId), 'Duplicate local configuration ID');
        assert.ok(!folders.has(key), 'Duplicate local folder');
        ids.add(configurationId); folders.add(key);
        return Object.freeze({ configurationId, selectedFolder });
    });
    // Reuse the existing association policy, rather than reimplementing its
    // schema and one-to-one ownership rules. This inventory is never resolved.
    assert.ok(Array.isArray(data.associations) && data.associations.length <= MAX_FOLDERS, 'Invalid association list');
    const associationJson = JSON.stringify({ version: 1, associations: data.associations });
    const policy = new StageS3LibraryAssociations({ list: () => [] }, associationJson);
    const associations = policy.list();
    for (const binding of associations) {
        assert.ok(ids.has(binding.localConfigurationId), 'Association references an unknown local configuration');
    }
    return Object.freeze({ version: 1, localLibraries: Object.freeze(localLibraries), associations });
}
export function emptyS3LibrarySettings(): S3LibrarySettings {
    return validateS3LibrarySettings({ version: 1, localLibraries: [], associations: [] });
}
function sameStat(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
    return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
        a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
function reason(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function readConfig(file: string): Buffer | null {
    let initial: fs.BigIntStats;
    try { initial = fs.lstatSync(file, { bigint: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    assert.ok(initial.isFile() && initial.size > 0n && initial.size <= BigInt(MAX_BYTES), 'Invalid settings file or size');
    const fd = fs.openSync(file, 'r');
    try {
        const before = fs.fstatSync(fd, { bigint: true });
        assert.ok(sameStat(initial, before), 'Settings replaced before read');
        const bytes = Buffer.alloc(Number(before.size));
        let offset = 0;
        while (offset < bytes.length) {
            const n = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
            assert.ok(n > 0, 'Settings truncated during read'); offset += n;
        }
        const after = fs.fstatSync(fd, { bigint: true });
        assert.ok(sameStat(before, after) && sameStat(after, fs.lstatSync(file, { bigint: true })), 'Settings changed during read');
        return bytes;
    } finally { fs.closeSync(fd); }
}
function revision(bytes: Buffer): string { return createHash('sha256').update(bytes).digest('hex'); }
export function loadS3LibrarySettings(file: string): S3LibrarySettingsLoad {
    try {
        assert.ok(path.isAbsolute(file), 'Expected absolute settings path');
        const bytes = readConfig(file);
        if (bytes === null) return { status: 'missing', revision: null, settings: emptyS3LibrarySettings() };
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        return { status: 'ready', revision: revision(bytes), settings: validateS3LibrarySettings(JSON.parse(text)) };
    } catch (error) { return { status: 'refused', reason: reason(error) }; }
}
// Atomic replacement of the configuration only. A failed write or validation
// never deletes the previous file. A refused load needs explicit recovery;
// do not silently reset a corrupt or unsupported configuration.
export function saveS3LibrarySettings(file: string, candidate: S3LibrarySettings,
    expectedRevision: string | null): Extract<S3LibrarySettingsLoad, { status: 'ready' }> {
    const settings = validateS3LibrarySettings(candidate);
    const bytes = Buffer.from(JSON.stringify(settings, null, 2) + '\n', 'utf8');
    assert.ok(bytes.length <= MAX_BYTES, 'Settings size limit');
    const check = () => {
        const current = loadS3LibrarySettings(file);
        assert.ok(current.status !== 'refused', 'Existing library settings refused; explicit recovery required');
        assert.equal(current.revision, expectedRevision, 'Stale library settings revision');
    };
    check();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${randomUUID()}.tmp`;
    let created = false;
    try {
        const fd = fs.openSync(temp, 'wx', 0o600); created = true;
        try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        check();
        fs.renameSync(temp, file); created = false;
    } finally { if (created) fs.unlinkSync(temp); }
    return { status: 'ready', revision: revision(bytes), settings };
}

function selfTest(): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-library-settings-'));
    const file = path.join(root, 'studio-libraries.json');
    const recordingSettings = path.join(root, 'studio-settings.json');
    const a = randomUUID(), b = randomUUID(), device = randomUUID(), localUuid = randomUUID(), remoteUuid = randomUUID();
    const folderA = path.join(root, 'Offline A'), folderB = path.join(root, 'Offline B');
    const databasePath = path.join(folderA, 'Engine Library', 'Database2', 'm.db');
    const binding: S3LibraryAssociation = {
        deviceToken: device, sourceName: 'Library A (SD)',
        remoteInformationUuid: remoteUuid, localConfigurationId: a, localInformationUuid: localUuid, localDatabasePath: databasePath
    };
    const configuration: S3LibrarySettings = {
        version: 1,
        localLibraries: [{ configurationId: a, selectedFolder: folderA }, { configurationId: b, selectedFolder: folderB }],
        associations: [binding]
    };
    try {
        fs.writeFileSync(recordingSettings, 'existing recording settings');
        const initial = loadS3LibrarySettings(file);
        assert.ok(initial.status === 'missing' && initial.revision === null);
        assert.deepEqual(initial.settings, emptyS3LibrarySettings());
        assert.equal(fs.existsSync(file), false);
        const saved = saveS3LibrarySettings(file, configuration, null);
        assert.deepEqual(loadS3LibrarySettings(file), saved);
        assert.equal(fs.existsSync(folderA), false); assert.equal(fs.existsSync(folderB), false);
        assert.equal(fs.readFileSync(recordingSettings, 'utf8'), 'existing recording settings');
        console.log('First launch, offline folders, association round-trip and recording settings isolation: PASS');
        assert.throws(() => validateS3LibrarySettings({ ...configuration, version: 2 }));
        assert.throws(() => validateS3LibrarySettings({ ...configuration, localLibraries: [configuration.localLibraries[0], { configurationId: b, selectedFolder: folderA + path.sep }] }));
        assert.throws(() => validateS3LibrarySettings({ ...configuration, localLibraries: [configuration.localLibraries[0], { configurationId: a, selectedFolder: folderB }] }));
        assert.throws(() => validateS3LibrarySettings({ ...configuration, localLibraries: [configuration.localLibraries[1]] }));
        assert.throws(() => validateS3LibrarySettings({ ...configuration, associations: [binding, binding] }));
        assert.throws(() => validateS3LibrarySettings({ ...configuration, localLibraries: [{ configurationId: a, selectedFolder: '../relative' }] }));
        assert.throws(() => saveS3LibrarySettings(file, { ...configuration, associations: [binding, binding] }, saved.revision));
        assert.deepEqual(loadS3LibrarySettings(file), saved);
        console.log('Duplicate, orphan, invalid folder and unsupported configuration refusal: PASS');
        const changed = saveS3LibrarySettings(file, { ...configuration, associations: [] }, saved.revision);
        assert.notEqual(changed.revision, saved.revision);
        assert.throws(() => saveS3LibrarySettings(file, configuration, saved.revision), /Stale/);
        assert.deepEqual(loadS3LibrarySettings(file), changed);
        assert.deepEqual(fs.readdirSync(root).sort(), ['studio-libraries.json', 'studio-settings.json']);
        console.log('Atomic replacement, stale save refusal and temporary file cleanup: PASS');
        fs.writeFileSync(file, '{broken');
        assert.equal(loadS3LibrarySettings(file).status, 'refused');
        assert.throws(() => saveS3LibrarySettings(file, configuration, null), /explicit recovery/);
        assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
        fs.writeFileSync(file, Buffer.from([0xff, 0xfe, 0x00]));
        assert.equal(loadS3LibrarySettings(file).status, 'refused');
        fs.writeFileSync(file, Buffer.alloc(MAX_BYTES + 1));
        assert.equal(loadS3LibrarySettings(file).status, 'refused');
        console.log('Malformed, invalid UTF-8 and oversized settings refuse without reset: PASS');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
    console.log('S3-F10B2A persistent library settings: PASS (hardware NONE)');
}
if (require.main === module) {
    try { selfTest(); } catch (error) { console.error(error); process.exitCode = 1; }
}
