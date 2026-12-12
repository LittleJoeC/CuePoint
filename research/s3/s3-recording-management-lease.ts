import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { verifyS3ManagementFreshFile } from './s3-fresh-file-verification';

// R7D1: root-scoped cooperative management exclusion. The caller must own
// lifecycle quiescence and keep it until release. Existing dashboard/live
// writers are not yet participants; do not expose this as a management API.
// No automatic stale-lock breaking, timeout, retry, or cleanup of an uncertain
// write. Recovery and operation journaling are separate checkpoints.
export const S3_MANAGEMENT_LOCK_FILENAME = '.s3-management.lock';
const MAX_LOCK_BYTES = 4096;
const ROOT_LIMIT = 32768;
export type S3RecordingManagementLease = Readonly<{
    root: string;
    operationId: string;
    verify: () => void;
    // Caller must prove terminal settlement (or no mutation ever attempted).
    // No implicit release in finally after a potentially uncertain mutation.
    release: (assertSettled: () => void) => void;
}>;

// Windows-compatible single folder component, even on non-Windows test hosts.
// No silent normalization or trimming. Reserve the management namespace and
// flat telemetry-shaped names. Collision checks are a separate filesystem gate.
export function isS3ManagementFolderName(value: unknown): value is string {
    if (typeof value !== 'string' || value.length === 0 || value.length > 255 ||
        value !== value.trim() || value !== value.normalize('NFC') ||
        /[\x00-\x1f\x7f<>:"/\\|?*]/.test(value) || /[\uD800-\uDFFF]/u.test(value) ||
        value.endsWith('.') || /^\.s3-/i.test(value) || /^StageS3-.*\.jsonl$/i.test(value)) return false;
    const stem = value.split('.')[0].trimEnd();
    return !/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$|CLOCK\$)$/i.test(stem);
}

function rootStamp(root: string): string {
    const s = fs.lstatSync(root, {bigint:true});
    assert.ok(s.isDirectory() && !s.isSymbolicLink() &&
        path.relative(root, fs.realpathSync(root)) === '', 'management_root_unsafe');
    // Root directory contents change when our own lock/journal is created.
    return [s.dev,s.ino,s.mode].join(':');
}
function fileStamp(s: fs.BigIntStats): string {
    assert.ok(s.isFile() && !s.isSymbolicLink() && s.size > 0n &&
        s.size <= BigInt(MAX_LOCK_BYTES), 'management_lock_invalid');
    return [s.dev,s.ino,s.mode,s.size].join(':');
}
function lockNames(root: string): string[] {
    const names: string[] = [], d = fs.opendirSync(root);
    try {
        let count=0;
        for(let e=d.readSync();e!==null;e=d.readSync()) {
            assert.ok(++count<=ROOT_LIMIT,'management_root_entry_limit');
            if(e.name.normalize('NFC').toLowerCase()===S3_MANAGEMENT_LOCK_FILENAME)names.push(e.name);
        }
    }finally{d.closeSync();}
    return names;
}
function verifyExisting(file: string, expected: Buffer, revision: string): void {
    // Check the existing exact bytes and physical object, not cached timestamps.
    assert.equal(fileStamp(fs.lstatSync(file,{bigint:true})),revision,'management_lock_changed');
    const fd=fs.openSync(file,'r');
    try {
        assert.equal(fileStamp(fs.fstatSync(fd,{bigint:true})),revision,'management_lock_changed');
        const bytes=Buffer.alloc(expected.length);
        for(let pos=0;pos<bytes.length;) {
            const n=fs.readSync(fd,bytes,pos,bytes.length-pos,pos);
            assert.ok(n>0,'management_lock_incomplete');pos+=n;
        }
        assert.ok(bytes.equals(expected),'management_lock_bytes_changed');
        assert.equal(fileStamp(fs.fstatSync(fd,{bigint:true})),revision,'management_lock_changed');
        assert.equal(fileStamp(fs.lstatSync(file,{bigint:true})),revision,'management_lock_changed');
    }finally{fs.closeSync(fd);}
}

// Low-level primitive: no live/replay/repair operations call this yet. The
// callback must be synchronous and must establish the future owner's actual
// admission barrier, not just check a transient "idle" boolean.
export function acquireS3RecordingManagementLease(root: string,
    assertQuiescent: () => void): S3RecordingManagementLease {
    assert.ok(path.isAbsolute(root) && typeof assertQuiescent==='function','management_owner_required');
    root=path.resolve(root);
    const before=rootStamp(root),file=path.join(root,S3_MANAGEMENT_LOCK_FILENAME);
    const verifyRoot=()=>assert.equal(rootStamp(root),before,'management_root_changed');
    assertQuiescent();verifyRoot();
    assert.equal(lockNames(root).length,0,'management_lock_exists_or_unresolved');
    const operationId=randomUUID();
    const bytes=Buffer.from(JSON.stringify({format:'StageS3-recording-management-lock',version:1,
        operationId,createdUtc:new Date().toISOString()},null,2)+'\n');
    assertQuiescent();verifyRoot();
    // wx is the cross-process arbitration point; the preliminary listing is
    // not a lock. Any ambiguous creation/write/close outcome retains evidence.
    const fd=fs.openSync(file,'wx',0o600);
    let owned:fs.BigIntStats;
    try {
        owned=fs.fstatSync(fd,{bigint:true});
        fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);
    }finally{fs.closeSync(fd);}
    verifyRoot();
    const fresh=verifyS3ManagementFreshFile(file,bytes,MAX_LOCK_BYTES);
    assert.ok(fresh.dev===owned.dev&&fresh.ino===owned.ino&&fresh.mode===owned.mode,'management_lock_ownership_changed');
    const revision=fileStamp(fresh);
    return ownedLease(root,operationId,assertQuiescent,verifyRoot,file,bytes,revision);
}

function ownedLease(root:string,operationId:string,assertQuiescent:()=>void,verifyRoot:()=>void,
    file:string,bytes:Buffer,revision:string):S3RecordingManagementLease {
    let active=true;
    const verify=():void=>{
        assert.ok(active,'management_lease_inactive');
        try {
            assertQuiescent();verifyRoot();
            assert.deepEqual(lockNames(root),[S3_MANAGEMENT_LOCK_FILENAME],'management_lock_name_conflict');
            verifyExisting(file,bytes,revision);verifyRoot();
        }catch(error){active=false;throw error;}
    };
    verify();
    const release=(assertSettled:()=>void):void=>{
        assert.ok(typeof assertSettled==='function','management_settlement_required');
        verify();
        // A failed settlement check preserves the lock. No subsequent use of
        // this lease may authorize cleanup of an uncertain operation.
        try{assertSettled();verify();}catch(error){active=false;throw error;}
        active=false;
        fs.unlinkSync(file);
        // If removal or post-check is uncertain, propagate the failure. Do
        // not retry unlink or reacquire a lock as a substitute for recovery.
        verifyRoot();
        assert.equal(lockNames(root).length,0,'management_lock_release_uncertain');
    };
    return Object.freeze({root,operationId,verify,release});
}

// R7F2: explicit user-authorized adoption of existing evidence. The caller
// retains local lifecycle admission; remote process liveness is not required.
// Never automatically adopt a lock or infer consent from elapsed time.
export function adoptS3RecordingManagementLease(root:string,operationId:string,lockRevision:string,
    assertExclusiveRecovery:()=>void):S3RecordingManagementLease {
    assert.ok(path.isAbsolute(root)&&typeof assertExclusiveRecovery==='function','recovery_owner_required');
    assert.ok(operationId.length===36&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(operationId),'recovery_invalid_operation_id');
    assert.ok(lockRevision.length===64&&/^[a-f0-9]{64}$/.test(lockRevision),'recovery_invalid_lock_revision');
    root=path.resolve(root);assertExclusiveRecovery();
    const before=rootStamp(root),file=path.join(root,S3_MANAGEMENT_LOCK_FILENAME);
    const verifyRoot=()=>assert.equal(rootStamp(root),before,'management_root_changed');
    const checkOwner=()=>{
        assertExclusiveRecovery();verifyRoot();
        const st=fs.lstatSync(file,{bigint:true});
        assert.ok(st.nlink<=1n&&path.relative(file,fs.realpathSync(file))==='','recovery_lock_unsafe');
    };
    checkOwner();assert.deepEqual(lockNames(root),[S3_MANAGEMENT_LOCK_FILENAME],'management_lock_name_conflict');
    const st=fs.lstatSync(file,{bigint:true}),revision=fileStamp(st);
    const fd=fs.openSync(file,'r');let bytes:Buffer;
    try {
        assert.equal(fileStamp(fs.fstatSync(fd,{bigint:true})),revision,'management_lock_changed');
        bytes=Buffer.alloc(Number(st.size));
        for(let pos=0;pos<bytes.length;){const n=fs.readSync(fd,bytes,pos,bytes.length-pos,pos);assert.ok(n>0);pos+=n;}
        assert.equal(fileStamp(fs.fstatSync(fd,{bigint:true})),revision,'management_lock_changed');
        assert.equal(fileStamp(fs.lstatSync(file,{bigint:true})),revision,'management_lock_changed');
    }finally{fs.closeSync(fd);}
    const digest=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
    assert.equal(digest(JSON.stringify([revision,digest(bytes)])),lockRevision,'recovery_lock_revision_changed');
    const parsed=JSON.parse(bytes.toString('utf8'));
    assert.ok(parsed&&parsed.format==='StageS3-recording-management-lock'&&parsed.version===1&&parsed.operationId===operationId&&
        typeof parsed.createdUtc==='string'&&new Date(parsed.createdUtc).toISOString()===parsed.createdUtc,'recovery_invalid_lock');
    assert.ok(bytes.equals(Buffer.from(JSON.stringify({format:parsed.format,version:1,operationId,createdUtc:parsed.createdUtc},null,2)+'\n')),'recovery_invalid_lock');
    checkOwner();verifyExisting(file,bytes,revision);
    const lease=ownedLease(root,operationId,checkOwner,verifyRoot,file,bytes,revision);
    lease.verify();return lease;
}
