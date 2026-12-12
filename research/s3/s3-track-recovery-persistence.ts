import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { acquireS3RecordingManagementLease, adoptS3RecordingManagementLease, S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY } from './s3-recording-management-journal';
import { s3RecoveryDirectoryStamp as directory, s3RecoveryNames as names, s3RecoveryExactName as exact,
    readS3RecoveryEvidenceFile as read, readS3RecoveryLock } from './s3-recording-management-recovery-inspection';
import { resolveS3RecordingSession } from './s3-recording-session-resolver';
import { resolveS3Reconstruction } from './s3-reconstruction-catalog';
import { reconstructionSegmentPath } from './s3-recording-reconstruction-contract';
import { readS3RecordingSessionIdentity } from './s3-recording-session-identity';
import { verifyS3ManagementFreshFile } from './s3-fresh-file-verification';
import { admitS3TrackRecoveryCompanion, prepareS3TrackRecoveryRevision, scanS3TrackRecoveryValidation,
    s3TrackRecoveryCompanionFilename, S3_TRACK_RECOVERY_MAX_BYTES } from './s3-track-recovery-companion';
import type { S3TrackRecoveryAcceptedRevision, S3TrackRecoveryChange, S3TrackRecoveryExpectedRevision,
    S3TrackRecoveryRecordingIdentity, S3TrackRecoveryValidationContext } from './s3-track-recovery-companion';

// Internal worker boundary, not an HTTP/IPC handler or a mutation CLI. The
// caller MUST hold explicit confirmation, local process ownership and the
// drained lifecycle for the entire call. Root lease and existing journal
// namespace exclude other management operations. No V1-V4 schema changes.
// The root lease always belongs to the configured recording root, including
// when the target is an independently copied reconstruction segment.
export const S3_TRACK_RECOVERY_REPLACEMENT_RECORD = 'track-recovery-replacement.json';
const LIMIT=32768, INTENT_LIMIT=4096;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const HASH=/^[a-f0-9]{64}$/;
const hash=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
const encode=(v:unknown)=>Buffer.from(JSON.stringify(v,null,2)+'\n');
const key=(v:string)=>v.normalize('NFC').toLowerCase();
const isHash=(v:unknown):v is string=>typeof v==='string'&&v.length===64&&HASH.test(v);
const isId=(v:unknown):v is string=>typeof v==='string'&&v.length===36&&UUID.test(v);
const stageName=(id:string)=>`.s3-track-recovery-${id}.tmp`;
const parent=(root:string)=>path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY);
const marker=(root:string)=>path.join(parent(root),S3_TRACK_RECOVERY_REPLACEMENT_RECORD);
const present=(dir:string,name:string)=>exact(names(dir,LIMIT),name);
function writeNew(file:string,bytes:Buffer,max:number):void {
    assert.ok(bytes.length>0&&bytes.length<=max,'track_recovery_write_limit');
    const fd=fs.openSync(file,'wx',0o600);let owned:fs.BigIntStats;
    try {owned=fs.fstatSync(fd,{bigint:true});fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
    const verified=verifyS3ManagementFreshFile(file,bytes,max);
    assert.ok(verified.dev===owned.dev&&verified.ino===owned.ino&&verified.mode===owned.mode,'track_recovery_written_identity_changed');
}
function optional(dir:string,name:string,max:number){return present(dir,name)?read(path.join(dir,name),max):null;}
function telemetryStamp(file:string):string{
    const s=fs.lstatSync(file,{bigint:true});assert.ok(s.isFile()&&!s.isSymbolicLink()&&s.nlink<=1n&&path.relative(file,fs.realpathSync(file))==='','track_recovery_unsafe_telemetry');
    return [s.dev,s.ino,s.mode,s.nlink,s.size].join(':');
}
export type S3TrackRecoverySegmentScope=Readonly<{reconstructionId:string;segmentId:string;manifestSha256:string}>;
export function parseS3TrackRecoveryScope(value:unknown):S3TrackRecoverySegmentScope {
    const v=value as S3TrackRecoverySegmentScope;
    assert.ok(v&&typeof v==='object'&&!Array.isArray(v)&&isId(v.reconstructionId)&&isId(v.segmentId)&&isHash(v.manifestSha256),'track_recovery_segment_scope_invalid');
    const scope={reconstructionId:v.reconstructionId,segmentId:v.segmentId,manifestSha256:v.manifestSha256};
    assert.deepEqual(v,scope,'track_recovery_segment_scope_shape');return Object.freeze(scope);
}
export function listS3TrackRecoverySegments(root:string,reconstructionId:string){
    const r=resolveS3Reconstruction(root,reconstructionId),manifestSha256=hash(JSON.stringify(r.manifest));
    const result=r.manifest.segments.map(s=>({filename:s.telemetry.filename,scope:{reconstructionId,segmentId:s.segmentId,manifestSha256}}));
    r.verify();return result;
}
function select(root:string,filename:string,scope?:S3TrackRecoverySegmentScope){
    s3TrackRecoveryCompanionFilename(filename);
    if(scope){
        const bound=parseS3TrackRecoveryScope(scope),r=resolveS3Reconstruction(root,bound.reconstructionId);
        assert.equal(hash(JSON.stringify(r.manifest)),bound.manifestSha256,'track_recovery_reconstruction_changed');
        const s=r.manifest.segments.find(x=>x.segmentId===bound.segmentId);
        assert.ok(s&&s.telemetry.filename===filename,'track_recovery_segment_not_admitted');
        const fullPath=reconstructionSegmentPath(r.entry.directory,s),folder=path.dirname(fullPath);
        directory(folder);directory(path.dirname(folder));directory(path.dirname(path.dirname(folder)));
        const id=readS3RecordingSessionIdentity(folder);
        if(s.sourceSessionId===null)assert.equal(id.status,'missing','track_recovery_legacy_segment_identity_changed');
        else {
            assert.ok(id.status==='available'&&id.identity.sessionId===s.sourceSessionId,'track_recovery_segment_identity_changed');
            assert.deepEqual(id.identity.telemetry,{filename,bytes:s.telemetry.bytes,sha256:s.telemetry.sha256});
        }
        r.verify();
        return {fullPath,folderName:r.entry.name,bytes:s.telemetry.bytes,identity:id.identity,segmentTelemetry:s.telemetry};
    }
    const r=resolveS3RecordingSession(root,{name:filename});
    assert.ok(r.status==='available','track_recovery_recording_not_admitted');
    return {...r.session,segmentTelemetry:null as null};
}
function captureSource(root:string,filename:string,scope?:S3TrackRecoverySegmentScope){
    const rootStamp=directory(root),session=select(root,filename,scope),file=session.fullPath,dir=path.dirname(file),dirStamp=directory(dir),before=telemetryStamp(file);
    if(!scope)assert.ok(dir===root||path.dirname(dir)===root,'track_recovery_invalid_recording_location');
    const context=scanS3TrackRecoveryValidation(file,session.identity?.sessionId??null);
    assert.equal(context.recordingIdentity.bytes,session.bytes,'track_recovery_source_changed');
    if(session.identity)assert.deepEqual(session.identity.telemetry,{filename,bytes:context.recordingIdentity.bytes,sha256:context.recordingIdentity.sha256},'track_recovery_session_binding_mismatch');
    if(session.segmentTelemetry){
        const t=session.segmentTelemetry;
        assert.equal(context.recordingIdentity.sha256,t.sha256,'track_recovery_segment_hash_mismatch');
        assert.equal(context.scan.telemetry.eventCount,t.events,'track_recovery_segment_events_mismatch');
        assert.equal(context.scan.telemetry.durationNs,t.durationNs,'track_recovery_segment_duration_mismatch');
        assert.equal(context.scan.telemetry.hasFinalFinishMarker,t.completion!=='interrupted','track_recovery_segment_completion_mismatch');
    }
    const verify=()=>{
        assert.equal(directory(root),rootStamp,'track_recovery_root_changed');
        assert.equal(directory(dir),dirStamp,'track_recovery_directory_changed');
        assert.equal(telemetryStamp(file),before,'track_recovery_source_changed');
        assert.deepEqual(select(root,filename,scope),session,'track_recovery_selection_changed');
    };
    verify();return {dir,file,context,session,verify};
}
type Source=ReturnType<typeof captureSource>;
type ReadFile=ReturnType<typeof read>;
function current(source:Source){return optional(source.dir,s3TrackRecoveryCompanionFilename(source.context.recordingIdentity.filename),S3_TRACK_RECOVERY_MAX_BYTES);}
function accepted(value:ReadFile|null,c:S3TrackRecoveryValidationContext):S3TrackRecoveryAcceptedRevision|null{return value?admitS3TrackRecoveryCompanion(value.bytes,c):null;}
function revision(value:S3TrackRecoveryAcceptedRevision|null):S3TrackRecoveryExpectedRevision{return {revision:value?.companion.revision??0,sha256:value?.sha256??null};}
function assertNoStage(source:Source,allowed?:string):void{
    assert.ok(names(source.dir,LIMIT).every(n=>!key(n).startsWith('.s3-track-recovery-')||n===allowed),'track_recovery_other_stage_present');
}
function assertClear(root:string):void{
    assert.ok(!present(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),'track_recovery_prior_operation_unresolved');
    assert.ok(!names(root,LIMIT).some(n=>key(n).startsWith('.s3-reconstruction-stage-')),'track_recovery_prior_stage_unresolved');
}
export type S3TrackRecoveryPreview=Readonly<{context:S3TrackRecoveryValidationContext;revision:S3TrackRecoveryExpectedRevision;accepted:S3TrackRecoveryAcceptedRevision|null}>;
// Trusted read-only preview. The writer repeats source and companion admission
// under its lease; the preview is not authority to mutate.
export function previewS3TrackRecoveryPersistence(root:string,filename:string,scope?:S3TrackRecoverySegmentScope):S3TrackRecoveryPreview{
    assert.ok(path.isAbsolute(root));root=path.resolve(root);assertClear(root);
    assert.ok(!present(root,S3_MANAGEMENT_LOCK_FILENAME),'track_recovery_management_busy');
    const source=captureSource(root,filename,scope);assertNoStage(source);
    const value=accepted(current(source),source.context);source.verify();assertClear(root);
    assert.ok(!present(root,S3_MANAGEMENT_LOCK_FILENAME),'track_recovery_management_busy');
    return {context:source.context,revision:revision(value),accepted:value};
}
// A narrow replacement intent, NOT a new management journal version. Keep it
// under the existing reserved journal parent so other operations fail closed.
// No absolute paths. Stage location is derived from the owned operation ID.
type Intent=Readonly<{format:'CuePoint-track-recovery-replacement';version:1;operationId:string;folderName:string|null;
    recordingIdentity:S3TrackRecoveryRecordingIdentity;previous:S3TrackRecoveryExpectedRevision;proposed:Readonly<{revision:number;sha256:string}>;scope?:S3TrackRecoverySegmentScope}>;
function parseIntent(bytes:Buffer):Intent{
    const v=JSON.parse(bytes.toString('utf8')) as Intent;
    assert.ok(v&&v.format==='CuePoint-track-recovery-replacement'&&v.version===1&&isId(v.operationId),'track_recovery_intent_invalid');
    const i=v.recordingIdentity,p=v.previous,n=v.proposed;
    assert.ok(i&&typeof i.filename==='string'&&Number.isSafeInteger(i.bytes)&&i.bytes>0&&i.bytes<=2*1024*1024*1024&&isHash(i.sha256)&&(i.sessionId===null||isId(i.sessionId)),'track_recovery_intent_source_invalid');
    s3TrackRecoveryCompanionFilename(i.filename);
    assert.ok(v.folderName===null||(typeof v.folderName==='string'&&v.folderName.length>0&&v.folderName.length<=255&&!/[\\/\x00-\x1f]/.test(v.folderName)&&v.folderName!=='.'&&v.folderName!=='..'),'track_recovery_intent_folder_invalid');
    assert.ok(p&&Number.isSafeInteger(p.revision)&&p.revision>=0&&p.revision<512&&(p.revision===0?p.sha256===null:isHash(p.sha256))&&n&&n.revision===p.revision+1&&isHash(n.sha256)&&n.sha256!==p.sha256,'track_recovery_intent_revision_invalid');
    const value:Intent={format:v.format,version:1,operationId:v.operationId,folderName:v.folderName,recordingIdentity:{filename:i.filename,bytes:i.bytes,sha256:i.sha256,sessionId:i.sessionId},previous:{revision:p.revision,sha256:p.sha256},proposed:{revision:n.revision,sha256:n.sha256},...(v.scope===undefined?{}:{scope:parseS3TrackRecoveryScope(v.scope)})};
    assert.ok(bytes.equals(encode(value)),'track_recovery_intent_noncanonical');return value;
}
function assertProposed(value:S3TrackRecoveryAcceptedRevision,intent:Intent,prior?:S3TrackRecoveryAcceptedRevision|null):void{
    assert.deepEqual(revision(value),intent.proposed,'track_recovery_proposed_revision_changed');
    assert.equal(value.companion.history[value.companion.history.length-1]?.operationId,intent.operationId,'track_recovery_proposed_operation_changed');
    if(prior!==undefined)assert.deepEqual(value.companion.history.slice(0,-1),prior?.companion.history??[],'track_recovery_history_not_append_only');
}
function verifyMarker(root:string,expected:ReadFile,stamp:string):void{
    assert.equal(directory(parent(root)),stamp,'track_recovery_intent_directory_changed');
    assert.deepEqual(names(parent(root),LIMIT),[S3_TRACK_RECOVERY_REPLACEMENT_RECORD],'track_recovery_other_journal_present');
    assert.deepEqual(read(marker(root),INTENT_LIMIT),expected,'track_recovery_intent_changed');
}
export type S3TrackRecoveryReplacementOutcome='previous_valid'|'completed'|'initial_not_created';
export type S3TrackRecoveryReplacementInspection=Readonly<{status:'idle'}>|Readonly<{status:'unresolved';reason:string}>|
    Readonly<{status:'classified';operationId:string;recordingIdentity:S3TrackRecoveryRecordingIdentity;outcome:S3TrackRecoveryReplacementOutcome;
        lockRevision:string|null;stagePresent:boolean;inspectionRevision:string;scope?:S3TrackRecoverySegmentScope}>;
type Classified=Extract<S3TrackRecoveryReplacementInspection,{status:'classified'}>;
function capture(root:string){
    const rootStamp=directory(root),stamp=directory(parent(root));
    assert.deepEqual(names(parent(root),LIMIT),[S3_TRACK_RECOVERY_REPLACEMENT_RECORD],'track_recovery_other_journal_present');
    const record=read(marker(root),INTENT_LIMIT),intent=parseIntent(record.bytes);
    const lock=present(root,S3_MANAGEMENT_LOCK_FILENAME)?readS3RecoveryLock(root):null;
    assert.ok(!lock||lock.id===intent.operationId,'track_recovery_lease_conflict');
    const source=captureSource(root,intent.recordingIdentity.filename,intent.scope);
    assert.deepEqual(source.context.recordingIdentity,intent.recordingIdentity,'track_recovery_source_changed');
    assert.equal(source.session.folderName,intent.folderName,'track_recovery_folder_changed');
    const name=stageName(intent.operationId),stageFile=path.join(source.dir,name);assertNoStage(source,name);
    const final=current(source),finalValue=accepted(final,source.context),stage=optional(source.dir,name,S3_TRACK_RECOVERY_MAX_BYTES);
    let outcome:S3TrackRecoveryReplacementOutcome;
    if(revision(finalValue).sha256===intent.proposed.sha256){
        assert.ok(finalValue&&!stage,'track_recovery_completed_with_stage');assertProposed(finalValue,intent);outcome='completed';
    }else{
        assert.deepEqual(revision(finalValue),intent.previous,'track_recovery_final_revision_ambiguous');
        outcome=finalValue?'previous_valid':'initial_not_created';
        if(stage)assertProposed(admitS3TrackRecoveryCompanion(stage.bytes,source.context),intent,finalValue);
    }
    assert.ok(lock||!stage,'track_recovery_stage_without_lease');
    const verify=(expectedStage:ReadFile|null=stage,expectedLock:typeof lock=lock)=>{
        assert.equal(directory(root),rootStamp,'track_recovery_root_changed');source.verify();verifyMarker(root,record,stamp);assertNoStage(source,name);
        assert.deepEqual(current(source),final,'track_recovery_final_changed');
        assert.deepEqual(optional(source.dir,name,S3_TRACK_RECOVERY_MAX_BYTES),expectedStage,'track_recovery_stage_changed');
        assert.deepEqual(present(root,S3_MANAGEMENT_LOCK_FILENAME)?readS3RecoveryLock(root):null,expectedLock,'track_recovery_lease_changed');
    };
    verify();
    const inspection:Classified={status:'classified',operationId:intent.operationId,recordingIdentity:intent.recordingIdentity,outcome,
        lockRevision:lock?.revision??null,stagePresent:stage!==null,inspectionRevision:hash(encode([rootStamp,stamp,record.revision,hash(record.bytes),lock,final?.revision??null,stage?.revision??null,outcome])),...(intent.scope===undefined?{}:{scope:intent.scope})};
    return {inspection,source,record,stamp,stage,stageFile,verify};
}
export function inspectS3TrackRecoveryReplacement(root:string):S3TrackRecoveryReplacementInspection{
    try{
        assert.ok(path.isAbsolute(root));root=path.resolve(root);directory(root);
        if(!present(root,S3_MANAGEMENT_JOURNAL_DIRECTORY)){
            assert.ok(!present(root,S3_MANAGEMENT_LOCK_FILENAME),'track_recovery_unidentified_lease');return {status:'idle'};
        }
        return capture(root).inspection;
    }catch(error){return {status:'unresolved',reason:String(error)};}
}
// Only after the owned lease has been released and the terminal state proven.
// Retain evidence on failure; never promote a staged file on recovery.
function cleanup(root:string,record:ReadFile,stamp:string,proof:()=>void):void{
    proof();assert.ok(!present(root,S3_MANAGEMENT_LOCK_FILENAME),'track_recovery_cleanup_lease_present');verifyMarker(root,record,stamp);
    fs.unlinkSync(marker(root));assert.equal(names(parent(root),LIMIT).length,0,'track_recovery_cleanup_unknown_entries');
    fs.rmdirSync(parent(root));assert.ok(!present(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),'track_recovery_cleanup_uncertain');
}
export class S3TrackRecoveryCleanRefusal extends Error {}
// Worker only. expectedIdentity and expected revision originate from a
// confirmed trusted preview. The source is regenerated under ownership.
export function replaceS3TrackRecoveryUnderDashboardLease(root:string,expectedIdentity:S3TrackRecoveryRecordingIdentity,
    expected:S3TrackRecoveryExpectedRevision,change:S3TrackRecoveryChange,assertExclusive:()=>void,scope?:S3TrackRecoverySegmentScope):S3TrackRecoveryAcceptedRevision{
    assert.ok(path.isAbsolute(root)&&typeof assertExclusive==='function','track_recovery_owner_required');root=path.resolve(root);
    assertExclusive();directory(root);assertClear(root);
    const lease=acquireS3RecordingManagementLease(root,assertExclusive);let intentStarting=false;
    try{
        lease.verify();assertClear(root);const source=captureSource(root,expectedIdentity.filename,scope);assertNoStage(source);
        assert.deepEqual(source.context.recordingIdentity,expectedIdentity,'track_recovery_source_changed');
        const previous=current(source),prior=accepted(previous,source.context);
        const next=prepareS3TrackRecoveryRevision(source.context,previous?.bytes??null,expected,change,lease.operationId,new Date().toISOString());
        const nextValue=admitS3TrackRecoveryCompanion(next,source.context);
        const intent:Intent={format:'CuePoint-track-recovery-replacement',version:1,operationId:lease.operationId,folderName:source.session.folderName,
            recordingIdentity:source.context.recordingIdentity,previous:revision(prior),proposed:{revision:nextValue.companion.revision,sha256:nextValue.sha256},...(scope===undefined?{}:{scope:parseS3TrackRecoveryScope(scope)})};
        const bytes=encode(intent);parseIntent(bytes);assertProposed(nextValue,intent,prior);
        const dest=path.join(source.dir,s3TrackRecoveryCompanionFilename(expectedIdentity.filename)),name=stageName(lease.operationId),stage=path.join(source.dir,name);
        const verifyPrevious=()=>{source.verify();assert.deepEqual(current(source),previous,'track_recovery_previous_changed');};
        lease.verify();verifyPrevious();assertClear(root);intentStarting=true;
        fs.mkdirSync(parent(root));const stamp=directory(parent(root));writeNew(marker(root),bytes,INTENT_LIMIT);
        const record=read(marker(root),INTENT_LIMIT);assert.ok(record.bytes.equals(bytes));verifyMarker(root,record,stamp);
        lease.verify();verifyPrevious();assertNoStage(source);writeNew(stage,next,S3_TRACK_RECOVERY_MAX_BYTES);
        // Independently regenerate the detector candidates from actual source
        // bytes after staging; never accept a caller-provided scan or revision.
        const fresh=captureSource(root,expectedIdentity.filename,scope);assert.deepEqual(fresh.context.recordingIdentity,expectedIdentity);
        const staged=read(stage,S3_TRACK_RECOVERY_MAX_BYTES);assertProposed(admitS3TrackRecoveryCompanion(staged.bytes,fresh.context),intent,prior);
        assert.ok(staged.bytes.equals(next),'track_recovery_stage_bytes_changed');
        lease.verify();verifyPrevious();fresh.verify();verifyMarker(root,record,stamp);assertNoStage(source,name);
        assert.deepEqual(read(stage,S3_TRACK_RECOVERY_MAX_BYTES),staged,'track_recovery_stage_changed');
        // Same-directory native replace under the R7F2 single-user barrier.
        // No delete-first, blind retry, or fallback copy. Ambiguous errors
        // retain the marker and lock for explicit inspection.
        fs.renameSync(stage,dest);
        const proof=()=>{source.verify();fresh.verify();verifyMarker(root,record,stamp);assertNoStage(source);
            const installed=current(source);assert.ok(installed&&installed.bytes.equals(next),'track_recovery_install_uncertain');
            assertProposed(admitS3TrackRecoveryCompanion(installed.bytes,fresh.context),intent,prior);};
        lease.verify();proof();lease.release(proof);
        cleanup(root,record,stamp,()=>{assertExclusive();proof();});return nextValue;
    }catch(error){
        if(!intentStarting){lease.release(()=>assertClear(root));throw new S3TrackRecoveryCleanRefusal(String(error));}
        throw error;
    }
}
// Explicit cleanup only. Reclassify under trusted ownership and compare the
// entire reviewed inspection. A valid old or new revision stays in place.
export function recoverS3TrackRecoveryReplacement(root:string,reviewed:Classified,assertExclusive:()=>void):S3TrackRecoveryReplacementOutcome{
    assert.ok(path.isAbsolute(root)&&typeof assertExclusive==='function'&&reviewed?.status==='classified','track_recovery_recovery_authorization_required');
    root=path.resolve(root);assertExclusive();const c=capture(root);assert.deepEqual(c.inspection,reviewed,'track_recovery_inspection_changed');
    if(reviewed.lockRevision!==null){
        const lease=adoptS3RecordingManagementLease(root,reviewed.operationId,reviewed.lockRevision,assertExclusive);
        lease.verify();c.verify();
        if(c.stage){fs.unlinkSync(c.stageFile);assert.ok(!present(c.source.dir,path.basename(c.stageFile)),'track_recovery_stage_cleanup_uncertain');}
        lease.release(()=>c.verify(null));
    }
    cleanup(root,c.record,c.stamp,()=>{assertExclusive();c.verify(null,null);});return reviewed.outcome;
}
