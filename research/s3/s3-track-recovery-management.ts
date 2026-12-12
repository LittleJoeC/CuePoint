import * as assert from 'node:assert/strict';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { listS3TrackRecoverySegments, parseS3TrackRecoveryScope, previewS3TrackRecoveryPersistence } from './s3-track-recovery-persistence';
import type { S3TrackRecoveryReplacementInspection, S3TrackRecoverySegmentScope } from './s3-track-recovery-persistence';
import { s3TrackRecoveryCompanionFilename } from './s3-track-recovery-companion';
import type { S3TrackRecoveryRecordingIdentity, S3TrackRecoveryExpectedRevision, S3TrackRecoveryChange, S3TrackRecoveryHistoryEntry } from './s3-track-recovery-companion';
import type { S3ReplayTrackRecovery } from './s3-track-recovery-replay';

// Private management protocol. This discriminator is not a new V1–V4 journal
// version. The persistent replacement record and companion remain V1.
export type S3TrackRecoveryClassified=Extract<S3TrackRecoveryReplacementInspection,{status:'classified'}>&Readonly<{kind:'track_recovery_replacement';version:'track_recovery_v1';reason:null}>;
export type S3TrackRecoveryInspection=S3TrackRecoveryClassified|Readonly<{status:'unresolved';version:'track_recovery_v1';operationId:null;reason:string}>;
export type S3TrackRecoverySelection=Readonly<{filename:string;scope?:S3TrackRecoverySegmentScope}>;
export type S3TrackRecoveryManagementRequest=Readonly<{kind:'change_track_recovery';identity:S3TrackRecoveryRecordingIdentity;expected:S3TrackRecoveryExpectedRevision;change:S3TrackRecoveryChange;scope?:S3TrackRecoverySegmentScope}>|
    Readonly<{kind:'recover_track_recovery';inspection:S3TrackRecoveryClassified}>;
const uuid=(v:unknown):v is string=>typeof v==='string'&&v.length===36&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
const sha=(v:unknown):v is string=>typeof v==='string'&&v.length===64&&/^[a-f0-9]{64}$/.test(v);
function object(v:unknown):Record<string,unknown>{assert.ok(v&&typeof v==='object'&&!Array.isArray(v),'track_recovery_request_invalid');return v as Record<string,unknown>;}
function exact<T>(raw:unknown,bound:T):T{assert.deepEqual(raw,bound,'track_recovery_request_shape_invalid');return Object.freeze(bound);}
function filename(v:unknown):string{assert.ok(typeof v==='string');s3TrackRecoveryCompanionFilename(v);return v;}
function identity(v:unknown):S3TrackRecoveryRecordingIdentity{
    const o=object(v);assert.ok(typeof o.bytes==='number'&&Number.isSafeInteger(o.bytes)&&o.bytes>0&&o.bytes<=2*1024*1024*1024&&sha(o.sha256)&&(o.sessionId===null||uuid(o.sessionId)),'track_recovery_identity_invalid');
    return exact(v,{filename:filename(o.filename),bytes:o.bytes,sha256:o.sha256,sessionId:o.sessionId as string|null});
}
function expected(v:unknown):S3TrackRecoveryExpectedRevision{
    const o=object(v);assert.ok(typeof o.revision==='number'&&Number.isSafeInteger(o.revision)&&o.revision>=0&&o.revision<512&&(o.revision===0?o.sha256===null:sha(o.sha256)),'track_recovery_revision_invalid');
    return exact(v,{revision:o.revision,sha256:o.sha256 as string|null});
}
export function parseS3TrackRecoveryChange(v:unknown):S3TrackRecoveryChange{
    const o=object(v);if(o.action==='restore_uncorrected')return exact(v,{action:'restore_uncorrected'} as const);
    assert.ok((o.action==='apply'||o.action==='reverse')&&Array.isArray(o.correctionIds)&&o.correctionIds.length>0&&o.correctionIds.length<=1024&&o.correctionIds.every(sha)&&new Set(o.correctionIds).size===o.correctionIds.length,'track_recovery_change_invalid');
    return exact(v,{action:o.action,correctionIds:Object.freeze([...o.correctionIds] as string[])});
}
export function parseS3TrackRecoverySelection(v:unknown):S3TrackRecoverySelection{
    const o=object(v);return exact(v,{filename:filename(o.filename),...(o.scope===undefined?{}:{scope:parseS3TrackRecoveryScope(o.scope)})});
}
export function parseS3TrackRecoveryManagementRequest(v:unknown):S3TrackRecoveryManagementRequest{
    const o=object(v);
    if(o.kind==='change_track_recovery')return exact(v,{kind:o.kind,identity:identity(o.identity),expected:expected(o.expected),change:parseS3TrackRecoveryChange(o.change),...(o.scope===undefined?{}:{scope:parseS3TrackRecoveryScope(o.scope)})});
    assert.equal(o.kind,'recover_track_recovery');const i=object(o.inspection);
    assert.ok(i.status==='classified'&&i.kind==='track_recovery_replacement'&&i.version==='track_recovery_v1'&&i.reason===null&&uuid(i.operationId)&&sha(i.inspectionRevision)&&typeof i.stagePresent==='boolean'&&(sha(i.lockRevision)||i.lockRevision===null&&!i.stagePresent)&&
        (i.outcome==='completed'||i.outcome==='previous_valid'||i.outcome==='initial_not_created'),'track_recovery_inspection_invalid');
    const inspection:S3TrackRecoveryClassified=exact(i,{status:'classified',kind:'track_recovery_replacement',version:'track_recovery_v1',reason:null,operationId:i.operationId,recordingIdentity:identity(i.recordingIdentity),outcome:i.outcome,lockRevision:i.lockRevision as string|null,stagePresent:i.stagePresent,inspectionRevision:i.inspectionRevision,...(i.scope===undefined?{}:{scope:parseS3TrackRecoveryScope(i.scope)})});
    return exact(v,{kind:'recover_track_recovery',inspection});
}
export function underlyingS3TrackRecoveryInspection(i:S3TrackRecoveryClassified):Extract<S3TrackRecoveryReplacementInspection,{status:'classified'}>{
    const {kind:_kind,version:_version,reason:_reason,...rest}=i;return rest;
}
export type S3TrackRecoveryReview=Readonly<{status:'ready';selection:S3TrackRecoverySelection;identity:S3TrackRecoveryRecordingIdentity;revision:S3TrackRecoveryExpectedRevision;detectorVersion:string;
    findings:readonly Readonly<{id:string;type:string;status:string;reason:string;deck:string;title:string|null;artist:string|null;effectiveNs:string|null;evidenceCount:number;accepted:boolean;active:boolean}>[];
    prematureComplete:number;history:readonly S3TrackRecoveryHistoryEntry[];timingAuthorized:false}>;
type Refused=Readonly<{status:'refused';reason:string}>;
export type S3TrackRecoveryReviewResult=S3TrackRecoveryReview|Refused;
export type S3TrackRecoverySegmentsResult=Readonly<{status:'available';entries:readonly S3TrackRecoverySelection[]}>|Refused;
function review(root:string,raw:unknown):S3TrackRecoveryReview{
    const selection=parseS3TrackRecoverySelection(raw),p=previewS3TrackRecoveryPersistence(root,selection.filename,selection.scope),scan=p.context.scan;
    const corrections=new Map(p.accepted?.companion.corrections.map(c=>[c.id,c])??[]);
    return {status:'ready',selection,identity:p.context.recordingIdentity,revision:p.revision,detectorVersion:scan.detectorVersion,prematureComplete:scan.prematureComplete,
        findings:scan.findings.map(f=>({id:f.id,type:f.type,status:f.status,reason:f.reason,deck:f.deck,title:f.title,artist:f.artist,effectiveNs:f.effective?.virtualTimeNs??null,evidenceCount:f.evidence.length,accepted:corrections.has(f.id),active:corrections.get(f.id)?.active??false})),history:p.accepted?.companion.history??[],timingAuthorized:false};
}
// Review data is not a validation context or a mutation grant. The worker
// regenerates exact evidence under the root lease before every write.
export function assertS3TrackRecoveryReviewed(request:Extract<S3TrackRecoveryManagementRequest,{kind:'change_track_recovery'}>,review:S3TrackRecoveryReview|null):void{
    assert.ok(review&&review.status==='ready','track_recovery_fresh_review_required');
    assert.deepEqual(request.identity,review.identity,'track_recovery_review_identity_changed');assert.deepEqual(request.expected,review.revision,'track_recovery_review_revision_changed');assert.deepEqual(request.scope,review.selection.scope,'track_recovery_review_scope_changed');
    const change=parseS3TrackRecoveryChange(request.change),active=review.findings.filter(f=>f.active);
    if(change.action==='restore_uncorrected'){assert.ok(active.length,'track_recovery_no_active_corrections');return;}
    for(const id of change.correctionIds){const f=review.findings.find(f=>f.id===id);assert.ok(f&&f.status==='qualified'&&(change.action==='apply'?!f.active:f.active),'track_recovery_review_selection_invalid');}
}
const TAG='S3_TRACK_RECOVERY_REVIEW_V1';
type Job=Readonly<{tag:typeof TAG;root:string;request:Readonly<{kind:'preview';selection:S3TrackRecoverySelection}>|Readonly<{kind:'segments';reconstructionId:string}>}>;
function run(root:string,request:Job['request']):Promise<S3TrackRecoveryReviewResult|S3TrackRecoverySegmentsResult>{
    assert.ok(isMainThread,'track_recovery_review_owner_required');
    return new Promise((resolve,reject)=>{
        const worker=new Worker(__filename,{workerData:{tag:TAG,root,request} satisfies Job});let result:S3TrackRecoveryReviewResult|S3TrackRecoverySegmentsResult|null=null,error:Error|null=null;
        worker.on('message',value=>{if(result||!value||!['ready','refused','available'].includes(value.status))error??=Error('track_recovery_review_protocol_invalid');else result=value;});
        worker.once('error',e=>{error??=e instanceof Error?e:Error(String(e));});worker.once('exit',code=>{if(error||code!==0||!result)reject(error??Error('track_recovery_review_exit_unverified'));else resolve(result);});
    });
}
export async function previewS3TrackRecoveryInWorker(root:string,selection:S3TrackRecoverySelection):Promise<S3TrackRecoveryReviewResult>{
    const r=await run(root,{kind:'preview',selection:parseS3TrackRecoverySelection(selection)});assert.ok(r.status==='ready'||r.status==='refused');return r;
}
export async function listS3TrackRecoverySegmentsInWorker(root:string,reconstructionId:string):Promise<S3TrackRecoverySegmentsResult>{
    assert.ok(uuid(reconstructionId));const r=await run(root,{kind:'segments',reconstructionId});assert.ok(r.status==='available'||r.status==='refused');return r;
}
if(require.main===module){
    assert.ok(!isMainThread&&parentPort&&workerData?.tag===TAG,'track_recovery_review_worker_required');
    const job=workerData as Job;let result:S3TrackRecoveryReviewResult|S3TrackRecoverySegmentsResult;
    try{result=job.request.kind==='preview'?review(job.root,job.request.selection):{status:'available',entries:listS3TrackRecoverySegments(job.root,job.request.reconstructionId)};}
    catch(error){result={status:'refused',reason:String(error).slice(0,2048)};}
    parentPort.postMessage(result);parentPort.close();
}
// O(1) per report during ordinary status polling; no repeated detector scan,
// evidence serialization, filesystem access or companion reread.
type Summary=Readonly<{qualified:number;ambiguous:number;insufficient:number;active:number;unavailable:number}>;
const summaries=new WeakMap<S3ReplayTrackRecovery,Summary>();
export function summarizeS3TrackRecovery(reports:readonly (S3ReplayTrackRecovery|null)[]):Summary|null{
    if(!reports.length)return null;let qualified=0,ambiguous=0,insufficient=0,active=0,unavailable=0;
    for(const report of reports){if(!report){unavailable++;continue;}let s=summaries.get(report);
        if(!s){s={qualified:report.scan?.qualified??0,ambiguous:report.scan?.ambiguous??0,insufficient:report.scan?.insufficient??0,active:report.accepted?.companion.corrections.filter(c=>c.active).length??0,unavailable:report.status==='ready'?0:1};summaries.set(report,s);}
        qualified+=s.qualified;ambiguous+=s.ambiguous;insufficient+=s.insufficient;active+=s.active;unavailable+=s.unavailable;
    }return {qualified,ambiguous,insufficient,active,unavailable};
}
