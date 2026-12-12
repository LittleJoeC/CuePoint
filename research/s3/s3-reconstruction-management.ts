import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { acquireS3RecordingManagementLease,S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import type { S3RecordingManagementLease } from './s3-recording-management-lease';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY } from './s3-recording-management-journal';
import { s3RecoveryDirectoryStamp as directory,s3RecoveryNames as names,s3RecoveryExactName as exact } from './s3-recording-management-recovery-inspection';
import { resolveS3RecordingSession,scanS3RecordingSessions } from './s3-recording-session-resolver';
import { validateS3RecordingReconstruction,reconstructionFileStamp } from './s3-recording-reconstruction-contract';
import { assertS3ReconstructionDestinationAvailable,publishS3ReconstructionUnderV4Lease } from './s3-reconstruction-publication';
import type { S3ReconstructionPublicationRequest,S3ReconstructionPublicationResult } from './s3-reconstruction-publication';
import { hashS3V4Record,s3V4Header,encodeS3V4Record,parseS3V4Intent,S3_V4_STAGE_PREFIX } from './s3-recording-reconstruction-operation-contract';
import type { S3V4Intent } from './s3-recording-reconstruction-operation-contract';
import { prepareS3V4Journal,markS3V4Attempt,classifyS3V4Move,settleS3V4Move,settleS3V4Journal,cleanupS3V4JournalAfterRelease } from './s3-recording-reconstruction-operation-journal';
import type { S3V4JournalRead } from './s3-recording-reconstruction-operation-journal';
import { assertS3ArchiveMoveAdmission,bindS3ArchiveRecording,bindS3ArchiveTree,ensureS3SourceArchive,selectS3ArchivedRecording,S3_SOURCE_ARCHIVE_NAME } from './s3-reconstruction-archive';
import type { S3ArchivedRecording,S3BoundArchiveRecording } from './s3-reconstruction-archive';

import { managementStage } from './s3-management-progress';
import type { S3ManagementProgressSink } from './s3-management-progress';

// Worker-only mutation boundary. The future dashboard caller must already
// hold explicit operator authorization, local process ownership and a
// drained lifecycle. No renderer paths, automatic retries or rollback.
type Journal=Extract<S3V4JournalRead,{status:'available'}>;
const ROOT_LIMIT=32768;
const key=(s:string)=>s.normalize('NFC').toLowerCase();
export type S3ProtectedReconstructionResult=S3ReconstructionPublicationResult & Readonly<{
    operationId:string;archiveOriginals:boolean;archived:readonly string[];remainingActive:readonly string[]}>;
// This typed refusal is only emitted after verifying that intent never began
// and the owned lease has been released. It is not used for uncertain writes.
export class S3V4CleanRefusal extends Error {}
export type S3ArchivedRestorationResult=Readonly<{operationId:string;folderName:string;name:string;outcome:'completed'|'not_moved';warnings:readonly string[]}>;
function assertNoJournalOrStage(root:string):void{
    assert.ok(!names(root,ROOT_LIMIT).some(n=>key(n)===S3_MANAGEMENT_JOURNAL_DIRECTORY||key(n).startsWith(S3_V4_STAGE_PREFIX)),'v4_prior_operation_unresolved');
}
function acquire(root:string,assertExclusive:()=>void):S3RecordingManagementLease{
    // Node's POSIX directory rename can replace an existing empty directory.
    // Use the same Windows-only native move policy as R7 managed rename.
    assert.equal(process.platform,'win32','v4_management_requires_windows');
    assert.ok(path.isAbsolute(root)&&typeof assertExclusive==='function','management_owner_required');
    assertExclusive();directory(root);assertNoJournalOrStage(root);
    assert.ok(!names(root,ROOT_LIMIT).some(n=>key(n)===S3_MANAGEMENT_LOCK_FILENAME),'v4_prior_lease_unresolved');
    return acquireS3RecordingManagementLease(root,assertExclusive);
}
function checkCancelled(signal?:AbortSignal):void{assert.ok(!signal?.aborted,'v4_operation_cancelled');}
function finish(root:string,lease:S3RecordingManagementLease,journal:Journal,assertExclusive:()=>void,proof:()=>void):void{
    const terminal=settleS3V4Journal(root,lease,journal.revision,proof);
    lease.release(proof);
    cleanupS3V4JournalAfterRelease(root,lease.operationId,terminal.revision,assertExclusive,proof);
}
function checkedIntent(lease:S3RecordingManagementLease,value:S3V4Intent):S3V4Intent{
    return parseS3V4Intent(encodeS3V4Record(value),lease.operationId);
}
type PreparedMove=Readonly<{source:string;destination:string;admit:()=>void;verifyAt:(outcome:'completed'|'not_moved')=>void}>;
function prepareMove(root:string,bound:S3BoundArchiveRecording,direction:'archive'|'restore'):PreparedMove{
    const {sourceParent,destinationParent}=assertS3ArchiveMoveAdmission(root,bound,direction),folderName=bound.binding.folderName;
    assert.ok(folderName!==null);const source=path.join(sourceParent,folderName),destination=path.join(destinationParent,folderName);
    const si=directory(sourceParent),di=directory(destinationParent),tree=bindS3ArchiveTree(source);
    const parents=()=>{assert.equal(directory(sourceParent),si,'v4_move_source_parent_changed');assert.equal(directory(destinationParent),di,'v4_move_destination_parent_changed');};
    const admit=()=>{parents();assert.deepEqual(assertS3ArchiveMoveAdmission(root,bound,direction),{sourceParent,destinationParent});tree.verifyAt(source);parents();};
    const verifyAt=(outcome:'completed'|'not_moved')=>{
        parents();const parent=outcome==='completed'?destinationParent:sourceParent,location=outcome==='completed'?destination:source;
        bound.verifyAt(parent);tree.verifyAt(location);
        const r=resolveS3RecordingSession(parent,{name:bound.binding.telemetryFilename});
        assert.ok(r.status==='available'&&r.session.folderName===folderName&&(r.session.identity?.sessionId??null)===bound.binding.sessionId,'v4_move_catalog_refused');
        parents();
    };
    admit();return Object.freeze({source,destination,admit,verifyAt});
}
function executeMove(root:string,lease:S3RecordingManagementLease,journal:Journal,index:number,move:PreparedMove,assertBeforeMove:()=>void):
    Readonly<{journal:Journal;outcome:'completed'|'not_moved';warning:string|null;proof:()=>void}>{
    const admit=()=>{lease.verify();assertBeforeMove();move.admit();lease.verify();};
    journal=markS3V4Attempt(root,lease,journal.revision,index,admit);
    admit();let warning:string|null=null;
    // One native move only. A thrown NAS call is not itself evidence of
    // failure. Classify actual locations and settle only a verified outcome.
    try{fs.renameSync(move.source,move.destination);}catch(error){warning=String(error);}
    lease.verify();const step=journal.evidence.steps.find(s=>s.index===index);assert.ok(step);
    const outcome=classifyS3V4Move(root,journal.evidence,step);
    assert.ok(outcome==='completed'||outcome==='not_moved','v4_move_outcome_ambiguous');
    const proof=()=>move.verifyAt(outcome);
    journal=settleS3V4Move(root,lease,journal.revision,index,outcome,proof);
    return Object.freeze({journal,outcome,warning,proof});
}

// Separate from the compatible R8 diagnostic publisher. All source identities
// and paths are supplied by the trusted reconstruction draft. The caller's
// lifecycle admission must remain held until terminal cleanup finishes.
export async function publishS3ProtectedReconstruction(request:S3ReconstructionPublicationRequest,archiveOriginals:boolean,
    assertExclusive:()=>void,decoderDirectory?:string,signal?:AbortSignal,progress?:S3ManagementProgressSink):Promise<S3ProtectedReconstructionResult>{
    assert.ok(path.isAbsolute(request.root)&&path.isAbsolute(request.sourceRoot)&&path.isAbsolute(request.audioFile)&&typeof archiveOriginals==='boolean','v4_publication_request_invalid');
    const root=path.resolve(request.root),audioFile=path.resolve(request.audioFile);assert.equal(path.resolve(request.sourceRoot),root,'v4_publication_source_root_mismatch');
    managementStage(progress,'prepare_reconstruction');
    const manifest=validateS3RecordingReconstruction(request.manifest),lease=acquire(root,assertExclusive);let intentStarting=false;
    try{
        checkCancelled(signal);assertS3ReconstructionDestinationAvailable(root,request.destinationName,manifest.reconstructionId);
        const catalog=scanS3RecordingSessions(root);assert.equal(catalog.status,'available');
        const owner=catalog.entries.find(e=>e.folderName!==null&&path.dirname(e.fullPath)===path.dirname(audioFile));
        assert.ok(owner&&owner.folderName!==null,'v4_audio_owner_unavailable');
        const ownerFolder=owner.folderName,ownerDirectory=path.join(root,ownerFolder),ownerStamp=directory(ownerDirectory);
        assert.ok(exact(names(root,ROOT_LIMIT),ownerFolder)&&exact(names(ownerDirectory,4096),manifest.audio.filename),'v4_audio_owner_path_changed');
        assert.equal(audioFile,path.join(ownerDirectory,manifest.audio.filename));
        assert.equal(path.relative(audioFile,fs.realpathSync(audioFile)),'','v4_audio_redirected');
        const audioStamp=reconstructionFileStamp(audioFile);assert.equal(fs.lstatSync(audioFile,{bigint:true}).size,BigInt(manifest.audio.bytes),'v4_audio_length_changed');
        const sources=manifest.segments.map(s=>{
            checkCancelled(signal);lease.verify();const r=resolveS3RecordingSession(root,{name:s.telemetry.filename});
            assert.ok(r.status==='available'&&(r.session.identity?.sessionId??null)===s.sourceSessionId,'v4_source_unavailable');
            return bindS3ArchiveRecording(root,r.session,s.telemetry);
        });
        const verifySources=()=>{
            lease.verify();checkCancelled(signal);assert.equal(directory(ownerDirectory),ownerStamp,'v4_audio_owner_changed');
            assert.equal(reconstructionFileStamp(audioFile),audioStamp,'v4_audio_changed');
            assert.deepEqual(resolveS3RecordingSession(root,{name:owner.name}),{status:'available',reason:null,session:owner},'v4_audio_owner_changed');
            for(const s of sources){s.verifyAt(root);const r=resolveS3RecordingSession(root,{name:s.binding.telemetryFilename});
                assert.ok(r.status==='available'&&r.session.folderName===s.binding.folderName&&(r.session.identity?.sessionId??null)===s.binding.sessionId,'v4_source_catalog_changed');}
        };
        const intent=checkedIntent(lease,{...s3V4Header(lease.operationId,'reconstruction_publication'),kind:'reconstruction_publication',phase:'intent',rootIdentity:directory(root),
            destinationName:request.destinationName,reconstructionId:manifest.reconstructionId,manifestSha256:hashS3V4Record(Buffer.from(JSON.stringify(manifest)+'\n')),
            archiveOriginals,sources:sources.map(s=>s.binding),audio:{folderName:ownerFolder,filename:manifest.audio.filename,bytes:manifest.audio.bytes,sha256:manifest.audio.sha256}});
        verifySources();assertS3ReconstructionDestinationAvailable(root,request.destinationName,manifest.reconstructionId);
        intentStarting=true;let journal=prepareS3V4Journal(root,lease,intent);
        managementStage(progress,'publish_reconstruction');
        const published=await publishS3ReconstructionUnderV4Lease({...request,root,sourceRoot:root,audioFile,manifest},lease,journal,verifySources,decoderDirectory,signal);
        journal=published.journal;
        const warnings=[...published.publication.warnings],archived:string[]=[],remainingActive:string[]=[],proofs:(()=>void)[]=[];
        const archiveParent=path.join(root,S3_SOURCE_ARCHIVE_NAME);
        let archiveReady=false;
        if(archiveOriginals&&sources.some(s=>s.binding.folderName!==null)){
            try{checkCancelled(signal);published.verifyPublished();ensureS3SourceArchive(root,lease.verify);archiveReady=true;}
            catch(error){warnings.push('Originals not archived: '+String(error));}
        }
        if(archiveOriginals)managementStage(progress,'archive_originals');
        for(const [i,s] of sources.entries()){
            const name=s.binding.folderName??s.binding.telemetryFilename;
            if(archiveOriginals&&s.binding.folderName===null)warnings.push(name+': flat legacy recording left active.');
            if(!archiveOriginals||!archiveReady||s.binding.folderName===null||signal?.aborted){
                if(archiveReady&&signal?.aborted)warnings.push(name+': archive cancelled before attempt.');
                remainingActive.push(name);proofs.push(()=>s.verifyAt(root));continue;
            }
            let move:PreparedMove;
            // A read-only admission refusal is a settled skipped move. Never
            // treat a failure after attempt recording as a harmless skip.
            try{lease.verify();published.verifyPublished();move=prepareMove(root,s,'archive');}
            catch(error){warnings.push(name+': not archived: '+String(error));remainingActive.push(name);proofs.push(()=>s.verifyAt(root));continue;}
            const moved=executeMove(root,lease,journal,i+1,move,published.verifyPublished);journal=moved.journal;proofs.push(moved.proof);
            if(moved.outcome==='completed'){archived.push(name);assert.equal(path.dirname(move.destination),archiveParent);}
            else{remainingActive.push(name);warnings.push(name+': not archived; original remains active.');}
            if(moved.warning)warnings.push(name+': '+moved.warning);
        }
        const proof=()=>{published.verifyPublished();for(const verify of proofs)verify();};
        managementStage(progress,'settle_reconstruction');
        finish(root,lease,journal,assertExclusive,proof);
        return Object.freeze({...published.publication,operationId:lease.operationId,archiveOriginals,archived:Object.freeze(archived),remainingActive:Object.freeze(remainingActive),warnings:Object.freeze(warnings)});
    }catch(error){
        // Before durable intent, a predictable refusal can release its own
        // lease. After intent starts, leave evidence intact for V4 recovery.
        if(!intentStarting){lease.release(()=>assertNoJournalOrStage(root));throw new S3V4CleanRefusal(String(error));}
        throw error;
    }
}
export function restoreS3ArchivedRecording(root:string,folderName:string,assertExclusive:()=>void,progress?:S3ManagementProgressSink,expected?:S3ArchivedRecording):S3ArchivedRestorationResult{
    managementStage(progress,'restore_archived_recording');
    assert.ok(path.isAbsolute(root),'v4_absolute_root_required');root=path.resolve(root);const lease=acquire(root,assertExclusive);let intentStarting=false;
    try{
        const selected=selectS3ArchivedRecording(root,folderName);
        if(expected)assert.deepEqual({folderName:selected.folderName,name:selected.name,bytes:selected.bytes,sessionId:selected.identity?.sessionId??null},expected,'v4_archived_selection_changed');
        const bound=bindS3ArchiveRecording(path.join(root,S3_SOURCE_ARCHIVE_NAME),selected);
        const move=prepareMove(root,bound,'restore');assert.equal(bound.binding.folderName,folderName);
        const intent=checkedIntent(lease,{...s3V4Header(lease.operationId,'archived_recording_restoration'),kind:'archived_recording_restoration',phase:'intent',rootIdentity:directory(root),source:{...bound.binding,folderName}});
        lease.verify();move.admit();intentStarting=true;const journal=prepareS3V4Journal(root,lease,intent);
        const moved=executeMove(root,lease,journal,0,move,()=>{});
        finish(root,lease,moved.journal,assertExclusive,moved.proof);
        return Object.freeze({operationId:lease.operationId,folderName,name:selected.name,outcome:moved.outcome,warnings:Object.freeze(moved.warning?[moved.warning]:[])});
    }catch(error){if(!intentStarting){lease.release(()=>assertNoJournalOrStage(root));throw new S3V4CleanRefusal(String(error));}throw error;}
}
