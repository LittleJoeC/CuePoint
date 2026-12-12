import * as assert from 'node:assert/strict';
import { reportS3Progress } from './s3-processing-progress';
import type { S3ProgressSink, S3ProcessingProgress } from './s3-processing-progress';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { readSidecar, readS3RecordingSyncVersioned, sourceGuard, resolveS3VersionedSyncPath } from './s3-recording-sync-persistence';
import type { S3VersionedRecordingSync, S3VersionedSyncReadResult } from './s3-recording-sync-persistence';
import { S3VersionedReplayAudioSource } from './s3-versioned-replay-audio-source';
import { previewS3RecordingSync } from './s3-recording-sync-contract';
import { previewS3RecordingSyncV2 } from './s3-recording-sync-v2';
import { resolveS3DecoderPaths } from './s3-audio-decoder-runtime';
import type { S3FlacCompatibilityAdmission } from './s3-flac-decoder-compatibility';

// R6F2: read-only, worker-validated saved calibration for an already admitted
// supported audio source. No browser-supplied paths or identities, no writes,
// automatic migration or playback authority. Owner controls the session epoch.
type Job = Readonly<{root:string;recording:string;choice:string;directory?:string;reportProgress?:boolean}>;
export type S3SavedReplayBinding = Readonly<{
    sessionToken:number; mode:'validated'; sync:S3VersionedRecordingSync; compatibility?:S3FlacCompatibilityAdmission;
}>;
function notCancelled(signal?:AbortSignal):void {assert.ok(!signal?.aborted,'decode_cancelled');}
function readInWorker(job:Job,signal?:AbortSignal,progress?:S3ProgressSink):Promise<S3VersionedSyncReadResult> {
    notCancelled(signal);
    return new Promise((resolve,reject)=>{
        const worker=new Worker(__filename,{workerData:job});
        let reply:S3VersionedSyncReadResult|undefined,failure:Error|undefined;
        const cancel=()=>{try{worker.postMessage('cancel');}catch{/* Worker may already be exiting. */}};
        worker.on('message',(value:S3VersionedSyncReadResult|{kind:'progress';value:S3ProcessingProgress})=>{
            if('kind' in value){if(!signal?.aborted)reportS3Progress(progress,value.value);return;}
            reply=value;
        });
        worker.once('error',error=>{failure=error instanceof Error?error:new Error(String(error));});
        worker.once('exit',code=>{
            signal?.removeEventListener('abort',cancel);
            if(signal?.aborted){reject(Error('decode_cancelled'));return;}
            if(code!==0||failure||!reply){reject(failure??Error('saved_binding_worker_failed'));return;}
            resolve(reply);
        });
        signal?.addEventListener('abort',cancel,{once:true});
        if(signal?.aborted)cancel();
    });
}
function freezeSync(sync:S3VersionedRecordingSync):S3VersionedRecordingSync {
    Object.freeze(sync.telemetry);Object.freeze(sync.calibration);
    if(sync.version===1)Object.freeze(sync.wav);
    else {if(sync.audio.decoder)Object.freeze(sync.audio.decoder);Object.freeze(sync.audio);}
    return Object.freeze(sync);
}
export class S3VersionedReplaySavedBinding {
    #invalid=false;
    private constructor(public readonly status:S3VersionedSyncReadResult,
        private readonly token:number,private readonly verify?:()=>void,private readonly compatibility?:S3FlacCompatibilityAdmission){}
    static async load(root:string,recording:string,token:number,source:S3VersionedReplayAudioSource,
        directory?:string,signal?:AbortSignal,progress?:S3ProgressSink):Promise<S3VersionedReplaySavedBinding> {
        const refuse=(status:'missing'|'ambiguous'|'refused',reason:string)=>new S3VersionedReplaySavedBinding(
            Object.freeze({status,reason,sync:null}),token);
        try {
            notCancelled(signal);
            const audio=source.status;
            if(!Number.isSafeInteger(token)||token<1||audio.status!=='delivery_ready'||
                audio.url!==`/api/replay/audio/${token}`||!source.isCurrent())return refuse('refused','no_current_audio_source');
            if(audio.identity.kind!=='wav'&&audio.identity.kind!=='flac')return refuse('refused','unsupported_recording_audio_format');
            root=path.resolve(root);recording=path.resolve(recording);
            const {found,guard}=sourceGuard(root,recording,audio.filename);
            assert.ok(guard&&found.selectedPath,'saved_binding_source_changed');
            assert.equal(guard.selected.filename,audio.identity.filename);
            assert.equal(guard.selected.bytes,audio.identity.bytes);
            assert.equal(guard.selected.formatHint,audio.identity.kind);
            const sidecar=resolveS3VersionedSyncPath(root,recording,audio.filename);
            const original=readSidecar(sidecar);
            if(!original)return refuse('missing','no_calibration');
            const verify=()=>{
                assert.ok(source.isCurrent(),'saved_binding_source_changed');guard.verify();
                assert.equal(resolveS3VersionedSyncPath(root,recording,audio.filename),sidecar,'sync_sidecar_location_changed');
                const now=readSidecar(sidecar);
                assert.ok(now&&now.identity===original.identity&&now.bytes.equals(original.bytes),'saved_binding_sidecar_changed');
            };
            verify();notCancelled(signal);
            const reply=await readInWorker({root,recording,choice:audio.filename,directory,reportProgress:!!progress},signal,progress);
            notCancelled(signal);verify();
            if(reply.status!=='available')return refuse('refused',reply.reason);
            const sync=freezeSync(reply.sync),id=audio.identity;
            let compatibility:S3FlacCompatibilityAdmission|null=null;
            assert.deepEqual(sync,JSON.parse(original.bytes.toString('utf8')),'saved_binding_sidecar_mismatch');
            assert.equal(sync.telemetry.filename,path.basename(recording));
            if(sync.version===1){
                assert.equal(id.kind,'wav');
                const {filename,bytes,sha256,sampleRate,sampleFrames}=id;
                assert.deepEqual(sync.wav,{filename,bytes,sha256,sampleRate,sampleFrames});
            }else{assert.equal(sync.version,2);compatibility=await source.admitHistoricalAudio(sync.audio,signal);}
            verify();notCancelled(signal);compatibility?.verify();
            return new S3VersionedReplaySavedBinding(Object.freeze({status:'available',reason:null,sync}),token,verify,compatibility??undefined);
        }catch{return refuse('refused',signal?.aborted?'decode_cancelled':'saved_binding_validation_failed');}
    }
    // Recheck before using a binding. Once stale, never revive this instance,
    // even if a sidecar is later restored. Status is the historical load result.
    currentBinding(token:number):S3SavedReplayBinding|null {
        if(this.#invalid||token!==this.token||this.status.status!=='available'||!this.verify)return null;
        try{this.verify();this.compatibility?.verify();return Object.freeze({sessionToken:token,mode:'validated',sync:this.status.sync,
            ...(this.compatibility?{compatibility:this.compatibility}:{})});}
        catch{this.dispose();return null;}
    }
    dispose():void {this.#invalid=true;this.compatibility?.invalidate();}
}

async function test(directory?:string):Promise<void> {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'s3-saved-binding-'));
    const name='StageS3-2000-01-01T00-00-00-000Z-a00001',dir=path.join(root,name),recording=path.join(dir,name+'.jsonl');
    const wav=path.join(dir,'Mix.wav'),flac=path.join(dir,'Mix.flac'),mp3=path.join(dir,'Research.mp3'),sidecar=path.join(dir,'sync.json');
    const telemetry=[{kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
        {kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'4000000000'}].map(x=>JSON.stringify(x)).join('\n')+'\n';
    const c={method:'manual_offset' as const,offsetNs:'-100000000',rateCorrectionPpb:0};
    const frames=88217,pcm=Buffer.alloc(44+frames*4);
    pcm.write('RIFF',0);pcm.writeUInt32LE(pcm.length-8,4);pcm.write('WAVEfmt ',8);pcm.writeUInt32LE(16,16);
    pcm.writeUInt16LE(1,20);pcm.writeUInt16LE(2,22);pcm.writeUInt32LE(44100,24);pcm.writeUInt32LE(176400,28);
    pcm.writeUInt16LE(4,32);pcm.writeUInt16LE(16,34);pcm.write('data',36);pcm.writeUInt32LE(frames*4,40);
    for(let i=0;i<frames;i++){pcm.writeInt16LE(Math.round(10000*Math.sin(i*.11)),44+i*4);pcm.writeInt16LE(Math.round(8000*Math.cos(i*.07)),46+i*4);}
    let source:S3VersionedReplayAudioSource|undefined;
    const saveFixture=(sync:S3VersionedRecordingSync)=>fs.writeFileSync(sidecar,JSON.stringify(sync,null,2)+'\n');
    try {
        fs.mkdirSync(dir);fs.writeFileSync(recording,telemetry);fs.writeFileSync(wav,pcm);
        if(directory){const pair=resolveS3DecoderPaths(directory),env={...process.env};
            for(const k of Object.keys(env))if(k.toUpperCase()==='FFREPORT')delete env[k];
            for(const [file,args] of [[flac,['-c:a','flac']],[mp3,['-c:a','libmp3lame','-b:a','320k']]] as const)
                execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-i',wav,...args,file],
                    {env,cwd:path.dirname(pair.ffmpeg),windowsHide:true,timeout:30000,maxBuffer:1024*1024});}
        source=await S3VersionedReplayAudioSource.loadSupportedInWorker(root,recording,7,'Mix.wav',directory);
        assert.equal(source.status.status,'delivery_ready',source.status.reason??'');
        const load=(signal?:AbortSignal,token=7)=>S3VersionedReplaySavedBinding.load(root,recording,token,source!,directory,signal);
        assert.equal((await load()).status.reason,'no_calibration');assert.equal((await load(undefined,8)).status.reason,'no_current_audio_source');
        assert.ok(!fs.existsSync(sidecar));
        const v1=previewS3RecordingSync(root,recording,c,'Mix.wav');
        const v2=await previewS3RecordingSyncV2(root,recording,c,'Mix.wav',directory);
        for(const sync of [v1,v2]){
            saveFixture(sync);const bytes=fs.readFileSync(sidecar);const b=await load();
            assert.equal(b.status.status,'available',b.status.reason??'');assert.deepEqual(b.currentBinding(7),{sessionToken:7,mode:'validated',sync});
            assert.ok(Object.isFrozen(b.status.sync)&&Object.isFrozen(b.status.sync?.calibration));assert.equal(b.currentBinding(8),null);
            assert.deepEqual(fs.readFileSync(sidecar),bytes);b.dispose();assert.equal(b.currentBinding(7),null);
        }
        console.log('R6F2 worker-validated v1/v2 WAV binding, missing sidecar, epoch checks and read-only behavior: PASS');
        const old=await load();fs.appendFileSync(sidecar,'\n');assert.equal(old.currentBinding(7),null);saveFixture(v2);assert.equal(old.currentBinding(7),null);
        const changed=load();fs.appendFileSync(sidecar,'\n');assert.equal((await changed).status.status,'refused');saveFixture(v2);
        const abort=new AbortController();const opening=load(abort.signal);abort.abort();assert.equal((await opening).status.reason,'decode_cancelled');
        const preAborted=await load(abort.signal);assert.equal(preAborted.status.reason,'decode_cancelled');
        fs.writeFileSync(sidecar,'not JSON');assert.equal((await load()).status.status,'refused');saveFixture(v2);
        saveFixture({...v2,audio:{...v2.audio,sha256:'f'.repeat(64)}});assert.equal((await load()).status.status,'refused');saveFixture(v2);
        const stale=await load();fs.appendFileSync(recording,'\n');assert.equal(stale.currentBinding(7),null);fs.writeFileSync(recording,telemetry);source.dispose();
        console.log('R6F2 sidecar edit, stale telemetry, invalid binding, cancellation and disposal refusal: PASS');
        if(directory){
            source=await S3VersionedReplayAudioSource.loadSupportedInWorker(root,recording,7,'Mix.flac',directory);
            assert.equal(source.status.status,'delivery_ready',source.status.reason??'');
            assert.equal((await load()).status.status,'missing'); // WAV binding is not inherited by FLAC
            const f=await previewS3RecordingSyncV2(root,recording,c,'Mix.flac',directory);saveFixture(f);
            const progress:S3ProcessingProgress[]=[];
            const b=await S3VersionedReplaySavedBinding.load(root,recording,7,source,directory,undefined,v=>progress.push(v));assert.equal(b.status.status,'available',b.status.reason??'');
            assert.ok(progress.some(v=>v.phase==='decode_audio'&&v.completed===frames&&v.total===frames));
            assert.equal(progress[progress.length-1]?.phase,'finalize_calibration');
            console.log('R6G1B2B saved FLAC binding independent validation progress: PASS');assert.deepEqual(b.currentBinding(7)?.sync,f);
            assert.ok(f.audio.decoder&&Object.isFrozen((b.currentBinding(7)?.sync as typeof f).audio.decoder));
            source.dispose();assert.equal(b.currentBinding(7),null);
            console.log('R6F2 real FLAC worker binding, wrong audio identity and source disposal refusal: PASS');
            source=await S3VersionedReplayAudioSource.load(root,recording,7,'Research.mp3',directory);
            assert.equal(source.status.status,'delivery_ready',source.status.reason??'');
            assert.equal((await load()).status.reason,'unsupported_recording_audio_format');
            source.dispose();
            console.log('R6F2 MP3 research source refused by saved binding product boundary: PASS');
        }
        assert.deepEqual(fs.readFileSync(wav),pcm);assert.equal(fs.readFileSync(recording,'utf8'),telemetry);
        console.log('R6F2 original recording preservation: PASS (hardware NONE)');
    }finally{source?.dispose();fs.rmSync(root,{recursive:true,force:true});}
}
if(!isMainThread&&require.main===module){
    const job=workerData as Job,controller=new AbortController(),port=parentPort!;
    const cancel=(message:unknown)=>{if(message==='cancel')controller.abort();};
    port.on('message',cancel);
    const progress:S3ProgressSink|undefined=job.reportProgress?value=>{if(!controller.signal.aborted)port.postMessage({kind:'progress',value});}:undefined;
    void readS3RecordingSyncVersioned(job.root,job.recording,job.choice,job.directory,controller.signal,progress)
        .then(reply=>port.postMessage(reply)).catch(()=>{process.exitCode=1;}).finally(()=>{port.removeListener('message',cancel);port.close();});
}else if(isMainThread&&require.main===module){
    const args=process.argv.slice(2);
    void(async()=>{assert.ok(args.length===0||(args.length===2&&args[0]==='--probe'),'Usage: s3-versioned-replay-saved-binding.js [--probe <absolute decoder directory>]');await test(args[1]);})()
        .catch(error=>{console.error('R6F2 saved replay binding FAILED:',error);process.exitCode=1;});
}
