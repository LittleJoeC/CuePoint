import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadS3LibrarySettings, saveS3LibrarySettings } from './s3-library-settings';
import type { S3LibrarySettingsLoad } from './s3-library-settings';

// F10B2D: read-only configuration handoff. No database admission, track
// matching, file writes, network connection or synchronization authorization.
export const S3_DESKTOP_LIBRARY_SETTINGS = 'S3_DESKTOP_LIBRARY_SETTINGS';
export type S3DashboardLibrarySettings = S3LibrarySettingsLoad |
    Readonly<{ status: 'not-configured' }>;
export function readS3DashboardLibrarySettings(env: NodeJS.ProcessEnv = process.env): S3DashboardLibrarySettings {
    const file = env[S3_DESKTOP_LIBRARY_SETTINGS];
    if (file === undefined) return { status: 'not-configured' };
    if (!path.isAbsolute(file) || file.length > 4096 || /[\x00-\x1f\x7f]/.test(file))
        return { status: 'refused', reason: 'Invalid absolute library settings path' };
    return loadS3LibrarySettings(file);
}
// Called once during real dashboard startup, not by offline-only controls.
// Only counts/status are logged. This does NOT change the legacy catalogs.
export function reportS3DashboardLibrarySettings(): S3DashboardLibrarySettings {
    const result = readS3DashboardLibrarySettings();
    if (result.status === 'ready') {
        console.log(`F10B2D library settings: ready; local folders=${result.settings.localLibraries.length}; saved associations=${result.settings.associations.length}; handoff only`);
    } else if (result.status === 'missing') {
        console.log('F10B2D library settings: missing; no saved libraries; handoff only');
    } else if (result.status === 'refused') {
        console.warn(`F10B2D library settings: refused; ${result.reason}; handoff only`);
    }
    return result;
}

function selfTest(): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3-dashboard-library-settings-'));
    const file = path.join(dir, 'Studio settings', 'studio-libraries.json');
    const env = { [S3_DESKTOP_LIBRARY_SETTINGS]: file };
    try {
        assert.equal(readS3DashboardLibrarySettings({}).status, 'not-configured');
        for (const invalid of ['', 'relative.json', file + '\0']) {
            assert.equal(readS3DashboardLibrarySettings({ [S3_DESKTOP_LIBRARY_SETTINGS]: invalid }).status, 'refused');
        }
        const missing = readS3DashboardLibrarySettings(env);
        assert.ok(missing.status === 'missing' && missing.settings.localLibraries.length === 0);
        assert.equal(fs.existsSync(file), false);
        console.log('Absent, invalid and missing configuration paths: PASS');
        const id = randomUUID(), other = randomUUID();
        const folder = path.join(dir, 'Offline backup');
        const association = {
            deviceToken: randomUUID(), sourceName: 'A (SD)', remoteInformationUuid: randomUUID(),
            localConfigurationId: id, localInformationUuid: randomUUID(),
            localDatabasePath: path.join(folder, 'Engine Library', 'Database2', 'm.db')
        };
        const initial = saveS3LibrarySettings(file, {
            version: 1, localLibraries: [{ configurationId: id, selectedFolder: folder }], associations: [association]
        }, null);
        const bytes = fs.readFileSync(file);
        assert.deepEqual(readS3DashboardLibrarySettings(env), initial);
        assert.deepEqual(fs.readFileSync(file), bytes);
        assert.equal(fs.existsSync(folder), false);
        const next = saveS3LibrarySettings(file, {
            ...initial.settings, localLibraries: [...initial.settings.localLibraries,
                { configurationId: other, selectedFolder: path.join(dir, 'Other backup') }]
        }, initial.revision);
        assert.deepEqual(readS3DashboardLibrarySettings(env), next);
        console.log('Read-only handoff, unavailable folders and fresh saved revision: PASS');
        fs.writeFileSync(file, '{broken');
        assert.equal(readS3DashboardLibrarySettings(env).status, 'refused');
        assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
        console.log('Corrupt configuration refused without reset: PASS');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    console.log('S3-F10B2D dashboard library settings handoff: PASS (hardware NONE)');
}
if (require.main === module) {
    try { selfTest(); } catch (error) { console.error(error); process.exitCode = 1; }
}
