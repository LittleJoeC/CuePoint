import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { S3ReplayLifecycleAdmission } from './s3-replay-lifecycle-admission';
import { S3DashboardManagementLifecycle } from './s3-dashboard-management-lifecycle';
import { acquireS3DashboardProcessOwnership } from './s3-dashboard-process-ownership';
import type { S3ExclusiveAccessEvidence, S3ManagementRequest } from './s3-dashboard-management-authorization';
import { establishS3RecordingSessionIdentity } from './s3-recording-session-identity';
import { acquireS3RecordingManagementLease, S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import { captureS3RecordingManagementInventory } from './s3-recording-management-inventory';
import { prepareS3RenameJournal, markS3RenameAttempt, readS3ArchivedManagementJournal,
    S3_MANAGEMENT_JOURNAL_DIRECTORY } from './s3-recording-management-journal';

const NAME='StageS3-2001-02-03T04-05-06-007Z-ab0001',DEST='Saturday Night Mix';
const DATA=Buffer.from([{kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
    {kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'2000000000'}].map(e=>JSON.stringify(e)).join('\n')+'\n');
async function test():Promise<void>{
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7d4c3a-')),base=fs.realpathSync(temp);
    const owner=process.platform==='win32'?await acquireS3DashboardProcessOwnership():null;
    function fixture(label:string,interrupted=true){
        const root=path.join(base,label),source=path.join(root,NAME),destination=path.join(root,DEST);
        fs.mkdirSync(source,{recursive:true});const file=path.join(source,NAME+'.jsonl');fs.writeFileSync(file,DATA);
        fs.writeFileSync(path.join(source,'Mix.flac'),'original audio');
        const identity=establishS3RecordingSessionIdentity(root,file,()=>{});
        const lock=path.join(root,S3_MANAGEMENT_LOCK_FILENAME),journal=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY);
        if(interrupted){
            const inv=captureS3RecordingManagementInventory(root,source),lease=acquireS3RecordingManagementLease(root,()=>{});
            const p=prepareS3RenameJournal(root,lease,NAME,DEST,identity,inv.contentSha256);
            markS3RenameAttempt(root,lease,p.revision);fs.renameSync(source,destination);
            // No live fixture owner retains or uses this lease.
        }
        const lifecycle=new S3ReplayLifecycleAdmission();let unloaded=0,cancelled=0;
        const manager=new S3DashboardManagementLifecycle(root,{verify:()=>owner?.verify()},lifecycle,()=>{unloaded++;},()=>{cancelled++;});
        const ordinary:S3ExclusiveAccessEvidence={root,conditionsId:randomUUID(),method:'operator_verified_exclusion',exclusiveAccessEstablished:true,recovery:null};
        const recovery=async()=>{
            const inspection=await manager.inspect();assert.equal(inspection.status,'classified');assert.ok(!('version' in inspection));
            const request:S3ManagementRequest={kind:'recover',inspection};
            const evidence:S3ExclusiveAccessEvidence={...ordinary,recovery:{confirmationId:randomUUID(),operationId:inspection.operationId,
                inspectionRevision:inspection.inspectionRevision,previousOwnerExcluded:true,competingRecoveryExcluded:true}};
            return {request,evidence,inspection};
        };
        return {root,source,destination,identity,lock,journal,lifecycle,manager,ordinary,recovery,
            counts:()=>({unloaded,cancelled})};
    }
    try{
        const f=fixture('recover');assert.ok(!f.manager.replayAllowed&&f.lifecycle.admitting);
        assert.throws(()=>f.manager.assertReplayAllowed(),/admission_closed/);
        const recovering=f.recovery();assert.throws(()=>f.manager.inspect(),/not_available/);assert.ok(!f.manager.replayAllowed);
        const accepted=await recovering;assert.ok(!f.manager.replayAllowed&&f.lifecycle.admitting);
        const fake=structuredClone(accepted.request);assert.equal(fake.kind,'recover');
        const stale:S3ManagementRequest={kind:'recover',inspection:{...fake.inspection,inspectionRevision:'0'.repeat(64)}};
        await assert.rejects(f.manager.execute(stale,()=>accepted.evidence),/not_accepted/);
        await assert.rejects(f.manager.execute(accepted.request,()=>f.ordinary),/exclusion_not_established/);
        const before=fs.readFileSync(f.lock);assert.ok(!f.manager.replayAllowed);assert.deepEqual(fs.readFileSync(f.lock),before);
        let checks=0;
        const work=f.manager.execute(accepted.request,()=>{checks++;assert.ok(!f.manager.replayAllowed);return accepted.evidence;});
        assert.throws(()=>f.manager.execute(accepted.request,()=>accepted.evidence),/not_available/);
        const result=await work;assert.equal(result.kind,'recover');assert.equal(result.result.operationId,accepted.inspection.operationId);
        assert.ok(checks>5&&f.manager.replayAllowed&&f.lifecycle.admitting);assert.deepEqual(f.counts(),{unloaded:2,cancelled:2});
        assert.ok(!fs.existsSync(f.lock)&&!fs.existsSync(f.journal)&&!fs.existsSync(f.source));
        assert.equal(readS3ArchivedManagementJournal(f.destination,result.result.operationId).status,'settled');
        assert.deepEqual(fs.readFileSync(path.join(f.destination,NAME+'.jsonl')),DATA);
        await f.manager.beginShutdown();f.manager.assertShutdownDrained();assert.ok(!f.manager.replayAllowed);
        console.log('R7D4C3A pending startup, explicit inspection, forged/stale evidence refusal, worker execution and verified replay resumption: PASS');

        const shutdown=fixture('shutdown'),s=await shutdown.recovery();let drain:Promise<void>|undefined,reads=0;
        const active=shutdown.manager.execute(s.request,()=>{
            if(++reads===5){drain=shutdown.manager.beginShutdown();assert.throws(()=>shutdown.manager.assertShutdownDrained(),/work_pending/);}
            return s.evidence;
        });
        await active;assert.ok(drain);await drain;shutdown.manager.assertShutdownDrained();
        assert.ok(!shutdown.manager.replayAllowed&&!fs.existsSync(shutdown.lock));
        assert.equal(readS3ArchivedManagementJournal(shutdown.destination,s.inspection.operationId).status,'settled');
        console.log('R7D4C3A shutdown during admitted recovery waits for worker and settlement without reopening replay: PASS');

        const remote=fixture('external-guard'),r=await remote.recovery();let remoteChecks=0,revoked=false;
        await assert.rejects(remote.manager.execute(r.request,()=>r.evidence,async()=>{
            ++remoteChecks;
            // A live parent refuses AFTER settlement publication. The worker
            // must not proceed to archival cleanup or release its lease.
            await new Promise<void>(resolve=>setImmediate(resolve));
            if(fs.existsSync(path.join(remote.journal,r.inspection.operationId,'settlement.json'))){
                revoked=true;throw Error('external_authority_revoked');
            }
        }),/external_authority_revoked/);
        assert.ok(remoteChecks>5&&revoked&&!remote.manager.replayAllowed&&fs.existsSync(remote.lock)&&fs.existsSync(remote.journal));
        assert.deepEqual(fs.readFileSync(path.join(remote.destination,NAME+'.jsonl')),DATA);
        await remote.manager.beginShutdown();remote.manager.assertShutdownDrained();
        console.log('R7D4C3B live asynchronous external authority refusal after settlement preserves evidence: PASS');

        const failed=fixture('failed'),b=await failed.recovery();
        fs.appendFileSync(path.join(failed.destination,NAME+'.jsonl'),'changed');
        await assert.rejects(failed.manager.execute(b.request,()=>b.evidence),/recovery_not_classified|recovery_inspection_changed/);
        assert.ok(!failed.manager.replayAllowed&&fs.existsSync(failed.lock)&&fs.existsSync(failed.journal));
        assert.throws(()=>failed.manager.inspect(),/not_available/);
        await failed.manager.beginShutdown();failed.manager.assertShutdownDrained();
        // Shutdown releases only the OS process gate, never the persistent evidence.
        assert.ok(fs.existsSync(failed.lock)&&fs.existsSync(failed.journal));
        console.log('R7D4C3A uncertain outcome retains evidence and blocks replay; verified worker drain permits shutdown: PASS');

        const rejected=fixture('drain',false);rejected.lifecycle.retire(()=>Promise.reject(Error('injected resource failure')));
        await assert.rejects(rejected.manager.inspect(),/retirement_unverified/);
        assert.ok(!rejected.manager.replayAllowed);await assert.rejects(rejected.manager.beginShutdown(),/retirement_unverified/);
        assert.throws(()=>rejected.manager.assertShutdownDrained(),/drain_unverified/);
        assert.ok(!fs.existsSync(rejected.lock));
        console.log('R7D4C3A failed resource drain refuses both management and shutdown proof: PASS');

        if(process.platform==='win32'){
            const r=fixture('rename',false);assert.ok(r.manager.replayAllowed);
            const request:S3ManagementRequest={kind:'rename',sessionId:r.identity.sessionId,destinationFolder:DEST};
            const renamed=await r.manager.execute(request,()=>r.ordinary);assert.equal(renamed.kind,'rename');
            assert.ok(r.manager.replayAllowed&&!fs.existsSync(r.source)&&fs.existsSync(r.destination));
            assert.equal(readS3ArchivedManagementJournal(r.destination,renamed.result.operationId).status,'settled');
            await r.manager.beginShutdown();r.manager.assertShutdownDrained();
            console.log('R7D4C3A Windows physical rename, fresh catalog admission and replay resumption: PASS');
        }else console.log('R7D4C3A Windows physical rename: NOT RUN (requires Windows)');
        console.log('Stage S3-R7D4C3A management lifecycle: PASS (hardware NONE)');
    }finally{await owner?.release(()=>{});fs.rmSync(temp,{recursive:true,force:true});}
}
if(require.main===module)void test().catch(error=>{console.error('Stage S3-R7D4C3A FAILED:',error);process.exitCode=1;});
