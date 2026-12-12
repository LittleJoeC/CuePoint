import * as assert from 'node:assert/strict';
import type { S3ManagementProgress, S3ManagementProgressSink } from './s3-management-progress';
import { reportManagementProgress, managementStage } from './s3-management-progress';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import type { S3AuthorizedManagement, S3DashboardManagementAuthorization, S3ManagementAuthorization,
    S3ManagementRequest } from './s3-dashboard-management-authorization';
import { renameS3ManagedRecordingUnderDashboardLease } from './s3-recording-management-rename';
import type { S3ManagedRecordingRename } from './s3-recording-management-rename';
import { recoverS3InterruptedManagementOperation } from './s3-recording-management-recovery';
import type { S3ManagementRecoveryResult } from './s3-recording-management-recovery';
import { recoverS3InterruptedArtworkPublication } from './s3-recording-artwork-publication-archive';
import type { S3RecoveredArtworkOperation,S3CompletedArtworkPublication } from './s3-recording-artwork-publication-archive';
import { assertS3ArtworkPublicationContext,publishS3ArtworkUnderDashboardLease } from './s3-dashboard-artwork-publication';
import type { S3ArtworkPublicationContext } from './s3-dashboard-artwork-publication';
import { assertS3IdentityEstablishmentContext,establishS3IdentityUnderDashboardLease } from './s3-dashboard-identity-establishment';
import type { S3IdentityEstablishmentContext } from './s3-dashboard-identity-establishment';
import { recoverS3InterruptedIdentityEstablishment } from './s3-recording-identity-recovery';
import type { S3FinalizedIdentityOperation } from './s3-recording-identity-recovery';

import { publishS3ProtectedReconstruction,restoreS3ArchivedRecording,S3V4CleanRefusal } from './s3-reconstruction-management';
import type { S3ProtectedReconstructionResult,S3ArchivedRestorationResult } from './s3-reconstruction-management';
import { recoverS3V4Operation } from './s3-reconstruction-management-recovery';
import type { S3V4RecoveryResult } from './s3-reconstruction-management-recovery';
import type { S3ReconstructionPublicationRequest } from './s3-reconstruction-publication';
import { replaceS3TrackRecoveryUnderDashboardLease, recoverS3TrackRecoveryReplacement, S3TrackRecoveryCleanRefusal } from './s3-track-recovery-persistence';
import type { S3TrackRecoveryReplacementOutcome, S3TrackRecoverySegmentScope } from './s3-track-recovery-persistence';
import type { S3TrackRecoveryRecordingIdentity } from './s3-track-recovery-companion';
import { underlyingS3TrackRecoveryInspection } from './s3-track-recovery-management';

// R7D4C2: worker coordination internal to the dashboard. The main thread
// retains the actual authorization, OS ownership and lifecycle barrier. The
// worker owns the root lease. No copied flag, token or browser request is
// accepted as proof of any of these layers. No standalone mutation CLI.
const TAG='S3_DASHBOARD_MANAGEMENT_WORKER_V1';
const GUARD_WAIT_MS=120000;
type CleanRefusal=Readonly<{status:'refused';reason:string}>;
type TrackRecoveryReceipt=Readonly<{status:'completed';operationId:string;identity:S3TrackRecoveryRecordingIdentity;revision:number;sha256:string;active:number;scope?:S3TrackRecoverySegmentScope}>;
export type S3DashboardManagementResult=Readonly<{kind:'change_track_recovery';result:TrackRecoveryReceipt|CleanRefusal}> |
    Readonly<{kind:'recover_track_recovery';result:Readonly<{operationId:string;outcome:S3TrackRecoveryReplacementOutcome}>}> |
    Readonly<{kind:'rename';result:S3ManagedRecordingRename}> |
    Readonly<{kind:'recover';result:S3ManagementRecoveryResult}> |
    Readonly<{kind:'recover_artwork';result:S3RecoveredArtworkOperation}> |
    Readonly<{kind:'publish_artwork';result:S3CompletedArtworkPublication}> |
    Readonly<{kind:'establish_identity';result:S3FinalizedIdentityOperation}> |
    Readonly<{kind:'recover_identity';result:S3FinalizedIdentityOperation}> |
    Readonly<{kind:'publish_reconstruction';result:S3ProtectedReconstructionResult|CleanRefusal}> |
    Readonly<{kind:'restore_archived_recording';result:S3ArchivedRestorationResult|CleanRefusal}> |
    Readonly<{kind:'recover_reconstruction';result:S3V4RecoveryResult}>;
type ReconstructionContext=Readonly<{publication?:S3ReconstructionPublicationRequest;decoderDirectory?:string}>;
type Job=Readonly<{tag:typeof TAG;root:string;request:S3ManagementRequest;gate:SharedArrayBuffer;publication?:S3ArtworkPublicationContext;identity?:S3IdentityEstablishmentContext;reconstruction?:ReconstructionContext}>;
type Reply={kind:'guard';sequence:number}|{kind:'done';result:S3DashboardManagementResult}|{kind:'failed';reason:string}|{kind:'progress';progress:S3ManagementProgress};

function runWorker(authorized:S3AuthorizedManagement, verifyExternal?:()=>Promise<void>,publication?:S3ArtworkPublicationContext,identity?:S3IdentityEstablishmentContext,progress?:S3ManagementProgressSink,reconstruction?:ReconstructionContext):Promise<S3DashboardManagementResult> {
    authorized.assertAuthorized();
    const gate=new SharedArrayBuffer(4),cell=new Int32Array(gate);
    const job:Job={tag:TAG,root:authorized.root,request:authorized.request,gate,publication,identity,reconstruction};
    return new Promise((resolve,reject)=>{
        const worker=new Worker(__filename,{workerData:job});
        let next=1,terminal=false,result:S3DashboardManagementResult|null=null,failure:Error|null=null;
        const fail=(error:unknown):void=>{
            failure??=error instanceof Error?error:Error(String(error));
            // A denied or timed-out guard can never become an approval.
            Atomics.compareExchange(cell,0,0,-1);Atomics.notify(cell,0);
        };
        let pendingGuard:Promise<void>|null=null;
        worker.on('message',(reply:Reply)=>{
            if(reply?.kind==='progress'){if(!terminal&&!failure)reportManagementProgress(progress,reply.progress);return;}
            try {
                assert.ok(reply&&!terminal,'management_worker_protocol_invalid');
                if(reply.kind==='guard'){
                    assert.equal(reply.sequence,next++,'management_worker_guard_sequence_invalid');
                    assert.ok(!failure&&Atomics.load(cell,0)===0,'management_worker_guard_not_pending');
                    assert.equal(pendingGuard,null,'management_worker_guard_overlapping');
                    const check=Promise.resolve().then(async()=>{
                        authorized.assertAuthorized();
                        await verifyExternal?.();
                        authorized.assertAuthorized();
                        assert.ok(!terminal&&!failure,'management_worker_guard_no_longer_current');
                        assert.equal(Atomics.compareExchange(cell,0,0,1),0,'management_worker_guard_expired');
                        Atomics.notify(cell,0);
                    }).catch(fail).finally(()=>{pendingGuard=null;});
                    pendingGuard=check;return;
                }
                terminal=true;
                if(reply.kind==='failed'){fail(Error(reply.reason));return;}
                assert.ok(reply.kind==='done'&&reply.result.kind===job.request.kind,'management_worker_result_invalid');
                result=reply.result;
            } catch(error){fail(error);}
        });
        worker.once('error',fail);
        worker.once('exit',code=>{void (async()=>{
            await pendingGuard;
            // A result message alone is not resource closure. Never terminate
            // this worker, release authorization or retry on uncertain failure.
            if(failure){reject(failure);return;}
            if(code!==0||!terminal||!result){reject(Error('management_worker_exit_unverified'));return;}
            resolve(result);
        })().catch(reject);});
    });
}

// The only dashboard-facing execution entry consumes an actual reserved grant.
// The caller already holds the lifecycle barrier and must keep it closed on
// uncertainty; successful execution does not resume replay or release the OS gate.
export function executeS3DashboardManagement(authorization:S3DashboardManagementAuthorization,
    grant:S3ManagementAuthorization,verifyCompletion?:(result:S3DashboardManagementResult)=>void,
    verifyExternal?:()=>Promise<void>,publicationContext?:S3ArtworkPublicationContext,identityContext?:S3IdentityEstablishmentContext,progress?:S3ManagementProgressSink,reconstructionContext?:ReconstructionContext):Promise<S3DashboardManagementResult> {
    assert.ok(isMainThread,'management_dashboard_main_thread_required');
    return authorization.run(grant,async authorized=>{
        // Clone the trusted context before the first await; the caller cannot
        // swap the accepted evidence while the external guard is pending.
        const publication=publicationContext===undefined?undefined:structuredClone(publicationContext);
        if(authorized.request.kind==='publish_artwork'){
            assert.ok(publication,'management_artwork_publication_context_required');
            assertS3ArtworkPublicationContext(authorized.request,publication);
        }else assert.equal(publication,undefined,'management_artwork_publication_context_wrong_scope');
        const identity=identityContext===undefined?undefined:structuredClone(identityContext);
        if(authorized.request.kind==='establish_identity'){
            assert.ok(identity,'management_identity_establishment_context_required');
            assertS3IdentityEstablishmentContext(authorized.request,identity);
        }else assert.equal(identity,undefined,'management_identity_establishment_context_wrong_scope');
        const reconstruction=reconstructionContext===undefined?undefined:structuredClone(reconstructionContext);
        if(authorized.request.kind==='publish_reconstruction'){
            assert.ok(reconstruction?.publication&&reconstruction.publication.root===authorized.root&&reconstruction.publication.destinationName===authorized.request.destinationName,'management_reconstruction_context_invalid');
        }else assert.equal(reconstruction?.publication,undefined,'management_reconstruction_context_wrong_scope');
        await verifyExternal?.();authorized.assertAuthorized();
        const result=await runWorker(authorized,verifyExternal,publication,identity,progress,reconstruction);
        managementStage(progress,'verify_catalog');
        await verifyExternal?.();authorized.assertAuthorized();
        assert.equal(verifyCompletion?.(result),undefined,'management_completion_verifier_must_be_synchronous');
        await verifyExternal?.();authorized.assertAuthorized();
        return result;
    });
}

async function workerMain(job:Job):Promise<void> {
    assert.ok(!isMainThread&&parentPort&&job?.tag===TAG&&job.gate instanceof SharedArrayBuffer&&job.gate.byteLength===4,
        'management_worker_invalid_job');
    const port=parentPort,cell=new Int32Array(job.gate);
    let sequence=0,denied=false;
    // All filesystem mutation guards synchronously consult the live dashboard
    // authority. Only the worker blocks. Timeout means refusal, NOT permission
    // to terminate a writer or assume a NAS mutation did not happen.
    const guard=():void=>{
        assert.ok(!denied,'management_worker_authorization_denied');
        Atomics.store(cell,0,0);port.postMessage({kind:'guard',sequence:++sequence} satisfies Reply);
        const wait=Atomics.wait(cell,0,0,GUARD_WAIT_MS);
        if(wait==='timed-out')Atomics.compareExchange(cell,0,0,-1);
        if(Atomics.load(cell,0)!==1||wait==='timed-out'){
            denied=true;throw Error('management_worker_authorization_denied_or_expired');
        }
    };
    const progress:S3ManagementProgressSink=value=>port.postMessage({kind:'progress',progress:value} satisfies Reply);
    try {
        guard();
        const request=job.request;
        if(request.kind==='recover'||request.kind==='recover_artwork'||request.kind==='recover_identity')managementStage(progress,'recover_operation');
        let result:S3DashboardManagementResult;
        if(request.kind==='change_track_recovery'){
            managementStage(progress,'verify_recording');
            try{
                const accepted=replaceS3TrackRecoveryUnderDashboardLease(job.root,request.identity,request.expected,request.change,guard,request.scope);
                const c=accepted.companion,last=c.history[c.history.length-1];
                result={kind:request.kind,result:{status:'completed',operationId:last.operationId,identity:c.recordingIdentity,revision:c.revision,sha256:accepted.sha256,active:c.corrections.filter(x=>x.active).length,...(request.scope===undefined?{}:{scope:request.scope})}};
            }catch(error){if(!(error instanceof S3TrackRecoveryCleanRefusal))throw error;result={kind:request.kind,result:{status:'refused',reason:error.message}};}
        }else if(request.kind==='recover_track_recovery'){
            managementStage(progress,'recover_operation');
            result={kind:request.kind,result:{operationId:request.inspection.operationId,outcome:recoverS3TrackRecoveryReplacement(job.root,underlyingS3TrackRecoveryInspection(request.inspection),guard)}};
        }else if(request.kind==='rename')result={kind:'rename',result:renameS3ManagedRecordingUnderDashboardLease(job.root,
            request.sessionId,request.destinationFolder,guard,progress)};
        else if(request.kind==='publish_artwork'){
            assert.ok(job.publication,'management_artwork_publication_context_required');
            result={kind:'publish_artwork',result:publishS3ArtworkUnderDashboardLease(job.root,request,job.publication,guard,progress)};
        }else if(request.kind==='recover_artwork'){
            result={kind:'recover_artwork',result:recoverS3InterruptedArtworkPublication(job.root,request.inspection,guard,undefined,request.disposition??undefined)};
        }else if(request.kind==='establish_identity'){
            assert.ok(job.identity,'management_identity_establishment_context_required');
            result={kind:'establish_identity',result:establishS3IdentityUnderDashboardLease(job.root,request,job.identity,guard,progress)};
        }else if(request.kind==='recover_identity'){
            result={kind:'recover_identity',result:recoverS3InterruptedIdentityEstablishment(job.root,request.inspection,guard)};
        }else if(request.kind==='publish_reconstruction'){
            assert.ok(job.reconstruction?.publication,'management_reconstruction_context_required');
            try{result={kind:request.kind,result:await publishS3ProtectedReconstruction(job.reconstruction.publication,request.archiveOriginals,guard,job.reconstruction.decoderDirectory,undefined,progress)};}
            catch(error){if(!(error instanceof S3V4CleanRefusal))throw error;result={kind:request.kind,result:{status:'refused',reason:error.message}};}
        }else if(request.kind==='restore_archived_recording'){
            try{result={kind:request.kind,result:restoreS3ArchivedRecording(job.root,request.recording.folderName,guard,progress,request.recording)};}
            catch(error){if(!(error instanceof S3V4CleanRefusal))throw error;result={kind:request.kind,result:{status:'refused',reason:error.message}};}
        }else if(request.kind==='recover_reconstruction'){
            managementStage(progress,'recover_operation');
            result={kind:request.kind,result:await recoverS3V4Operation(job.root,request.inspection,request.discardStage,guard,job.reconstruction?.decoderDirectory)};
        }else {
            assert.ok(request.kind==='recover','management_worker_request_invalid');
            result={kind:'recover',result:recoverS3InterruptedManagementOperation(job.root,request.inspection,guard)};
        }
        guard();port.postMessage({kind:'done',result} satisfies Reply);
    }catch(error){port.postMessage({kind:'failed',reason:String(error)} satisfies Reply);}
    finally{port.close();}
}
if(require.main===module){
    if(isMainThread){console.error('Management execution requires the authorized Replay Dashboard.');process.exitCode=1;}
    else void workerMain(workerData as Job).catch(error=>{console.error(error);process.exitCode=1;});
}
