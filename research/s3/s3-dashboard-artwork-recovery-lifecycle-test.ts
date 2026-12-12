import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { S3DashboardManagementLifecycle } from './s3-dashboard-management-lifecycle';
import type { S3ExclusiveAccessEvidence,S3ManagementRequest } from './s3-dashboard-management-authorization';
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
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7e2b5c1-')),base=fs.realpathSync(temp);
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
        const lifecycle=new S3ReplayLifecycleAdmission();let unloaded=0,cancelled=0;
        const manager=new S3DashboardManagementLifecycle(root,{verify:()=>owner?.verify()},lifecycle,()=>{unloaded++;},()=>{cancelled++;});
        const counts=()=>({unloaded,cancelled});
        const verifyOriginal=()=>{assert.deepEqual(fs.readFileSync(file),DATA);assert.equal(fs.readFileSync(audio,'utf8'),'original audio');
            assert.deepEqual(fs.readFileSync(path.join(folder,NAME+'.metadata.json')),meta);assert.ok(!fs.existsSync(destination));};
        return {root,folder,journal,lock,stage,audio,id,request,evidence,lifecycle,manager,counts,verifyOriginal};
    }
    try{
        const a=fixture('absent'),proof=a.evidence();
        assert.ok(!a.manager.replayAllowed&&a.lifecycle.admitting);
        await assert.rejects(a.manager.execute(a.request,()=>proof),/inspection_required/);
        const inspection=await a.manager.inspect();assert.deepEqual(inspection,a.request.inspection);
        assert.ok(!a.manager.replayAllowed&&a.lifecycle.admitting);
        const {version,kind,outputLocation,outputDirectoryIdentity,...v1Fields}=a.request.inspection;
        assert.equal(version,2);assert.equal(kind,'artwork_publication');assert.equal(outputLocation,'absent');assert.equal(outputDirectoryIdentity,null);
        const wrong:S3ManagementRequest={kind:'recover',inspection:{...v1Fields,outcome:'not_attempted',phase:'prepared'}};
        await assert.rejects(a.manager.execute(wrong,()=>proof),/operation_not_accepted/);
        await assert.rejects(a.manager.execute({...a.request,inspection:{...a.request.inspection,inspectionRevision:'0'.repeat(64)}},()=>proof),/not_accepted/);
        await assert.rejects(a.manager.execute(a.request,()=>({...proof,recovery:null})),/exclusion_not_established/);
        let checks=0;const active=a.manager.execute(a.request,()=>{checks++;assert.ok(!a.manager.replayAllowed);return proof;});
        assert.throws(()=>a.manager.inspect(),/not_available/);
        const result=await active;assert.equal(result.kind,'recover_artwork');assert.equal(result.result.operationId,a.id);
        assert.ok(checks>5&&a.manager.replayAllowed&&a.lifecycle.admitting);assert.deepEqual(a.counts(),{unloaded:2,cancelled:2});
        a.verifyOriginal();assert.deepEqual(fs.readdirSync(a.root),[NAME]);
        const archived=readS3VersionedArchivedManagementJournal(a.folder,a.id);assert.ok(archived.status==='available'&&archived.version===2);
        assert.equal(archived.journal.settlement?.outcome,'not_attempted');
        assert.equal((await a.manager.inspect()).status,'idle');await a.manager.beginShutdown();a.manager.assertShutdownDrained();
        console.log('R7E2B5C1 accepted V2 inspection, cross-operation/stale/unauthorized refusal, actual worker, clean-root replay resumption: PASS');

        const lost=fixture('revoked'),lostProof=lost.evidence();await lost.manager.inspect();
        await assert.rejects(lost.manager.execute(lost.request,()=>lostProof,async()=>{
            if(fs.existsSync(path.join(lost.journal,'settlement.json')))throw Error('fixture_external_authority_revoked');
        }),/fixture_external_authority_revoked/);
        assert.ok(!lost.manager.replayAllowed&&fs.existsSync(lost.lock)&&fs.existsSync(lost.journal));lost.verifyOriginal();
        await lost.manager.beginShutdown();lost.manager.assertShutdownDrained();
        console.log('R7E2B5C1 external revocation preserves recovery evidence and blocks replay through shutdown: PASS');

        const stage=fixture('stage',true),stageProof=stage.evidence();assert.deepEqual(await stage.manager.inspect(),stage.request.inspection);
        await assert.rejects(stage.manager.execute({...stage.request,disposition:null},()=>stageProof),/disposition_invalid/);
        if(process.platform==='win32'){
            const done=await stage.manager.execute(stage.request,()=>stageProof);assert.equal(done.kind,'recover_artwork');
            assert.ok(stage.manager.replayAllowed);assert.deepEqual(fs.readdirSync(stage.root),[NAME]);stage.verifyOriginal();
            assert.ok(fs.existsSync(path.join(stage.folder,S3_MANAGEMENT_HISTORY_DIRECTORY,s3ArtworkRetainedOutputName(stage.id),'manifest.json')));
            console.log('R7E2B5C1 native Windows retained-output recovery through lifecycle: PASS');
        }else{
            await assert.rejects(stage.manager.execute(stage.request,()=>stageProof),/artwork_disposition_requires_windows/);
            assert.ok(!stage.manager.replayAllowed&&fs.existsSync(stage.lock)&&fs.existsSync(stage.stage));
            console.log('R7E2B5C1 native retention: NOT RUN (requires Windows); unsupported platform refusal: PASS');
        }
        await stage.manager.beginShutdown();stage.manager.assertShutdownDrained();

        // No lock/journal, but a stage left behind must block ordinary replay.
        const orphanRoot=path.join(base,'orphan'),orphanFolder=path.join(orphanRoot,NAME),orphanStage=path.join(orphanFolder,'.s3-artwork-stage-'+randomUUID());
        fs.mkdirSync(orphanStage,{recursive:true});fs.writeFileSync(path.join(orphanStage,'unknown.bin'),'preserve');
        const lifecycle=new S3ReplayLifecycleAdmission(),manager=new S3DashboardManagementLifecycle(orphanRoot,{verify:()=>owner?.verify()},lifecycle,()=>{},()=>{});
        assert.ok(!manager.replayAllowed);const orphan=await manager.inspect();assert.equal(orphan.status,'unresolved');assert.equal(orphan.reason,'artwork_recovery_orphan_stage');
        assert.ok(!manager.replayAllowed&&lifecycle.admitting);assert.equal(fs.readFileSync(path.join(orphanStage,'unknown.bin'),'utf8'),'preserve');
        await manager.beginShutdown();manager.assertShutdownDrained();
        console.log('R7E2B5C1 orphan stage admission refusal and read-only evidence preservation: PASS');
        console.log('Stage S3-R7E2B5C1 operation-aware recovery lifecycle: PASS (hardware NONE)');
    }finally{await owner?.release(()=>{});fs.rmSync(temp,{recursive:true,force:true});}
}
if(require.main===module)void test().catch(error=>{console.error('Stage S3-R7E2B5C1 FAILED:',error);process.exitCode=1;});
