import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { S3DashboardManagementAuthorization } from './s3-dashboard-management-authorization';
import type { S3ExclusiveAccessEvidence,S3ManagementRequest } from './s3-dashboard-management-authorization';
import { executeS3DashboardManagement } from './s3-dashboard-management-execution';
import { S3ReplayLifecycleAdmission } from './s3-replay-lifecycle-admission';
import { acquireS3DashboardProcessOwnership } from './s3-dashboard-process-ownership';
import { acquireS3RecordingManagementLease,S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import { S3_MANAGEMENT_HISTORY_DIRECTORY,S3_MANAGEMENT_JOURNAL_DIRECTORY } from './s3-recording-management-journal';
import { establishS3RecordingSessionIdentity } from './s3-recording-session-identity';
import { captureS3RecordingManagementInventory } from './s3-recording-management-inventory';
import { encodeS3ArtworkOperationRecord as encode,hashS3ArtworkOperationRecord as hash,s3ArtworkRetainedOutputName } from './s3-recording-artwork-operation-contract';
import { inspectS3InterruptedArtworkPublication } from './s3-recording-artwork-publication-recovery-inspection';
import { readS3VersionedArchivedManagementJournal } from './s3-recording-operation-journal';

// Private synthetic interrupted operations, with no previous writer running.
// These callbacks simulate trusted exclusion only for the disposable fixtures;
// production must obtain real operator/storage and machine-local ownership.
const NAME='StageS3-2001-02-03T04-05-06-007Z-ab0001';
const DATA=Buffer.from([{kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
    {kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'2000000000'}].map(x=>JSON.stringify(x)).join('\n')+'\n');
type Request=Extract<S3ManagementRequest,{kind:'recover_artwork'}>;
async function test():Promise<void>{
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7e2b5b1-')),base=fs.realpathSync(temp);
    const owner=process.platform==='win32'?await acquireS3DashboardProcessOwnership():null;
    function fixture(label:string,withStage=false){
        const root=path.join(base,label),folder=path.join(root,NAME),file=path.join(folder,NAME+'.jsonl');
        fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(file,DATA);
        const meta=Buffer.from('synthetic bound metadata');fs.writeFileSync(path.join(folder,NAME+'.metadata.json'),meta);
        const audio=path.join(folder,'Mix.flac');fs.writeFileSync(audio,'original audio');
        const identity=establishS3RecordingSessionIdentity(root,file,()=>{}),inv=captureS3RecordingManagementInventory(root,folder);
        const lease=acquireS3RecordingManagementLease(root,()=>{}),id=lease.operationId;
        const journal=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY,id),lock=path.join(root,S3_MANAGEMENT_LOCK_FILENAME);
        const stage=path.join(folder,'.s3-artwork-stage-'+id),destination=path.join(folder,NAME+'.recovered-artwork');
        const image=Buffer.from('synthetic output'),imageName='recovered-'+randomUUID()+'-1-'+hash(image)+'.jpg';
        const manifest=Buffer.from('synthetic planned manifest');
        const plan={format:'StageS3-artwork-publication-plan',version:1,operationId:id,observedTracks:1,capturedPreserved:0,candidateTracks:1,
            unavailableTracks:0,manifestObservedTracks:1,entries:[{name:'manifest.json',bytes:manifest.length,sha256:hash(manifest)},
                {name:imageName,bytes:image.length,sha256:hash(image)}]};
        const pb=encode(plan),header={format:'StageS3-recording-management-journal',version:2,operationId:id,recordedUtc:new Date().toISOString(),kind:'artwork_publication'};
        const ib=encode({...header,phase:'intent',folderName:NAME,directoryIdentity:inv.directoryIdentity,identity,
            inventorySha256:inv.contentSha256,inventoryRevision:inv.revision,assessmentRevision:'a'.repeat(64),previewRevision:'b'.repeat(64),
            metadataSha256:hash(meta),telemetrySha256:identity.telemetry.sha256,settingsRevision:'c'.repeat(64),manifestSha256:hash(manifest),planSha256:hash(pb),planBytes:pb.length});
        fs.mkdirSync(journal,{recursive:true});fs.writeFileSync(path.join(journal,'plan.json'),pb);fs.writeFileSync(path.join(journal,'intent.json'),ib);
        if(withStage){fs.mkdirSync(stage);fs.writeFileSync(path.join(stage,'manifest.json'),manifest);fs.writeFileSync(path.join(stage,imageName),image);
            const stageId=captureS3RecordingManagementInventory(folder,stage,undefined,'full').directoryIdentity;
            fs.writeFileSync(path.join(journal,'staged.json'),encode({...header,phase:'staged',intentSha256:hash(ib),planSha256:hash(pb),stageDirectoryIdentity:stageId}));}
        const inspection=inspectS3InterruptedArtworkPublication(root);assert.ok(inspection.status==='classified',JSON.stringify(inspection));
        const request:Request={kind:'recover_artwork',inspection,disposition:withStage?'retain_unpublished':null};
        const evidence=():S3ExclusiveAccessEvidence=>({root,conditionsId:randomUUID(),method:'operator_verified_exclusion',exclusiveAccessEstablished:true,
            recovery:{confirmationId:randomUUID(),operationId:id,inspectionRevision:inspection.inspectionRevision,previousOwnerExcluded:true,
                competingRecoveryExcluded:true,artworkDisposition:request.disposition}});
        const lifecycle=new S3ReplayLifecycleAdmission(),auth=new S3DashboardManagementAuthorization(root,{verify:()=>owner?.verify()},lifecycle);
        const hold=()=>lifecycle.hold(()=>{},()=>{});
        const verifyOriginal=()=>{assert.deepEqual(fs.readFileSync(file),DATA);assert.equal(fs.readFileSync(audio,'utf8'),'original audio');
            assert.deepEqual(fs.readFileSync(path.join(folder,NAME+'.metadata.json')),meta);assert.ok(!fs.existsSync(destination));};
        return {root,folder,journal,lock,stage,audio,id,request,evidence,lifecycle,auth,hold,verifyOriginal};
    }
    try{
        const a=fixture('absent');let proof=a.evidence();
        assert.throws(()=>a.auth.reserve(a.request,()=>({...proof,recovery:null})),/exclusion_not_established/);
        assert.throws(()=>a.auth.reserve(a.request,()=>({...proof,recovery:{...proof.recovery!,artworkDisposition:'retain_unpublished'}})),/disposition_not_confirmed/);
        const {artworkDisposition:omitted,...legacy}=proof.recovery!;assert.equal(omitted,null);
        assert.throws(()=>a.auth.reserve(a.request,()=>({...proof,recovery:legacy})),/disposition_not_confirmed/);
        assert.throws(()=>a.auth.reserve({...a.request,disposition:'retain_unpublished'},()=>proof),/disposition_invalid/);
        const early=a.auth.reserve(a.request,()=>proof);await assert.rejects(executeS3DashboardManagement(a.auth,early),/drain_unverified/);
        assert.throws(()=>a.auth.reserve(a.request,()=>proof),/confirmation_consumed/);assert.ok(fs.existsSync(a.lock));
        proof=a.evidence();let checks=0,ticks=0,external=0;
        const grant=a.auth.reserve(a.request,()=>{checks++;return proof;});await a.hold();
        const timer=setInterval(()=>{ticks++;},1);
        try{
            const done=await executeS3DashboardManagement(a.auth,grant,undefined,async()=>{external++;});
            assert.equal(done.kind,'recover_artwork');assert.equal(done.result.operationId,a.id);
        }finally{clearInterval(timer);}
        assert.ok(checks>5&&external>5&&ticks>0);a.lifecycle.assertHeld();a.auth.assertIdle();a.verifyOriginal();
        assert.deepEqual(fs.readdirSync(a.root),[NAME]);
        const archive=readS3VersionedArchivedManagementJournal(a.folder,a.id);assert.ok(archive.status==='available'&&archive.version===2);
        assert.equal(archive.journal.settlement?.outcome,'not_attempted');
        console.log('R7E2B5B1 operation-specific confirmation, one-shot grant, actual artwork worker, external authority and clean-root cancellation: PASS');

        const stale=fixture('stale'),staleProof=stale.evidence(),staleGrant=stale.auth.reserve(stale.request,()=>staleProof);
        await stale.hold();fs.appendFileSync(path.join(stale.folder,NAME+'.jsonl'),'changed');
        await assert.rejects(executeS3DashboardManagement(stale.auth,staleGrant),/artwork_recovery_not_classified|artwork_reconcile_inspection_changed/);
        assert.ok(fs.existsSync(stale.lock)&&!fs.existsSync(path.join(stale.journal,'settlement.json')));
        stale.lifecycle.assertHeld();stale.auth.assertIdle();
        const lost=fixture('revoked'),lostProof=lost.evidence(),lostGrant=lost.auth.reserve(lost.request,()=>{
            if(fs.existsSync(path.join(lost.journal,'settlement.json')))lost.auth.revoke();return lostProof;
        });await lost.hold();
        await assert.rejects(executeS3DashboardManagement(lost.auth,lostGrant),/revoked/);
        assert.ok(fs.existsSync(lost.lock)&&fs.existsSync(path.join(lost.journal,'settlement.json')));lost.verifyOriginal();lost.lifecycle.assertHeld();lost.auth.assertIdle();
        console.log('R7E2B5B1 stale inspection and live parent revocation preserve original and root recovery evidence: PASS');

        const stage=fixture('stage',true),stageProof=stage.evidence();
        assert.throws(()=>stage.auth.reserve({...stage.request,disposition:null},()=>stageProof),/disposition_invalid/);
        assert.throws(()=>stage.auth.reserve(stage.request,()=>({...stageProof,recovery:{...stageProof.recovery!,artworkDisposition:null}})),/disposition_not_confirmed/);
        const bound=stage.auth.reserve(stage.request,()=>stageProof);await stage.hold();
        if(process.platform==='win32'){
            const done=await executeS3DashboardManagement(stage.auth,bound);assert.equal(done.kind,'recover_artwork');
            assert.deepEqual(fs.readdirSync(stage.root),[NAME]);assert.ok(!fs.existsSync(stage.stage));stage.verifyOriginal();
            assert.ok(fs.existsSync(path.join(stage.folder,S3_MANAGEMENT_HISTORY_DIRECTORY,s3ArtworkRetainedOutputName(stage.id),'manifest.json')));
            console.log('R7E2B5B1 explicit retained-output disposition through native Windows worker: PASS');
        }else{
            await assert.rejects(executeS3DashboardManagement(stage.auth,bound),/artwork_disposition_requires_windows/);
            assert.ok(fs.existsSync(stage.stage)&&fs.existsSync(stage.lock));
            console.log('R7E2B5B1 retention confirmation and unsupported platform refusal: PASS (native move NOT RUN)');
        }
        stage.lifecycle.assertHeld();stage.auth.assertIdle();
        console.log('Stage S3-R7E2B5B1 artwork recovery authorization and execution: PASS (hardware NONE)');
    }finally{await owner?.release(()=>{});fs.rmSync(temp,{recursive:true,force:true});}
}
if(require.main===module)void test().catch(error=>{console.error('Stage S3-R7E2B5B1 FAILED:',error);process.exitCode=1;});
