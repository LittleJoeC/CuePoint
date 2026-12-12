import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY,S3_MANAGEMENT_HISTORY_DIRECTORY } from './s3-recording-management-journal';
import { s3RecoveryDirectoryStamp as directory,s3RecoveryNames as names,s3RecoveryExactName as exact,
    readS3RecoveryEvidenceFile as read,readS3RecoveryLock as lock,findS3RecoveryArchiveFolders as archiveFolders } from './s3-recording-management-recovery-inspection';
import { readS3VersionedManagementJournal,readS3VersionedArchivedManagementJournal } from './s3-recording-operation-journal';
import { encodeS3IdentityOperationRecord as encode,hashS3IdentityOperationRecord as hash,S3_IDENTITY_OPERATION_RECORD_MAX_BYTES } from './s3-recording-identity-operation-contract';
import type { S3IdentityOperationEvidence,S3IdentityEstablishmentOutcome } from './s3-recording-identity-operation-contract';
import { S3_SESSION_IDENTITY_FILENAME,S3_SESSION_IDENTITY_MAX_BYTES,verifyS3RecordingSessionIdentity } from './s3-recording-session-identity';
import { captureS3RecordingManagementInventory,assertS3RecordingManagementInventoryCurrent } from './s3-recording-management-inventory';
import type { S3ManagementInventory } from './s3-recording-management-inventory';
import { scanS3RecordingSessions } from './s3-recording-session-resolver';
import { scanS3ReplayRecording } from './s3-streaming-replay-reader';
import { telemetryIdentity } from './s3-recording-sync-contract';

// R7E3A4A: read-only classification of ONE interrupted V3 operation.
// An absent manifest is not an invitation to create it. A proposal is not
// an established session UUID. No mutation, lease adoption or liveness proof.
export type S3IdentityRecoveryInspection=Readonly<{status:'idle';reason:null}>|
    Readonly<{status:'unresolved';reason:string;operationId:string|null}>|
    Readonly<{status:'classified';reason:null;version:3;kind:'identity_establishment';operationId:string;folderName:string;
        recordingFilename:string;proposedSessionId:string;establishedSessionId:string|null;
        outcome:S3IdentityEstablishmentOutcome;phase:'prepared'|'attempted'|'settled'|'archived';
        journalContentSha256:string;inventorySha256:string;lockRevision:string;inspectionRevision:string}>;
type Classified=Extract<S3IdentityRecoveryInspection,{status:'classified'}>;
const LIMIT=32768;
const key=(s:string)=>s.normalize('NFC').toLowerCase();
export function s3IdentityRecoveryRecords(e:S3IdentityOperationEvidence):Map<string,Buffer>{
    const records=new Map<string,Buffer>([['intent.json',encode(e.intent)]]);
    if(e.attempt)records.set('attempt.json',encode(e.attempt));
    if(e.settlement)records.set('settlement.json',encode(e.settlement));return records;
}
// Only the exact subset of a fully parsed record set is admissible. A partial
// temporary journal can be used only when independently complete history exists.
export function verifyS3IdentityRecoveryRecordSubset(dir:string,e:S3IdentityOperationEvidence):string{
    const before=directory(dir),expected=s3IdentityRecoveryRecords(e),all=names(dir,expected.size),rows:string[][]=[];
    for(const name of all){const want=expected.get(name);assert.ok(want,'identity_recovery_unknown_record');
        const actual=read(path.join(dir,name),S3_IDENTITY_OPERATION_RECORD_MAX_BYTES);
        assert.ok(actual.bytes.equals(want),'identity_recovery_record_conflict');rows.push([name,actual.revision,hash(actual.bytes)]);}
    for(const [name,revision,digest] of rows){const again=read(path.join(dir,name),S3_IDENTITY_OPERATION_RECORD_MAX_BYTES);
        assert.ok(again.revision===revision&&hash(again.bytes)===digest,'identity_recovery_record_changed');}
    assert.deepEqual(names(dir,expected.size),all);assert.equal(directory(dir),before);return hash(JSON.stringify([before,rows]));
}
// Preserve every original byte and relative path, including earlier failed
// identity operations. Exclude only the exact manifest and this operation's
// independently matched archive; a new empty history parent is allowed only
// after settlement and only if removing it restores the original digest.
export function assertS3IdentityRecoveryOriginalInventory(inv:S3ManagementInventory,e:S3IdentityOperationEvidence,created:boolean):void{
    const i=e.intent,history=S3_MANAGEMENT_HISTORY_DIRECTORY,op=history+'/'+i.operationId;
    assert.equal(inv.directoryIdentity,i.directoryIdentity,'identity_recovery_directory_changed');
    const manifest=inv.entries.filter(x=>key(x.path.split('/')[0])===S3_SESSION_IDENTITY_FILENAME);
    assert.deepEqual(manifest,created?[{path:S3_SESSION_IDENTITY_FILENAME,kind:'file',bytes:i.manifestBytes,sha256:i.manifestSha256}]:[],
        'identity_recovery_manifest_changed');
    const parent=inv.entries.find(x=>key(x.path)===key(history));
    assert.ok(!parent||(parent.path===history&&parent.kind==='directory'),'identity_recovery_history_conflict');
    const rows=inv.entries.filter(x=>key(x.path)===key(op)||key(x.path).startsWith(key(op)+'/'));
    if(rows.length){
        assert.ok(e.settlement&&rows.some(x=>x.path===op&&x.kind==='directory'),'identity_recovery_unsettled_archive');
        const expected=s3IdentityRecoveryRecords(e);
        for(const row of rows){if(row.path===op)continue;
            assert.ok(row.path.startsWith(op+'/')&&row.kind==='file','identity_recovery_archive_conflict');
            const want=expected.get(row.path.slice(op.length+1));assert.ok(want&&row.bytes===want.length&&row.sha256===hash(want),'identity_recovery_archive_conflict');}
    }
    const excluded=new Set([...manifest,...rows].map(x=>x.path)),original=inv.entries.filter(x=>!excluded.has(x.path));
    const digest=(entries:typeof inv.entries)=>hash(JSON.stringify([inv.format,inv.version,entries]));
    assert.ok(!original.some(x=>/^sync\.(?:replace\.lock|pending-.*\.tmp)$/i.test(x.path)||key(x.path.split('/')[0]).startsWith('.s3-artwork-stage-')),
        'identity_recovery_other_operation_unresolved');
    if(digest(original)!==i.inventorySha256&&!(e.settlement&&parent&&!original.some(x=>x.path.startsWith(history+'/'))&&digest(original.filter(x=>x.path!==history))===i.inventorySha256))
        console.warn('R7F2 advisory: identity historical inventory differs; verifying bound telemetry and manifest.');
    const binding=i.proposedIdentity.telemetry,tele=original.find(x=>x.path===binding.filename);
    assert.ok(tele?.kind==='file'&&tele.bytes===binding.bytes&&tele.sha256===binding.sha256,'identity_recovery_telemetry_binding_changed');
}
function admit(root:string,e:S3IdentityOperationEvidence,created:boolean):void{
    const i=e.intent,p=i.proposedIdentity,filename=p.telemetry.filename;
    const catalog=scanS3RecordingSessions(root);assert.equal(catalog.status,'available','identity_recovery_catalog_unavailable');
    assert.ok(!catalog.refusals.some(r=>r.sessionId===p.sessionId||r.names.some(n=>key(n)===key(filename))||
        r.reasons.some(x=>x==='identity_manifest_invalid_or_unreadable'||x==='identity_manifest_name_or_state_conflict')),'identity_recovery_catalog_conflict');
    const entries=catalog.entries.filter(r=>key(r.name)===key(filename));
    assert.ok(entries.length===1&&entries[0].name===filename&&entries[0].folderName===i.folderName&&
        entries[0].fullPath===path.join(root,i.folderName,filename),'identity_recovery_recording_not_admitted');
    const selected=entries[0];
    if(created){assert.equal(selected.layout,'managed');assert.deepEqual(selected.identity,p);}
    else assert.ok(selected.layout==='legacy_grouped'&&selected.identity===null,'identity_recovery_legacy_grouped_required');
    assert.equal(catalog.entries.filter(r=>r.identity?.sessionId===p.sessionId).length,created?1:0,'identity_recovery_proposed_uuid_conflict');
}
function inspect(root:string,signal?:AbortSignal,capture?:(inventory:S3ManagementInventory,evidence:S3IdentityOperationEvidence)=>void):S3IdentityRecoveryInspection{
    let operationId:string|null=null;
    const cancel=()=>assert.ok(!signal?.aborted,'identity_recovery_cancelled');
    try{
        cancel();assert.ok(path.isAbsolute(root),'identity_recovery_absolute_root_required');root=path.resolve(root);
        const rootBefore=directory(root),all=names(root,LIMIT),hasJournal=exact(all,S3_MANAGEMENT_JOURNAL_DIRECTORY);
        // Refuse orphaned artwork stages even when there is no root journal.
        const assertNoArtworkStage=()=>{for(const n of all){if(n===S3_MANAGEMENT_JOURNAL_DIRECTORY)continue;
            const folder=path.join(root,n),s=fs.lstatSync(folder,{bigint:true});
            if(s.isDirectory()&&!s.isSymbolicLink())assert.ok(!names(folder,4096).some(x=>key(x).startsWith('.s3-artwork-stage-')),'identity_recovery_orphan_stage');}};
        if(!exact(all,S3_MANAGEMENT_LOCK_FILENAME)){
            assert.ok(!hasJournal,'identity_recovery_journal_without_lock');assertNoArtworkStage();assert.equal(directory(root),rootBefore);cancel();return Object.freeze({status:'idle',reason:null});}
        const l=lock(root);operationId=l.id;
        const parent=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),temp=path.join(parent,l.id),temporary=hasJournal?names(parent,LIMIT):[];
        assert.ok(temporary.every(n=>n===l.id),'identity_recovery_other_journal_present');const hasTemp=temporary.includes(l.id);
        const j=readS3VersionedManagementJournal(root,l.id),candidates=archiveFolders(root,all,l.id);
        assert.ok(candidates.length<=1,'identity_recovery_archive_ambiguous');
        const archive=candidates.length?readS3VersionedArchivedManagementJournal(path.join(root,candidates[0]),l.id):null;
        if((j.status==='available'&&j.version!==3)||(archive?.status==='available'&&archive.version!==3)){
            // A mixed-version pair is a conflict, not a fallback signal.
            assert.ok(!(j.status==='available'&&j.version===3)&&!(archive?.status==='available'&&archive.version===3),'identity_recovery_version_conflict');
            return Object.freeze({status:'unresolved',operationId,reason:'identity_recovery_not_identity_operation'});
        }
        const complete=archive?.status==='available'&&archive.version===3?archive:null;
        const chosen=complete??(j.status==='available'&&j.version===3?j:null);
        assert.ok(chosen,'identity_recovery_no_admissible_intent');const e=chosen.journal,i=e.intent,p=i.proposedIdentity;assertNoArtworkStage();
        assert.ok(exact(all,i.folderName),'identity_recovery_recording_missing');
        assert.ok(!candidates.length||candidates[0]===i.folderName,'identity_recovery_archive_wrong_folder');
        const folder=path.join(root,i.folderName),archivePath=path.join(folder,S3_MANAGEMENT_HISTORY_DIRECTORY,l.id);
        const tempRevision=hasTemp?verifyS3IdentityRecoveryRecordSubset(temp,e):null;
        const archiveRevision=candidates.length?verifyS3IdentityRecoveryRecordSubset(archivePath,e):null;
        const created=exact(names(folder,4096),S3_SESSION_IDENTITY_FILENAME);
        const manifest=created?read(path.join(folder,S3_SESSION_IDENTITY_FILENAME),S3_SESSION_IDENTITY_MAX_BYTES):null;
        if(manifest){assert.ok(e.attempt&&manifest.bytes.equals(Buffer.from(i.manifestUtf8,'utf8')),'identity_recovery_manifest_partial_or_conflicting');}
        const outcome:S3IdentityEstablishmentOutcome=created?'completed':e.attempt?'not_created':'not_attempted';
        if(e.settlement)assert.equal(e.settlement.outcome,outcome,'identity_recovery_settlement_conflict');
        admit(root,e,created);cancel();
        const inv=captureS3RecordingManagementInventory(root,folder,signal,'identity');assertS3IdentityRecoveryOriginalInventory(inv,e,created);
        if(created){const verified=verifyS3RecordingSessionIdentity(root,folder);
            assert.ok(verified.status==='available','identity_recovery_identity_unverified');assert.deepEqual(verified.identity,p);}
        else{
            // The existing strict verifier requires a manifest to check an
            // established identity. For absence, use BOTH of its underlying
            // telemetry validators, without creating a manifest for inspection.
            const file=path.join(folder,p.telemetry.filename),scan=scanS3ReplayRecording(file),strict=telemetryIdentity(file);
            assert.deepEqual({filename:strict.filename,bytes:strict.bytes,sha256:strict.sha256},p.telemetry,'identity_recovery_telemetry_unverified');
            assert.equal(scan.sha256,strict.sha256);assert.equal(scan.fileBytes,strict.bytes);assert.equal(scan.eventCount,strict.events);
            assert.equal(scan.durationNs.toString(),strict.durationNs);assert.equal(scan.hasFinalFinishMarker,strict.completion!=='interrupted');
        }
        admit(root,e,created);assertS3RecordingManagementInventoryCurrent(root,folder,inv,signal);
        assert.deepEqual(lock(root),l);assert.equal(directory(root),rootBefore);assert.deepEqual(names(root,LIMIT),all);
        assert.deepEqual(archiveFolders(root,all,l.id),candidates);
        if(hasJournal)assert.deepEqual(names(parent,LIMIT),temporary);
        if(hasTemp)assert.equal(verifyS3IdentityRecoveryRecordSubset(temp,e),tempRevision);
        if(candidates.length)assert.equal(verifyS3IdentityRecoveryRecordSubset(archivePath,e),archiveRevision);
        const reopened=complete?readS3VersionedArchivedManagementJournal(folder,l.id):readS3VersionedManagementJournal(root,l.id);
        assert.ok(reopened.status==='available'&&reopened.version===3&&reopened.revision===chosen.revision,'identity_recovery_journal_changed');
        assert.deepEqual(reopened.journal,e);assert.deepEqual(lock(root),l);assert.equal(directory(root),rootBefore);
        assertNoArtworkStage();assertS3RecordingManagementInventoryCurrent(root,folder,inv,signal);cancel();
        const phase=complete?'archived':e.status,establishedSessionId=created?p.sessionId:null;
        const inspectionRevision=hash(JSON.stringify(['identity_recovery',3,l.revision,rootBefore,tempRevision,archiveRevision,chosen.revision,inv.revision,outcome,phase]));
        capture?.(inv,e);
        return Object.freeze({status:'classified',reason:null,version:3,kind:'identity_establishment',operationId:l.id,folderName:i.folderName,
            recordingFilename:p.telemetry.filename,proposedSessionId:p.sessionId,establishedSessionId,outcome,phase,
            journalContentSha256:e.contentSha256,inventorySha256:i.inventorySha256,lockRevision:l.revision,inspectionRevision});
    }catch(error){return Object.freeze({status:'unresolved',operationId,reason:error instanceof Error&&/^identity_recovery_[a-z_]+$/.test(error.message)?error.message:'identity_recovery_evidence_invalid_or_unreadable'});}
}
export function inspectS3InterruptedIdentityEstablishment(root:string,signal?:AbortSignal):S3IdentityRecoveryInspection{return inspect(root,signal);}
export function captureS3InterruptedIdentityEstablishment(root:string,signal?:AbortSignal):Readonly<{inspection:Classified;inventory:S3ManagementInventory;evidence:S3IdentityOperationEvidence}>{
    let captured:{inventory:S3ManagementInventory;evidence:S3IdentityOperationEvidence}|undefined;
    const inspection=inspect(root,signal,(inventory,evidence)=>{captured={inventory,evidence};});
    assert.ok(inspection.status==='classified'&&captured,'identity_recovery_not_classified');return Object.freeze({inspection,...captured});
}
