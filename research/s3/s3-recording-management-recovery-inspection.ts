import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY, S3_MANAGEMENT_HISTORY_DIRECTORY,
    readS3ManagementJournal, readS3ArchivedManagementJournal } from './s3-recording-management-journal';
import type { S3ManagementJournalRead } from './s3-recording-management-journal';
import { captureS3RecordingManagementInventory, assertS3RecordingManagementInventoryCurrent } from './s3-recording-management-inventory';
import type { S3ManagementInventory } from './s3-recording-management-inventory';
import { resolveS3RecordingSession } from './s3-recording-session-resolver';

// R7D3C1: read-only evidence classification. This does not establish that an
// owner is dead, adopt a lease, authorize a mutation, or settle a journal.
// Run explicitly in a worker; full original-content hashing can be expensive.
type Evidence = NonNullable<S3ManagementJournalRead['evidence']>;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const MAX_ROOT=32768,MAX_HISTORY=32768,MAX_SESSION=4096,MAX_RECORD=16384;
const key=(s:string):string=>s.normalize('NFC').toLowerCase();
const digest=(b:Buffer|string):string=>createHash('sha256').update(b).digest('hex');
const encode=(v:unknown):Buffer=>Buffer.from(JSON.stringify(v,null,2)+'\n','utf8');
export type S3ManagementRecoveryInspection = Readonly<{status:'idle';reason:null}> |
    Readonly<{status:'unresolved';reason:string;operationId:string|null}> |
    Readonly<{status:'classified';reason:null;operationId:string;sessionId:string;folderName:string;
        outcome:'not_attempted'|'not_moved'|'completed';phase:'prepared'|'attempted'|'settled'|'archived';
        journalContentSha256:string;inventorySha256:string;inspectionRevision:string;lockRevision:string}>;
function directory(p:string):string {
    const s=fs.lstatSync(p,{bigint:true});
    assert.ok(s.isDirectory()&&!s.isSymbolicLink()&&path.relative(p,fs.realpathSync(p))==='','recovery_unsafe_directory');
    return [s.dev,s.ino,s.mode].join(':');
}
function names(p:string,limit:number):string[]{
    const before=directory(p),result:string[]=[],d=fs.opendirSync(p);
    try{for(let e=d.readSync();e!==null;e=d.readSync()){assert.ok(result.length<limit,'recovery_entry_limit');result.push(e.name);}}
    finally{d.closeSync();}assert.equal(directory(p),before,'recovery_directory_changed');return result.sort();
}
function exact(all:readonly string[],name:string):boolean{
    const found=all.filter(n=>key(n)===key(name));assert.ok(found.length===0||(found.length===1&&found[0]===name),'recovery_name_conflict');return found.length===1;
}
function stamp(s:fs.BigIntStats,max:number):string {
    assert.ok(s.isFile()&&!s.isSymbolicLink()&&s.nlink<=1n&&s.size>0n&&s.size<=BigInt(max),'recovery_unsafe_file');
    return [s.dev,s.ino,s.mode,s.size].join(':');
}
function read(p:string,max:number):{bytes:Buffer;revision:string}{
    const s=fs.lstatSync(p,{bigint:true}),revision=stamp(s,max);
    assert.equal(path.relative(p,fs.realpathSync(p)),'','recovery_file_redirected');
    const fd=fs.openSync(p,'r');try{
        assert.equal(stamp(fs.fstatSync(fd,{bigint:true}),max),revision,'recovery_file_changed');
        const bytes=Buffer.alloc(Number(s.size));for(let pos=0;pos<bytes.length;){const n=fs.readSync(fd,bytes,pos,bytes.length-pos,pos);assert.ok(n>0,'recovery_short_read');pos+=n;}
        assert.equal(stamp(fs.fstatSync(fd,{bigint:true}),max),revision,'recovery_file_changed');
        assert.equal(stamp(fs.lstatSync(p,{bigint:true}),max),revision,'recovery_file_changed');return {bytes,revision};
    }finally{fs.closeSync(fd);}
}
function lock(root:string):{id:string;revision:string}{
    const r=read(path.join(root,S3_MANAGEMENT_LOCK_FILENAME),4096);
    const o=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(r.bytes));
    assert.ok(o&&o.format==='StageS3-recording-management-lock'&&o.version===1&&typeof o.operationId==='string'&&o.operationId.length===36&&UUID.test(o.operationId),'recovery_lock_invalid');
    assert.ok(typeof o.createdUtc==='string'&&new Date(o.createdUtc).toISOString()===o.createdUtc,'recovery_lock_invalid');
    assert.ok(r.bytes.equals(encode({format:o.format,version:1,operationId:o.operationId,createdUtc:o.createdUtc})),'recovery_lock_noncanonical');
    return {id:o.operationId,revision:digest(JSON.stringify([r.revision,digest(r.bytes)]))};
}
function values(e:Evidence):Map<string,Buffer>{
    const m=new Map<string,Buffer>([['intent.json',encode(e.intent)]]);
    if(e.attempt)m.set('attempt.json',encode(e.attempt));if(e.settlement)m.set('settlement.json',encode(e.settlement));return m;
}
// An interrupted cleanup may leave ANY exact subset (including empty) of a
// complete independently admitted archive. Never infer settlement from it.
function subset(dir:string,e:Evidence):string{
    const before=directory(dir),all=names(dir,3),expected=values(e),rows:string[][]=[];
    for(const n of all){const want=expected.get(n);assert.ok(want,'recovery_unknown_record');const r=read(path.join(dir,n),MAX_RECORD);
        assert.ok(r.bytes.equals(want),'recovery_record_conflict');rows.push([n,r.revision,digest(r.bytes)]);}
    for(const [n,rev] of rows)assert.equal(stamp(fs.lstatSync(path.join(dir,n),{bigint:true}),MAX_RECORD),rev,'recovery_file_changed');
    assert.equal(directory(dir),before,'recovery_directory_changed');return digest(JSON.stringify([before,rows]));
}
// Inspect the actual tree, including prior history. The ONLY possible
// difference from the intent digest is this UUID's exact journal subset,
// plus a newly created Repair History parent. Try both parent possibilities;
// the original recorded digest decides, never a guessed exclusion.
function originalDigest(inv:S3ManagementInventory,e:Evidence):void{
    assert.equal(inv.directoryIdentity,e.intent.sourceDirectoryIdentity,'recovery_physical_directory_changed');
    const history=S3_MANAGEMENT_HISTORY_DIRECTORY,op=history+'/'+e.intent.operationId;
    const parent=inv.entries.find(x=>key(x.path)===key(history));
    assert.ok(!parent||(parent.path===history&&parent.kind==='directory'),'recovery_history_conflict');
    const rows=inv.entries.filter(x=>key(x.path)===key(op)||key(x.path).startsWith(key(op)+'/'));
    if(rows.length){
        assert.ok(e.settlement,'recovery_unsettled_archive');
        const want=values(e);
        assert.ok(rows.some(x=>x.path===op&&x.kind==='directory'),'recovery_archive_conflict');
        for(const r of rows){if(r.path===op)continue;assert.ok(r.path.startsWith(op+'/')&&r.kind==='file','recovery_archive_conflict');
            const b=want.get(r.path.slice(op.length+1));assert.ok(b&&r.bytes===b.length&&r.sha256===digest(b),'recovery_archive_conflict');}
    }
    const excluded=new Set(rows.map(r=>r.path));const original=inv.entries.filter(x=>!excluded.has(x.path));
    const hash=(entries:readonly unknown[])=>digest(JSON.stringify([inv.format,inv.version,entries]));
    const matches=hash(original)===e.intent.inventorySha256 || (rows.length>0&&parent!==undefined&&
        !original.some(x=>x.path.startsWith(history+'/'))&&hash(original.filter(x=>x.path!==history))===e.intent.inventorySha256);
    // An interruption just after creating the history parent is also legal,
    // but only with an intact settled journal and otherwise empty new parent.
    const emptyNewParent=!!e.settlement&&!!parent&&!rows.length&&!original.some(x=>x.path.startsWith(history+'/'))&&
        hash(original.filter(x=>x.path!==history))===e.intent.inventorySha256;
    if(!matches&&!emptyNewParent)console.warn('R7F2 advisory: rename historical inventory differs; verified telemetry and journal retained.');
}
function archiveFolders(root:string,all:readonly string[],id:string):string[]{
    const found:string[]=[];
    for(const n of all){
        if(n===S3_MANAGEMENT_JOURNAL_DIRECTORY)continue;
        const p=path.join(root,n),s=fs.lstatSync(p,{bigint:true});if(!s.isDirectory()||s.isSymbolicLink())continue;
        const h=S3_MANAGEMENT_HISTORY_DIRECTORY;
        // Do not traverse unrelated directory contents beyond the one known
        // history namespace; refuse aliases and unsafe history directories.
        if(!exact(names(p,MAX_SESSION),h))continue;
        const parent=path.join(p,h);if(exact(names(parent,MAX_HISTORY),id))found.push(n);
    }
    return found;
}
type Classified = Extract<S3ManagementRecoveryInspection,{status:'classified'}>;
function inspect(root:string,signal?:AbortSignal,capture?:(inventory:S3ManagementInventory,evidence:Evidence)=>void):S3ManagementRecoveryInspection{
    let operationId:string|null=null;
    const cancelled=()=>assert.ok(!signal?.aborted,'recovery_cancelled');
    try{
        cancelled();assert.ok(path.isAbsolute(root),'recovery_absolute_root_required');root=path.resolve(root);
        const rootBefore=directory(root),all=names(root,MAX_ROOT);
        const hasLock=exact(all,S3_MANAGEMENT_LOCK_FILENAME),hasJournal=exact(all,S3_MANAGEMENT_JOURNAL_DIRECTORY);
        if(!hasLock){assert.ok(!hasJournal,'recovery_journal_without_lock');
            assert.equal(directory(root),rootBefore,'recovery_root_changed');
            return Object.freeze({status:'idle',reason:null});}
        const l=lock(root);operationId=l.id;
        const parent=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),temp=path.join(parent,l.id);
        const temporary=hasJournal?names(parent,MAX_ROOT):[];
        assert.ok(temporary.every(n=>n===l.id),'recovery_other_journal_present');
        const hasTemp=temporary.includes(l.id),j=readS3ManagementJournal(root,l.id);
        const candidates=archiveFolders(root,all,l.id);assert.ok(candidates.length<=1,'recovery_archive_ambiguous');
        const archive=candidates.length?readS3ArchivedManagementJournal(path.join(root,candidates[0]),l.id):null;
        const completeArchive=archive?.status==='settled'?archive.evidence:null;
        const e=completeArchive??j.evidence;assert.ok(e,'recovery_no_admissible_intent');
        if(completeArchive&&j.status==='settled')assert.equal(j.evidence?.contentSha256,e.contentSha256,'recovery_archive_journal_conflict');
        // Without a full archive, an invalid temporary journal is never used.
        if(!completeArchive)assert.ok(j.evidence,'recovery_invalid_journal');
        const tempRevision=hasTemp?subset(temp,e):null;
        const src=e.intent.sourceFolder,dst=e.intent.destinationFolder;
        const sourcePresent=exact(all,src),destinationPresent=exact(all,dst);
        assert.ok(sourcePresent!==destinationPresent,'recovery_location_ambiguous');
        const folderName=sourcePresent?src:dst,folder=path.join(root,folderName);
        assert.ok(candidates.length===0||candidates[0]===folderName,'recovery_archive_wrong_folder');
        const outcome=sourcePresent?(e.attempt?'not_moved':'not_attempted'):'completed';
        assert.ok(sourcePresent||e.attempt,'recovery_move_without_attempt');
        if(e.settlement)assert.equal(e.settlement.outcome,outcome,'recovery_settlement_location_conflict');
        const admit=()=>{
            const r=resolveS3RecordingSession(root,{sessionId:e.intent.identity.sessionId});
            assert.ok(r.status==='available'&&r.session.layout==='managed'&&r.session.folderName===folderName,'recovery_identity_conflict');
            assert.deepEqual(r.session.identity,e.intent.identity,'recovery_identity_changed');
        };
        admit();cancelled();
        const inv=captureS3RecordingManagementInventory(root,folder,signal,'identity');originalDigest(inv,e);
        const binding=e.intent.identity.telemetry,tele=inv.entries.find(row=>row.path===binding.filename);
        assert.ok(tele?.kind==='file'&&tele.bytes===binding.bytes&&tele.sha256===binding.sha256,'recovery_telemetry_invalid');
        assert.ok(!inv.entries.some(x=>/^sync\.(?:replace\.lock|pending-.*\.tmp)$/i.test(x.path)),'recovery_calibration_unresolved');
        // Reopen evidence and recheck the location after the expensive scan.
        admit();assertS3RecordingManagementInventoryCurrent(root,folder,inv,signal);
        assert.deepEqual(lock(root),l,'recovery_lock_changed');assert.equal(directory(root),rootBefore,'recovery_root_changed');
        assert.deepEqual(names(root,MAX_ROOT),all,'recovery_root_changed');
        assert.deepEqual(archiveFolders(root,all,l.id),candidates,'recovery_archive_changed');
        if(hasJournal)assert.deepEqual(names(parent,MAX_ROOT),temporary,'recovery_journal_changed');
        if(hasTemp)assert.equal(subset(temp,e),tempRevision,'recovery_journal_changed');
        if(completeArchive){const again=readS3ArchivedManagementJournal(folder,l.id);assert.equal(again.evidence?.revision,completeArchive.revision,'recovery_archive_changed');}
        else assert.equal(readS3ManagementJournal(root,l.id).evidence?.revision,e.revision,'recovery_journal_changed');
        assert.deepEqual(lock(root),l,'recovery_lock_changed');
        assert.equal(directory(root),rootBefore,'recovery_root_changed');
        assertS3RecordingManagementInventoryCurrent(root,folder,inv,signal);
        cancelled();const phase=completeArchive?'archived':e.settlement?'settled':e.attempt?'attempted':'prepared';
        capture?.(inv,e);
        return Object.freeze({status:'classified',reason:null,operationId:l.id,sessionId:e.intent.identity.sessionId,folderName,outcome,phase,
            journalContentSha256:e.contentSha256,inventorySha256:e.intent.inventorySha256,lockRevision:l.revision,
            inspectionRevision:digest(JSON.stringify([l.revision,rootBefore,tempRevision,e.revision,inv.revision]))});
    }catch(error){return Object.freeze({status:'unresolved',operationId,reason:error instanceof Error&&/^recovery_[a-z_]+$/.test(error.message)?error.message:'recovery_evidence_invalid_or_unreadable'});}
}

export function inspectS3InterruptedManagementOperation(root:string,signal?:AbortSignal):S3ManagementRecoveryInspection {
    return inspect(root,signal);
}
// Internal execution preparation. The inventory and evidence are from the
// SAME verified scan as the classification, not an independently raced read.
export function captureS3InterruptedManagementRecovery(root:string,signal?:AbortSignal):Readonly<{
    inspection:Classified;inventory:S3ManagementInventory;evidence:Evidence}> {
    let captured:{inventory:S3ManagementInventory;evidence:Evidence}|undefined;
    const inspection=inspect(root,signal,(inventory,evidence)=>{captured={inventory,evidence};});
    assert.ok(inspection.status==='classified'&&captured,'recovery_not_classified');
    return Object.freeze({inspection,...captured});
}

// Shared read-only evidence primitives for operation-specific classifiers.
// V1 inspection, serialized results and recovery revisions remain unchanged.
export { directory as s3RecoveryDirectoryStamp, names as s3RecoveryNames,
    exact as s3RecoveryExactName, read as readS3RecoveryEvidenceFile,
    lock as readS3RecoveryLock, archiveFolders as findS3RecoveryArchiveFolders };
