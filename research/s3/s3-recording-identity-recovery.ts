import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { adoptS3RecordingManagementLease } from './s3-recording-management-lease';
import type { S3RecordingManagementLease } from './s3-recording-management-lease';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY,S3_MANAGEMENT_HISTORY_DIRECTORY } from './s3-recording-management-journal';
import { captureS3InterruptedIdentityEstablishment,s3IdentityRecoveryRecords,assertS3IdentityRecoveryOriginalInventory } from './s3-recording-identity-recovery-inspection';
import type { S3IdentityRecoveryInspection } from './s3-recording-identity-recovery-inspection';
import { s3RecoveryDirectoryStamp as directoryStamp,s3RecoveryNames as names,s3RecoveryExactName as exact,
    readS3RecoveryEvidenceFile as read,findS3RecoveryArchiveFolders as archiveFolders } from './s3-recording-management-recovery-inspection';
import { readS3VersionedManagementJournal,readS3VersionedArchivedManagementJournal } from './s3-recording-operation-journal';
import { encodeS3IdentityOperationRecord as encode,hashS3IdentityOperationRecord as hash,parseS3IdentityOperationEvidence,
    S3_IDENTITY_OPERATION_RECORD_MAX_BYTES as MAX_RECORD } from './s3-recording-identity-operation-contract';
import { captureS3RecordingManagementInventory,createS3RecordingManagementRecoveryArchiveGuard,
    assertS3RecordingManagementInventoryCurrent } from './s3-recording-management-inventory';
import type { S3SettledIdentityEstablishment } from './s3-recording-identity-establishment';
import { scanS3RecordingSessions } from './s3-recording-session-resolver';
import { verifyS3ManagementFreshFile } from './s3-fresh-file-verification';

// Internal worker-side settlement/finalization only. The trusted owner must
// retain local lifecycle admission through lease release. Recovery never
// creates, deletes or replaces session.json, nor retries identity creation.
type Classified=Extract<S3IdentityRecoveryInspection,{status:'classified'}>;
type Captured=ReturnType<typeof captureS3InterruptedIdentityEstablishment>;
export type S3FinalizedIdentityOperation=Readonly<{operationId:string;folderName:string;recordingFilename:string;
    proposedSessionId:string;establishedSessionId:string|null;outcome:Classified['outcome'];historySha256:string}>;
const LIMIT=32768;
const key=(s:string)=>s.normalize('NFC').toLowerCase();
const directory=(p:string)=>directoryStamp(p).split(':').slice(0,3).join(':');
const has=(p:string,n:string)=>exact(names(p,LIMIT),n);
const activeRoots=new Set<string>();
function occupied<T>(root:string,action:()=>T):T{
    const k=process.platform==='win32'?key(root):root;
    assert.ok(!activeRoots.has(k),'identity_reconcile_already_active');activeRoots.add(k);
    try{return action();}finally{activeRoots.delete(k);}
}
function rows(dir:string,values:ReadonlyMap<string,Buffer>):Map<string,string>{
    const before=directoryStamp(dir),all=names(dir,values.size),out=new Map<string,string>();
    for(const name of all){const want=values.get(name);assert.ok(want,'identity_reconcile_unknown_record');
        const actual=read(path.join(dir,name),MAX_RECORD);assert.ok(actual.bytes.equals(want),'identity_reconcile_record_conflict');out.set(name,actual.revision);}
    for(const [name,revision] of out){const again=read(path.join(dir,name),MAX_RECORD);
        assert.equal(again.revision,revision,'identity_reconcile_record_changed');assert.ok(again.bytes.equals(values.get(name)!),'identity_reconcile_record_conflict');}
    assert.deepEqual(names(dir,values.size),all);assert.equal(directoryStamp(dir),before);return out;
}
function writeNew(file:string,bytes:Buffer,before:()=>void,after:()=>void):void{
    assert.ok(bytes.length>0&&bytes.length<=MAX_RECORD,'identity_reconcile_record_limit');
    before();const parent=path.dirname(file),parentId=directory(parent);assert.ok(!has(parent,path.basename(file)),'identity_reconcile_record_exists');before();
    const fd=fs.openSync(file,'wx',0o600);let owned:fs.BigIntStats;
    try{owned=fs.fstatSync(fd,{bigint:true});fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    const fresh=verifyS3ManagementFreshFile(file,bytes,MAX_RECORD);
    assert.ok(fresh.dev===owned.dev&&fresh.ino===owned.ino&&fresh.mode===owned.mode&&fresh.nlink<=1n,'identity_reconcile_record_ownership_changed');
    assert.equal(directory(parent),parentId,'identity_reconcile_directory_changed');after();
}
function finish(root:string,lease:S3RecordingManagementLease,captured:Captured,signal?:AbortSignal):S3FinalizedIdentityOperation{
    const report=captured.inspection,id=report.operationId,i=captured.evidence.intent,p=i.proposedIdentity;
    const owner=()=>{lease.verify();assert.ok(!signal?.aborted,'identity_reconcile_cancelled');};
    owner();assert.equal(lease.root,root);assert.equal(lease.operationId,id);
    const folder=path.join(root,i.folderName),parent=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),temp=path.join(parent,id);
    const history=path.join(folder,S3_MANAGEMENT_HISTORY_DIRECTORY),archive=path.join(history,id),created=report.outcome==='completed';
    const originalGuard=createS3RecordingManagementRecoveryArchiveGuard(root,folder,captured.inventory,id,signal);
    let e=captured.evidence,values=s3IdentityRecoveryRecords(e);
    let parentId=has(root,S3_MANAGEMENT_JOURNAL_DIRECTORY)?directory(parent):null;
    let tempId=parentId!==null&&has(parent,id)?directory(temp):null;
    let historyId=has(folder,S3_MANAGEMENT_HISTORY_DIRECTORY)?directory(history):null;
    let archiveId=historyId!==null&&has(history,id)?directory(archive):null;
    const proof=()=>{
        owner();const all=names(root,LIMIT);assert.ok(exact(all,i.folderName),'identity_reconcile_recording_missing');
        assert.equal(directory(folder),i.directoryIdentity,'identity_reconcile_recording_changed');
        assert.equal(exact(all,S3_MANAGEMENT_JOURNAL_DIRECTORY),parentId!==null,'identity_reconcile_journal_location_changed');
        if(parentId!==null){assert.equal(directory(parent),parentId);assert.deepEqual(names(parent,LIMIT),tempId===null?[]:[id]);
            if(tempId!==null)assert.equal(directory(temp),tempId,'identity_reconcile_journal_changed');}
        assert.equal(has(folder,S3_MANAGEMENT_HISTORY_DIRECTORY),historyId!==null,'identity_reconcile_history_location_changed');
        if(historyId!==null){assert.equal(directory(history),historyId);assert.equal(has(history,id),archiveId!==null);
            if(archiveId!==null)assert.equal(directory(archive),archiveId,'identity_reconcile_archive_changed');}
        assert.deepEqual(archiveFolders(root,all,id),archiveId===null?[]:[i.folderName],'identity_reconcile_archive_location_changed');
        for(const name of all){if(name===S3_MANAGEMENT_JOURNAL_DIRECTORY)continue;
            const dir=path.join(root,name),st=fs.lstatSync(dir,{bigint:true});
            if(st.isDirectory()&&!st.isSymbolicLink())assert.ok(!names(dir,4096).some(n=>key(n).startsWith('.s3-artwork-stage-')),'identity_reconcile_orphan_stage');}
        const catalog=scanS3RecordingSessions(root);assert.equal(catalog.status,'available','identity_reconcile_catalog_unavailable');
        assert.ok(!catalog.refusals.some(r=>r.sessionId===p.sessionId||r.names.some(n=>key(n)===key(p.telemetry.filename))||
            r.reasons.some(x=>x==='identity_manifest_invalid_or_unreadable'||x==='identity_manifest_name_or_state_conflict')),'identity_reconcile_catalog_conflict');
        const selected=catalog.entries.filter(r=>key(r.name)===key(p.telemetry.filename));
        assert.ok(selected.length===1&&selected[0].name===p.telemetry.filename&&selected[0].folderName===i.folderName&&
            selected[0].fullPath===path.join(folder,p.telemetry.filename),'identity_reconcile_recording_not_admitted');
        assert.equal(selected[0].layout,created?'managed':'legacy_grouped');assert.deepEqual(selected[0].identity,created?p:null);
        assert.equal(catalog.entries.filter(r=>r.identity?.sessionId===p.sessionId).length,created?1:0,'identity_reconcile_uuid_conflict');
        originalGuard();owner();
    };
    const readTemp=()=>tempId===null?new Map<string,string>():rows(temp,values);
    const readArchive=()=>archiveId===null?new Map<string,string>():rows(archive,values);
    proof();let remaining=readTemp(),archivedRows=readArchive();
    const checkTemp=()=>assert.deepEqual(readTemp(),remaining,'identity_reconcile_temporary_changed');
    const checkArchive=()=>assert.deepEqual(readArchive(),archivedRows,'identity_reconcile_archive_changed');
    if(report.phase!=='archived'){
        assert.ok(tempId!==null&&remaining.size===values.size,'identity_reconcile_journal_incomplete');
        const current=readS3VersionedManagementJournal(root,id);
        assert.ok(current.status==='available'&&current.version===3,'identity_reconcile_journal_unverified');assert.deepEqual(current.journal,e);
        if(!e.settlement){
            assert.equal(archiveId,null,'identity_reconcile_unsettled_archive');
            const bytes=encode({format:'StageS3-recording-management-journal',version:3,operationId:id,recordedUtc:new Date().toISOString(),kind:'identity_establishment',
                phase:'settlement',intentSha256:hash(values.get('intent.json')!),attemptSha256:e.attempt?hash(values.get('attempt.json')!):null,
                outcome:report.outcome,establishedSessionId:report.establishedSessionId});
            const nextValues=new Map(values).set('settlement.json',bytes),next=parseS3IdentityOperationEvidence(id,nextValues);
            const before=()=>{proof();checkTemp();checkArchive();};
            writeNew(path.join(temp,'settlement.json'),bytes,before,()=>{
                proof();checkArchive();const actual=rows(temp,nextValues);
                assert.equal(actual.size,nextValues.size);for(const [name,revision] of remaining)assert.equal(actual.get(name),revision,'identity_reconcile_temporary_changed');
                values=nextValues;remaining=actual;
            });
            const settled=readS3VersionedManagementJournal(root,id);
            assert.ok(settled.status==='available'&&settled.version===3,'identity_reconcile_settlement_unverified');assert.deepEqual(settled.journal,next);e=next;
        }
    }else assert.equal(archivedRows.size,values.size,'identity_reconcile_archive_incomplete');
    assert.ok(e.status==='settled'&&e.settlement?.outcome===report.outcome&&e.settlement.establishedSessionId===report.establishedSessionId,'identity_reconcile_settlement_changed');
    const check=()=>{proof();checkTemp();checkArchive();};
    check();if(historyId===null){owner();fs.mkdirSync(history);historyId=directory(history);check();}
    if(archiveId===null){check();owner();fs.mkdirSync(archive);archiveId=directory(archive);check();}
    for(const [name,bytes] of values){
        check();if(archivedRows.has(name))continue;
        writeNew(path.join(archive,name),bytes,check,()=>{
            proof();checkTemp();const actual=readArchive();assert.equal(actual.size,archivedRows.size+1);assert.ok(actual.has(name));
            for(const [n,revision] of archivedRows)assert.equal(actual.get(n),revision,'identity_reconcile_archive_changed');archivedRows=actual;
        });
    }
    // Independently admit complete portable history before deleting a single
    // temporary record. Subsequent metadata guards retain the exact verified
    // originals and record stamps; rehash at final lease release.
    const verifyArchive=()=>{
        check();assert.equal(archivedRows.size,values.size,'identity_reconcile_archive_incomplete');
        const actual=readS3VersionedArchivedManagementJournal(folder,id);
        assert.ok(actual.status==='available'&&actual.version===3,'identity_reconcile_archive_unverified');assert.deepEqual(actual.journal,e,'identity_reconcile_archive_changed');
        check();
    };
    verifyArchive();
    if(tempId!==null){
        for(const name of ['settlement.json','attempt.json','intent.json']){
            check();const revision=remaining.get(name);if(revision===undefined)continue;
            const file=path.join(temp,name);owner();const record=read(file,MAX_RECORD);
            assert.equal(record.revision,revision);assert.ok(record.bytes.equals(values.get(name)!));fs.unlinkSync(file);
            assert.ok(!has(temp,name),'identity_reconcile_cleanup_uncertain');remaining.delete(name);check();
        }
        check();assert.deepEqual(names(temp,LIMIT),[]);owner();fs.rmdirSync(temp);assert.ok(!has(parent,id),'identity_reconcile_cleanup_uncertain');tempId=null;check();
    }
    if(parentId!==null){check();assert.deepEqual(names(parent,LIMIT),[]);owner();fs.rmdirSync(parent);assert.ok(!has(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),'identity_reconcile_cleanup_uncertain');parentId=null;check();}
    lease.release(()=>{
        check();assert.equal(archivedRows.size,values.size,'identity_reconcile_archive_incomplete');assert.equal(parentId,null);
        const actual=captureS3RecordingManagementInventory(root,folder,signal,'identity');
        assertS3IdentityRecoveryOriginalInventory(actual,e,created);assertS3RecordingManagementInventoryCurrent(root,folder,actual,signal);check();
    });
    return Object.freeze({operationId:id,folderName:i.folderName,recordingFilename:p.telemetry.filename,proposedSessionId:p.sessionId,
        establishedSessionId:report.establishedSessionId,outcome:report.outcome,historySha256:e.contentSha256});
}
// Normal completion retains the actual originating lease. Do not adopt a
// second lease or treat the returned settlement as a grant.
export function finalizeS3IdentityEstablishment(root:string,lease:S3RecordingManagementLease,settled:S3SettledIdentityEstablishment,signal?:AbortSignal):S3FinalizedIdentityOperation{
    assert.ok(path.isAbsolute(root),'identity_reconcile_absolute_root_required');root=path.resolve(root);
    return occupied(root,()=>{
        lease.verify();assert.equal(lease.root,root);assert.equal(lease.operationId,settled.operationId);
        const captured=captureS3InterruptedIdentityEstablishment(root,signal);
        assert.ok(captured.inspection.phase==='settled'&&captured.inspection.outcome==='completed','identity_reconcile_completed_settlement_required');
        assert.deepEqual(captured.evidence,settled.journal);assert.deepEqual(captured.inventory,settled.establishedInventory);
        const current=readS3VersionedManagementJournal(root,lease.operationId);
        assert.ok(current.status==='available'&&current.version===3&&current.revision===settled.revision,'identity_reconcile_settlement_revision_changed');
        assert.deepEqual(current.journal,captured.evidence);lease.verify();return finish(root,lease,captured,signal);
    });
}
// Explicit single-user recovery only, under the application lifecycle barrier.
export function recoverS3InterruptedIdentityEstablishment(root:string,accepted:Classified,assertExclusiveRecovery:()=>void,signal?:AbortSignal):S3FinalizedIdentityOperation{
    assert.ok(path.isAbsolute(root)&&accepted?.status==='classified'&&accepted.version===3&&accepted.kind==='identity_establishment'&&
        typeof assertExclusiveRecovery==='function','identity_reconcile_owner_required');root=path.resolve(root);
    const bound=structuredClone(accepted);
    return occupied(root,()=>{
        const exclusive=()=>{assertExclusiveRecovery();assert.ok(!signal?.aborted,'identity_reconcile_cancelled');};
        exclusive();const captured=captureS3InterruptedIdentityEstablishment(root,signal);
        assert.deepEqual(captured.inspection,bound,'identity_reconcile_inspection_changed');exclusive();
        const lease=adoptS3RecordingManagementLease(root,bound.operationId,bound.lockRevision,exclusive);
        lease.verify();
        return finish(root,lease,captured,signal);
    });
}
