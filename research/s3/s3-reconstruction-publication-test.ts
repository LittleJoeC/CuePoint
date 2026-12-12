import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { telemetryIdentity } from './s3-recording-sync-contract';
import { inspectS3ReconstructionAudio, StageS3CompositeRecordingReplay } from './s3-composite-recording-replay';
import { reconstructionSegmentPath } from './s3-recording-reconstruction-contract';
import type { S3RecordingReconstructionV1, S3ReconstructionSegmentV1 } from './s3-recording-reconstruction-contract';
import { publishS3Reconstruction } from './s3-reconstruction-publication';
import { scanS3Reconstructions, resolveS3Reconstruction } from './s3-reconstruction-catalog';
import { scanS3RecordingSessions } from './s3-recording-session-resolver';
import { scanS3TrackRecoveryValidation, prepareS3TrackRecoveryRevision, s3TrackRecoveryCompanionFilename } from './s3-track-recovery-companion';
const UTC='2026-12-03T12:00:00.000Z';
function source(root:string,n:number,managed:boolean):{file:string;segment:S3ReconstructionSegmentV1;bytes:Buffer}{
    const filename=`StageS3-2026-12-03T12-00-0${n}-000Z-12345${n}.jsonl`,stem=filename.slice(0,-6);
    const dir=path.join(root,stem),file=path.join(dir,filename);fs.mkdirSync(dir);
    const deviceToken='11111111-1111-4111-8111-111111111111';
    const rows:Record<string,unknown>[]=[{kind:'recordingStarted',format:'StageS1-compatible-telemetry',sourceSessionToken:7,generation:1,localElapsedNs:'0'},
        {kind:'connected',deviceToken,generation:1,localElapsedNs:'0'},
        {kind:'trackLoaded',deck:'1A',networkPath:'net://same',title:'Track '+n,generation:1,localElapsedNs:'0'}];
    if(managed){
        rows.push({kind:'beatInfo',deck:'B',deviceToken,beat:80,bpm:120,samplesRaw:999999,verifiedLive:true,generation:1,localElapsedNs:'400000000'});
        const key=`net://${deviceToken}/Library A/Engine Library/Music/Recovery.flac`;
        const state=(field:string,raw:unknown)=>rows.push({kind:'stateMap',deviceToken,generation:1,localElapsedNs:'500000000',path:'/Engine/Deck2/Track/'+field,raw});
        state('TrackNetworkPath',{string:key});state('TrackName',{string:'/media/fixture/Engine Library/Music/Recovery.flac'});
        state('SongLoaded',{state:false});state('SongName',{string:'Recovered before trim'});state('ArtistName',{string:'Fixture Artist'});
        state('SampleRate',{value:44100});state('SongLoaded',{state:true});
        rows.push({kind:'beatInfo',deck:'B',deviceToken,beat:8,bpm:120,samplesRaw:88200,verifiedLive:true,generation:1,localElapsedNs:'600000000'});
    }
    rows.push({kind:'beatInfo',deck:'A',deviceToken,beat:1,bpm:120,samplesRaw:1,generation:1,localElapsedNs:'1000000000'});
    rows.push({kind:'finished',recordsBeforeFinish:rows.length,generation:1,localElapsedNs:'2000000000'});
    const bytes=Buffer.from(rows.map(r=>JSON.stringify(r)).join('\n')+'\n');fs.writeFileSync(file,bytes);
    const telemetry=telemetryIdentity(file),sourceSessionId=managed?randomUUID():null;
    if(sourceSessionId){const {filename,bytes,sha256}=telemetry;fs.writeFileSync(path.join(dir,'session.json'),JSON.stringify({format:'StageS3-recording-session',version:1,sessionId:sourceSessionId,createdUtc:UTC,telemetry:{filename,bytes,sha256}})+'\n');
        const c=scanS3TrackRecoveryValidation(file,sourceSessionId);assert.equal(c.scan.qualified,1);
        const next=prepareS3TrackRecoveryRevision(c,null,{revision:0,sha256:null},{action:'apply',correctionIds:c.scan.findings.filter(f=>f.status==='qualified').map(f=>f.id)},randomUUID(),UTC);
        fs.writeFileSync(path.join(dir,s3TrackRecoveryCompanionFilename(filename)),next,{flag:'wx'});
    }
    // Deliberately opaque/damaged optional evidence: publication copies it
    // unchanged; existing display readers remain responsible for admission.
    fs.writeFileSync(path.join(dir,stem+'.metadata.json'),'original metadata '+n);
    fs.mkdirSync(path.join(dir,stem+'.artwork'));fs.writeFileSync(path.join(dir,stem+'.artwork','manifest.json'),'original artwork '+n);
    fs.mkdirSync(path.join(dir,stem+'.recovered-artwork'));fs.writeFileSync(path.join(dir,stem+'.recovered-artwork','manifest.json'),'original recovery '+n);
    fs.mkdirSync(path.join(dir,'Repair History'));fs.writeFileSync(path.join(dir,'Repair History','evidence.txt'),'original history '+n);
    fs.writeFileSync(path.join(dir,'sync.json'),'old calibration not authoritative');
    fs.writeFileSync(path.join(dir,'Other.wav'),'not the continuous audio');
    return {file,bytes,segment:{segmentId:randomUUID(),sourceSessionId,telemetry,calibration:{method:'manual_offset',offsetNs:n===1?'0':'-4000000000',rateCorrectionPpb:0},alignmentAcceptedUtc:UTC,trimStartAudioNs:managed?'750000000':null,trimEndAudioNs:null}};
}
function wav():Buffer{
    const frames=8000*8,bytes=frames*2,b=Buffer.alloc(44+bytes);
    b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);
    b.writeUInt32LE(8000,24);b.writeUInt32LE(16000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(bytes,40);return b;
}
async function test():Promise<void>{
    const base=fs.mkdtempSync(path.join(os.tmpdir(),'s3-r8c-publication-')),root=path.join(base,'recordings'),portable=path.join(base,'portable');fs.mkdirSync(root);fs.mkdirSync(portable);
    try{
        const a=source(root,1,true),b=source(root,2,false),audioFile=path.join(base,'Mix.wav'),audioBytes=wav();fs.writeFileSync(audioFile,audioBytes);
        const audio=await inspectS3ReconstructionAudio(audioFile);
        const manifest:S3RecordingReconstructionV1={format:'StageS3-recording-reconstruction',version:1,reconstructionId:randomUUID(),createdUtc:UTC,audio,segments:[a.segment,b.segment]};
        const req={root,sourceRoot:root,destinationName:'Reconstructed Set',audioFile,manifest};
        let held=true;const guard=()=>assert.ok(held,'fixture_owner_not_held');
        const clean=()=>assert.ok(!fs.readdirSync(root).some(n=>n.startsWith('.s3-')),'unexpected temporary management evidence');
        const bad={...manifest,audio:{...audio,sha256:'0'.repeat(64)}};
        await assert.rejects(publishS3Reconstruction({...req,manifest:bad},guard),/audio_identity_mismatch/);clean();assert.equal(scanS3Reconstructions(root).entries.length,0);
        held=false;await assert.rejects(publishS3Reconstruction(req,guard),/fixture_owner_not_held/);held=true;clean();
        const saved=await publishS3Reconstruction(req,guard);clean();assert.deepEqual(saved.warnings,[]);
        assert.equal(scanS3RecordingSessions(root).entries.length,2);
        const entry=resolveS3Reconstruction(root,manifest.reconstructionId);entry.verify();assert.equal(entry.entry.directory,saved.directory);assert.deepEqual(entry.manifest,manifest);
        for(const [i,s] of [a,b].entries()){
            const target=reconstructionSegmentPath(saved.directory,s.segment),dir=path.dirname(target),stem=s.segment.telemetry.filename.slice(0,-6);
            assert.deepEqual(fs.readFileSync(target),s.bytes);assert.deepEqual(fs.readFileSync(s.file),s.bytes);
            assert.equal(fs.readFileSync(path.join(dir,stem+'.metadata.json'),'utf8'),'original metadata '+(i+1));
            assert.equal(fs.readFileSync(path.join(dir,stem+'.artwork','manifest.json'),'utf8'),'original artwork '+(i+1));
            assert.equal(fs.readFileSync(path.join(dir,stem+'.recovered-artwork','manifest.json'),'utf8'),'original recovery '+(i+1));
            assert.equal(fs.readFileSync(path.join(dir,'Repair History','evidence.txt'),'utf8'),'original history '+(i+1));
            assert.ok(!fs.existsSync(path.join(dir,'Other.wav'))&&!fs.existsSync(path.join(dir,'sync.json')));
            assert.ok(fs.existsSync(path.join(dir,'session.json'))===(i===0));
            const name=s3TrackRecoveryCompanionFilename(s.segment.telemetry.filename);
            if(i===0)assert.deepEqual(fs.readFileSync(path.join(dir,name)),fs.readFileSync(path.join(path.dirname(s.file),name)));
            else assert.ok(!fs.existsSync(path.join(dir,name)));
        }
        assert.deepEqual(fs.readFileSync(audioFile),audioBytes);assert.deepEqual(fs.readFileSync(path.join(saved.directory,'Mix.wav')),audioBytes);
        const replay=await StageS3CompositeRecordingReplay.open(saved.directory);replay.seekTo(5_000_000_000n);assert.equal(replay.snapshot().telemetry?.decks[0].title,'Track 2');
        assert.equal(replay.snapshot().telemetry?.decks[1].title,null);
        replay.seekTo(0n);assert.equal(replay.snapshot().telemetry,null);
        replay.seekTo(750_000_000n);assert.equal(replay.snapshot().telemetry?.decks[1].recoveredTimingAssociated,true);
        assert.equal(replay.snapshot().telemetry?.decks[1].samplesRaw,88200);
        replay.seekTo(1_000_000_000n);assert.equal(replay.snapshot().telemetry?.decks[1].title,'Recovered before trim');
        assert.equal(replay.snapshot().telemetry?.decks[1].trackProvenance,'track_recovery_display_only');
        assert.equal(replay.snapshot().telemetry?.decks[1].recoveredTimingAssociated,true);
        replay.advanceTo(1_200_000_000n);assert.equal(replay.snapshot().telemetry?.decks[1].recoveredTimingAssociated,false);
        replay.advanceTo(3_000_000_000n);assert.equal(replay.snapshot().telemetry,null);
        replay.advanceTo(5_000_000_000n);assert.equal(replay.snapshot().telemetry?.decks[1].recoveredTimingAssociated,undefined);
        replay.seekTo(750_000_000n);assert.equal(replay.snapshot().telemetry?.decks[1].recoveredTimingAssociated,true);
        await assert.rejects(publishS3Reconstruction({...req,destinationName:'reconstructed set'},guard),/destination_exists/);
        await assert.rejects(publishS3Reconstruction({...req,destinationName:'Another Set'},guard),/duplicate_identity/);clean();
        console.log('R8C publication, original bytes, companions, no overwrite, cleanup and replay: PASS');
        const stage=path.join(root,'.s3-reconstruction-stage-fixture');fs.cpSync(saved.directory,stage,{recursive:true});
        assert.equal(scanS3Reconstructions(root).entries.length,1);assert.equal(scanS3RecordingSessions(root).entries.length,2);fs.rmSync(stage,{recursive:true});
        const duplicate=path.join(root,'Duplicate');fs.cpSync(saved.directory,duplicate,{recursive:true});
        assert.equal(scanS3Reconstructions(root).entries.length,0);assert.throws(()=>resolveS3Reconstruction(root,manifest.reconstructionId),/conflicting/);fs.rmSync(duplicate,{recursive:true});
        const relocated=path.join(portable,'Renamed Copy');fs.cpSync(saved.directory,relocated,{recursive:true});
        // Remove access to the originals before independently reopening.
        fs.renameSync(root,path.join(base,'offline-originals'));fs.unlinkSync(audioFile);
        const selected=resolveS3Reconstruction(portable,manifest.reconstructionId);assert.equal(selected.entry.name,'Renamed Copy');
        const independent=await StageS3CompositeRecordingReplay.open(selected.entry.directory);independent.seekTo(3_000_000_000n);assert.equal(independent.snapshot().telemetry,null);independent.seekTo(1_000_000_000n);assert.equal(independent.snapshot().telemetry?.decks[0].title,'Track 1');
        assert.equal(independent.snapshot().telemetry?.decks[1].title,'Recovered before trim');
        assert.equal(independent.snapshot().telemetry?.decks[1].recoveredTimingAssociated,true);
        independent.seekTo(5_000_000_000n);assert.equal(independent.snapshot().telemetry?.decks[1].title,null);
        assert.equal(independent.snapshot().telemetry?.decks[1].recoveredTimingAssociated,undefined);
        console.log('R8C invisible staging, duplicate refusal and independent portable admission: PASS (hardware NONE)');
        console.log('R10 published recovery companion, pre-trim identity, segment isolation and portable reload: PASS');
    }finally{fs.rmSync(base,{recursive:true,force:true});}
}
void test().catch(error=>{console.error('R8C publication FAILED:',error);process.exitCode=1;});
