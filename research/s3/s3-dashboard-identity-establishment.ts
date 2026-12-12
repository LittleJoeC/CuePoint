import * as assert from 'node:assert/strict';
import type { S3ManagementProgressSink } from './s3-management-progress';
import { managementStage } from './s3-management-progress';
import * as path from 'node:path';
import { acquireS3RecordingManagementLease } from './s3-recording-management-lease';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY } from './s3-recording-management-journal';
import { s3RecoveryNames,s3RecoveryExactName } from './s3-recording-management-recovery-inspection';
import { inspectS3InterruptedIdentityEstablishment } from './s3-recording-identity-recovery-inspection';
import { establishS3IdentityUnderManagementLease } from './s3-recording-identity-establishment';
import { finalizeS3IdentityEstablishment } from './s3-recording-identity-recovery';
import type { S3FinalizedIdentityOperation } from './s3-recording-identity-recovery';
import type { S3RecordingRepairAssessment } from './s3-recording-repair-assessment';
import type { S3ManagementRequest } from './s3-dashboard-management-authorization';

// Internal trusted context, never part of an IPC request. The worker repeats
// the assessment checksum, strict telemetry, inventory and catalog checks
// under the actual root lease before generating a proposed identity.
type Request=Extract<S3ManagementRequest,{kind:'establish_identity'}>;
export type S3IdentityEstablishmentContext=Readonly<{assessment:S3RecordingRepairAssessment}>;
export function assertS3IdentityEstablishmentContext(request:Request,context:S3IdentityEstablishmentContext):void{
    const a=context?.assessment;
    assert.ok(a?.status==='assessed'&&a.scope==='legacy_grouped_inventory'&&a.sessionId===null&&a.inventory&&
        a.recordingFilename===request.recordingFilename&&a.folderName===request.recordingFilename.slice(0,-6)&&
        a.assessmentRevision===request.assessmentRevision&&a.mutationAuthorized===false&&a.timingAuthorized===false&&
        a.unresolvedCalibrationOperation===false&&a.health.base.strictTelemetry.status==='available',
        'identity_worker_accepted_assessment_required');
}
// The caller's live guard enforces the other three ownership layers. As in
// artwork publication, only a failure BEFORE the intent write boundary may
// release our own lease, and only with authority and an absent journal.
export function establishS3IdentityUnderDashboardLease(root:string,request:Request,context:S3IdentityEstablishmentContext,
    assertExclusive:()=>void,progress?:S3ManagementProgressSink):S3FinalizedIdentityOperation{
    managementStage(progress,'prepare_identity');
    assert.ok(path.isAbsolute(root)&&typeof assertExclusive==='function','identity_worker_owner_required');root=path.resolve(root);
    assertExclusive();assertS3IdentityEstablishmentContext(request,context);
    assert.equal(inspectS3InterruptedIdentityEstablishment(root).status,'idle','identity_worker_root_not_idle');
    const noJournal=()=>assert.ok(!s3RecoveryExactName(s3RecoveryNames(root,32768),S3_MANAGEMENT_JOURNAL_DIRECTORY),'identity_worker_prior_journal_unresolved');
    assertExclusive();noJournal();const lease=acquireS3RecordingManagementLease(root,assertExclusive);
    let intentStarting=false;
    try{
        lease.verify();noJournal();
        const settled=establishS3IdentityUnderManagementLease(root,lease,context.assessment,undefined,()=>{intentStarting=true;managementStage(progress,'create_identity');});
        managementStage(progress,'archive_history');
        return finalizeS3IdentityEstablishment(root,lease,settled);
    }catch(error){
        if(!intentStarting)lease.release(()=>{assertExclusive();noJournal();});
        throw error;
    }
}
