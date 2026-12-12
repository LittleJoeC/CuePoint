import * as assert from 'node:assert/strict';
import { S3ProgressTracker } from './s3-processing-progress';
import type { S3ProgressOperation, S3ProgressSink } from './s3-processing-progress';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { S3VersionedReplayAudioSource } from './s3-versioned-replay-audio-source';
import { S3VersionedReplaySavedBinding } from './s3-versioned-replay-saved-binding';
import { S3VersionedReplayCalibrationWorker } from './s3-versioned-replay-calibration-worker';
import { S3VersionedReplayFlacWaveform } from './s3-versioned-replay-flac-waveform';
import { planS3VersionedReplayAudio } from './s3-versioned-replay-audio-clock';
import type { S3VersionedAudioBinding, S3VersionedReplayAudioPlan } from './s3-versioned-replay-audio-clock';
import type { S3VersionedSyncReadResult } from './s3-recording-sync-persistence';
import type { S3ReplayTransportSnapshot } from './s3-offline-replay-transport';
import { resolveS3DecoderPaths } from './s3-audio-decoder-runtime';
import { S3VersionedManualCalibration } from './s3-versioned-manual-calibration';
import type { S3ReconstructionCalibrationContext } from './s3-reconstruction-calibration-draft';

// R6F6A: one supported-audio owner per admitted replay epoch. The dashboard
// must await close before replacing this owner (including an audio choice
// change) and allocate a NEW token. Never accept root, recording, decoder
// directory or runtime identity from an HTTP request. Runtime identity is
// supplied by the trusted desktop launcher, not navigator.userAgent.
// This owner does not advance telemetry, publish routes or change legacy WAV
// visuals. Only the dashboard transport may advance the replay clock.
export type S3ReplayDesktopRuntime = Readonly<{platform:string;electron:string;chrome:string}>;
type SavedState = S3VersionedSyncReadResult;
const missingSaved = (reason:string):SavedState => ({status:'missing',reason,sync:null});
const refusedSaved = (reason:string):SavedState => ({status:'refused',reason,sync:null});
function blocked(token:number,reason:string):S3VersionedReplayAudioPlan {
    return Object.freeze({sessionToken:token,mode:null,state:'unavailable',reason,url:null,
        targetSeconds:null,durationSeconds:null,playbackRate:null,shouldPlay:false});
}
export class S3VersionedReplayAudioSession {
    readonly #controller=new AbortController();
    readonly #preparation:Promise<void>;
    #source:S3VersionedReplayAudioSource|null=null;
    #retiredSource:S3VersionedReplayAudioSource|null=null;
    #saved:S3VersionedReplaySavedBinding|null=null;
    #savedStatus:SavedState=missingSaved('audio_preparing');
    #calibration:S3VersionedReplayCalibrationWorker|null=null;
    #waveform:S3VersionedReplayFlacWaveform|null=null;
    #phase:'preparing'|'ready'|'closed'='preparing';
    #active:Promise<unknown>|null=null;
    #closing:Promise<void>|null=null;
    #processing:S3ProgressTracker|null=null;
    readonly #qualifiedRuntime:boolean;
    readonly #reconstructionManual:S3VersionedManualCalibration|null;
    private constructor(private readonly root:string,private readonly recording:string,
        public readonly sessionToken:number,choice:string|undefined,private readonly directory:string|undefined,
        runtime:S3ReplayDesktopRuntime|undefined,private readonly reconstruction?:S3ReconstructionCalibrationContext) {
        this.#qualifiedRuntime=runtime?.platform==='win32'&&runtime.electron==='45.5.0'&&runtime.chrome==='156.0.8078.109';
        this.#reconstructionManual=reconstruction?new S3VersionedManualCalibration(reconstruction):null;
        this.#preparation=this.prepare(choice);
    }
    static start(root:string,recording:string,token:number,choice?:string,directory?:string,
        runtime?:S3ReplayDesktopRuntime):S3VersionedReplayAudioSession {
        assert.ok(Number.isSafeInteger(token)&&token>0,'audio_session_invalid_token');
        return new S3VersionedReplayAudioSession(path.resolve(root),path.resolve(recording),token,choice,directory,runtime);
    }
    static startReconstruction(context:S3ReconstructionCalibrationContext,token:number,directory?:string,
        runtime?:S3ReplayDesktopRuntime):S3VersionedReplayAudioSession{
        assert.ok(Number.isSafeInteger(token)&&token>0,'audio_session_invalid_token');context.verify();
        return new S3VersionedReplayAudioSession(context.root,context.recording,token,undefined,directory,runtime,context);
    }
    private preview(){return this.#reconstructionManual?this.#reconstructionManual.get(this.sessionToken):this.#calibration?.currentPreview(this.sessionToken)??null;}
    private get closed():boolean {return this.#phase==='closed';}
    private async observe<T>(operation:S3ProgressOperation, action:(progress:S3ProgressSink)=>Promise<T>):Promise<T> {
        const tracker=new S3ProgressTracker(this.sessionToken,operation);
        this.#processing=tracker;
        try{return await action(tracker.report);}
        finally{if(this.#processing===tracker)this.#processing=null;}
    }
    private async prepare(choice?:string):Promise<void> {
        try {
            if(this.reconstruction){
                const source=S3VersionedReplayAudioSource.fromReconstructionCalibration(this.reconstruction,this.sessionToken);
                this.#source=source;
                assert.ok(!this.runtimeReason(source),'reconstruction_calibration_runtime_unqualified');
                this.#reconstructionManual!.beginReconstruction(this.sessionToken);
                this.#savedStatus=missingSaved('no_calibration');return;
            }
            const source=await this.observe('prepare_audio',progress=>S3VersionedReplayAudioSource.loadSupportedInWorker(this.root,this.recording,
                this.sessionToken,choice,this.directory,this.#controller.signal,progress));
            if(this.closed){await source.disposeAndWait();return;}
            this.#source=source;
            if(source.status.status==='delivery_ready')await this.reloadSaved();
            else this.#savedStatus=missingSaved('no_current_audio_source');
        }catch{if(!this.closed){
            this.#retiredSource=this.#source;this.#retiredSource?.dispose();this.#source=null;
            this.#reconstructionManual?.clear();
            this.#savedStatus=refusedSaved('audio_session_preparation_failed');
        }}
        finally{if(!this.closed)this.#phase='ready';}
    }
    // Await only when an operation needs audio. Telemetry UI/status may poll
    // while the preparation promise is pending.
    async ready():Promise<void>{await this.#preparation;}
    private currentSource():S3VersionedReplayAudioSource|null {
        return !this.closed&&this.#source?.status.status==='delivery_ready'&&this.#source.isCurrent()?this.#source:null;
    }
    private runtimeReason(source:S3VersionedReplayAudioSource|null):string|null {
        return source?.status.identity?.kind==='flac'&&!this.#qualifiedRuntime?'flac_playback_runtime_unqualified':null;
    }
    private async reloadSaved(expected?:SavedState['sync']):Promise<void> {
        this.#saved?.dispose();this.#saved=null;this.#savedStatus=missingSaved('saved_binding_preparing');
        const source=this.currentSource();if(!source){this.#savedStatus=refusedSaved('no_current_audio_source');return;}
        const loaded=await this.observe('validate_saved',progress=>S3VersionedReplaySavedBinding.load(this.root,this.recording,this.sessionToken,source,
            this.directory,this.#controller.signal,progress));
        if(this.closed){loaded.dispose();return;}
        this.#savedStatus=loaded.status;
        if(loaded.status.status==='available'){
            const binding=loaded.currentBinding(this.sessionToken);
            if(!binding||(expected&& !isSameSync(binding.sync,expected))){
                loaded.dispose();this.#savedStatus=refusedSaved('saved_binding_changed_after_save');return;
            }
            this.#saved=loaded;
        }else loaded.dispose();
    }
    private currentBinding():S3VersionedAudioBinding|null {
        if(this.closed)return null;
        const b=this.#saved?.currentBinding(this.sessionToken)??null;
        if(this.#saved&&!b){this.#saved.dispose();this.#saved=null;this.#savedStatus=refusedSaved('saved_binding_stale');}
        return b;
    }
    status(){
        const source=this.currentSource();this.currentBinding();
        const audio=this.closed?null:this.#source?.status??null;
        const stale=audio?.status==='delivery_ready'&&!source;
        return structuredClone({sessionToken:this.sessionToken,phase:this.#phase,busy:this.#active!==null,
            audio:stale?null:audio,audioReason:stale?'audio_source_stale':audio?.reason??null,
            processing:this.closed||stale?null:this.#processing?.snapshot()??null,
            saved:this.closed?missingSaved('audio_session_closed'):this.#savedStatus,
            preview:source?this.preview():null,
            reconstructionCalibration:!!this.reconstruction,
            playbackRestriction:this.runtimeReason(source)});
    }
    plans(transport:S3ReplayTransportSnapshot|null):Readonly<{saved:S3VersionedReplayAudioPlan;preview:S3VersionedReplayAudioPlan|null}> {
        const source=this.currentSource(),binding=this.currentBinding();
        const preview=source?this.preview():null;
        const reason=this.runtimeReason(source),token=this.sessionToken;
        const plan=(b:S3VersionedAudioBinding|null)=>reason?blocked(token,reason):
            planS3VersionedReplayAudio(token,path.basename(this.recording),transport,source?.status??null,b);
        return {saved:plan(binding),preview:preview?plan({sessionToken:token,mode:'preview_only',sync:preview.sync}):null};
    }
    serve(req:http.IncomingMessage,res:http.ServerResponse,pathname:string):void {
        const source=this.currentSource();
        if(!source||this.runtimeReason(source)){
            if(!res.destroyed&&!res.writableEnded){res.writeHead(404,{'Cache-Control':'no-store','Content-Length':'0'});res.end();}return;
        }
        source.serve(req,res,pathname);
    }
    // Serialize expensive audio jobs within a session; telemetry transport is
    // independent. Revision authority remains inside the calibration worker.
    private async run<T>(token:number,operation:(source:S3VersionedReplayAudioSource)=>Promise<T>):Promise<T>{
        assert.ok(token===this.sessionToken&&this.#phase==='ready'&&!this.#active,'audio_session_closed_busy_or_stale');
        const source=this.currentSource();assert.ok(source,'no_current_audio_source');
        const pending=operation(source);this.#active=pending;
        try{return await pending;}finally{this.#active=null;}
    }
    private calibration(source:S3VersionedReplayAudioSource):S3VersionedReplayCalibrationWorker {
        assert.ok(!this.reconstruction,'reconstruction_calibration_ordinary_worker_refused');
        return this.#calibration??=S3VersionedReplayCalibrationWorker.open(this.root,this.recording,this.sessionToken,source,this.directory);
    }
    begin(token:number,seconds:string){return this.run(token,s=>this.observe('calibrate_manual',progress=>this.calibration(s).begin(token,seconds,progress)));}
    beginAutomatic(token:number){return this.run(token,s=>this.observe('calibrate_auto',progress=>this.calibration(s).beginAutomatic(token,progress)));}
    beginRecalibration(token:number){return this.run(token,s=>this.observe('calibrate_replace',progress=>this.calibration(s).beginRecalibration(token,progress)));}
    nudge(token:number,revision:number,deltaMs:number){return this.run(token,async s=>this.#reconstructionManual?
        this.#reconstructionManual.nudge(token,revision,deltaMs):this.calibration(s).nudge(token,revision,deltaMs));}
    setOffset(token:number,revision:number,seconds:string){return this.run(token,async s=>this.#reconstructionManual?
        this.#reconstructionManual.setOffset(token,revision,seconds):this.calibration(s).setOffset(token,revision,seconds));}
    clear(token:number){return this.run(token,async()=>{if(this.#reconstructionManual)this.#reconstructionManual.clear();else await this.#calibration?.clear(token);});}
    acceptReconstruction(token:number,revision:number){return this.run(token,async()=>{
        assert.ok(this.#reconstructionManual,'reconstruction_calibration_context_required');
        return this.#reconstructionManual.acceptReconstruction(token,revision);
    });}
    save(token:number,revision:number){return this.run(token,async s=>{
        assert.ok(!this.reconstruction,'manual_reconstruction_sidecar_write_refused');
        const worker=this.calibration(s);
        assert.equal(worker.currentPreview(token)?.revision,revision,'calibration_stale_revision');
        this.#saved?.dispose();this.#saved=null;this.#savedStatus=missingSaved('saved_binding_preparing');
        // A successful publication is never reported as cancelled solely
        // because the epoch closed. Independently re-read before authorizing
        // playback; a failed read does not undo the saved file.
        const saved=await this.observe('save_calibration',progress=>worker.save(token,revision,progress)).catch(error=>{
            if(!this.closed)this.#savedStatus=refusedSaved('calibration_save_outcome_requires_reload');throw error;
        });
        if(!this.closed)try{await this.reloadSaved(saved.sync);}catch{
            this.#saved?.dispose();this.#saved=null;
            this.#savedStatus=refusedSaved('saved_binding_validation_failed');
        }
        return saved;
    });}
    openFlacWaveform(token:number){return this.run(token,async source=>{
        assert.ok(this.directory,'compressed_decoder_unavailable');
        if(this.#waveform){try{return this.#waveform.overview(token);}catch{await this.#waveform.close();this.#waveform=null;}}
        const waveform=await this.observe('open_flac_waveform',progress=>S3VersionedReplayFlacWaveform.open(this.root,this.reconstruction?.audioRecording??this.recording,token,source,this.directory!,this.#controller.signal,progress));
        if(this.closed){await waveform.close();throw Error('audio_session_closed');}
        this.#waveform=waveform;return waveform.overview(token);
    });}
    readFlacWaveform(token:number,start:number,end:number,bin:number){return this.run(token,async()=>{
        assert.ok(this.#waveform,'flac_waveform_not_open');
        return this.#waveform.read(token,start,end,bin,this.#controller.signal);
    });}
    readFlacVisualWindow(token:number,start:number,end:number,bins:number){return this.run(token,async()=>{
        assert.ok(this.#waveform,'flac_waveform_not_open');
        return this.#waveform.visualWindow(token,start,end,bins,this.#controller.signal);
    });}
    close():Promise<void> {
        if(this.#closing)return this.#closing;
        this.#phase='closed';this.#processing=null;this.#controller.abort();this.#saved?.dispose();this.#source?.dispose();this.#reconstructionManual?.clear();
        this.#closing=(async()=>{
            // Cooperative close cancels decoder work but lets saves settle.
            await Promise.allSettled([this.#preparation,this.#active,this.#calibration?.close(),this.#waveform?.close()]);
            const drains=await Promise.allSettled([this.#source?.disposeAndWait(),this.#retiredSource?.disposeAndWait()]);
            for(const result of drains)if(result.status==='rejected')throw result.reason;
            this.#saved?.dispose();this.#source=null;this.#retiredSource=null;this.#saved=null;this.#calibration=null;this.#waveform=null;
        })();return this.#closing;
    }
}
function isSameSync(a:SavedState['sync'],b:SavedState['sync']):boolean {
    try{assert.deepEqual(a,b);return true;}catch{return false;}
}

async function test(directory?:string):Promise<void> {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'s3-audio-session-'));
    const name='StageS3-2000-01-01T00-00-00-000Z-a00001',dir=path.join(root,name),recording=path.join(dir,name+'.jsonl');
    const wav=path.join(dir,'Mix.wav'),flac=path.join(dir,'Mix.flac'),mp3=path.join(dir,'Research.mp3'),sidecar=path.join(dir,'sync.json');
    const rate=44100,frames=rate*2+17,pcm=Buffer.alloc(44+frames*4);
    pcm.write('RIFF',0);pcm.writeUInt32LE(pcm.length-8,4);pcm.write('WAVEfmt ',8);pcm.writeUInt32LE(16,16);
    pcm.writeUInt16LE(1,20);pcm.writeUInt16LE(2,22);pcm.writeUInt32LE(rate,24);pcm.writeUInt32LE(rate*4,28);
    pcm.writeUInt16LE(4,32);pcm.writeUInt16LE(16,34);pcm.write('data',36);pcm.writeUInt32LE(frames*4,40);
    for(let i=0;i<frames;i++){pcm.writeInt16LE(Math.round(10000*Math.sin(i*.11)),44+i*4);pcm.writeInt16LE(Math.round(8000*Math.cos(i*.07)),46+i*4);}
    const telemetry=[{kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
        {kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'4000000000'}].map(x=>JSON.stringify(x)).join('\n')+'\n';
    const transport:S3ReplayTransportSnapshot={state:'playing',speed:1,elapsedNs:1000000000n,durationNs:4000000000n};
    // Synthetic trusted launcher identity, not an Electron execution test.
    const runtime={platform:'win32',electron:'45.5.0',chrome:'156.0.8078.109'};
    let owner:S3VersionedReplayAudioSession|undefined,token=0;
    const open=async(choice?:string,rt?:S3ReplayDesktopRuntime)=>{
        await owner?.close();owner=S3VersionedReplayAudioSession.start(root,recording,++token,choice,directory,rt);
        assert.equal(owner.status().phase,'preparing');assert.equal(owner.status().processing?.operation,'prepare_audio');
        await owner.ready();assert.equal(owner.status().processing,null);return owner;
    };
    const server=http.createServer((req,res)=>{if(owner)owner.serve(req,res,req.url??'');else{res.writeHead(404);res.end();}});
    await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
    try {
        const addr=server.address();assert.ok(addr&&typeof addr!=='string');const base=`http://127.0.0.1:${addr.port}`;
        fs.mkdirSync(dir);fs.writeFileSync(recording,telemetry);fs.writeFileSync(mp3,'research fixture');
        assert.equal((await open()).status().audio?.reason,'unsupported_recording_audio_format');
        fs.writeFileSync(wav,pcm);
        if(directory){const pair=resolveS3DecoderPaths(directory),env={...process.env};
            for(const k of Object.keys(env))if(k.toUpperCase()==='FFREPORT')delete env[k];
            execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-i',wav,'-c:a','flac',flac],
                {env,cwd:path.dirname(pair.ffmpeg),windowsHide:true,timeout:30000,maxBuffer:1024*1024});
            assert.equal((await open()).status().audio?.status,'ambiguous');}
        for(const file of directory?[wav,flac]:[wav]){
            const original=fs.readFileSync(file),choice=path.basename(file),o=await open(choice,runtime),t=o.sessionToken;
            assert.equal(o.status().audio?.status,'delivery_ready');assert.equal(o.status().saved.reason,'no_calibration');
            assert.equal(o.plans(transport).saved.shouldPlay,false);
            const opening=o.begin(t,'0.125');assert.equal(o.status().processing?.operation,'calibrate_manual');await assert.rejects(o.begin(t,'0'),/busy/);
            const p=await opening;assert.equal(o.status().processing,null);assert.equal(o.plans(transport).preview?.targetSeconds,.875);assert.equal(o.plans(transport).preview?.shouldPlay,true);
            assert.equal(o.plans(transport).saved.shouldPlay,false);assert.ok(!fs.existsSync(sidecar));
            await assert.rejects(o.nudge(t+1,p.revision,1),/stale/);
            const edit=await o.nudge(t,p.revision,10);assert.equal(edit.draft.calibration.offsetNs,'135000000');
            await assert.rejects(o.save(t,p.revision),/stale_revision/);assert.ok(!fs.existsSync(sidecar));
            const savingNew=o.save(t,edit.revision);assert.equal(o.status().processing?.operation,'save_calibration');
            const saved=await savingNew;assert.equal(o.status().processing,null);assert.deepEqual(saved.sync,edit.sync);
            assert.equal(o.status().saved.status,'available');assert.equal(o.plans(transport).saved.targetSeconds,.865);
            assert.equal(o.plans(transport).preview,null);
            const url=base+`/api/replay/audio/${t}`;const r=await fetch(url,{headers:{Range:'bytes=0-19'}});
            assert.equal(r.status,206);assert.deepEqual(Buffer.from(await r.arrayBuffer()),original.subarray(0,20));
            if(file===flac){const pendingView=o.openFlacWaveform(t);assert.equal(o.status().processing?.operation,'open_flac_waveform');
                const view=await pendingView;assert.equal(o.status().processing,null);assert.equal(view.timeline.sampleFrames,frames);
                const detail=await o.readFlacWaveform(t,100,120,1);assert.equal(detail.level.binCount,20);
                for(let i=0;i<20;i++)for(let c=0;c<2;c++){
                    const sample=pcm.readInt16LE(44+(100+i)*4+c*2)/32768;
                    assert.equal(detail.level.peaks[i*4+c*2],sample);assert.equal(detail.level.peaks[i*4+c*2+1],sample);
                }
            }
            const reopened=await open(choice);assert.equal(reopened.status().saved.status,'available');
            assert.equal((await fetch(url)).status,404);
            if(file===flac){assert.equal(reopened.plans(transport).saved.reason,'flac_playback_runtime_unqualified');
                assert.equal((await fetch(base+`/api/replay/audio/${reopened.sessionToken}`)).status,404);}
            else assert.equal(reopened.plans(transport).saved.shouldPlay,true);
            const current=await open(choice,runtime),revision=await current.beginRecalibration(current.sessionToken);
            const updated=await current.setOffset(current.sessionToken,revision.revision,'0.25');
            const saving=current.save(current.sessionToken,updated.revision);const closing=current.close();
            const replaced=await saving;await closing;assert.equal(replaced.mode,'replace');
            assert.deepEqual(JSON.parse(fs.readFileSync(sidecar,'utf8')),updated.sync);
            assert.equal(current.status().phase,'closed');assert.equal(current.plans(transport).saved.shouldPlay,false);
            const stale=await open(choice,runtime);fs.appendFileSync(sidecar,'\n');
            assert.equal(stale.plans(transport).saved.shouldPlay,false);assert.equal(stale.status().saved.reason,'saved_binding_stale');
            await stale.close();fs.unlinkSync(sidecar);assert.deepEqual(fs.readFileSync(file),original);
            const changed=await open(choice,runtime);fs.appendFileSync(recording,'\n');
            assert.equal(changed.status().audioReason,'audio_source_stale');
            assert.equal(changed.plans(transport).saved.shouldPlay,false);
            assert.equal((await fetch(base+`/api/replay/audio/${changed.sessionToken}`)).status,404);
            await assert.rejects(changed.begin(changed.sessionToken,'0'),/no_current_audio_source/);
            await changed.close();fs.writeFileSync(recording,telemetry);
            console.log(`R6F6A ${choice}: preparation, preview, save/reload, range, epoch, close-during-save and stale source: PASS`);
        }
        const pending=S3VersionedReplayAudioSession.start(root,recording,++token,'Mix.wav',directory,runtime);
        await pending.close();await pending.ready();assert.equal(pending.status().phase,'closed');assert.equal(pending.status().audio,null);assert.equal(pending.status().processing,null);
        assert.equal(fs.readFileSync(recording,'utf8'),telemetry);assert.equal(fs.readFileSync(mp3,'utf8'),'research fixture');
        console.log('R6F6A supported selection, runtime gate, stale saved binding and pending preparation cancellation: PASS (hardware NONE)');
    }finally{await owner?.close();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));fs.rmSync(root,{recursive:true,force:true});}
}
if(require.main===module){const args=process.argv.slice(2);void (async()=>{
    assert.ok(args.length===0||(args.length===2&&args[0]==='--probe'));await test(args[1]);
})().catch(error=>{console.error('R6F6A replay audio session FAILED:',error);process.exitCode=1;});}
