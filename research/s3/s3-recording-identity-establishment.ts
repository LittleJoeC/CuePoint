import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { establishS3RecordingSessionIdentity,verifyS3RecordingSessionIdentity,isS3GroupedTelemetryFilename,
    S3_SESSION_IDENTITY_FILENAME } from './s3-recording-session-identity';
import type { S3RecordingSessionIdentity } from './s3-recording-session-identity';
import { scanS3RecordingSessions,resolveS3RecordingSession } from './s3-recording-session-resolver';
import { captureS3RecordingManagementInventory,assertS3RecordingManagementInventoryCurrent,
    createS3RecordingManagementIdentityGuard } from './s3-recording-management-inventory';
import type { S3ManagementInventory } from './s3-recording-management-inventory';
import type { S3RecordingRepairAssessment } from './s3-recording-repair-assessment';
import type { S3RecordingManagementLease } from './s3-recording-management-lease';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY,S3_MANAGEMENT_HISTORY_DIRECTORY } from './s3-recording-management-journal';
import { encodeS3IdentityOperationRecord as encode,hashS3IdentityOperationRecord as hash,
    encodeS3ProposedIdentityManifest,parseS3IdentityOperationEvidence,S3_IDENTITY_OPERATION_RECORD_MAX_BYTES } from './s3-recording-identity-operation-contract';
import type { S3IdentityOperationEvidence } from './s3-recording-identity-operation-contract';
import { readS3VersionedManagementJournal } from './s3-recording-operation-journal';
import { verifyS3ManagementFreshFile } from './s3-fresh-file-verification';

// Internal worker-side creation/settlement only. Caller MUST already hold all
// four management ownership layers, including this actual root lease and
// trusted accepted assessment. No standalone writer, retry, rollback, cleanup
// or lease release. Archive/finalization is the next checkpoint.
export type S3SettledIdentityEstablishment=Readonly<{operationId:string;journal:S3IdentityOperationEvidence;
    revision:string;establishedInventory:S3ManagementInventory}>;
const key=(s:string)=>s.normalize('NFC').toLowerCase();
function names(dir:string,limit=32768):string[]{
    const out:string[]=[],d=fs.opendirSync(dir);try{for(let e=d.readSync();e!==null;e=d.readSync()){
        assert.ok(out.length<limit,'identity_establish_entry_limit');out.push(e.name);
    }}finally{d.closeSync();}return out;
}
function directory(dir:string):string{
    const st=fs.lstatSync(dir,{bigint:true});assert.ok(st.isDirectory()&&!st.isSymbolicLink()&&path.relative(dir,fs.realpathSync(dir))==='','identity_establish_unsafe_directory');
    return [st.dev,st.ino,st.mode].join(':');
}
function absent(dir:string,name:string):void{
    assert.ok(!names(dir).some(n=>key(n)===key(name)),'identity_establish_destination_exists');
}
function noPriorOperation(root:string):void{
    absent(root,S3_MANAGEMENT_JOURNAL_DIRECTORY);
    // An orphan stage is unresolved even without its root journal. Never
    // follow junctions or recursively scan unrelated trees.
    for(const name of names(root)){
        const folder=path.join(root,name),s=fs.lstatSync(folder,{bigint:true});
        if(!s.isDirectory()||s.isSymbolicLink())continue;
        directory(folder);assert.ok(!names(folder,4096).some(n=>key(n).startsWith('.s3-artwork-stage-')),'identity_establish_orphan_stage');
    }
}
function writeNew(file:string,bytes:Buffer,before:()=>void,after:()=>void):void{
    assert.ok(bytes.length>0&&bytes.length<=S3_IDENTITY_OPERATION_RECORD_MAX_BYTES,'identity_establish_record_limit');
    before();const parent=path.dirname(file),parentId=directory(parent);absent(parent,path.basename(file));before();
    const fd=fs.openSync(file,'wx',0o600);let owned:fs.BigIntStats;
    try{owned=fs.fstatSync(fd,{bigint:true});fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    const fresh=verifyS3ManagementFreshFile(file,bytes,S3_IDENTITY_OPERATION_RECORD_MAX_BYTES);
    assert.ok(fresh.dev===owned.dev&&fresh.ino===owned.ino&&fresh.mode===owned.mode&&fresh.nlink<=1n,'identity_establish_record_ownership_changed');
    assert.equal(directory(parent),parentId,'identity_establish_journal_directory_changed');after();
}
function checked(root:string,id:string,expected:S3IdentityOperationEvidence){
    const actual=readS3VersionedManagementJournal(root,id);
    assert.ok(actual.status==='available'&&actual.version===3,'identity_establish_journal_unverified');
    assert.deepEqual(actual.journal,expected,'identity_establish_journal_changed');return actual;
}
function assertAdmitted(root:string,filename:string,folderName:string,proposal:S3RecordingSessionIdentity|null,established:boolean):void{
    const catalog=scanS3RecordingSessions(root);assert.equal(catalog.status,'available','identity_establish_catalog_unavailable');
    const rejected=catalog.refusals.some(r=>r.names.some(n=>key(n)===key(filename))||
        (proposal!==null&&r.sessionId===proposal.sessionId)||r.reasons.some(x=>x==='identity_manifest_invalid_or_unreadable'||x==='identity_manifest_name_or_state_conflict'));
    // A malformed identity anywhere could conceal a duplicate proposed UUID.
    assert.ok(!rejected,'identity_establish_catalog_conflict');
    const matches=catalog.entries.filter(e=>key(e.name)===key(filename));
    assert.ok(matches.length===1&&matches[0].name===filename&&matches[0].folderName===folderName&&
        matches[0].fullPath===path.join(root,folderName,filename),'identity_establish_recording_not_admitted');
    const selected=matches[0];
    if(established){assert.ok(proposal&&selected.layout==='managed','identity_establish_managed_required');assert.deepEqual(selected.identity,proposal);}
    else assert.ok(selected.layout==='legacy_grouped'&&selected.identity===null,'identity_establish_legacy_grouped_required');
    if(proposal){const ids=catalog.entries.filter(e=>e.identity?.sessionId===proposal.sessionId);
        assert.equal(ids.length,established?1:0,'identity_establish_proposed_uuid_conflict');}
    const resolution=resolveS3RecordingSession(root,{name:filename});
    assert.ok(resolution.status==='available','identity_establish_resolution_changed');assert.deepEqual(resolution.session,selected);
}
export function establishS3IdentityUnderManagementLease(root:string,lease:S3RecordingManagementLease,
    accepted:S3RecordingRepairAssessment,signal?:AbortSignal,onIntentStarting?:()=>void):S3SettledIdentityEstablishment{
    assert.ok(path.isAbsolute(root),'identity_establish_absolute_root_required');root=path.resolve(root);
    assert.equal(lease.root,root,'identity_establish_lease_root_mismatch');
    const owner=()=>{lease.verify();assert.ok(!signal?.aborted,'identity_establish_cancelled');};owner();
    const a=structuredClone(accepted);
    assert.ok(a.status==='assessed'&&a.scope==='legacy_grouped_inventory'&&a.sessionId===null&&a.inventory&&a.folderName!==null&&
        a.mutationAuthorized===false&&a.timingAuthorized===false&&a.unresolvedCalibrationOperation===false,'identity_establish_accepted_legacy_assessment_required');
    const {assessmentRevision,...report}=a;
    assert.ok(hash(JSON.stringify([root,report]))===assessmentRevision,'identity_establish_assessment_revision_invalid');
    const filename=a.recordingFilename,folderName=a.folderName;
    assert.ok(isS3GroupedTelemetryFilename(filename)&&folderName===filename.slice(0,-6),'identity_establish_legacy_grouped_required');
    const strict=a.health.base.strictTelemetry;
    assert.ok(strict.status==='available'&&strict.identity&&(strict.completion==='completed'||strict.completion==='interrupted'),'identity_establish_verified_telemetry_required');
    const binding={filename:strict.identity.filename,bytes:strict.identity.bytes,sha256:strict.identity.sha256};
    assert.equal(binding.filename,filename);
    const id=lease.operationId,folder=path.join(root,folderName),file=path.join(folder,filename);
    noPriorOperation(root);assertAdmitted(root,filename,folderName,null,false);
    const original=captureS3RecordingManagementInventory(root,folder,signal,'identity');
    const tele=original.entries.find(e=>e.path===filename);
    assert.ok(tele?.kind==='file'&&tele.bytes===binding.bytes&&tele.sha256===binding.sha256,'identity_establish_telemetry_binding_changed');
    assert.ok(!original.entries.some(e=>/^sync\.(?:replace\.lock|pending-.*\.tmp)$/i.test(e.path)||key(e.path.split('/')[0])===S3_SESSION_IDENTITY_FILENAME),'identity_establish_existing_identity_or_calibration_operation');
    const history=S3_MANAGEMENT_HISTORY_DIRECTORY,historyEntry=original.entries.find(e=>key(e.path)===key(history));
    assert.ok(!historyEntry||(historyEntry.path===history&&historyEntry.kind==='directory'),'identity_establish_history_conflict');
    assert.ok(!original.entries.some(e=>key(e.path)===key(history+'/'+id)||key(e.path).startsWith(key(history+'/'+id)+'/')),'identity_establish_history_operation_exists');
    const originalGuard=createS3RecordingManagementIdentityGuard(root,folder,original,signal);
    const beforeIdentity=()=>{owner();assertS3RecordingManagementInventoryCurrent(root,folder,original,signal);owner();};
    const parent=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),journalDir=path.join(parent,id);
    const header=()=>({format:'StageS3-recording-management-journal',version:3,operationId:id,recordedUtc:new Date().toISOString(),kind:'identity_establishment'});
    const records=new Map<string,Buffer>();
    // The hook receives the exact immutable V1 proposal from the existing
    // strict telemetry primitive; generation happens exactly once.
    let checkAttempt:()=>void=()=>{},checkJournalDirectory:()=>void=()=>{};
    const identity=establishS3RecordingSessionIdentity(root,file,()=>{owner();originalGuard();checkAttempt();owner();},proposal=>{
        assert.deepEqual(proposal.telemetry,binding,'identity_establish_proposal_telemetry_changed');
        const manifest=encodeS3ProposedIdentityManifest(proposal);
        const intentBytes=encode({...header(),phase:'intent',folderName,directoryIdentity:original.directoryIdentity,
            proposedIdentity:proposal,inventorySha256:original.contentSha256,inventoryRevision:original.revision,assessmentRevision,
            manifestUtf8:manifest.toString('utf8'),manifestBytes:manifest.length,manifestSha256:hash(manifest)});
        records.set('intent.json',intentBytes);const prepared=parseS3IdentityOperationEvidence(id,records);
        beforeIdentity();assertAdmitted(root,filename,folderName,proposal,false);noPriorOperation(root);
        onIntentStarting?.();owner();fs.mkdirSync(parent);const parentId=directory(parent);
        owner();absent(parent,id);fs.mkdirSync(journalDir);const journalId=directory(journalDir);
        const journalGuard=()=>{owner();assert.equal(directory(parent),parentId);assert.equal(directory(journalDir),journalId);
            assert.deepEqual(names(parent),[id],'identity_establish_other_journal_present');};
        checkJournalDirectory=journalGuard;
        const prepareGuard=()=>{beforeIdentity();journalGuard();};
        writeNew(path.join(journalDir,'intent.json'),intentBytes,prepareGuard,prepareGuard);
        const preparedRead=checked(root,id,prepared);
        const attemptBytes=encode({...header(),phase:'attempt',intentSha256:hash(intentBytes)});
        records.set('attempt.json',attemptBytes);const attempted=parseS3IdentityOperationEvidence(id,records);
        const beforeAttempt=()=>{prepareGuard();assert.equal(checked(root,id,prepared).revision,preparedRead.revision,'identity_establish_intent_changed');};
        writeNew(path.join(journalDir,'attempt.json'),attemptBytes,beforeAttempt,prepareGuard);
        const attemptedRead=checked(root,id,attempted);
        checkAttempt=()=>{journalGuard();assert.equal(checked(root,id,attempted).revision,attemptedRead.revision,'identity_establish_attempt_changed');};
        beforeIdentity();checkAttempt();assertAdmitted(root,filename,folderName,proposal,false);owner();
    });
    owner();originalGuard();checkAttempt();
    const attempted=parseS3IdentityOperationEvidence(id,records);assert.equal(attempted.status,'attempted');
    assert.deepEqual(identity,attempted.intent.proposedIdentity,'identity_establish_created_identity_changed');
    assertAdmitted(root,filename,folderName,identity,true);
    const verified=verifyS3RecordingSessionIdentity(root,folder);
    assert.ok(verified.status==='available','identity_establish_identity_verification_failed');assert.deepEqual(verified.identity,identity);
    const establishedInventory=captureS3RecordingManagementInventory(root,folder,signal,'identity');
    const manifestEntry=establishedInventory.entries.find(e=>e.path===S3_SESSION_IDENTITY_FILENAME);
    assert.deepEqual(manifestEntry,{path:S3_SESSION_IDENTITY_FILENAME,kind:'file',bytes:attempted.intent.manifestBytes,sha256:attempted.intent.manifestSha256},'identity_establish_manifest_bytes_changed');
    assert.equal(establishedInventory.directoryIdentity,original.directoryIdentity,'identity_establish_directory_changed');
    assert.deepEqual(establishedInventory.entries.filter(e=>e.path!==S3_SESSION_IDENTITY_FILENAME),original.entries,'identity_establish_original_content_changed');
    const postGuard=()=>{owner();originalGuard();assertS3RecordingManagementInventoryCurrent(root,folder,establishedInventory,signal);owner();};
    const settlement=encode({...header(),phase:'settlement',intentSha256:hash(records.get('intent.json')!),attemptSha256:hash(records.get('attempt.json')!),
        outcome:'completed',establishedSessionId:identity.sessionId});
    records.set('settlement.json',settlement);const settled=parseS3IdentityOperationEvidence(id,records);
    const beforeSettlement=()=>{postGuard();checkAttempt();};
    writeNew(path.join(journalDir,'settlement.json'),settlement,beforeSettlement,()=>{postGuard();checkJournalDirectory();});
    const read=checked(root,id,settled);postGuard();assertAdmitted(root,filename,folderName,identity,true);checkJournalDirectory();
    assert.equal(checked(root,id,settled).revision,read.revision,'identity_establish_settlement_changed');owner();
    return Object.freeze({operationId:id,journal:settled,revision:read.revision,establishedInventory});
}
