import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';
import { acquireS3RecordingManagementLease,S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import { establishS3RecordingSessionIdentity } from './s3-recording-session-identity';
import { captureS3RecordingManagementInventory } from './s3-recording-management-inventory';
import { S3_MANAGEMENT_HISTORY_DIRECTORY,S3_MANAGEMENT_JOURNAL_DIRECTORY } from './s3-recording-management-journal';
import { encodeS3ArtworkOperationRecord as encode,hashS3ArtworkOperationRecord as hash,
    parseS3ArtworkOperationEvidence,s3ArtworkRetainedOutputName } from './s3-recording-artwork-operation-contract';
import { inspectS3InterruptedArtworkPublication } from './s3-recording-artwork-publication-recovery-inspection';
import { recoverS3InterruptedArtworkPublication } from './s3-recording-artwork-publication-archive';
import { readS3VersionedArchivedManagementJournal } from './s3-recording-operation-journal';
import { readS3RecoveredArtwork } from './s3-recording-recovered-artwork-store';
import { readS3PortableRepairHistory } from './s3-portable-repair-history';

// Disposable exact-plan fixtures; no actual library acquisition or hardware.
// The previous writer is not running. The recovery callback is synthetic and
// is not an example of real desktop ownership establishment.
const NAME='StageS3-2001-02-03T04-05-06-007Z-ab0001';
const TELEMETRY=Buffer.from([{kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
    {kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'2000000000'}].map(x=>JSON.stringify(x)).join('\n')+'\n');
type Mode='prepared'|'staged'|'attempted'|'settled'|'marker_interrupted'|'archive_interrupted'|'move_interrupted'|'cleanup_interrupted'|'collision'|'corrupt_retained';
function fixture(mode:Mode):void{
    const scratch=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7e2b4b2-'))),root=path.join(scratch,'Recordings'),folder=path.join(root,NAME);
    fs.mkdirSync(folder,{recursive:true});
    const recording=path.join(folder,NAME+'.jsonl'),metadata=Buffer.from('synthetic metadata evidence'),audio=Buffer.from('original audio evidence');
    const meta=path.join(folder,NAME+'.metadata.json');
    try{
        fs.writeFileSync(recording,TELEMETRY);fs.writeFileSync(meta,metadata);fs.writeFileSync(path.join(folder,'Mix.flac'),audio);
        const identity=establishS3RecordingSessionIdentity(root,recording,()=>{});
        const history=path.join(folder,S3_MANAGEMENT_HISTORY_DIRECTORY),prior=path.join(history,randomUUID());
        // Exercise both a new history parent and an existing independent history.
        const priorExists=mode!=='prepared'&&mode!=='marker_interrupted';
        if(priorExists){fs.mkdirSync(prior,{recursive:true});fs.writeFileSync(path.join(prior,'original.txt'),'prior history');}
        const original=captureS3RecordingManagementInventory(root,folder),lease=acquireS3RecordingManagementLease(root,()=>{}),id=lease.operationId;
        const temp=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY,id),archive=path.join(history,id),stage=path.join(folder,'.s3-artwork-stage-'+id);
        const retained=path.join(history,s3ArtworkRetainedOutputName(id)),destination=path.join(folder,NAME+'.recovered-artwork');
        const image=Buffer.from('synthetic staged image bytes'),imageName='recovered-'+randomUUID()+'-1-'+hash(image)+'.jpg';
        const manifest=Buffer.from('synthetic already planned manifest bytes\n');
        const output=new Map<string,Buffer>([['manifest.json',manifest],[imageName,image]]);
        const plan={format:'StageS3-artwork-publication-plan',version:1,operationId:id,observedTracks:2,capturedPreserved:1,candidateTracks:1,unavailableTracks:0,manifestObservedTracks:1,
            entries:[...output].map(([name,bytes])=>({name,bytes:bytes.length,sha256:hash(bytes)}))};
        const pb=encode(plan),head={format:'StageS3-recording-management-journal',version:2,operationId:id,recordedUtc:new Date().toISOString(),kind:'artwork_publication'};
        const intent={...head,phase:'intent',folderName:NAME,directoryIdentity:original.directoryIdentity,identity,
            inventorySha256:original.contentSha256,inventoryRevision:original.revision,assessmentRevision:'a'.repeat(64),previewRevision:'b'.repeat(64),
            metadataSha256:hash(metadata),telemetrySha256:identity.telemetry.sha256,settingsRevision:'c'.repeat(64),manifestSha256:hash(manifest),planSha256:hash(pb),planBytes:pb.length};
        const ib=encode(intent),records=new Map<string,Buffer>([['plan.json',pb],['intent.json',ib]]);
        fs.mkdirSync(stage);for(const [name,bytes] of output)fs.writeFileSync(path.join(stage,name),bytes);
        const stageId=captureS3RecordingManagementInventory(folder,stage,undefined,'full').directoryIdentity;
        const sb=encode({...head,phase:'staged',intentSha256:hash(ib),planSha256:hash(pb),stageDirectoryIdentity:stageId});
        const ab=encode({...head,phase:'attempt',intentSha256:hash(ib),stagedSha256:hash(sb)});
        const attempted=['attempted','settled','move_interrupted','cleanup_interrupted','corrupt_retained'].includes(mode);
        if(mode!=='prepared'&&mode!=='marker_interrupted')records.set('staged.json',sb);
        if(attempted)records.set('attempt.json',ab);
        const outcome=attempted?'not_published':'not_attempted';
        if(mode==='settled')records.set('settlement.json',encode({...head,phase:'settlement',intentSha256:hash(ib),stagedSha256:hash(sb),attemptSha256:hash(ab),outcome}));
        parseS3ArtworkOperationEvidence(id,records);
        fs.mkdirSync(temp,{recursive:true});for(const [name,bytes] of records)fs.writeFileSync(path.join(temp,name),bytes);
        const inspect=()=>{const report=inspectS3InterruptedArtworkPublication(root);assert.ok(report.status==='classified',JSON.stringify(report));return report;};
        const accepted=inspect();assert.equal(accepted.outputLocation,'stage');assert.equal(accepted.outcome,outcome);
        assert.throws(()=>recoverS3InterruptedArtworkPublication(root,accepted,()=>{}),/stage_disposition_required/);
        assert.throws(()=>recoverS3InterruptedArtworkPublication(root,accepted,()=>{throw Error('exclusive recovery denied');},undefined,'retain_unpublished'),/exclusive recovery denied/);
        assert.deepEqual(inspect(),accepted);
        if(process.platform!=='win32'){
            assert.throws(()=>recoverS3InterruptedArtworkPublication(root,accepted,()=>{},undefined,'retain_unpublished'),/requires_windows/);
            assert.deepEqual(inspect(),accepted);return;
        }
        if(mode==='collision'){
            fs.mkdirSync(retained);fs.writeFileSync(path.join(retained,'foreign.txt'),'preserve');
            assert.equal(inspectS3InterruptedArtworkPublication(root).status,'unresolved');
            assert.throws(()=>recoverS3InterruptedArtworkPublication(root,accepted,()=>{},undefined,'retain_unpublished'));
            assert.equal(fs.readFileSync(path.join(retained,'foreign.txt'),'utf8'),'preserve');assert.ok(fs.existsSync(stage));return;
        }
        if(mode.endsWith('_interrupted')||mode==='corrupt_retained'){
            const guard=()=>{
                const marker=mode==='marker_interrupted'&&fs.existsSync(path.join(temp,'staged.json'));
                const archiveWrite=mode==='archive_interrupted'&&fs.existsSync(path.join(archive,'plan.json'));
                const moved=(mode==='move_interrupted'||mode==='corrupt_retained')&&fs.existsSync(retained);
                const cleanup=mode==='cleanup_interrupted'&&fs.existsSync(retained)&&!fs.existsSync(path.join(temp,'settlement.json'));
                if(marker||archiveWrite||moved||cleanup)throw Error('fixture recovery interrupted');
            };
            assert.throws(()=>recoverS3InterruptedArtworkPublication(root,accepted,guard,undefined,'retain_unpublished'),/fixture recovery interrupted/);
            assert.ok(fs.existsSync(path.join(root,S3_MANAGEMENT_LOCK_FILENAME)));
            assert.ok(!fs.existsSync(destination));
            const interrupted=inspect();
            assert.equal(interrupted.outputLocation,fs.existsSync(retained)?'retained':'stage');
            if(mode==='corrupt_retained'){
                fs.writeFileSync(path.join(retained,imageName),Buffer.alloc(image.length));
                assert.equal(inspectS3InterruptedArtworkPublication(root).status,'unresolved');
                assert.throws(()=>recoverS3InterruptedArtworkPublication(root,interrupted,()=>{},undefined,'retain_unpublished'));
                assert.ok(fs.existsSync(path.join(root,S3_MANAGEMENT_LOCK_FILENAME)));
                fs.writeFileSync(path.join(retained,imageName),image); // disposable fixture restoration only
            }
        }
        const fresh=inspect();
        assert.throws(()=>recoverS3InterruptedArtworkPublication(root,{...fresh,inspectionRevision:'f'.repeat(64)},()=>{},undefined,'retain_unpublished'),/inspection_changed/);
        const done=recoverS3InterruptedArtworkPublication(root,fresh,()=>{},undefined,'retain_unpublished');
        assert.equal(done.outcome,outcome);assert.deepEqual(fs.readdirSync(root),[NAME]);
        assert.ok(!fs.existsSync(stage)&&!fs.existsSync(destination));assert.equal(readS3RecoveredArtwork(recording).status,'missing');
        const admitted=readS3VersionedArchivedManagementJournal(folder,id);assert.ok(admitted.status==='available'&&admitted.version===2);
        assert.equal(admitted.journal.contentSha256,done.historySha256);assert.equal(admitted.journal.settlement?.outcome,outcome);
        assert.equal(admitted.journal.staged?.stageDirectoryIdentity,stageId);
        for(const [name,bytes] of records)assert.deepEqual(fs.readFileSync(path.join(archive,name)),bytes);
        for(const [name,bytes] of output)assert.deepEqual(fs.readFileSync(path.join(retained,name)),bytes);
        assert.equal(captureS3RecordingManagementInventory(history,retained).directoryIdentity,stageId);
        assert.deepEqual(fs.readFileSync(recording),TELEMETRY);assert.deepEqual(fs.readFileSync(meta),metadata);assert.deepEqual(fs.readFileSync(path.join(folder,'Mix.flac')),audio);
        if(priorExists)assert.equal(fs.readFileSync(path.join(prior,'original.txt'),'utf8'),'prior history');
        assert.equal(inspectS3InterruptedArtworkPublication(root).status,'idle');
        assert.throws(()=>recoverS3InterruptedArtworkPublication(root,fresh,()=>{},undefined,'retain_unpublished'));
        const portable=path.join(scratch,'Portable copy');fs.cpSync(folder,portable,{recursive:true});
        const copied=readS3VersionedArchivedManagementJournal(portable,id);assert.ok(copied.status==='available'&&copied.version===2);
        assert.equal(copied.journal.contentSha256,done.historySha256);
        for(const [name,bytes] of output)assert.deepEqual(fs.readFileSync(path.join(portable,S3_MANAGEMENT_HISTORY_DIRECTORY,s3ArtworkRetainedOutputName(id),name)),bytes);
        assert.equal(readS3RecoveredArtwork(path.join(portable,NAME+'.jsonl')).status,'missing');
        const historyView=readS3PortableRepairHistory(portable);
        assert.ok(historyView.entries.some(e=>e.status==='verified'&&e.kind==='artwork_publication'&&e.operationId===id&&e.outcome===done.outcome));
        assert.ok(historyView.entries.some(e=>e.status==='retained'&&e.operationId===id&&e.kind==='unpublished_artwork'));
        assert.equal(readS3RecoveredArtwork(path.join(portable,NAME+'.jsonl')).status,'missing');
        console.log('R9B portable artwork history distinguishes retained output from publication: PASS');
    }finally{fs.rmSync(scratch,{recursive:true,force:true});}
}
function test():void{
    for(const mode of ['prepared','staged','attempted','settled','marker_interrupted','archive_interrupted','move_interrupted','cleanup_interrupted','collision','corrupt_retained'] as const){
        fixture(mode);console.log('R7E2B4B2 '+mode+': '+(process.platform==='win32'?'PASS':'PASS (unsupported-platform refusal; move not run)'));
    }
    console.log('Stage S3-R7E2B4B2 unpublished artwork disposition: PASS (hardware NONE)');
}
if(require.main===module){try{assert.equal(process.argv.length,2,'fixture-only test');test();}catch(error){console.error('Stage S3-R7E2B4B2 FAILED:',error);process.exitCode=1;}}
