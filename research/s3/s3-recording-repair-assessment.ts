import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { inspectS3RecordingHealthDetail } from './s3-recording-health-detail';
import type { S3RecordingHealthDetail } from './s3-recording-health-detail';
import { resolveS3RecordingSession } from './s3-recording-session-resolver';
import type { S3RecordingSessionSelector, S3ResolvedRecordingSession } from './s3-recording-session-resolver';
import { captureS3RecordingManagementInventory, assertS3RecordingManagementInventoryCurrent } from './s3-recording-management-inventory';
import type { S3ManagementInventory } from './s3-recording-management-inventory';
import { reportS3Indeterminate } from './s3-processing-progress';
import type { S3ProgressSink } from './s3-processing-progress';

// R7E1: explicit read-only worker-side assessment. The health readers retain
// their validation policies. Inventory binding is historical evidence, not
// an atomic filesystem snapshot, authorization, or a persisted repair receipt.
type Health = Extract<S3RecordingHealthDetail,{status:'inspected'}>;
export type S3RepairFindings = Readonly<{
    telemetry:'preserve_verified'|'preserve_interrupted'|'unverified_preserve';
    metadata:'captured_display_only'|'missing'|'refused'|'uninspected';
    artwork:'complete_for_metadata'|'review_local_candidates'|'preserve_existing_recovery'|'missing_or_incomplete'|'refused'|'uninspected';
    artworkCoverage:Readonly<{metadataTracks:number;captured:number;recovered:number;uncovered:number}>|null;
    audio:'validated'|'supply_supported_audio'|'choose_audio'|'refused';
    calibration:'preserve_valid'|'prepare_calibration_preview'|'choose_binding'|'refused_preserve'|'blocked_pending_operation'|'uninspected';
}>;
// Only the validated display catalog's disjoint captured/recovered counts
// are used. Coverage is of admitted metadata tracks, NOT every played track.
export function assessS3RepairFindings(health:Health):S3RepairFindings {
    const strict=health.base.strictTelemetry;
    const verified=strict.status==='available';
    const telemetry:S3RepairFindings['telemetry']=!verified?'unverified_preserve':strict.completion==='interrupted'?'preserve_interrupted':'preserve_verified';
    const summary=health.base.companions.summary;
    let metadata:S3RepairFindings['metadata']='uninspected';
    let artwork:S3RepairFindings['artwork']='uninspected';
    let artworkCoverage:S3RepairFindings['artworkCoverage']=null;
    if(health.base.companions.status==='inspected'&&summary){
        metadata=summary.metadataStatus==='available'?'captured_display_only':summary.metadataStatus;
        if(summary.metadataStatus==='available'){
            const {tracks,savedArtworkTracks:captured,recoveredArtworkTracks:recovered}=summary;
            assert.ok([tracks,captured,recovered].every(n=>Number.isSafeInteger(n)&&n>=0)&&captured+recovered<=tracks,'repair_artwork_coverage_inconsistent');
            const uncovered=tracks-captured-recovered;
            artworkCoverage=Object.freeze({metadataTracks:tracks,captured,recovered,uncovered});
            if(summary.artworkStatus==='refused'||summary.recoveryStatus==='refused')artwork='refused';
            else if(uncovered===0)artwork='complete_for_metadata';
            else if(summary.recoveryStatus==='available')artwork='preserve_existing_recovery';
            else if(verified&&summary.metadataVersion===2&&summary.recoveryStatus==='missing')artwork='review_local_candidates';
            else artwork='missing_or_incomplete';
        }else artwork=summary.metadataStatus==='refused'?'refused':'missing_or_incomplete';
    }else if(health.base.companions.status==='refused'){metadata='refused';artwork='refused';}
    const a=health.audioValidation.status;
    const audio:S3RepairFindings['audio']=a==='validated_wav'||a==='decoded_flac'?'validated':a==='missing'||a==='unsupported'?'supply_supported_audio':a==='ambiguous'?'choose_audio':'refused';
    const c=health.calibration.status;
    const calibration:S3RepairFindings['calibration']=c==='available'?'preserve_valid':c==='refused'?'refused_preserve':c==='ambiguous'?'choose_binding':
        c==='missing'&&verified&&audio==='validated'?'prepare_calibration_preview':'uninspected';
    return Object.freeze({telemetry,metadata,artwork,artworkCoverage,audio,calibration});
}

export type S3RecordingRepairAssessment = Readonly<{status:'refused';reason:string}> | Readonly<{
    status:'assessed';format:'StageS3-recording-repair-assessment';version:1;
    provenance:'READ_ONLY_INSPECTION';mutationAuthorized:false;timingAuthorized:false;
    recordingFilename:string;folderName:string|null;sessionId:string|null;
    scope:'managed_inventory'|'legacy_grouped_inventory'|'legacy_flat_unbound';
    inventory:Readonly<{contentSha256:string;revision:string;totalBytes:number;entryCount:number}>|null;
    unresolvedCalibrationOperation:boolean|null;
    findings:S3RepairFindings;health:Health;assessmentRevision:string;
}>;
function refuse(reason:string):S3RecordingRepairAssessment{return Object.freeze({status:'refused',reason});}
function bindTelemetry(inventory:S3ManagementInventory,session:S3ResolvedRecordingSession,health:Health):void {
    const entry=inventory.entries.find(e=>e.path===session.name);
    assert.ok(entry?.kind==='file'&&entry.sha256===health.base.telemetry.sha256&&entry.bytes===health.base.telemetry.bytes,'repair_telemetry_inventory_mismatch');
}
// No browser-supplied arbitrary file path. Resolve exact selection before
// hashing and again afterwards. Flat recordings are intentionally not bound
// to a whole-root inventory (which would include unrelated sessions).
export async function inspectS3RecordingRepair(root:string,selector:S3RecordingSessionSelector,
    choice?:string,decoderDirectory?:string,signal?:AbortSignal,progress?:S3ProgressSink):Promise<S3RecordingRepairAssessment>{
    if(signal?.aborted)return refuse('repair_assessment_cancelled');
    if(!path.isAbsolute(root))return refuse('repair_absolute_root_required');
    root=path.resolve(root);
    try{
        // Snapshot the selector before the first asynchronous call.
        const selected:S3RecordingSessionSelector='name' in selector?{name:selector.name}:{sessionId:selector.sessionId};
        const admitted=resolveS3RecordingSession(root,selected);
        if(admitted.status!=='available')return refuse('repair_recording_not_admissible');
        const session=admitted.session;
        const folder=session.folderName===null?null:path.join(root,session.folderName);
        reportS3Indeterminate(progress,'analyse_evidence');
        const captured=folder===null?null:captureS3RecordingManagementInventory(root,folder,signal);
        reportS3Indeterminate(progress,'validate_telemetry');
        const health=await inspectS3RecordingHealthDetail(root,session.fullPath,choice,decoderDirectory,signal,progress);
        reportS3Indeterminate(progress,'analyse_evidence');
        if(health.status==='refused')return refuse(health.reason);
        assert.ok(!signal?.aborted,'repair_assessment_cancelled');
        assert.equal(health.base.recordingFilename,session.name,'repair_recording_changed');
        assert.deepEqual(resolveS3RecordingSession(root,selected),admitted,'repair_recording_changed');
        if(captured&&folder){bindTelemetry(captured,session,health);assertS3RecordingManagementInventoryCurrent(root,folder,captured,signal);}
        const inventory=captured?Object.freeze({contentSha256:captured.contentSha256,revision:captured.revision,totalBytes:captured.totalBytes,entryCount:captured.entries.length}):null;
        const unresolvedCalibrationOperation=captured?captured.entries.some(e=>/^sync\.(?:replace\.lock|pending-.*\.tmp)$/i.test(e.path)):null;
        const findings=assessS3RepairFindings(health);
        const report=Object.freeze({status:'assessed' as const,format:'StageS3-recording-repair-assessment' as const,version:1 as const,
            provenance:'READ_ONLY_INSPECTION' as const,mutationAuthorized:false as const,timingAuthorized:false as const,
            recordingFilename:session.name,folderName:session.folderName,sessionId:session.identity?.sessionId??null,
            scope:(session.layout==='managed'?'managed_inventory':session.layout==='legacy_grouped'?'legacy_grouped_inventory':'legacy_flat_unbound') as 'managed_inventory'|'legacy_grouped_inventory'|'legacy_flat_unbound',
            inventory,unresolvedCalibrationOperation,findings:unresolvedCalibrationOperation?Object.freeze({...findings,calibration:'blocked_pending_operation' as const}):findings,health});
        const assessmentRevision=createHash('sha256').update(JSON.stringify([root,report])).digest('hex');
        return Object.freeze({...report,assessmentRevision});
    }catch{return refuse(signal?.aborted?'repair_assessment_cancelled':'repair_assessment_evidence_unverified');}
}
