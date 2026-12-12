import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { S3DashboardManagementAuthorization } from './s3-dashboard-management-authorization';
import type { S3ExclusiveAccessEvidence,S3ManagementRequest } from './s3-dashboard-management-authorization';
import { executeS3DashboardManagement } from './s3-dashboard-management-execution';
import type { S3ArtworkPublicationContext } from './s3-dashboard-artwork-publication';
import { S3ReplayLifecycleAdmission } from './s3-replay-lifecycle-admission';
import { acquireS3DashboardProcessOwnership } from './s3-dashboard-process-ownership';
import { establishS3RecordingSessionIdentity } from './s3-recording-session-identity';
import { captureS3RecordingManagementInventory } from './s3-recording-management-inventory';
import { S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY } from './s3-recording-management-journal';

// Intentionally forged assessment/preview to test refusal, not a successful
// artwork acquisition fixture. The real output planner must reject it before
// mutation. Publication/reader integration remains covered by R7E2 tests.
const NAME='StageS3-2001-02-03T04-05-06-007Z-ab0001';
const DATA=Buffer.from([{kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
    {kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'2000000000'}].map(x=>JSON.stringify(x)).join('\n')+'\n');
type Request=Extract<S3ManagementRequest,{kind:'publish_artwork'}>;
async function test():Promise<void>{
    const base=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7e2b5b2-')));
    const root=path.join(base,'Recordings'),folder=path.join(root,NAME),file=path.join(folder,NAME+'.jsonl');
    const owner=process.platform==='win32'?await acquireS3DashboardProcessOwnership():null;
    try{
        fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(file,DATA);
        const identity=establishS3RecordingSessionIdentity(root,file,()=>{}),original=captureS3RecordingManagementInventory(root,folder);
        const request:Request={kind:'publish_artwork',sessionId:identity.sessionId,assessmentRevision:'a'.repeat(64),previewRevision:'b'.repeat(64)};
        const context:S3ArtworkPublicationContext={settingsFile:path.join(base,'missing-settings.json'),
            assessment:{status:'assessed',scope:'managed_inventory',mutationAuthorized:false,timingAuthorized:false,
                sessionId:identity.sessionId,assessmentRevision:request.assessmentRevision} as S3ArtworkPublicationContext['assessment'],
            preview:{status:'previewed',mutationAuthorized:false,timingAuthorized:false,sessionId:identity.sessionId,
                assessmentRevision:request.assessmentRevision,previewRevision:request.previewRevision,candidateTracks:1} as S3ArtworkPublicationContext['preview']};
        const evidence=():S3ExclusiveAccessEvidence=>({root,conditionsId:randomUUID(),method:'operator_verified_exclusion',exclusiveAccessEstablished:true,recovery:null,
            publication:{confirmationId:randomUUID(),sessionId:request.sessionId,assessmentRevision:request.assessmentRevision,previewRevision:request.previewRevision}});
        const lifecycle=new S3ReplayLifecycleAdmission(),auth=new S3DashboardManagementAuthorization(root,{verify:()=>owner?.verify()},lifecycle);
        const clean=()=>{assert.deepEqual(fs.readdirSync(root),[NAME]);assert.deepEqual(captureS3RecordingManagementInventory(root,folder),original);
            assert.ok(!fs.existsSync(path.join(root,S3_MANAGEMENT_LOCK_FILENAME))&&!fs.existsSync(path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY)));};
        let proof=evidence();const {publication,...without}=proof;assert.ok(publication);
        assert.throws(()=>auth.reserve(request,()=>without),/publication_not_confirmed/);
        assert.throws(()=>auth.reserve(request,()=>({...proof,publication:{...publication,previewRevision:'c'.repeat(64)}})),/publication_not_confirmed/);
        const foreign={...request,settingsFile:'untrusted'};
        assert.throws(()=>auth.reserve(foreign,()=>proof),/publication_shape_invalid/);
        assert.throws(()=>auth.reserve({kind:'rename',sessionId:request.sessionId,destinationFolder:'other'},()=>proof),/confirmation_wrong_scope/);
        const unused=auth.reserve(request,()=>proof);auth.discard(unused);
        assert.throws(()=>auth.reserve(request,()=>proof),/publication_confirmation_consumed/);clean();
        proof=evidence();let grant=auth.reserve(request,()=>proof);
        await assert.rejects(executeS3DashboardManagement(auth,grant,undefined,undefined,context),/drain_unverified/);clean();
        const run=async(ctx:S3ArtworkPublicationContext|undefined,expected:RegExp,external?:()=>Promise<void>)=>{
            proof=evidence();grant=auth.reserve(request,()=>proof);await lifecycle.hold(()=>{},()=>{});
            await assert.rejects(executeS3DashboardManagement(auth,grant,undefined,external,ctx),expected);
            auth.assertIdle();lifecycle.assertHeld();clean();lifecycle.resume();
        };
        await run(undefined,/publication_context_required/);
        await run({...context,settingsFile:'relative'},/trusted_settings_required/);
        await run({...context,preview:{...context.preview,previewRevision:'c'.repeat(64)}},/accepted_evidence_required/);
        await run(context,process.platform==='win32'?/artwork_preview_assessment_revision_invalid/:/artwork_publish_requires_windows/);
        await run(context,/revoked/,async()=>{auth.revoke();});
        console.log('R7E2B5B2 publication request shape, explicit one-use confirmation, trusted context, held drain, forged evidence refusal and clean root: PASS (hardware NONE)');
        if(process.platform!=='win32')console.log('R7E2B5B2 native publication planner refusal: NOT RUN (unsupported platform)');
        console.log('Stage S3-R7E2B5B2 artwork publication authorization and worker: PASS');
    }finally{await owner?.release(()=>{});fs.rmSync(base,{recursive:true,force:true});}
}
if(require.main===module)void test().catch(error=>{console.error('Stage S3-R7E2B5B2 FAILED:',error);process.exitCode=1;});
