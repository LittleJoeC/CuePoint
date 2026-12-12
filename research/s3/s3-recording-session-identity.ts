import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { scanS3ReplayRecording } from './s3-streaming-replay-reader';
import { telemetryIdentity } from './s3-recording-sync-contract';
import { S3_MAX_TELEMETRY_BYTES, isS3TelemetrySizeSupported } from './s3-recording-capacity';
import { verifyS3ManagementFreshFile } from './s3-fresh-file-verification';

// R7C1: an immutable identity is not a path, a calibration, a repair receipt,
// or a playback grant. Catalog admission and cross-session conflicts are R7C2.
// No discovery-time writes. Full verification is explicit worker-side work.
export const S3_SESSION_IDENTITY_FILENAME = 'session.json';
export const S3_SESSION_IDENTITY_MAX_BYTES = 4096;
const FORMAT = 'StageS3-recording-session' as const;
const NAME = /^StageS3-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{6}\.jsonl$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
export type S3RecordingSessionIdentity = Readonly<{
    format: typeof FORMAT; version: 1; sessionId: string; createdUtc: string;
    telemetry: Readonly<{ filename: string; bytes: number; sha256: string }>;
}>;
export type S3SessionIdentityRead = Readonly<{
    status: 'available'; reason: null; identity: S3RecordingSessionIdentity;
}> | Readonly<{ status: 'missing' | 'refused'; reason: string; identity: null }>;
type Obj = Record<string, unknown>;
function exact(value: unknown, keys: readonly string[]): Obj {
    assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value));
    const obj = value as Obj;
    assert.ok(Object.keys(obj).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(obj, k)));
    return obj;
}
export function isS3GroupedTelemetryFilename(value: unknown): value is string {
    return typeof value === 'string' && NAME.test(value) && !/[\r\n]/.test(value);
}
function validate(value: unknown): S3RecordingSessionIdentity {
    const o = exact(value, ['format','version','sessionId','createdUtc','telemetry']);
    assert.equal(o.format, FORMAT); assert.equal(o.version, 1);
    assert.ok(typeof o.sessionId === 'string' && UUID.test(o.sessionId) && o.sessionId.length === 36);
    assert.ok(typeof o.createdUtc === 'string' && UTC.test(o.createdUtc) && new Date(o.createdUtc).toISOString() === o.createdUtc);
    const t = exact(o.telemetry, ['filename','bytes','sha256']);
    assert.ok(isS3GroupedTelemetryFilename(t.filename));
    assert.ok(typeof t.bytes === 'number' && Number.isSafeInteger(t.bytes) && t.bytes > 0 && t.bytes <= S3_MAX_TELEMETRY_BYTES);
    assert.ok(typeof t.sha256 === 'string' && t.sha256.length === 64 && HASH.test(t.sha256));
    return Object.freeze({format:FORMAT, version:1, sessionId:o.sessionId as string, createdUtc:o.createdUtc as string,
        telemetry:Object.freeze({filename:t.filename as string, bytes:t.bytes as number, sha256:t.sha256 as string})});
}
export function parseS3RecordingSessionIdentity(bytes: Buffer): S3RecordingSessionIdentity {
    assert.ok(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= S3_SESSION_IDENTITY_MAX_BYTES);
    const text = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(bytes);
    const value: unknown = JSON.parse(text);
    // JSON.parse alone silently accepts duplicate keys. All permitted key
    // names are distinct even across the two objects. Inspect complete JSON
    // string tokens (including escapes), not substrings of string values.
    const seen = new Set<string>();
    for (const m of text.matchAll(/"(?:[^"\\]|\\.)*"/g)) {
        if (!/^\s*:/.test(text.slice(m.index! + m[0].length))) continue;
        const key = JSON.parse(m[0]) as string;
        assert.ok(!seen.has(key), 'duplicate_identity_field'); seen.add(key);
    }
    return validate(value);
}
function absent(status: 'missing'|'refused', reason: string): S3SessionIdentityRead {
    return Object.freeze({status,reason,identity:null});
}
function available(identity: S3RecordingSessionIdentity): S3SessionIdentityRead {
    return Object.freeze({status:'available',reason:null,identity});
}
function missing(e: unknown): boolean { return (e as NodeJS.ErrnoException)?.code === 'ENOENT'; }
function directoryStamp(dir: string): string {
    const s = fs.lstatSync(dir,{bigint:true});
    assert.ok(s.isDirectory() && !s.isSymbolicLink(), 'invalid_session_directory');
    return [s.dev,s.ino,s.mode].join(':');
}
function fileStamp(s: fs.BigIntStats): string {
    assert.ok(s.isFile() && !s.isSymbolicLink() && s.size > 0n, 'invalid_identity_or_telemetry_file');
    return [s.dev,s.ino,s.mode,s.size].join(':');
}
function stamp(file: string): string { return fileStamp(fs.lstatSync(file,{bigint:true})); }
function load(directory: string): { identity: S3RecordingSessionIdentity; stamp: string; bytes: Buffer } | null {
    const dirBefore = directoryStamp(directory), file = path.join(directory,S3_SESSION_IDENTITY_FILENAME);
    let s: fs.BigIntStats;
    try { s=fs.lstatSync(file,{bigint:true}); }
    catch(e) { if(missing(e)) { assert.equal(directoryStamp(directory),dirBefore); return null; } throw e; }
    const before = fileStamp(s);
    assert.ok(s.size <= BigInt(S3_SESSION_IDENTITY_MAX_BYTES), 'identity_size_limit');
    const fd=fs.openSync(file,'r');
    try {
        assert.equal(fileStamp(fs.fstatSync(fd,{bigint:true})),before);
        const bytes=Buffer.alloc(Number(s.size));
        for(let pos=0;pos<bytes.length;) {
            const n=fs.readSync(fd,bytes,pos,bytes.length-pos,pos); assert.ok(n>0); pos+=n;
        }
        assert.equal(fileStamp(fs.fstatSync(fd,{bigint:true})),before);
        assert.equal(stamp(file),before); assert.equal(directoryStamp(directory),dirBefore);
        return {identity:parseS3RecordingSessionIdentity(bytes),stamp:before,bytes};
    }finally{fs.closeSync(fd);}
}
// Lightweight: "available" means only the manifest itself was admitted.
// Do not hash or even follow its telemetry name here. The resolver must
// retain identities for conflict detection even if their telemetry is absent.
export function readS3RecordingSessionIdentity(directory: string): S3SessionIdentityRead {
    try {
        assert.ok(path.isAbsolute(directory));
        const read=load(path.resolve(directory));
        return read ? available(read.identity) : absent('missing','identity_manifest_missing');
    }catch{return absent('refused','identity_manifest_invalid_or_unreadable');}
}
function context(root: string,directory: string) {
    assert.ok(path.isAbsolute(root)&&path.isAbsolute(directory),'absolute_paths_required');
    root=path.resolve(root);directory=path.resolve(directory);
    assert.equal(path.dirname(directory),root,'invalid_session_path');
    const capture=()=>[directoryStamp(root),directoryStamp(directory)].join('|');
    const before=capture();
    return {directory,verify:()=>assert.equal(capture(),before,'session_directory_changed')};
}
function verifyTelemetry(file:string) {
    const before=stamp(file);
    assert.ok(isS3TelemetrySizeSupported(fs.lstatSync(file,{bigint:true}).size));
    // Preserve both strict replay UTF-8/JSON validation and the established
    // completed/interrupted calibration admission. Both must describe the
    // same immutable bytes. No malformed-tail repair or finish synthesis.
    const scan=scanS3ReplayRecording(file),strict=telemetryIdentity(file);
    assert.equal(strict.sha256,scan.sha256);assert.equal(strict.bytes,scan.fileBytes);
    assert.equal(strict.events,scan.eventCount);assert.equal(strict.durationNs,scan.durationNs.toString());
    assert.equal(strict.completion!=='interrupted',scan.hasFinalFinishMarker);
    assert.equal(strict.filename,path.basename(file));assert.equal(stamp(file),before);
    return {binding:Object.freeze({filename:strict.filename,bytes:strict.bytes,sha256:strict.sha256}),
        verify:()=>assert.equal(stamp(file),before,'telemetry_changed')};
}
// Explicit full verification. The directory can have an editable name, but
// telemetry is always a validated inner basename; no arbitrary stored paths.
export function verifyS3RecordingSessionIdentity(root:string,directory:string): S3SessionIdentityRead {
    try {
        const c=context(root,directory),read=load(c.directory);
        if(!read){c.verify();return absent('missing','identity_manifest_missing');}
        const t=verifyTelemetry(path.join(c.directory,read.identity.telemetry.filename));
        assert.deepEqual(t.binding,read.identity.telemetry,'identity_telemetry_binding_changed');
        const again=load(c.directory);
        assert.ok(again&&again.stamp===read.stamp&&again.bytes.equals(read.bytes),'identity_manifest_changed');
        t.verify();c.verify();return available(read.identity);
    }catch{return absent('refused','identity_binding_or_validation_failed');}
}
// Low-level establishment primitive, NOT a management entry point. The future
// owner must enforce inactivity, root-wide duplicate admission and exclusive
// management coordination. A mandatory caller guard is checked at boundaries;
// the exclusive file create additionally prevents two identities for one path.
// Never call from catalog discovery. No public UI/HTTP/CLI writer in R7C1.
// Protected V3 callers journal the immutable proposal and durable attempt in
// beforeCreate. Legacy low-level fixture callers retain their existing API.
// The hook cannot substitute a UUID or change the frozen manifest.
export function establishS3RecordingSessionIdentity(root:string,recording:string,assertExclusive:()=>void,
    beforeCreate?:(proposal:S3RecordingSessionIdentity)=>void): S3RecordingSessionIdentity {
    assert.ok(path.isAbsolute(recording)&&typeof assertExclusive==='function','exclusive_owner_required');
    recording=path.resolve(recording);
    const c=context(root,path.dirname(recording)),name=path.basename(recording);
    assert.ok(isS3GroupedTelemetryFilename(name)&&name===path.basename(c.directory)+'.jsonl','legacy_grouped_session_required');
    assertExclusive();c.verify();
    assert.equal(readS3RecordingSessionIdentity(c.directory).status,'missing','identity_already_present_or_invalid');
    const t=verifyTelemetry(recording);
    const identity=validate({format:FORMAT,version:1,sessionId:randomUUID(),createdUtc:new Date().toISOString(),telemetry:t.binding});
    const bytes=Buffer.from(JSON.stringify(identity,null,2)+'\n'),file=path.join(c.directory,S3_SESSION_IDENTITY_FILENAME);
    beforeCreate?.(identity);
    assertExclusive();c.verify();t.verify();
    const fd=fs.openSync(file,'wx',0o600);
    try {
        const owned=fs.fstatSync(fd,{bigint:true});
        fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);
        const verified=verifyS3ManagementFreshFile(file,bytes,S3_SESSION_IDENTITY_MAX_BYTES);
        assert.ok(verified.dev===owned.dev&&verified.ino===owned.ino,'identity_write_ownership_changed');
        assert.equal(fileStamp(verified),fileStamp(fs.fstatSync(fd,{bigint:true})),'identity_write_handle_changed');
        assertExclusive();c.verify();t.verify();
        assert.equal(stamp(file),fileStamp(verified),'identity_write_path_changed');
    }finally{fs.closeSync(fd);}
    // An uncertain or partial write is preserved for explicit recovery. Do
    // not remove, overwrite, retry, or manufacture a replacement identity.
    return identity;
}
