import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { telemetryIdentity } from './s3-recording-sync-contract';
import { inspectS3ReconstructionAudio,StageS3CompositeRecordingReplay } from './s3-composite-recording-replay';
import { reconstructionSegmentPath,S3_RECONSTRUCTION_FILENAME } from './s3-recording-reconstruction-contract';
import type { S3RecordingReconstructionV1,S3ReconstructionSegmentV1 } from './s3-recording-reconstruction-contract';
import { acquireS3RecordingManagementLease,S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY } from './s3-recording-management-journal';
import { s3RecoveryDirectoryStamp as directory } from './s3-recording-management-recovery-inspection';
import { bindS3ArchiveRecording } from './s3-reconstruction-archive';
import { resolveS3RecordingSession } from './s3-recording-session-resolver';
import { s3V4Header,s3V4StageName,hashS3V4Record,s3V4AttemptName } from './s3-recording-reconstruction-operation-contract';
import type { S3V4Intent } from './s3-recording-reconstruction-operation-contract';
import { prepareS3V4Journal,recordS3V4Stage,markS3V4Attempt,settleS3V4Move,settleS3V4Journal } from './s3-recording-reconstruction-operation-journal';
import { inspectS3V4Recovery,recoverS3V4Operation } from './s3-reconstruction-management-recovery';
const UTC='2026-12-03T12:00:00.000Z';
function fixture(root:string,n:number,managed:boolean,overrideId?:string){
    const filename=`StageS3-2026-12-03T12-00-0${n}-000Z-12345${n}.jsonl`,folderName=filename.slice(0,-6),folder=path.join(root,folderName),file=path.join(folder,filename);
    fs.mkdirSync(folder);
    const rows=[{kind:'recordingStarted',format:'StageS1-compatible-telemetry',generation:1,localElapsedNs:'0'},
        {kind:'connected',deviceToken:'fixture',generation:1,localElapsedNs:'0'},
        {kind:'trackLoaded',deck:'1A',networkPath:'net://same',title:'Track '+n,generation:1,localElapsedNs:'0'},
        {kind:'beatInfo',deck:'A',deviceToken:'fixture',beat:1,bpm:120,samplesRaw:1,generation:1,localElapsedNs:'1000000000'},
        {kind:'finished',recordsBeforeFinish:4,generation:1,localElapsedNs:'2000000000'}];
    const bytes=Buffer.from(rows.map(r=>JSON.stringify(r)).join('\n')+'\n');fs.writeFileSync(file,bytes);
    const telemetry=telemetryIdentity(file),sourceSessionId=managed?(overrideId??randomUUID()):null;
    if(sourceSessionId)fs.writeFileSync(path.join(folder,'session.json'),JSON.stringify({format:'StageS3-recording-session',version:1,
        sessionId:sourceSessionId,createdUtc:UTC,telemetry:{filename,bytes:telemetry.bytes,sha256:telemetry.sha256}})+'\n');
    fs.mkdirSync(path.join(folder,'Repair History'));fs.writeFileSync(path.join(folder,'Repair History','evidence.txt'),'original history '+n);
    fs.writeFileSync(path.join(folder,'sync.json'),'original calibration '+n);
    fs.writeFileSync(path.join(folder,'Other.wav'),'original other audio '+n);
    const segment:S3ReconstructionSegmentV1={segmentId:randomUUID(),sourceSessionId,telemetry,calibration:{method:'manual_offset',offsetNs:n===1?'0':'-4000000000',rateCorrectionPpb:0},alignmentAcceptedUtc:UTC,trimStartAudioNs:null,trimEndAudioNs:null};
    return {folderName,folder,file,filename,bytes,segment};
}
function wav():Buffer{
    const frames=8000*8,bytes=frames*2,b=Buffer.alloc(44+bytes);
    b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);
    b.writeUInt32LE(8000,24);b.writeUInt32LE(16000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(bytes,40);return b;
}
function inventory(folder:string):readonly [string,string][]{
    const rows:[string,string][]=[];
    const visit=(dir:string,prefix:string)=>{for(const n of fs.readdirSync(dir).sort()){
        const p=path.join(dir,n),relative=prefix+n;if(fs.statSync(p).isDirectory())visit(p,relative+'/');else rows.push([relative,fs.readFileSync(p).toString('base64')]);}};
    visit(folder,'');return rows;
}

const guard=()=>{};
async function withRoot(run:(root:string)=>Promise<void>):Promise<void>{
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'s3-v4-recovery-')));
    try{await run(root);}finally{fs.rmSync(root,{recursive:true,force:true});}
}
function clean(root:string):void{assert.ok(!fs.readdirSync(root).some(n=>n.startsWith('.s3-')),'temporary operation evidence remains');}
async function classified(root:string){const r=await inspectS3V4Recovery(root);assert.ok(r.status==='classified',JSON.stringify(r));return r;}
function binding(parent:string,filename:string){const r=resolveS3RecordingSession(parent,{name:filename});assert.ok(r.status==='available');return bindS3ArchiveRecording(parent,r.session).binding;}
async function publicationFixture(root:string){
    const a=fixture(root,1,false),b=fixture(root,2,true),owner=fixture(root,3,false),audioFile=path.join(owner.folder,'Mix.wav');
    fs.writeFileSync(audioFile,wav());const audio=await inspectS3ReconstructionAudio(audioFile);
    const manifest:S3RecordingReconstructionV1={format:'StageS3-recording-reconstruction',version:1,reconstructionId:randomUUID(),createdUtc:UTC,audio,segments:[a.segment,b.segment]};
    const encoded=Buffer.from(JSON.stringify(manifest)+'\n'),lease=acquireS3RecordingManagementLease(root,guard),id=lease.operationId;
    const intent:S3V4Intent={...s3V4Header(id,'reconstruction_publication'),kind:'reconstruction_publication',phase:'intent',rootIdentity:directory(root),
        destinationName:'Composite',reconstructionId:manifest.reconstructionId,manifestSha256:hashS3V4Record(encoded),archiveOriginals:true,
        sources:[binding(root,a.filename),binding(root,b.filename)],audio:{folderName:owner.folderName,filename:audio.filename,bytes:audio.bytes,sha256:audio.sha256}};
    const journal=prepareS3V4Journal(root,lease,intent),stage=path.join(root,s3V4StageName(id)),destination=path.join(root,intent.destinationName);
    fs.mkdirSync(stage);const staged=recordS3V4Stage(root,lease,journal.revision);
    return {a,b,owner,audioFile,manifest,encoded,lease,id,intent,staged,stage,destination};
}
async function completeStage(f:Awaited<ReturnType<typeof publicationFixture>>){
    fs.copyFileSync(f.audioFile,path.join(f.stage,f.manifest.audio.filename));
    for(const s of [f.a,f.b]){const target=reconstructionSegmentPath(f.stage,s.segment);fs.mkdirSync(path.dirname(target),{recursive:true});fs.copyFileSync(s.file,target);
        if(s.segment.sourceSessionId)fs.copyFileSync(path.join(s.folder,'session.json'),path.join(path.dirname(target),'session.json'));}
    fs.writeFileSync(path.join(f.stage,S3_RECONSTRUCTION_FILENAME),f.encoded);
    const replay=await StageS3CompositeRecordingReplay.open(f.stage);replay.verify();
}
async function play(folder:string):Promise<void>{const replay=await StageS3CompositeRecordingReplay.open(folder);replay.seekTo(5_000_000_000n);assert.equal(replay.snapshot().telemetry?.decks[0].title,'Track 2');}
async function interruptedPublication(root:string):Promise<void>{
    const f=await publicationFixture(root);await completeStage(f);
    const a=inventory(f.a.folder),b=inventory(f.b.folder),owner=inventory(f.owner.folder);
    markS3V4Attempt(root,f.lease,f.staged.revision,0,guard);
    // Actual native mutation, then an interruption before settlement.
    fs.renameSync(f.stage,f.destination);const accepted=await classified(root);
    assert.deepEqual(accepted.steps.map(s=>s.outcome),['completed','not_attempted','not_attempted']);
    assert.equal((await recoverS3V4Operation(root,accepted,false,guard)).status,'settled');clean(root);
    assert.deepEqual(inventory(f.a.folder),a);assert.deepEqual(inventory(f.b.folder),b);assert.deepEqual(inventory(f.owner.folder),owner);
    assert.ok(!fs.existsSync(path.join(root,'Archive')),'recovery must not start archive mutations');await play(f.destination);
}
async function interruptedArchive(root:string):Promise<void>{
    const f=await publicationFixture(root);await completeStage(f);const a=inventory(f.a.folder),b=inventory(f.b.folder);
    let j=markS3V4Attempt(root,f.lease,f.staged.revision,0,guard);fs.renameSync(f.stage,f.destination);
    const replay=await StageS3CompositeRecordingReplay.open(f.destination);j=settleS3V4Move(root,f.lease,j.revision,0,'completed',()=>replay.verify());
    const archive=path.join(root,'Archive');fs.mkdirSync(archive);const moved=path.join(archive,f.a.folderName);
    j=markS3V4Attempt(root,f.lease,j.revision,1,guard);fs.renameSync(f.a.folder,moved);
    const accepted=await classified(root);assert.deepEqual(accepted.steps.map(s=>s.outcome),['completed','completed','not_attempted']);
    // A newly conflicting physical location prevents acceptance, even though
    // the journal bytes and operation UUID have not changed.
    fs.mkdirSync(f.a.folder);assert.equal((await inspectS3V4Recovery(root)).status,'unresolved');
    await assert.rejects(recoverS3V4Operation(root,accepted,false,guard));assert.ok(fs.existsSync(path.join(root,S3_MANAGEMENT_LOCK_FILENAME)));
    fs.rmdirSync(f.a.folder);const fresh=await classified(root);await recoverS3V4Operation(root,fresh,false,guard);clean(root);
    assert.ok(!fs.existsSync(f.a.folder)&&!fs.existsSync(path.join(archive,f.b.folderName)));
    assert.deepEqual(inventory(moved),a);assert.deepEqual(inventory(f.b.folder),b);await play(f.destination);
}
async function interruptedRestore(root:string,terminal:boolean,completed:boolean):Promise<void>{
    const archive=path.join(root,'Archive');fs.mkdirSync(archive);const a=fixture(archive,1,true),before=inventory(a.folder);
    const lease=acquireS3RecordingManagementLease(root,guard),id=lease.operationId,source=binding(archive,a.filename),dest=path.join(root,a.folderName);
    const intent:S3V4Intent={...s3V4Header(id,'archived_recording_restoration'),kind:'archived_recording_restoration',phase:'intent',rootIdentity:directory(root),source:{...source,folderName:a.folderName}};
    let j=prepareS3V4Journal(root,lease,intent);j=markS3V4Attempt(root,lease,j.revision,0,guard);
    if(completed)fs.renameSync(a.folder,dest);
    const outcome=completed?'completed':'not_moved',location=completed?dest:a.folder;
    if(terminal){j=settleS3V4Move(root,lease,j.revision,0,outcome,()=>assert.deepEqual(inventory(location),before));
        j=settleS3V4Journal(root,lease,j.revision,guard);lease.release(guard);
        fs.unlinkSync(path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY,id,s3V4AttemptName(0)));}
    const accepted=await classified(root);assert.equal(accepted.terminal,terminal);assert.equal(accepted.lockRevision===null,terminal);
    assert.equal(accepted.steps[0].outcome,outcome);
    await assert.rejects(recoverS3V4Operation(root,{...accepted,journalRevision:'0'.repeat(64)},false,guard),/v4_recovery_inspection_changed/);
    await recoverS3V4Operation(root,accepted,false,guard);clean(root);assert.deepEqual(inventory(location),before);
    assert.ok(!fs.existsSync(completed?a.folder:dest),'recovery must not repeat or reverse a move');
}
async function unpublished(root:string,attempted:boolean):Promise<void>{
    const f=await publicationFixture(root);const originals=[inventory(f.a.folder),inventory(f.b.folder),inventory(f.owner.folder)];
    if(attempted){await completeStage(f);markS3V4Attempt(root,f.lease,f.staged.revision,0,guard);}
    else fs.writeFileSync(path.join(f.stage,'incomplete-copy.tmp'),'unpublished evidence');
    const accepted=await classified(root);assert.equal(accepted.stagePresent,true);assert.equal(accepted.steps[0].outcome,attempted?'not_moved':'not_attempted');
    assert.equal((await recoverS3V4Operation(root,accepted,false,guard)).status,'stage_retained');assert.ok(fs.existsSync(f.stage));
    assert.deepEqual(await classified(root),accepted,'retain must not modify evidence');
    assert.equal((await recoverS3V4Operation(root,accepted,true,guard)).status,'settled');clean(root);
    assert.ok(!fs.existsSync(f.stage)&&!fs.existsSync(f.destination));
    assert.deepEqual([inventory(f.a.folder),inventory(f.b.folder),inventory(f.owner.folder)],originals);
}
async function dashboardRecovery(root:string):Promise<void>{
    const {S3DashboardManagementLifecycle}=await import('./s3-dashboard-management-lifecycle');
    const {S3ReplayLifecycleAdmission}=await import('./s3-replay-lifecycle-admission');
    const f=await publicationFixture(root);
    fs.writeFileSync(path.join(f.stage,'incomplete-copy.tmp'),'unpublished evidence');
    const management=new S3DashboardManagementLifecycle(root,{verify:()=>{}},new S3ReplayLifecycleAdmission(),()=>{},()=>{});
    try{
        assert.ok(!management.replayAllowed);
        const inspection=await management.inspect();assert.ok(inspection.status==='classified'&&'version' in inspection&&inspection.version===4&&inspection.stagePresent);
        const recover=(discardStage:boolean)=>{
            const request={kind:'recover_reconstruction' as const,inspection,discardStage};
            const evidence:import("./s3-dashboard-management-authorization").S3ExclusiveAccessEvidence={root,conditionsId:randomUUID(),method:'single_user_authorized' as const,recovery:null,reconstructionOperation:{confirmationId:randomUUID(),request}};
            return management.execute(request,()=>evidence,async()=>{});
        };
        const retained=await recover(false);assert.ok(retained.kind==='recover_reconstruction'&&retained.result.status==='stage_retained');
        assert.ok(!management.replayAllowed&&fs.existsSync(f.stage));
        const discarded=await recover(true);assert.ok(discarded.kind==='recover_reconstruction'&&discarded.result.status==='settled');
        assert.ok(management.replayAllowed&&!fs.existsSync(f.stage));clean(root);
        for(const item of [f.a,f.b,f.owner])assert.ok(fs.existsSync(item.file));
        console.log('R9C dashboard V4 retain/discard recovery lifecycle: PASS');
    }finally{await management.beginShutdown();}
}
async function test():Promise<void>{
    await withRoot(interruptedPublication);console.log('R9C V4 interrupted publication recovery: PASS');
    await withRoot(interruptedArchive);console.log('R9C V4 interrupted archive recovery and ambiguity refusal: PASS');
    await withRoot(root=>interruptedRestore(root,false,true));await withRoot(root=>interruptedRestore(root,false,false));
    console.log('R9C V4 interrupted restoration recovery: PASS');
    await withRoot(root=>interruptedRestore(root,true,true));console.log('R9C V4 terminal cleanup-only recovery: PASS');
    await withRoot(root=>unpublished(root,false));await withRoot(root=>unpublished(root,true));
    console.log('R9C V4 retained and explicitly discarded unpublished staging: PASS');
    if(process.argv.includes('--dashboard'))await withRoot(dashboardRecovery);
}
void test().catch(error=>{console.error('R9C V4 protected recovery FAILED:',error);process.exitCode=1;});
