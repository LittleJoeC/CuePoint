import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { S3ReplayLifecycleAdmission } from './s3-replay-lifecycle-admission';
import { S3DashboardManagementAuthorization } from './s3-dashboard-management-authorization';
import type { S3AuthorizedManagement,S3ExclusiveAccessEvidence,S3ManagementRequest } from './s3-dashboard-management-authorization';

async function selfTest():Promise<void>{
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7d4c1-')),root=fs.realpathSync(temp);
    const recording=path.join(root,'Recordings');fs.mkdirSync(recording);
    const sessionId=randomUUID(),operationId=randomUUID(),conditionsId=randomUUID(),revision='a'.repeat(64);
    const rename:S3ManagementRequest={kind:'rename',sessionId,destinationFolder:'Saturday Night Mix'};
    const recover:S3ManagementRequest={kind:'recover',inspection:{status:'classified',reason:null,operationId,sessionId,
        folderName:'Saturday Night Mix',outcome:'completed',phase:'attempted',journalContentSha256:'b'.repeat(64),
        inventorySha256:'c'.repeat(64),inspectionRevision:revision,lockRevision:'d'.repeat(64)}};
    const ordinary:S3ExclusiveAccessEvidence={root:recording,conditionsId,method:'operator_verified_exclusion',exclusiveAccessEstablished:true,recovery:null};
    const recovery:S3ExclusiveAccessEvidence={...ordinary,recovery:{confirmationId:randomUUID(),operationId,inspectionRevision:revision,
        previousOwnerExcluded:true,competingRecoveryExcluded:true}};
    let owned=true,current=ordinary;
    const lifecycle=new S3ReplayLifecycleAdmission();
    const auth=new S3DashboardManagementAuthorization(recording,{verify:()=>assert.ok(owned,'local_owner_lost')},lifecycle);
    const read=()=>current;
    const hold=()=>lifecycle.hold(()=>{},()=>{});
    let calls=0;
    const action=({assertAuthorized}:S3AuthorizedManagement)=>{assertAuthorized();calls++;};
    try{
        current={...ordinary,root:path.join(root,'Wrong')};assert.throws(()=>auth.reserve(rename,read),/exclusive_access_not_established/);
        current=ordinary;assert.throws(()=>auth.reserve(recover,read),/recovery_exclusion_not_established/);
        current={...recovery,recovery:{...recovery.recovery!,inspectionRevision:'e'.repeat(64)}};
        assert.throws(()=>auth.reserve(recover,read),/recovery_exclusion_not_established/);
        current={...recovery,recovery:{...recovery.recovery!,operationId:randomUUID()}};
        assert.throws(()=>auth.reserve(recover,read),/recovery_exclusion_not_established/);
        current={root:recording,conditionsId,method:'single_user_authorized',recovery:{confirmationId:randomUUID(),operationId,inspectionRevision:revision}};
        const singleUser=auth.reserve(recover,read);auth.discard(singleUser);
        current=ordinary;owned=false;assert.throws(()=>auth.reserve(rename,read),/local_owner_lost/);owned=true;
        const early=auth.reserve(rename,read);await assert.rejects(auth.run(early,action),/drain_unverified/);assert.equal(calls,0);auth.assertIdle();
        console.log('R7D4C1 exact root, exclusive evidence, recovery owner exclusion, local ownership and held barrier required: PASS');

        current=recovery;const grant=auth.reserve(recover,read);
        assert.throws(()=>auth.assertIdle(),/busy/);assert.throws(()=>auth.reserve(recover,read),/busy/);
        await assert.rejects(auth.run({...grant},action),/not_current/);await hold();
        let savedGuard:(()=>void)|undefined;
        await auth.run(grant,a=>{assert.deepEqual(a.request,recover);assert.equal(a.root,recording);
            assert.ok(Object.isFrozen(a.request)&&a.request.kind==='recover'&&Object.isFrozen(a.request.inspection));
            savedGuard=a.assertAuthorized;action(a);});
        assert.equal(calls,1);assert.throws(()=>savedGuard!(),/revoked/);await assert.rejects(auth.run(grant,action),/not_current/);
        assert.equal(lifecycle.admitting,false);lifecycle.assertHeld();auth.assertIdle();lifecycle.resume();
        assert.throws(()=>auth.reserve(recover,read),/confirmation_consumed/);
        current={...recovery,recovery:{...recovery.recovery!,confirmationId:randomUUID()}};
        const discarded=auth.reserve(recover,read);auth.discard(discarded);assert.throws(()=>auth.reserve(recover,read),/confirmation_consumed/);
        console.log('R7D4C1 immutable accepted inspection, single-use confirmation, fabricated token refusal, shutdown and discard guards: PASS');

        current=ordinary;const changed=auth.reserve(rename,read);await hold();current={...ordinary,conditionsId:randomUUID()};
        await assert.rejects(auth.run(changed,action),/exclusive_conditions_changed/);assert.equal(calls,1);auth.assertIdle();lifecycle.resume();
        current=ordinary;const renamed=auth.reserve(rename,read);await hold();
        const other=path.join(root,'Original');fs.renameSync(recording,other);fs.mkdirSync(recording);
        await assert.rejects(auth.run(renamed,action),/root_changed/);assert.equal(calls,1);fs.rmdirSync(recording);fs.renameSync(other,recording);lifecycle.resume();
        const lost=auth.reserve(rename,read);await hold();owned=false;await assert.rejects(auth.run(lost,action),/local_owner_lost/);owned=true;lifecycle.resume();
        console.log('R7D4C1 changed conditions, replacement root and lost local ownership refuse execution: PASS');

        const running=auth.reserve(rename,read);await hold();let finish!:()=>void;
        const wait=new Promise<void>(resolve=>{finish=resolve;});
        let activeGuard:(()=>void)|undefined;
        const pending=auth.run(running,async a=>{activeGuard=a.assertAuthorized;a.assertAuthorized();await wait;a.assertAuthorized();});
        // Competing execution and shutdown remain blocked until the actual
        // action settles, even after authorization is revoked.
        assert.throws(()=>auth.assertIdle(),/busy/);await assert.rejects(auth.run(running,action),/not_current/);
        auth.revoke();assert.throws(()=>activeGuard!(),/revoked/);assert.throws(()=>auth.assertIdle(),/busy/);
        const refused=assert.rejects(pending,/revoked/);finish();await refused;auth.assertIdle();lifecycle.assertHeld();lifecycle.resume();
        const sticky=auth.reserve(rename,read);await hold();await assert.rejects(auth.run(sticky,a=>{
            current={...ordinary,conditionsId:randomUUID()};assert.throws(a.assertAuthorized,/conditions_changed/);
            current=ordinary;assert.throws(a.assertAuthorized,/revoked/);
        }),/revoked/);lifecycle.assertHeld();auth.assertIdle();
        assert.deepEqual(fs.readdirSync(recording),[]); // no journal or authorization persisted
        console.log('R7D4C1 concurrent execution refusal, revocation, sticky failure, held admission and no filesystem mutation: PASS');

        // A failed actual lifecycle drain must not be bypassed using valid
        // operator evidence and an otherwise valid machine-local owner.
        const failedLifecycle=new S3ReplayLifecycleAdmission();
        const failedAuth=new S3DashboardManagementAuthorization(recording,{verify:()=>{}},failedLifecycle);
        const storage:S3ExclusiveAccessEvidence={...ordinary,method:'storage_restrictions'};
        const failedGrant=failedAuth.reserve(rename,()=>storage);
        failedLifecycle.retire(async()=>{throw Error('descriptor_close_unverified');});
        await assert.rejects(failedLifecycle.hold(()=>{},()=>{}),/retirement_unverified/);
        await assert.rejects(failedAuth.run(failedGrant,action),/drain_unverified/);assert.equal(calls,1);
        failedAuth.assertIdle();assert.ok(!failedLifecycle.admitting);
        assert.throws(()=>failedAuth.reserve(rename,()=>storage),/admission_closed/);
        const storageLifecycle=new S3ReplayLifecycleAdmission();
        const storageAuth=new S3DashboardManagementAuthorization(recording,{verify:()=>{}},storageLifecycle);
        const mutable={...rename};const storageGrant=storageAuth.reserve(mutable,()=>storage);
        Object.assign(mutable,{destinationFolder:'Changed after reservation'});
        await storageLifecycle.hold(()=>{},()=>{});
        await storageAuth.run(storageGrant,a=>{assert.deepEqual(a.request,rename);action(a);});
        assert.equal(calls,2);storageAuth.assertIdle();storageLifecycle.assertHeld();
        console.log('R7D4C1 storage-restriction evidence, immutable rename selector and failed real lifecycle drain refusal: PASS');
        const v4Gate=new S3ReplayLifecycleAdmission(),v4Auth=new S3DashboardManagementAuthorization(recording,{verify:()=>{}},v4Gate);
        const request:S3ManagementRequest={kind:'publish_reconstruction',draftId:randomUUID(),destinationName:'Composite',archiveOriginals:true,
            positions:[{name:'StageS3-fixture-a.jsonl',startNs:'0'},{name:'StageS3-fixture-b.jsonl',startNs:'1000000000'}]};
        const confirmation:S3ExclusiveAccessEvidence={...ordinary,reconstructionOperation:{confirmationId:randomUUID(),request}};
        assert.throws(()=>v4Auth.reserve(request,()=>ordinary),/confirmation_required/);
        assert.throws(()=>v4Auth.reserve({...request,archiveOriginals:false},()=>confirmation),/confirmation_changed/);
        assert.throws(()=>v4Auth.reserve({...request,positions:[request.positions[0],{...request.positions[1],startNs:'1'}]},()=>confirmation),/confirmation_changed/);
        const v4=v4Auth.reserve(request,()=>confirmation);await v4Gate.hold(()=>{},()=>{});
        await v4Auth.run(v4,a=>{a.assertAuthorized();assert.deepEqual(a.request,request);});v4Gate.resume();
        assert.throws(()=>v4Auth.reserve(request,()=>confirmation),/confirmation_consumed/);
        console.log('R9C V4 confirmation binds exact placement and archive preference; confirmation replay refused: PASS');
        console.log('Stage S3-R7D4C1 dashboard management authorization: PASS (hardware NONE)');
    }finally{fs.rmSync(root,{recursive:true,force:true});}
}
if(require.main===module)void selfTest().catch(error=>{console.error('Stage S3-R7D4C1 FAILED:',error);process.exitCode=1;});
