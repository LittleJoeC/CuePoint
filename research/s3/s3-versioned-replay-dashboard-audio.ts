import * as assert from 'node:assert/strict';
import { S3ProgressTracker } from './s3-processing-progress';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { S3VersionedReplayAudioSession } from './s3-versioned-replay-audio-session';
import type { S3ReplayDesktopRuntime } from './s3-versioned-replay-audio-session';
import type { S3ReplayTransportSnapshot } from './s3-offline-replay-transport';
import type { S3WaveformLevel } from './s3-recording-waveform';
import { getS3AudioFormatHint } from './s3-recording-audio-discovery';
import { selectS3SupportedRecordingAudio } from './s3-supported-recording-audio';
import { resolveS3DecoderPaths, s3BundledDecoderDirectory } from './s3-audio-decoder-runtime';
import { StageS3VisualCalibrationData } from './s3-visual-calibration-data';
import type { S3VersionedVisualSummary, S3VisualWindowRequest } from './s3-visual-calibration-data';

// R6F6C: transitional server API. One owner per versioned replay epoch;
// the existing browser remains on legacy WAV until its migration. The server
// serializes loads, blocks legacy audio commands in a versioned epoch, and
// awaits reset on replacement/shutdown. No HTTP paths or runtime overrides.
const PREFIX='/api/replay/versioned/';
export const VERSIONED_AUDIO_PATHS=new Set(['begin','automatic','recalibrate','nudge','offset','save','cancel',
    'waveform/open','waveform/window','visual/open','visual/window'].map(action=>PREFIX+action));
export function parseS3VersionedAudioLoad(body:Record<string,unknown>):Readonly<{choice?:string;preferred?:true}>|null {
    if(body.audioMode===undefined){assert.equal(body.audioChoice,undefined,'audio_choice_requires_versioned_mode');
        assert.equal(body.audioPreference,undefined,'audio_preference_requires_versioned_mode');return null;}
    assert.equal(body.audioMode,'versioned','invalid_audio_mode');
    const choice=body.audioChoice,preference=body.audioPreference;
    assert.ok(choice===undefined||(typeof choice==='string'&&choice.length<=255&&getS3AudioFormatHint(choice)!==null),'invalid_audio_selection');
    if(preference!==undefined){
        assert.equal(choice,undefined,'audio_choice_and_preference_conflict');
        const kind=getS3AudioFormatHint(preference);
        assert.ok(typeof preference==='string'&&preference.length<=255&&(kind==='wav'||kind==='flac'),'invalid_audio_preference');
        return Object.freeze({choice:preference,preferred:true as const});
    }
    return Object.freeze({choice:choice as string|undefined});
}
// A remembered filename is a hint, not a strict selection. Only a missing
// candidate permits fallback; integrity refusals and decoder errors do not.
export function resolveS3ReplayAudioChoice(root:string,recording:string,choice?:string,preferred=false):string|undefined {
    if(preferred&&choice!==undefined&&selectS3SupportedRecordingAudio(root,recording,choice).reason==='audio_selection_not_found')return undefined;
    return choice;
}
// Application-owned decoder directory by default. The explicit local CLI
// diagnostic override is never accepted from HTTP or looked up on PATH.
export function readS3ReplayDecoderDirectory(args:readonly string[]=process.argv.slice(2)):string {
    const key='--replay-decoder-probe',i=args.indexOf(key);
    if(i<0)return s3BundledDecoderDirectory();
    const dir=args[i+1];assert.ok(args.lastIndexOf(key)===i&&typeof dir==='string'&&path.isAbsolute(dir),'invalid_replay_decoder_probe');
    resolveS3DecoderPaths(dir);return dir;
}
function whole(value:unknown):number {assert.ok(typeof value==='number'&&Number.isSafeInteger(value),'invalid_integer');return value;}
function decimal(value:unknown):string {assert.ok(typeof value==='string'&&value.length<=32,'invalid_offset');return value;}
function levelForJson(l:S3WaveformLevel){return {framesPerBin:l.framesPerBin,binCount:l.binCount,peaks:Array.from(l.peaks)};}
// R6G1: telemetry and FLAC PCM indexes are independent. Start both jobs
// before awaiting either, but publish no summary until both settle. A failure
// must not release the visual busy flag while the sibling is still running.
async function openVisualIndexes<T>(telemetry:()=>Promise<T>,waveform?:()=>Promise<unknown>):Promise<T>{
    if(!waveform)return telemetry();
    const [t,w]=await Promise.allSettled([Promise.resolve().then(telemetry),Promise.resolve().then(waveform)]);
    if(t.status==='rejected')throw t.reason;
    if(w.status==='rejected')throw w.reason;
    return t.value;
}
import type { S3ReconstructionCalibrationContext } from './s3-reconstruction-calibration-draft';
type VisualState={service:StageS3VisualCalibrationData;summary:S3VersionedVisualSummary|null;busy:boolean;processing:S3ProgressTracker|null};
export class S3VersionedReplayDashboardAudio {
    #owner:S3VersionedReplayAudioSession|null=null;
    #closing:Promise<void>|null=null;
    #recording:string|null=null;
    #visual:VisualState|null=null;
    #reconstruction:S3ReconstructionCalibrationContext|null=null;
    constructor(private readonly root:string,private readonly directory:string,private readonly runtime?:S3ReplayDesktopRuntime){}
    get active():boolean{return this.#owner!==null;}
    start(recording:string,token:number,choice?:string,preferred=false):void {
        assert.ok(!this.#owner&&!this.#closing,'audio_previous_epoch_not_closed');
        this.#owner=S3VersionedReplayAudioSession.start(this.root,recording,token,
            resolveS3ReplayAudioChoice(this.root,recording,choice,preferred),this.directory,this.runtime);
        this.#recording=recording;
    }
    // Trusted owner only: no HTTP load or renderer path can construct this context.
    startReconstruction(context:S3ReconstructionCalibrationContext,token:number):void{
        assert.ok(!this.#owner&&!this.#closing,'audio_previous_epoch_not_closed');
        assert.equal(path.resolve(context.root),path.resolve(this.root),'reconstruction_calibration_root_mismatch');context.verify();
        this.#owner=S3VersionedReplayAudioSession.startReconstruction(context,token,this.directory,this.runtime);
        this.#recording=context.recording;this.#reconstruction=context;
    }
    acceptReconstruction(token:number,revision:number){
        const owner=this.#owner;assert.ok(owner&&this.#reconstruction&&!this.#visual?.busy,'reconstruction_calibration_not_current');
        return owner.acceptReconstruction(token,revision);
    }
    reset():Promise<void> {
        const old=this.#owner,visual=this.#visual;this.#owner=null;this.#visual=null;this.#recording=null;this.#reconstruction=null;
        if(!old)return this.#closing??Promise.resolve();
        const closing=Promise.allSettled([old.close(),visual?.service.dispose()]).then(results=>{
            for(const result of results)if(result.status==='rejected')throw result.reason;
        });
        this.#closing=closing;
        // Failed drains are sticky: a later reset must not erase the failure
        // and authorize a new audio owner. Keep the rejection observed even
        // for existing fire-and-forget invalidation callers.
        void closing.then(()=>{if(this.#closing===closing)this.#closing=null;},()=>{});
        return closing;
    }
    status(transport:S3ReplayTransportSnapshot|null){
        const owner=this.#owner;if(!owner)return null;
        const state=owner.status();
        return {...state,busy:state.busy||this.#visual?.busy===true,plans:owner.plans(transport),
            visualProcessing:this.#visual?.processing?.snapshot()??null};
    }
    serve(req:http.IncomingMessage,res:http.ServerResponse,pathname:string):void {
        const owner=this.#owner;if(owner){owner.serve(req,res,pathname);return;}
        res.writeHead(404,{'Cache-Control':'no-store','Content-Length':'0'});res.end();
    }
    private async visualCommand(owner:S3VersionedReplayAudioSession,pathname:string,body:Record<string,unknown>,
        transport:S3ReplayTransportSnapshot|null):Promise<unknown>{
        const token=owner.sessionToken,recording=this.#recording,state=owner.status(),audio=state.audio;
        assert.ok(recording&&transport&&state.phase==='ready'&&!state.busy&&audio?.status==='delivery_ready','visual_no_current_audio');
        const id=audio.identity;
        const verify=()=>{
            assert.equal(this.#owner,owner,'stale_versioned_audio_session');
            const current=owner.status().audio;
            assert.ok(current?.status==='delivery_ready','visual_source_changed');
            assert.deepEqual(current.identity,id,'visual_source_changed');
        };
        assert.ok(!this.#visual?.busy,'visual_request_busy');
        if(pathname===PREFIX+'visual/open'){
            if(this.#visual?.summary){verify();assert.equal(this.#visual.summary.telemetryDurationNs,transport.durationNs.toString());return this.#visual.summary;}
            assert.ok(!this.#visual,'visual_previous_worker_not_drained');
            const tracker=new S3ProgressTracker(token,'index_visual');
            const visual:VisualState={service:new StageS3VisualCalibrationData(token),summary:null,busy:true,processing:tracker};
            this.#visual=visual;
            try{
                const reconstruction=this.#reconstruction;
                const summary=await openVisualIndexes(()=>reconstruction?visual.service.openReconstruction(reconstruction,tracker.report):visual.service.openVersioned(this.root,recording,id,tracker.report),
                    id.kind==='flac'?()=>owner.openFlacWaveform(token):undefined);
                verify();assert.equal(summary.audioFilename,id.filename);assert.equal(summary.audioKind,id.kind);
                assert.equal(summary.sampleRate,id.sampleRate);assert.equal(summary.sampleFrames,id.sampleFrames);assert.equal(summary.channels,id.channels);
                assert.equal(summary.telemetryDurationNs,transport.durationNs.toString(),'visual_telemetry_duration_mismatch');
                verify();visual.summary=summary;return summary;
            }catch(error){
                // Retain a failed disposal for reset to verify; never replace
                // a worker whose closure has not been independently observed.
                await visual.service.dispose();if(this.#visual===visual)this.#visual=null;throw error;
            }
            finally{visual.busy=false;visual.processing=null;}
        }
        assert.equal(pathname,PREFIX+'visual/window');
        const visual=this.#visual;assert.ok(visual?.summary,'visual_index_not_ready');
        assert.equal(visual.summary.telemetryDurationNs,transport.durationNs.toString(),'visual_telemetry_duration_mismatch');
        const bins=whole(body.bins);assert.ok(bins>=1&&bins<=2048,'visual_bin_limit');
        const audioRange=body.audio as S3VisualWindowRequest['audio'];
        const telemetry=body.telemetry as S3VisualWindowRequest['telemetry'];
        assert.ok(audioRange===null||(audioRange&&typeof audioRange==='object'&&
            Number.isSafeInteger(audioRange.startFrame)&&Number.isSafeInteger(audioRange.endFrame)&&
            audioRange.startFrame>=0&&audioRange.endFrame>audioRange.startFrame&&audioRange.endFrame<=id.sampleFrames),'visual_audio_range');
        assert.ok(telemetry===null||(telemetry&&typeof telemetry==='object'&&typeof telemetry.startNs==='string'&&typeof telemetry.endNs==='string'),'visual_telemetry_range');
        assert.ok(audioRange!==null||telemetry!==null,'visual_empty_window');
        visual.busy=true;
        try{
            const req:S3VisualWindowRequest={sessionToken:token,bins,audio:id.kind==='flac'?null:audioRange,telemetry};
            // The compact telemetry worker has no FFmpeg child. Only the
            // session's admitted FLAC waveform handle may produce FLAC peaks.
            const result=req.audio||req.telemetry?await visual.service.window(req):{sessionToken:token,audio:null,telemetry:null};
            verify();
            const waveform=id.kind==='flac'&&audioRange?await owner.readFlacVisualWindow(token,audioRange.startFrame,audioRange.endFrame,bins):result.audio;
            verify();assert.equal(this.#visual,visual,'stale_visual_index');
            return {...result,audio:waveform};
        }finally{visual.busy=false;}
    }
    async execute(pathname:string,body:Record<string,unknown>,transport:S3ReplayTransportSnapshot|null=null):Promise<unknown>{
        const owner=this.#owner;
        assert.ok(owner&&body.sessionToken===owner.sessionToken,'stale_versioned_audio_session');
        const token=owner.sessionToken;let result:unknown;
        if(pathname===PREFIX+'visual/open'||pathname===PREFIX+'visual/window'){
            result=await this.visualCommand(owner,pathname,body,transport);
            assert.equal(this.#owner,owner,'stale_versioned_audio_session');return {sessionToken:token,result};
        }
        assert.ok(!this.#visual?.busy,'visual_request_busy');
        switch(pathname){
            case PREFIX+'begin':result=await owner.begin(token,decimal(body.offsetSeconds));break;
            case PREFIX+'automatic':result=await owner.beginAutomatic(token);break;
            case PREFIX+'recalibrate':result=await owner.beginRecalibration(token);break;
            case PREFIX+'nudge':result=await owner.nudge(token,whole(body.revision),whole(body.deltaMs));break;
            case PREFIX+'offset':result=await owner.setOffset(token,whole(body.revision),decimal(body.offsetSeconds));break;
            case PREFIX+'save':
                // The file may have been published before invalidation. Return
                // the actual save outcome with its original token, never a false cancellation.
                return {sessionToken:token,result:await owner.save(token,whole(body.revision))};
            case PREFIX+'cancel':await owner.clear(token);result=null;break;
            case PREFIX+'waveform/open':{
                const view=await owner.openFlacWaveform(token);
                // Bounded JSON overview, native-frame detail available separately.
                result={sessionToken:token,filename:view.filename,timeline:view.timeline,indexBytes:view.indexBytes,
                    levels:view.levels.filter(l=>l.binCount<=8192).map(levelForJson)};break;}
            case PREFIX+'waveform/window':{
                const detail=await owner.readFlacWaveform(token,whole(body.startFrame),whole(body.endFrame),whole(body.framesPerBin));
                result={...detail,level:levelForJson(detail.level)};break;}
            default:throw Error('unknown_versioned_audio_command');
        }
        assert.equal(this.#owner,owner,'stale_versioned_audio_session');return {sessionToken:token,result};
    }
}

async function testVisualIndexOverlap():Promise<void>{
    // Deterministic barriers rather than wall-clock thresholds. Both tasks
    // must start before either is released, and neither failure may abandon
    // the still-running sibling. WAV never needs a FLAC operation.
    assert.equal(await openVisualIndexes(async()=>7),7);
    for(const failure of ['none','telemetry','waveform'] as const){
        let releaseTelemetry!:()=>void,releaseWaveform!:()=>void;
        const telemetryGate=new Promise<void>(r=>releaseTelemetry=r),waveformGate=new Promise<void>(r=>releaseWaveform=r);
        let started=0,settled=false;
        const job=openVisualIndexes(async()=>{started++;await telemetryGate;if(failure==='telemetry')throw Error('telemetry failed');return 7;},
            async()=>{started++;await waveformGate;if(failure==='waveform')throw Error('waveform failed');});
        const observed = job.then(value => { settled = true; return { value, error: null as string | null }; }, error => { settled = true; return { value: null as number | null, error: String(error) }; });
        await new Promise<void>(r=>setImmediate(r));assert.equal(started,2);assert.equal(settled,false);
        if(failure==='waveform')releaseWaveform();else releaseTelemetry();
        await new Promise<void>(r=>setImmediate(r));assert.equal(settled,false,'visual operation released before sibling settled');
        releaseTelemetry();releaseWaveform();const result=await observed;
        if(failure==='none')assert.deepEqual(result,{value:7,error:null});
        else assert.deepEqual(result,{value:null,error:'Error: '+failure+' failed'});
    }
    console.log('R6G1 concurrent visual indexes, joint publication and failure drain: PASS');
}
async function test(directory?:string):Promise<void>{
    await testVisualIndexOverlap();
    assert.equal(parseS3VersionedAudioLoad({}),null);
    assert.deepEqual(parseS3VersionedAudioLoad({audioMode:'versioned',audioChoice:'Mix.FLAC'}),{choice:'Mix.FLAC'});
    assert.deepEqual(parseS3VersionedAudioLoad({audioMode:'versioned',audioPreference:'Mix.FLAC'}),{choice:'Mix.FLAC',preferred:true});
    for(const invalid of [{audioPreference:'Mix.wav'},{audioMode:'versioned',audioPreference:'../Mix.wav'},
        {audioMode:'versioned',audioPreference:'Mix.mp3'},{audioMode:'versioned',audioPreference:1},
        {audioMode:'versioned',audioChoice:'Mix.wav',audioPreference:'Mix.flac'}])assert.throws(()=>parseS3VersionedAudioLoad(invalid));
    for(const body of [{audioChoice:'Mix.wav'},{audioMode:'legacy'},{audioMode:'versioned',audioChoice:'../Mix.wav'},
        {audioMode:'versioned',audioChoice:42},{audioMode:'versioned',audioChoice:'x.ogg'}])assert.throws(()=>parseS3VersionedAudioLoad(body));
    assert.equal(readS3ReplayDecoderDirectory([]),s3BundledDecoderDirectory());
    assert.throws(()=>readS3ReplayDecoderDirectory(['--replay-decoder-probe','relative']));
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'s3-versioned-api-'));
    const name='StageS3-2000-01-01T00-00-00-000Z-a00001',dir=path.join(root,name),recording=path.join(dir,name+'.jsonl');
    const wav=path.join(dir,'Mix.wav'),flac=path.join(dir,'Mix.flac'),sidecar=path.join(dir,'sync.json');
    const rate=44100,frames=rate*2+17,pcm=Buffer.alloc(44+frames*4);
    pcm.write('RIFF',0);pcm.writeUInt32LE(pcm.length-8,4);pcm.write('WAVEfmt ',8);pcm.writeUInt32LE(16,16);
    pcm.writeUInt16LE(1,20);pcm.writeUInt16LE(2,22);pcm.writeUInt32LE(rate,24);pcm.writeUInt32LE(rate*4,28);
    pcm.writeUInt16LE(4,32);pcm.writeUInt16LE(16,34);pcm.write('data',36);pcm.writeUInt32LE(frames*4,40);
    for(let i=0;i<frames;i++){pcm.writeInt16LE(Math.round(10000*Math.sin(i*.11)),44+i*4);pcm.writeInt16LE(Math.round(8000*Math.cos(i*.07)),46+i*4);}
    const telemetry=[{kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
        {kind:'connected',generation:1,deviceToken:'test',bootstrapSnapshot:true,localElapsedNs:'0'},
        {kind:'stateMap',generation:1,deviceToken:'test',path:'/Mixer/CH1faderPosition',raw:{value:1.27},localElapsedNs:'500000000'},
        {kind:'beatInfo',generation:1,deviceToken:'test',deck:'A',beat:1,bpm:120,samplesRaw:44100,verifiedLive:true,localElapsedNs:'1000000000'},
        {kind:'finished',generation:1,recordsBeforeFinish:4,localElapsedNs:'4000000000'}].map(x=>JSON.stringify(x)).join('\n')+'\n';
    const transport:S3ReplayTransportSnapshot={state:'playing',speed:1,elapsedNs:1000000000n,durationNs:4000000000n};
    const api=new S3VersionedReplayDashboardAudio(root,directory??s3BundledDecoderDirectory(),{platform:'win32',electron:'45.5.0',chrome:'156.0.8078.109'});
    const server=http.createServer((req,res)=>api.serve(req,res,req.url??''));
    await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
    let token=0;
    const command=async(action:string,body:Record<string,unknown>={})=>JSON.parse(JSON.stringify(await api.execute(PREFIX+action,{sessionToken:token,...body},transport)));
    const status=()=>api.status(transport)!;
    const open=async(choice?:string)=>{
        await api.reset();api.start(recording,++token,choice);const end=Date.now()+120000;
        while(status().phase==='preparing'){assert.ok(Date.now()<end,'audio_preparation_timeout');await new Promise(r=>setTimeout(r,20));}
        return status();
    };
    try{
        fs.mkdirSync(dir);fs.writeFileSync(recording,telemetry);fs.writeFileSync(wav,pcm);
        const otherWav=Buffer.from(pcm);otherWav.fill(0,44);fs.writeFileSync(path.join(dir,'Other.wav'),otherWav);
        fs.writeFileSync(path.join(dir,'Other.mp3'),'research fixture');
        assert.equal(resolveS3ReplayAudioChoice(root,recording,'Mix.wav',true),'Mix.wav');
        assert.equal(resolveS3ReplayAudioChoice(root,recording,'Absent.flac',true),undefined);
        assert.equal(resolveS3ReplayAudioChoice(root,recording,'Absent.flac',false),'Absent.flac');
        fs.writeFileSync(path.join(dir,'Invalid.flac'),'');
        try { assert.equal(resolveS3ReplayAudioChoice(root,recording,'Absent.flac',true),'Absent.flac'); }
        finally { fs.unlinkSync(path.join(dir,'Invalid.flac')); }
        console.log('R6F6D preference fallback only for absent candidates, not integrity refusals: PASS');
        if(directory){const pair=resolveS3DecoderPaths(directory),env={...process.env};for(const k of Object.keys(env))if(k.toUpperCase()==='FFREPORT')delete env[k];
            execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-i',wav,'-c:a','flac',flac],{env,cwd:path.dirname(pair.ffmpeg),windowsHide:true,timeout:30000,maxBuffer:1024*1024});
            assert.equal((await open()).audio?.status,'ambiguous');}
        let wavOverview:unknown=null;
        for(const filename of directory?['Mix.wav','Mix.flac']:['Mix.wav']){
            const original=fs.readFileSync(path.join(dir,filename));assert.equal((await open(filename)).audio?.status,'delivery_ready');
            assert.equal(status().saved.reason,'no_calibration');await assert.rejects(command('begin',{sessionToken:token-1,offsetSeconds:'0'}),/stale/);
            const opening=command('visual/open');
            assert.equal(status().visualProcessing?.sessionToken,token);
            assert.equal(status().visualProcessing?.operation,'index_visual');
            const summary=(await opening).result;
            assert.equal(status().visualProcessing,null);assert.equal(status().processing,null);
            console.log('R6G1B2A visual progress status is epoch-scoped and clears on completion: PASS '+filename);
            assert.equal(summary.audioFilename,filename);assert.equal(summary.audioKind,filename.endsWith('.flac')?'flac':'wav');
            assert.equal(summary.sampleFrames,frames);assert.equal(summary.telemetryDurationNs,'4000000000');
            const request={bins:128,audio:{startFrame:0,endFrame:frames},telemetry:{startNs:'0',endNs:'4000000000'}};
            const wide=(await command('visual/window',request)).result;
            assert.ok(wide.audio.binCount<=128);assert.equal(wide.audio.startFrame,0);assert.equal(wide.audio.endFrame,frames);
            assert.ok(wide.telemetry);assert.equal(wide.telemetry.endNs,'4000000000');
            assert.equal(wide.telemetry.beats.A.points[0].timeNs,'1000000000');
            assert.equal(wide.telemetry.mixer.A.points[0].value,1);
            if(filename==='Mix.wav')wavOverview=wide.audio;else assert.deepEqual(wide.audio,wavOverview);
            const fine=(await command('visual/window',{...request,audio:{startFrame:100,endFrame:120}})).result;
            assert.equal(fine.audio.framesPerBin,1);assert.equal(fine.audio.startFrame,100);assert.equal(fine.audio.endFrame,120);
            for(let i=0;i<20;i++)for(let c=0;c<2;c++)for(let k=0;k<2;k++)
                assert.equal(fine.audio.peaks[i*4+c*2+k],pcm.readInt16LE(44+(100+i)*4+c*2)/32768);
            await assert.rejects(command('visual/window',{...request,bins:2049}));
            await assert.rejects(command('visual/window',{...request,audio:{startFrame:0,endFrame:frames+1}}));
            const telemetryOnly=(await command('visual/window',{...request,audio:null})).result;assert.equal(telemetryOnly.audio,null);
            const audioOnly=(await command('visual/window',{...request,telemetry:null})).result;assert.equal(audioOnly.telemetry,null);
            console.log(`R6F6D ${filename}: unified visual overview, exact detail, independent lanes and range refusal: PASS`);
            const p=(await command('begin',{offsetSeconds:'0.125'})).result;
            assert.equal(status().plans.preview?.targetSeconds,.875);assert.ok(!fs.existsSync(sidecar));
            await assert.rejects(command('save',{revision:p.revision+1}),/stale/);
            const saved=(await command('save',{revision:p.revision})).result;assert.deepEqual(saved.sync,p.sync);
            assert.equal(status().saved.status,'available');assert.equal(status().plans.saved.targetSeconds,.875);
            const address=server.address();assert.ok(address&&typeof address!=='string');const url=`http://127.0.0.1:${address.port}/api/replay/audio/${token}`;
            const bytes=await fetch(url,{headers:{Range:'bytes=0-19'}});assert.equal(bytes.status,206);assert.deepEqual(Buffer.from(await bytes.arrayBuffer()),original.subarray(0,20));
            if(filename.endsWith('.flac')){
                const overview=(await command('waveform/open')).result;assert.equal(overview.timeline.sampleFrames,frames);assert.ok(overview.levels.length>0);
                assert.ok(overview.levels.every((l:{binCount:number;peaks:number[]})=>l.binCount<=8192&&Array.isArray(l.peaks)));
                const detail=(await command('waveform/window',{startFrame:100,endFrame:120,framesPerBin:1})).result;
                assert.equal(detail.level.peaks.length,80);for(let i=0;i<20;i++)for(let c=0;c<2;c++)assert.equal(detail.level.peaks[i*4+c*2],pcm.readInt16LE(44+(100+i)*4+c*2)/32768);
            }
            const reopen=await open(filename);assert.equal(reopen.saved.status,'available');assert.equal((await fetch(url)).status,404);
            await api.reset();assert.equal(api.status(transport),null);fs.unlinkSync(sidecar);assert.deepEqual(fs.readFileSync(path.join(dir,filename)),original);
            console.log(`R6F6C ${filename} route dispatch, preview/save/reload, range, stale epoch and bounded JSON: PASS`);
        }
        assert.equal((await open('Other.mp3')).audioReason,'unsupported_recording_audio_format');
        assert.ok(!JSON.stringify(status()).includes(root));
        await api.reset();api.start(recording,++token,'Mix.wav');const closing=api.reset();
        assert.throws(()=>api.start(recording,++token,'Mix.wav'),/not_closed/);await closing;assert.equal(api.active,false);
        assert.equal(fs.readFileSync(recording,'utf8'),telemetry);
        console.log('R6F6C API selection, MP3 refusal, close-before-replace and original preservation: PASS (hardware NONE)');
    }finally{await api.reset();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));fs.rmSync(root,{recursive:true,force:true});}
}
if(require.main===module){const args=process.argv.slice(2);void (async()=>{assert.ok(args.length===0||(args.length===2&&args[0]==='--probe'));await test(args[1]);})().catch(error=>{console.error('R6F6C versioned dashboard audio FAILED:',error);process.exitCode=1;});}
