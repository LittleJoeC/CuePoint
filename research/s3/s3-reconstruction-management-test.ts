import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { telemetryIdentity } from './s3-recording-sync-contract';
import { inspectS3ReconstructionAudio,StageS3CompositeRecordingReplay } from './s3-composite-recording-replay';
import type { S3RecordingReconstructionV1,S3ReconstructionSegmentV1 } from './s3-recording-reconstruction-contract';
import { publishS3ProtectedReconstruction,restoreS3ArchivedRecording } from './s3-reconstruction-management';
import { listS3ArchivedRecordings } from './s3-reconstruction-archive';
import { renameS3ManagedRecordingUnderDashboardLease } from './s3-recording-management-rename';
import { scanS3RecordingSessions,resolveS3RecordingSession } from './s3-recording-session-resolver';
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
async function test():Promise<void>{
    // The production native no-overwrite policy is Windows-only (same as R7).
    assert.equal(process.platform,'win32','V4 execution regression requires Windows');
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'s3-v4-management-'))),guard=()=>{};
    try{
        const a=fixture(root,1,false),b=fixture(root,2,true),owner=fixture(root,3,false),audioFile=path.join(owner.folder,'Mix.wav');
        fs.writeFileSync(audioFile,wav());const audio=await inspectS3ReconstructionAudio(audioFile);
        const originals=new Map([a,b,owner].map(s=>[s.folderName,inventory(s.folder)]));
        const manifest=():S3RecordingReconstructionV1=>({format:'StageS3-recording-reconstruction',version:1,reconstructionId:randomUUID(),createdUtc:UTC,audio,segments:[a.segment,b.segment]});
        const publish=(destinationName:string,archive:boolean)=>publishS3ProtectedReconstruction({root,sourceRoot:root,destinationName,audioFile,manifest:manifest()},archive,guard);
        const clean=()=>assert.ok(!fs.readdirSync(root).some(n=>n.startsWith('.s3-')),'unexpected temporary operation evidence');
        const unchanged=(s:typeof a,parent:string)=>assert.deepEqual(inventory(path.join(parent,s.folderName)),originals.get(s.folderName));
        const play=async (folder:string)=>{const replay=await StageS3CompositeRecordingReplay.open(folder);replay.seekTo(5_000_000_000n);assert.equal(replay.snapshot().telemetry?.decks[0].title,'Track 2');};
        await assert.rejects(publish('aRcHiVe',true),/invalid_folder_name/);clean();
        assert.throws(()=>renameS3ManagedRecordingUnderDashboardLease(root,b.segment.sourceSessionId!,'aRcHiVe',guard),/rename_invalid_destination/);clean();
        const noArchive=await publish('Keep Originals',false);clean();assert.deepEqual(noArchive.archived,[]);assert.deepEqual(noArchive.remainingActive,[a.folderName,b.folderName]);
        assert.deepEqual(noArchive.warnings,[]);assert.ok(!fs.existsSync(path.join(root,'Archive')));
        for(const s of [a,b,owner])unchanged(s,root);await play(noArchive.directory);
        await assert.rejects(publish('keep originals',true),/destination_exists/);clean();
        console.log('R9C protected publication without archiving: PASS');
        const saved=await publish('Archive Originals',true);clean();const archive=path.join(root,'Archive');
        assert.deepEqual(saved.archived,[a.folderName,b.folderName]);assert.deepEqual(saved.remainingActive,[]);assert.deepEqual(saved.warnings,[]);
        assert.equal(scanS3RecordingSessions(root).entries.length,1);unchanged(owner,root);unchanged(a,archive);unchanged(b,archive);
        assert.ok(!fs.existsSync(a.folder)&&!fs.existsSync(b.folder));
        const listed=listS3ArchivedRecordings(root);assert.ok(listed.status==='available');assert.equal(listed.entries.length,2);await play(saved.directory);
        assert.ok(!fs.existsSync(path.join(archive,a.folderName,'session.json')),'legacy source must not receive new identity');
        console.log('R9C protected publication and native archive: PASS');
        const restored=restoreS3ArchivedRecording(root,a.folderName,guard);clean();assert.equal(restored.outcome,'completed');unchanged(a,root);
        assert.equal(resolveS3RecordingSession(root,{name:a.filename}).status,'available');
        // Existing folder collision, flat telemetry collision, then distinct
        // telemetry claiming the same persistent UUID. Each is non-mutating.
        fs.mkdirSync(b.folder);assert.throws(()=>restoreS3ArchivedRecording(root,b.folderName,guard),/destination_exists/);fs.rmdirSync(b.folder);clean();
        const flat=path.join(root,b.filename);fs.writeFileSync(flat,b.bytes);assert.throws(()=>restoreS3ArchivedRecording(root,b.folderName,guard),/duplicate_telemetry_basename/);fs.unlinkSync(flat);clean();
        const duplicate=fixture(root,4,true,b.segment.sourceSessionId!);
        assert.throws(()=>restoreS3ArchivedRecording(root,b.folderName,guard),/duplicate_session_identity/);fs.rmSync(duplicate.folder,{recursive:true});clean();
        unchanged(b,archive);assert.equal(restoreS3ArchivedRecording(root,b.folderName,guard).outcome,'completed');clean();unchanged(b,root);await play(saved.directory);
        console.log('R9C archive restoration and collision refusal: PASS');
        // A valid archived recording already occupies B's name. Publication
        // must stay successful and A may move, while B remains unchanged.
        fs.cpSync(b.folder,path.join(archive,b.folderName),{recursive:true});
        const partial=await publish('Partial Archive',true);clean();assert.deepEqual(partial.archived,[a.folderName]);assert.deepEqual(partial.remainingActive,[b.folderName]);
        assert.ok(partial.warnings.some(w=>w.includes(b.folderName)&&w.includes('archive_destination_exists')));
        unchanged(a,archive);unchanged(b,archive);unchanged(b,root);unchanged(owner,root);await play(partial.directory);await play(saved.directory);
        console.log('R9C partial archive refusal retains published reconstruction: PASS');
        // Reserved name must not silently hide or repurpose incompatible data.
        const conflict=path.join(archive,'unrelated.txt');fs.writeFileSync(conflict,'preserve');
        assert.equal(listS3ArchivedRecordings(root).status,'refused');assert.equal(fs.readFileSync(conflict,'utf8'),'preserve');
        assert.throws(()=>restoreS3ArchivedRecording(root,a.folderName,guard));clean();
        console.log('R9C archive namespace refusal: PASS');
    }finally{fs.rmSync(root,{recursive:true,force:true});}
}
void test().catch(error=>{console.error('R9C protected reconstruction management FAILED:',error);process.exitCode=1;});
