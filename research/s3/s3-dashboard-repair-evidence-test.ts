import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { S3DashboardManagementLifecycle } from './s3-dashboard-management-lifecycle';
import { S3DashboardRepairEvidence } from './s3-dashboard-repair-evidence';
import type { S3RecordingRepairAssessment } from './s3-recording-repair-assessment';
import { S3ReplayLifecycleAdmission } from './s3-replay-lifecycle-admission';
import { acquireS3DashboardProcessOwnership } from './s3-dashboard-process-ownership';
import { establishS3RecordingSessionIdentity } from './s3-recording-session-identity';
import { captureS3RecordingManagementInventory } from './s3-recording-management-inventory';
import { S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY } from './s3-recording-management-journal';

const NAME='StageS3-2001-02-03T04-05-06-007Z-ab0001';
const DATA=Buffer.from([{kind:'recordingStarted',generation:1,sourceSessionToken:2,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
    {kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'2000000000'}].map(e=>JSON.stringify(e)).join('\n')+'\n');
async function test():Promise<void>{
    const temporary=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7e2b5c2-')));
    const owner=process.platform==='win32'?await acquireS3DashboardProcessOwnership():null;
    const ownership={verify:()=>owner?.verify()};
    const root=path.join(temporary,'Recordings'),folder=path.join(root,NAME),recording=path.join(folder,NAME+'.jsonl');
    const settingsFile=path.join(temporary,'studio-libraries.json');
    const config={settingsFile};
    try{
        fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(recording,DATA);
        fs.writeFileSync(settingsFile,JSON.stringify({version:1,localLibraries:[],associations:[]}));
        const identity=establishS3RecordingSessionIdentity(root,recording,()=>{});
        const before=captureS3RecordingManagementInventory(root,folder);
        const life=new S3ReplayLifecycleAdmission();let unloads=0,cancels=0;
        const manager=new S3DashboardManagementLifecycle(root,ownership,life,()=>{unloads++;},()=>{cancels++;},config);
        const selector={sessionId:identity.sessionId};
        assert.throws(()=>new S3DashboardRepairEvidence(root,{settingsFile:'relative.json'}),/configuration_required/);
        assert.throws(()=>new S3DashboardRepairEvidence(root,{settingsFile,decoderDirectory:'relative'}),/decoder_directory_invalid/);
        const unconfigured=new S3DashboardManagementLifecycle(root,ownership,new S3ReplayLifecycleAdmission(),()=>{},()=>{});
        assert.throws(()=>unconfigured.assessRepair(selector),/configuration_required/);
        assert.throws(()=>manager.assessRepair({...selector,name:NAME+'.jsonl'}),/selector_invalid/);
        assert.throws(()=>manager.assessRepair(selector,''),/audio_choice_invalid/);
        const noEvidence=await manager.previewArtworkRepair('a'.repeat(64));
        assert.deepEqual(noEvidence,{status:'refused',reason:'repair_evidence_assessment_not_accepted'});
        assert.ok(manager.replayAllowed);
        let ticks=0;const timer=setInterval(()=>{ticks++;},1);
        let report:S3RecordingRepairAssessment;
        try{
            const mutable={...selector},pending=manager.assessRepair(mutable);mutable.sessionId=randomUUID();
            assert.ok(!manager.replayAllowed);assert.throws(()=>manager.inspect(),/not_available/);
            assert.throws(()=>manager.previewArtworkRepair('a'.repeat(64)),/not_available/);
            report=await pending;
        }finally{clearInterval(timer);}
        assert.ok(report.status==='assessed',JSON.stringify(report));assert.ok(ticks>0&&manager.replayAllowed);
        assert.equal(report.sessionId,identity.sessionId);assert.equal(report.scope,'managed_inventory');
        assert.equal(report.mutationAuthorized,false);assert.equal(report.timingAuthorized,false);
        assert.equal(report.inventory?.revision,before.revision);assert.equal(report.findings.audio,'supply_supported_audio');
        const revision=report.assessmentRevision;
        // The caller receives a separate object, not the retained evidence.
        Object.assign(report,{assessmentRevision:'f'.repeat(64)});
        Object.assign(report.inventory!,{revision:'f'.repeat(64)});
        const preview=await manager.previewArtworkRepair(revision);
        assert.equal(preview.status,'refused'); // real assessment has no metadata
        assert.notEqual(preview.reason,'repair_evidence_assessment_not_accepted');
        assert.deepEqual(await manager.previewArtworkRepair(revision),{status:'refused',reason:'repair_evidence_assessment_not_accepted'});
        assert.ok(manager.replayAllowed);
        console.log('R7E2B5C2 actual assessment worker, selector snapshot, isolated report copies, exclusive lifecycle and preview refusal invalidation: PASS');

        const first=await manager.assessRepair(selector);assert.ok(first.status==='assessed');
        const rejected=await manager.assessRepair({sessionId:randomUUID()});assert.equal(rejected.status,'refused');
        assert.deepEqual(await manager.previewArtworkRepair(first.assessmentRevision),{status:'refused',reason:'repair_evidence_assessment_not_accepted'});
        const second=await manager.assessRepair(selector);assert.ok(second.status==='assessed');
        assert.equal((await manager.inspect()).status,'idle');
        assert.deepEqual(await manager.previewArtworkRepair(second.assessmentRevision),{status:'refused',reason:'repair_evidence_assessment_not_accepted'});
        const third=await manager.assessRepair(selector);assert.ok(third.status==='assessed');
        // A request supplies selectors only, not an accepted preview. No
        // external authority callback or filesystem writer may run without it.
        const publication={kind:'publish_artwork' as const,sessionId:identity.sessionId,
            assessmentRevision:third.assessmentRevision,previewRevision:'c'.repeat(64)};
        let authorizationReads=0,externalReads=0;
        const mustNotAuthorize=()=>{authorizationReads++;throw Error('must not authorize');};
        const mustNotCheckExternal=async()=>{externalReads++;throw Error('must not contact external authority');};
        await assert.rejects(unconfigured.execute(publication,mustNotAuthorize,mustNotCheckExternal),/management_repair_configuration_required/);
        await assert.rejects(manager.execute(publication,mustNotAuthorize,mustNotCheckExternal),/repair_evidence_preview_not_accepted/);
        assert.equal(authorizationReads,0);assert.equal(externalReads,0);
        assert.deepEqual(await manager.previewArtworkRepair(third.assessmentRevision),{status:'refused',reason:'repair_evidence_assessment_not_accepted'});
        assert.ok(manager.replayAllowed&&unloads===cancels&&unloads>5);
        assert.deepEqual(captureS3RecordingManagementInventory(root,folder),before);
        assert.deepEqual(fs.readdirSync(root),[NAME]);assert.deepEqual(fs.readFileSync(recording),DATA);
        console.log('R7E2B5C2 replacement/refused assessment, management invalidation and no recording-root mutations: PASS');

        const orphan=path.join(folder,'.s3-artwork-stage-'+randomUUID());fs.mkdirSync(orphan);
        await assert.rejects(manager.execute(publication,mustNotAuthorize,mustNotCheckExternal),/management_publication_root_not_idle/);
        assert.equal(authorizationReads,0);assert.equal(externalReads,0);
        await assert.rejects(manager.assessRepair(selector),/repair_root_not_idle/);
        assert.ok(!manager.replayAllowed&&fs.existsSync(orphan));
        assert.equal((await manager.inspect()).status,'unresolved');
        fs.rmdirSync(orphan);assert.equal((await manager.inspect()).status,'idle');assert.ok(manager.replayAllowed);
        const pending=manager.assessRepair(selector);
        // Let admission start before shutdown; wait for the actual worker and
        // verify that shutdown does not reopen replay or leave management files.
        await new Promise<void>(resolve=>setImmediate(resolve));
        const shutdown=manager.beginShutdown();await pending;await shutdown;
        manager.assertShutdownDrained();assert.ok(!manager.replayAllowed);
        assert.throws(()=>manager.assessRepair(selector),/not_available/);
        assert.ok(!fs.existsSync(path.join(root,S3_MANAGEMENT_LOCK_FILENAME))&&!fs.existsSync(path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY)));
        assert.deepEqual(fs.readFileSync(recording),DATA);
        console.log('R7E2B5C2 orphan-stage admission refusal and shutdown waits for repair evidence worker: PASS');
        console.log('Stage S3-R7E2B5C2 trusted repair evidence lifecycle: PASS (hardware NONE)');
    }finally{await owner?.release(()=>{});fs.rmSync(temporary,{recursive:true,force:true});}
}
if(require.main===module)void test().catch(error=>{console.error('Stage S3-R7E2B5C2 FAILED:',error);process.exitCode=1;});
