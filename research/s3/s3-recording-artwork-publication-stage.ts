import * as assert from 'node:assert/strict';
import type { S3ManagementProgressSink } from './s3-management-progress';
import { managementStage, S3ManagementCounter } from './s3-management-progress';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { S3PreparedArtworkOutput } from './s3-recording-artwork-repair-preview';
import { isS3ManagementFolderName } from './s3-recording-management-lease';
import type { S3RecordingManagementLease } from './s3-recording-management-lease';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY } from './s3-recording-management-journal';
import { readS3VersionedManagementJournal } from './s3-recording-operation-journal';
import { encodeS3ArtworkOperationRecord as encode,hashS3ArtworkOperationRecord as hash,
    parseS3ArtworkOperationEvidence,parseS3ArtworkPublicationPlan,s3ArtworkPublicationNames,
    S3_ARTWORK_OPERATION_PLAN_MAX_BYTES,S3_ARTWORK_OPERATION_RECORD_MAX_BYTES } from './s3-recording-artwork-operation-contract';
import type { S3ArtworkOperationEvidence,S3ArtworkPublicationIntent } from './s3-recording-artwork-operation-contract';
import { captureS3RecordingManagementInventory,assertS3RecordingManagementInventoryCurrent,
    createS3RecordingManagementStageGuard,createS3RecordingManagementPublicationGuard,createS3RecordingManagementArchiveGuard } from './s3-recording-management-inventory';
import type { S3ManagementInventory } from './s3-recording-management-inventory';
import { verifyS3ManagementFreshFile } from './s3-fresh-file-verification';
import { readS3RecordingSessionIdentity } from './s3-recording-session-identity';
import { loadS3LibrarySettings } from './s3-library-settings';
import { readS3RecoveredArtwork } from './s3-recording-recovered-artwork-store';
import { resolveS3RecordingSession } from './s3-recording-session-resolver';

// R7E2B2B: internal worker-side primitive. The caller must already hold all
// four ownership layers and have reacquired the exact accepted output under
// this lease. The plan is not an authorization. No retry, cleanup, lease
// release or standalone execution. All uncertain writes are retained.
const LIMIT=32768;
const key=(v:string)=>v.normalize('NFC').toLowerCase();
function directory(p:string):string{
    const s=fs.lstatSync(p,{bigint:true});
    assert.ok(s.isDirectory()&&!s.isSymbolicLink()&&path.relative(p,fs.realpathSync(p))==='','artwork_stage_unsafe_directory');
    return [s.dev,s.ino,s.mode].join(':');
}
function names(p:string):string[]{
    const result:string[]=[],d=fs.opendirSync(p);
    try{for(let e=d.readSync();e!==null;e=d.readSync()){assert.ok(result.length<LIMIT,'artwork_stage_entry_limit');result.push(e.name);}}
    finally{d.closeSync();}return result;
}
function exact(parent:string,name:string):boolean{
    const found=names(parent).filter(n=>key(n)===key(name));
    assert.ok(found.length===0||(found.length===1&&found[0]===name),'artwork_stage_name_conflict');return found.length===1;
}
function absent(parent:string,name:string):void{assert.ok(!exact(parent,name),'artwork_stage_destination_exists');}
function writeNew(file:string,bytes:Buffer,limit:number,guard:()=>void):void{
    assert.ok(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=limit,'artwork_stage_write_limit');
    guard();const parent=path.dirname(file),before=directory(parent);absent(parent,path.basename(file));guard();
    const fd=fs.openSync(file,'wx',0o600);let owned:fs.BigIntStats;
    try{owned=fs.fstatSync(fd,{bigint:true});fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    const fresh=verifyS3ManagementFreshFile(file,bytes,limit);
    assert.ok(fresh.dev===owned.dev&&fresh.ino===owned.ino&&fresh.mode===owned.mode&&fresh.nlink<=1n,'artwork_stage_file_ownership_changed');
    assert.equal(directory(parent),before,'artwork_stage_directory_changed');guard();
}
function checkedJournal(root:string,id:string,expected:S3ArtworkOperationEvidence){
    const actual=readS3VersionedManagementJournal(root,id);
    assert.ok(actual.status==='available'&&actual.version===2,'artwork_stage_journal_unverified');
    assert.deepEqual(actual.journal,expected,'artwork_stage_journal_changed');return actual;
}
// Independently hash the actual entire folder, including the stage. The
// exact planned subtree must be the only addition, no unknown or missing
// image/manifest. Keep the original content digest and directory identity.
function verifyStage(root:string,folder:string,original:S3ManagementInventory,intent:S3ArtworkPublicationIntent,
    expected:S3ArtworkOperationEvidence,stageIdentity:string,signal?:AbortSignal):S3ManagementInventory{
    const {stage,destination}=s3ArtworkPublicationNames(intent);
    absent(folder,destination);assert.equal(directory(path.join(folder,stage)),stageIdentity,'artwork_stage_directory_changed');
    const actual=captureS3RecordingManagementInventory(root,folder,signal);
    assert.equal(actual.directoryIdentity,original.directoryIdentity,'artwork_stage_recording_changed');
    const stageEntries=actual.entries.filter(e=>e.path===stage||e.path.startsWith(stage+'/'));
    const planned=[{path:stage,kind:'directory'},...expected.plan.entries.map(e=>({path:stage+'/'+e.name,kind:'file',bytes:e.bytes,sha256:e.sha256}))];
    assert.deepEqual(stageEntries,planned,'artwork_stage_output_changed');
    assert.deepEqual(actual.entries.filter(e=>e.path!==stage&&!e.path.startsWith(stage+'/')),original.entries,'artwork_stage_original_content_changed');
    assert.equal(directory(path.join(folder,stage)),stageIdentity,'artwork_stage_directory_changed');return actual;
}
export type S3StagedArtworkPublication=Readonly<{
    operationId:string;journal:S3ArtworkOperationEvidence;revision:string;
    stagedInventory:S3ManagementInventory;
}>;
export function stageS3PreparedArtworkOutput(root:string,lease:S3RecordingManagementLease,prepared:S3PreparedArtworkOutput,
    settingsFile:string,signal?:AbortSignal,onIntentStarting?:()=>void,progress?:S3ManagementProgressSink):S3StagedArtworkPublication{
    assert.ok(path.isAbsolute(root)&&path.isAbsolute(settingsFile),'artwork_stage_absolute_paths_required');root=path.resolve(root);
    assert.equal(lease.root,root,'artwork_stage_lease_root_mismatch');
    const owner=()=>{lease.verify();assert.ok(!signal?.aborted,'artwork_stage_cancelled');};owner();
    const id=lease.operationId,p=prepared.preview,original=prepared.inventory;
    assert.ok(p.status==='previewed'&&p.sessionId===prepared.identity.sessionId&&isS3ManagementFolderName(p.folderName),'artwork_stage_identity_required');
    assert.equal(original.contentSha256,p.inventorySha256);assert.equal(original.revision,p.inventoryRevision);
    assert.equal(prepared.identity.telemetry.filename,p.recordingFilename);assert.equal(prepared.identity.telemetry.sha256,p.telemetrySha256);
    const folder=path.join(root,p.folderName),identity=prepared.identity;
    const assertSettings=()=>{const current=loadS3LibrarySettings(settingsFile);assert.ok(current.status==='ready'&&current.revision===p.settingsRevision,'artwork_stage_settings_changed');};
    const assertIdentity=()=>{assert.equal(directory(folder),original.directoryIdentity,'artwork_stage_recording_changed');
        const bound=readS3RecordingSessionIdentity(folder);assert.ok(bound.status==='available','artwork_stage_identity_missing');assert.deepEqual(bound.identity,identity,'artwork_stage_identity_changed');};
    assert.ok(exact(root,p.folderName));assertIdentity();assertSettings();
    const planBytes=Buffer.from(prepared.planBytes),plan=parseS3ArtworkPublicationPlan(planBytes,id);assert.deepEqual(plan,prepared.plan);
    assert.deepEqual([plan.observedTracks,plan.capturedPreserved,plan.candidateTracks,plan.unavailableTracks],
        [p.observedTracks,p.capturedPreserved,p.candidateTracks,p.unavailableTracks],'artwork_stage_preview_coverage_changed');
    assert.equal(prepared.files.size,plan.entries.length,'artwork_stage_output_count_changed');
    const files=new Map<string,Buffer>();for(const entry of plan.entries){
        const data=prepared.files.get(entry.name);assert.ok(Buffer.isBuffer(data)&&data.length===entry.bytes&&hash(data)===entry.sha256,'artwork_stage_output_bytes_changed');
        files.set(entry.name,Buffer.from(data));
    }
    assertS3RecordingManagementInventoryCurrent(root,folder,original,signal);
    assert.ok(!original.entries.some(e=>/^sync\.(?:replace\.lock|pending-.*\.tmp)$/i.test(e.path)),'artwork_stage_calibration_unresolved');
    const tele=original.entries.find(e=>e.path===identity.telemetry.filename),meta=original.entries.find(e=>e.path===p.recordingFilename.replace(/\.jsonl$/,'.metadata.json'));
    assert.ok(tele?.kind==='file'&&tele.sha256===identity.telemetry.sha256&&tele.bytes===identity.telemetry.bytes&&meta?.kind==='file'&&meta.sha256===p.metadataSha256,'artwork_stage_source_binding_changed');
    const header=()=>({format:'StageS3-recording-management-journal',version:2,operationId:id,recordedUtc:new Date().toISOString(),kind:'artwork_publication'});
    const intentBytes=encode({...header(),phase:'intent',folderName:p.folderName,directoryIdentity:original.directoryIdentity,identity,
        inventorySha256:original.contentSha256,inventoryRevision:original.revision,assessmentRevision:p.assessmentRevision,previewRevision:p.previewRevision,
        metadataSha256:p.metadataSha256,telemetrySha256:p.telemetrySha256,settingsRevision:p.settingsRevision,manifestSha256:hash(files.get('manifest.json')!),
        planSha256:hash(planBytes),planBytes:planBytes.length});
    const records=new Map<string,Buffer>([['plan.json',planBytes],['intent.json',intentBytes]]),intentEvidence=parseS3ArtworkOperationEvidence(id,records);
    const intent=intentEvidence.intent,{stage,destination}=s3ArtworkPublicationNames(intent),stagePath=path.join(folder,stage);
    absent(folder,stage);absent(folder,destination);absent(root,S3_MANAGEMENT_JOURNAL_DIRECTORY);
    const originalGuard=createS3RecordingManagementStageGuard(root,folder,original,id,signal);
    const beforeStage=()=>{owner();assertIdentity();assertSettings();absent(folder,stage);absent(folder,destination);
        assertS3RecordingManagementInventoryCurrent(root,folder,original,signal);owner();};
    beforeStage();const journalParent=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY);
    // Caller tracks the first potentially uncertain write, not its result.
    onIntentStarting?.();owner();fs.mkdirSync(journalParent);
    const journalParentId=directory(journalParent);beforeStage();absent(journalParent,id);owner();
    const journalDir=path.join(journalParent,id);fs.mkdirSync(journalDir);const journalDirId=directory(journalDir);
    const journalGuard=()=>{owner();assert.equal(directory(journalParent),journalParentId);assert.equal(directory(journalDir),journalDirId);};
    const prepareGuard=()=>{beforeStage();journalGuard();};
    writeNew(path.join(journalDir,'plan.json'),planBytes,S3_ARTWORK_OPERATION_PLAN_MAX_BYTES,prepareGuard);
    writeNew(path.join(journalDir,'intent.json'),intentBytes,S3_ARTWORK_OPERATION_RECORD_MAX_BYTES,prepareGuard);
    const initial=checkedJournal(root,id,intentEvidence);
    const checkPrepared=()=>{journalGuard();assert.equal(checkedJournal(root,id,intentEvidence).revision,initial.revision,'artwork_stage_journal_revision_changed');};
    beforeStage();checkPrepared();owner();fs.mkdirSync(stagePath);const stageId=directory(stagePath);
    const stageGuard=()=>{checkPrepared();assertIdentity();absent(folder,destination);assert.equal(directory(stagePath),stageId,'artwork_stage_directory_changed');
        originalGuard();owner();};
    // Manifest is written last. No catch cleanup even when a write fails.
    const writes=new S3ManagementCounter(progress,'write_artwork',plan.entries.length);
    for(const e of plan.entries.filter(e=>e.name!=='manifest.json')){
        writeNew(path.join(stagePath,e.name),files.get(e.name)!,e.bytes,stageGuard);writes.advance();
    }
    const manifestEntry=plan.entries.find(e=>e.name==='manifest.json')!;
    writeNew(path.join(stagePath,manifestEntry.name),files.get(manifestEntry.name)!,manifestEntry.bytes,stageGuard);writes.advance();
    managementStage(progress,'verify_staged_artwork');
    stageGuard();assertSettings();const stagedInventory=verifyStage(root,folder,original,intent,intentEvidence,stageId,signal);stageGuard();
    const stagedBytes=encode({...header(),phase:'staged',intentSha256:hash(intentBytes),planSha256:hash(planBytes),stageDirectoryIdentity:stageId});
    records.set('staged.json',stagedBytes);const stagedEvidence=parseS3ArtworkOperationEvidence(id,records);
    // The guard used for the marker must not expect the pre-marker revision
    // after the marker is written. Verify that transition independently.
    stageGuard();assertS3RecordingManagementInventoryCurrent(root,folder,stagedInventory,signal);assertSettings();
    const markerGuard=()=>{journalGuard();assertIdentity();originalGuard();absent(folder,destination);
        assert.equal(directory(stagePath),stageId,'artwork_stage_directory_changed');assertS3RecordingManagementInventoryCurrent(root,folder,stagedInventory,signal);owner();};
    writeNew(path.join(journalDir,'staged.json'),stagedBytes,S3_ARTWORK_OPERATION_RECORD_MAX_BYTES,markerGuard);
    const verified=checkedJournal(root,id,stagedEvidence);markerGuard();assertSettings();
    return Object.freeze({operationId:id,journal:verified.journal,revision:verified.revision,stagedInventory});
}

// R7E2B3A: verify the exact original inventory and planned output by content,
// independently of the source library backups. This helper cannot settle an
// operation by itself; the owner also checks journal, revisions and location.
export function assertS3ArtworkPublicationTree(actual:S3ManagementInventory,evidence:S3ArtworkOperationEvidence,
    location:'stage'|'destination'):void{
    const {intent,plan}=evidence,{stage,destination}=s3ArtworkPublicationNames(intent);
    const name=location==='stage'?stage:destination,other=location==='stage'?destination:stage;
    assert.equal(actual.directoryIdentity,intent.directoryIdentity,'artwork_publish_recording_changed');
    const belongs=(p:string)=>p===name||p.startsWith(name+'/');
    assert.ok(!actual.entries.some(e=>key(e.path.split('/')[0])===key(other)),'artwork_publish_ambiguous_location');
    const planned=[{path:name,kind:'directory'},...plan.entries.map(e=>({path:name+'/'+e.name,kind:'file',bytes:e.bytes,sha256:e.sha256}))];
    assert.deepEqual(actual.entries.filter(e=>belongs(e.path)),planned,'artwork_publish_output_changed');
    const original=actual.entries.filter(e=>!belongs(e.path));
    if(hash(JSON.stringify([actual.format,actual.version,original]))!==intent.inventorySha256)console.warn('R7F2 advisory: artwork historical inventory differs; verifying source bindings and exact planned output.');
    assert.ok(!original.some(e=>/^sync\.(?:replace\.lock|pending-.*\.tmp)$/i.test(e.path)),'artwork_publish_calibration_unresolved');
    const telemetry=original.find(e=>e.path===intent.identity.telemetry.filename),meta=original.find(e=>e.path===intent.identity.telemetry.filename.replace(/\.jsonl$/,'.metadata.json'));
    assert.ok(telemetry?.kind==='file'&&telemetry.bytes===intent.identity.telemetry.bytes&&telemetry.sha256===intent.telemetrySha256&&
        meta?.kind==='file'&&meta.sha256===intent.metadataSha256,'artwork_publish_source_binding_changed');
}
export type S3SettledArtworkPublication=Readonly<{
    operationId:string;journal:S3ArtworkOperationEvidence;revision:string;publishedInventory:S3ManagementInventory;
}>;
// Only a still-held lease from the SAME protected operation may publish.
// Windows is the qualified target (POSIX may replace an empty directory).
// A failure after attempt persistence is uncertain: no retry or rollback.
// The caller MUST retain the lease and archive the verified settlement before
// root evidence cleanup. No dashboard admission or lease release here.
export function publishS3StagedArtwork(root:string,lease:S3RecordingManagementLease,staged:S3StagedArtworkPublication,
    settingsFile:string,signal?:AbortSignal):S3SettledArtworkPublication{
    assert.equal(process.platform,'win32','artwork_publish_requires_windows');
    return publish(root,lease,staged,settingsFile,signal);
}
function publish(root:string,lease:S3RecordingManagementLease,staged:S3StagedArtworkPublication,
    settingsFile:string,signal?:AbortSignal):S3SettledArtworkPublication{
    assert.ok(path.isAbsolute(root)&&path.isAbsolute(settingsFile),'artwork_publish_absolute_paths_required');root=path.resolve(root);
    assert.equal(lease.root,root,'artwork_publish_lease_root_mismatch');
    const owner=()=>{lease.verify();assert.ok(!signal?.aborted,'artwork_publish_cancelled');};owner();
    const id=lease.operationId,initial=staged.journal,intent=initial.intent;
    assert.ok(id===staged.operationId&&id===intent.operationId&&initial.status==='staged'&&initial.staged&&!initial.attempt&&!initial.settlement,'artwork_publish_staging_required');
    const journalParent=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),journalDir=path.join(journalParent,id);
    const parentId=directory(journalParent),journalId=directory(journalDir);
    const journalGuard=()=>{owner();assert.equal(directory(journalParent),parentId);assert.equal(directory(journalDir),journalId);
        assert.deepEqual(names(journalParent),[id],'artwork_publish_other_journal_present');};
    const expect=(e:S3ArtworkOperationEvidence,revision:string)=>{journalGuard();assert.equal(checkedJournal(root,id,e).revision,revision,'artwork_publish_journal_revision_changed');};
    expect(initial,staged.revision);
    const folder=path.join(root,intent.folderName),{stage,destination}=s3ArtworkPublicationNames(intent),source=path.join(folder,stage),target=path.join(folder,destination);
    const identityGuard=()=>{
        assert.ok(exact(root,intent.folderName),'artwork_publish_recording_missing');
        assert.equal(directory(folder),intent.directoryIdentity,'artwork_publish_recording_changed');
        const admitted=resolveS3RecordingSession(root,{sessionId:intent.identity.sessionId});
        assert.ok(admitted.status==='available'&&admitted.session.layout==='managed'&&admitted.session.folderName===intent.folderName&&
            admitted.session.fullPath===path.join(folder,intent.identity.telemetry.filename),'artwork_publish_identity_conflict');
        assert.deepEqual(admitted.session.identity,intent.identity,'artwork_publish_identity_changed');
    };
    const settingsGuard=()=>{const current=loadS3LibrarySettings(settingsFile);assert.ok(current.status==='ready'&&current.revision===intent.settingsRevision,'artwork_publish_settings_changed');};
    const stageIdentity=initial.staged.stageDirectoryIdentity;
    const stagedLocation=()=>{absent(folder,destination);assert.ok(exact(folder,stage),'artwork_publish_stage_missing');
        assert.equal(directory(source),stageIdentity,'artwork_publish_stage_identity_changed');};
    identityGuard();settingsGuard();stagedLocation();
    const before=captureS3RecordingManagementInventory(root,folder,signal);
    assert.deepEqual(before,staged.stagedInventory,'artwork_publish_staged_inventory_changed');assertS3ArtworkPublicationTree(before,initial,'stage');
    // Refuse incompatible prior history before mutation. Reused after move
    // with the verified published inventory in the archival checkpoint.
    createS3RecordingManagementArchiveGuard(root,folder,before,id,signal);
    const originalGuard=createS3RecordingManagementPublicationGuard(root,folder,before,id,destination,signal);
    const beforeMove=()=>{journalGuard();identityGuard();settingsGuard();stagedLocation();originalGuard();
        assertS3RecordingManagementInventoryCurrent(root,folder,before,signal);owner();};
    const header=()=>({format:'StageS3-recording-management-journal',version:2,operationId:id,recordedUtc:new Date().toISOString(),kind:'artwork_publication'});
    const intentBytes=encode(intent),stageBytes=encode(initial.staged),records=new Map<string,Buffer>([['plan.json',encode(initial.plan)],['intent.json',intentBytes],['staged.json',stageBytes]]);
    const attemptBytes=encode({...header(),phase:'attempt',intentSha256:hash(intentBytes),stagedSha256:hash(stageBytes)});
    records.set('attempt.json',attemptBytes);const attempted=parseS3ArtworkOperationEvidence(id,records);
    beforeMove();expect(initial,staged.revision);
    writeNew(path.join(journalDir,'attempt.json'),attemptBytes,S3_ARTWORK_OPERATION_RECORD_MAX_BYTES,beforeMove);
    const attemptRead=checkedJournal(root,id,attempted);beforeMove();expect(attempted,attemptRead.revision);owner();
    // Exactly one native create-only directory move on Windows. Never use
    // recursive copy, replacement, repeated rename or inferred success.
    fs.renameSync(source,target);
    const publishedLocation=()=>{absent(folder,stage);assert.ok(exact(folder,destination),'artwork_publish_destination_missing');
        assert.equal(directory(target),stageIdentity,'artwork_publish_destination_identity_changed');};
    journalGuard();identityGuard();publishedLocation();originalGuard();
    const published=captureS3RecordingManagementInventory(root,folder,signal);
    assertS3ArtworkPublicationTree(published,attempted,'destination');
    // Independently reopen through the existing production recovered artwork
    // reader, including image validation, metadata and telemetry binding.
    const receipt=readS3RecoveredArtwork(path.join(folder,intent.identity.telemetry.filename));
    assert.ok(receipt.status==='available'&&receipt.provenance==='RECOVERED_LOCAL_BACKUP_DISPLAY_ONLY'&&!receipt.timingAuthorized&&
        receipt.manifestSha256===intent.manifestSha256&&receipt.metadataSha256===intent.metadataSha256&&receipt.telemetrySha256===intent.telemetrySha256&&
        receipt.observedTracks===initial.plan.manifestObservedTracks&&receipt.savedTracks===initial.plan.candidateTracks&&
        receipt.unavailableTracks===initial.plan.unavailableTracks&&receipt.uniqueImages===initial.plan.entries.length-1&&
        receipt.imageBytes===initial.plan.entries.filter(e=>e.name!=='manifest.json').reduce((n,e)=>n+e.bytes,0),'artwork_publish_reader_verification_failed');
    const afterMove=()=>{journalGuard();identityGuard();publishedLocation();originalGuard();
        assertS3RecordingManagementInventoryCurrent(root,folder,published,signal);owner();};
    afterMove();expect(attempted,attemptRead.revision);
    const settlementBytes=encode({...header(),phase:'settlement',intentSha256:hash(intentBytes),stagedSha256:hash(stageBytes),attemptSha256:hash(attemptBytes),outcome:'completed'});
    records.set('settlement.json',settlementBytes);const settled=parseS3ArtworkOperationEvidence(id,records);
    writeNew(path.join(journalDir,'settlement.json'),settlementBytes,S3_ARTWORK_OPERATION_RECORD_MAX_BYTES,afterMove);
    const verified=checkedJournal(root,id,settled);afterMove();expect(settled,verified.revision);
    return Object.freeze({operationId:id,journal:verified.journal,revision:verified.revision,publishedInventory:published});
}
