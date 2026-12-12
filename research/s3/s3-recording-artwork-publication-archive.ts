import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { adoptS3RecordingManagementLease } from './s3-recording-management-lease';
import type { S3RecordingManagementLease } from './s3-recording-management-lease';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY,S3_MANAGEMENT_HISTORY_DIRECTORY } from './s3-recording-management-journal';
import { readS3VersionedManagementJournal,readS3VersionedArchivedManagementJournal } from './s3-recording-operation-journal';
import { encodeS3ArtworkOperationRecord as encode,parseS3ArtworkOperationEvidence,s3ArtworkPublicationNames,s3ArtworkRetainedOutputName,
    S3_ARTWORK_OPERATION_PLAN_MAX_BYTES,S3_ARTWORK_OPERATION_RECORD_MAX_BYTES } from './s3-recording-artwork-operation-contract';
import type { S3ArtworkOperationEvidence } from './s3-recording-artwork-operation-contract';
import { assertS3ArtworkPublicationTree } from './s3-recording-artwork-publication-stage';
import type { S3SettledArtworkPublication } from './s3-recording-artwork-publication-stage';
import { captureS3RecordingManagementInventory,assertS3RecordingManagementInventoryCurrent,
    createS3RecordingManagementArchiveGuard,createS3RecordingManagementRecoveryArchiveGuard,createS3RecordingManagementArtworkDispositionGuard } from './s3-recording-management-inventory';
import { resolveS3RecordingSession } from './s3-recording-session-resolver';
import { readS3RecoveredArtwork } from './s3-recording-recovered-artwork-store';
import { verifyS3ManagementFreshFile } from './s3-fresh-file-verification';
import { captureS3InterruptedArtworkPublication } from './s3-recording-artwork-publication-recovery-inspection';
import type { S3ArtworkRecoveryInspection } from './s3-recording-artwork-publication-recovery-inspection';
import { hashS3ArtworkOperationRecord as hash } from './s3-recording-artwork-operation-contract';

// R7E2B3B: finalize a verified completed publication under its original
// held lease. Not a recovery entry point. Do not resume partial archival,
// publish again, or remove uncertain files. Recovery will have its own gate.
const LIMIT=32768;
const key=(s:string)=>s.normalize('NFC').toLowerCase();
function directory(file:string,_contents=false):string{
    const s=fs.lstatSync(file,{bigint:true});
    assert.ok(s.isDirectory()&&!s.isSymbolicLink()&&path.relative(file,fs.realpathSync(file))==='','artwork_archive_unsafe_directory');
    return [s.dev,s.ino,s.mode].join(':');
}
function names(dir:string,limit=LIMIT):string[]{
    const out:string[]=[],d=fs.opendirSync(dir);
    try{for(let e=d.readSync();e!==null;e=d.readSync()){assert.ok(out.length<limit,'artwork_archive_entry_limit');out.push(e.name);}}
    finally{d.closeSync();}return out.sort();
}
function exact(parent:string,name:string):boolean{
    const found=names(parent).filter(n=>key(n)===key(name));
    assert.ok(found.length===0||(found.length===1&&found[0]===name),'artwork_archive_name_conflict');return found.length===1;
}
const limitFor=(name:string)=>name==='plan.json'?S3_ARTWORK_OPERATION_PLAN_MAX_BYTES:S3_ARTWORK_OPERATION_RECORD_MAX_BYTES;
function stamp(s:fs.BigIntStats,bytes:number):string{
    assert.ok(s.isFile()&&!s.isSymbolicLink()&&s.nlink<=1n&&s.size===BigInt(bytes),'artwork_archive_unsafe_file');
    return [s.dev,s.ino,s.mode,s.nlink,s.size].join(':');
}
function exactBytes(file:string,expected:Buffer):string{
    const before=stamp(fs.lstatSync(file,{bigint:true}),expected.length);
    assert.equal(path.relative(file,fs.realpathSync(file)),'','artwork_archive_file_redirected');
    const fd=fs.openSync(file,'r');try{
        assert.equal(stamp(fs.fstatSync(fd,{bigint:true}),expected.length),before,'artwork_archive_file_changed');
        const bytes=Buffer.alloc(expected.length);for(let pos=0;pos<bytes.length;){const n=fs.readSync(fd,bytes,pos,bytes.length-pos,pos);assert.ok(n>0);pos+=n;}
        assert.ok(bytes.equals(expected),'artwork_archive_content_conflict');
        assert.equal(stamp(fs.fstatSync(fd,{bigint:true}),expected.length),before,'artwork_archive_file_changed');
        assert.equal(stamp(fs.lstatSync(file,{bigint:true}),expected.length),before,'artwork_archive_file_changed');return before;
    }finally{fs.closeSync(fd);}
}
function records(e:S3ArtworkOperationEvidence):ReadonlyMap<string,Buffer>{
    assert.ok(e.status==='settled'&&e.staged&&e.attempt&&e.settlement?.outcome==='completed','artwork_archive_completed_required');
    const values=new Map([['plan.json',encode(e.plan)],['intent.json',encode(e.intent)],['staged.json',encode(e.staged)],
        ['attempt.json',encode(e.attempt)],['settlement.json',encode(e.settlement)]]);
    assert.deepEqual(parseS3ArtworkOperationEvidence(e.intent.operationId,values),e,'artwork_archive_record_binding_changed');return values;
}
// Recheck every present record, even those not currently being removed.
// Exact subset checks never authorize a retry or classify an interruption.
function subset(dir:string,values:ReadonlyMap<string,Buffer>):Map<string,string>{
    const before=directory(dir,true),all=names(dir,values.size),found=new Map<string,string>();
    for(const name of all){const bytes=values.get(name);assert.ok(bytes,'artwork_archive_unknown_record');found.set(name,exactBytes(path.join(dir,name),bytes));}
    for(const [name,s] of found)assert.equal(stamp(fs.lstatSync(path.join(dir,name),{bigint:true}),values.get(name)!.length),s,'artwork_archive_file_changed');
    assert.deepEqual(names(dir,values.size),all,'artwork_archive_directory_changed');assert.equal(directory(dir,true),before,'artwork_archive_directory_changed');return found;
}
function writeNew(file:string,bytes:Buffer,guard:()=>void):void{
    const limit=limitFor(path.basename(file));assert.ok(bytes.length>0&&bytes.length<=limit,'artwork_archive_record_limit');
    guard();const parent=path.dirname(file),before=directory(parent);assert.ok(!exact(parent,path.basename(file)),'artwork_archive_record_exists');guard();
    const fd=fs.openSync(file,'wx',0o600);let owned:fs.BigIntStats;
    try{owned=fs.fstatSync(fd,{bigint:true});fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    const fresh=verifyS3ManagementFreshFile(file,bytes,limit);
    assert.ok(fresh.dev===owned.dev&&fresh.ino===owned.ino&&fresh.mode===owned.mode&&fresh.nlink<=1n,'artwork_archive_write_ownership_changed');
    assert.equal(directory(parent),before,'artwork_archive_directory_changed');guard();
}
export type S3CompletedArtworkPublication=Readonly<{operationId:string;sessionId:string;folderName:string;
    manifestSha256:string;historySha256:string;candidateTracks:number}>;
export function finalizeS3PublishedArtwork(root:string,lease:S3RecordingManagementLease,settled:S3SettledArtworkPublication,
    signal?:AbortSignal):S3CompletedArtworkPublication{
    assert.ok(path.isAbsolute(root),'artwork_archive_absolute_root_required');root=path.resolve(root);
    assert.equal(lease.root,root,'artwork_archive_lease_root_mismatch');
    const owner=()=>{lease.verify();assert.ok(!signal?.aborted,'artwork_archive_cancelled');};owner();
    const id=lease.operationId,e=settled.journal,intent=e.intent;
    assert.equal(id,settled.operationId);assert.equal(id,intent.operationId);
    const values=records(e),folder=path.join(root,intent.folderName),{stage,destination}=s3ArtworkPublicationNames(intent);
    const parent=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),temp=path.join(parent,id);
    const history=path.join(folder,S3_MANAGEMENT_HISTORY_DIRECTORY),archive=path.join(history,id);
    const parentId=directory(parent),tempId=directory(temp);
    const checkRoot=()=>{owner();assert.equal(directory(parent),parentId,'artwork_archive_journal_parent_changed');
        assert.deepEqual(names(parent),[id],'artwork_archive_other_operation_present');assert.equal(directory(temp),tempId,'artwork_archive_journal_changed');};
    const checkJournal=()=>{checkRoot();const current=readS3VersionedManagementJournal(root,id);
        assert.ok(current.status==='available'&&current.version===2&&current.revision===settled.revision,'artwork_archive_journal_revision_changed');
        assert.deepEqual(current.journal,e,'artwork_archive_journal_changed');};
    const location=()=>{
        owner();assert.ok(exact(root,intent.folderName),'artwork_archive_recording_missing');
        assert.equal(directory(folder),intent.directoryIdentity,'artwork_archive_recording_changed');
        const admitted=resolveS3RecordingSession(root,{sessionId:intent.identity.sessionId});
        assert.ok(admitted.status==='available'&&admitted.session.layout==='managed'&&admitted.session.folderName===intent.folderName&&
            admitted.session.fullPath===path.join(folder,intent.identity.telemetry.filename),'artwork_archive_identity_conflict');
        assert.deepEqual(admitted.session.identity,intent.identity,'artwork_archive_identity_changed');
        assert.ok(!exact(folder,stage)&&exact(folder,destination),'artwork_archive_publication_location_changed');
        assert.equal(directory(path.join(folder,destination)),e.staged!.stageDirectoryIdentity,'artwork_archive_publication_identity_changed');
    };
    checkJournal();location();
    const original=captureS3RecordingManagementInventory(root,folder,signal);
    assert.deepEqual(original,settled.publishedInventory,'artwork_archive_published_inventory_changed');
    assertS3ArtworkPublicationTree(original,e,'destination');
    const receipt=readS3RecoveredArtwork(path.join(folder,intent.identity.telemetry.filename));
    assert.ok(receipt.status==='available'&&receipt.provenance==='RECOVERED_LOCAL_BACKUP_DISPLAY_ONLY'&&!receipt.timingAuthorized&&
        receipt.manifestSha256===intent.manifestSha256&&receipt.metadataSha256===intent.metadataSha256&&receipt.telemetrySha256===intent.telemetrySha256&&
        receipt.observedTracks===e.plan.manifestObservedTracks&&receipt.savedTracks===e.plan.candidateTracks&&receipt.unavailableTracks===e.plan.unavailableTracks&&
        receipt.uniqueImages===e.plan.entries.length-1&&receipt.imageBytes===e.plan.entries.filter(x=>x.name!=='manifest.json').reduce((sum,x)=>sum+x.bytes,0),'artwork_archive_output_unverified');
    assertS3RecordingManagementInventoryCurrent(root,folder,original,signal);
    const originalGuard=createS3RecordingManagementArchiveGuard(root,folder,original,id,signal);
    const outcome=()=>{location();originalGuard();owner();};
    const beforeArchive=()=>{outcome();checkJournal();};
    beforeArchive();if(!exact(folder,S3_MANAGEMENT_HISTORY_DIRECTORY)){owner();fs.mkdirSync(history);}
    const historyId=directory(history);beforeArchive();assert.ok(!exact(history,id),'artwork_archive_operation_exists');owner();fs.mkdirSync(archive);
    const archiveId=directory(archive);
    const archiveLocation=()=>{assert.equal(directory(history),historyId,'artwork_archive_history_changed');assert.equal(directory(archive),archiveId,'artwork_archive_directory_changed');};
    const archiveGuard=()=>{beforeArchive();archiveLocation();subset(archive,values);owner();};
    for(const [name,bytes] of values)writeNew(path.join(archive,name),bytes,archiveGuard);
    const archived=()=>{outcome();archiveLocation();assert.equal(subset(archive,values).size,values.size,'artwork_archive_incomplete');
        const reopened=readS3VersionedArchivedManagementJournal(folder,id);
        assert.ok(reopened.status==='available'&&reopened.version===2&&reopened.journal.status==='settled','artwork_archive_readback_failed');
        assert.deepEqual(reopened.journal,e,'artwork_archive_readback_changed');owner();};
    archived();checkJournal();const remaining=subset(temp,values);assert.equal(remaining.size,values.size,'artwork_archive_temporary_incomplete');
    // Archive is complete. Delete only exact, still-owned temporary records.
    // Leave intent/plan until the end; partial cleanup can be inspected later.
    // No retry, rollback, recursive deletion or catch/finally cleanup.
    for(const name of ['settlement.json','attempt.json','staged.json','plan.json','intent.json']){
        archived();checkRoot();const present=subset(temp,values);assert.deepEqual(present,remaining,'artwork_archive_temporary_revision_changed');
        const s=present.get(name);assert.ok(s,'artwork_archive_temporary_record_missing');
        const file=path.join(temp,name);owner();assert.equal(stamp(fs.lstatSync(file,{bigint:true}),values.get(name)!.length),s,'artwork_archive_file_changed');
        fs.unlinkSync(file);assert.ok(!exact(temp,name),'artwork_archive_cleanup_uncertain');remaining.delete(name);
    }
    archived();checkRoot();assert.equal(names(temp).length,0,'artwork_archive_temporary_not_empty');owner();fs.rmdirSync(temp);
    assert.ok(!exact(parent,id),'artwork_archive_cleanup_uncertain');archived();assert.equal(directory(parent),parentId,'artwork_archive_journal_parent_changed');
    assert.deepEqual(names(parent),[],'artwork_archive_other_operation_present');owner();fs.rmdirSync(parent);
    assert.ok(!exact(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),'artwork_archive_cleanup_uncertain');
    lease.release(()=>{archived();assert.ok(!exact(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),'artwork_archive_cleanup_uncertain');});
    return Object.freeze({operationId:id,sessionId:intent.identity.sessionId,folderName:intent.folderName,
        manifestSha256:intent.manifestSha256,historySha256:e.contentSha256,candidateTracks:e.plan.candidateTracks});
}

// R7E2B4B1: explicit reconciliation, never a new publication. A completed
// destination or an untouched original can be settled without library backups.
// Explicit disposition preserves complete unpublished output as history.
type RecoveryClassified=Extract<S3ArtworkRecoveryInspection,{status:'classified'}>;
export type S3RecoveredArtworkOperation=Readonly<{operationId:string;sessionId:string;folderName:string;
    outcome:'completed'|'not_attempted'|'not_published';historySha256:string}>;
const recoveringRoots=new Set<string>();
function recoveryRecords(e:S3ArtworkOperationEvidence):Map<string,Buffer>{
    const m=new Map<string,Buffer>([['plan.json',encode(e.plan)],['intent.json',encode(e.intent)]]);
    if(e.staged)m.set('staged.json',encode(e.staged));if(e.attempt)m.set('attempt.json',encode(e.attempt));
    if(e.settlement)m.set('settlement.json',encode(e.settlement));
    assert.deepEqual(parseS3ArtworkOperationEvidence(e.intent.operationId,m),e,'artwork_reconcile_evidence_changed');return m;
}
// The caller must ALREADY hold the independently established exclusive
// recovery admission, excluding the previous owner and competing recoverers.
// No timeout/PID guess, self-authorization or IPC/browser entry point here.
export function recoverS3InterruptedArtworkPublication(root:string,accepted:RecoveryClassified,
    assertExclusiveRecovery:()=>void,signal?:AbortSignal,disposition?:'retain_unpublished'):S3RecoveredArtworkOperation{
    assert.ok(path.isAbsolute(root)&&accepted?.status==='classified'&&accepted.version===2&&accepted.kind==='artwork_publication'&&
        typeof assertExclusiveRecovery==='function','artwork_reconcile_owner_required');
    root=path.resolve(root);const rootKey=process.platform==='win32'?key(root):root;
    assert.ok(!recoveringRoots.has(rootKey),'artwork_reconcile_already_active');recoveringRoots.add(rootKey);
    try{
        const exclusive=()=>{assertExclusiveRecovery();assert.ok(!signal?.aborted,'artwork_reconcile_cancelled');};
        exclusive();const captured=captureS3InterruptedArtworkPublication(root,signal);
        assert.deepEqual(captured.inspection,accepted,'artwork_reconcile_inspection_changed');
        const report=captured.inspection,i=captured.evidence.intent,id=report.operationId;
        const retaining=report.outputLocation==='stage'||report.outputLocation==='retained';
        assert.ok(report.outcome==='completed'&&report.outputLocation==='destination'||
            report.outcome==='not_attempted'&&report.outputLocation==='absent'||
            retaining&&report.outcome!=='completed'&&disposition==='retain_unpublished','artwork_reconcile_stage_disposition_required');
        if(retaining){
            assert.equal(process.platform,'win32','artwork_disposition_requires_windows');
            assert.ok(!captured.evidence.settlement||captured.evidence.staged,'artwork_reconcile_stage_marker_required');
        }
        const outcome=report.outcome;
        exclusive();const lease=adoptS3RecordingManagementLease(root,id,report.lockRevision,exclusive);
        const owner=()=>{lease.verify();};owner();
        const folder=path.join(root,i.folderName),{stage,destination}=s3ArtworkPublicationNames(i);
        const parent=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),temp=path.join(parent,id);
        const history=path.join(folder,S3_MANAGEMENT_HISTORY_DIRECTORY),archive=path.join(history,id);
        const retainedName=s3ArtworkRetainedOutputName(id),retained=path.join(history,retainedName),stagePath=path.join(folder,stage);
        let outputLocation=report.outputLocation;
        const originalGuard=(retaining?createS3RecordingManagementArtworkDispositionGuard:createS3RecordingManagementRecoveryArchiveGuard)(root,folder,captured.inventory,id,signal);
        const verifyOutput=(file:string)=>{
            const actual=captureS3RecordingManagementInventory(path.dirname(file),file,signal,'full');
            assert.equal(actual.directoryIdentity,report.outputDirectoryIdentity,'artwork_reconcile_output_changed');
            assert.deepEqual(actual.entries,captured.evidence.plan.entries.map(x=>({path:x.name,kind:'file',bytes:x.bytes,sha256:x.sha256})),'artwork_reconcile_output_changed');
            return actual;
        };
        let outputInventory=retaining?verifyOutput(outputLocation==='stage'?stagePath:retained):null;
        const proof=()=>{
            owner();assert.ok(exact(root,i.folderName),'artwork_reconcile_recording_missing');
            assert.equal(directory(folder),i.directoryIdentity,'artwork_reconcile_recording_changed');
            const r=resolveS3RecordingSession(root,{sessionId:i.identity.sessionId});
            assert.ok(r.status==='available'&&r.session.layout==='managed'&&r.session.folderName===i.folderName&&
                r.session.fullPath===path.join(folder,i.identity.telemetry.filename),'artwork_reconcile_identity_conflict');
            assert.deepEqual(r.session.identity,i.identity,'artwork_reconcile_identity_changed');
            if(retaining){
                assert.ok(!exact(folder,destination),'artwork_reconcile_destination_present');
                const hasRetained=exact(folder,S3_MANAGEMENT_HISTORY_DIRECTORY)&&exact(history,retainedName);
                assert.equal(exact(folder,stage),outputLocation==='stage','artwork_reconcile_stage_location_changed');
                assert.equal(hasRetained,outputLocation==='retained','artwork_reconcile_retained_location_changed');
                const file=outputLocation==='stage'?stagePath:retained;
                assert.equal(directory(file),report.outputDirectoryIdentity,'artwork_reconcile_output_changed');
                assertS3RecordingManagementInventoryCurrent(path.dirname(file),file,outputInventory!,signal);
            }else{
                assert.ok(!exact(folder,stage),'artwork_reconcile_stage_present');
                assert.ok(!exact(folder,S3_MANAGEMENT_HISTORY_DIRECTORY)||!exact(history,retainedName),'artwork_reconcile_retained_location_changed');
            }
            if(outcome==='completed'){
                assert.ok(exact(folder,destination),'artwork_reconcile_destination_missing');
                assert.equal(directory(path.join(folder,destination)),report.outputDirectoryIdentity,'artwork_reconcile_output_changed');
            }else assert.ok(!exact(folder,destination),'artwork_reconcile_destination_present');
            originalGuard();owner();
        };
        let e=captured.evidence,values=recoveryRecords(e);
        let parentId=exact(root,S3_MANAGEMENT_JOURNAL_DIRECTORY)?directory(parent):null;
        let tempId=parentId&&exact(parent,id)?directory(temp):null;
        const tempLocation=()=>{
            assert.equal(exact(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),parentId!==null,'artwork_reconcile_journal_location_changed');
            if(parentId!==null){assert.equal(directory(parent),parentId,'artwork_reconcile_journal_parent_changed');
                assert.deepEqual(names(parent),tempId===null?[]:[id],'artwork_reconcile_other_journal_present');
                if(tempId!==null)assert.equal(directory(temp),tempId,'artwork_reconcile_journal_changed');}
        };
        const readTemp=()=>{tempLocation();return tempId===null?new Map<string,string>():subset(temp,values);};
        proof();let remaining=readTemp();
        if(report.phase!=='archived'){
            assert.ok(tempId!==null&&remaining.size===values.size,'artwork_reconcile_journal_incomplete');
            const opened=readS3VersionedManagementJournal(root,id);
            assert.ok(opened.status==='available'&&opened.version===2,'artwork_reconcile_journal_unverified');
            assert.deepEqual(opened.journal,e,'artwork_reconcile_journal_changed');
            // A complete stage can exist before its marker was written. Record
            // its independently verified identity before settling non-publication.
            if(retaining&&!e.staged){
                assert.ok(!e.settlement&&!e.attempt&&outputLocation==='stage','artwork_reconcile_stage_marker_required');
                const prior=remaining,header={format:'StageS3-recording-management-journal',version:2,operationId:id,recordedUtc:new Date().toISOString(),kind:'artwork_publication'};
                const bytes=encode({...header,phase:'staged',intentSha256:hash(values.get('intent.json')!),planSha256:hash(values.get('plan.json')!),stageDirectoryIdentity:report.outputDirectoryIdentity});
                values=new Map(values).set('staged.json',bytes);const next=parseS3ArtworkOperationEvidence(id,values);
                const markerGuard=()=>{proof();const current=readTemp();
                    for(const [name,s] of prior)assert.equal(current.get(name),s,'artwork_reconcile_journal_changed');
                    assert.ok(current.size===prior.size||current.size===prior.size+1&&current.has('staged.json'),'artwork_reconcile_journal_changed');};
                markerGuard();assert.deepEqual(readTemp(),prior,'artwork_reconcile_journal_changed');
                writeNew(path.join(temp,'staged.json'),bytes,markerGuard);remaining=readTemp();
                assert.equal(remaining.size,values.size,'artwork_reconcile_stage_marker_unverified');
                const after=readS3VersionedManagementJournal(root,id);assert.ok(after.status==='available'&&after.version===2,'artwork_reconcile_stage_marker_unverified');
                assert.deepEqual(after.journal,next);e=next;
            }
            if(!e.settlement){
                const prior=remaining,header={format:'StageS3-recording-management-journal',version:2,operationId:id,recordedUtc:new Date().toISOString(),kind:'artwork_publication'};
                const bytes=encode({...header,phase:'settlement',intentSha256:hash(values.get('intent.json')!),
                    stagedSha256:e.staged?hash(values.get('staged.json')!):null,attemptSha256:e.attempt?hash(values.get('attempt.json')!):null,outcome});
                values=new Map(values).set('settlement.json',bytes);const next=parseS3ArtworkOperationEvidence(id,values);
                const markerGuard=()=>{proof();const current=readTemp();
                    for(const [name,s] of prior)assert.equal(current.get(name),s,'artwork_reconcile_journal_changed');
                    assert.ok(current.size===prior.size||current.size===prior.size+1&&current.has('settlement.json'),'artwork_reconcile_journal_changed');};
                markerGuard();assert.deepEqual(readTemp(),prior,'artwork_reconcile_journal_changed');
                writeNew(path.join(temp,'settlement.json'),bytes,markerGuard);
                remaining=readTemp();assert.equal(remaining.size,values.size,'artwork_reconcile_settlement_unverified');
                const after=readS3VersionedManagementJournal(root,id);
                assert.ok(after.status==='available'&&after.version===2,'artwork_reconcile_settlement_unverified');
                assert.deepEqual(after.journal,next,'artwork_reconcile_settlement_changed');e=next;
            }
        }
        assert.ok(e.status==='settled'&&e.settlement?.outcome===outcome,'artwork_reconcile_settlement_required');
        const verifyTemp=()=>{assert.deepEqual(readTemp(),remaining,'artwork_reconcile_temporary_revision_changed');};
        proof();verifyTemp();
        if(report.phase==='archived')assert.ok(exact(folder,S3_MANAGEMENT_HISTORY_DIRECTORY)&&exact(history,id),'artwork_reconcile_archive_missing');
        if(!exact(folder,S3_MANAGEMENT_HISTORY_DIRECTORY)){owner();fs.mkdirSync(history);}
        const historyId=directory(history);
        proof();verifyTemp();if(!exact(history,id)){owner();fs.mkdirSync(archive);}
        const archiveId=directory(archive);
        const archiveLocation=()=>{assert.equal(directory(history),historyId,'artwork_reconcile_history_changed');assert.equal(directory(archive),archiveId,'artwork_reconcile_archive_changed');};
        const readArchive=()=>{archiveLocation();return subset(archive,values);};
        let archivedRows=readArchive();
        if(report.phase==='archived')assert.equal(archivedRows.size,values.size,'artwork_reconcile_archive_incomplete');
        for(const [name,bytes] of values){
            proof();verifyTemp();assert.deepEqual(readArchive(),archivedRows,'artwork_reconcile_archive_changed');
            if(archivedRows.has(name))continue;
            const prior=archivedRows;
            const archiveGuard=()=>{proof();verifyTemp();const current=readArchive();
                for(const [n,s] of prior)assert.equal(current.get(n),s,'artwork_reconcile_archive_changed');
                assert.ok(current.size===prior.size||current.size===prior.size+1&&current.has(name),'artwork_reconcile_archive_changed');};
            writeNew(path.join(archive,name),bytes,archiveGuard);
            archivedRows=readArchive();assert.ok(archivedRows.size===prior.size+1&&archivedRows.has(name),'artwork_reconcile_archive_write_unverified');
        }
        const archived=()=>{proof();assert.equal(archivedRows.size,values.size,'artwork_reconcile_archive_incomplete');
            assert.deepEqual(readArchive(),archivedRows,'artwork_reconcile_archive_changed');
            const current=readS3VersionedArchivedManagementJournal(folder,id);
            assert.ok(current.status==='available'&&current.version===2,'artwork_reconcile_archive_unverified');assert.deepEqual(current.journal,e,'artwork_reconcile_archive_changed');owner();};
        archived();verifyTemp();
        // The settled archive is durable before this one create-only move.
        // If interrupted after the move, the next inspection admits only the
        // exact retained tree bound by staged.json and the archived plan.
        if(retaining&&outputLocation==='stage'){
            assert.ok(e.staged&&e.settlement?.outcome!=='completed','artwork_reconcile_stage_marker_required');
            assert.equal(e.staged.stageDirectoryIdentity,report.outputDirectoryIdentity,'artwork_reconcile_output_changed');
            assert.equal(directory(history),historyId);assert.ok(!exact(history,retainedName),'artwork_reconcile_retained_exists');
            archived();verifyTemp();owner();fs.renameSync(stagePath,retained);
            outputLocation='retained';outputInventory=verifyOutput(retained);
            archived();verifyTemp();
        }
        assert.ok(!retaining||outputLocation==='retained','artwork_reconcile_stage_disposition_required');
        if(tempId!==null){
            for(const name of ['settlement.json','attempt.json','staged.json','plan.json','intent.json']){
                archived();verifyTemp();const s=remaining.get(name);if(s===undefined)continue;
                const file=path.join(temp,name);owner();assert.equal(stamp(fs.lstatSync(file,{bigint:true}),values.get(name)!.length),s,'artwork_reconcile_temporary_changed');
                fs.unlinkSync(file);assert.ok(!exact(temp,name),'artwork_reconcile_cleanup_uncertain');remaining.delete(name);
            }
            archived();verifyTemp();assert.equal(names(temp).length,0,'artwork_reconcile_temporary_not_empty');owner();fs.rmdirSync(temp);
            assert.ok(!exact(parent,id),'artwork_reconcile_cleanup_uncertain');tempId=null;
        }
        if(parentId!==null){archived();verifyTemp();assert.deepEqual(names(parent),[],'artwork_reconcile_other_journal_present');owner();fs.rmdirSync(parent);
            assert.ok(!exact(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),'artwork_reconcile_cleanup_uncertain');parentId=null;}
        lease.release(()=>{archived();verifyTemp();assert.equal(parentId,null);});
        return Object.freeze({operationId:id,sessionId:i.identity.sessionId,folderName:i.folderName,outcome,historySha256:e.contentSha256});
    }finally{recoveringRoots.delete(rootKey);}
}
