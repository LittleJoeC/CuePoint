import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { readS3ManagementJournal,readS3ArchivedManagementJournal,S3_MANAGEMENT_JOURNAL_DIRECTORY,S3_MANAGEMENT_HISTORY_DIRECTORY } from './s3-recording-management-journal';
import type { S3ManagementJournalRead } from './s3-recording-management-journal';
import { readS3RecordingSessionIdentity,parseS3RecordingSessionIdentity,S3_SESSION_IDENTITY_FILENAME,
    S3_SESSION_IDENTITY_MAX_BYTES } from './s3-recording-session-identity';
import { S3_MAX_TELEMETRY_BYTES } from './s3-recording-capacity';
import { isS3ArtworkOperationId,parseS3ArtworkOperationEvidence,hashS3ArtworkOperationRecord,S3_ARTWORK_OPERATION_FILES,
    S3_ARTWORK_OPERATION_PLAN_MAX_BYTES,S3_ARTWORK_OPERATION_RECORD_MAX_BYTES } from './s3-recording-artwork-operation-contract';
import type { S3ArtworkOperationEvidence } from './s3-recording-artwork-operation-contract';
import { isS3IdentityOperationId,parseS3IdentityOperationEvidence,hashS3IdentityOperationRecord,
    S3_IDENTITY_OPERATION_FILES,S3_IDENTITY_OPERATION_RECORD_MAX_BYTES } from './s3-recording-identity-operation-contract';
import type { S3IdentityOperationEvidence } from './s3-recording-identity-operation-contract';

// Version-aware read facade. The V1 implementation is the sole authority for
// V1 journal bytes, hashes and history. Existing rename callers stay on that
// interface; V2 and V3 are never interpreted as a rename. No writer is enabled here.
type V1=Extract<S3ManagementJournalRead,{status:'prepared'|'attempted'|'settled'}>;
export type S3VersionedManagementJournalRead=Readonly<{status:'available';version:1;journal:V1}>|
    Readonly<{status:'available';version:2;journal:S3ArtworkOperationEvidence;revision:string}>|
    Readonly<{status:'available';version:3;journal:S3IdentityOperationEvidence;revision:string}>|
    Readonly<{status:'missing'|'refused';reason:string}>;
const LIMIT=32768;
const absent=(status:'missing'|'refused',reason:string):S3VersionedManagementJournalRead=>Object.freeze({status,reason});
function directory(file:string):string{
    const s=fs.lstatSync(file,{bigint:true});assert.ok(s.isDirectory()&&!s.isSymbolicLink()&&path.relative(file,fs.realpathSync(file))==='','operation_journal_unsafe_directory');
    return [s.dev,s.ino,s.mode].join(':');
}
function names(file:string,limit:number):string[]{
    const result:string[]=[],d=fs.opendirSync(file);try{for(let e=d.readSync();e!==null;e=d.readSync()){
        assert.ok(result.length<limit,'operation_journal_entry_limit');result.push(e.name);
    }}finally{d.closeSync();}return result.sort();
}
function exact(parent:string,name:string):boolean{
    const key=(v:string)=>v.normalize('NFC').toLowerCase();const matched=names(parent,LIMIT).filter(n=>key(n)===key(name));
    assert.ok(matched.length===0||(matched.length===1&&matched[0]===name),'operation_journal_name_conflict');return matched.length===1;
}
function stamp(s:fs.BigIntStats,limit:number):string{
    assert.ok(s.isFile()&&!s.isSymbolicLink()&&s.nlink<=1n&&s.size>0n&&s.size<=BigInt(limit),'operation_journal_invalid_file');
    return [s.dev,s.ino,s.mode,s.nlink,s.size].join(':');
}
function read(file:string,limit:number):{bytes:Buffer;stamp:string}{
    const before=fs.lstatSync(file,{bigint:true}),identity=stamp(before,limit);
    assert.equal(path.relative(file,fs.realpathSync(file)),'','operation_journal_redirected');
    const fd=fs.openSync(file,'r');try{
        assert.equal(stamp(fs.fstatSync(fd,{bigint:true}),limit),identity,'operation_journal_changed');
        const bytes=Buffer.alloc(Number(before.size));for(let pos=0;pos<bytes.length;){const n=fs.readSync(fd,bytes,pos,bytes.length-pos,pos);assert.ok(n>0);pos+=n;}
        assert.equal(stamp(fs.fstatSync(fd,{bigint:true}),limit),identity,'operation_journal_changed');
        assert.equal(stamp(fs.lstatSync(file,{bigint:true}),limit),identity,'operation_journal_changed');
        return {bytes,stamp:identity};
    }finally{fs.closeSync(fd);}
}
const limitFor=(name:string)=>name==='plan.json'?S3_ARTWORK_OPERATION_PLAN_MAX_BYTES:S3_ARTWORK_OPERATION_RECORD_MAX_BYTES;
function readV2(base:string,id:string,archive:boolean):S3VersionedManagementJournalRead{
    if(!path.isAbsolute(base)||!isS3ArtworkOperationId(id))return absent('refused','operation_journal_invalid_selector');
    base=path.resolve(base);
    try{
        const baseBefore=directory(base),parentName=archive?S3_MANAGEMENT_HISTORY_DIRECTORY:S3_MANAGEMENT_JOURNAL_DIRECTORY;
        if(!exact(base,parentName))return absent('missing','operation_journal_directory_missing');
        const parent=path.join(base,parentName),parentBefore=directory(parent);
        if(!exact(parent,id))return absent('missing','operation_journal_missing');
        const dir=path.join(parent,id),before=directory(dir),all=names(dir,S3_ARTWORK_OPERATION_FILES.length);
        assert.ok(all.every(n=>(S3_ARTWORK_OPERATION_FILES as readonly string[]).includes(n)),'operation_journal_unknown_file');
        const bound=archive?readS3RecordingSessionIdentity(base):null;
        const files=new Map<string,Buffer>(),stamps=new Map<string,string>();
        for(const name of all){const r=read(path.join(dir,name),limitFor(name));files.set(name,r.bytes);stamps.set(name,r.stamp);}
        const journal=parseS3ArtworkOperationEvidence(id,files);
        if(archive){assert.ok(journal.status==='settled'&&bound?.status==='available','operation_journal_archive_incomplete');
            assert.deepEqual(journal.intent.identity,bound.identity,'operation_journal_archive_identity_mismatch');
            assert.deepEqual(readS3RecordingSessionIdentity(base),bound,'operation_journal_archive_identity_changed');}
        for(const [name,s] of stamps)assert.equal(stamp(fs.lstatSync(path.join(dir,name),{bigint:true}),limitFor(name)),s,'operation_journal_changed');
        assert.deepEqual(names(dir,S3_ARTWORK_OPERATION_FILES.length),all,'operation_journal_changed');
        assert.equal(directory(dir),before);assert.equal(directory(parent),parentBefore);assert.equal(directory(base),baseBefore);
        const revision=hashS3ArtworkOperationRecord(JSON.stringify([base,baseBefore,parentBefore,before,journal.contentSha256,[...stamps]]));
        return Object.freeze({status:'available',version:2,journal,revision});
    }catch{return absent('refused','operation_journal_v2_invalid_or_unreadable');}
}
// V3 archive admission uses original telemetry bytes, not a proposal as a
// persistent identity. This explicit archive read hashes only the selected
// recording; it is not part of ordinary recording discovery or replay ticks.
// Strict telemetry semantic validation remains a prerequisite of settlement.
function bindV3Archive(folder:string,journal:S3IdentityOperationEvidence):{revision:readonly unknown[];verify:()=>void}{
    assert.ok(journal.status==='settled'&&journal.settlement,'identity_journal_archive_incomplete');
    const proposed=journal.intent.proposedIdentity,binding=proposed.telemetry;
    assert.ok(exact(folder,binding.filename),'identity_journal_archive_telemetry_missing');
    const file=path.join(folder,binding.filename),before=fs.lstatSync(file,{bigint:true});
    const telemetryStamp=stamp(before,S3_MAX_TELEMETRY_BYTES);
    assert.equal(before.size,BigInt(binding.bytes),'identity_journal_archive_telemetry_length_changed');
    assert.equal(path.relative(file,fs.realpathSync(file)),'','identity_journal_archive_telemetry_redirected');
    const fd=fs.openSync(file,'r');
    try{
        assert.equal(stamp(fs.fstatSync(fd,{bigint:true}),S3_MAX_TELEMETRY_BYTES),telemetryStamp);
        const hash=createHash('sha256'),buffer=Buffer.alloc(Math.min(binding.bytes,1024*1024));
        for(let offset=0;offset<binding.bytes;){
            const n=fs.readSync(fd,buffer,0,Math.min(buffer.length,binding.bytes-offset),offset);
            assert.ok(n>0,'identity_journal_archive_telemetry_truncated');hash.update(buffer.subarray(0,n));offset+=n;
        }
        assert.equal(hash.digest('hex'),binding.sha256,'identity_journal_archive_telemetry_hash_changed');
        assert.equal(stamp(fs.fstatSync(fd,{bigint:true}),S3_MAX_TELEMETRY_BYTES),telemetryStamp);
    }finally{fs.closeSync(fd);}
    const identityFile=path.join(folder,S3_SESSION_IDENTITY_FILENAME);
    const hasIdentity=exact(folder,S3_SESSION_IDENTITY_FILENAME);
    const identity=hasIdentity?read(identityFile,S3_SESSION_IDENTITY_MAX_BYTES):null;
    if(journal.settlement.outcome==='completed'){
        assert.ok(identity&&identity.bytes.equals(Buffer.from(journal.intent.manifestUtf8,'utf8')),
            'identity_journal_archive_established_manifest_changed');
        assert.deepEqual(parseS3RecordingSessionIdentity(identity.bytes),proposed);
    }else if(identity){
        // A later successful establishment has a different UUID, with the
        // same original telemetry. It must not invalidate earlier history.
        // The failed proposal itself must never be treated as established.
        const current=parseS3RecordingSessionIdentity(identity.bytes);
        assert.deepEqual(current.telemetry,binding,'identity_journal_archive_later_binding_changed');
        assert.notEqual(current.sessionId,proposed.sessionId,'identity_journal_archive_failed_proposal_established');
    }
    const verify=()=>{
        assert.ok(exact(folder,binding.filename),'identity_journal_archive_telemetry_missing');
        assert.equal(path.relative(file,fs.realpathSync(file)),'');
        assert.equal(stamp(fs.lstatSync(file,{bigint:true}),S3_MAX_TELEMETRY_BYTES),telemetryStamp,'identity_journal_archive_telemetry_changed');
        assert.equal(exact(folder,S3_SESSION_IDENTITY_FILENAME),hasIdentity,'identity_journal_archive_manifest_presence_changed');
        if(identity){const again=read(identityFile,S3_SESSION_IDENTITY_MAX_BYTES);
            assert.ok(again.stamp===identity.stamp&&again.bytes.equals(identity.bytes),'identity_journal_archive_manifest_changed');}
    };
    verify();return {revision:[telemetryStamp,identity?[identity.stamp,hashS3IdentityOperationRecord(identity.bytes)]:null],verify};
}
function readV3(base:string,id:string,archive:boolean):S3VersionedManagementJournalRead{
    if(!path.isAbsolute(base)||!isS3IdentityOperationId(id))return absent('refused','operation_journal_invalid_selector');
    base=path.resolve(base);
    try{
        const baseBefore=directory(base),parentName=archive?S3_MANAGEMENT_HISTORY_DIRECTORY:S3_MANAGEMENT_JOURNAL_DIRECTORY;
        if(!exact(base,parentName))return absent('missing','operation_journal_directory_missing');
        const parent=path.join(base,parentName),parentBefore=directory(parent);
        if(!exact(parent,id))return absent('missing','operation_journal_missing');
        const dir=path.join(parent,id),before=directory(dir),all=names(dir,S3_IDENTITY_OPERATION_FILES.length);
        assert.ok(all.every(n=>(S3_IDENTITY_OPERATION_FILES as readonly string[]).includes(n)),'operation_journal_unknown_file');
        const files=new Map<string,Buffer>(),stamps=new Map<string,string>();
        for(const name of all){const r=read(path.join(dir,name),S3_IDENTITY_OPERATION_RECORD_MAX_BYTES);files.set(name,r.bytes);stamps.set(name,r.stamp);}
        const journal=parseS3IdentityOperationEvidence(id,files);
        const bound=archive?bindV3Archive(base,journal):null;
        for(const [name,s] of stamps)assert.equal(stamp(fs.lstatSync(path.join(dir,name),{bigint:true}),S3_IDENTITY_OPERATION_RECORD_MAX_BYTES),s,'operation_journal_changed');
        assert.deepEqual(names(dir,S3_IDENTITY_OPERATION_FILES.length),all,'operation_journal_changed');
        bound?.verify();
        assert.equal(directory(dir),before);assert.equal(directory(parent),parentBefore);assert.equal(directory(base),baseBefore);
        const revision=hashS3IdentityOperationRecord(JSON.stringify([base,baseBefore,parentBefore,before,journal.contentSha256,[...stamps],bound?.revision??null]));
        return Object.freeze({status:'available',version:3,journal,revision});
    }catch{return absent('refused','operation_journal_v3_invalid_or_unreadable');}
}
function dispatch(v1:S3ManagementJournalRead,base:string,id:string,archive:boolean):S3VersionedManagementJournalRead{
    if(v1.evidence)return Object.freeze({status:'available',version:1,journal:v1 as V1});
    if(v1.status==='missing')return absent('missing',v1.reason);
    // Only explicitly typed canonical records can pass the version-specific
    // parsers. V1 and V2 readers and revision/digest formulas are unchanged.
    const next=readV2(base,id,archive);
    if(next.status==='available')return next;
    const identity=readV3(base,id,archive);
    return identity.status==='available'?identity:absent('refused','operation_journal_invalid_or_unreadable');
}
export function readS3VersionedManagementJournal(root:string,operationId:string):S3VersionedManagementJournalRead{
    return dispatch(readS3ManagementJournal(root,operationId),root,operationId,false);
}
export function readS3VersionedArchivedManagementJournal(recordingDirectory:string,operationId:string):S3VersionedManagementJournalRead{
    return dispatch(readS3ArchivedManagementJournal(recordingDirectory,operationId),recordingDirectory,operationId,true);
}
