import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { acquireS3RecordingManagementLease, isS3ManagementFolderName } from './s3-recording-management-lease';
import { resolveS3RecordingSession, scanS3RecordingSessions } from './s3-recording-session-resolver';
import { reconstructionDirectoryStamp, reconstructionFileStamp, reconstructionSegmentPath, validateS3RecordingReconstruction, S3_RECONSTRUCTION_FILENAME } from './s3-recording-reconstruction-contract';
import type { S3RecordingReconstructionV1 } from './s3-recording-reconstruction-contract';
import { StageS3CompositeRecordingReplay } from './s3-composite-recording-replay';
import { scanS3Reconstructions } from './s3-reconstruction-catalog';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY } from './s3-recording-management-journal';
import { S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import type { S3RecordingManagementLease } from './s3-recording-management-lease';
import { readS3V4Journal,recordS3V4Stage,markS3V4Attempt,settleS3V4Move } from './s3-recording-reconstruction-operation-journal';
import { hashS3V4Record,s3V4StageName } from './s3-recording-reconstruction-operation-contract';
import type { S3V4JournalRead } from './s3-recording-reconstruction-operation-journal';
import { readS3RecoveryEvidenceFile } from './s3-recording-management-recovery-inspection';
import { copyS3AdmittedTrackRecoveryCompanion } from './s3-track-recovery-replay';

type V4Journal=Extract<S3V4JournalRead,{status:'available'}>;
type ProtectedPublication={lease:S3RecordingManagementLease;journal:V4Journal;verifySources:()=>void;verifyPublished?:()=>void};

export type S3ReconstructionPublicationRequest=Readonly<{
    root:string; destinationName:string; sourceRoot:string; audioFile:string;
    // Already accepted alignment and exact source/audio identities, never
    // inferred from the filenames or from an untrusted browser request.
    manifest:S3RecordingReconstructionV1;
}>;
export type S3ReconstructionPublicationResult=Readonly<{directory:string;reconstructionId:string;warnings:readonly string[]}>;
const key=(s:string)=>s.normalize('NFC').toLowerCase();
function exists(file:string):boolean{try{fs.lstatSync(file);return true;}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return false;throw e;}}
function assertAbsent(root:string,name:string):void{
    const d=fs.opendirSync(root);let count=0;
    try{for(let e=d.readSync();e!==null;e=d.readSync()){
        assert.ok(++count<=32768,'reconstruction_root_entry_limit');assert.notEqual(key(e.name),key(name),'reconstruction_destination_exists');
    }}finally{d.closeSync();}
}
// Read-only create-only destination admission, used before durable V4 intent
// and repeated by the publisher under the same lifecycle ownership.
export function assertS3ReconstructionDestinationAvailable(root:string,name:string,reconstructionId:string):void{
    assert.ok(isS3ManagementFolderName(name)&&key(name)!=='archive','reconstruction_invalid_folder_name');
    assert.ok(!/^StageS3-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{6}$/i.test(name),'reconstruction_reserved_folder_name');
    assertAbsent(root,name);
    const singles=scanS3RecordingSessions(root);
    assert.equal(singles.status,'available');
    assert.ok(!singles.entries.some(e=>e.identity?.sessionId===reconstructionId)&&!singles.refusals.some(e=>e.sessionId===reconstructionId),'reconstruction_duplicate_identity');
    const catalog=scanS3Reconstructions(root);
    assert.ok(!catalog.entries.some(e=>e.reconstructionId===reconstructionId),'reconstruction_duplicate_identity');
    assert.ok(!catalog.refusals.some(e=>e.reconstructionId===reconstructionId),'reconstruction_duplicate_identity');
}
function copyRegular(source:string,destination:string):void{
    const before=reconstructionFileStamp(source);
    fs.copyFileSync(source,destination,fs.constants.COPYFILE_EXCL);
    assert.equal(reconstructionFileStamp(source),before,'reconstruction_copy_source_changed');
    assert.equal(fs.lstatSync(destination,{bigint:true}).size,fs.lstatSync(source,{bigint:true}).size,'reconstruction_copy_size_mismatch');
}
// Companion bytes are preserved as evidence; existing readers decide whether
// they are valid. Do not traverse links or copy unrelated recordings/audio.
function copyCompanion(source:string,destination:string,budget:{remaining:number},depth=0):void{
    assert.ok(--budget.remaining>=0&&depth<=16,'reconstruction_companion_limit');
    const st=fs.lstatSync(source,{bigint:true});assert.ok(!st.isSymbolicLink(),'reconstruction_companion_link');
    if(st.isFile()){
        // Empty damaged companions can still be retained as evidence.
        if(st.size===0n){fs.copyFileSync(source,destination,fs.constants.COPYFILE_EXCL);return;}
        copyRegular(source,destination);return;
    }
    assert.ok(st.isDirectory(),'reconstruction_companion_type');
    const before=reconstructionDirectoryStamp(source);fs.mkdirSync(destination);
    const d=fs.opendirSync(source);try{for(let e=d.readSync();e!==null;e=d.readSync())copyCompanion(path.join(source,e.name),path.join(destination,e.name),budget,depth+1);}finally{d.closeSync();}
    assert.equal(reconstructionDirectoryStamp(source),before,'reconstruction_companion_directory_changed');
}
// Explicit, create-only publication under the caller's existing local process
// ownership and drained lifecycle. A staging failure never changes originals.
// The only published mutation is one directory rename under the root lease.
// Run from an admitted offline operation/worker, not a replay tick or HTTP
// request with arbitrary paths. No automatic cleanup of uncertain publication.
export async function publishS3Reconstruction(request:S3ReconstructionPublicationRequest,
    assertHeld:()=>void,decoderDirectory?:string,signal?:AbortSignal):Promise<S3ReconstructionPublicationResult>{
    return publishCore(request,assertHeld,decoderDirectory,signal);
}

// Only the admitted V4 worker may call this path. The caller owns the lease
// and durable intent before stage creation. No nested lease or stage cleanup
// is permitted here; V4 recovery owns all uncertain evidence.
export async function publishS3ReconstructionUnderV4Lease(request:S3ReconstructionPublicationRequest,
    lease:S3RecordingManagementLease,journal:V4Journal,verifySources:()=>void,decoderDirectory?:string,signal?:AbortSignal):
    Promise<Readonly<{publication:S3ReconstructionPublicationResult;journal:V4Journal;verifyPublished:()=>void}>>{
    const context:ProtectedPublication={lease,journal,verifySources};
    const publication=await publishCore(request,lease.verify,decoderDirectory,signal,context);
    const accepted=context.journal;
    assert.equal(accepted.evidence.settlements.get(0)?.outcome,'completed','v4_publication_not_settled');
    // The core independently admitted the composite at its final location.
    // Retain that exact operation-scoped admission instead of rehashing it
    // for every subsequent source move or settlement.
    const verifyPublished=context.verifyPublished;assert.ok(verifyPublished);
    return Object.freeze({publication,journal:accepted,verifyPublished});
}

async function publishCore(request:S3ReconstructionPublicationRequest,
    assertHeld:()=>void,decoderDirectory?:string,signal?:AbortSignal,v4?:ProtectedPublication):Promise<S3ReconstructionPublicationResult>{
    assert.ok(typeof assertHeld==='function');assertHeld();
    assert.ok(path.isAbsolute(request.root)&&path.isAbsolute(request.sourceRoot)&&path.isAbsolute(request.audioFile),'reconstruction_absolute_path_required');
    const root=path.resolve(request.root),sourceRoot=path.resolve(request.sourceRoot),audioFile=path.resolve(request.audioFile);
    assert.ok(isS3ManagementFolderName(request.destinationName)&&key(request.destinationName)!=='archive','reconstruction_invalid_folder_name');
    // Generated legacy names are reserved by the existing resolver.
    assert.ok(!/^StageS3-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{6}$/i.test(request.destinationName),'reconstruction_reserved_folder_name');
    const manifest=validateS3RecordingReconstruction(request.manifest);
    assert.equal(path.basename(audioFile),manifest.audio.filename,'reconstruction_audio_name_mismatch');
    const rootStamp=reconstructionDirectoryStamp(root),sourceStamp=reconstructionDirectoryStamp(sourceRoot);
    const held=()=>{assertHeld();assert.ok(!signal?.aborted,'decode_cancelled');assert.equal(reconstructionDirectoryStamp(root),rootStamp);assert.equal(reconstructionDirectoryStamp(sourceRoot),sourceStamp);};
    const destination=path.join(root,request.destinationName);
    const encoded=Buffer.from(JSON.stringify(manifest)+'\n');
    const verifyV4=()=>{
        if(!v4)return;
        v4.lease.verify();assert.equal(v4.lease.root,root);assert.equal(sourceRoot,root);
        const current=readS3V4Journal(root,v4.lease.operationId);
        assert.ok(current.status==='available'&&current.revision===v4.journal.revision,'v4_journal_revision_changed');
        const intent=current.evidence.intent;
        assert.ok(intent.kind==='reconstruction_publication'&&!current.evidence.terminal,'v4_publication_intent_required');
        assert.equal(intent.destinationName,request.destinationName);assert.equal(intent.reconstructionId,manifest.reconstructionId);
        assert.equal(intent.manifestSha256,hashS3V4Record(encoded));
        assert.equal(path.join(root,intent.audio.folderName,intent.audio.filename),audioFile);
        assert.equal(intent.audio.sha256,manifest.audio.sha256);assert.equal(intent.audio.bytes,manifest.audio.bytes);
        assert.deepEqual(intent.sources.map(s=>[s.telemetryFilename,s.telemetryBytes,s.telemetrySha256,s.sessionId]),
            manifest.segments.map(s=>[s.telemetry.filename,s.telemetry.bytes,s.telemetry.sha256,s.sourceSessionId]));
    };
    const checkNew=()=>{
        held();if(v4)verifyV4();else assert.ok(!exists(path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY)),'reconstruction_unresolved_management_journal');
        assertS3ReconstructionDestinationAvailable(root,request.destinationName,manifest.reconstructionId);
    };
    checkNew();
    if(v4){assert.equal(v4.journal.evidence.stage,null);assert.equal(v4.journal.evidence.attempts.size,0);v4.verifySources();}
    else assert.ok(!exists(path.join(root,S3_MANAGEMENT_LOCK_FILENAME)),'reconstruction_management_lease_exists');
    const stage=path.join(root,v4?s3V4StageName(v4.lease.operationId):'.s3-reconstruction-stage-'+randomUUID());
    assertAbsent(root,path.basename(stage));fs.mkdirSync(stage);
    if(v4)v4.journal=recordS3V4Stage(root,v4.lease,v4.journal.revision);
    const stageStamp=reconstructionDirectoryStamp(stage);const warnings:string[]=[];
    const recoveryDigests=new Map<string,string|null>();
    const verifyRecovery=(replay:StageS3CompositeRecordingReplay)=>{
        for(const s of replay.trackRecoveryReports)assert.equal(s.report?.accepted?.sha256??null,recoveryDigests.get(s.segmentId),
            'reconstruction_track_recovery_copy_not_admitted');
        replay.assertTrackRecoveryCurrent();
    };
    let uncertain=false,published=false;
    try{
        const verifyStage=()=>{held();assert.equal(reconstructionDirectoryStamp(stage),stageStamp,'reconstruction_stage_changed');};
        verifyStage();copyRegular(audioFile,path.join(stage,manifest.audio.filename));
        for(const s of manifest.segments){
            verifyStage();
            const resolved=resolveS3RecordingSession(sourceRoot,s.sourceSessionId===null?{name:s.telemetry.filename}:{sessionId:s.sourceSessionId});
            assert.ok(resolved.status==='available','reconstruction_original_source_unavailable');
            const original=resolved.session;
            assert.equal(original.name,s.telemetry.filename);assert.equal(original.bytes,s.telemetry.bytes);
            assert.equal(original.identity?.sessionId??null,s.sourceSessionId,'reconstruction_original_identity_mismatch');
            const folder=path.dirname(original.fullPath),before=reconstructionDirectoryStamp(folder);
            const target=reconstructionSegmentPath(stage,s),targetFolder=path.dirname(target);fs.mkdirSync(targetFolder,{recursive:true});
            copyRegular(original.fullPath,target);
            if(s.sourceSessionId!==null)copyRegular(path.join(folder,'session.json'),path.join(targetFolder,'session.json'));
            const stem=s.telemetry.filename.slice(0,-6);
            const companions=[stem+'.metadata.json',stem+'.artwork',stem+'.recovered-artwork'];
            if(original.layout!=='legacy_flat')companions.push('Repair History');
            for(const name of companions){
                const from=path.join(folder,name),to=path.join(targetFolder,name);
                if(!exists(from))continue;
                try{copyCompanion(from,to,{remaining:32768});}catch(error){
                    // Optional damaged/unreadable companions do not prevent
                    // useful recovery. Any incomplete copy stays unpublished.
                    fs.rmSync(to,{recursive:true,force:true});warnings.push(s.segmentId+'/'+name+': '+String(error));
                }
            }
            const recovery=copyS3AdmittedTrackRecoveryCompanion(original.fullPath,target,{filename:s.telemetry.filename,
                bytes:s.telemetry.bytes,sha256:s.telemetry.sha256,sessionId:s.sourceSessionId});
            recoveryDigests.set(s.segmentId,recovery.sha256);
            if(recovery.warning)warnings.push(s.segmentId+'/track-recovery: '+recovery.warning);
            assert.equal(reconstructionDirectoryStamp(folder),before,'reconstruction_original_folder_changed');
        }
        verifyStage();
        const fd=fs.openSync(path.join(stage,S3_RECONSTRUCTION_FILENAME),'wx',0o600);
        try{fs.writeFileSync(fd,encoded);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
        // The real composite admission verifies all required copied bytes,
        // decoder evidence, indexes and accepted alignment before publication.
        const replay=await StageS3CompositeRecordingReplay.open(stage,decoderDirectory,signal);
        assert.deepEqual(replay.currentAudioIdentity,manifest.audio,'reconstruction_publication_current_audio_changed');
        checkNew();replay.verify();verifyStage();verifyRecovery(replay);
        if(v4){
            const admission=()=>{checkNew();v4.verifySources();replay.verify();verifyStage();verifyRecovery(replay);};
            v4.journal=markS3V4Attempt(root,v4.lease,v4.journal.revision,0,admission);
            admission();fs.renameSync(stage,destination);published=true;
            assert.equal(reconstructionDirectoryStamp(destination),stageStamp,'reconstruction_publication_uncertain');
            assert.ok(!exists(stage),'reconstruction_publication_uncertain');
            // Independent final-location admission, including exact manifest,
            // telemetry, audio and the real replay engine. Never authorize an
            // archive move on a stage-only validation receipt.
            const final=await StageS3CompositeRecordingReplay.open(destination,decoderDirectory,signal);
            assert.deepEqual(final.currentAudioIdentity,manifest.audio,'reconstruction_publication_current_audio_changed');
            assert.deepEqual(final.manifest,manifest,'v4_published_manifest_changed');verifyRecovery(final);
            const verifyFinal=()=>{final.verify();verifyRecovery(final);assert.equal(reconstructionDirectoryStamp(destination),stageStamp);
                assert.ok(readS3RecoveryEvidenceFile(path.join(destination,S3_RECONSTRUCTION_FILENAME),encoded.length).bytes.equals(encoded),'v4_published_manifest_bytes_changed');
                assert.ok(!exists(stage),'reconstruction_publication_uncertain');};
            const proof=()=>{held();verifyV4();verifyFinal();};
            // The final guard cannot refer to a mutable journal revision after
            // the publication settlement has been advanced by archive moves.
            v4.journal=settleS3V4Move(root,v4.lease,v4.journal.revision,0,'completed',proof);
            v4.verifyPublished=verifyFinal;
            return Object.freeze({directory:destination,reconstructionId:manifest.reconstructionId,warnings:Object.freeze(warnings)});
        }
        const lease=acquireS3RecordingManagementLease(root,assertHeld);
        try{
            lease.verify();checkNew();replay.verify();verifyStage();
            uncertain=true;fs.renameSync(stage,destination);published=true;
            // The stage's identity must now name the published directory.
            assert.equal(reconstructionDirectoryStamp(destination),stageStamp,'reconstruction_publication_uncertain');
            assert.ok(!exists(stage),'reconstruction_publication_uncertain');
            uncertain=false;
        }catch(error){
            // A failed rename with the unchanged stage and absent destination
            // is a settled non-publication; ambiguous outcomes retain the lock.
            if(!published&&exists(stage)&&!exists(destination)&&reconstructionDirectoryStamp(stage)===stageStamp)uncertain=false;
            if(!uncertain)lease.release(()=>{});
            throw error;
        }
        lease.release(()=>{assert.ok(published&&!uncertain);});
        return Object.freeze({directory:destination,reconstructionId:manifest.reconstructionId,warnings:Object.freeze(warnings)});
    }finally{
        if(!v4&&!published&&!uncertain&&exists(stage)&&reconstructionDirectoryStamp(stage)===stageStamp)fs.rmSync(stage,{recursive:true,force:true});
    }
}
