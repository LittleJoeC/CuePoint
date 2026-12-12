import * as fs from 'node:fs';
import * as path from 'node:path';
import { TextDecoder } from 'node:util';

// Local profile authority only. No recording, selected controller, library
// association or renderer input may supply the expected V1 identity.
export const S3_LEGACY_CONFIG_FILE = 'studio-legacy-compatibility.json';
export const S3_LEGACY_CONTEXT_ENV = 'S3_DESKTOP_LEGACY_CONTEXT';
const MAX_BYTES = 4096;
export type S3LegacyIdentity = Readonly<{ version: 1; deviceToken: string; sourceName: string }>;
export type S3LegacyCompatibility = Readonly<{
    status: 'configured'; identity: S3LegacyIdentity; root: string;
}> | Readonly<{ status: 'missing' | 'invalid'; reason: string }>;
const missing: S3LegacyCompatibility = Object.freeze({status:'missing', reason:'legacy_configuration_missing'});
const invalid: S3LegacyCompatibility = Object.freeze({status:'invalid', reason:'legacy_configuration_invalid'});

export function parseS3LegacyCompatibility(text: string): S3LegacyCompatibility {
    try {
        if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_BYTES) return invalid;
        const v = JSON.parse(text);
        if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).sort().join(',') !== 'deviceToken,sourceName,version') return invalid;
        // JSON.parse alone silently accepts duplicate keys. Only three top-level
        // scalar fields are permitted; count the JSON string keys before admission.
        const tokens = [...text.matchAll(/"(?:[^"\\]|\\.)*"|:/g)].map(m => m[0]);
        const keys = tokens.filter((_, i) => tokens[i + 1] === ':').map(token => JSON.parse(token));
        if (keys.length !== 3 || new Set(keys).size !== 3) return invalid;
        if (v.version !== 1 || typeof v.deviceToken !== 'string' ||
            !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v.deviceToken) ||
            v.deviceToken === '00000000-0000-0000-0000-000000000000') return invalid;
        if (typeof v.sourceName !== 'string' || !v.sourceName || v.sourceName.trim() !== v.sourceName || v.sourceName.length > 128 ||
            v.sourceName === '.' || v.sourceName === '..' || /[\/\\\x00-\x1f\x7f-\x9f\ud800-\udfff]/u.test(v.sourceName)) return invalid;
        const identity: S3LegacyIdentity = Object.freeze({version:1, deviceToken:v.deviceToken, sourceName:v.sourceName});
        return Object.freeze({status:'configured', identity, root:`net://${identity.deviceToken}/${identity.sourceName}/Engine Library/Music/`});
    } catch { return invalid; }
}

// Only the desktop launcher supplies its active profile directory. Explicit
// backend tests may supply a trusted disposable profile. Never search elsewhere.
export function readS3LegacyProfile(profile: string): S3LegacyCompatibility {
    if (!path.isAbsolute(profile)) return invalid;
    const file = path.join(profile, S3_LEGACY_CONFIG_FILE);
    let fd: number | undefined;
    try {
        let before: fs.Stats;
        try { before = fs.lstatSync(file); }
        catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? missing : invalid; }
        if (!before.isFile() || before.isSymbolicLink() || before.size < 1 || before.size > MAX_BYTES) return invalid;
        fd = fs.openSync(file, 'r');
        const start = fs.fstatSync(fd);
        if (!start.isFile() || start.dev !== before.dev || start.ino !== before.ino || start.size !== before.size || start.mtimeMs !== before.mtimeMs) return invalid;
        const bytes = Buffer.alloc(start.size);
        let offset = 0;
        while (offset < bytes.length) {
            const n = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
            if (n <= 0) return invalid;
            offset += n;
        }
        const end = fs.fstatSync(fd), named = fs.lstatSync(file);
        if (!named.isFile() || named.isSymbolicLink() || end.size !== start.size || end.mtimeMs !== start.mtimeMs ||
            end.ctimeMs !== start.ctimeMs || named.dev !== start.dev || named.ino !== start.ino || named.size !== start.size || named.mtimeMs !== start.mtimeMs || named.ctimeMs !== start.ctimeMs) return invalid;
        return parseS3LegacyCompatibility(new TextDecoder('utf-8', {fatal:true}).decode(bytes));
    } catch { return invalid; }
    finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* no profile writes */ } } }
}

// The trusted launcher strips inherited values and supplies only this snapshot.
// Worker threads inherit a copy of the backend environment, not a mutable file.
export function serializeS3LegacyContext(context: S3LegacyCompatibility): string | undefined {
    return context.status === 'configured' ? JSON.stringify(context.identity) : context.status === 'invalid' ? 'invalid' : undefined;
}
const snapshot = process.env[S3_LEGACY_CONTEXT_ENV];
export const S3_PROCESS_LEGACY_CONTEXT: S3LegacyCompatibility = snapshot === undefined ? missing : parseS3LegacyCompatibility(snapshot);

// Decoder subprocesses do not need the historical identity snapshot.
export function withoutS3LegacyContext(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const result = {...env};
    for (const key of Object.keys(result)) if (key.toUpperCase() === S3_LEGACY_CONTEXT_ENV) delete result[key];
    return result;
}

export function admitsS3LegacyPath(value: unknown, context: S3LegacyCompatibility): value is string {
    return context.status === 'configured' && typeof value === 'string' && value.length <= 2048 &&
        value.startsWith(context.root) && !/[\\\x00-\x1f\x7f]/.test(value) &&
        value.slice(context.root.length).split('/').every(s => s && s !== '.' && s !== '..');
}
