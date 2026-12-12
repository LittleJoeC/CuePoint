import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { audioToTelemetryNs, telemetryIdentity } from './s3-recording-sync-contract';
import { StageS3OfflineReplayTransport } from './s3-offline-replay-transport';
import { resolveS3DecoderPaths } from './s3-audio-decoder-runtime';
import { deriveS3ReconstructionTimeline, parseS3RecordingReconstruction, readS3RecordingReconstruction, reconstructionSegmentPath, validateS3RecordingReconstruction } from './s3-recording-reconstruction-contract';
import type { S3RecordingReconstructionV1, S3ReconstructionSegmentV1 } from './s3-recording-reconstruction-contract';
import { inspectS3ReconstructionAudio, StageS3CompositeRecordingReplay } from './s3-composite-recording-replay';
const B=1_000_000_000n;
const UTC='2026-12-03T12:00:00.000Z';
function wav():Buffer{
    const frames=44100*16,bytes=frames*4,b=Buffer.alloc(44+bytes);
    b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(2,22);
    b.writeUInt32LE(44100,24);b.writeUInt32LE(176400,28);b.writeUInt16LE(4,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(bytes,40);
    for(let i=0;i<frames;i++){b.writeInt16LE(Math.round(1000*Math.sin(i*.13)),44+4*i);b.writeInt16LE(Math.round(1500*Math.sin(i*.17)),46+4*i);}
    return b;
}
function makeSegment(dir:string,n:number,start:bigint,complete:boolean,managed:boolean):S3ReconstructionSegmentV1{
    const segmentId=randomUUID(),sourceSessionId=managed?randomUUID():null;
    const filename=`StageS3-2026-12-03T12-00-0${n}-000Z-12345${n}.jsonl`;
    const folder=path.join(dir,'Segments',segmentId,filename.slice(0,-6)),file=path.join(folder,filename);
    fs.mkdirSync(folder,{recursive:true});
    const rows:Record<string,unknown>[]=[];
    const row=(kind:string,t:bigint,fields:Record<string,unknown>={})=>rows.push({kind,generation:1,localElapsedNs:t.toString(),...fields});
    const token='same-device-token';
    row('recordingStarted',0n,{format:'StageS1-compatible-telemetry'});row('connected',0n,{deviceToken:token});
    row('trackLoaded',0n,{deck:'1A',networkPath:'net://same-track-key',title:`Track ${n}`,artist:'Fixture'});
    if(n===1)row('stateMap',0n,{deviceToken:token,path:'/Mixer/CH2faderPosition',raw:{value:1.27}});
    row('stateMap',0n,{deviceToken:token,path:'/Mixer/CrossfaderPosition',raw:{value:n===1?0:1.27}});
    row('beatInfo',B,{deviceToken:token,deck:'A',beat:n,bpm:120,samplesRaw:44100,verifiedLive:true});
    row('trackLoaded',2n*B,{deck:'1A',networkPath:'net://same-track-key',title:`Later ${n}`});
    if(complete)row('finished',4n*B,{recordsBeforeFinish:rows.length});
    else row('beatInfo',4n*B,{deviceToken:token,deck:'A',beat:4,bpm:120,samplesRaw:176400,verifiedLive:true});
    fs.writeFileSync(file,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
    const telemetry=telemetryIdentity(file);
    if(sourceSessionId!==null){const {filename,bytes,sha256}=telemetry;fs.writeFileSync(path.join(folder,'session.json'),JSON.stringify({format:'StageS3-recording-session',version:1,sessionId:sourceSessionId,createdUtc:UTC,telemetry:{filename,bytes,sha256}})+'\n');}
    return {segmentId,sourceSessionId,telemetry,calibration:{method:'manual_offset',offsetNs:(-start).toString(),rateCorrectionPpb:0},alignmentAcceptedUtc:UTC,trimStartAudioNs:null,trimEndAudioNs:null};
}
async function test(decoderDirectory?:string):Promise<void>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'s3-r8b-'));
    const dir=path.join(root,'Reconstruction'),manifestFile=path.join(dir,'reconstruction.json');fs.mkdirSync(dir);
    try{
        const audioFile=path.join(dir,'Continuous Mix.wav'),originalAudio=wav();fs.writeFileSync(audioFile,originalAudio);
        const audio=await inspectS3ReconstructionAudio(audioFile,decoderDirectory);
        const a=makeSegment(dir,1,2n*B,false,true),b=makeSegment(dir,2,8n*B,true,false),c=makeSegment(dir,3,12n*B,true,false);
        const manifest:S3RecordingReconstructionV1={format:'StageS3-recording-reconstruction',version:1,reconstructionId:randomUUID(),createdUtc:UTC,audio,segments:[a,b,c]};
        const save=(m:unknown)=>fs.writeFileSync(manifestFile,JSON.stringify(m,null,2)+'\n');save(manifest);
        // Simulate the NAS returning a stale path mtime on the initial stat.
        // Only the path timestamp changes; signed inode and bytes do not.
        const mutableFs=require('node:fs') as {-readonly [K in keyof typeof fs]:(typeof fs)[K]},originalLstat=mutableFs.lstatSync;
        let injected=false;
        mutableFs.lstatSync=((file:fs.PathLike,options?:unknown)=>{
            const stat=originalLstat(file,options as {bigint:true});
            if(file===manifestFile&&!injected){injected=true;stat.mtimeNs-=55_017_500n;}
            return stat;
        }) as typeof fs.lstatSync;
        let checked:ReturnType<typeof readS3RecordingReconstruction>;
        try{checked=readS3RecordingReconstruction(dir);assert.ok(injected);checked.verify();}
        finally{mutableFs.lstatSync=originalLstat;}
        assert.deepEqual(checked.manifest,manifest);
        const oldTime=fs.statSync(manifestFile).mtime;
        fs.utimesSync(manifestFile,oldTime,new Date(oldTime.getTime()+10000));checked.verify();
        // A same-length real content change must still invalidate the binding.
        const oldBytes=fs.readFileSync(manifestFile);
        const altered=Buffer.from(oldBytes.toString('utf8').replace(UTC,'2026-12-03T13:00:00.000Z'));
        assert.equal(altered.length,oldBytes.length);assert.ok(!altered.equals(oldBytes));
        fs.writeFileSync(manifestFile,altered);
        fs.utimesSync(manifestFile,oldTime,new Date(oldTime.getTime()+20000));
        assert.throws(()=>checked.verify(),/manifest_changed/);save(manifest);
        console.log('R8D NAS manifest timestamp drift and same-length content change refusal: PASS');
        const originalSegments=manifest.segments.map(s=>fs.readFileSync(reconstructionSegmentPath(dir,s)));
        const parsed=parseS3RecordingReconstruction(fs.readFileSync(manifestFile));assert.deepEqual(parsed,manifest);
        assert.ok(Object.isFrozen(parsed.segments)&&Object.isFrozen(parsed.segments[0].calibration));
        const timeline=deriveS3ReconstructionTimeline(parsed);
        assert.equal(timeline.durationNs,16n*B);
        assert.deepEqual(timeline.coverage.map(x=>[x.startNs,x.endNs]),[[2n*B,6n*B],[8n*B,12n*B],[12n*B,16n*B]]);
        assert.deepEqual(timeline.gaps,[{startNs:0n,endNs:2n*B},{startNs:6n*B,endNs:8n*B}]);
        const validate=(m:unknown)=>validateS3RecordingReconstruction(m);
        assert.throws(()=>validate({...manifest,segments:[a]}),/multiple_segments/);
        assert.throws(()=>validate({...manifest,segments:[a,{...b,segmentId:a.segmentId}]}),/duplicate_segment/);
        assert.throws(()=>validate({...manifest,segments:[a,{...b,telemetry:a.telemetry}]}),/duplicate_telemetry/);
        assert.throws(()=>validate({...manifest,segments:[a,{...b,sourceSessionId:a.sourceSessionId}]}),/duplicate_source/);
        assert.throws(()=>validate({...manifest,audio:{...audio,filename:'../Mix.wav'}}),/basename/);
        assert.throws(()=>validate({...manifest,audio:{...audio,kind:'mp3',filename:'Mix.mp3'}}),/unqualified/);
        assert.throws(()=>validate({...manifest,segments:[{...a,calibration:{method:'manual_two_point',offsetNs:'0',rateCorrectionPpb:1}},b]}),/manual offset/);
        assert.throws(()=>parseS3RecordingReconstruction(Buffer.from(JSON.stringify(manifest).replace('"version":1','"version":1,"version":1'))),/duplicate_field/);
        const overlapping={...b,calibration:{...b.calibration,offsetNs:(-5n*B).toString()}};
        assert.throws(()=>validate({...manifest,segments:[a,overlapping]}),/overlap/);
        const trimmed=validate({...manifest,segments:[a,{...overlapping,trimStartAudioNs:(6n*B).toString()}]});
        assert.equal(deriveS3ReconstructionTimeline(trimmed).coverage[1].startNs,6n*B);
        assert.throws(()=>validate({...manifest,segments:[a,{...b,trimEndAudioNs:(13n*B).toString()}]}),/trim/);
        // Verify actual rounded inequalities at both boundaries, including
        // skipped/repeated local integer ns and nonzero signed offsets.
        for(const correction of [-5_000_000,-100_000,100_000,5_000_000]){
            const drift={...b,calibration:{method:'manual_two_point' as const,offsetNs:'-8000000001',rateCorrectionPpb:correction}};
            const range=deriveS3ReconstructionTimeline(validate({...manifest,segments:[a,drift]})).coverage[1];
            const t=(ns:bigint)=>audioToTelemetryNs(ns,drift.calibration);
            assert.ok(t(range.startNs)>=0n&&t(range.startNs-1n)<0n);
            assert.ok(t(range.endNs)>=4n*B&&t(range.endNs-1n)<4n*B);
        }
        console.log('R8B V1 contract, duplicate/path refusal, exact rounded coverage and explicit overlap trimming: PASS');
        const replay=await StageS3CompositeRecordingReplay.open(dir,decoderDirectory);
        let s=replay.snapshot();assert.equal(s.telemetryStatus,'unavailable');assert.equal(s.telemetry,null);
        assert.equal(replay.advanceTo(2n*B),0);s=replay.snapshot();assert.equal(s.activeSegmentId,a.segmentId);assert.equal(s.telemetry?.decks[0].title,'Track 1');assert.equal(s.telemetry?.decks[1].faderPosition,1);
        const oldEpoch=s.segmentEpoch;assert.equal(replay.activeRecording(a.segmentId,oldEpoch),reconstructionSegmentPath(dir,a));
        replay.advanceTo(4n*B);assert.equal(replay.snapshot().telemetry?.decks[0].title,'Later 1');
        replay.advanceTo(6n*B);s=replay.snapshot();assert.equal(s.telemetryStatus,'unavailable');assert.equal(s.telemetry,null);assert.equal(s.activeSegmentId,null);assert.equal(replay.activeRecording(a.segmentId,oldEpoch),null);
        replay.advanceTo(8n*B);s=replay.snapshot();assert.equal(s.activeSegmentId,b.segmentId);assert.equal(s.telemetry?.decks[0].title,'Track 2');assert.equal(s.telemetry?.decks[1].faderPosition,null);assert.equal(s.telemetry?.crossfaderPosition,1);
        assert.equal(replay.activeRecording(a.segmentId,s.segmentEpoch),null);
        replay.advanceTo(12n*B);assert.equal(replay.snapshot().activeSegmentId,c.segmentId);
        replay.seekTo(3n*B);s=replay.snapshot();assert.equal(s.activeSegmentId,a.segmentId);assert.equal(s.telemetry?.decks[0].title,'Track 1');assert.equal(s.localTelemetryNs,B);
        const previous=s.segmentEpoch;replay.seekTo(4n*B);assert.equal(replay.activeRecording(a.segmentId,previous),null);
        replay.seekTo(7n*B);assert.equal(replay.snapshot().telemetry,null);
        replay.seekTo(16n*B);assert.equal(replay.snapshot().telemetryStatus,'ended');assert.equal(replay.snapshot().telemetry,null);
        let now=0n;replay.seekTo(0n);const transport=new StageS3OfflineReplayTransport(replay,()=>now);
        for(const speed of [0.25,0.5,1,2,4] as const){
            transport.restart();transport.setSpeed(speed);transport.seek(5n*B);transport.play();now+=4n*B;transport.tick();
            assert.equal(transport.snapshot().elapsedNs,BigInt(Math.min(16,5+4*speed))*B);
            transport.pause();const held=transport.snapshot().elapsedNs;now+=B;transport.tick();assert.equal(transport.snapshot().elapsedNs,held);
        }
        transport.seek(7n*B);transport.setSpeed(1);transport.play();now+=B;transport.tick();assert.equal(replay.snapshot().activeSegmentId,b.segmentId);
        transport.seek(16n*B);assert.equal(transport.snapshot().state,'ended');
        console.log('R8B real indexed composite state, gap, seek, epoch, all transport speeds and end behavior: PASS');
        // Source-local calibration sidecars are deliberately not authority.
        fs.writeFileSync(path.join(path.dirname(reconstructionSegmentPath(dir,a)),'sync.json'),'unrelated source calibration');replay.verify();
        const portable=path.join(root,'Portable');fs.cpSync(dir,portable,{recursive:true});
        const independent=await StageS3CompositeRecordingReplay.open(portable,decoderDirectory);independent.seekTo(9n*B);assert.equal(independent.snapshot().telemetry?.decks[0].title,'Track 2');
        const portableFile=path.join(portable,'reconstruction.json');fs.writeFileSync(portableFile,JSON.stringify({...manifest,segments:[{...a,alignmentAcceptedUtc:'2026-12-03T13:00:00.000Z'},b,c]}));
        assert.throws(()=>independent.snapshot(),/manifest_changed/);assert.throws(()=>independent.seekTo(0n),/invalidated/);
        const original=fs.readFileSync(reconstructionSegmentPath(dir,b));const changed=Buffer.from(original);const i=changed.indexOf('Track 2');assert.ok(i>=0);changed[i]=88;fs.writeFileSync(reconstructionSegmentPath(dir,b),changed);
        await assert.rejects(StageS3CompositeRecordingReplay.open(dir,decoderDirectory),/telemetry_identity_mismatch/);fs.writeFileSync(reconstructionSegmentPath(dir,b),original);
        const audioChanged=Buffer.from(originalAudio);audioChanged[44]^=1;fs.writeFileSync(audioFile,audioChanged);
        await assert.rejects(StageS3CompositeRecordingReplay.open(dir,decoderDirectory),/audio_identity_mismatch/);fs.writeFileSync(audioFile,originalAudio);
        save({...manifest,segments:[{...a,sourceSessionId:randomUUID()},b,c]});await assert.rejects(StageS3CompositeRecordingReplay.open(dir,decoderDirectory),/source_identity_mismatch/);save(manifest);
        if(decoderDirectory){
            const pair=resolveS3DecoderPaths(decoderDirectory),flacFile=path.join(dir,'Continuous Mix.flac');
            const env={...process.env};for(const key of Object.keys(env))if(key.toUpperCase()==='FFREPORT')delete env[key];
            execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-i',audioFile,'-c:a','flac',flacFile],{env,cwd:path.dirname(pair.ffmpeg),windowsHide:true,timeout:30000,maxBuffer:1024*1024});
            const flac=await inspectS3ReconstructionAudio(flacFile,decoderDirectory);assert.equal(flac.kind,'flac');assert.equal(flac.sampleFrames,audio.sampleFrames);
            save({...manifest,audio:flac});const flacReplay=await StageS3CompositeRecordingReplay.open(dir,decoderDirectory);flacReplay.seekTo(7n*B);assert.equal(flacReplay.snapshot().telemetry,null);assert.equal(flacReplay.durationNs,16n*B);
            save(manifest);console.log('R8B qualified real FLAC shared-source admission: PASS');
        }else console.log('R8B FLAC fixture: SKIPPED (no decoder directory supplied)');
        assert.deepEqual(fs.readFileSync(audioFile),originalAudio);
        manifest.segments.forEach((segment,index)=>assert.deepEqual(fs.readFileSync(reconstructionSegmentPath(dir,segment)),originalSegments[index]));
        console.log('R8B portable reload, source identity/content refusal, stale alignment and evidence preservation: PASS (hardware NONE)');
    }finally{fs.rmSync(root,{recursive:true,force:true});}
}
const args=process.argv.slice(2);assert.ok(args.length===0||(args.length===2&&args[0]==='--probe'),'Usage: s3-recording-reconstruction-test.js [--probe <decoder directory>]');
void test(args[1]).catch(error=>{console.error('R8B FAILED:',error);process.exitCode=1;});
