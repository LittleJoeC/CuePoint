import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { inspectS3RecordingHealthDetail } from './s3-recording-health-detail';
import type { S3RecordingHealthDetail } from './s3-recording-health-detail';
import { saveS3RecordingSync } from './s3-recording-sync-contract';
import type { S3SyncCalibration } from './s3-recording-sync-contract';
import { previewS3RecordingSyncV2 } from './s3-recording-sync-v2';
import { saveS3RecordingSyncV2 } from './s3-recording-sync-persistence';
import { resolveS3DecoderPaths } from './s3-audio-decoder-runtime';
import type { S3ProgressSink } from './s3-processing-progress';

function inspected(r:S3RecordingHealthDetail):Extract<S3RecordingHealthDetail,{status:'inspected'}>{
    if(r.status!=='inspected')throw new Error(r.reason);return r;
}
function wav():Buffer{
    const frames=88200,b=Buffer.alloc(44+frames*4);
    b.write('RIFF',0);b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);
    b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(2,22);
    b.writeUInt32LE(44100,24);b.writeUInt32LE(176400,28);b.writeUInt16LE(4,32);
    b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(frames*4,40);
    for(let i=0;i<frames;i++){b.writeInt16LE(Math.round(10000*Math.sin(i*.1)),44+i*4);b.writeInt16LE(Math.round(6000*Math.cos(i*.07)),46+i*4);}
    return b;
}
function snapshot(dir:string):string{
    return JSON.stringify(fs.readdirSync(dir).sort().map(n=>[n,createHash('sha256').update(fs.readFileSync(path.join(dir,n))).digest('hex')]));
}
async function test(decoderDirectory?:string):Promise<void>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7b2-health-'));
    const name='StageS3-2001-02-03T04-05-06-007Z-ab0001',dir=path.join(root,name),file=path.join(dir,name+'.jsonl');
    const mix=path.join(dir,'Mix.wav'),other=path.join(dir,'Other.wav'),mp3=path.join(dir,'Mix.mp3'),flac=path.join(dir,'Mix.flac'),sync=path.join(dir,'sync.json');
    const c:S3SyncCalibration={method:'manual_offset',offsetNs:'0',rateCorrectionPpb:0};
    const start={kind:'recordingStarted',generation:1,sourceSessionToken:2,format:'StageS1-compatible-telemetry',localElapsedNs:'0'};
    const end={kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'4000000000'};
    const telemetry=[start,end].map(x=>JSON.stringify(x)).join('\n')+'\n';
    const pcm=wav();
    const check=async(choice?:string,decoder?:string,signal?:AbortSignal,progress?:S3ProgressSink)=>
        inspected(await inspectS3RecordingHealthDetail(root,file,choice,decoder,signal,progress));
    try{
        fs.mkdirSync(dir);fs.writeFileSync(file,telemetry);
        let r=await check();assert.equal(r.audioValidation.status,'missing');assert.equal(r.calibration.status,'not_inspected');
        fs.writeFileSync(mp3,'research only');r=await check();assert.equal(r.audioValidation.status,'unsupported');
        fs.writeFileSync(mix,pcm);r=await check();assert.equal(r.base.audioDiscovery.status,'ambiguous');
        assert.equal(r.audioSelection.selected?.filename,'Mix.wav');assert.equal(r.audioValidation.status,'validated_wav');
        assert.equal(r.audioValidation.timeline?.sampleFrames,88200);assert.equal(r.calibration.status,'missing');
        assert.equal((await check('Mix.mp3')).audioValidation.status,'unsupported');
        assert.equal((await check('../Mix.wav')).audioValidation.status,'refused');
        fs.writeFileSync(other,pcm);assert.equal((await check()).audioValidation.status,'ambiguous');
        assert.equal((await check('Other.wav')).audioValidation.filename,'Other.wav');
        fs.unlinkSync(other);fs.unlinkSync(mp3);
        fs.writeFileSync(mix,'not a wav');r=await check();assert.equal(r.audioValidation.status,'refused');assert.equal(r.calibration.status,'not_inspected');
        fs.writeFileSync(mix,pcm);fs.writeFileSync(flac,'fixture');r=await check('Mix.flac');
        assert.equal(r.audioValidation.reason,'compressed_decoder_unavailable');assert.equal(r.calibration.status,'not_inspected');fs.unlinkSync(flac);
        console.log('R7B2 supported selection, MP3 refusal, ambiguity, corrupt WAV and unavailable decoder: PASS');

        const v1=saveS3RecordingSync(root,file,c);let before=snapshot(dir);r=await check();
        assert.deepEqual(r.calibration.sync,v1);assert.equal(snapshot(dir),before);
        fs.unlinkSync(sync);const v2=await previewS3RecordingSyncV2(root,file,c);
        await saveS3RecordingSyncV2(root,file,v2);before=snapshot(dir);r=await check();
        assert.deepEqual(r.calibration.sync,v2);assert.equal(snapshot(dir),before);assert.ok(!JSON.stringify(r).includes(root));
        const saved=fs.readFileSync(sync);fs.writeFileSync(sync,'{bad');before=snapshot(dir);
        assert.equal((await check()).calibration.status,'refused');assert.equal(snapshot(dir),before);fs.writeFileSync(sync,saved);
        const changed=Buffer.from(pcm);changed[44]^=1;fs.writeFileSync(mix,changed);before=snapshot(dir);
        r=await check();assert.equal(r.audioValidation.status,'validated_wav');assert.equal(r.calibration.status,'refused');
        assert.equal(snapshot(dir),before);fs.writeFileSync(mix,pcm);
        fs.writeFileSync(other,pcm);const otherSync=await previewS3RecordingSyncV2(root,file,c,'Other.wav');
        assert.equal((await check('Other.wav')).calibration.status,'missing');
        await saveS3RecordingSyncV2(root,file,otherSync,'Other.wav');before=snapshot(dir);
        assert.deepEqual((await check('Other.wav')).calibration.sync,otherSync);
        assert.deepEqual((await check('Mix.wav')).calibration.sync,v2);assert.equal(snapshot(dir),before);
        const scoped=path.join(dir,'sync.audio-'+createHash('sha256').update('Other.wav').digest('hex')+'.json');
        fs.writeFileSync(scoped,'{bad');assert.equal((await check('Other.wav')).calibration.status,'refused');
        assert.deepEqual((await check('Mix.wav')).calibration.sync,v2);fs.unlinkSync(scoped);fs.unlinkSync(other);
        console.log('R7B2 v1/v2 calibration, stale/invalid sidecars, independent audio binding and preservation: PASS');

        const invalid=[start,{...end,recordsBeforeFinish:99}].map(x=>JSON.stringify(x)).join('\n')+'\n';
        fs.writeFileSync(file,invalid);r=await check();assert.equal(r.base.strictTelemetry.status,'refused');
        assert.equal(r.calibration.reason,'strict_telemetry_unavailable');fs.writeFileSync(file,telemetry);
        const abort=new AbortController();abort.abort();
        assert.equal((await inspectS3RecordingHealthDetail(root,file,undefined,undefined,abort.signal)).status,'refused');
        let mutated=false;
        const stale=await inspectS3RecordingHealthDetail(root,file,undefined,undefined,undefined,()=>{
            if(!mutated){mutated=true;fs.appendFileSync(file,'\n');}
        });
        assert.ok(mutated);assert.equal(stale.status,'refused');fs.writeFileSync(file,telemetry);
        const flat=path.join(root,'StageS3-legacy.jsonl');fs.writeFileSync(flat,telemetry);
        r=inspected(await inspectS3RecordingHealthDetail(root,flat));assert.equal(r.base.layout,'legacy_flat');
        assert.equal(r.audioValidation.status,'missing');assert.equal(r.calibration.status,'not_inspected');
        console.log('R7B2 strict telemetry gate, cancellation, source change refusal and legacy flat: PASS');
        if(decoderDirectory){
            const pair=resolveS3DecoderPaths(decoderDirectory),env={...process.env};
            for(const key of Object.keys(env))if(key.toUpperCase()==='FFREPORT')delete env[key];
            execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-i',mix,'-c:a','flac',flac],
                {env,cwd:path.dirname(pair.ffmpeg),windowsHide:true,timeout:30000,maxBuffer:1024*1024});
            r=await check('Mix.flac',decoderDirectory);assert.equal(r.audioValidation.status,'decoded_flac');
            assert.equal(r.audioValidation.timeline?.sampleFrames,88200);assert.equal(r.calibration.status,'missing');
            const f=await previewS3RecordingSyncV2(root,file,c,'Mix.flac',decoderDirectory);
            await saveS3RecordingSyncV2(root,file,f,'Mix.flac',decoderDirectory);before=snapshot(dir);
            r=await check('Mix.flac',decoderDirectory);assert.deepEqual(r.calibration.sync,f);assert.equal(snapshot(dir),before);
            console.log('R7B2 real FLAC decoded evidence, scoped calibration and original preservation: PASS');
        }else console.log('R7B2 physical FLAC decoder test: NOT RUN (no --probe directory)');
        console.log('Stage S3-R7B2 recording health detail: PASS (hardware NONE)');
    }finally{fs.rmSync(root,{recursive:true,force:true});}
}
if(require.main===module){
    const args=process.argv.slice(2);
    if(args.length!==0&&(args.length!==2||args[0]!=='--probe')){console.error('Usage: s3-recording-health-detail-test.js [--probe <absolute decoder directory>]');process.exitCode=1;}
    else void test(args[1]).catch(error=>{console.error('Stage S3-R7B2 FAILED:',error);process.exitCode=1;});
}
