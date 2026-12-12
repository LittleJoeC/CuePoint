import * as assert from 'node:assert/strict';
import type { S3ManagementProgressSink } from './s3-management-progress';
import { managementStage } from './s3-management-progress';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { S3DashboardManagementAuthorization } from './s3-dashboard-management-authorization';
import type { S3ExclusiveAccessEvidence, S3ManagementRequest } from './s3-dashboard-management-authorization';
import { executeS3DashboardManagement } from './s3-dashboard-management-execution';
import type { S3DashboardManagementResult } from './s3-dashboard-management-execution';
import type { S3DashboardProcessOwnership } from './s3-dashboard-process-ownership';
import { S3ReplayLifecycleAdmission } from './s3-replay-lifecycle-admission';
import { S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY } from './s3-recording-management-journal';
import { inspectS3InterruptedManagementOperation } from './s3-recording-management-recovery-inspection';
import type { S3ManagementRecoveryInspection } from './s3-recording-management-recovery-inspection';
import { inspectS3InterruptedArtworkPublication } from './s3-recording-artwork-publication-recovery-inspection';
import type { S3ArtworkRecoveryInspection } from './s3-recording-artwork-publication-recovery-inspection';
import { scanS3RecordingSessions } from './s3-recording-session-resolver';
import type { S3RecordingSessionSelector } from './s3-recording-session-resolver';
import { S3DashboardRepairEvidence } from './s3-dashboard-repair-evidence';
import type { S3DashboardRepairConfiguration } from './s3-dashboard-repair-evidence';
import type { S3RecordingRepairAssessment } from './s3-recording-repair-assessment';
import type { S3ArtworkRepairPreview } from './s3-recording-artwork-repair-preview';
import type { S3ArtworkPublicationContext } from './s3-dashboard-artwork-publication';
import type { S3IdentityEstablishmentContext } from './s3-dashboard-identity-establishment';
import { inspectS3InterruptedIdentityEstablishment } from './s3-recording-identity-recovery-inspection';
import type { S3IdentityRecoveryInspection } from './s3-recording-identity-recovery-inspection';
import { listS3ReconstructionSources } from './s3-reconstruction-source-selection';
import type { S3ReconstructionSourceSelection } from './s3-reconstruction-source-selection';
import { parseS3ReconstructionPreviewRequest, previewS3ReconstructionInWorker } from './s3-reconstruction-preview';
import type { S3ReconstructionPreview, S3ReconstructionPreviewRequest } from './s3-reconstruction-preview';
import { resolveS3RecordingSession } from './s3-recording-session-resolver';
import { sourceGuard } from './s3-recording-sync-persistence';
import { S3DecoderExecution } from './s3-audio-decoder-runtime';
import { S3VersionedReplayAudioSource } from './s3-versioned-replay-audio-source';
import { readS3ReplayDesktopRuntime } from './s3-replay-desktop-runtime';
import { S3ReconstructionCalibrationDraft, isS3ReconstructionDraftId } from './s3-reconstruction-calibration-draft';
import type { S3ReconstructionCalibrationApplication, S3ReconstructionCalibrationContext, S3ReconstructionCalibrationReceipt } from './s3-reconstruction-calibration-draft';
import type * as http from 'node:http';
import { s3RecoveryNames as recoveryNames } from './s3-recording-management-recovery-inspection';

type ReconstructionAuditionReturn=Readonly<{draftAvailable:boolean;auditionPath:string|null;auditionReason:string|null}>;
export type S3IndividualCalibrationOpen=Readonly<{status:'opened';draftId:string;name:string;sessionToken:number}>|
    (Readonly<{status:'refused';draftId:string;reason:string}>&ReconstructionAuditionReturn);
export type S3IndividualCalibrationReturn=Readonly<{status:'returned';draftId:string;name:string;receipt:S3ReconstructionCalibrationReceipt|null}>&ReconstructionAuditionReturn;

type ManagedReconstructionPreview=S3ReconstructionPreview & Readonly<{auditionPath?:string|null;auditionReason?:string|null;draftId?:string|null}>;

// R7D4C3A: one coordinator owned by the actual offline dashboard. No HTTP
// mutation route, renderer evidence provider, CLI writer, or reusable grant.
// Trusted in-process callers supply a LIVE evidence reader; a future desktop
// transport must establish that trust before exposing these methods.
import { readS3V4Journal } from './s3-recording-reconstruction-operation-journal';
import { S3_V4_STAGE_PREFIX } from './s3-recording-reconstruction-operation-contract';
import { inspectS3V4Recovery } from './s3-reconstruction-management-recovery';
import type { S3V4RecoveryInspection } from './s3-reconstruction-management-recovery';
import { listS3ArchivedRecordings } from './s3-reconstruction-archive';
import type { S3ArchivedRecordingListing } from './s3-reconstruction-archive';
import type { S3ReconstructionPublicationRequest } from './s3-reconstruction-publication';
import { scanS3Reconstructions } from './s3-reconstruction-catalog';
import { inspectS3TrackRecoveryReplacement, S3_TRACK_RECOVERY_REPLACEMENT_RECORD } from './s3-track-recovery-persistence';
import { assertS3TrackRecoveryReviewed, previewS3TrackRecoveryInWorker, listS3TrackRecoverySegmentsInWorker, parseS3TrackRecoverySelection } from './s3-track-recovery-management';
import type { S3TrackRecoveryInspection, S3TrackRecoverySelection, S3TrackRecoveryReview, S3TrackRecoveryReviewResult, S3TrackRecoverySegmentsResult } from './s3-track-recovery-management';

const INSPECT_TAG='S3_DASHBOARD_MANAGEMENT_INSPECT_V1';
const ROOT_LIMIT=32768;
type RootState='idle'|'missing'|'pending'|'refused';
export type S3DashboardManagementInspection=S3ManagementRecoveryInspection|S3ArtworkRecoveryInspection|S3IdentityRecoveryInspection|S3V4RecoveryInspection|S3TrackRecoveryInspection;
type Classified=Extract<S3DashboardManagementInspection,{status:'classified'}>;
// V3 can explicitly recognize older evidence. Fall back only on positive
// version admission, never reinterpret unresolved or mixed-version records.
async function inspectOperation(root:string,decoderDirectory?:string):Promise<S3DashboardManagementInspection>{
    // Recognize only validated V4 journals, or a root reconstruction stage.
    // Unknown/malformed evidence remains unresolved in the older inspectors.
    try{
        const all=recoveryNames(root,ROOT_LIMIT);
        if(all.some(n=>n.normalize('NFC').toLowerCase().startsWith(S3_V4_STAGE_PREFIX)))return inspectS3V4Recovery(root,decoderDirectory);
        if(all.includes(S3_MANAGEMENT_JOURNAL_DIRECTORY)){
            const ids=recoveryNames(path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),ROOT_LIMIT);
            if(ids.some(n=>n.normalize('NFC').toLowerCase()===S3_TRACK_RECOVERY_REPLACEMENT_RECORD)){
                const inspected=inspectS3TrackRecoveryReplacement(root);
                if(inspected.status==='classified')return {...inspected,kind:'track_recovery_replacement',version:'track_recovery_v1',reason:null};
                return {status:'unresolved',version:'track_recovery_v1',operationId:null,reason:inspected.status==='unresolved'?inspected.reason:'track_recovery_evidence_missing'};
            }
            if(ids.length===1&&readS3V4Journal(root,ids[0]).status==='available')return inspectS3V4Recovery(root,decoderDirectory);
        }
    }catch{/* preserve existing missing/unsafe root inspection behavior */}
    const identity=inspectS3InterruptedIdentityEstablishment(root);
    // Preserve the established orphan-stage diagnostic when no operation
    // is present. It is still an unresolved admission, never a fallback.
    if(identity.status==='unresolved'&&identity.operationId===null&&identity.reason==='identity_recovery_orphan_stage')
        return Object.freeze({...identity,reason:'artwork_recovery_orphan_stage'});
    if(identity.status!=='unresolved'||identity.reason!=='identity_recovery_not_identity_operation')return identity;
    const artwork=inspectS3InterruptedArtworkPublication(root);
    return artwork.status==='unresolved'&&artwork.reason==='artwork_recovery_not_artwork_operation'?
        inspectS3InterruptedManagementOperation(root):artwork;
}
function rootState(root:string):RootState {
    // Recheck actual membership, not cached directory timestamps.
    // Only read-only scans retry; no mutation or accepted recovery retries.
    const knownDirectories=new Map<string,string>(),knownPending=new Set<string>();
    const identity=(s:fs.BigIntStats)=>[s.dev,s.ino,s.mode].join(':');
    const membership=(folder:string,limit:number):string=>{
        const names:string[]=[],dir=fs.opendirSync(folder);
        try{for(let e=dir.readSync();e!==null;e=dir.readSync()){assert.ok(names.length<limit,'management_entry_limit');names.push(e.name);}}
        finally{dir.closeSync();}return JSON.stringify(names.sort());
    };
    try {
        for(let attempt=0;attempt<3;attempt++){
            const seenDirectories=new Set<string>(),pending=new Set<string>();
            let changed=false;
            const observe=(folder:string,s:fs.BigIntStats,reason:string)=>{
                assert.ok(s.isDirectory()&&!s.isSymbolicLink(),reason);
                const id=identity(s),previous=knownDirectories.get(folder);
                if(previous!==undefined)assert.equal(id,previous,reason);
                else knownDirectories.set(folder,id);
                seenDirectories.add(folder);
            };
            const finish=(folder:string,listed:string[],reason:string)=>{
                const after=fs.lstatSync(folder,{bigint:true});
                observe(folder,after,reason);
                if(membership(folder,folder===root?ROOT_LIMIT:4096)!==JSON.stringify(listed.sort()))changed=true;
            };
            let first:fs.BigIntStats;
            try{first=fs.lstatSync(root,{bigint:true});}
            catch(error){if(attempt===0&&(error as NodeJS.ErrnoException).code==='ENOENT')return 'missing';throw error;}
            observe(root,first,'management_root_changed');
            assert.equal(path.relative(root,fs.realpathSync(root)),'','management_root_unsafe');
            const rootMembers:string[]=[];
            const dir=fs.opendirSync(root);let count=0;
            try{for(let e=dir.readSync();e!==null;e=dir.readSync()){
                assert.ok(++count<=ROOT_LIMIT,'management_root_entry_limit');
                rootMembers.push(e.name);
                const key=e.name.normalize('NFC').toLowerCase(),folder=path.join(root,e.name);
                if(key===S3_MANAGEMENT_LOCK_FILENAME||key===S3_MANAGEMENT_JOURNAL_DIRECTORY||key.startsWith(S3_V4_STAGE_PREFIX)||key.startsWith('.s3-track-recovery-'))pending.add(folder);
                // Bounded name scan only. Never follow links or grant authority.
                if(e.isDirectory()&&!e.isSymbolicLink()&&key!==S3_MANAGEMENT_JOURNAL_DIRECTORY){
                    const before=fs.lstatSync(folder,{bigint:true});
                    observe(folder,before,'management_session_changed');
                    assert.equal(path.relative(folder,fs.realpathSync(folder)),'','management_session_unsafe');
                    const childMembers:string[]=[];
                    const children=fs.opendirSync(folder);let childCount=0;
                    try{for(let c=children.readSync();c!==null;c=children.readSync()){
                        assert.ok(++childCount<=4096,'management_session_entry_limit');
                        childMembers.push(c.name);
                        if(['.s3-artwork-stage-','.s3-track-recovery-'].some(prefix=>c.name.normalize('NFC').toLowerCase().startsWith(prefix)))pending.add(path.join(folder,c.name));
                    }}finally{children.closeSync();}
                    finish(folder,childMembers,'management_session_changed');
                }
            }}finally{dir.closeSync();}
            finish(root,rootMembers,'management_root_changed');
            // Never let a retry erase an observed directory or pending repair
            // marker. New pending markers discovered on a retry block replay.
            for(const folder of knownDirectories.keys())assert.ok(seenDirectories.has(folder),'management_directory_disappeared');
            for(const marker of knownPending)assert.ok(pending.has(marker),'management_pending_evidence_disappeared');
            for(const marker of pending)knownPending.add(marker);
            if(!changed)return pending.size?'pending':'idle';
        }
        return 'refused';
    }catch{return 'refused';}
}
function inspectWorker(root:string,decoderDirectory?:string):Promise<S3DashboardManagementInspection>{
    return new Promise((resolve,reject)=>{
        const worker=new Worker(__filename,{workerData:{tag:INSPECT_TAG,root,decoderDirectory}});
        let result:S3DashboardManagementInspection|null=null,failure:Error|null=null;
        worker.on('message',(reply:S3DashboardManagementInspection)=>{
            if(result||!reply||!['idle','classified','unresolved'].includes(reply.status)){
                failure??=Error('management_inspection_worker_protocol_invalid');return;
            }
            result=reply;
        });
        worker.once('error',error=>{failure??=error instanceof Error?error:Error(String(error));});
        worker.once('exit',code=>{
            if(failure)reject(failure);
            else if(code!==0||!result)reject(Error('management_inspection_worker_exit_unverified'));
            else resolve(Object.freeze(result));
        });
    });
}

export class S3DashboardManagementLifecycle {
    private readonly root:string;
    private readonly authorization:S3DashboardManagementAuthorization;
    private active:Promise<unknown>|null=null;
    private stopping=false;
    private faulted=false;
    private blocked=false;
    private accepted:Classified|null=null;
    private trackRecoveryReview:S3TrackRecoveryReview|null=null;
    private shutdown:Promise<void>|null=null;
    private readonly repairEvidence:S3DashboardRepairEvidence|null;
    private readonly reconstructionDecoderDirectory:string|undefined;
    private audition:S3VersionedReplayAudioSource|null=null;
    private reconstructionDraft:S3ReconstructionCalibrationDraft|null=null;
    private auditionFactory:(()=>S3VersionedReplayAudioSource)|null=null;
    private preserveReconstructionDraft=false;
    private individualCalibration:Readonly<{context:S3ReconstructionCalibrationContext;sessionToken:number}>|null=null;
    private readonly desktopRuntime=readS3ReplayDesktopRuntime();
    constructor(root:string,private readonly ownership:Pick<S3DashboardProcessOwnership,'verify'>,
        private readonly lifecycle:S3ReplayLifecycleAdmission,private readonly unload:()=>void,private readonly cancel:()=>void,
        repairConfiguration?:S3DashboardRepairConfiguration){
        assert.ok(isMainThread&&path.isAbsolute(root),'management_dashboard_owner_required');
        this.root=path.resolve(root);ownership.verify();
        this.authorization=new S3DashboardManagementAuthorization(this.root,ownership,lifecycle);
        this.repairEvidence=repairConfiguration?new S3DashboardRepairEvidence(this.root,repairConfiguration):null;
        this.reconstructionDecoderDirectory=repairConfiguration?.decoderDirectory;
        const state=rootState(this.root);this.blocked=state==='pending'||state==='refused';
    }
    get replayAllowed():boolean {
        return !this.stopping&&!this.active&&!this.faulted&&!this.blocked&&this.lifecycle.admitting;
    }
    // Must be checked after asynchronous body reads as well as at entry.
    // A blocked startup still permits a trusted inspection/recovery, not
    // ordinary playback/calibration writes or catalog reads.
    assertReplayAllowed():void {
        this.ownership.verify();assert.ok(this.replayAllowed,'management_replay_admission_closed');
    }
    private start<T>(action:()=>Promise<T>):Promise<T>{
        assert.ok(!this.stopping&&!this.active&&!this.faulted&&this.lifecycle.admitting,'management_lifecycle_not_available');
        this.ownership.verify();
        // Publish the occupied state before invoking any trusted callbacks.
        // Shutdown and competing commands see it even during reservation.
        const pending=Promise.resolve().then(async()=>{
            assert.ok(!this.stopping,'management_dashboard_stopping');return action();
        }).finally(()=>{this.active=null;});
        this.active=pending;void pending.catch(()=>{});return pending;
    }
    private held():void{this.ownership.verify();this.lifecycle.assertHeld();}
    private resume():void {this.held();if(!this.stopping)this.lifecycle.resume();}
    // All mutation/read barriers, ordinary replay loads and shutdown retire
    // the ephemeral audition source using the same verified stream drain.
    retireReconstructionAudition():void{
        if(!this.preserveReconstructionDraft){
            this.individualCalibration?.context.cancel();this.individualCalibration=null;
            this.reconstructionDraft?.invalidate();this.reconstructionDraft=null;this.auditionFactory=null;
        }
        const old=this.audition;this.audition=null;
        if(old)this.lifecycle.retire(()=>old.disposeAndWait());
    }
    private unloadWithAudition=():void=>{this.retireReconstructionAudition();this.unload();};
    get individualCalibrationActive():boolean{return this.individualCalibration!==null;}
    // Only the explicit trusted editor transition may preserve the draft.
    // The ordinary unload callback also retires reconstruction audition, so
    // preserve the capability through both synchronous retirement calls.
    private async drainForIndividualCalibration():Promise<void>{
        try{
            await this.lifecycle.hold(()=>{
                this.preserveReconstructionDraft=true;
                try{this.unloadWithAudition();}finally{this.preserveReconstructionDraft=false;}
            },this.cancel);this.held();
        }catch(error){this.fail();throw error;}
    }
    private restoreIndividualAudition(draft:S3ReconstructionCalibrationDraft):ReconstructionAuditionReturn{
        this.held();
        try{
            const state=rootState(this.root);if(state!=='idle')this.blocked=true;
            assert.ok(!this.stopping&&this.reconstructionDraft===draft&&this.auditionFactory&&state==='idle','reconstruction_draft_stale');
            draft.assertCurrent();const source=this.auditionFactory();
            assert.ok(source.status.status==='delivery_ready','reconstruction_audition_unavailable');this.audition=source;
            return {draftAvailable:true,auditionPath:source.status.url,auditionReason:null};
        }catch{
            draft.invalidate();this.reconstructionDraft=null;this.auditionFactory=null;
            return {draftAvailable:false,auditionPath:null,auditionReason:'Sources changed or audition unavailable; prepare alignment again.'};
        }
    }
    // activate and accept are internal server callbacks, not renderer paths
    // or arbitrary offsets. Acceptance uses the exact current worker revision.
    openIndividualCalibration(draftId:string,name:string,startNs:string|null,
        activate:(context:S3ReconstructionCalibrationContext)=>number):Promise<S3IndividualCalibrationOpen>{
        assert.ok(isS3ReconstructionDraftId(draftId),'reconstruction_draft_id_invalid');
        return this.start<S3IndividualCalibrationOpen>(async()=>{
            const draft=this.reconstructionDraft;
            assert.ok(!this.blocked&&rootState(this.root)==='idle'&&draft?.id===draftId&&this.auditionFactory&&!this.individualCalibration,'reconstruction_calibration_unavailable');
            // Validate selection before draining. A refused selector does not
            // interrupt the current valid audition or change its capability.
            const context=draft.openCalibration(name,startNs);
            try{await this.drainForIndividualCalibration();}
            catch(error){context.cancel();throw error;}
            try{
                assert.ok(!this.stopping&&rootState(this.root)==='idle','reconstruction_calibration_unavailable');
                draft.assertCurrent();context.verify();this.resume();
                // The active management operation still excludes HTTP while
                // the trusted server publishes its new paused replay epoch.
                const sessionToken=activate(context);
                assert.ok(Number.isSafeInteger(sessionToken)&&sessionToken>0,'reconstruction_calibration_token_invalid');
                this.individualCalibration={context,sessionToken};
                return {status:'opened',draftId,name,sessionToken};
            }catch(error){
                context.cancel();this.individualCalibration=null;
                // Activation may have started resources. If admission was
                // reopened, drain those resources before restoring audition.
                if(this.lifecycle.admitting)await this.drainForIndividualCalibration();
                const restored=this.restoreIndividualAudition(draft);this.resume();
                return {status:'refused',draftId,reason:String(error).slice(0,256),...restored};
            }
        });
    }
    finishIndividualCalibration(draftId:string,sessionToken:number,revision:number|null,
        accept:(token:number,revision:number)=>Promise<S3ReconstructionCalibrationReceipt>):Promise<S3IndividualCalibrationReturn>{
        assert.ok(isS3ReconstructionDraftId(draftId)&&Number.isSafeInteger(sessionToken)&&sessionToken>0&&
            (revision===null||Number.isSafeInteger(revision)&&revision>0),'reconstruction_calibration_return_invalid');
        return this.start<S3IndividualCalibrationReturn>(async()=>{
            const edit=this.individualCalibration,draft=this.reconstructionDraft;
            assert.ok(edit&&draft?.id===draftId&&edit.context.draftId===draftId&&edit.sessionToken===sessionToken,'reconstruction_calibration_stale');
            let receipt:S3ReconstructionCalibrationReceipt|null=null;
            if(revision!==null){
                assert.ok(!this.blocked&&rootState(this.root)==='idle','reconstruction_calibration_unavailable');
                edit.context.verify();receipt=await accept(sessionToken,revision);
                assert.ok(receipt.draftId===draftId&&receipt.name===edit.context.name,'reconstruction_calibration_receipt_invalid');
            }
            // No new commands are admitted once start reserves the operation.
            // Let any previously admitted reads settle, cancel worker activity,
            // then verify all resource closures before reopening the audition.
            await this.drainForIndividualCalibration();
            edit.context.cancel();this.individualCalibration=null;
            const restored=this.restoreIndividualAudition(draft);this.resume();
            return {status:'returned',draftId,name:edit.context.name,receipt:restored.draftAvailable?receipt:null,...restored};
        });
    }
    serveReconstructionAudition(req:http.IncomingMessage,res:http.ServerResponse,pathname:string):void{
        const source=this.audition;
        if(!this.replayAllowed||!source||source.status.url!==pathname){res.writeHead(404,{'Cache-Control':'no-store','Content-Length':'0'});res.end();return;}
        source.serve(req,res,pathname);
    }
    closeReconstructionAudition():Promise<Readonly<{status:'closed'}>>{
        return this.start(async()=>{
            try{await this.lifecycle.hold(this.unloadWithAudition,this.cancel);this.held();this.resume();return {status:'closed' as const};}
            catch(error){this.fail();throw error;}
        });
    }
    private fail():void{this.repairEvidence?.invalidate();this.accepted=null;this.trackRecoveryReview=null;this.blocked=true;this.faulted=true;}
    inspect(progress?:S3ManagementProgressSink):Promise<S3DashboardManagementInspection>{
        return this.start(async()=>{
            this.repairEvidence?.invalidate();this.accepted=null;this.trackRecoveryReview=null;
            try {
                managementStage(progress,'drain_replay');
                await this.lifecycle.hold(this.unloadWithAudition,this.cancel);this.held();
                managementStage(progress,'inspect_root');
                const result=await inspectWorker(this.root,this.reconstructionDecoderDirectory);this.held();
                managementStage(progress,'verify_root');
                const state=rootState(this.root);
                if(result.status==='classified'){
                    assert.equal(state,'pending','management_inspection_root_changed');
                    this.accepted=result;
                }else if(result.status==='idle')assert.equal(state,'idle','management_inspection_root_changed');
                this.blocked=result.status!=='idle';
                this.resume();return result;
            }catch(error){this.fail();throw error;}
        });
    }
    // Explicit read-only repair work shares the management drain and occupied
    // state. Do not run it against an unresolved root or an active replay.
    private repairRead<T>(action:(evidence:S3DashboardRepairEvidence,guard:()=>void)=>Promise<T>,progress?:S3ManagementProgressSink):Promise<T>{
        assert.ok(this.repairEvidence,'management_repair_configuration_required');
        const evidence=this.repairEvidence;
        return this.start(async()=>{
            this.accepted=null;this.trackRecoveryReview=null;
            const state=rootState(this.root);
            if(state!=='idle'||this.blocked){
                evidence.invalidate();this.blocked=true;throw Error('management_repair_root_not_idle');
            }
            try{
                managementStage(progress,'drain_replay');
                await this.lifecycle.hold(this.unloadWithAudition,this.cancel);this.held();
                managementStage(progress,'verify_recording');
                const guard=()=>{this.held();assert.equal(rootState(this.root),'idle','management_repair_root_changed');};
                guard();const result=await action(evidence,guard);managementStage(progress,'verify_root');guard();
                this.resume();return result;
            }catch(error){this.fail();throw error;}
        });
    }
    private trackRecoveryRead<T>(action:()=>Promise<T>,progress?:S3ManagementProgressSink):Promise<T>{
        return this.start(async()=>{
            this.trackRecoveryReview=null;this.accepted=null;this.repairEvidence?.invalidate();
            const state=rootState(this.root);if(state==='pending'||state==='refused')this.blocked=true;
            assert.ok(state==='idle'&&!this.blocked&&!this.individualCalibration,'management_track_recovery_root_not_idle');
            try{
                managementStage(progress,'drain_replay');await this.lifecycle.hold(this.unloadWithAudition,this.cancel);this.held();
                managementStage(progress,'verify_recording');
                const result=await action();this.held();assert.equal(rootState(this.root),'idle','management_track_recovery_root_changed');
                this.resume();return result;
            }catch(error){this.fail();throw error;}
        });
    }
    trackRecoverySegments(reconstructionId:string,progress?:S3ManagementProgressSink):Promise<S3TrackRecoverySegmentsResult>{
        return this.trackRecoveryRead(()=>listS3TrackRecoverySegmentsInWorker(this.root,reconstructionId),progress);
    }
    previewTrackRecovery(selection:S3TrackRecoverySelection,progress?:S3ManagementProgressSink):Promise<S3TrackRecoveryReviewResult>{
        const bound=parseS3TrackRecoverySelection(selection);
        return this.trackRecoveryRead(async()=>{
            const r=await previewS3TrackRecoveryInWorker(this.root,bound);
            if(r.status==='ready'){assert.deepEqual(r.selection,bound,'management_track_recovery_selection_changed');this.trackRecoveryReview=structuredClone(r);}
            return r;
        },progress);
    }
    assessRepair(selector:S3RecordingSessionSelector,choice?:string,progress?:S3ManagementProgressSink):Promise<S3RecordingRepairAssessment>{
        // Snapshot before scheduling, and admit only a single exact selector.
        const selected=structuredClone(selector);
        assert.ok(selected&&typeof selected==='object'&&Object.keys(selected).length===1&&
            ('name' in selected&&typeof selected.name==='string'||'sessionId' in selected&&typeof selected.sessionId==='string'),'management_repair_selector_invalid');
        assert.ok(choice===undefined||typeof choice==='string'&&choice.length>0&&choice.length<=255,'management_repair_audio_choice_invalid');
        return this.repairRead((evidence,guard)=>evidence.assess(selected,choice,guard,progress),progress);
    }
    previewArtworkRepair(assessmentRevision:string,progress?:S3ManagementProgressSink):Promise<S3ArtworkRepairPreview>{
        return this.repairRead((evidence,guard)=>evidence.previewArtwork(assessmentRevision,guard,progress),progress);
    }
    reconstructionSources(owner:string|null,progress?:S3ManagementProgressSink):Promise<S3ReconstructionSourceSelection>{
        assert.ok(owner===null||typeof owner==='string'&&owner.length<=255&&/^StageS3-[A-Za-z0-9._-]+\.jsonl$/i.test(owner)&&!/[\r\n]/.test(owner),'reconstruction_source_selector_invalid');
        return this.repairRead(async(_evidence,guard)=>{guard();return listS3ReconstructionSources(this.root,owner);},progress);
    }
    reconstructionPreview(request:S3ReconstructionPreviewRequest,progress?:S3ManagementProgressSink):Promise<ManagedReconstructionPreview>{
        const selected=parseS3ReconstructionPreviewRequest(request);
        return this.repairRead(async(_evidence,guard)=>{
            guard();
            // Bind the audio's actual file and stat identity before the worker
            // hashes/qualifies it. The worker returns that exact byte identity.
            const owner=resolveS3RecordingSession(this.root,{name:selected.owner});
            let binding:ReturnType<typeof sourceGuard>|null=null;
            let capture:ReturnType<typeof S3ReconstructionCalibrationDraft.capture>|null=null;
            let decoderExecution:S3DecoderExecution|undefined;
            try{if(owner.status==='available'&&owner.session.folderName!==null)binding=sourceGuard(this.root,owner.session.fullPath,selected.audio);}catch{/* preview may refuse; never admit unbound delivery */}
            try{capture=S3ReconstructionCalibrationDraft.capture(this.root,selected);}catch{/* no draft authority without complete pre-worker binding */}
            try{if(binding?.guard?.selected.formatHint==='flac'&&this.reconstructionDecoderDirectory)
                decoderExecution=S3DecoderExecution.capture(this.reconstructionDecoderDirectory);}catch{/* worker may refuse; no FLAC admission without capture */}
            const result=await previewS3ReconstructionInWorker(this.root,selected,this.reconstructionDecoderDirectory,progress);
            guard();if(result.status!=='available')return result;
            const unavailable=(reason:string,draftId:string|null=null):ManagedReconstructionPreview=>({...result,draftId,auditionPath:null,auditionReason:reason});
            if(!binding?.guard||!binding.found.selectedPath)return unavailable('Audio source binding unavailable; prepare alignment again.');
            const bound=binding.guard;
            const verifyAudio=()=>{bound.verify();if(result.kind==='flac'){assert.ok(decoderExecution,'reconstruction_decoder_unavailable');decoderExecution.verify();}};
            try{
                verifyAudio();assert.equal(result.audioIdentity.filename,selected.audio);
                assert.equal(result.audioIdentity.kind,result.kind);assert.equal(result.audioIdentity.bytes,bound.selected.bytes);
                assert.equal(result.audioIdentity.sampleFrames,result.sampleFrames);assert.equal(result.audioIdentity.sampleRate,result.sampleRate);
                assert.equal(result.audioIdentity.channels,result.channels);
                // A complete source binding is required for calibration actions.
                // Audition remains available if only the extra draft guard refused.
                try{if(capture)this.reconstructionDraft=capture(result,verifyAudio);}catch{this.reconstructionDraft=null;}
                const draftId=this.reconstructionDraft?.id??null,runtime=this.desktopRuntime;
                if(result.kind==='flac'&&!(runtime?.platform==='win32'&&runtime.electron==='45.5.0'&&runtime.chrome==='156.0.8078.109'))
                    return unavailable('FLAC audition requires the qualified Research Studio desktop runtime.',draftId);
                const audioFile=binding.found.selectedPath;
                const factory=()=>S3VersionedReplayAudioSource.fromVerifiedReconstructionPreview(audioFile,result.audioIdentity,verifyAudio);
                const source=factory();
                assert.ok(source.status.status==='delivery_ready'&&source.status.url);this.audition=source;
                if(this.reconstructionDraft)this.auditionFactory=factory;
                return {...result,draftId,auditionPath:source.status.url,auditionReason:null};
            }catch{this.reconstructionDraft?.invalidate();this.reconstructionDraft=null;this.auditionFactory=null;return unavailable('Audio source changed or audition could not be verified; prepare alignment again.');}
        },progress);
    }
    applyReconstructionCalibrations(draftId:string):Promise<S3ReconstructionCalibrationApplication>{
        assert.ok(isS3ReconstructionDraftId(draftId),'reconstruction_draft_id_invalid');
        return this.start(async():Promise<S3ReconstructionCalibrationApplication>=>{
            const refused=(reason:string):S3ReconstructionCalibrationApplication=>({status:'refused',draftId,reason});
            if(!this.reconstructionDraft||this.reconstructionDraft.id!==draftId)return refused('Reconstruction draft is stale; prepare alignment again.');
            if(this.blocked||rootState(this.root)!=='idle'){
                this.blocked=true;this.retireReconstructionAudition();return refused('Recording root changed or is blocked; inspect it again.');
            }
            // Read-only verification; no source rehash, calibration write or
            // timeline change. The renderer commits one undoable operation.
            try{return this.reconstructionDraft.apply();}
            catch{this.retireReconstructionAudition();return refused('Telemetry or shared audio changed; prepare alignment again. Existing positions were retained.');}
        });
    }
    archivedRecordings():Promise<S3ArchivedRecordingListing>{
        return this.start(async()=>{
            const clear=()=>{if(rootState(this.root)!=='idle')this.blocked=true;assert.ok(!this.blocked,'management_archive_root_not_idle');};
            clear();const result=listS3ArchivedRecordings(this.root);clear();return result;
        });
    }
    execute(request:S3ManagementRequest,readEvidence:()=>S3ExclusiveAccessEvidence,
        verifyExternal?:()=>Promise<void>,progress?:S3ManagementProgressSink):Promise<S3DashboardManagementResult>{
        // Snapshot the selector before scheduling any asynchronous work.
        const bound=structuredClone(request);
        return this.start(async()=>{
            const state=rootState(this.root);
            if(state==='pending'||state==='refused')this.blocked=true;
            let publicationContext:S3ArtworkPublicationContext|undefined;
            let identityContext:S3IdentityEstablishmentContext|undefined;
            let reconstructionPublication:S3ReconstructionPublicationRequest|undefined;
            const reviewed=this.trackRecoveryReview;this.trackRecoveryReview=null;
            if(bound.kind==='change_track_recovery'){
                this.accepted=null;this.repairEvidence?.invalidate();
                assert.ok(state==='idle'&&!this.blocked&&!this.individualCalibration,'management_track_recovery_root_not_idle');
                assertS3TrackRecoveryReviewed(bound,reviewed);
            }else if(bound.kind==='recover_track_recovery'){
                this.repairEvidence?.invalidate();assert.equal(state,'pending','management_track_recovery_root_not_pending');
                assert.deepEqual(bound.inspection,this.accepted,'management_track_recovery_inspection_not_accepted');
            }else if(bound.kind==='publish_reconstruction'){
                this.accepted=null;this.repairEvidence?.invalidate();
                assert.ok(state==='idle'&&!this.blocked&&!this.individualCalibration&&this.reconstructionDraft?.id===bound.draftId,'management_reconstruction_draft_not_current');
                reconstructionPublication=this.reconstructionDraft.createPublicationRequest(bound.destinationName,bound.positions);
            }else if(bound.kind==='publish_artwork'){
                this.accepted=null;
                if(state!=='idle'||this.blocked){
                    this.repairEvidence?.invalidate();this.blocked=true;
                    throw Error('management_publication_root_not_idle');
                }
                assert.ok(this.repairEvidence,'management_repair_configuration_required');
                // Consume the exact dashboard-owned pair before any await or
                // external authority callback. Even a refused authorization
                // requires a new assessment/preview; no reusable context.
                publicationContext=this.repairEvidence.takePublicationContext(bound);
            }else if(bound.kind==='establish_identity'){
                this.accepted=null;
                if(state!=='idle'||this.blocked){
                    this.repairEvidence?.invalidate();this.blocked=true;
                    throw Error('management_identity_root_not_idle');
                }
                assert.ok(this.repairEvidence,'management_repair_configuration_required');
                identityContext=this.repairEvidence.takeIdentityContext(bound);
            }else{
                this.repairEvidence?.invalidate();
                if(bound.kind==='recover'||bound.kind==='recover_artwork'||bound.kind==='recover_identity'||bound.kind==='recover_reconstruction'){
                    assert.equal(state,'pending','management_recovery_root_not_pending');
                    assert.ok(this.accepted,'management_recovery_inspection_required');
                    const version='version' in this.accepted?this.accepted.version:1;
                    assert.equal(version,bound.kind==='recover_reconstruction'?4:bound.kind==='recover_identity'?3:bound.kind==='recover_artwork'?2:1,'management_recovery_operation_not_accepted');
                    assert.deepEqual(bound.inspection,this.accepted,'management_recovery_inspection_not_accepted');
                }else{
                    if(state!=='idle')this.blocked=true;
                    assert.ok((bound.kind==='rename'||bound.kind==='restore_archived_recording')&&!this.blocked&&state==='idle','management_rename_root_not_idle');
                }
            }
            // Authorization failure before the barrier closes is a clean
            // refusal, not a worker failure. No lock has been acquired.
            await verifyExternal?.();
            assert.ok(!this.stopping,'management_dashboard_stopping');
            const grant=this.authorization.reserve(bound,readEvidence);
            this.accepted=null;
            let running=false;
            try {
                assert.ok(!this.stopping,'management_dashboard_stopping');
                managementStage(progress,'drain_replay');
                await this.lifecycle.hold(this.unloadWithAudition,this.cancel);this.held();
                running=true;
                const result=await executeS3DashboardManagement(this.authorization,grant,completed=>{
                    // Still within the authorized action, after verified worker
                    // exit. Scan the complete uncapped catalog, not the old UI
                    // list. No cached recording selection survives unload.
                    this.held();
                    if(completed.kind==='recover_reconstruction'&&completed.result.status==='stage_retained'){
                        assert.ok(bound.kind==='recover_reconstruction'&&bound.inspection.stagePresent&&!bound.discardStage);
                        assert.equal(completed.result.operationId,bound.inspection.operationId);
                        assert.deepEqual(completed.result.steps,bound.inspection.steps);
                        assert.equal(rootState(this.root),'pending','management_retained_stage_unverified');return;
                    }
                    assert.equal(rootState(this.root),'idle','management_settlement_unverified');
                    // The worker has independently verified the publication
                    // and its portable archive. Bind that completion receipt
                    // to the exact consumed preview before reopening replay.
                    if(completed.kind==='publish_artwork'){
                        assert.ok(bound.kind==='publish_artwork'&&publicationContext&&
                            completed.result.sessionId===bound.sessionId&&
                            completed.result.folderName===publicationContext.preview.folderName&&
                            completed.result.candidateTracks===publicationContext.preview.candidateTracks,
                            'management_publication_result_unverified');
                    }
                    const catalog=scanS3RecordingSessions(this.root);
                    assert.equal(catalog.status,'available','management_catalog_refresh_failed');
                    if(completed.kind==='establish_identity'||completed.kind==='recover_identity'){
                        const r=completed.result;
                        if(completed.kind==='establish_identity'){
                            assert.ok(bound.kind==='establish_identity'&&identityContext&&identityContext.assessment.status==='assessed'&&
                                r.recordingFilename===bound.recordingFilename&&r.folderName===identityContext.assessment.folderName&&
                                r.outcome==='completed'&&r.establishedSessionId===r.proposedSessionId,'management_identity_result_unverified');
                        }else{
                            assert.ok(bound.kind==='recover_identity','management_identity_result_unverified');
                            const i=bound.inspection;
                            assert.ok(r.operationId===i.operationId&&r.folderName===i.folderName&&r.recordingFilename===i.recordingFilename&&
                                r.proposedSessionId===i.proposedSessionId&&r.establishedSessionId===i.establishedSessionId&&r.outcome===i.outcome,
                                'management_identity_result_unverified');
                        }
                        const entries=catalog.entries.filter(e=>e.name===r.recordingFilename);
                        assert.ok(entries.length===1&&entries[0].folderName===r.folderName&&
                            entries[0].fullPath===path.join(this.root,r.folderName,r.recordingFilename),'management_catalog_result_unverified');
                        if(r.establishedSessionId!==null){
                            assert.ok(entries[0].layout==='managed'&&entries[0].identity?.sessionId===r.establishedSessionId&&
                                catalog.entries.filter(e=>e.identity?.sessionId===r.establishedSessionId).length===1,'management_catalog_result_unverified');
                        }else assert.ok(entries[0].layout==='legacy_grouped'&&entries[0].identity===null&&
                            !catalog.entries.some(e=>e.identity?.sessionId===r.proposedSessionId),'management_catalog_result_unverified');
                        assert.ok(!catalog.refusals.some(e=>e.sessionId===r.proposedSessionId||e.names.some(n=>n.toLowerCase()===r.recordingFilename.toLowerCase())),
                            'management_catalog_result_unverified');
                    }else if(completed.kind==='publish_reconstruction'){
                        if('status' in completed.result){assert.equal(completed.result.status,'refused');assert.equal(typeof completed.result.reason,'string');return;}
                        assert.ok(bound.kind==='publish_reconstruction'&&reconstructionPublication&&completed.result.reconstructionId===reconstructionPublication.manifest.reconstructionId&&completed.result.archiveOriginals===bound.archiveOriginals,'management_reconstruction_result_unverified');
                        const reconstructionId=completed.result.reconstructionId;
                        const found=scanS3Reconstructions(this.root).entries.find(e=>e.reconstructionId===reconstructionId);
                        assert.ok(found&&found.name===bound.destinationName&&found.directory===completed.result.directory,'management_reconstruction_catalog_unverified');
                    }else if(completed.kind==='restore_archived_recording'){
                        if('status' in completed.result){assert.equal(completed.result.status,'refused');assert.equal(typeof completed.result.reason,'string');return;}
                        assert.ok(bound.kind==='restore_archived_recording'&&completed.result.folderName===bound.recording.folderName&&completed.result.name===bound.recording.name,'management_restore_result_unverified');
                        const r=completed.result;
                        if(r.outcome==='completed')assert.ok(catalog.entries.some(e=>e.folderName===r.folderName&&e.name===r.name),'management_restore_catalog_unverified');
                        else {const archived=listS3ArchivedRecordings(this.root);assert.ok(archived.status==='available'&&archived.entries.some(e=>e.folderName===r.folderName&&e.name===r.name),'management_restore_catalog_unverified');}
                    }else if(completed.kind==='recover_reconstruction'){
                        assert.ok(bound.kind==='recover_reconstruction'&&completed.result.operationId===bound.inspection.operationId&&completed.result.status==='settled','management_v4_recovery_result_unverified');
                        assert.deepEqual(completed.result.steps,bound.inspection.steps);
                    }else if(completed.kind==='change_track_recovery'){
                        assert.ok(bound.kind==='change_track_recovery');const r=completed.result;
                        if(r.status==='refused'){assert.equal(typeof r.reason,'string');return;}
                        assert.equal(r.revision,bound.expected.revision+1,'management_track_recovery_revision_unverified');
                        assert.deepEqual(r.identity,bound.identity);assert.deepEqual(r.scope,bound.scope);
                        assert.ok(/^[0-9a-f]{64}$/.test(r.sha256)&&r.sha256!==bound.expected.sha256&&Number.isSafeInteger(r.active)&&r.active>=0&&r.active<=1024,'management_track_recovery_result_unverified');
                    }else if(completed.kind==='recover_track_recovery'){
                        assert.ok(bound.kind==='recover_track_recovery'&&completed.result.operationId===bound.inspection.operationId&&completed.result.outcome===bound.inspection.outcome,'management_track_recovery_cleanup_unverified');
                    }else{
                        const expected=completed.kind==='rename'?completed.result.destinationFolder:completed.result.folderName;
                        const sessionId=completed.result.sessionId;
                        const entries=catalog.entries.filter(e=>e.identity?.sessionId===sessionId);
                        assert.ok(entries.length===1&&entries[0].layout==='managed'&&entries[0].folderName===expected,
                            'management_catalog_result_unverified');
                    }
                    assert.equal(rootState(this.root),'idle','management_settlement_changed');
                },verifyExternal,publicationContext,identityContext,progress,{publication:reconstructionPublication,decoderDirectory:this.reconstructionDecoderDirectory});
                const retained=result.kind==='recover_reconstruction'&&result.result.status==='stage_retained';
                this.blocked=retained;
                if(retained&&bound.kind==='recover_reconstruction')this.accepted=bound.inspection;
                this.resume();return result;
            }catch(error){
                if(!running)this.authorization.discard(grant);
                // A rejected worker is not proof of no mutation, even if a
                // lock is absent. Preserve evidence and refuse replay until
                // an explicit new dashboard lifecycle can re-inspect it.
                this.fail();throw error;
            }
        });
    }
    // Shutdown is NOT cancellation. The OS owner remains held while admitted
    // management work completes. Do not revoke its evidence merely because
    // a window closes. Actual external access revocation still fails closed.
    beginShutdown():Promise<void>{
        this.stopping=true;
        if(!this.shutdown){
            this.shutdown=(async()=>{
                const active=this.active;
                if(active)await Promise.allSettled([active]);
                this.repairEvidence?.invalidate();
                await this.lifecycle.holdOrJoin(this.unloadWithAudition,this.cancel);
                // A final root verification can fail after a preview source
                // was created under the held barrier. It was never admitted
                // to HTTP, but dispose it explicitly before ownership release.
                const detached=this.audition;this.audition=null;
                if(detached)await detached.disposeAndWait();
                this.assertShutdownDrained();
            })();
            void this.shutdown.catch(()=>{});
        }
        return this.shutdown;
    }
    assertShutdownDrained():void{
        assert.ok(this.stopping&&!this.active,'management_shutdown_work_pending');
        this.authorization.assertIdle();this.held();
    }
}

// Only the read-only inspection worker enters here; no standalone command.
if(require.main===module){
    if(isMainThread){console.error('Management lifecycle requires the Replay Dashboard.');process.exitCode=1;}
    else {
        assert.ok(parentPort&&workerData?.tag===INSPECT_TAG&&typeof workerData.root==='string','management_inspection_job_invalid');
        const port=parentPort;
        void inspectOperation(workerData.root,workerData.decoderDirectory).then(result=>port.postMessage(result),error=>{console.error(error);process.exitCode=1;}).finally(()=>port.close());
    }
}
