import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { adoptS3RecordingManagementLease,S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY } from './s3-recording-management-journal';
import { s3RecoveryDirectoryStamp as directory,s3RecoveryNames as names,s3RecoveryExactName as exact,
    readS3RecoveryLock,readS3RecoveryEvidenceFile as read } from './s3-recording-management-recovery-inspection';
import { isS3V4Id,s3V4StageName,S3_V4_STAGE_PREFIX,hashS3V4Record } from './s3-recording-reconstruction-operation-contract';
import type { S3V4Evidence,S3V4Outcome,S3V4RecordingBinding } from './s3-recording-reconstruction-operation-contract';
import { readS3V4Journal,classifyS3V4Move,settleS3V4Move,settleS3V4Journal,cleanupS3V4JournalAfterRelease } from './s3-recording-reconstruction-operation-journal';
import type { S3V4JournalRead } from './s3-recording-reconstruction-operation-journal';
import { bindS3ArchiveRecording,bindS3ArchiveTree,listS3ArchivedRecordings } from './s3-reconstruction-archive';
import { resolveS3RecordingSession } from './s3-recording-session-resolver';
import { scanS3Reconstructions } from './s3-reconstruction-catalog';
import { S3_RECONSTRUCTION_FILENAME } from './s3-recording-reconstruction-contract';
import { StageS3CompositeRecordingReplay } from './s3-composite-recording-replay';

// Read-only classification and explicit settlement. Never call the native
// publisher or replay a move. Only an identified, unpublished staging tree
// may be discarded, and only with separate operator authorization.
const LIMIT=32768;
const key=(v:string)=>v.normalize('NFC').toLowerCase();
type Journal=Extract<S3V4JournalRead,{status:'available'}>;
export type S3V4RecoveryStep=Readonly<{index:number;kind:'publish'|'archive'|'restore';source:string;destination:string;outcome:S3V4Outcome}>;
export type S3V4RecoveryClassified=Readonly<{status:'classified';version:4;operationId:string;kind:S3V4Evidence['intent']['kind'];
    journalRevision:string;lockRevision:string|null;terminal:boolean;stagePresent:boolean;steps:readonly S3V4RecoveryStep[]}>;
export type S3V4RecoveryInspection=S3V4RecoveryClassified|Readonly<{status:'unresolved';version:4;operationId:string|null;reason:string}>;
export type S3V4RecoveryResult=Readonly<{operationId:string;status:'settled'|'stage_retained';steps:readonly S3V4RecoveryStep[]}>;
type Capture=Readonly<{inspection:S3V4RecoveryClassified;journal:Journal;verify:()=>void;verifyStage:()=>void;stage:string}>;
function present(parent:string,name:string):boolean{return exact(names(parent,LIMIT),name);}
function identified(root:string,id:string){
    directory(root);const all=names(root,LIMIT),journalName=S3_MANAGEMENT_JOURNAL_DIRECTORY;
    assert.ok(exact(all,journalName),'v4_recovery_journal_missing');
    assert.deepEqual(names(path.join(root,journalName),LIMIT),[id],'v4_recovery_other_journal_evidence');
    const stages=all.filter(n=>key(n).startsWith(S3_V4_STAGE_PREFIX));
    assert.ok(stages.length===0||stages.length===1&&stages[0]===s3V4StageName(id),'v4_recovery_conflicting_stage');
    const lock=exact(all,S3_MANAGEMENT_LOCK_FILENAME)?readS3RecoveryLock(root):null;
    if(lock)assert.equal(lock.id,id,'v4_recovery_lock_operation_conflict');
    const row=readS3V4Journal(root,id);assert.ok(row.status==='available','v4_recovery_invalid_journal');
    assert.ok(lock||row.evidence.terminal,'v4_recovery_lease_missing_without_terminal');
    return {row,lock,stagePresent:stages.length===1};
}
function checkCancelled(signal?:AbortSignal):void{assert.ok(!signal?.aborted,'v4_recovery_cancelled');}
function bindRecording(parent:string,binding:S3V4RecordingBinding):()=>void{
    const resolved=resolveS3RecordingSession(parent,{name:binding.telemetryFilename});
    assert.ok(resolved.status==='available','v4_recovery_recording_unavailable');
    const bound=bindS3ArchiveRecording(parent,resolved.session);
    assert.deepEqual(bound.binding,binding,'v4_recovery_recording_identity_changed');
    const verify=()=>{bound.verifyAt(parent);const again=resolveS3RecordingSession(parent,{name:binding.telemetryFilename});
        assert.ok(again.status==='available'&&again.session.folderName===binding.folderName&&
            (again.session.identity?.sessionId??null)===binding.sessionId,'v4_recovery_recording_catalog_changed');};
    verify();return verify;
}
async function capture(root:string,id:string,decoderDirectory?:string,signal?:AbortSignal):Promise<Capture>{
    assert.ok(path.isAbsolute(root)&&isS3V4Id(id),'v4_recovery_invalid_selector');root=path.resolve(root);checkCancelled(signal);
    const {row,lock,stagePresent}=identified(root,id),e=row.evidence,intent=e.intent;
    const stage=path.join(root,s3V4StageName(id)),archive=path.join(root,'Archive');
    assert.ok(!stagePresent||!e.terminal&&intent.kind==='reconstruction_publication'&&e.stage&&directory(stage)===e.stage.directoryIdentity,'v4_recovery_unidentified_stage');
    const stageTree=stagePresent?bindS3ArchiveTree(stage):null;
    const verifyStage=()=>{assert.ok(stagePresent&&stageTree&&e.stage,'v4_recovery_stage_not_admitted');
        assert.ok(present(root,s3V4StageName(id)),'v4_recovery_stage_missing');assert.equal(directory(stage),e.stage.directoryIdentity);stageTree.verifyAt(stage);};
    const outcomeFor=(step:typeof e.steps[number]):S3V4Outcome=>{
        const settled=e.settlements.get(step.index)?.outcome;
        // Explicit discard may have removed the verified unpublished tree
        // after a not_moved settlement but before terminal journal creation.
        if(step.kind==='publish'&&settled==='not_moved'&&!present(root,s3V4StageName(id))){
            assert.ok(!present(root,step.destination),'v4_recovery_destination_conflict');return 'not_moved';}
        const outcome=classifyS3V4Move(root,e,step);
        assert.ok(outcome!=='ambiguous','v4_recovery_ambiguous_move: '+step.index);
        if(settled)assert.equal(outcome,settled,'v4_recovery_settlement_changed');return outcome;
    };
    const steps=e.steps.map<S3V4RecoveryStep>(s=>Object.freeze({index:s.index,kind:s.kind,source:s.source,destination:s.destination,outcome:outcomeFor(s)}));
    const proofs:(()=>void)[]=[];
    const archiveGuard=()=>{assert.ok(listS3ArchivedRecordings(root).status==='available'&&present(root,'Archive'),'v4_recovery_archive_unavailable');};
    if(intent.kind==='reconstruction_publication'){
        const publish=steps[0];assert.equal(publish.kind,'publish');
        if(publish.outcome==='completed'){
            assert.ok(!stagePresent,'v4_recovery_publication_stage_conflict');
            const destination=path.join(root,intent.destinationName),manifestFile=path.join(destination,S3_RECONSTRUCTION_FILENAME);
            const before=read(manifestFile,1024*1024);
            assert.equal(hashS3V4Record(before.bytes),intent.manifestSha256,'v4_recovery_manifest_changed');
            const replay=await StageS3CompositeRecordingReplay.open(destination,decoderDirectory,signal);
            assert.equal(replay.manifest.reconstructionId,intent.reconstructionId,'v4_recovery_reconstruction_identity_changed');
            const verify=()=>{replay.verify();const current=read(manifestFile,1024*1024);
                assert.ok(current.revision===before.revision&&current.bytes.equals(before.bytes),'v4_recovery_manifest_changed');
                const catalog=scanS3Reconstructions(root);
                assert.ok(catalog.entries.some(s=>s.reconstructionId===intent.reconstructionId&&s.directory===destination),'v4_recovery_reconstruction_catalog_conflict');};
            verify();proofs.push(verify);
        }else{
            assert.ok(!present(root,intent.destinationName),'v4_recovery_destination_conflict');
            proofs.push(()=>assert.ok(!present(root,intent.destinationName),'v4_recovery_destination_conflict'));
        }
        for(const [i,binding] of intent.sources.entries()){
            checkCancelled(signal);const moved=steps.find(s=>s.index===i+1)?.outcome==='completed';
            if(moved){archiveGuard();proofs.push(archiveGuard);}
            proofs.push(bindRecording(moved?archive:root,binding));
        }
    }else{
        const restored=steps[0].outcome==='completed';archiveGuard();proofs.push(archiveGuard);
        proofs.push(bindRecording(restored?root:archive,intent.source));
    }
    // Verification after hashing is metadata/identity based. No repeated
    // full audio or recording-tree hash in the same recovery admission.
    const verify=()=>{checkCancelled(signal);assert.equal(directory(root),intent.rootIdentity,'v4_recovery_root_changed');
        for(const proof of proofs)proof();
        for(const [i,s] of e.steps.entries()){
            // Once explicitly discarded, a failed publication's known stage
            // may be absent. The caller settles its attempt BEFORE discard.
            if(s.kind==='publish'&&steps[i].outcome==='not_moved'&&!present(root,s3V4StageName(id))){
                assert.ok(!present(root,s.destination),'v4_recovery_destination_conflict');continue;}
            assert.equal(outcomeFor(s),steps[i].outcome,'v4_recovery_move_changed');
        }
        const currentStages=names(root,LIMIT).filter(n=>key(n).startsWith(S3_V4_STAGE_PREFIX));
        assert.ok(currentStages.length===0||stagePresent&&currentStages.length===1&&currentStages[0]===s3V4StageName(id),'v4_recovery_conflicting_stage');
        if(currentStages.length)verifyStage();
    };
    verify();const again=identified(root,id);
    assert.equal(again.row.revision,row.revision,'v4_recovery_journal_changed');assert.deepEqual(again.lock,lock,'v4_recovery_lock_changed');
    assert.equal(again.stagePresent,stagePresent,'v4_recovery_stage_changed');
    const inspection:S3V4RecoveryClassified=Object.freeze({status:'classified',version:4,operationId:id,kind:intent.kind,
        journalRevision:row.revision,lockRevision:lock?.revision??null,terminal:!!e.terminal,stagePresent,steps:Object.freeze(steps)});
    return {inspection,journal:row,verify,verifyStage,stage};
}
// V4-only entry point. Version dispatch in the existing dashboard must
// positively identify V4 before calling this, not reinterpret old journals.
export async function inspectS3V4Recovery(root:string,decoderDirectory?:string,signal?:AbortSignal):Promise<S3V4RecoveryInspection>{
    let id:string|null=null;
    try{assert.ok(path.isAbsolute(root));root=path.resolve(root);
        assert.ok(present(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),'v4_recovery_journal_missing');
        const rows=names(path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),LIMIT);
        assert.ok(rows.length===1&&isS3V4Id(rows[0]),'v4_recovery_unidentified_journal');id=rows[0];
        return (await capture(root,id,decoderDirectory,signal)).inspection;
    }catch(error){return Object.freeze({status:'unresolved',version:4,operationId:id,reason:String(error)});}
}
export async function recoverS3V4Operation(root:string,accepted:S3V4RecoveryClassified,discardStage:boolean,
    assertExclusive:()=>void,decoderDirectory?:string,signal?:AbortSignal):Promise<S3V4RecoveryResult>{
    assert.ok(path.isAbsolute(root)&&accepted.status==='classified'&&accepted.version===4&&typeof discardStage==='boolean'&&typeof assertExclusive==='function','v4_recovery_authorization_required');
    root=path.resolve(root);assertExclusive();
    const c=await capture(root,accepted.operationId,decoderDirectory,signal);assertExclusive();
    assert.deepEqual(c.inspection,accepted,'v4_recovery_inspection_changed');
    const result=(status:S3V4RecoveryResult['status']):S3V4RecoveryResult=>Object.freeze({operationId:accepted.operationId,status,steps:accepted.steps});
    // Keep the identified stage and journal intact unless specifically
    // authorized to discard. Never automatically finish publication.
    if(accepted.stagePresent&&!discardStage)return result('stage_retained');
    const proof=()=>{assertExclusive();c.verify();};
    let journal=c.journal;const id=accepted.operationId;
    if(accepted.lockRevision===null){
        assert.ok(journal.evidence.terminal&&!accepted.stagePresent,'v4_recovery_terminal_required');
        cleanupS3V4JournalAfterRelease(root,id,journal.revision,assertExclusive,proof);return result('settled');
    }
    const lease=adoptS3RecordingManagementLease(root,id,accepted.lockRevision,assertExclusive);
    const guard=()=>{lease.verify();proof();lease.verify();};
    guard();
    if(!journal.evidence.terminal){
        for(const step of accepted.steps){
            if(step.outcome==='not_attempted'||journal.evidence.settlements.has(step.index))continue;
            journal=settleS3V4Move(root,lease,journal.revision,step.index,step.outcome,guard);
        }
        if(accepted.stagePresent){
            assert.ok(discardStage,'v4_recovery_discard_not_authorized');guard();c.verifyStage();
            // Only the exact, bounded, verified unpublished tree belonging
            // to this operation; never remove original or published folders.
            fs.rmSync(c.stage,{recursive:true,force:false});
            assert.ok(!present(root,s3V4StageName(id)),'v4_recovery_discard_uncertain');
        }
        journal=settleS3V4Journal(root,lease,journal.revision,guard);
    }
    lease.release(proof);cleanupS3V4JournalAfterRelease(root,id,journal.revision,assertExclusive,proof);
    return result('settled');
}
