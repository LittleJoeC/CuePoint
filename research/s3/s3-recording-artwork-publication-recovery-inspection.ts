import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY,S3_MANAGEMENT_HISTORY_DIRECTORY } from './s3-recording-management-journal';
import { readS3VersionedManagementJournal,readS3VersionedArchivedManagementJournal } from './s3-recording-operation-journal';
import { s3RecoveryDirectoryStamp as directory,s3RecoveryNames as names,s3RecoveryExactName as exact,
    readS3RecoveryEvidenceFile as read,readS3RecoveryLock as lock,findS3RecoveryArchiveFolders as archiveFolders } from './s3-recording-management-recovery-inspection';
import { encodeS3ArtworkOperationRecord as encode,hashS3ArtworkOperationRecord as hash,
    s3ArtworkPublicationNames,s3ArtworkRetainedOutputName,S3_ARTWORK_OPERATION_PLAN_MAX_BYTES,S3_ARTWORK_OPERATION_RECORD_MAX_BYTES } from './s3-recording-artwork-operation-contract';
import type { S3ArtworkOperationEvidence,S3ArtworkPublicationOutcome } from './s3-recording-artwork-operation-contract';
import { captureS3RecordingManagementInventory,assertS3RecordingManagementInventoryCurrent } from './s3-recording-management-inventory';
import type { S3ManagementInventory } from './s3-recording-management-inventory';
import { resolveS3RecordingSession } from './s3-recording-session-resolver';
import { verifyS3RecordingSessionIdentity } from './s3-recording-session-identity';
import { assertS3ArtworkPublicationTree } from './s3-recording-artwork-publication-stage';
import { readS3RecoveredArtwork } from './s3-recording-recovered-artwork-store';

// R7E2B4A: read-only V2 classification. A classified outcome is NOT a
// liveness test, authorization to adopt a lease, or permission to remove
// artifacts. No dependency on settings or original library backups.
export type S3ArtworkRecoveryInspection=Readonly<{status:'idle';reason:null}>|
    Readonly<{status:'unresolved';reason:string;operationId:string|null}>|
    Readonly<{status:'classified';reason:null;version:2;kind:'artwork_publication';operationId:string;sessionId:string;folderName:string;
        outcome:S3ArtworkPublicationOutcome;phase:'prepared'|'staged'|'attempted'|'settled'|'archived';
        outputLocation:'absent'|'stage'|'destination'|'retained';outputDirectoryIdentity:string|null;
        journalContentSha256:string;inventorySha256:string;lockRevision:string;inspectionRevision:string}>;
type Classified=Extract<S3ArtworkRecoveryInspection,{status:'classified'}>;
const LIMIT=32768;
const key=(s:string)=>s.normalize('NFC').toLowerCase();
const dirId=(p:string)=>directory(p).split(':').slice(0,3).join(':');
const limitFor=(n:string)=>n==='plan.json'?S3_ARTWORK_OPERATION_PLAN_MAX_BYTES:S3_ARTWORK_OPERATION_RECORD_MAX_BYTES;
function records(e:S3ArtworkOperationEvidence):Map<string,Buffer>{
    const m=new Map<string,Buffer>([['plan.json',encode(e.plan)],['intent.json',encode(e.intent)]]);
    if(e.staged)m.set('staged.json',encode(e.staged));if(e.attempt)m.set('attempt.json',encode(e.attempt));
    if(e.settlement)m.set('settlement.json',encode(e.settlement));return m;
}
// Only a complete, independently admitted archive can supply missing root
// records. An exact partial archive is evidence only, not a settlement.
function subset(dir:string,e:S3ArtworkOperationEvidence):string{
    const before=directory(dir),expected=records(e),all=names(dir,expected.size),rows:string[][]=[];
    for(const name of all){const want=expected.get(name);assert.ok(want,'artwork_recovery_unknown_record');
        const actual=read(path.join(dir,name),limitFor(name));assert.ok(actual.bytes.equals(want),'artwork_recovery_record_conflict');
        rows.push([name,actual.revision,hash(actual.bytes)]);}
    for(const [name,revision] of rows)assert.equal(read(path.join(dir,name),limitFor(name)).revision,revision,'artwork_recovery_record_changed');
    assert.deepEqual(names(dir,expected.size),all,'artwork_recovery_journal_changed');assert.equal(directory(dir),before,'artwork_recovery_journal_changed');
    return hash(JSON.stringify([before,rows]));
}
function originalProjection(inv:S3ManagementInventory,e:S3ArtworkOperationEvidence,location:Classified['outputLocation']):S3ManagementInventory{
    const history=S3_MANAGEMENT_HISTORY_DIRECTORY,op=history+'/'+e.intent.operationId;
    const parent=inv.entries.find(x=>key(x.path)===key(history));
    assert.ok(!parent||(parent.path===history&&parent.kind==='directory'),'artwork_recovery_history_conflict');
    const rows=inv.entries.filter(x=>key(x.path)===key(op)||key(x.path).startsWith(key(op)+'/'));
    if(rows.length){
        assert.ok(e.settlement,'artwork_recovery_unsettled_archive');
        assert.ok(rows.some(x=>x.path===op&&x.kind==='directory'),'artwork_recovery_archive_conflict');
        const expected=records(e);
        for(const r of rows){if(r.path===op)continue;assert.ok(r.path.startsWith(op+'/')&&r.kind==='file','artwork_recovery_archive_conflict');
            const want=expected.get(r.path.slice(op.length+1));assert.ok(want&&r.bytes===want.length&&r.sha256===hash(want),'artwork_recovery_archive_conflict');}
    }
    const retained=history+'/'+s3ArtworkRetainedOutputName(e.intent.operationId);
    const payload=inv.entries.filter(x=>key(x.path)===key(retained)||key(x.path).startsWith(key(retained)+'/'));
    assert.ok(location==='retained'||payload.length===0,'artwork_recovery_retained_output_conflict');
    const excluded=new Set([...rows,...payload].map(r=>r.path)),base=inv.entries.filter(x=>!excluded.has(x.path));
    // Normalize the verified retained subtree to the original stage path for
    // the same exact plan and original-inventory verifier. Do not reorder
    // original entries or silently exempt other history.
    const stage=s3ArtworkPublicationNames(e.intent).stage;
    const normalized=payload.map(r=>{assert.ok(r.path===retained||r.path.startsWith(retained+'/'),'artwork_recovery_retained_name_conflict');
        return {...r,path:stage+r.path.slice(retained.length)};});
    const project=(entries:typeof inv.entries)=>Object.freeze({...inv,entries});
    const verify=(entries:typeof inv.entries):void=>{
        assert.equal(inv.directoryIdentity,e.intent.directoryIdentity,'artwork_recovery_recording_changed');
        const {stage,destination}=s3ArtworkPublicationNames(e.intent);
        assert.ok(!entries.some(x=>key(x.path.split('/')[0]).startsWith('.s3-artwork-stage-')&&x.path.split('/')[0]!==stage),'artwork_recovery_foreign_stage');
        if(location==='retained')assertS3ArtworkPublicationTree(project([...entries,...normalized]),e,'stage');
        else if(location!=='absent')assertS3ArtworkPublicationTree(project(entries),e,location);
        else{
            assert.ok(!entries.some(x=>[key(stage),key(destination)].includes(key(x.path.split('/')[0]))),'artwork_recovery_output_conflict');
            if(hash(JSON.stringify([inv.format,inv.version,entries]))!==e.intent.inventorySha256)console.warn('R7F2 advisory: artwork historical inventory differs; verifying source bindings.');
            const tele=entries.find(x=>x.path===e.intent.identity.telemetry.filename),meta=entries.find(x=>x.path===e.intent.identity.telemetry.filename.replace(/\.jsonl$/,'.metadata.json'));
            assert.ok(tele?.kind==='file'&&tele.bytes===e.intent.identity.telemetry.bytes&&tele.sha256===e.intent.telemetrySha256&&meta?.kind==='file'&&meta.sha256===e.intent.metadataSha256,'artwork_recovery_source_binding_changed');
        }
        assert.ok(!entries.some(x=>/^sync\.(?:replace\.lock|pending-.*\.tmp)$/i.test(x.path)),'artwork_recovery_calibration_unresolved');
    };
    // Prior history remains in the original digest. A newly created empty
    // parent may be excluded only with settlement and an exact original hash.
    try{verify(base);return project(base);}catch(error){
        if(!e.settlement||!parent||base.some(x=>x.path.startsWith(history+'/')))throw error;
        const without=base.filter(x=>x.path!==history);verify(without);return project(without);
    }
}
function verifyReceipt(file:string,e:S3ArtworkOperationEvidence):void{
    const r=readS3RecoveredArtwork(file),p=e.plan,i=e.intent;
    assert.ok(r.status==='available'&&r.provenance==='RECOVERED_LOCAL_BACKUP_DISPLAY_ONLY'&&!r.timingAuthorized&&
        r.manifestSha256===i.manifestSha256&&r.metadataSha256===i.metadataSha256&&r.telemetrySha256===i.telemetrySha256&&
        r.observedTracks===p.manifestObservedTracks&&r.savedTracks===p.candidateTracks&&r.unavailableTracks===p.unavailableTracks&&
        r.uniqueImages===p.entries.length-1&&r.imageBytes===p.entries.filter(x=>x.name!=='manifest.json').reduce((n,x)=>n+x.bytes,0),'artwork_recovery_output_unverified');
}
function inspect(root:string,signal?:AbortSignal,capture?:(inventory:S3ManagementInventory,evidence:S3ArtworkOperationEvidence)=>void):S3ArtworkRecoveryInspection{
    let operationId:string|null=null;
    const cancel=()=>assert.ok(!signal?.aborted,'artwork_recovery_cancelled');
    try{
        cancel();assert.ok(path.isAbsolute(root),'artwork_recovery_absolute_root_required');root=path.resolve(root);
        const rootBefore=directory(root),all=names(root,LIMIT),hasJournal=exact(all,S3_MANAGEMENT_JOURNAL_DIRECTORY);
        if(!exact(all,S3_MANAGEMENT_LOCK_FILENAME)){
            assert.ok(!hasJournal,'artwork_recovery_journal_without_lock');
            // Detect orphan stage directories when the coordination evidence
            // is missing, without following junctions or hashing sessions.
            for(const n of all){const p=path.join(root,n),s=fs.lstatSync(p,{bigint:true});if(!s.isDirectory()||s.isSymbolicLink())continue;
                assert.ok(!names(p,4096).some(x=>key(x).startsWith('.s3-artwork-stage-')),'artwork_recovery_orphan_stage');}
            assert.equal(directory(root),rootBefore,'artwork_recovery_root_changed');cancel();return Object.freeze({status:'idle',reason:null});
        }
        const l=lock(root);operationId=l.id;
        const parent=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),temp=path.join(parent,l.id);
        const temporary=hasJournal?names(parent,LIMIT):[];assert.ok(temporary.every(n=>n===l.id),'artwork_recovery_other_journal_present');
        const hasTemp=temporary.includes(l.id),j=readS3VersionedManagementJournal(root,l.id);
        const candidates=archiveFolders(root,all,l.id);assert.ok(candidates.length<=1,'artwork_recovery_archive_ambiguous');
        const archive=candidates.length?readS3VersionedArchivedManagementJournal(path.join(root,candidates[0]),l.id):null;
        assert.ok(!(j.status==='available'&&j.version===1)&&!(archive?.status==='available'&&archive.version===1),'artwork_recovery_not_artwork_operation');
        const complete=archive?.status==='available'&&archive.version===2?archive:null;
        const chosen=complete??(j.status==='available'&&j.version===2?j:null);
        assert.ok(chosen,'artwork_recovery_no_admissible_intent');const e=chosen.journal,i=e.intent;
        const folder=path.join(root,i.folderName);assert.ok(exact(all,i.folderName),'artwork_recovery_recording_missing');
        assert.ok(candidates.length===0||candidates[0]===i.folderName,'artwork_recovery_archive_wrong_folder');
        const tempRevision=hasTemp?subset(temp,e):null;
        const archivePath=path.join(folder,S3_MANAGEMENT_HISTORY_DIRECTORY,l.id);
        const archiveRevision=candidates.length?subset(archivePath,e):null;
        const admit=()=>{const r=resolveS3RecordingSession(root,{sessionId:i.identity.sessionId});
            assert.ok(r.status==='available'&&r.session.layout==='managed'&&r.session.folderName===i.folderName&&r.session.fullPath===path.join(folder,i.identity.telemetry.filename),'artwork_recovery_identity_conflict');
            assert.deepEqual(r.session.identity,i.identity,'artwork_recovery_identity_changed');};
        admit();const verified=verifyS3RecordingSessionIdentity(root,folder);
        assert.ok(verified.status==='available','artwork_recovery_telemetry_unverified');assert.deepEqual(verified.identity,i.identity);
        const {stage,destination}=s3ArtworkPublicationNames(i),children=names(folder,4096);
        const hasStage=exact(children,stage),hasDestination=exact(children,destination);
        const history=path.join(folder,S3_MANAGEMENT_HISTORY_DIRECTORY),retainedName=s3ArtworkRetainedOutputName(l.id);
        const hasRetained=exact(children,S3_MANAGEMENT_HISTORY_DIRECTORY)&&exact(names(history,LIMIT),retainedName);
        assert.ok(Number(hasStage)+Number(hasDestination)+Number(hasRetained)<=1,'artwork_recovery_ambiguous_output');
        // Only an independently complete non-publication archive can justify
        // the permanent retained location. The staged record binds its identity.
        assert.ok(!hasRetained||complete&&e.staged&&e.settlement&&e.settlement.outcome!=='completed','artwork_recovery_retained_without_settlement');
        const location:Classified['outputLocation']=hasDestination?'destination':hasStage?'stage':hasRetained?'retained':'absent';
        const outputId=location==='absent'?null:dirId(hasRetained?path.join(history,retainedName):path.join(folder,hasDestination?destination:stage));
        assert.ok(!e.staged||outputId===e.staged.stageDirectoryIdentity,'artwork_recovery_output_identity_changed');
        assert.ok(!hasDestination||e.attempt,'artwork_recovery_publication_without_attempt');
        assert.ok(!e.attempt||location!=='absent','artwork_recovery_attempt_output_missing');
        const outcome:S3ArtworkPublicationOutcome=hasDestination?'completed':e.attempt?'not_published':'not_attempted';
        if(e.settlement)assert.equal(e.settlement.outcome,outcome,'artwork_recovery_settlement_conflict');
        cancel();const inv=captureS3RecordingManagementInventory(root,folder,signal);originalProjection(inv,e,location);
        if(hasDestination)verifyReceipt(path.join(folder,i.identity.telemetry.filename),e);
        admit();assertS3RecordingManagementInventoryCurrent(root,folder,inv,signal);
        assert.deepEqual(lock(root),l,'artwork_recovery_lock_changed');assert.equal(directory(root),rootBefore,'artwork_recovery_root_changed');
        assert.deepEqual(names(root,LIMIT),all,'artwork_recovery_root_changed');assert.deepEqual(archiveFolders(root,all,l.id),candidates,'artwork_recovery_archive_changed');
        if(hasJournal)assert.deepEqual(names(parent,LIMIT),temporary,'artwork_recovery_journal_changed');
        if(hasTemp)assert.equal(subset(temp,e),tempRevision,'artwork_recovery_journal_changed');
        if(candidates.length)assert.equal(subset(archivePath,e),archiveRevision,'artwork_recovery_archive_changed');
        const reopened=complete?readS3VersionedArchivedManagementJournal(folder,l.id):readS3VersionedManagementJournal(root,l.id);
        assert.ok(reopened.status==='available'&&reopened.version===2&&reopened.revision===chosen.revision,'artwork_recovery_journal_changed');
        assert.deepEqual(reopened.journal,e);assert.deepEqual(lock(root),l,'artwork_recovery_lock_changed');assert.equal(directory(root),rootBefore,'artwork_recovery_root_changed');
        assertS3RecordingManagementInventoryCurrent(root,folder,inv,signal);cancel();
        const phase=complete?'archived':e.status;
        const inspectionRevision=hash(JSON.stringify(['artwork_recovery',2,l.revision,rootBefore,tempRevision,archiveRevision,chosen.revision,inv.revision,location,outputId,outcome,phase]));
        capture?.(inv,e);
        return Object.freeze({status:'classified',reason:null,version:2,kind:'artwork_publication',operationId:l.id,sessionId:i.identity.sessionId,folderName:i.folderName,
            outcome,phase,outputLocation:location,outputDirectoryIdentity:outputId,journalContentSha256:e.contentSha256,inventorySha256:i.inventorySha256,lockRevision:l.revision,inspectionRevision});
    }catch(error){return Object.freeze({status:'unresolved',operationId,reason:error instanceof Error&&/^(?:artwork_recovery|artwork_publish)_[a-z_]+$/.test(error.message)?error.message:'artwork_recovery_evidence_invalid_or_unreadable'});}
}
export function inspectS3InterruptedArtworkPublication(root:string,signal?:AbortSignal):S3ArtworkRecoveryInspection{return inspect(root,signal);}
export function captureS3InterruptedArtworkPublication(root:string,signal?:AbortSignal):Readonly<{inspection:Classified;inventory:S3ManagementInventory;evidence:S3ArtworkOperationEvidence}>{
    let captured:{inventory:S3ManagementInventory;evidence:S3ArtworkOperationEvidence}|undefined;
    const inspection=inspect(root,signal,(inventory,evidence)=>{captured={inventory,evidence};});
    assert.ok(inspection.status==='classified'&&captured,'artwork_recovery_not_classified');return Object.freeze({inspection,...captured});
}
