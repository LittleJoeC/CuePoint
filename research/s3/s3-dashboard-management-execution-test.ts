import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { S3ReplayLifecycleAdmission } from './s3-replay-lifecycle-admission';
import { acquireS3DashboardProcessOwnership } from './s3-dashboard-process-ownership';
import { S3DashboardManagementAuthorization } from './s3-dashboard-management-authorization';
import type { S3ExclusiveAccessEvidence, S3ManagementRequest } from './s3-dashboard-management-authorization';
import { executeS3DashboardManagement } from './s3-dashboard-management-execution';
import { establishS3RecordingSessionIdentity } from './s3-recording-session-identity';
import { acquireS3RecordingManagementLease, S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import { captureS3RecordingManagementInventory } from './s3-recording-management-inventory';
import { prepareS3RenameJournal, markS3RenameAttempt, readS3ArchivedManagementJournal,
    S3_MANAGEMENT_JOURNAL_DIRECTORY } from './s3-recording-management-journal';
import { inspectS3InterruptedManagementOperation } from './s3-recording-management-recovery-inspection';

const NAME='StageS3-2001-02-03T04-05-06-007Z-ab0001',DEST='Saturday Night Mix';
const DATA=Buffer.from([{kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
    {kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'2000000000'}].map(e=>JSON.stringify(e)).join('\n')+'\n');
async function selfTest():Promise<void>{
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7d4c2-')),base=fs.realpathSync(temp);
    // Windows exercises the actual process ownership primitive. Linux is an
    // isolated control for the worker protocol, not Windows qualification.
    const owner=process.platform==='win32'?await acquireS3DashboardProcessOwnership():null;
    function fixture(label:string,interrupted:boolean){
        const root=path.join(base,label),source=path.join(root,NAME),destination=path.join(root,DEST);
        fs.mkdirSync(source,{recursive:true});
        const file=path.join(source,NAME+'.jsonl');fs.writeFileSync(file,DATA);
        fs.writeFileSync(path.join(source,'Mix.flac'),'original audio');
        const identity=establishS3RecordingSessionIdentity(root,file,()=>{});
        if(interrupted){
            // Synthetic stopped owner: no code retains or uses this lease
            // after setup, and no other caller can enter the private root.
            const inv=captureS3RecordingManagementInventory(root,source),lease=acquireS3RecordingManagementLease(root,()=>{});
            const p=prepareS3RenameJournal(root,lease,NAME,DEST,identity,inv.contentSha256);
            markS3RenameAttempt(root,lease,p.revision);fs.renameSync(source,destination);
        }
        const lifecycle=new S3ReplayLifecycleAdmission();
        const auth=new S3DashboardManagementAuthorization(root,{verify:()=>owner?.verify()},lifecycle);
        const ordinary:S3ExclusiveAccessEvidence={root,conditionsId:randomUUID(),method:'operator_verified_exclusion',exclusiveAccessEstablished:true,recovery:null};
        const hold=()=>lifecycle.hold(()=>{},()=>{});
        const inspect=()=>{const i=inspectS3InterruptedManagementOperation(root);if(i.status!=='classified')throw Error(i.reason??'not classified');return i;};
        const recovery=()=>{
            const inspection=inspect(),request:S3ManagementRequest={kind:'recover',inspection};
            const evidence:S3ExclusiveAccessEvidence={...ordinary,recovery:{confirmationId:randomUUID(),operationId:inspection.operationId,
                inspectionRevision:inspection.inspectionRevision,previousOwnerExcluded:true,competingRecoveryExcluded:true}};
            return {request,evidence,inspection};
        };
        const verifyOriginal=(folder:string)=>{assert.deepEqual(fs.readFileSync(path.join(folder,NAME+'.jsonl')),DATA);
            assert.equal(fs.readFileSync(path.join(folder,'Mix.flac'),'utf8'),'original audio');};
        return {root,source,destination,identity,lifecycle,auth,ordinary,hold,recovery,verifyOriginal,
            lock:path.join(root,S3_MANAGEMENT_LOCK_FILENAME),journal:path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY)};
    }
    try{
        const f=fixture('recover',true),{request,evidence,inspection}=f.recovery(),before=fs.readFileSync(f.lock);
        const early=f.auth.reserve(request,()=>evidence);
        await assert.rejects(executeS3DashboardManagement(f.auth,early),/drain_unverified/);
        assert.deepEqual(fs.readFileSync(f.lock),before);
        const fresh=f.recovery();let checks=0,ticks=0;
        const grant=f.auth.reserve(fresh.request,()=>{checks++;return fresh.evidence;});await f.hold();
        const timer=setInterval(()=>{ticks++;},1);
        let result:Awaited<ReturnType<typeof executeS3DashboardManagement>>;
        try{
            const pending=executeS3DashboardManagement(f.auth,grant);
            assert.throws(()=>f.auth.assertIdle(),/busy/);
            await assert.rejects(executeS3DashboardManagement(f.auth,grant),/not_current/);
            result=await pending;
        }finally{clearInterval(timer);}
        assert.ok(checks>5&&ticks>0,'worker must consult live authority without blocking the parent');
        assert.equal(result.kind,'recover');assert.equal(result.result.operationId,inspection.operationId);
        assert.ok(!fs.existsSync(f.lock)&&!fs.existsSync(f.journal)&&!fs.existsSync(f.source));
        f.verifyOriginal(f.destination);assert.equal(readS3ArchivedManagementJournal(f.destination,inspection.operationId).status,'settled');
        f.auth.assertIdle();f.lifecycle.assertHeld();assert.ok(!f.lifecycle.admitting);
        console.log('R7D4C2 actual recovery worker, live parent guard, concurrent refusal, worker exit and held replay barrier: PASS');

        const stale=fixture('stale',true),s=stale.recovery();
        const staleGrant=stale.auth.reserve(s.request,()=>s.evidence);await stale.hold();
        fs.appendFileSync(path.join(stale.destination,NAME+'.jsonl'),'changed');
        await assert.rejects(executeS3DashboardManagement(stale.auth,staleGrant),/recovery_not_classified|recovery_inspection_changed/);
        assert.ok(fs.existsSync(stale.lock));stale.auth.assertIdle();stale.lifecycle.assertHeld();
        console.log('R7D4C2 stale accepted inspection refuses worker mutation and retains recovery evidence: PASS');

        const lost=fixture('lost',true),l=lost.recovery();
        const settlement=path.join(lost.journal,l.inspection.operationId,'settlement.json');
        const revoked=lost.auth.reserve(l.request,()=>{
            if(fs.existsSync(settlement))lost.auth.revoke();return l.evidence;
        });await lost.hold();
        await assert.rejects(executeS3DashboardManagement(lost.auth,revoked),/revoked/);
        assert.ok(fs.existsSync(lost.lock)&&fs.existsSync(settlement));lost.verifyOriginal(lost.destination);
        lost.auth.assertIdle();lost.lifecycle.assertHeld();assert.ok(!lost.lifecycle.admitting);
        console.log('R7D4C2 live authority revocation after settlement preserves journal and lock: PASS');

        if(process.platform==='win32'){
            const r=fixture('rename',false),req:S3ManagementRequest={kind:'rename',sessionId:r.identity.sessionId,destinationFolder:DEST};
            fs.mkdirSync(r.destination);fs.writeFileSync(path.join(r.destination,'foreign'),'foreign');
            const bad=r.auth.reserve(req,()=>r.ordinary);await r.hold();
            await assert.rejects(executeS3DashboardManagement(r.auth,bad),/destination_exists/);
            assert.ok(!fs.existsSync(r.lock)&&!fs.existsSync(r.journal));r.verifyOriginal(r.source);
            assert.equal(fs.readFileSync(path.join(r.destination,'foreign'),'utf8'),'foreign');
            r.lifecycle.resume();fs.rmSync(r.destination,{recursive:true});
            const good=r.auth.reserve(req,()=>r.ordinary);await r.hold();
            const moved=await executeS3DashboardManagement(r.auth,good);assert.equal(moved.kind,'rename');
            assert.ok(!fs.existsSync(r.source)&&!fs.existsSync(r.lock)&&!fs.existsSync(r.journal));r.verifyOriginal(r.destination);
            assert.equal(readS3ArchivedManagementJournal(r.destination,moved.result.operationId).status,'settled');r.lifecycle.assertHeld();r.auth.assertIdle();
            console.log('R7D4C2 Windows rename worker, pre-intent collision lease release and verified portable history: PASS');
        }else console.log('R7D4C2 Windows rename worker: NOT RUN (requires Windows)');
        console.log('Stage S3-R7D4C2 dashboard management execution: PASS (hardware NONE)');
    }finally{
        await owner?.release(()=>{});fs.rmSync(temp,{recursive:true,force:true});
    }
}
if(require.main===module)void selfTest().catch(error=>{console.error('Stage S3-R7D4C2 FAILED:',error);process.exitCode=1;});
