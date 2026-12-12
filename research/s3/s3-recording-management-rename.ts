import * as assert from 'node:assert/strict';
import type { S3ManagementProgressSink } from './s3-management-progress';
import { managementStage } from './s3-management-progress';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isS3ManagementFolderName, acquireS3RecordingManagementLease, S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import type { S3RecordingManagementLease } from './s3-recording-management-lease';
import { resolveS3RecordingSession } from './s3-recording-session-resolver';
import { establishS3RecordingSessionIdentity } from './s3-recording-session-identity';
import { captureS3RecordingManagementInventory, assertS3RecordingManagementInventoryCurrent,
    createS3RecordingManagementArchiveGuard } from './s3-recording-management-inventory';
import { prepareS3RenameJournal, markS3RenameAttempt, settleS3RenameJournal, archiveS3SettledManagementJournal,
    cleanupS3ArchivedManagementJournal, readS3ArchivedManagementJournal, readS3ManagementJournal, S3_MANAGEMENT_JOURNAL_DIRECTORY } from './s3-recording-management-journal';

// Internal worker-side operation. Requires an already-owned root lease with
// a real lifecycle barrier; no HTTP/CLI writer or automatic identity creation.
// No rollback, retry, guessed settlement or implicit release on error.
export type S3ManagedRecordingRename = Readonly<{operationId:string;sessionId:string;sourceFolder:string;
    destinationFolder:string;inventorySha256:string;historySha256:string}>;
const ROOT_LIMIT=32768;
const key=(name:string):string=>name.normalize('NFC').toLowerCase();
function names(root:string):string[]{
    const result:string[]=[],d=fs.opendirSync(root);
    try{for(let e=d.readSync();e!==null;e=d.readSync()){assert.ok(result.length<ROOT_LIMIT,'rename_root_entry_limit');result.push(e.name);}}
    finally{d.closeSync();}return result;
}
function requireLocation(root:string,present:string,absent:string):void{
    const all=names(root);
    assert.deepEqual(all.filter(n=>key(n)===key(present)),[present],'rename_source_missing_or_ambiguous');
    assert.equal(all.filter(n=>key(n)===key(absent)).length,0,'rename_destination_exists');
}
function execute(root:string,lease:S3RecordingManagementLease,sessionId:string,destinationFolder:string,
    mutate:(source:string,destination:string)=>void,signal?:AbortSignal,onIntentStarting?:()=>void,progress?:S3ManagementProgressSink):S3ManagedRecordingRename {
    assert.ok(path.isAbsolute(root),'rename_absolute_root_required');root=path.resolve(root);
    assert.equal(root,lease.root,'management_lease_root_mismatch');
    const guard=()=>{lease.verify();assert.ok(!signal?.aborted,'rename_cancelled');};
    // Reserve Archive for new mutations without changing the historical
    // V1-V3 folder-name parser or preventing a conflicting old recording
    // from being renamed away from that namespace.
    guard();assert.ok(isS3ManagementFolderName(destinationFolder)&&key(destinationFolder)!=='archive','rename_invalid_destination');
    assert.ok(!names(root).some(n=>key(n)===key(S3_MANAGEMENT_JOURNAL_DIRECTORY)),'rename_prior_journal_unresolved');
    const resolved=resolveS3RecordingSession(root,{sessionId});
    assert.ok(resolved.status==='available'&&resolved.session.layout==='managed'&&resolved.session.identity&&resolved.session.folderName,'rename_managed_session_required');
    const {identity,folderName:sourceFolder}=resolved.session;
    assert.ok(isS3ManagementFolderName(sourceFolder)&&key(sourceFolder)!==key(destinationFolder),'rename_invalid_or_unchanged_name');
    const source=path.join(root,sourceFolder),destination=path.join(root,destinationFolder);
    const assertBinding=(folder:string):void=>{
        const current=resolveS3RecordingSession(root,{sessionId});
        assert.ok(current.status==='available'&&current.session.layout==='managed','rename_identity_conflict');
        assert.equal(current.session.fullPath,path.join(folder,identity.telemetry.filename),'rename_binding_location_changed');
        assert.deepEqual(current.session.identity,identity,'rename_identity_changed');
    };
    requireLocation(root,sourceFolder,destinationFolder);guard();
    const original=captureS3RecordingManagementInventory(root,source,signal,'identity');
    const telemetry=original.entries.find(e=>e.path===identity.telemetry.filename);
    assert.ok(telemetry?.kind==='file'&&telemetry.bytes===identity.telemetry.bytes&&telemetry.sha256===identity.telemetry.sha256,'rename_identity_verification_failed: telemetry mismatch');
    assert.ok(!original.entries.some(e=>/^sync\.(?:replace\.lock|pending-.*\.tmp)$/i.test(e.path)),'rename_calibration_operation_unresolved');
    // Refuse incompatible preexisting history before the rename attempt.
    createS3RecordingManagementArchiveGuard(root,source,original,lease.operationId,signal);
    const assertSource=()=>{guard();requireLocation(root,sourceFolder,destinationFolder);assertBinding(source);
        assertS3RecordingManagementInventoryCurrent(root,source,original,signal);guard();};
    assertSource();
    // From this point any journal creation/write outcome may be uncertain.
    onIntentStarting?.();
    const prepared=prepareS3RenameJournal(root,lease,sourceFolder,destinationFolder,identity,original.contentSha256);
    assert.equal(prepared.intent.sourceDirectoryIdentity,original.directoryIdentity,'rename_directory_identity_changed');
    assertSource();
    const attempted=markS3RenameAttempt(root,lease,prepared.revision);
    assertSource();
    const confirmed=readS3ManagementJournal(root,lease.operationId);
    assert.ok(confirmed.status==='attempted'&&confirmed.evidence?.revision===attempted.revision,'rename_attempt_journal_changed');
    guard();
    // Exactly one mutation attempt. Any exception, including one after a
    // successful NAS move, propagates and retains the lease and journal.
    managementStage(progress,'move_recording');
    mutate(source,destination);
    managementStage(progress,'verify_recording_move');
    guard();requireLocation(root,destinationFolder,sourceFolder);assertBinding(destination);
    const moved=captureS3RecordingManagementInventory(root,destination,signal,'identity');
    assert.equal(moved.directoryIdentity,original.directoryIdentity,'rename_physical_directory_changed');
    assert.equal(moved.contentSha256,original.contentSha256,'rename_content_changed');
    const assertMoved=()=>{guard();requireLocation(root,destinationFolder,sourceFolder);assertBinding(destination);guard();};
    const assertUnarchived=()=>{assertMoved();assertS3RecordingManagementInventoryCurrent(root,destination,moved,signal);};
    assertUnarchived();
    const settled=settleS3RenameJournal(root,lease,attempted.revision,'completed',assertUnarchived);
    // History creation changes the original full-tree revision. Only the
    // exact new UUID subtree and parent directory metadata are exempted.
    const originalGuard=createS3RecordingManagementArchiveGuard(root,destination,moved,lease.operationId,signal);
    const assertOutcome=()=>{assertMoved();originalGuard();guard();};
    managementStage(progress,'archive_history');
    const archived=archiveS3SettledManagementJournal(root,lease,settled.revision,assertOutcome);
    assert.equal(archived.contentSha256,settled.contentSha256);
    cleanupS3ArchivedManagementJournal(root,lease,destinationFolder,archived.contentSha256,assertOutcome);
    lease.release(()=>{
        assertOutcome();const reopened=readS3ArchivedManagementJournal(destination,lease.operationId);
        assert.ok(reopened.status==='settled'&&reopened.evidence?.contentSha256===archived.contentSha256,'rename_archive_unverified');
        assert.ok(!names(root).some(n=>key(n)===key(S3_MANAGEMENT_JOURNAL_DIRECTORY)),'rename_journal_cleanup_unresolved');
    });
    return Object.freeze({operationId:lease.operationId,sessionId,sourceFolder,destinationFolder,
        inventorySha256:original.contentSha256,historySha256:archived.contentSha256});
}
// Windows is the qualified target: directory rename to an existing directory
// must fail. POSIX rename can replace an empty directory; do not expose this
// native mutation there. Root lease excludes cooperating writers only.
export function renameS3ManagedRecording(root:string,lease:S3RecordingManagementLease,sessionId:string,
    destinationFolder:string,signal?:AbortSignal):S3ManagedRecordingRename {
    assert.equal(process.platform,'win32','rename_requires_windows');
    return execute(root,lease,sessionId,destinationFolder,(a,b)=>fs.renameSync(a,b),signal);
}

// Worker-only orchestration for an already authorized, drained dashboard.
// Predictable validation refusals before ANY intent publication may release
// our own verified lease. Once publication starts, preserve all evidence.
export function renameS3ManagedRecordingUnderDashboardLease(root:string,sessionId:string,destinationFolder:string,
    assertExclusive:()=>void,progress?:S3ManagementProgressSink):S3ManagedRecordingRename {
    managementStage(progress,'prepare_rename');
    assert.equal(process.platform,'win32','rename_requires_windows');
    assert.ok(path.isAbsolute(root)&&typeof assertExclusive==='function','management_owner_required');
    root=path.resolve(root);
    assertExclusive();
    assert.ok(!names(root).some(n=>key(n)===key(S3_MANAGEMENT_JOURNAL_DIRECTORY)),'rename_prior_journal_unresolved');
    const lease=acquireS3RecordingManagementLease(root,assertExclusive);
    let intentStarting=false;
    try {
        return execute(root,lease,sessionId,destinationFolder,(a,b)=>fs.renameSync(a,b),undefined,()=>{intentStarting=true;},progress);
    } catch(error) {
        if(!intentStarting) {
            // No mutation path was entered. Verify exclusivity, lock identity
            // and absence of ANY journal before removing only our own lock.
            // A failed proof leaves the lock intact; do not retry cleanup.
            lease.release(()=>{
                assertExclusive();
                assert.ok(!names(root).some(n=>key(n)===key(S3_MANAGEMENT_JOURNAL_DIRECTORY)),'rename_prior_journal_unresolved');
            });
        }
        throw error;
    }
}

// Disposable synthetic fixtures only; no CLI accepts a real recording path.
function selfTest():void{
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7d3b2-rename-')),root=fs.realpathSync(temp);
    const name='StageS3-2001-02-03T04-05-06-007Z-ab0001',target='Saturday Night Mix';
    const data=Buffer.from([{kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
        {kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'2000000000'}].map(e=>JSON.stringify(e)).join('\n')+'\n');
    function fixture(label:string){
        const r=path.join(root,label);fs.mkdirSync(r);const s=path.join(r,name),d=path.join(r,target);fs.mkdirSync(s);
        const file=path.join(s,name+'.jsonl');fs.writeFileSync(file,data);fs.writeFileSync(path.join(s,'Mix.flac'),'audio evidence');
        fs.writeFileSync(path.join(s,'sync.json'),'calibration evidence');fs.mkdirSync(path.join(s,'Artwork'));
        fs.writeFileSync(path.join(s,'Artwork','cover.jpg'),'art');fs.mkdirSync(path.join(s,'Empty'));
        const identity=establishS3RecordingSessionIdentity(r,file,()=>{});
        const lease=acquireS3RecordingManagementLease(r,()=>{});
        const run=(mutation?:(a:string,b:string)=>void)=>mutation||process.platform!=='win32'?
            execute(r,lease,identity.sessionId,target,mutation??((a,b)=>fs.renameSync(a,b))):renameS3ManagedRecording(r,lease,identity.sessionId,target);
        return {r,s,d,identity,lease,run,journal:path.join(r,S3_MANAGEMENT_JOURNAL_DIRECTORY,lease.operationId),lock:path.join(r,S3_MANAGEMENT_LOCK_FILENAME)};
    }
    try{
        const ok=fixture('success');const original=captureS3RecordingManagementInventory(ok.r,ok.s,undefined,'identity');const result=ok.run();
        assert.equal(result.inventorySha256,original.contentSha256);assert.ok(!fs.existsSync(ok.s));
        assert.deepEqual(fs.readFileSync(path.join(ok.d,name+'.jsonl')),data);assert.equal(fs.readFileSync(path.join(ok.d,'Mix.flac'),'utf8'),'audio evidence');
        assert.equal(fs.readFileSync(path.join(ok.d,'sync.json'),'utf8'),'calibration evidence');assert.ok(fs.existsSync(path.join(ok.d,'Empty')));
        assert.equal(readS3ArchivedManagementJournal(ok.d,result.operationId).evidence?.contentSha256,result.historySha256);
        assert.ok(!fs.existsSync(ok.lock)&&!fs.existsSync(path.dirname(ok.journal)));
        // A subsequent rename includes existing portable history in its original inventory.
        const again=acquireS3RecordingManagementLease(ok.r,()=>{}),second='Friday Set';
        const next=execute(ok.r,again,ok.identity.sessionId,second,(a,b)=>fs.renameSync(a,b));
        const final=path.join(ok.r,second);assert.equal(readS3ArchivedManagementJournal(final,result.operationId).status,'settled');
        assert.equal(readS3ArchivedManagementJournal(final,next.operationId).status,'settled');
        console.log('R7D3B2 protected rename, exact original inventory, portable history, subsequent rename and cleanup: PASS');
        const collision=fixture('collision');fs.mkdirSync(collision.d);fs.writeFileSync(path.join(collision.d,'foreign'),'foreign');
        let calls=0;assert.throws(()=>collision.run(()=>{calls++;}),/destination_exists/);assert.equal(calls,0);
        assert.equal(fs.readFileSync(path.join(collision.d,'foreign'),'utf8'),'foreign');assert.ok(!fs.existsSync(collision.journal));
        const changed=fixture('changed');fs.writeFileSync(path.join(changed.s,name+'.jsonl'),data.toString().replace('2000000000','3000000000'));
        assert.throws(()=>changed.run(),/identity_verification_failed/);assert.ok(!fs.existsSync(changed.d));
        const duplicate=fixture('duplicate');fs.cpSync(duplicate.s,path.join(duplicate.r,'Copy'),{recursive:true});
        assert.throws(()=>duplicate.run(),/managed_session_required/);assert.ok(!fs.existsSync(duplicate.d));
        const pending=fixture('pending');fs.writeFileSync(path.join(pending.s,'sync.replace.lock'),'pending');
        assert.throws(()=>pending.run(),/calibration_operation_unresolved/);assert.ok(!fs.existsSync(pending.journal));
        console.log('R7D3B2 destination, changed telemetry, duplicate identity and pending calibration refusal: PASS');
        const before=fixture('before');calls=0;assert.throws(()=>before.run(()=>{calls++;throw Error('injected_before_move');}),/injected_before_move/);
        assert.equal(calls,1);assert.ok(fs.existsSync(before.s)&&!fs.existsSync(before.d)&&fs.existsSync(before.lock));
        assert.ok(fs.existsSync(path.join(before.journal,'attempt.json'))&&!fs.existsSync(path.join(before.journal,'settlement.json')));
        const after=fixture('after');calls=0;assert.throws(()=>after.run((a,b)=>{calls++;fs.renameSync(a,b);throw Error('injected_after_move');}),/injected_after_move/);
        assert.equal(calls,1);assert.ok(!fs.existsSync(after.s)&&fs.existsSync(after.d)&&fs.existsSync(after.lock));
        assert.ok(fs.existsSync(path.join(after.journal,'attempt.json'))&&!fs.existsSync(path.join(after.journal,'settlement.json')));
        const changedAudio=fixture('unrelated-audio');changedAudio.run((a,b)=>{fs.renameSync(a,b);fs.writeFileSync(path.join(b,'Mix.flac'),'changed');});
        assert.equal(fs.readFileSync(path.join(changedAudio.d,'Mix.flac'),'utf8'),'changed');assert.ok(!fs.existsSync(changedAudio.lock));
        const corrupt=fixture('corrupt');assert.throws(()=>corrupt.run((a,b)=>{fs.renameSync(a,b);fs.writeFileSync(path.join(b,name+'.jsonl'),data.toString().replace('2000000000','3000000000'));}),/rename_content_changed|identity_verification_failed|rename_.*binding/);
        assert.ok(fs.existsSync(corrupt.lock)&&!fs.existsSync(path.join(corrupt.journal,'settlement.json')));
        console.log('R7D3B2 single mutation, ambiguous before/after move and post-move content change preserve recovery evidence: PASS');
        const projection=fixture('archive-guard'),history=path.join(projection.s,'Repair History');
        fs.mkdirSync(history);fs.mkdirSync(path.join(history,'Earlier'));fs.writeFileSync(path.join(history,'Earlier','old.json'),'old history');
        const baseline=captureS3RecordingManagementInventory(projection.r,projection.s,undefined,'identity');
        const verifyOriginal=createS3RecordingManagementArchiveGuard(projection.r,projection.s,baseline,projection.lease.operationId);
        const operation=path.join(history,projection.lease.operationId);fs.mkdirSync(operation);fs.writeFileSync(path.join(operation,'intent.json'),'new history');
        verifyOriginal();fs.writeFileSync(path.join(history,'foreign.json'),'unexpected');assert.throws(verifyOriginal,/inventory_original_tree_changed/);
        fs.unlinkSync(path.join(history,'foreign.json'));verifyOriginal();
        fs.writeFileSync(path.join(history,'Earlier','old.json'),'altered previous history');assert.throws(verifyOriginal,/inventory_original_tree_changed/);
        const added=fixture('new-history-guard'),initial=captureS3RecordingManagementInventory(added.r,added.s,undefined,'identity');
        const verifyAdded=createS3RecordingManagementArchiveGuard(added.r,added.s,initial,added.lease.operationId);
        const newHistory=path.join(added.s,'Repair History');fs.mkdirSync(newHistory);verifyAdded();
        fs.mkdirSync(path.join(newHistory,added.lease.operationId));verifyAdded();
        fs.writeFileSync(path.join(added.s,'Mix.flac'),'changed original audio');verifyAdded();
        console.log('R7D3B2 archive guard admits only the current operation history and ignores unrelated audio while preserving relevant journal guards: PASS');
        console.log('Stage S3-R7D3B2 protected recording rename: PASS (hardware NONE)');
    }finally{fs.rmSync(temp,{recursive:true,force:true});}
}
if(require.main===module){try{assert.equal(process.argv.length,2);selfTest();}catch(error){console.error('Stage S3-R7D3B2 FAILED:',error);process.exitCode=1;}}
