import * as assert from 'node:assert/strict';
import type { S3ManagementProgressSink } from './s3-management-progress';
import { managementStage } from './s3-management-progress';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { acquireS3RecordingManagementLease } from './s3-recording-management-lease';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY } from './s3-recording-management-journal';
import { inspectS3InterruptedArtworkPublication } from './s3-recording-artwork-publication-recovery-inspection';
import { prepareS3ArtworkPublicationOutput } from './s3-recording-artwork-repair-preview';
import type { S3ArtworkRepairPreview } from './s3-recording-artwork-repair-preview';
import type { S3RecordingRepairAssessment } from './s3-recording-repair-assessment';
import { stageS3PreparedArtworkOutput,publishS3StagedArtwork } from './s3-recording-artwork-publication-stage';
import { finalizeS3PublishedArtwork } from './s3-recording-artwork-publication-archive';
import type { S3CompletedArtworkPublication } from './s3-recording-artwork-publication-archive';
import type { S3ManagementRequest } from './s3-dashboard-management-authorization';

// The request contains selectors/revisions only. The trusted dashboard must
// supply its own accepted assessment and preview and configured settings path
// separately, never derive these objects or the path from a renderer request.
export type S3ArtworkPublicationContext=Readonly<{
    assessment:S3RecordingRepairAssessment;
    preview:Extract<S3ArtworkRepairPreview,{status:'previewed'}>;
    settingsFile:string;
}>;
type Request=Extract<S3ManagementRequest,{kind:'publish_artwork'}>;
export function assertS3ArtworkPublicationContext(request:Request,context:S3ArtworkPublicationContext):void{
    assert.ok(context&&typeof context.settingsFile==='string'&&path.isAbsolute(context.settingsFile),'artwork_worker_trusted_settings_required');
    const a=context.assessment,p=context.preview;
    assert.ok(a?.status==='assessed'&&a.scope==='managed_inventory'&&a.mutationAuthorized===false&&a.timingAuthorized===false&&
        p?.status==='previewed'&&p.mutationAuthorized===false&&p.timingAuthorized===false&&p.candidateTracks>0&&
        a.sessionId===request.sessionId&&p.sessionId===request.sessionId&&a.assessmentRevision===request.assessmentRevision&&
        p.assessmentRevision===request.assessmentRevision&&p.previewRevision===request.previewRevision,'artwork_worker_accepted_evidence_required');
}
function noJournal(root:string):void{
    const d=fs.opendirSync(root);let count=0;
    try{for(let e=d.readSync();e!==null;e=d.readSync()){
        assert.ok(++count<=32768,'artwork_worker_root_entry_limit');
        assert.notEqual(e.name.normalize('NFC').toLowerCase(),S3_MANAGEMENT_JOURNAL_DIRECTORY,'artwork_worker_prior_journal_unresolved');
    }}finally{d.closeSync();}
}
// Internal worker-side orchestration. All four ownership layers are required;
// the callback synchronously consults the still-held dashboard authority.
// Only pre-intent refusals may release our own lock. After the intent write
// boundary, every failure retains evidence; there is no retry or rollback.
export function publishS3ArtworkUnderDashboardLease(root:string,request:Request,context:S3ArtworkPublicationContext,
    assertExclusive:()=>void,progress?:S3ManagementProgressSink):S3CompletedArtworkPublication{
    managementStage(progress,'prepare_artwork');
    assert.equal(process.platform,'win32','artwork_publish_requires_windows');
    assert.ok(path.isAbsolute(root)&&typeof assertExclusive==='function','artwork_worker_owner_required');root=path.resolve(root);
    assertExclusive();assertS3ArtworkPublicationContext(request,context);
    assert.equal(inspectS3InterruptedArtworkPublication(root).status,'idle','artwork_worker_root_not_idle');
    assertExclusive();noJournal(root);
    const lease=acquireS3RecordingManagementLease(root,assertExclusive);
    let intentStarting=false;
    try{
        lease.verify();noJournal(root);
        const output=prepareS3ArtworkPublicationOutput(root,context.assessment,context.preview,context.settingsFile,lease.operationId,undefined,progress);
        lease.verify();noJournal(root);
        managementStage(progress,'stage_artwork');
        const staged=stageS3PreparedArtworkOutput(root,lease,output,context.settingsFile,undefined,()=>{intentStarting=true;},progress);
        managementStage(progress,'publish_artwork');
        const settled=publishS3StagedArtwork(root,lease,staged,context.settingsFile);
        managementStage(progress,'archive_history');
        return finalizeS3PublishedArtwork(root,lease,settled);
    }catch(error){
        if(!intentStarting)lease.release(()=>{assertExclusive();noJournal(root);});
        throw error;
    }
}
