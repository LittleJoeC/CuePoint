import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { S3DashboardProcessOwnership } from './s3-dashboard-process-ownership';
import type { S3ReplayLifecycleAdmission } from './s3-replay-lifecycle-admission';
import type { S3ManagementRecoveryInspection } from './s3-recording-management-recovery-inspection';
import type { S3ArtworkRecoveryInspection } from './s3-recording-artwork-publication-recovery-inspection';
import type { S3IdentityRecoveryInspection } from './s3-recording-identity-recovery-inspection';
import type { S3ArchivedRecording } from './s3-reconstruction-archive';
import type { S3V4RecoveryClassified } from './s3-reconstruction-management-recovery';
import { isS3ManagementFolderName } from './s3-recording-management-lease';
import { isS3GroupedTelemetryFilename } from './s3-recording-session-identity';
import { parseS3TrackRecoveryManagementRequest } from './s3-track-recovery-management';
import type { S3TrackRecoveryManagementRequest } from './s3-track-recovery-management';

// R7D4C1: internal dashboard authorization, NOT a storage lock, operator UI,
// HTTP parser, or mutation API. The trusted desktop coordinator must acquire
// and maintain explicit user authorization. A renderer flag or request body
// must never be used as the evidence reader. Retain the local lifecycle and
// root operation marker. Remote owner exclusion is not required.
type Classified = Extract<S3ManagementRecoveryInspection, {status:'classified'}>;
type ArtworkClassified = Extract<S3ArtworkRecoveryInspection, {status:'classified'}>;
type IdentityClassified = Extract<S3IdentityRecoveryInspection,{status:'classified'}>;
export type S3IdentityManagementRequest = Readonly<{kind:'establish_identity';recordingFilename:string;assessmentRevision:string}> |
    Readonly<{kind:'recover_identity';inspection:IdentityClassified}>;
export type S3ArtworkRecoveryDisposition = 'retain_unpublished'|null;
export type S3ReconstructionManagementRequest = Readonly<{kind:'publish_reconstruction';draftId:string;destinationName:string;archiveOriginals:boolean;positions:readonly Readonly<{name:string;startNs:string}>[]}> |
    Readonly<{kind:'restore_archived_recording';recording:S3ArchivedRecording}> |
    Readonly<{kind:'recover_reconstruction';inspection:S3V4RecoveryClassified;discardStage:boolean}>;
export type S3ManagementRequest = S3TrackRecoveryManagementRequest | S3ReconstructionManagementRequest | Readonly<{kind:'rename';sessionId:string;destinationFolder:string}> |
    Readonly<{kind:'recover';inspection:Classified}> |
    Readonly<{kind:'recover_artwork';inspection:ArtworkClassified;disposition:S3ArtworkRecoveryDisposition}> |
    Readonly<{kind:'publish_artwork';sessionId:string;assessmentRevision:string;previewRevision:string}> | S3IdentityManagementRequest;
export type S3ExclusiveAccessEvidence = Readonly<{
    root:string;
    // Trusted coordinator changes this ID on changed/revoked conditions.
    conditionsId:string;
    method:'storage_restrictions'|'operator_verified_exclusion'|'single_user_authorized';
    exclusiveAccessEstablished?:boolean;
    publication?:Readonly<{confirmationId:string;sessionId:string;assessmentRevision:string;previewRevision:string}>;
    identityEstablishment?:Readonly<{confirmationId:string;recordingFilename:string;assessmentRevision:string}>;
    reconstructionOperation?:Readonly<{confirmationId:string;request:S3ReconstructionManagementRequest}>;
    trackRecoveryOperation?:Readonly<{confirmationId:string;request:S3TrackRecoveryManagementRequest}>;
    recovery:null|Readonly<{
        // A fresh confirmation per accepted inspection/attempt. Never persist.
        confirmationId:string;operationId:string;inspectionRevision:string;
        previousOwnerExcluded?:boolean;competingRecoveryExcluded?:boolean;
        // V2 only: explicit confirmation of the selected disposition.
        artworkDisposition?:S3ArtworkRecoveryDisposition;
        // V3 only: explicitly confirm the classified outcome, not merely a proposal.
        identityOutcome?:Readonly<Pick<IdentityClassified,'proposedSessionId'|'establishedSessionId'|'outcome'>>;
    }>;
}>;
export type S3ManagementAuthorization = Readonly<{id:string}>;
export type S3AuthorizedManagement = Readonly<{
    root:string;request:S3ManagementRequest;assertAuthorized:()=>void;
}>;
type Reserved = {
    grant:S3ManagementAuthorization;request:S3ManagementRequest;
    rootIdentity:string;evidence:S3ExclusiveAccessEvidence;
    readEvidence:()=>S3ExclusiveAccessEvidence;phase:'reserved'|'running';
    invalid:boolean;
};
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const SHA=/^[a-f0-9]{64}$/;
const uuid=(v:unknown):v is string=>typeof v==='string'&&v.length===36&&UUID.test(v);
const sha=(v:unknown):v is string=>typeof v==='string'&&v.length===64&&SHA.test(v);
const MAX_RECOVERY_CONFIRMATIONS=4096;
function rootIdentity(root:string):string {
    const st=fs.lstatSync(root,{bigint:true});
    assert.ok(st.isDirectory()&&!st.isSymbolicLink()&&path.relative(root,fs.realpathSync(root))==='','management_authorization_root_unsafe');
    // Own lock/journal writes change directory timestamps, not this identity.
    return [st.dev,st.ino,st.mode].join(':');
}
function requestSnapshot(request:S3ManagementRequest):S3ManagementRequest {
    assert.ok(request&&typeof request==='object','management_request_required');
    if(request.kind==='change_track_recovery'||request.kind==='recover_track_recovery')return parseS3TrackRecoveryManagementRequest(request);
    if(request.kind==='publish_reconstruction'){
        assert.ok(uuid(request.draftId)&&isS3ManagementFolderName(request.destinationName)&&!/^Archive$/i.test(request.destinationName)&&typeof request.archiveOriginals==='boolean'&&
            Array.isArray(request.positions)&&request.positions.length>=2&&request.positions.length<=32,'management_reconstruction_publication_invalid');
        const positions=request.positions.map(p=>{assert.ok(p&&typeof p.name==='string'&&p.name.length<=255&&/^StageS3-[A-Za-z0-9._-]+\.jsonl$/.test(p.name)&&typeof p.startNs==='string'&&/^(0|-?[1-9]\d{0,13})$/.test(p.startNs)&&!/[\r\n]/.test(p.startNs),'management_reconstruction_position_invalid');return Object.freeze({name:p.name,startNs:p.startNs});});
        assert.equal(new Set(positions.map(p=>p.name)).size,positions.length,'management_reconstruction_duplicate_position');
        const bound=Object.freeze({kind:request.kind,draftId:request.draftId,destinationName:request.destinationName,archiveOriginals:request.archiveOriginals,positions:Object.freeze(positions)});
        assert.deepEqual(request,bound,'management_reconstruction_publication_shape_invalid');return bound;
    }
    if(request.kind==='restore_archived_recording'){
        const row=request.recording;
        assert.ok(row&&isS3ManagementFolderName(row.folderName)&&!/^Archive$/i.test(row.folderName)&&isS3GroupedTelemetryFilename(row.name)&&
            Number.isSafeInteger(row.bytes)&&row.bytes>0&&(row.sessionId===null||uuid(row.sessionId)),'management_archive_restore_invalid');
        const recording=Object.freeze({folderName:row.folderName,name:row.name,bytes:row.bytes,sessionId:row.sessionId});
        const bound=Object.freeze({kind:request.kind,recording});assert.deepEqual(request,bound);return bound;
    }
    if(request.kind==='recover_reconstruction'){
        const i=request.inspection;assert.ok(i?.status==='classified'&&i.version===4&&uuid(i.operationId)&&sha(i.journalRevision)&&(i.lockRevision===null?i.terminal===true:sha(i.lockRevision))&&
            typeof i.terminal==='boolean'&&typeof i.stagePresent==='boolean'&&typeof request.discardStage==='boolean'&&(!request.discardStage||i.stagePresent)&&
            ['reconstruction_publication','archived_recording_restoration'].includes(i.kind)&&Array.isArray(i.steps)&&i.steps.length>=1&&i.steps.length<=33,'management_v4_inspection_invalid');
        // The lifecycle compares the entire inspection to its own worker result,
        // and the recovery worker independently captures it again.
        const bound=Object.freeze({kind:request.kind,inspection:structuredClone(i),discardStage:request.discardStage});assert.deepEqual(request,bound);return bound;
    }
    if(request.kind==='establish_identity'){
        assert.ok(isS3GroupedTelemetryFilename(request.recordingFilename)&&sha(request.assessmentRevision),'management_identity_establishment_selector_invalid');
        const bound=Object.freeze({kind:'establish_identity' as const,recordingFilename:request.recordingFilename,assessmentRevision:request.assessmentRevision});
        assert.deepEqual(request,bound,'management_identity_establishment_shape_invalid');return bound;
    }
    if(request.kind==='recover_identity'){
        const i=request.inspection;
        assert.ok(i?.status==='classified'&&i.reason===null&&i.version===3&&i.kind==='identity_establishment'&&
            uuid(i.operationId)&&uuid(i.proposedSessionId)&&i.operationId!==i.proposedSessionId&&
            isS3GroupedTelemetryFilename(i.recordingFilename)&&i.folderName===i.recordingFilename.slice(0,-6)&&
            ['not_attempted','not_created','completed'].includes(i.outcome)&&['prepared','attempted','settled','archived'].includes(i.phase)&&
            sha(i.journalContentSha256)&&sha(i.inventorySha256)&&sha(i.inspectionRevision)&&sha(i.lockRevision),'management_identity_inspection_invalid');
        assert.ok(i.establishedSessionId===(i.outcome==='completed'?i.proposedSessionId:null)&&
            (i.phase!=='prepared'||i.outcome==='not_attempted')&&(i.phase!=='attempted'||i.outcome!=='not_attempted'),
            'management_identity_outcome_invalid');
        const inspection=Object.freeze({status:i.status,reason:i.reason,version:i.version,kind:i.kind,operationId:i.operationId,
            folderName:i.folderName,recordingFilename:i.recordingFilename,proposedSessionId:i.proposedSessionId,establishedSessionId:i.establishedSessionId,
            outcome:i.outcome,phase:i.phase,journalContentSha256:i.journalContentSha256,inventorySha256:i.inventorySha256,
            lockRevision:i.lockRevision,inspectionRevision:i.inspectionRevision});
        const bound=Object.freeze({kind:'recover_identity' as const,inspection});
        assert.deepEqual(request,bound,'management_identity_inspection_shape_invalid');return bound;
    }
    if(request.kind==='rename'){
        assert.ok(uuid(request.sessionId)&&typeof request.destinationFolder==='string'&&request.destinationFolder.length>0&&request.destinationFolder.length<=255,'management_rename_selector_invalid');
        // Rename backend retains its complete Windows name and collision checks.
        return Object.freeze({kind:'rename',sessionId:request.sessionId,destinationFolder:request.destinationFolder});
    }
    if(request.kind==='publish_artwork'){
        assert.ok(uuid(request.sessionId)&&sha(request.assessmentRevision)&&sha(request.previewRevision),'management_artwork_publication_selector_invalid');
        const bound=Object.freeze({kind:'publish_artwork' as const,sessionId:request.sessionId,assessmentRevision:request.assessmentRevision,previewRevision:request.previewRevision});
        assert.deepEqual(request,bound,'management_artwork_publication_shape_invalid');return bound;
    }
    if(request.kind==='recover_artwork'){
        const i=request.inspection;
        assert.ok(i?.status==='classified'&&i.reason===null&&i.version===2&&i.kind==='artwork_publication'&&
            uuid(i.operationId)&&uuid(i.sessionId)&&typeof i.folderName==='string'&&i.folderName.length>0&&i.folderName.length<=255&&
            ['not_attempted','not_published','completed'].includes(i.outcome)&&['prepared','staged','attempted','settled','archived'].includes(i.phase)&&
            sha(i.journalContentSha256)&&sha(i.inventorySha256)&&sha(i.inspectionRevision)&&sha(i.lockRevision),'management_artwork_inspection_invalid');
        const retaining=i.outputLocation==='stage'||i.outputLocation==='retained';
        const directoryId=typeof i.outputDirectoryIdentity==='string'&&/^(?:0|[1-9]\d{0,39}):(?:0|[1-9]\d{0,39}):(?:0|[1-9]\d{0,39})$/.test(i.outputDirectoryIdentity)&&!/[\r\n]/.test(i.outputDirectoryIdentity);
        assert.ok((i.outcome==='completed'&&i.outputLocation==='destination'&&directoryId&&request.disposition===null)||
            (i.outcome==='not_attempted'&&i.outputLocation==='absent'&&i.outputDirectoryIdentity===null&&request.disposition===null)||
            (retaining&&i.outcome!=='completed'&&directoryId&&request.disposition==='retain_unpublished'),'management_artwork_disposition_invalid');
        const bound=Object.freeze({status:i.status,reason:i.reason,version:i.version,kind:i.kind,operationId:i.operationId,sessionId:i.sessionId,
            folderName:i.folderName,outcome:i.outcome,phase:i.phase,outputLocation:i.outputLocation,outputDirectoryIdentity:i.outputDirectoryIdentity,
            journalContentSha256:i.journalContentSha256,inventorySha256:i.inventorySha256,lockRevision:i.lockRevision,inspectionRevision:i.inspectionRevision});
        assert.deepEqual(i,bound,'management_artwork_inspection_shape_invalid');
        return Object.freeze({kind:'recover_artwork',inspection:bound,disposition:request.disposition});
    }
    assert.ok(request.kind==='recover','management_request_kind_invalid');
    const i=request.inspection;
    assert.ok(i?.status==='classified'&&i.reason===null&&!('version' in i)&&!('kind' in i)&&uuid(i.operationId)&&uuid(i.sessionId)&&
        typeof i.folderName==='string'&&i.folderName.length>0&&i.folderName.length<=255&&
        ['not_attempted','not_moved','completed'].includes(i.outcome)&&['prepared','attempted','settled','archived'].includes(i.phase)&&
        sha(i.journalContentSha256)&&sha(i.inventorySha256)&&sha(i.inspectionRevision)&&sha(i.lockRevision),'management_recovery_inspection_invalid');
    // Bind all accepted evidence, not just a UUID or a browser-selected path.
    return Object.freeze({kind:'recover',inspection:Object.freeze({status:i.status,reason:i.reason,operationId:i.operationId,
        sessionId:i.sessionId,folderName:i.folderName,outcome:i.outcome,phase:i.phase,journalContentSha256:i.journalContentSha256,
        inventorySha256:i.inventorySha256,inspectionRevision:i.inspectionRevision,lockRevision:i.lockRevision})});
}
function evidenceSnapshot(root:string,request:S3ManagementRequest,e:S3ExclusiveAccessEvidence):S3ExclusiveAccessEvidence {
    assert.ok(e&&e.root===root&&uuid(e.conditionsId)&&
        (e.method==='storage_restrictions'||e.method==='operator_verified_exclusion'||e.method==='single_user_authorized'),'management_exclusive_access_not_established');
    if(request.kind==='change_track_recovery'||request.kind==='recover_track_recovery'){
        const c=e.trackRecoveryOperation;
        assert.ok(c&&uuid(c.confirmationId)&&e.recovery===null&&!e.publication&&!e.identityEstablishment&&!e.reconstructionOperation,'management_track_recovery_confirmation_required');
        assert.deepEqual(c.request,request,'management_track_recovery_confirmation_changed');
        const trackRecoveryOperation=Object.freeze({confirmationId:c.confirmationId,request:parseS3TrackRecoveryManagementRequest(c.request)});
        assert.deepEqual(c,trackRecoveryOperation,'management_track_recovery_confirmation_shape_invalid');
        return Object.freeze({root,conditionsId:e.conditionsId,method:e.method,recovery:null,trackRecoveryOperation});
    }
    assert.ok(!Object.prototype.hasOwnProperty.call(e,'trackRecoveryOperation'),'management_track_recovery_confirmation_wrong_scope');
    if(request.kind==='publish_reconstruction'||request.kind==='restore_archived_recording'||request.kind==='recover_reconstruction'){
        const c=e.reconstructionOperation;assert.ok(c&&uuid(c.confirmationId)&&e.recovery===null&&!e.publication&&!e.identityEstablishment,'management_reconstruction_confirmation_required');
        assert.deepEqual(c.request,request,'management_reconstruction_confirmation_changed');
        const reconstructionOperation=Object.freeze({confirmationId:c.confirmationId,request:requestSnapshot(c.request) as S3ReconstructionManagementRequest});
        assert.deepEqual(c,reconstructionOperation,'management_reconstruction_confirmation_shape_invalid');
        return Object.freeze({root,conditionsId:e.conditionsId,method:e.method,recovery:null,reconstructionOperation});
    }
    assert.ok(!Object.prototype.hasOwnProperty.call(e,'reconstructionOperation'),'management_reconstruction_confirmation_wrong_scope');
    let recovery:S3ExclusiveAccessEvidence['recovery']=null;
    if(request.kind==='recover'||request.kind==='recover_artwork'||request.kind==='recover_identity'){
        const r=e.recovery;
        assert.ok(r&&uuid(r.confirmationId)&&r.operationId===request.inspection.operationId&&
            r.inspectionRevision===request.inspection.inspectionRevision,'management_operation_recovery_exclusion_not_established');
        if(request.kind==='recover_artwork')assert.equal(r.artworkDisposition,request.disposition,'management_artwork_disposition_not_confirmed');
        else assert.ok(!Object.prototype.hasOwnProperty.call(r,'artworkDisposition'),'management_artwork_confirmation_wrong_scope');
        let identityOutcome:Readonly<Pick<IdentityClassified,'proposedSessionId'|'establishedSessionId'|'outcome'>>|undefined;
        if(request.kind==='recover_identity'){
            const i=request.inspection;
            identityOutcome=Object.freeze({proposedSessionId:i.proposedSessionId,establishedSessionId:i.establishedSessionId,outcome:i.outcome});
            assert.ok(r.identityOutcome,'management_identity_recovery_outcome_not_confirmed');
            assert.deepEqual(r.identityOutcome,identityOutcome,'management_identity_recovery_outcome_not_confirmed');
        }else assert.ok(!Object.prototype.hasOwnProperty.call(r,'identityOutcome'),'management_identity_recovery_confirmation_wrong_scope');
        recovery=Object.freeze({confirmationId:r.confirmationId,operationId:r.operationId,inspectionRevision:r.inspectionRevision,
            ...(request.kind==='recover_artwork'?{artworkDisposition:request.disposition}:{}),
            ...(identityOutcome?{identityOutcome}:{})});
        if(request.kind==='recover_identity'){const {previousOwnerExcluded:_previous,competingRecoveryExcluded:_competing,...confirmed}=r;
            assert.deepEqual(confirmed,recovery,'management_identity_recovery_confirmation_invalid');}
    }else assert.equal(e.recovery,null,'management_recovery_confirmation_wrong_scope');
    if(request.kind==='establish_identity'){
        assert.ok(!Object.prototype.hasOwnProperty.call(e,'publication'),'management_artwork_publication_confirmation_wrong_scope');
        const p=e.identityEstablishment;
        assert.ok(p&&uuid(p.confirmationId)&&p.recordingFilename===request.recordingFilename&&p.assessmentRevision===request.assessmentRevision,
            'management_identity_establishment_not_confirmed');
        const identityEstablishment=Object.freeze({confirmationId:p.confirmationId,recordingFilename:p.recordingFilename,assessmentRevision:p.assessmentRevision});
        assert.deepEqual(p,identityEstablishment,'management_identity_establishment_confirmation_invalid');
        return Object.freeze({root,conditionsId:e.conditionsId,method:e.method,recovery,identityEstablishment});
    }
    assert.ok(!Object.prototype.hasOwnProperty.call(e,'identityEstablishment'),'management_identity_establishment_confirmation_wrong_scope');
    if(request.kind==='publish_artwork'){
        const p=e.publication;
        assert.ok(p&&uuid(p.confirmationId)&&p.sessionId===request.sessionId&&p.assessmentRevision===request.assessmentRevision&&
            p.previewRevision===request.previewRevision,'management_artwork_publication_not_confirmed');
        const publication=Object.freeze({confirmationId:p.confirmationId,sessionId:p.sessionId,assessmentRevision:p.assessmentRevision,previewRevision:p.previewRevision});
        assert.deepEqual(p,publication,'management_artwork_publication_confirmation_invalid');
        return Object.freeze({root,conditionsId:e.conditionsId,method:e.method,recovery,publication});
    }
    assert.ok(!Object.prototype.hasOwnProperty.call(e,'publication'),'management_artwork_publication_confirmation_wrong_scope');
    return Object.freeze({root,conditionsId:e.conditionsId,method:e.method,recovery});
}

// One coordinator per actual offline dashboard. No reusable token is stored
// on disk or exposed to clients. Trust is established by its caller, not by
// possession of a UUID, a classified inspection, or local pipe ownership.
export class S3DashboardManagementAuthorization {
    private readonly root:string;
    private active:Reserved|null=null;
    private readonly usedRecoveryConfirmations=new Set<string>();
    constructor(root:string,private readonly ownership:Pick<S3DashboardProcessOwnership,'verify'>,
        private readonly lifecycle:Pick<S3ReplayLifecycleAdmission,'admitting'|'assertHeld'>){
        assert.ok(path.isAbsolute(root),'management_authorization_absolute_root_required');
        this.root=path.resolve(root);
    }
    // Reserve synchronously BEFORE closing replay admission. A recovery
    // confirmation is burned at reservation, even if later drain fails.
    reserve(request:S3ManagementRequest,readEvidence:()=>S3ExclusiveAccessEvidence):S3ManagementAuthorization {
        this.assertIdle();assert.ok(this.lifecycle.admitting,'management_replay_admission_closed');
        assert.ok(typeof readEvidence==='function','management_evidence_reader_required');
        this.ownership.verify();const identity=rootIdentity(this.root),bound=requestSnapshot(request);
        const evidence=evidenceSnapshot(this.root,bound,readEvidence());
        this.ownership.verify();assert.equal(rootIdentity(this.root),identity,'management_authorization_root_changed');
        this.assertIdle();assert.ok(this.lifecycle.admitting,'management_replay_admission_closed');
        if(evidence.recovery){
            const id=evidence.recovery.confirmationId;
            assert.ok(!this.usedRecoveryConfirmations.has(id),'management_recovery_confirmation_consumed');
            assert.ok(this.usedRecoveryConfirmations.size<MAX_RECOVERY_CONFIRMATIONS,'management_recovery_confirmation_limit');
            this.usedRecoveryConfirmations.add(id);
        }
        if(evidence.publication){
            const id=evidence.publication.confirmationId;
            assert.ok(!this.usedRecoveryConfirmations.has(id),'management_artwork_publication_confirmation_consumed');
            assert.ok(this.usedRecoveryConfirmations.size<MAX_RECOVERY_CONFIRMATIONS,'management_confirmation_limit');
            this.usedRecoveryConfirmations.add(id);
        }
        if(evidence.identityEstablishment){
            const id=evidence.identityEstablishment.confirmationId;
            assert.ok(!this.usedRecoveryConfirmations.has(id),'management_identity_establishment_confirmation_consumed');
            assert.ok(this.usedRecoveryConfirmations.size<MAX_RECOVERY_CONFIRMATIONS,'management_confirmation_limit');
            this.usedRecoveryConfirmations.add(id);
        }
        if(evidence.reconstructionOperation){
            const id=evidence.reconstructionOperation.confirmationId;
            assert.ok(!this.usedRecoveryConfirmations.has(id),'management_reconstruction_confirmation_consumed');
            assert.ok(this.usedRecoveryConfirmations.size<MAX_RECOVERY_CONFIRMATIONS,'management_confirmation_limit');
            this.usedRecoveryConfirmations.add(id);
        }
        if(evidence.trackRecoveryOperation){
            const id=evidence.trackRecoveryOperation.confirmationId;
            assert.ok(!this.usedRecoveryConfirmations.has(id),'management_track_recovery_confirmation_consumed');
            assert.ok(this.usedRecoveryConfirmations.size<MAX_RECOVERY_CONFIRMATIONS,'management_confirmation_limit');
            this.usedRecoveryConfirmations.add(id);
        }
        const grant=Object.freeze({id:randomUUID()});
        this.active={grant,request:bound,rootIdentity:identity,evidence,readEvidence,phase:'reserved',invalid:false};
        return grant;
    }
    // A failed or cancelled drain may discard a reservation, not authorize
    // replay resumption or release of an actual filesystem lease.
    discard(grant:S3ManagementAuthorization):void {
        const a=this.active;
        assert.ok(a&&a.grant===grant&&a.phase==='reserved','management_reservation_not_current');
        a.invalid=true;this.active=null;
    }
    // Shutdown must additionally verify the dashboard drain and any worker
    // and filesystem settlement; idle here only proves no authorization is in use.
    assertIdle():void {assert.equal(this.active,null,'management_authorization_busy');}
    // Do not drop active execution on revocation. Guard checks fail sticky;
    // the owner remains occupied until its admitted action has actually settled.
    revoke():void {if(this.active)this.active.invalid=true;}

    // Called only after the real dashboard barrier is held. The action is
    // trusted internal code and must settle only after its worker/lease work
    // is done. It MUST acquire/adopt the root lease and use assertAuthorized
    // as part of that lease's lifecycle guard. This layer never resumes replay.
    async run<T>(grant:S3ManagementAuthorization,action:(authorized:S3AuthorizedManagement)=>Promise<T>|T):Promise<T>{
        const a=this.active;
        assert.ok(a&&a.grant===grant&&a.phase==='reserved','management_authorization_not_current');
        a.phase='running';
        const verify=():void=>{
            try{
                assert.ok(this.active===a&&a.phase==='running'&&!a.invalid,'management_authorization_revoked');
                this.ownership.verify();this.lifecycle.assertHeld();
                assert.equal(rootIdentity(this.root),a.rootIdentity,'management_authorization_root_changed');
                assert.deepEqual(evidenceSnapshot(this.root,a.request,a.readEvidence()),a.evidence,'management_exclusive_conditions_changed');
                assert.ok(!a.invalid&&this.active===a,'management_authorization_revoked');
                assert.equal(rootIdentity(this.root),a.rootIdentity,'management_authorization_root_changed');
                this.ownership.verify();this.lifecycle.assertHeld();
            }catch(error){a.invalid=true;throw error;}
        };
        try{
            verify();
            const result=await action(Object.freeze({root:this.root,request:a.request,assertAuthorized:verify}));
            verify();return result;
        }finally{a.invalid=true;this.active=null;}
    }
}
