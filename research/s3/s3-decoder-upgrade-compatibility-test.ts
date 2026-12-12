import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { resolveS3DecoderPaths, S3DecoderExecution } from './s3-audio-decoder-runtime';
import { admitS3HistoricalAudio, matchesS3FlacAdmission, verifyS3QualifiedDecoderExecution } from './s3-flac-decoder-compatibility';
import { previewS3RecordingSyncV2, verifyS3RecordingSyncV2Preview } from './s3-recording-sync-v2';
import type { S3SyncAudioIdentity } from './s3-recording-sync-v2';
import { readS3RecordingSyncVersioned, saveS3RecordingSyncV2 } from './s3-recording-sync-persistence';
import { captureS3VersionedCalibration, replaceS3VersionedCalibration } from './s3-recording-sync-replacement';
import { S3VersionedReplayAudioSession } from './s3-versioned-replay-audio-session';
import { S3VersionedReplayAudioSource } from './s3-versioned-replay-audio-source';
import { S3VersionedReplaySavedBinding } from './s3-versioned-replay-saved-binding';
import { planS3VersionedReplayAudio } from './s3-versioned-replay-audio-clock';
import { StageS3CompositeRecordingReplay } from './s3-composite-recording-replay';
import { previewS3ReconstructionInWorker } from './s3-reconstruction-preview';
import { publishS3Reconstruction } from './s3-reconstruction-publication';
import type { S3RecordingReconstructionV1, S3ReconstructionSegmentV1 } from './s3-recording-reconstruction-contract';
import type { S3ReplayTransportSnapshot } from './s3-offline-replay-transport';
const ORIGINAL='N-112110-g5acc3c4cff-20230917',REPLACEMENT='N-128274-g83572f1315-20261101';
const RATE=44100,FRAMES=RATE*5+17,UTC='2026-12-03T12:00:00.000Z';
const runtime={platform:'win32',electron:'45.5.0',chrome:'156.0.8078.109'};
const transport:S3ReplayTransportSnapshot={state:'playing',speed:1,elapsedNs:500000000n,durationNs:2000000000n};
function freeze<T extends S3SyncAudioIdentity>(id:T):T {if(id.decoder)Object.freeze(id.decoder);return Object.freeze(id);}
function wav():Buffer{
    const b=Buffer.alloc(44+FRAMES*4);b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);
    b.writeUInt16LE(1,20);b.writeUInt16LE(2,22);b.writeUInt32LE(RATE,24);b.writeUInt32LE(RATE*4,28);b.writeUInt16LE(4,32);b.writeUInt16LE(16,34);
    b.write('data',36);b.writeUInt32LE(FRAMES*4,40);
    for(let i=0;i<FRAMES;i++){b.writeInt16LE(Math.round(14000*Math.sin(i*.11)),44+4*i);b.writeInt16LE(Math.round(9000*Math.cos(i*.07)),46+4*i);}return b;
}
function recording(root:string,n:number){
    const stem=`StageS3-2026-12-03T12-00-0${n}-000Z-12345${n}`,folder=path.join(root,stem),name=stem+'.jsonl',file=path.join(folder,name);fs.mkdirSync(folder);
    const rows=[{kind:'recordingStarted',generation:1,localElapsedNs:'0',format:'StageS1-compatible-telemetry',utc:`2026-12-03T12:00:0${n}.000Z`},
        {kind:'connected',generation:1,localElapsedNs:'0',deviceToken:'fixture-device'},
        {kind:'trackLoaded',generation:1,localElapsedNs:'0',deck:'1A',networkPath:'net://fixture-'+n,title:'Fixture '+n},
        {kind:'finished',generation:1,localElapsedNs:'2000000000',recordsBeforeFinish:3}];
    const bytes=Buffer.from(rows.map(x=>JSON.stringify(x)).join('\n')+'\n');fs.writeFileSync(file,bytes);
    return {file,folder,name,bytes,sidecar:path.join(folder,'sync.json')};
}
function encode(dir:string,input:string,out:string,extra:string[]=[]){
    const pair=resolveS3DecoderPaths(dir),env={...process.env};for(const k of Object.keys(env))if(k.toUpperCase()==='FFREPORT')delete env[k];
    execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-i',input,...extra,'-c:a','flac',out],
        {cwd:path.dirname(pair.ffmpeg),env,windowsHide:true,timeout:30000,maxBuffer:1024*1024});
}
async function synthetic(){
    const id:S3SyncAudioIdentity=freeze({filename:'Mix.wav',bytes:100,sha256:'a'.repeat(64),channels:2,sampleRate:44100,sampleFrames:14,
        kind:'wav',timelinePolicy:'native_pcm_frames',extentEvidence:'native_pcm_extent',decoder:null});
    assert.equal(await admitS3HistoricalAudio(id,structuredClone(id)),null);
    const copy={...id,filename:'Other.wav'};await assert.rejects(admitS3HistoricalAudio(copy,id));
    assert.equal(await admitS3HistoricalAudio(copy,id,undefined,undefined,'shared_audio'),null);
    await assert.rejects(admitS3HistoricalAudio({...id,sha256:'b'.repeat(64)},id,undefined,undefined,'shared_audio'));
    assert.equal(matchesS3FlacAdmission({verify:()=>{},invalidate:()=>{}},id,id),false);
    const aborted=new AbortController();aborted.abort();await assert.rejects(admitS3HistoricalAudio(id,id,undefined,aborted.signal),/decode_cancelled/);
    console.log('Decoder compatibility exact identity, scoped filename, forged admission and cancellation controls: PASS');
}
async function direction(base:string,oldDir:string,newDir:string,oldVersion:string,newVersion:string,staleTest:boolean){
    fs.mkdirSync(base);const root=path.join(base,'recordings');fs.mkdirSync(root);
    const a=recording(root,1),b=recording(root,2),pcm=wav(),input=path.join(base,'input.wav');fs.writeFileSync(input,pcm);
    const audio=path.join(a.folder,'Mix.flac'),renamed=path.join(b.folder,'Renamed.flac');encode(oldDir,input,audio);fs.copyFileSync(audio,renamed);
    const originalAudio=fs.readFileSync(audio),offset={method:'manual_offset' as const,offsetNs:'-125000000',rateCorrectionPpb:0},
        offsetB={method:'manual_offset' as const,offsetNs:'-2250000000',rateCorrectionPpb:0};
    const historical=await previewS3RecordingSyncV2(root,a.file,offset,'Mix.flac',oldDir),
        historicalB=await previewS3RecordingSyncV2(root,b.file,offsetB,'Renamed.flac',oldDir);
    assert.equal(historical.audio.decoder?.version,oldVersion);
    await saveS3RecordingSyncV2(root,a.file,historical,'Mix.flac',oldDir);await saveS3RecordingSyncV2(root,b.file,historicalB,'Renamed.flac',oldDir);
    const oldBytes=fs.readFileSync(a.sidecar),oldB=fs.readFileSync(b.sidecar);
    assert.deepEqual((await readS3RecordingSyncVersioned(root,a.file,'Mix.flac',oldDir)).sync,historical);
    assert.deepEqual((await readS3RecordingSyncVersioned(root,a.file,'Mix.flac',newDir)).sync,historical);
    const current=await previewS3RecordingSyncV2(root,a.file,offset,'Mix.flac',newDir);
    assert.equal(current.audio.decoder?.version,newVersion);assert.notDeepEqual(current.audio,historical.audio);
    assert.deepEqual(await verifyS3RecordingSyncV2Preview(root,a.file,current,'Mix.flac',newDir),current);
    await assert.rejects(verifyS3RecordingSyncV2Preview(root,a.file,historical,'Mix.flac',newDir),/binding_mismatch/);
    assert.deepEqual(fs.readFileSync(a.sidecar),oldBytes);
    console.log(`${oldVersion} -> ${newVersion}: historical read preserved, strict current preview: PASS`);
    // Actual, independently prepared source and saved binding. The pure clock
    // cannot be tricked into accepting caller-supplied flags or different IDs.
    const source=await S3VersionedReplayAudioSource.loadSupportedInWorker(root,a.file,1,'Mix.flac',newDir);
    let binding:S3VersionedReplaySavedBinding|undefined;
    try{
        assert.equal(source.status.status,'delivery_ready',source.status.reason??'');
        binding=await S3VersionedReplaySavedBinding.load(root,a.file,1,source,newDir);assert.equal(binding.status.status,'available',binding.status.reason??'');
        const accepted=binding.currentBinding(1);assert.ok(accepted?.compatibility);assert.deepEqual(accepted.sync,historical);
        assert.deepEqual(source.status.identity,current.audio);assert.equal(binding.currentBinding(2),null);
        const project=(v:typeof accepted|null)=>planS3VersionedReplayAudio(1,a.name,transport,source.status,v);
        assert.equal(project(accepted).targetSeconds,.625);assert.equal(project(accepted).shouldPlay,true);
        assert.equal(project({...accepted,compatibility:undefined}).url,null);
        assert.equal(project({...accepted,compatibility:{verify:()=>{},invalidate:()=>{}}}).url,null);
        assert.equal(project({...accepted,sync:structuredClone(accepted.sync)}).url,null);
        assert.equal(planS3VersionedReplayAudio(1,a.name,transport,source.status,{...accepted,mode:'preview_only'}).url,null);
        assert.deepEqual(fs.readFileSync(a.sidecar),oldBytes);
        binding.dispose();assert.equal(project(accepted).url,null);
    }finally{binding?.dispose();await source.disposeAndWait();}
    // Actual worker-produced reconstruction anchors use identical content
    // under DIFFERENT basenames, as the existing shared-audio rule permits.
    const measured=await previewS3ReconstructionInWorker(root,{owner:a.name,audio:'Mix.flac',segments:[a.name,b.name]},newDir);
    assert.ok(measured.status==='available',JSON.stringify(measured));assert.deepEqual(measured.audioIdentity,current.audio);
    assert.deepEqual(measured.segments.map(s=>s.calibrationOffsetNs),[offset.offsetNs,offsetB.offsetNs]);
    assert.deepEqual(measured.segments.map(s=>s.anchorOffsetNs),[offset.offsetNs,offsetB.offsetNs]);
    assert.ok(measured.peaks.some(x=>x<0)&&measured.peaks.some(x=>x>0));
    assert.deepEqual(fs.readFileSync(a.sidecar),oldBytes);assert.deepEqual(fs.readFileSync(b.sidecar),oldB);
    // Publish an actual manifest with the historical decoder, then independently
    // admit it with the other pair. No migration or fabricated provenance.
    const manifest:S3RecordingReconstructionV1={format:'StageS3-recording-reconstruction',version:1,reconstructionId:randomUUID(),createdUtc:UTC,
        audio:historical.audio,segments:[historical,historicalB].map<S3ReconstructionSegmentV1>(s=>({segmentId:randomUUID(),sourceSessionId:null,telemetry:s.telemetry,
            calibration:s.calibration,alignmentAcceptedUtc:UTC,trimStartAudioNs:null,trimEndAudioNs:null}))};
    const published=await publishS3Reconstruction({root,sourceRoot:root,destinationName:'Historical reconstruction',audioFile:audio,manifest},()=>{},oldDir);
    const manifestPath=path.join(published.directory,'reconstruction.json'),manifestBytes=fs.readFileSync(manifestPath);
    const before=await StageS3CompositeRecordingReplay.open(published.directory,oldDir),after=await StageS3CompositeRecordingReplay.open(published.directory,newDir);
    assert.deepEqual(after.manifest,manifest);assert.deepEqual(after.currentAudioIdentity,current.audio);
    assert.deepEqual(after.timeline,before.timeline);assert.equal(after.durationNs,before.durationNs);
    for(const t of [0n,500000000n,2150000000n,2500000000n,4500000000n]){before.seekTo(t);after.seekTo(t);
        assert.equal(after.snapshot().activeSegmentId,before.snapshot().activeSegmentId);assert.equal(after.snapshot().localTelemetryNs,before.snapshot().localTelemetryNs);}
    const delivery=S3VersionedReplayAudioSource.fromReconstruction(after,2);
    try{assert.deepEqual(delivery.status.identity,current.audio);assert.equal(delivery.status.identity?.decoder?.version,newVersion);}
    finally{await delivery.disposeAndWait();}
    assert.deepEqual(fs.readFileSync(manifestPath),manifestBytes);
    console.log('Historical reconstruction replay, current delivery provenance, shared-name anchors and preserved manifest: PASS');
    // Exercise actual session/worker, not just the pure clock or read helper.
    const owner=S3VersionedReplayAudioSession.start(root,a.file,3,'Mix.flac',newDir,runtime);
    try{
        await owner.ready();assert.equal(owner.status().saved.status,'available',owner.status().saved.reason??'');
        assert.deepEqual(owner.status().saved.sync,historical);assert.deepEqual(owner.status().audio?.identity,current.audio);
        assert.equal(owner.plans(transport).saved.targetSeconds,.625);
        const overview=await owner.openFlacWaveform(3);assert.equal(overview.timeline.sampleFrames,FRAMES);
        const detail=await owner.readFlacWaveform(3,100,120,1);
        for(let i=0;i<20;i++)for(let c=0;c<2;c++){const sample=pcm.readInt16LE(44+4*(i+100)+2*c)/32768;
            assert.equal(detail.level.peaks[4*i+2*c],sample);assert.equal(detail.level.peaks[4*i+2*c+1],sample);}
        assert.deepEqual(fs.readFileSync(a.sidecar),oldBytes);
        const revision=await captureS3VersionedCalibration(root,a.file,'Mix.flac',newDir);
        await assert.rejects(replaceS3VersionedCalibration(root,a.file,revision,historical,'Mix.flac',newDir));
        assert.deepEqual(fs.readFileSync(a.sidecar),oldBytes);
        const preview=await owner.beginRecalibration(3);assert.equal(preview.mode,'replace');assert.equal(preview.sync.version,2);
        if(preview.sync.version!==2)throw Error('expected v2');assert.deepEqual(preview.sync.audio,current.audio);
        assert.deepEqual(preview.sync.calibration,offset);
        const edit=await owner.setOffset(3,preview.revision,'-0.25');assert.deepEqual(fs.readFileSync(a.sidecar),oldBytes);
        const saved=await owner.save(3,edit.revision);assert.equal(saved.mode,'replace');if(saved.mode!=='replace')throw Error('replacement refused');
        assert.deepEqual(saved.sync,edit.sync);assert.deepEqual(fs.readFileSync(path.join(a.folder,saved.backupFilename)),oldBytes);
        assert.equal(owner.status().saved.status,'available');assert.deepEqual(owner.status().saved.sync,edit.sync);
        assert.equal(owner.plans(transport).saved.targetSeconds,.75);
    }finally{await owner.close();}
    console.log('Real calibration worker strict current preview, exact waveform, protected replacement and backup: PASS');
    // Nonzero correction is preserved on read and continues to be refused
    // by the explicit manual offset replacement workflow.
    const drift=await previewS3RecordingSyncV2(root,a.file,{method:'manual_two_point',offsetNs:'-125000000',rateCorrectionPpb:100},'Mix.flac',oldDir);
    const replacementBytes=fs.readFileSync(a.sidecar);fs.writeFileSync(a.sidecar,JSON.stringify(drift)+'\n');
    const driftBytes=fs.readFileSync(a.sidecar),driftOwner=S3VersionedReplayAudioSession.start(root,a.file,4,'Mix.flac',newDir,runtime);
    try{await driftOwner.ready();assert.deepEqual(driftOwner.status().saved.sync,drift);assert.equal(driftOwner.plans(transport).saved.playbackRate,1/(1+100/1e9));
        await assert.rejects(driftOwner.beginRecalibration(4));assert.deepEqual(fs.readFileSync(a.sidecar),driftBytes);}
    finally{await driftOwner.close();fs.writeFileSync(a.sidecar,replacementBytes);}
    // Malformed identity / unexpected fields and unsupported profile changes
    // must not be normalized away, even for the qualified decoder pair.
    const execution=S3DecoderExecution.capture(newDir),h=historical.audio,n=current.audio;
    assert.ok(h.kind==='flac'&&n.kind==='flac');
    for(const altered of [freeze({...h,filename:'Renamed.flac'}),freeze({...h,bytes:h.bytes+1}),freeze({...h,sha256:'f'.repeat(64)}),
        freeze({...h,sampleFrames:h.sampleFrames+1}),freeze({...h,sampleRate:48000}),freeze({...h,channels:1}),
        freeze({...h,decoder:{...h.decoder,version:'unknown'}}),freeze({...h,decoder:{...h.decoder,configurationSha256:'c'.repeat(64)}}),
        freeze({...h,decoder:{...h.decoder,nativeSampleFormat:'s32'}}),freeze({...h,decoder:{...h.decoder,flacDeclaredFrames:null}}),
        freeze({...h,decoder:{...h.decoder,mp3TrimmedFrames:0}}),freeze({...h,decoder:{...h.decoder,extra:true}}),freeze({...h,extra:true})])
        await assert.rejects(admitS3HistoricalAudio(altered,n,execution));
    await assert.rejects(admitS3HistoricalAudio(freeze({...h,channels:1}),freeze({...n,channels:1}),execution));
    await assert.rejects(admitS3HistoricalAudio(freeze({...h,kind:'mp3'}),freeze({...n,kind:'mp3'}),execution));
    const valid=await admitS3HistoricalAudio(h,n,execution);assert.ok(valid&&matchesS3FlacAdmission(valid,h,n));valid.invalidate();
    assert.equal(matchesS3FlacAdmission(valid,h,n),false);
    // Persisted inputs, not merely constructed comparison objects.
    fs.writeFileSync(a.sidecar,oldBytes);
    fs.writeFileSync(a.sidecar,JSON.stringify({...historical,unexpected:true}));assert.equal((await readS3RecordingSyncVersioned(root,a.file,'Mix.flac',newDir)).status,'refused');
    fs.writeFileSync(a.sidecar,oldBytes);fs.appendFileSync(a.file,'\n');assert.equal((await readS3RecordingSyncVersioned(root,a.file,'Mix.flac',newDir)).status,'refused');fs.writeFileSync(a.file,a.bytes);
    fs.appendFileSync(audio,'x');assert.equal((await readS3RecordingSyncVersioned(root,a.file,'Mix.flac',newDir)).status,'refused');fs.writeFileSync(audio,originalAudio);
    const mono=path.join(a.folder,'Mono.flac');encode(oldDir,input,mono,['-ac','1']);
    const monoSync=await previewS3RecordingSyncV2(root,a.file,offset,'Mono.flac',oldDir);assert.equal(monoSync.audio.channels,1);
    await saveS3RecordingSyncV2(root,a.file,monoSync,'Mono.flac',oldDir);
    assert.equal((await readS3RecordingSyncVersioned(root,a.file,'Mono.flac',oldDir)).status,'available');
    assert.equal((await readS3RecordingSyncVersioned(root,a.file,'Mono.flac',newDir)).status,'refused');
    console.log('Unqualified profile/provenance, altered content/telemetry, malformed properties and preserved drift: PASS');
    if(staleTest){
        // Mutate only a disposable copy of the qualified replacement pair.
        const pair=resolveS3DecoderPaths(newDir),copy=path.join(base,'decoder copy');fs.mkdirSync(copy);
        for(const exe of [pair.ffmpeg,pair.ffprobe])fs.copyFileSync(exe,path.join(copy,path.basename(exe)));
        const staleSource=await S3VersionedReplayAudioSource.loadSupportedInWorker(root,a.file,5,'Mix.flac',copy);
        let staleBinding:S3VersionedReplaySavedBinding|undefined;
        try{
            staleBinding=await S3VersionedReplaySavedBinding.load(root,a.file,5,staleSource,copy);const old=staleBinding.currentBinding(5);assert.ok(old?.compatibility);
            const staleReplay=await StageS3CompositeRecordingReplay.open(published.directory,copy);
            const captured=S3DecoderExecution.capture(copy);fs.appendFileSync(path.join(copy,'ffprobe.exe'),'changed');
            assert.throws(()=>captured.verify(),/decoder_execution_changed/);
            assert.equal(staleBinding.currentBinding(5),null);assert.equal(planS3VersionedReplayAudio(5,a.name,transport,staleSource.status,old).url,null);
            assert.throws(()=>staleReplay.verify(),/decoder_execution_changed/);
            await assert.rejects(verifyS3QualifiedDecoderExecution(copy,newVersion),/fingerprint_mismatch: ffprobe/);
            fs.copyFileSync(resolveS3DecoderPaths(oldDir).ffprobe,path.join(copy,'ffprobe.exe'));
            await assert.rejects(verifyS3QualifiedDecoderExecution(copy,newVersion),/fingerprint_mismatch: ffprobe/);
            fs.copyFileSync(pair.ffprobe,path.join(copy,'ffprobe.exe'));fs.appendFileSync(path.join(copy,'ffmpeg.exe'),'changed');
            await assert.rejects(verifyS3QualifiedDecoderExecution(copy,newVersion),/fingerprint_mismatch: ffmpeg/);
            assert.equal(staleBinding.currentBinding(5),null);assert.throws(()=>staleReplay.verify(),/invalidated/);
        }finally{staleBinding?.dispose();await staleSource.disposeAndWait();}
        console.log('Both executable fingerprints, altered/mixed pairs and stale admitted replay refusal: PASS');
    }
    assert.deepEqual(fs.readFileSync(a.sidecar),oldBytes);assert.deepEqual(fs.readFileSync(b.sidecar),oldB);
    assert.deepEqual(fs.readFileSync(manifestPath),manifestBytes);assert.deepEqual(fs.readFileSync(audio),originalAudio);assert.deepEqual(fs.readFileSync(renamed),originalAudio);
    assert.deepEqual(fs.readFileSync(a.file),a.bytes);assert.deepEqual(fs.readFileSync(b.file),b.bytes);
    console.log('Decoder transition source and historical document preservation: PASS');
}
async function main(){
    const args=process.argv.slice(2);await synthetic();
    if(!args.length)return;
    if(args.length===2&&args[0]==='--verify-replacement'){
        console.log(JSON.stringify(await verifyS3QualifiedDecoderExecution(args[1],REPLACEMENT),null,2));console.log('Exact replacement decoder qualification: PASS');return;
    }
    assert.ok(args.length===3&&args[0]==='--compare','Usage: s3-decoder-upgrade-compatibility-test.js [--compare <original dir> <replacement dir> | --verify-replacement <dir>]');
    const old=args[1],next=args[2];assert.notEqual(path.resolve(old),path.resolve(next));
    console.log(JSON.stringify(await verifyS3QualifiedDecoderExecution(old,ORIGINAL),null,2));
    console.log(JSON.stringify(await verifyS3QualifiedDecoderExecution(next,REPLACEMENT),null,2));
    const base=fs.mkdtempSync(path.join(os.tmpdir(),'cuepoint-decoder-upgrade-'));
    try{await direction(path.join(base,'forward'),old,next,ORIGINAL,REPLACEMENT,true);
        await direction(path.join(base,'reverse'),next,old,REPLACEMENT,ORIGINAL,false);}
    finally{fs.rmSync(base,{recursive:true,force:true});}
    console.log('Bidirectional qualified FLAC decoder upgrade compatibility: PASS (hardware NONE)');
}
void main().catch(error=>{console.error('Decoder upgrade compatibility FAILED:',error);process.exitCode=1;});
