import * as assert from 'node:assert/strict';
import type { S3ManagementProgress, S3ManagementProgressSink } from './s3-management-progress';
import { reportManagementProgress } from './s3-management-progress';
import * as path from 'node:path';
import { Worker,isMainThread,parentPort,workerData } from 'node:worker_threads';
import { inspectS3RecordingRepair } from './s3-recording-repair-assessment';
import type { S3RecordingRepairAssessment } from './s3-recording-repair-assessment';
import { previewS3RecordingArtworkRepair } from './s3-recording-artwork-repair-preview';
import type { S3ArtworkRepairPreview } from './s3-recording-artwork-repair-preview';
import type { S3RecordingSessionSelector } from './s3-recording-session-resolver';
import { assertS3ArtworkPublicationContext } from './s3-dashboard-artwork-publication';
import type { S3ArtworkPublicationContext } from './s3-dashboard-artwork-publication';
import type { S3ManagementRequest } from './s3-dashboard-management-authorization';
import { assertS3IdentityEstablishmentContext } from './s3-dashboard-identity-establishment';
import type { S3IdentityEstablishmentContext } from './s3-dashboard-identity-establishment';
import { inspectS3PortableRepairHistory } from './s3-portable-repair-history';
import type { S3PortableRepairHistory } from './s3-portable-repair-history';
import { reportS3Indeterminate } from './s3-processing-progress';

// R7E2B5C2: trusted dashboard configuration, not renderer-provided paths.
// Only this owner retains assessment/preview evidence. A report is read-only,
// not a grant. The publication worker will independently reacquire the output.
export type S3DashboardRepairConfiguration=Readonly<{settingsFile:string;decoderDirectory?:string}>;
type Assessed=Extract<S3RecordingRepairAssessment,{status:'assessed'}>;
type Previewed=Extract<S3ArtworkRepairPreview,{status:'previewed'}>;
type Publication=Extract<S3ManagementRequest,{kind:'publish_artwork'}>;
const TAG='S3_DASHBOARD_REPAIR_EVIDENCE_V1';
const SHA=/^[a-f0-9]{64}$/;
type Job=Readonly<{tag:typeof TAG;root:string;kind:'assess';selector:S3RecordingSessionSelector;choice?:string;decoderDirectory?:string}>|
    Readonly<{tag:typeof TAG;root:string;kind:'preview';assessment:Assessed;settingsFile:string}>;
type DashboardAssessment=S3RecordingRepairAssessment & Readonly<{repairHistory?:S3PortableRepairHistory}>;
type Reply=Readonly<{kind:'assess';report:S3RecordingRepairAssessment;repairHistory:S3PortableRepairHistory}>|Readonly<{kind:'preview';report:S3ArtworkRepairPreview}>;
type ProgressReply=Readonly<{kind:'progress';progress:S3ManagementProgress}>;
function run(job:Job,progress?:S3ManagementProgressSink):Promise<Reply>{
    return new Promise((resolve,reject)=>{
        const worker=new Worker(__filename,{workerData:job});
        let result:Reply|null=null,failure:Error|null=null;
        worker.on('message',(reply:Reply|ProgressReply)=>{
            if(reply?.kind==='progress'){if(!result&&!failure)reportManagementProgress(progress,reply.progress);return;}
            try{
                assert.ok(!result&&reply&&reply.kind===job.kind&&reply.report,'repair_evidence_worker_protocol_invalid');
                assert.ok(reply.report.status==='refused'||(reply.kind==='assess'?reply.report.status==='assessed':reply.report.status==='previewed'),'repair_evidence_worker_protocol_invalid');
                result=reply;
            }catch(error){failure??=error instanceof Error?error:Error(String(error));}
        });
        worker.once('error',error=>{failure??=error instanceof Error?error:Error(String(error));});
        // No forced termination. A message is not proof of worker closure.
        worker.once('exit',code=>{
            if(failure)reject(failure);
            else if(code!==0||!result)reject(Error('repair_evidence_worker_exit_unverified'));
            else resolve(result);
        });
    });
}
export class S3DashboardRepairEvidence {
    private readonly root:string;
    private readonly configuration:S3DashboardRepairConfiguration;
    private assessment:Assessed|null=null;
    private preview:Previewed|null=null;
    private generation=0;
    constructor(root:string,configuration:S3DashboardRepairConfiguration){
        assert.ok(isMainThread&&path.isAbsolute(root)&&configuration&&typeof configuration.settingsFile==='string'&&path.isAbsolute(configuration.settingsFile),'repair_evidence_trusted_configuration_required');
        assert.ok(configuration.decoderDirectory===undefined||typeof configuration.decoderDirectory==='string'&&path.isAbsolute(configuration.decoderDirectory),'repair_evidence_decoder_directory_invalid');
        this.root=path.resolve(root);
        this.configuration=Object.freeze({settingsFile:path.resolve(configuration.settingsFile),decoderDirectory:configuration.decoderDirectory===undefined?undefined:path.resolve(configuration.decoderDirectory)});
    }
    invalidate():void{this.generation++;this.assessment=null;this.preview=null;}
    async assess(selector:S3RecordingSessionSelector,choice:string|undefined,assertHeld:()=>void,progress?:S3ManagementProgressSink):Promise<DashboardAssessment>{
        this.invalidate();const generation=this.generation;
        assertHeld();
        const selected=structuredClone(selector);
        const result=await run({tag:TAG,root:this.root,kind:'assess',selector:selected,choice,decoderDirectory:this.configuration.decoderDirectory},progress);
        assertHeld();assert.equal(this.generation,generation,'repair_evidence_invalidated');assert.equal(result.kind,'assess');
        // Keep the display-only history projection out of the accepted
        // assessment, its revision, and all publication/identity contexts.
        if(result.report.status==='assessed'){
            this.assessment=structuredClone(result.report);
            return {...structuredClone(result.report),repairHistory:structuredClone(result.repairHistory)};
        }
        return structuredClone(result.report);
    }
    async previewArtwork(revision:string,assertHeld:()=>void,progress?:S3ManagementProgressSink):Promise<S3ArtworkRepairPreview>{
        this.preview=null;
        const a=this.assessment;
        if(!a||typeof revision!=='string'||!SHA.test(revision)||a.assessmentRevision!==revision){
            this.invalidate();return Object.freeze({status:'refused',reason:'repair_evidence_assessment_not_accepted'});
        }
        const generation=++this.generation;
        assertHeld();
        const result=await run({tag:TAG,root:this.root,kind:'preview',assessment:a,settingsFile:this.configuration.settingsFile},progress);
        assertHeld();assert.equal(this.generation,generation,'repair_evidence_invalidated');assert.equal(result.kind,'preview');
        if(result.report.status==='previewed'){
            assert.equal(result.report.assessmentRevision,a.assessmentRevision,'repair_evidence_preview_binding_changed');
            assert.equal(result.report.sessionId,a.sessionId,'repair_evidence_preview_identity_changed');
            this.preview=structuredClone(result.report);
        }else this.invalidate();
        return structuredClone(result.report);
    }
    // Internal one-shot handoff for the next lifecycle integration checkpoint.
    // Does not authorize execution, acquire a lease, or return a reusable grant.
    takeIdentityContext(request:Extract<S3ManagementRequest,{kind:'establish_identity'}>):S3IdentityEstablishmentContext{
        const a=this.assessment;this.invalidate();
        assert.ok(a,'repair_evidence_identity_assessment_not_accepted');
        const context={assessment:a};assertS3IdentityEstablishmentContext(request,context);
        return structuredClone(context);
    }
    takePublicationContext(request:Publication):S3ArtworkPublicationContext{
        const a=this.assessment,p=this.preview;this.invalidate();
        assert.ok(a&&p,'repair_evidence_preview_not_accepted');
        const context={assessment:a,preview:p,settingsFile:this.configuration.settingsFile};
        assertS3ArtworkPublicationContext(request,context);return structuredClone(context);
    }
}
async function workerMain(job:Job):Promise<void>{
    assert.ok(!isMainThread&&parentPort&&job?.tag===TAG&&typeof job.root==='string','repair_evidence_worker_invalid_job');
    const port=parentPort;
    const progress:S3ManagementProgressSink=value=>port.postMessage({kind:'progress',progress:value} satisfies ProgressReply);
    try{
        if(job.kind==='assess'){
            const report=await inspectS3RecordingRepair(job.root,job.selector,job.choice,job.decoderDirectory,undefined,progress);
            reportS3Indeterminate(progress,'analyse_evidence');
            const repairHistory=inspectS3PortableRepairHistory(job.root,report);
            port.postMessage({kind:'assess',report,repairHistory} satisfies Reply);
        }
        else{
            assert.equal(job.kind,'preview','repair_evidence_worker_invalid_kind');
            port.postMessage({kind:'preview',report:previewS3RecordingArtworkRepair(job.root,job.assessment,job.settingsFile,undefined,progress)} satisfies Reply);
        }
    }finally{port.close();}
}
if(require.main===module){
    if(isMainThread){console.error('Repair evidence requires the Replay Dashboard.');process.exitCode=1;}
    else void workerMain(workerData as Job).catch(error=>{console.error(error);process.exitCode=1;});
}
