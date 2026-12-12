import * as assert from 'node:assert/strict';
import type { S3ManagementProgressSink } from './s3-management-progress';
import type { S3OfflineReplayDashboardControl } from './s3-dashboard-offline-replay-server';
import { parseS3ReconstructionPreviewRequest } from './s3-reconstruction-preview';
import { isS3ReconstructionDraftId } from './s3-reconstruction-calibration-draft';
import { parseS3TrackRecoverySelection } from './s3-track-recovery-management';

import type { S3ExclusiveAccessEvidence, S3ManagementRequest } from './s3-dashboard-management-authorization';

// R7D4C3B: private inherited Node IPC only. No HTTP route, environment
// credential, renderer bridge or standalone mutation command. The trusted
// desktop owns the evidence provider and answers every external guard.
const TAG='S3_MANAGEMENT_IPC_V1';
const GUARD_MS=30000;
type Message=Readonly<{tag:string;kind:string;id:string;sequence?:number;ok?:boolean;
    request?:unknown;evidence?:S3ExclusiveAccessEvidence}>;
type Active={id:string;sequence:number;denied:boolean;pending:null|{
    sequence:number;finish:(error?:Error)=>void}};
const validId=(v:unknown):v is string=>typeof v==='string'&&v.length===36&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);

// Read-only requests carry only a bounded selector or an accepted revision.
// In particular, the caller cannot provide library/decoder paths or reports.
function object(value:unknown):Record<string,unknown>{
    assert.ok(value!==null&&typeof value==='object'&&!Array.isArray(value),'management_repair_request_invalid');
    return value as Record<string,unknown>;
}
function fields(value:Record<string,unknown>,required:readonly string[],optional:readonly string[]=[]):void{
    assert.ok(required.every(k=>Object.prototype.hasOwnProperty.call(value,k))&&
        Object.keys(value).every(k=>required.includes(k)||optional.includes(k)),'management_repair_request_invalid');
}
const name=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<=255&&!/[\x00-\x1f\x7f]/.test(v);
const revision=(v:unknown):v is string=>typeof v==='string'&&v.length===64&&/^[a-f0-9]{64}$/.test(v);

export function attachS3DashboardManagementChannel(control:S3OfflineReplayDashboardControl):void {
    assert.ok(process.argv.includes('--desktop')&&process.connected&&process.send,'management_private_parent_required');
    let active:Active|null=null,closed=false,task:Promise<void>|null=null;
    const disconnect=():void=>{
        closed=true;
        if(active){active.denied=true;active.pending?.finish(Error('management_parent_disconnected'));}
        control.stop();
    };
    function send(value:Record<string,unknown>):void {
        assert.ok(!closed&&process.connected&&process.send,'management_parent_disconnected');
        process.send({tag:TAG,...value},undefined,undefined,(error:Error|null)=>{if(error)disconnect();});
    }
    function live(a:Active):void {
        assert.ok(!closed&&process.connected&&active===a&&!a.denied,'management_parent_authority_unavailable');
    }
    function external(a:Active):Promise<void> {
        live(a);assert.equal(a.pending,null,'management_parent_guard_overlapping');
        return new Promise((resolve,reject)=>{
            const sequence=++a.sequence;
            const finish=(error?:Error):void=>{
                if(a.pending?.sequence!==sequence)return;
                clearTimeout(timer);a.pending=null;
                if(error){a.denied=true;reject(error);}else resolve();
            };
            const timer=setTimeout(()=>finish(Error('management_parent_guard_expired')),GUARD_MS);
            a.pending={sequence,finish};
            try{send({kind:'guard',id:a.id,sequence});}catch(error){finish(Error(String(error)));}
        });
    }
    function receive(raw:unknown):void {
        if(closed||!raw||typeof raw!=='object')return;
        const m=raw as Message;
        if(m.tag!==TAG||!validId(m.id))return;
        if(m.kind==='guard_reply'){
            const a=active;
            if(!a||a.id!==m.id||!a.pending||a.pending.sequence!==m.sequence)return;
            a.pending.finish(m.ok===true?undefined:Error('management_parent_guard_refused'));
            return;
        }
        if(!['inspect','execute','assess_repair','preview_artwork','reconstruction_sources','reconstruction_preview','close_reconstruction_audition','apply_reconstruction_calibrations','open_individual_calibration','finish_individual_calibration','archived_recordings','track_recovery_segments','preview_track_recovery'].includes(m.kind))return;
        if(active){
            // Do not let a duplicate ID settle its original operation.
            if(active.id!==m.id)send({kind:'failed',id:m.id,reason:'management_parent_busy'});
            return;
        }
        const a:Active={id:m.id,sequence:0,denied:false,pending:null};active=a;
        // Informational messages are correlated with the admitted request.
        // A failed progress observation must never revoke mutation authority.
        const progress:S3ManagementProgressSink=value=>{
            if(!closed&&active===a&&!a.denied&&process.connected&&process.send)try{
                process.send({tag:TAG,kind:'progress',id:a.id,progress:value},undefined,undefined,()=>{});
            }catch{/* observer only */}
        };
        task=(async()=>{
            live(a);
            if(m.kind==='inspect')return control.management.inspect(progress);
            if(m.kind==='archived_recordings'){fields(object(m),['tag','kind','id','request']);assert.equal(m.request,null);return control.management.archivedRecordings();}
            if(m.kind==='track_recovery_segments'){
                fields(object(m),['tag','kind','id','request']);const r=object(m.request);fields(r,['reconstructionId']);assert.ok(validId(r.reconstructionId));
                return control.management.trackRecoverySegments(r.reconstructionId,progress);
            }
            if(m.kind==='preview_track_recovery'){
                fields(object(m),['tag','kind','id','request']);return control.management.previewTrackRecovery(parseS3TrackRecoverySelection(m.request),progress);
            }
            if(m.kind==='open_individual_calibration'){
                fields(object(m),['tag','kind','id','request']);const r=object(m.request);fields(r,['draftId','name','startNs']);
                assert.ok(isS3ReconstructionDraftId(r.draftId)&&name(r.name)&&/^StageS3-[A-Za-z0-9._-]+\.jsonl$/i.test(r.name)&&
                    (r.startNs===null||typeof r.startNs==='string'&&/^(0|-?[1-9]\d{0,13})$/.test(r.startNs)),'individual_calibration_selector_invalid');
                return control.management.openIndividualCalibration(r.draftId,r.name,r.startNs as string|null);
            }
            if(m.kind==='finish_individual_calibration'){
                fields(object(m),['tag','kind','id','request']);const r=object(m.request);fields(r,['draftId','sessionToken','revision']);
                const positive=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0;
                assert.ok(isS3ReconstructionDraftId(r.draftId)&&positive(r.sessionToken)&&(r.revision===null||positive(r.revision)),'individual_calibration_return_invalid');
                return control.management.finishIndividualCalibration(r.draftId,r.sessionToken,typeof r.revision==='number'?r.revision:null);
            }
            if(m.kind==='apply_reconstruction_calibrations'){
                fields(object(m),['tag','kind','id','request']);
                const r=object(m.request);fields(r,['draftId']);assert.ok(isS3ReconstructionDraftId(r.draftId),'reconstruction_draft_id_invalid');
                return control.management.applyReconstructionCalibrations(r.draftId);
            }
            if(m.kind==='close_reconstruction_audition'){
                fields(object(m),['tag','kind','id','request']);assert.equal(m.request,null,'audition_close_request_invalid');
                return control.management.closeReconstructionAudition();
            }
            if(m.kind==='reconstruction_preview'){
                fields(object(m),['tag','kind','id','request']);
                return control.management.reconstructionPreview(parseS3ReconstructionPreviewRequest(m.request),progress);
            }
            if(m.kind==='reconstruction_sources'){
                fields(object(m),['tag','kind','id','request']);
                const r=object(m.request);fields(r,['owner']);
                assert.ok(r.owner===null||name(r.owner)&&/^StageS3-[A-Za-z0-9._-]+\.jsonl$/i.test(r.owner),'reconstruction_source_selector_invalid');
                return control.management.reconstructionSources(r.owner as string|null,progress);
            }
            if(m.kind==='assess_repair'||m.kind==='preview_artwork'){
                fields(object(m),['tag','kind','id','request']);
                const r=object(m.request);
                if(m.kind==='assess_repair'){
                    fields(r,['selector'],['choice']);const selector=object(r.selector);
                    assert.equal(Object.keys(selector).length,1,'management_repair_selector_invalid');
                    assert.ok(r.choice===undefined||name(r.choice),'management_repair_audio_choice_invalid');
                    if(name(selector.name))return control.management.assessRepair({name:selector.name},r.choice as string|undefined,progress);
                    assert.ok(validId(selector.sessionId),'management_repair_selector_invalid');
                    return control.management.assessRepair({sessionId:selector.sessionId},r.choice as string|undefined,progress);
                }
                fields(r,['assessmentRevision']);assert.ok(revision(r.assessmentRevision),'management_repair_revision_invalid');
                return control.management.previewArtworkRepair(r.assessmentRevision,progress);
            }
            assert.ok(m.request&&m.evidence,'management_parent_evidence_required');
            const evidence=structuredClone(m.evidence),request=structuredClone(m.request) as S3ManagementRequest;
            return control.management.execute(request,()=>{live(a);return evidence;},()=>external(a),progress);
        })().then(result=>{
            if(!closed&&process.connected)send({kind:'done',id:a.id,result});
        },error=>{
            if(!closed&&process.connected)send({kind:'failed',id:a.id,reason:String(error).slice(0,2048)});
        }).catch(disconnect).finally(()=>{if(active===a){active=null;task=null;}});
    }
    process.on('message',receive);process.once('disconnect',disconnect);
    // Keep the transport available for all guards even after stdin quit. Only
    // disconnect after the actual server has completed verified shutdown.
    void control.stopped.then(async()=>{
        // A shutdown promise may resolve before the result continuation.
        // Keep IPC alive until the last admitted response has been queued.
        await task;
        closed=true;process.off('message',receive);process.off('disconnect',disconnect);
        if(process.connected)process.disconnect?.();
    },()=>{/* failed drain retains ownership; never force-disconnect */});
}
