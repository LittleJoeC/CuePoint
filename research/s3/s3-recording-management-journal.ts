import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { isS3ManagementFolderName } from './s3-recording-management-lease';
import type { S3RecordingManagementLease } from './s3-recording-management-lease';
import { parseS3RecordingSessionIdentity, readS3RecordingSessionIdentity } from './s3-recording-session-identity';
import type { S3RecordingSessionIdentity } from './s3-recording-session-identity';
import { verifyS3ManagementFreshFile } from './s3-fresh-file-verification';

// R7D2: immutable, root-local operation evidence, not a rename or recovery
// authority. The future owner must establish source integrity, inventory
// digest, lifecycle exclusion and actual settlement before calling writers.
// R7D3A: only settled temporary records may be removed after portable
// archive verification. No overwrite, auto-retry or stale-lock adoption.
export const S3_MANAGEMENT_JOURNAL_DIRECTORY = '.s3-management-journal';
export const S3_MANAGEMENT_HISTORY_DIRECTORY = 'Repair History';
const MAX_BYTES = 16384;
const ROOT_LIMIT = 32768;
const JOURNAL_LIMIT = 32768;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const FORMAT = 'StageS3-recording-management-journal' as const;
const FILES = ['intent.json','attempt.json','settlement.json'] as const;
type Outcome = 'not_attempted' | 'completed' | 'not_moved';
type Header = Readonly<{format: typeof FORMAT; version: 1; operationId: string; recordedUtc: string}>;
export type S3RenameIntent = Header & Readonly<{phase:'intent'; kind:'rename'; sourceFolder:string; destinationFolder:string;
    identity:S3RecordingSessionIdentity; sourceDirectoryIdentity:string; inventorySha256:string}>;
export type S3RenameAttempt = Header & Readonly<{phase:'attempt'; intentSha256:string}>;
export type S3RenameSettlement = Header & Readonly<{phase:'settlement'; intentSha256:string; attemptSha256:string|null; outcome:Outcome}>;
type Evidence = Readonly<{intent:S3RenameIntent; attempt:S3RenameAttempt|null; settlement:S3RenameSettlement|null; revision:string; contentSha256:string}>;
export type S3ManagementJournalRead = Readonly<{status:'prepared'|'attempted'|'settled'; reason:null; evidence:Evidence}> |
    Readonly<{status:'missing'|'refused'; reason:string; evidence:null}>;
function digest(bytes:Buffer|string):string{return createHash('sha256').update(bytes).digest('hex');}
function encode(value:unknown):Buffer{return Buffer.from(JSON.stringify(value,null,2)+'\n','utf8');}
function key(s:string):string{return s.normalize('NFC').toLowerCase();}
function uuid(v:unknown):v is string{return typeof v==='string'&&v.length===36&&UUID.test(v);}
function hash(v:unknown):v is string{return typeof v==='string'&&v.length===64&&HASH.test(v);}
function utc(v:unknown):v is string{return typeof v==='string'&&UTC.test(v)&&new Date(v).toISOString()===v;}
function object(v:unknown):Record<string,unknown>{assert.ok(v!==null&&typeof v==='object'&&!Array.isArray(v));return v as Record<string,unknown>;}
function head(v:Record<string,unknown>,id:string):Header{
    assert.equal(v.format,FORMAT);assert.equal(v.version,1);assert.equal(v.operationId,id);assert.ok(uuid(id)&&utc(v.recordedUtc));
    return {format:FORMAT,version:1,operationId:id,recordedUtc:v.recordedUtc};
}
function newHead(id:string):Header{return head({format:FORMAT,version:1,operationId:id,recordedUtc:new Date().toISOString()},id);}
function parseIntent(v:unknown,id:string):S3RenameIntent{
    const o=object(v),h=head(o,id);assert.equal(o.phase,'intent');assert.equal(o.kind,'rename');
    assert.ok(isS3ManagementFolderName(o.sourceFolder)&&isS3ManagementFolderName(o.destinationFolder)&&key(o.sourceFolder)!==key(o.destinationFolder),'invalid_rename_names');
    assert.ok(typeof o.sourceDirectoryIdentity==='string'&&/^(?:0|[1-9]\d{0,39}):(?:0|-?[1-9]\d{0,39}):(?:0|[1-9]\d{0,39})$/.test(o.sourceDirectoryIdentity)&&!/[\r\n]/.test(o.sourceDirectoryIdentity));
    assert.ok(hash(o.inventorySha256));
    const identity=parseS3RecordingSessionIdentity(encode(o.identity));
    return Object.freeze({...h,phase:'intent',kind:'rename',sourceFolder:o.sourceFolder,destinationFolder:o.destinationFolder,
        identity,sourceDirectoryIdentity:o.sourceDirectoryIdentity,inventorySha256:o.inventorySha256});
}
function parseAttempt(v:unknown,id:string,intentHash:string):S3RenameAttempt{
    const o=object(v),h=head(o,id);assert.equal(o.phase,'attempt');assert.equal(o.intentSha256,intentHash);
    return Object.freeze({...h,phase:'attempt',intentSha256:intentHash});
}
function parseSettlement(v:unknown,id:string,intentHash:string,attemptHash:string|null):S3RenameSettlement{
    const o=object(v),h=head(o,id);assert.equal(o.phase,'settlement');assert.equal(o.intentSha256,intentHash);assert.equal(o.attemptSha256,attemptHash);
    assert.ok(attemptHash===null?o.outcome==='not_attempted':o.outcome==='completed'||o.outcome==='not_moved','invalid_settlement_transition');
    return Object.freeze({...h,phase:'settlement',intentSha256:intentHash,attemptSha256:attemptHash,outcome:o.outcome as Outcome});
}
function missing(e:unknown):boolean{return (e as NodeJS.ErrnoException)?.code==='ENOENT';}
function stat(p:string):fs.BigIntStats|null{try{return fs.lstatSync(p,{bigint:true});}catch(e){if(missing(e))return null;throw e;}}
function directory(p:string,_stableContents=false):string{
    const s=stat(p);assert.ok(s&&s.isDirectory()&&!s.isSymbolicLink()&&path.relative(p,fs.realpathSync(p))==='','unsafe_journal_directory');
    return [s.dev,s.ino,s.mode].join(':');
}
function names(p:string,limit:number):string[]{
    const entries:string[]=[],d=fs.opendirSync(p);
    try{for(let e=d.readSync();e!==null;e=d.readSync()){assert.ok(entries.length<limit,'journal_entry_limit');entries.push(e.name);}}
    finally{d.closeSync();}return entries;
}
function exactChild(parent:string,name:string,limit:number):boolean{
    const matches=names(parent,limit).filter(n=>key(n)===key(name));
    assert.ok(matches.length===0||(matches.length===1&&matches[0]===name),'journal_name_conflict');
    return matches.length===1;
}
function fileStamp(s:fs.BigIntStats):string{
    assert.ok(s.isFile()&&!s.isSymbolicLink()&&s.size>0n&&s.size<=BigInt(MAX_BYTES),'invalid_journal_file');
    return [s.dev,s.ino,s.mode,s.size].join(':');
}
function readFile<T>(p:string,parse:(v:unknown)=>T):{value:T;sha256:string;stamp:string}{
    const s=fs.lstatSync(p,{bigint:true}),before=fileStamp(s);
    assert.equal(path.relative(p,fs.realpathSync(p)),'','journal_file_redirected');
    const fd=fs.openSync(p,'r');let bytes:Buffer;
    try{
        assert.equal(fileStamp(fs.fstatSync(fd,{bigint:true})),before,'journal_changed');
        bytes=Buffer.alloc(Number(s.size));
        for(let pos=0;pos<bytes.length;){const n=fs.readSync(fd,bytes,pos,bytes.length-pos,pos);assert.ok(n>0);pos+=n;}
        assert.equal(fileStamp(fs.fstatSync(fd,{bigint:true})),before,'journal_changed');
        assert.equal(fileStamp(fs.lstatSync(p,{bigint:true})),before,'journal_changed');
    }finally{fs.closeSync(fd);}
    const value=parse(JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)) as unknown);
    // Canonical exact bytes are part of this NEW journal format: duplicate
    // fields, unknown fields, noncanonical encodings and trailing data refuse.
    assert.ok(bytes.equals(encode(value)),'journal_noncanonical');
    return {value,sha256:digest(bytes),stamp:before};
}
function fail(status:'missing'|'refused',reason:string):S3ManagementJournalRead{return Object.freeze({status,reason,evidence:null});}
// Shared exact-byte parser for temporary and portable operation records.
// The revision includes filesystem stamps; contentSha256 deliberately does not.
function readEvidence(dir:string,operationId:string):S3ManagementJournalRead {
    const before=directory(dir,true),entries=names(dir,FILES.length);
    assert.ok(entries.includes('intent.json')&&entries.every(n=>(FILES as readonly string[]).includes(n)),'journal_incomplete_or_unknown_files');
    const intent=readFile(path.join(dir,'intent.json'),v=>parseIntent(v,operationId));
    const attempt=entries.includes('attempt.json')?readFile(path.join(dir,'attempt.json'),v=>parseAttempt(v,operationId,intent.sha256)):null;
    const settlement=entries.includes('settlement.json')?readFile(path.join(dir,'settlement.json'),v=>parseSettlement(v,operationId,intent.sha256,attempt?.sha256??null)):null;
    for(const [name,value] of [['intent.json',intent],['attempt.json',attempt],['settlement.json',settlement]] as const){
        if(value)assert.equal(fileStamp(fs.lstatSync(path.join(dir,name),{bigint:true})),value.stamp,'journal_changed');
    }
    assert.deepEqual(names(dir,FILES.length).sort(),entries.slice().sort(),'journal_changed');
    assert.equal(directory(dir,true),before,'journal_changed');
    const revision=digest(JSON.stringify([before,intent.sha256,intent.stamp,attempt?.sha256,attempt?.stamp,settlement?.sha256,settlement?.stamp]));
    const contentSha256=digest(JSON.stringify([intent.sha256,attempt?.sha256??null,settlement?.sha256??null]));
    return Object.freeze({status:settlement?'settled':attempt?'attempted':'prepared',reason:null,
        evidence:Object.freeze({intent:intent.value,attempt:attempt?.value??null,settlement:settlement?.value??null,revision,contentSha256})});
}
// Inspection never creates directories or files, and never reads telemetry.
export function readS3ManagementJournal(root:string,operationId:string):S3ManagementJournalRead{
    if(!path.isAbsolute(root)||!uuid(operationId))return fail('refused','invalid_journal_selector');
    root=path.resolve(root);
    try{
        const rootBefore=directory(root),parent=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY);
        if(!exactChild(root,S3_MANAGEMENT_JOURNAL_DIRECTORY,ROOT_LIMIT))return fail('missing','journal_directory_missing');
        const parentBefore=directory(parent);
        if(!exactChild(parent,operationId,JOURNAL_LIMIT))return fail('missing','operation_journal_missing');
        const result=readEvidence(path.join(parent,operationId),operationId);
        assert.equal(directory(parent),parentBefore,'journal_changed');assert.equal(directory(root),rootBefore,'journal_changed');
        return result;
    }catch{return fail('refused','journal_invalid_or_unreadable');}
}
function owner(root:string,lease:S3RecordingManagementLease):string{
    assert.ok(path.isAbsolute(root)&&lease&&uuid(lease.operationId),'management_owner_required');
    root=path.resolve(root);assert.equal(root,lease.root,'management_lease_root_mismatch');lease.verify();return root;
}
function operationDir(root:string,id:string):string{return path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY,id);}
function writeNew(file:string,value:unknown,lease:S3RecordingManagementLease):void{
    const bytes=encode(value);assert.ok(bytes.length>0&&bytes.length<=MAX_BYTES);lease.verify();
    const dir=path.dirname(file),before=directory(dir),fd=fs.openSync(file,'wx',0o600);let owned:fs.BigIntStats;
    try{owned=fs.fstatSync(fd,{bigint:true});fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    const fresh=verifyS3ManagementFreshFile(file,bytes,MAX_BYTES);
    assert.ok(fresh.dev===owned.dev&&fresh.ino===owned.ino&&fresh.mode===owned.mode,'journal_write_ownership_changed');
    assert.equal(directory(dir),before,'journal_directory_changed');lease.verify();
}
function expected(root:string,lease:S3RecordingManagementLease,revision:string):Evidence{
    const r=readS3ManagementJournal(root,lease.operationId);assert.ok(r.evidence&&r.evidence.revision===revision,'journal_revision_changed');return r.evidence;
}
function after(root:string,lease:S3RecordingManagementLease,status:'prepared'|'attempted'|'settled'):Evidence{
    lease.verify();const r=readS3ManagementJournal(root,lease.operationId);assert.ok(r.status===status&&r.evidence,'journal_write_unverified');lease.verify();return r.evidence;
}
// Caller supplies an independently verified full inventory digest. The
// journal records it; it does not compute or attest to the inventory itself.
export function prepareS3RenameJournal(root:string,lease:S3RecordingManagementLease,sourceFolder:string,destinationFolder:string,
    identity:S3RecordingSessionIdentity,inventorySha256:string):Evidence{
    root=owner(root,lease);assert.ok(isS3ManagementFolderName(sourceFolder)&&isS3ManagementFolderName(destinationFolder)&&key(sourceFolder)!==key(destinationFolder),'invalid_rename_names');
    assert.ok(exactChild(root,sourceFolder,ROOT_LIMIT),'source_folder_missing');
    assert.ok(!exactChild(root,destinationFolder,ROOT_LIMIT),'destination_exists');
    const source=path.join(root,sourceFolder),sourceDirectoryIdentity=directory(source);
    const bound=readS3RecordingSessionIdentity(source);assert.ok(bound.status==='available','identity_not_available');assert.deepEqual(bound.identity,identity);
    const value=parseIntent({...newHead(lease.operationId),phase:'intent',kind:'rename',sourceFolder,destinationFolder,identity,sourceDirectoryIdentity,inventorySha256},lease.operationId);
    const parent=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY);
    lease.verify();if(!exactChild(root,S3_MANAGEMENT_JOURNAL_DIRECTORY,ROOT_LIMIT))fs.mkdirSync(parent);
    directory(parent);assert.ok(exactChild(root,S3_MANAGEMENT_JOURNAL_DIRECTORY,ROOT_LIMIT));
    assert.ok(!exactChild(parent,lease.operationId,JOURNAL_LIMIT),'journal_already_exists');
    lease.verify();const dir=operationDir(root,lease.operationId);fs.mkdirSync(dir);
    writeNew(path.join(dir,'intent.json'),value,lease);
    const result=after(root,lease,'prepared');assert.deepEqual(result.intent,value);return result;
}
// The caller must write this marker BEFORE its single mutation attempt.
export function markS3RenameAttempt(root:string,lease:S3RecordingManagementLease,revision:string):Evidence{
    root=owner(root,lease);const old=expected(root,lease,revision);assert.ok(!old.attempt&&!old.settlement,'invalid_attempt_transition');
    const value=parseAttempt({...newHead(lease.operationId),phase:'attempt',intentSha256:digest(encode(old.intent))},lease.operationId,digest(encode(old.intent)));
    writeNew(path.join(operationDir(root,lease.operationId),'attempt.json'),value,lease);
    const result=after(root,lease,'attempted');assert.deepEqual(result.intent,old.intent);assert.deepEqual(result.attempt,value);return result;
}
// A callback must verify the claimed actual outcome. Merely observing a
// thrown rename call is NOT proof of not_moved. No default proof or cleanup.
export function settleS3RenameJournal(root:string,lease:S3RecordingManagementLease,revision:string,outcome:Outcome,assertOutcome:()=>void):Evidence{
    root=owner(root,lease);assert.ok(typeof assertOutcome==='function','settlement_proof_required');
    const old=expected(root,lease,revision);assert.ok(!old.settlement,'journal_already_settled');
    const ih=digest(encode(old.intent)),ah=old.attempt?digest(encode(old.attempt)):null;
    const value=parseSettlement({...newHead(lease.operationId),phase:'settlement',intentSha256:ih,attemptSha256:ah,outcome},lease.operationId,ih,ah);
    assertOutcome();lease.verify();expected(root,lease,revision);
    writeNew(path.join(operationDir(root,lease.operationId),'settlement.json'),value,lease);
    const result=after(root,lease,'settled');assert.deepEqual(result.intent,old.intent);assert.deepEqual(result.attempt,old.attempt);assert.deepEqual(result.settlement,value);return result;
}

// R7D3A: portable settled history. A copied recording may live at a new root
// or under another folder name; historical paths/IDs are evidence, not locators.
export function readS3ArchivedManagementJournal(recordingDirectory:string,operationId:string):S3ManagementJournalRead {
    if(!path.isAbsolute(recordingDirectory)||!uuid(operationId))return fail('refused','invalid_archive_selector');
    const folder=path.resolve(recordingDirectory);
    try {
        const before=directory(folder),bound=readS3RecordingSessionIdentity(folder);
        assert.ok(bound.status==='available','archive_identity_unavailable');
        const parent=path.join(folder,S3_MANAGEMENT_HISTORY_DIRECTORY);
        if(!exactChild(folder,S3_MANAGEMENT_HISTORY_DIRECTORY,4096))return fail('missing','archive_directory_missing');
        const parentBefore=directory(parent);
        if(!exactChild(parent,operationId,JOURNAL_LIMIT))return fail('missing','archive_operation_missing');
        const result=readEvidence(path.join(parent,operationId),operationId);
        assert.ok(result.status==='settled'&&result.evidence,'archive_not_settled');
        assert.deepEqual(result.evidence.intent.identity,bound.identity,'archive_identity_mismatch');
        const again=readS3RecordingSessionIdentity(folder);
        assert.deepEqual(again,bound,'archive_identity_changed');
        assert.equal(directory(folder),before);assert.equal(directory(parent),parentBefore);
        return result;
    }catch{return fail('refused','archive_invalid_or_unreadable');}
}
function settledFolder(root:string,e:Evidence):string {
    assert.ok(e.settlement,'journal_not_settled');
    const name=e.settlement.outcome==='completed'?e.intent.destinationFolder:e.intent.sourceFolder;
    const other=e.settlement.outcome==='completed'?e.intent.sourceFolder:e.intent.destinationFolder;
    assert.ok(exactChild(root,name,ROOT_LIMIT)&&!exactChild(root,other,ROOT_LIMIT),'settlement_location_changed');
    const folder=path.join(root,name);
    assert.equal(directory(folder),e.intent.sourceDirectoryIdentity,'settlement_directory_changed');
    const bound=readS3RecordingSessionIdentity(folder);
    assert.ok(bound.status==='available','settlement_identity_missing');
    assert.deepEqual(bound.identity,e.intent.identity,'settlement_identity_changed');
    return folder;
}
function recordValues(e:Evidence):ReadonlyMap<string,unknown> {
    assert.ok(e.settlement,'journal_not_settled');
    const result=new Map<string,unknown>([['intent.json',e.intent]]);
    if(e.attempt)result.set('attempt.json',e.attempt);
    result.set('settlement.json',e.settlement);
    return result;
}
// Verify ALL existing entries before adding or deleting anything. An exact
// subset is admissible only with independent complete settled evidence.
// This is explicit reconciliation, never an automatic retry of a failed write.
function matchingSubset(dir:string,values:ReadonlyMap<string,unknown>):Map<string,string> {
    const before=directory(dir,true),found=new Map<string,string>();
    for(const name of names(dir,FILES.length)){
        assert.ok(values.has(name),'history_unknown_or_conflicting_entry');
        const actual=readFile(path.join(dir,name),v=>v);
        assert.equal(actual.sha256,digest(encode(values.get(name))),'history_content_conflict');
        found.set(name,actual.stamp);
    }
    for(const [name,stamp] of found)assert.equal(fileStamp(fs.lstatSync(path.join(dir,name),{bigint:true})),stamp,'history_changed');
    assert.equal(directory(dir,true),before,'history_changed');
    return found;
}
function verifiedArchive(folder:string,id:string,contentSha256:string):Evidence {
    const archive=readS3ArchivedManagementJournal(folder,id);
    assert.ok(archive.status==='settled'&&archive.evidence&&archive.evidence.contentSha256===contentSha256,'archive_not_verified');
    return archive.evidence;
}
// Caller must independently verify actual filesystem settlement, including the
// original inventory (future R7D3B). This module never renames a recording.
// Only an intact, settled root journal authorizes creation of archive entries.
export function archiveS3SettledManagementJournal(root:string,lease:S3RecordingManagementLease,revision:string,
    assertOutcome:()=>void):Evidence {
    root=owner(root,lease);assert.ok(typeof assertOutcome==='function','settlement_proof_required');
    const e=expected(root,lease,revision),values=recordValues(e),folder=settledFolder(root,e);
    const guard=()=>{lease.verify();assertOutcome();assert.equal(settledFolder(root,e),folder);expected(root,lease,revision);lease.verify();};
    guard();
    const parent=path.join(folder,S3_MANAGEMENT_HISTORY_DIRECTORY);
    if(!exactChild(folder,S3_MANAGEMENT_HISTORY_DIRECTORY,4096))fs.mkdirSync(parent);
    const parentBefore=directory(parent);
    const dir=path.join(parent,lease.operationId);
    if(!exactChild(parent,lease.operationId,JOURNAL_LIMIT)){guard();assert.equal(directory(parent),parentBefore);fs.mkdirSync(dir);}
    const dirBefore=directory(dir);
    matchingSubset(dir,values);
    for(const [name,value] of values){
        guard();assert.equal(directory(parent),parentBefore);assert.equal(directory(dir),dirBefore);
        const present=matchingSubset(dir,values);
        if(!present.has(name))writeNew(path.join(dir,name),value,lease);
    }
    guard();assert.equal(directory(parent),parentBefore);assert.equal(directory(dir),dirBefore);
    return verifiedArchive(folder,lease.operationId,e.contentSha256);
}

// Explicit cleanup (or reconciliation of interrupted cleanup). A complete,
// independently reopened archive is mandatory even if no temporary files
// remain. Never delete an unknown file, a mismatching subset, or the archive.
// The caller must retain the lease until this succeeds, then independently
// recheck settlement/archive before release. No automatic lock adoption here.
export function cleanupS3ArchivedManagementJournal(root:string,lease:S3RecordingManagementLease,folderName:string,
    contentSha256:string,assertOutcome:()=>void):void {
    root=owner(root,lease);
    assert.ok(isS3ManagementFolderName(folderName)&&hash(contentSha256)&&typeof assertOutcome==='function','invalid_cleanup_request');
    const folder=path.join(root,folderName),id=lease.operationId;
    const archive=verifiedArchive(folder,id,contentSha256),values=recordValues(archive);
    const guard=()=>{
        lease.verify();assertOutcome();assert.equal(settledFolder(root,archive),folder);
        verifiedArchive(folder,id,contentSha256);lease.verify();
    };
    guard();
    const parent=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),dir=operationDir(root,id);
    if(exactChild(root,S3_MANAGEMENT_JOURNAL_DIRECTORY,ROOT_LIMIT)){
        const parentBefore=directory(parent);
        if(exactChild(parent,id,JOURNAL_LIMIT)){
            const dirBefore=directory(dir);
            matchingSubset(dir,values);
            // Leave the intent last so surviving temporary evidence retains
            // its recording identity for as long as possible during cleanup.
            for(const name of ['settlement.json','attempt.json','intent.json']){
                guard();assert.equal(directory(parent),parentBefore);assert.equal(directory(dir),dirBefore);
                const current=matchingSubset(dir,values),stamp=current.get(name);
                if(stamp===undefined)continue;
                const file=path.join(dir,name);
                assert.equal(fileStamp(fs.lstatSync(file,{bigint:true})),stamp,'history_changed');
                fs.unlinkSync(file); // no blind retry after uncertain unlink
                assert.ok(!exactChild(dir,name,FILES.length),'journal_cleanup_uncertain');
            }
            guard();assert.equal(directory(dir),dirBefore);assert.equal(directory(parent),parentBefore);
            assert.equal(names(dir,FILES.length).length,0,'journal_cleanup_incomplete');
            fs.rmdirSync(dir);
            assert.ok(!exactChild(parent,id,JOURNAL_LIMIT),'journal_cleanup_uncertain');
        }
        guard();assert.equal(directory(parent),parentBefore);
        // Preserve any unrelated pending operation rather than deleting it.
        if(names(parent,JOURNAL_LIMIT).length===0){
            fs.rmdirSync(parent);
            assert.ok(!exactChild(root,S3_MANAGEMENT_JOURNAL_DIRECTORY,ROOT_LIMIT),'journal_cleanup_uncertain');
        }
    }
    guard();
}
