import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { S3ReplayLifecycleAdmission } from './s3-replay-lifecycle-admission';
import { S3DashboardManagementLifecycle } from './s3-dashboard-management-lifecycle';
import type { S3ExclusiveAccessEvidence,S3ManagementRequest } from './s3-dashboard-management-authorization';
import { readS3VersionedArchivedManagementJournal } from './s3-recording-operation-journal';
import { readS3RecordingSessionIdentity } from './s3-recording-session-identity';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY,S3_MANAGEMENT_HISTORY_DIRECTORY } from './s3-recording-management-journal';
import { S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';

const NAME='StageS3-2001-02-03T04-05-06-007Z-ab0001',filename=NAME+'.jsonl';
const data=Buffer.from([{kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
    {kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'2000000000'}].map(x=>JSON.stringify(x)).join('\n')+'\n');
async function test():Promise<void>{
    const temporary=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7e3a5-')));
    const settingsFile=path.join(temporary,'studio-libraries.json');
    fs.writeFileSync(settingsFile,JSON.stringify({version:1,localLibraries:[],associations:[]}));
    const root=path.join(temporary,'Recordings'),folder=path.join(root,NAME),manifest=path.join(folder,'session.json');
    fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(path.join(folder,filename),data);
    const ordinary:S3ExclusiveAccessEvidence={root,conditionsId:randomUUID(),method:'operator_verified_exclusion',exclusiveAccessEstablished:true,recovery:null};
    let drains=0;
    const manager=()=>new S3DashboardManagementLifecycle(root,{verify:()=>{}},new S3ReplayLifecycleAdmission(),()=>{drains++;},()=>{}, {settingsFile});
    let active=manager();
    const request=async()=>{
        const a=await active.assessRepair({name:filename});assert.ok(a.status==='assessed',JSON.stringify(a));
        assert.equal(a.scope,'legacy_grouped_inventory');assert.equal(a.sessionId,null);assert.equal(a.health.base.strictTelemetry.status,'available');
        const req:Extract<S3ManagementRequest,{kind:'establish_identity'}>={kind:'establish_identity',recordingFilename:filename,assessmentRevision:a.assessmentRevision};
        const proof:S3ExclusiveAccessEvidence={...ordinary,identityEstablishment:{confirmationId:randomUUID(),recordingFilename:filename,assessmentRevision:a.assessmentRevision}};
        return {req,proof,a};
    };
    const assertClean=()=>{assert.deepEqual(fs.readdirSync(root),[NAME]);assert.deepEqual(fs.readFileSync(path.join(folder,filename)),data);};
    try{
        const first=await request();
        // Denial consumes trusted evidence without acquiring a lease.
        await assert.rejects(active.execute(first.req,()=>ordinary),/identity_establishment_not_confirmed/);
        await assert.rejects(active.execute(first.req,()=>first.proof),/identity_assessment_not_accepted/);
        assertClean();assert.ok(active.replayAllowed);
        const second=await request();
        // A caller's report copy cannot substitute a different identity or source.
        Object.assign(second.a,{recordingFilename:'wrong.jsonl',sessionId:randomUUID()});
        const atAttempt=()=>{
            const parent=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY);
            if(!fs.existsSync(parent))return false;
            return fs.readdirSync(parent).some(id=>fs.existsSync(path.join(parent,id,'attempt.json')));
        };
        await assert.rejects(active.execute(second.req,()=>second.proof,async()=>{
            if(atAttempt())throw Error('test_authority_revoked_after_attempt');
        }),/test_authority_revoked_after_attempt|authorization_denied/);
        assert.ok(!active.replayAllowed&&!fs.existsSync(manifest));assert.ok(fs.existsSync(path.join(root,S3_MANAGEMENT_LOCK_FILENAME)));
        await active.beginShutdown();active.assertShutdownDrained();active=manager();assert.ok(!active.replayAllowed);
        const i=await active.inspect();assert.ok(i.status==='classified'&&'version' in i&&i.version===3,JSON.stringify(i));
        assert.equal(i.outcome,'not_created');assert.equal(i.establishedSessionId,null);
        const recovery:Extract<S3ManagementRequest,{kind:'recover_identity'}>={kind:'recover_identity',inspection:i};
        const evidence:S3ExclusiveAccessEvidence={...ordinary,recovery:{confirmationId:randomUUID(),operationId:i.operationId,inspectionRevision:i.inspectionRevision,
            previousOwnerExcluded:true,competingRecoveryExcluded:true,identityOutcome:{proposedSessionId:i.proposedSessionId,establishedSessionId:i.establishedSessionId,outcome:i.outcome}}};
        await assert.rejects(active.execute({...recovery,inspection:{...i,inspectionRevision:'f'.repeat(64)}},()=>evidence),/inspection_not_accepted/);
        const result=await active.execute(recovery,()=>evidence);assert.ok(result.kind==='recover_identity');assert.equal(result.result.outcome,'not_created');assert.equal(result.result.establishedSessionId,null);
        assert.ok(active.replayAllowed&&!fs.existsSync(manifest));assertClean();
        const failed=readS3VersionedArchivedManagementJournal(folder,i.operationId);assert.ok(failed.status==='available'&&failed.version===3);
        assert.equal(failed.journal.contentSha256,result.result.historySha256);
        const before=fs.readFileSync(path.join(folder,S3_MANAGEMENT_HISTORY_DIRECTORY,i.operationId,'intent.json'));
        const third=await request();let guards=0;
        const completed=await active.execute(third.req,()=>third.proof,async()=>{guards++;});assert.ok(completed.kind==='establish_identity');assert.equal(completed.result.outcome,'completed');
        assert.ok(guards>5&&drains>0&&active.replayAllowed);assertClean();
        const identity=readS3RecordingSessionIdentity(folder);assert.ok(identity.status==='available');
        assert.equal(identity.identity.sessionId,completed.result.establishedSessionId);assert.notEqual(identity.identity.sessionId,i.proposedSessionId);
        const history=readS3VersionedArchivedManagementJournal(folder,completed.result.operationId);assert.ok(history.status==='available'&&history.version===3);
        assert.equal(history.journal.contentSha256,completed.result.historySha256);
        assert.deepEqual(fs.readFileSync(path.join(folder,S3_MANAGEMENT_HISTORY_DIRECTORY,i.operationId,'intent.json')),before);
        const old=readS3VersionedArchivedManagementJournal(folder,i.operationId);assert.ok(old.status==='available'&&old.version===3);assert.equal(old.journal.contentSha256,failed.journal.contentSha256);
        await assert.rejects(active.execute(third.req,()=>third.proof),/identity_assessment_not_accepted/);
        const refreshed=await active.assessRepair({sessionId:identity.identity.sessionId});assert.ok(refreshed.status==='assessed');
        assert.equal(refreshed.scope,'managed_inventory');assert.equal(refreshed.sessionId,identity.identity.sessionId);assert.notEqual(refreshed.assessmentRevision,third.req.assessmentRevision);
        console.log('R7E3A5 actual worker establishment, revoked attempt, authorized V3 recovery, one-shot assessment, earlier history and refreshed catalog: PASS');
        console.log('Stage S3-R7E3A5 identity dashboard integration: PASS (hardware NONE)');
    }finally{await active.beginShutdown();active.assertShutdownDrained();fs.rmSync(temporary,{recursive:true,force:true});}
}
if(require.main===module)void test().catch(error=>{console.error('Stage S3-R7E3A5 FAILED:',error);process.exitCode=1;});
