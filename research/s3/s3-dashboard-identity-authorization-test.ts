import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { S3DashboardManagementAuthorization } from './s3-dashboard-management-authorization';
import type { S3ExclusiveAccessEvidence,S3ManagementRequest,S3IdentityManagementRequest } from './s3-dashboard-management-authorization';
import { S3ReplayLifecycleAdmission } from './s3-replay-lifecycle-admission';
import { executeS3DashboardManagement } from './s3-dashboard-management-execution';

// Authorization only: no production recording or identity writer is invoked.
async function test():Promise<void>{
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7e3a5a-')));
    const lifecycle=new S3ReplayLifecycleAdmission();let owned=true;
    const auth=new S3DashboardManagementAuthorization(root,{verify:()=>assert.ok(owned,'identity_test_owner_lost')},lifecycle);
    const hold=()=>lifecycle.hold(()=>{},()=>{});
    const folderName='StageS3-2001-02-03T04-05-06-007Z-ab0001',recordingFilename=folderName+'.jsonl',assessmentRevision='a'.repeat(64);
    const establish:Extract<S3IdentityManagementRequest,{kind:'establish_identity'}>={kind:'establish_identity',recordingFilename,assessmentRevision};
    const ordinary:S3ExclusiveAccessEvidence={root,conditionsId:randomUUID(),method:'operator_verified_exclusion',exclusiveAccessEstablished:true,recovery:null};
    const createProof=():S3ExclusiveAccessEvidence=>({...ordinary,identityEstablishment:{confirmationId:randomUUID(),recordingFilename,assessmentRevision}});
    const proposedSessionId=randomUUID(),operationId=randomUUID(),inspectionRevision='b'.repeat(64);
    const recover:Extract<S3IdentityManagementRequest,{kind:'recover_identity'}>={kind:'recover_identity',inspection:{status:'classified',reason:null,version:3,
        kind:'identity_establishment',operationId,folderName,recordingFilename,proposedSessionId,establishedSessionId:null,outcome:'not_created',phase:'attempted',
        journalContentSha256:'c'.repeat(64),inventorySha256:'d'.repeat(64),lockRevision:'e'.repeat(64),inspectionRevision}};
    const recoveryProof=(request:typeof recover=recover):S3ExclusiveAccessEvidence=>({...ordinary,recovery:{confirmationId:randomUUID(),operationId:request.inspection.operationId,
        inspectionRevision:request.inspection.inspectionRevision,previousOwnerExcluded:true,competingRecoveryExcluded:true,
        identityOutcome:{proposedSessionId:request.inspection.proposedSessionId,establishedSessionId:request.inspection.establishedSessionId,outcome:request.inspection.outcome}}});
    let proof=ordinary;const read=()=>proof;
    const refuse=(request:unknown,evidence:unknown,expected:RegExp)=>assert.throws(()=>auth.reserve(request as S3ManagementRequest,()=>evidence as S3ExclusiveAccessEvidence),expected);
    try{
        refuse(establish,ordinary,/identity_establishment_not_confirmed/);
        const creation=createProof(),confirmation=creation.identityEstablishment!;
        for(const recordingFilename of ['../foreign.jsonl','StageS3-legacy.jsonl','C:\\foreign.jsonl',folderName+'.JSONL'])
            refuse({...establish,recordingFilename},creation,/selector_invalid/);
        refuse({...establish,assessmentRevision:'invalid'},creation,/selector_invalid/);
        refuse({...establish,assessment:{}},creation,/shape_invalid/);
        refuse({...establish,sessionId:proposedSessionId},creation,/shape_invalid/);
        refuse(establish,{...creation,identityEstablishment:{...confirmation,assessmentRevision:'f'.repeat(64)}},/not_confirmed/);
        refuse(establish,{...creation,identityEstablishment:{...confirmation,recordingFilename:recordingFilename+'x'}},/not_confirmed/);
        refuse(establish,{...creation,identityEstablishment:{...confirmation,manifest:{}}},/confirmation_invalid/);
        refuse(establish,{...creation,publication:{}},/wrong_scope/);
        refuse(establish,{...creation,recovery:recoveryProof().recovery},/wrong_scope/);
        refuse({kind:'rename',sessionId:randomUUID(),destinationFolder:'Other'},creation,/wrong_scope/);
        refuse(establish,{...creation,root:path.join(root,'other')},/exclusive_access_not_established/);
        owned=false;refuse(establish,creation,/identity_test_owner_lost/);owned=true;
        proof=creation;const mutable={...establish},grant=auth.reserve(mutable,read);
        mutable.recordingFilename='changed';await hold();
        await auth.run(grant,a=>{assert.deepEqual(a.request,establish);assert.ok(Object.isFrozen(a.request));a.assertAuthorized();});
        lifecycle.resume();refuse(establish,creation,/confirmation_consumed/);
        proof=createProof();const discarded=auth.reserve(establish,read);auth.discard(discarded);refuse(establish,proof,/confirmation_consumed/);
        console.log('R7E3A5A exact establishment selector, explicit single-use confirmation, root and ownership binding: PASS');

        const valid=recoveryProof(),r=valid.recovery!,outcome=r.identityOutcome!;
        refuse(recover,ordinary,/recovery_exclusion_not_established/);
        for(const changed of [{...r,operationId:randomUUID()},{...r,inspectionRevision:'f'.repeat(64)}])refuse(recover,{...valid,recovery:changed},/recovery_exclusion_not_established/);
        const {previousOwnerExcluded:_previous,competingRecoveryExcluded:_competing,...singleUserRecovery}=r;
        proof={...valid,method:'single_user_authorized',exclusiveAccessEstablished:undefined,recovery:{...singleUserRecovery,confirmationId:randomUUID()}};
        auth.discard(auth.reserve(recover,read));
        const {identityOutcome:ignored,...withoutOutcome}=r;assert.ok(ignored);
        refuse(recover,{...valid,recovery:withoutOutcome},/outcome_not_confirmed/);
        for(const changed of [{...outcome,proposedSessionId:randomUUID()},{...outcome,establishedSessionId:proposedSessionId},{...outcome,outcome:'completed'}])
            refuse(recover,{...valid,recovery:{...r,identityOutcome:changed}},/outcome_not_confirmed/);
        refuse(recover,{...valid,recovery:{...r,artworkDisposition:null}},/wrong_scope/);
        refuse(recover,{...valid,identityEstablishment:confirmation},/wrong_scope/);
        refuse(recover,{...valid,publication:{}},/wrong_scope/);
        for(const changed of [{version:2},{kind:'artwork_publication'},{folderName:'Other'},{recordingFilename:'../foreign.jsonl'},
            {operationId:proposedSessionId},{inspectionRevision:'bad'}])refuse({...recover,inspection:{...recover.inspection,...changed}},valid,/inspection_invalid/);
        for(const changed of [{establishedSessionId:proposedSessionId},{outcome:'completed'},{phase:'prepared'},{outcome:'not_attempted'}])
            refuse({...recover,inspection:{...recover.inspection,...changed}},valid,/outcome_invalid/);
        refuse({...recover,inspection:{...recover.inspection,sessionId:proposedSessionId}},valid,/shape_invalid/);
        refuse({...recover,unexpected:true},valid,/shape_invalid/);
        const v1={kind:'recover',inspection:{...recover.inspection,sessionId:proposedSessionId,outcome:'completed'}};
        refuse(v1,valid,/recovery_inspection_invalid/);
        const renameRecovery:S3ManagementRequest={kind:'recover',inspection:{status:'classified',reason:null,operationId,sessionId:proposedSessionId,folderName,
            outcome:'completed',phase:'attempted',journalContentSha256:'c'.repeat(64),inventorySha256:'d'.repeat(64),lockRevision:'e'.repeat(64),inspectionRevision}};
        refuse(renameRecovery,valid,/identity_recovery_confirmation_wrong_scope/);
        const artworkRecovery:S3ManagementRequest={kind:'recover_artwork',inspection:{status:'classified',reason:null,version:2,kind:'artwork_publication',operationId,sessionId:proposedSessionId,folderName,
            outcome:'not_attempted',phase:'prepared',outputLocation:'absent',outputDirectoryIdentity:null,journalContentSha256:'c'.repeat(64),inventorySha256:'d'.repeat(64),lockRevision:'e'.repeat(64),inspectionRevision},disposition:null};
        refuse(artworkRecovery,{...valid,recovery:{...r,artworkDisposition:null}},/identity_recovery_confirmation_wrong_scope/);
        proof=valid;const accepted=structuredClone(recover),recoveryGrant=auth.reserve(accepted,read);
        Object.assign(accepted.inspection,{outcome:'completed',establishedSessionId:proposedSessionId});await hold();
        await auth.run(recoveryGrant,a=>{assert.deepEqual(a.request,recover);assert.ok(a.request.kind==='recover_identity'&&Object.isFrozen(a.request.inspection));a.assertAuthorized();});
        lifecycle.resume();refuse(recover,valid,/confirmation_consumed/);
        refuse(establish,{...createProof(),identityEstablishment:{...confirmation,confirmationId:r.confirmationId}},/confirmation_consumed/);
        for(const inspection of [{...recover.inspection,outcome:'not_attempted' as const,phase:'prepared' as const},
            {...recover.inspection,outcome:'completed' as const,establishedSessionId:proposedSessionId,phase:'settled' as const}]){
            const request:typeof recover={kind:'recover_identity',inspection};proof=recoveryProof(request);const g=auth.reserve(request,read);await hold();
            await auth.run(g,a=>{assert.deepEqual(a.request,request);a.assertAuthorized();});lifecycle.resume();
        }
        console.log('R7E3A5A V3 inspection, proposed/established UUID, all outcomes, exclusion and cross-version confirmation refusal: PASS');

        proof=recoveryProof();const pending=auth.reserve(recover,read);await hold();
        await assert.rejects(auth.run(pending,a=>{
            a.assertAuthorized();const previous=proof;proof={...proof,conditionsId:randomUUID()};
            assert.throws(a.assertAuthorized,/exclusive_conditions_changed/);proof=previous;assert.throws(a.assertAuthorized,/revoked/);
        }),/revoked/);auth.assertIdle();lifecycle.resume();
        proof=createProof();const early=auth.reserve(establish,read);await assert.rejects(auth.run(early,()=>assert.fail('unheld barrier admitted')),/drain_unverified/);
        // A valid establishment grant without the separately retained
        // assessment cannot start a worker or contact the external guard.
        proof=createProof();const reserved=auth.reserve(establish,read);await hold();
        let external=0;
        await assert.rejects(executeS3DashboardManagement(auth,reserved,()=>assert.fail('unexpected completion'),async()=>{external++;}),/identity_establishment_context_required/);
        assert.equal(external,0);auth.assertIdle();lifecycle.resume();
        assert.deepEqual(fs.readdirSync(root),[]);
        console.log('R7E3A5A held lifecycle, sticky revocation, missing trusted context refusal and no mutation: PASS');
        console.log('Stage S3-R7E3A5A identity management authorization: PASS (hardware NONE)');
    }finally{fs.rmSync(root,{recursive:true,force:true});}
}
if(require.main===module)void test().catch(error=>{console.error('Stage S3-R7E3A5A FAILED:',error);process.exitCode=1;});
