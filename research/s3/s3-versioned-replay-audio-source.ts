import * as assert from 'node:assert/strict';
import { S3ProgressCounter, reportS3Progress } from './s3-processing-progress';
import type { S3ProcessingProgress, S3ProgressSink } from './s3-processing-progress';
import * as fs from 'node:fs';
import { S3ReplayAudioStreamDrain } from './s3-replay-audio-stream-drain';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { validateS3ReconstructionAudio } from './s3-recording-reconstruction-contract';
import { execFileSync } from 'node:child_process';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { selectS3SupportedRecordingAudio } from './s3-supported-recording-audio';
import { sourceGuard } from './s3-recording-sync-persistence';
import { inspectS3RecordingAudio } from './s3-recording-audio-inspection';
import { hashFile } from './s3-recording-sync-contract';
import { createS3AudioTimeline } from './s3-recording-audio-validator';
import type { S3AudioTimeline } from './s3-recording-audio-validator';
import type { S3AudioCandidate } from './s3-recording-audio-discovery';
import type { S3SyncAudioIdentity } from './s3-recording-sync-v2';
import { previewS3RecordingSyncV2 } from './s3-recording-sync-v2';
import { resolveS3DecoderPaths, S3DecoderExecution } from './s3-audio-decoder-runtime';
import { admitS3HistoricalAudio } from './s3-flac-decoder-compatibility';
import type { StageS3CompositeRecordingReplay } from './s3-composite-recording-replay';
import type { S3ReconstructionCalibrationContext } from './s3-reconstruction-calibration-draft';

// R6E1: original-byte HTTP delivery, deliberately NOT audio-clock admission.
// Only trusted, already admitted session paths/configuration. Loading performs
// blocking hashing and decoder inspection: use a worker/offline preparation,
// not a transport tick. The supported worker loader below transfers only
// validated metadata; the HTTP source and filesystem guard stay in the owner.
// Caller validates loopback Host and owns session tokens and source disposal.
const MAX_STREAMS = 8;
const MAX_WAV = 0xffffffff + 8;
const MAX_COMPRESSED = 64 * 1024 * 1024 * 1024;
const MIME = {wav:'audio/wav',flac:'audio/flac',mp3:'audio/mpeg'} as const;
export type S3VersionedReplayAudioStatus = Readonly<{
    status:'delivery_ready'; reason:null; filename:string; url:string;
    candidates:readonly S3AudioCandidate[]; identity:S3SyncAudioIdentity;
    timeline:S3AudioTimeline; mimeType:typeof MIME[keyof typeof MIME];
}> | Readonly<{
    status:'missing'|'ambiguous'|'refused'; reason:string; filename:null; url:null;
    candidates:readonly S3AudioCandidate[]; identity:null; timeline:null; mimeType:null;
}>;
type Range = {start:number;end:number};
function byteRange(header:string,size:number):Range|null {
    const m=/^bytes=(\d*)-(\d*)$/.exec(header.trim());
    if(!m||(!m[1]&&!m[2]))return null;
    const a=m[1]?Number(m[1]):null,b=m[2]?Number(m[2]):null;
    if((a!==null&&!Number.isSafeInteger(a))||(b!==null&&!Number.isSafeInteger(b)))return null;
    if(a===null)return b===null||b<=0?null:{start:Math.max(0,size-b),end:size-1};
    return a>=size||(b!==null&&b<a)?null:{start:a,end:b===null?size-1:Math.min(b,size-1)};
}
function stamp(s:fs.BigIntStats):string {
    assert.ok(s.isFile()&&!s.isSymbolicLink()&&s.size>0n,'delivery_invalid_source');
    return [s.dev,s.ino,s.mode,s.size,s.mtimeNs,s.ctimeNs].join(':');
}
function cancelled(signal?:AbortSignal):void {assert.ok(!signal?.aborted,'decode_cancelled');}
function errorResponse(res:http.ServerResponse,code:number,extra:http.OutgoingHttpHeaders={}):void {
    if(res.destroyed||res.writableEnded)return;
    res.writeHead(code,{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
        'Cross-Origin-Resource-Policy':'same-origin','Content-Length':'0',...extra});res.end();
}
type Input = Readonly<{file:string;stamp:string;verify:()=>void}>;
type DeliveryJob = Readonly<{root:string;recording:string;token:number;choice:string;directory?:string;reportProgress?:boolean}>;
// Wait for the worker to exit, not merely its reply. Cancellation is
// cooperative: decoder children must settle before the worker goes away.
// A synchronous hash already in progress may finish before cancellation.
function prepareDeliveryInWorker(job:DeliveryJob,signal?:AbortSignal,progress?:S3ProgressSink):Promise<S3VersionedReplayAudioStatus> {
    cancelled(signal);
    return new Promise((resolve,reject)=>{
        const worker=new Worker(__filename,{workerData:job});
        let reply:S3VersionedReplayAudioStatus|undefined,failure:Error|undefined;
        const cancel=()=>{try{worker.postMessage('cancel');}catch{/* Already exiting; parent rejects below. */}};
        worker.on('message',(value:S3VersionedReplayAudioStatus|{kind:'progress';value:S3ProcessingProgress})=>{
            if('kind' in value){if(value.kind==='progress'&&!signal?.aborted)reportS3Progress(progress,value.value);return;}
            reply=value;
        });
        worker.once('error',error=>{failure=error instanceof Error?error:new Error(String(error));});
        worker.once('exit',code=>{
            signal?.removeEventListener('abort',cancel);
            if(signal?.aborted){reject(new Error('decode_cancelled'));return;}
            if(code!==0||failure||!reply){reject(failure??new Error('audio_delivery_worker_failed'));return;}
            resolve(reply);
        });
        signal?.addEventListener('abort',cancel,{once:true});
        if(signal?.aborted)cancel();
    });
}
export class S3VersionedReplayAudioSource {
    #disposed=false;
    #streams=new S3ReplayAudioStreamDrain();
    readonly #input:Input|undefined;
    private constructor(public readonly status:S3VersionedReplayAudioStatus,input?:Input,private readonly decoderExecution?:S3DecoderExecution){this.#input=input;}
    // Only this independently prepared source can authorize a historical
    // comparison against its current identity. No renderer evidence accepted.
    async admitHistoricalAudio(historical:S3SyncAudioIdentity,signal?:AbortSignal){
        assert.ok(this.status.status==='delivery_ready'&&this.isCurrent(),'saved_binding_source_changed');
        const admission=await admitS3HistoricalAudio(historical,this.status.identity,this.decoderExecution,signal);
        assert.ok(this.isCurrent(),'saved_binding_source_changed');admission?.verify();return admission;
    }
    // Trusted reconstruction-preview worker evidence only. The owner holds
    // sourceGuard across the full worker operation, then retains it for range
    // delivery. Neither file paths nor identities are accepted from the UI.
    static fromVerifiedReconstructionPreview(file:string,value:S3SyncAudioIdentity,verifyPreview:()=>void):S3VersionedReplayAudioSource {
        return this.fromVerifiedReconstructionBinding(file,value,verifyPreview,`/api/reconstruction/audition/${randomUUID()}`);
    }
    static fromReconstructionCalibration(context:S3ReconstructionCalibrationContext,token:number):S3VersionedReplayAudioSource{
        assert.ok(Number.isSafeInteger(token)&&token>0,'invalid_session_token');
        context.verify();return this.fromVerifiedReconstructionBinding(context.audioFile,context.audioIdentity,context.verify,`/api/replay/audio/${token}`);
    }
    private static fromVerifiedReconstructionBinding(file:string,value:S3SyncAudioIdentity,verifyPreview:()=>void,url:string):S3VersionedReplayAudioSource{
        const identity=validateS3ReconstructionAudio(value);
        assert.ok(path.isAbsolute(file)&&path.basename(file)===identity.filename,'audition_source_invalid');
        verifyPreview();const stat=fs.lstatSync(file,{bigint:true}),before=stamp(stat);
        assert.equal(stat.size,BigInt(identity.bytes),'audition_source_changed');
        const verify=()=>{verifyPreview();assert.equal(stamp(fs.lstatSync(file,{bigint:true})),before,'audition_source_changed');};
        const timeline=createS3AudioTimeline(identity.channels,identity.sampleRate,identity.sampleFrames);
        const candidates=Object.freeze([Object.freeze({filename:identity.filename,bytes:identity.bytes,formatHint:identity.kind})]);
        verify();
        return new S3VersionedReplayAudioSource(Object.freeze({status:'delivery_ready',reason:null,filename:identity.filename,
            url,candidates,identity,timeline,mimeType:MIME[identity.kind]}),{file,stamp:before,verify});
    }
    // Only an admitted composite can supply this direct audio binding.
    // No fake recording path, sync sidecar, second hash or decoder pass.
    static fromReconstruction(replay:StageS3CompositeRecordingReplay,token:number):S3VersionedReplayAudioSource {
        assert.ok(Number.isSafeInteger(token)&&token>0,'invalid_session_token');
        replay.verify();const identity=replay.currentAudioIdentity,file=replay.audioFile;
        assert.ok(identity.kind==='wav'||identity.kind==='flac','unsupported_recording_audio_format');
        const before=stamp(fs.lstatSync(file,{bigint:true}));
        const verify=()=>{replay.verify();assert.equal(stamp(fs.lstatSync(file,{bigint:true})),before,'delivery_source_changed');};
        const timeline=createS3AudioTimeline(identity.channels,identity.sampleRate,identity.sampleFrames);
        const candidates=Object.freeze([Object.freeze({filename:identity.filename,bytes:identity.bytes,formatHint:identity.kind})]);
        verify();
        return new S3VersionedReplayAudioSource(Object.freeze({status:'delivery_ready',reason:null,filename:identity.filename,
            url:`/api/replay/audio/${token}`,candidates,identity,timeline,mimeType:MIME[identity.kind]}),{file,stamp:before,verify});
    }
    static async load(root:string,recording:string,token:number,choice?:string,directory?:string,
        signal?:AbortSignal,progress?:S3ProgressSink):Promise<S3VersionedReplayAudioSource> {
        let candidates:readonly S3AudioCandidate[]=[];
        const refuse=(status:'missing'|'ambiguous'|'refused',reason:string)=>new S3VersionedReplayAudioSource(
            Object.freeze({status,reason,candidates,filename:null,url:null,identity:null,timeline:null,mimeType:null}));
        try {
            cancelled(signal);
            if(!Number.isSafeInteger(token)||token<1)return refuse('refused','invalid_session_token');
            root=path.resolve(root);recording=path.resolve(recording);
            const {found,guard}=sourceGuard(root,recording,choice);candidates=found.candidates;
            if(!guard||!found.selectedPath)return refuse(found.status==='available'?'refused':found.status,found.reason??'delivery_audio_unavailable');
            const file=found.selectedPath,selected=guard.selected,max=selected.formatHint==='wav'?MAX_WAV:MAX_COMPRESSED;
            assert.ok(selected.bytes<=max,'delivery_audio_byte_limit');
            const before=stamp(fs.lstatSync(file,{bigint:true}));
            const verify=()=>{guard.verify();assert.equal(stamp(fs.lstatSync(file,{bigint:true})),before,'delivery_source_changed');};
            verify();cancelled(signal);
            const decoderExecution=selected.formatHint==='flac'&&directory?S3DecoderExecution.capture(directory):undefined;
            const inspected=await inspectS3RecordingAudio(root,recording,choice,directory,signal,progress);
            verify();cancelled(signal);
            if(inspected.status!=='available'&&inspected.status!=='decoded')return refuse('refused',inspected.reason??'delivery_validation_failed');
            let hashed=0;const counter=progress?new S3ProgressCounter(progress,'hash_audio',selected.bytes):undefined;
            const content=hashFile(file,max,counter?chunk=>{hashed+=chunk.length;counter.update(hashed);}:undefined);
            assert.equal(content.filename,selected.filename);assert.equal(content.bytes,selected.bytes);
            verify();cancelled(signal);counter?.finish();
            let identity:S3SyncAudioIdentity,timeline:S3AudioTimeline;
            if(inspected.status==='available') {
                const f=inspected.format;timeline=createS3AudioTimeline(f.timeline.channels,f.timeline.sampleRate,f.timeline.sampleFrames);
                assert.ok(selected.formatHint==='wav'&&f.kind==='wav'&&f.fileBytes===content.bytes&&inspected.filename===content.filename);
                identity=Object.freeze({...content,channels:timeline.channels,sampleRate:timeline.sampleRate,sampleFrames:timeline.sampleFrames,
                    kind:'wav',timelinePolicy:'native_pcm_frames',extentEvidence:'native_pcm_extent',decoder:null});
            } else {
                const e=inspected.evidence,i=inspected.integrity;
                timeline=createS3AudioTimeline(e.timeline.channels,e.timeline.sampleRate,e.timeline.sampleFrames);
                assert.ok(e.kind===selected.formatHint&&e.fileBytes===content.bytes&&inspected.filename===content.filename);
                assert.ok(/^[\x21-\x7e]{1,256}$/.test(e.decoderVersion)&&e.decoderConfiguration.length>0&&
                    (e.kind==='flac'?e.decoderName==='flac':e.decoderName==='mp3'||e.decoderName==='mp3float'));
                const decoder=Object.freeze({version:e.decoderVersion,name:e.decoderName,
                    configurationSha256:createHash('sha256').update(e.decoderConfiguration).digest('hex'),
                    nativeSampleFormat:i.nativeSampleFormat,flacDeclaredFrames:i.flacDeclaredFrames,mp3TrimmedFrames:i.mp3TrimmedFrames});
                identity=Object.freeze({...content,channels:timeline.channels,sampleRate:timeline.sampleRate,sampleFrames:timeline.sampleFrames,
                    kind:e.kind,timelinePolicy:e.timelinePolicy,extentEvidence:i.extentEvidence,decoder});
            }
            verify();cancelled(signal);
            return new S3VersionedReplayAudioSource(Object.freeze({status:'delivery_ready',reason:null,filename:selected.filename,
                url:`/api/replay/audio/${token}`,candidates,identity,timeline,mimeType:MIME[identity.kind]}),{file,stamp:before,verify},decoderExecution);
        } catch {return refuse('refused',signal?.aborted?'decode_cancelled':'audio_delivery_load_failed');}
    }
    // Product entry point. MP3 remains available only via the research load()
    // above. Caller must own the session epoch and discard superseded results.
    // Do not accept a browser-provided path, identity, or decoder directory.
    static async loadSupportedInWorker(root:string,recording:string,token:number,choice?:string,directory?:string,
        signal?:AbortSignal,progress?:S3ProgressSink):Promise<S3VersionedReplayAudioSource> {
        let candidates:readonly S3AudioCandidate[]=[];
        const refuse=(status:'missing'|'ambiguous'|'refused',reason:string)=>new S3VersionedReplayAudioSource(
            Object.freeze({status,reason,candidates,filename:null,url:null,identity:null,timeline:null,mimeType:null}));
        try {
            cancelled(signal);
            if(!Number.isSafeInteger(token)||token<1)return refuse('refused','invalid_session_token');
            root=path.resolve(root);recording=path.resolve(recording);
            const selection=selectS3SupportedRecordingAudio(root,recording,choice);candidates=selection.candidates;
            if(selection.status!=='available'||!selection.selected)return refuse(
                selection.status==='missing'||selection.status==='ambiguous'?selection.status:'refused',
                selection.reason??'delivery_audio_unavailable');
            const selected=selection.selected;
            const {found,guard}=sourceGuard(root,recording,selected.filename);
            assert.ok(guard&&found.selectedPath,'delivery_source_changed');
            assert.deepEqual(guard.selected,selected,'delivery_source_changed');
            assert.deepEqual(found.candidates.filter(c=>c.formatHint!=='mp3'),selection.candidates,'delivery_source_changed');
            assert.deepEqual(found.candidates.filter(c=>c.formatHint==='mp3'),selection.unsupportedCandidates,'delivery_source_changed');
            const file=found.selectedPath,before=stamp(fs.lstatSync(file,{bigint:true}));
            const verify=()=>{guard.verify();assert.equal(stamp(fs.lstatSync(file,{bigint:true})),before,'delivery_source_changed');};
            verify();
            const decoderExecution=selected.formatHint==='flac'&&directory?S3DecoderExecution.capture(directory):undefined;
            const prepared=await prepareDeliveryInWorker({root,recording,token,choice:selected.filename,directory,reportProgress:!!progress},signal,progress);
            cancelled(signal);verify();
            assert.deepEqual(prepared.candidates,found.candidates,'delivery_source_changed');
            if(prepared.status!=='delivery_ready')return refuse('refused',prepared.reason);
            assert.equal(prepared.filename,selected.filename);
            assert.equal(prepared.url,`/api/replay/audio/${token}`);
            assert.equal(prepared.identity.filename,selected.filename);
            assert.equal(prepared.identity.bytes,selected.bytes);
            assert.equal(prepared.identity.kind,selected.formatHint);
            assert.equal(prepared.mimeType,MIME[selected.formatHint]);
            assert.match(prepared.identity.sha256,/^[a-f0-9]{64}$/);
            const id=prepared.identity,timeline=createS3AudioTimeline(id.channels,id.sampleRate,id.sampleFrames);
            assert.deepEqual(prepared.timeline,timeline);
            // Structured clone loses frozen descriptors. Restore immutability
            // and retain only the supported candidates in the product status.
            if(id.decoder)Object.freeze(id.decoder);
            const identity=Object.freeze(id);
            verify();cancelled(signal);
            return new S3VersionedReplayAudioSource(Object.freeze({...prepared,candidates,identity,timeline}),{file,stamp:before,verify},decoderExecution);
        }catch{return refuse('refused',signal?.aborted?'decode_cancelled':'supported_audio_delivery_load_failed');}
    }
    // Metadata-only source check. Never hash/decode on an HTTP request.
    isCurrent():boolean {
        if(this.#disposed||!this.#input)return false;
        try{this.#input.verify();return true;}catch{this.dispose();return false;}
    }
    dispose():void {
        this.#disposed=true;
        this.#streams.dispose();
    }
    disposeAndWait():Promise<void> {
        this.#disposed=true;
        return this.#streams.disposeAndWait();
    }
    serve(req:http.IncomingMessage,res:http.ServerResponse,pathname:string):void {
        const audition=/^\/api\/reconstruction\/audition\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(pathname);
        if(this.#disposed||this.status.status!=='delivery_ready'||!this.#input||pathname!==this.status.url||
            (!audition&&!/^\/api\/replay\/audio\/[1-9][0-9]*$/.test(pathname))){errorResponse(res,404);return;}
        if(req.method!=='GET'&&req.method!=='HEAD'){errorResponse(res,405,{Allow:'GET, HEAD'});return;}
        let fd:number|null=null;
        try {
            if(!this.isCurrent()){errorResponse(res,409);return;}
            if(this.#streams.size>=MAX_STREAMS){errorResponse(res,503);return;}
            fd=fs.openSync(this.#input.file,'r');
            assert.equal(stamp(fs.fstatSync(fd,{bigint:true})),this.#input.stamp,'delivery_descriptor_changed');
            this.#input.verify();
            const size=this.status.identity.bytes,requested=req.headers.range;
            const range=requested===undefined?{start:0,end:size-1}:byteRange(requested,size);
            if(!range){errorResponse(res,416,{'Content-Range':`bytes */${size}`,'Accept-Ranges':'bytes'});return;}
            const headers:http.OutgoingHttpHeaders={'Content-Type':this.status.mimeType,'Accept-Ranges':'bytes',
                'Content-Length':range.end-range.start+1,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
                'Cross-Origin-Resource-Policy':audition?'cross-origin':'same-origin'};
            if(requested!==undefined)headers['Content-Range']=`bytes ${range.start}-${range.end}/${size}`;
            if(req.method==='HEAD'){res.writeHead(requested===undefined?200:206,headers);res.end();return;}
            const stream=fs.createReadStream(this.#input.file,{fd,autoClose:true,start:range.start,end:range.end,highWaterMark:64*1024});
            fd=null;this.#streams.track(stream,()=>res.destroy());
            stream.once('error',()=>res.destroy());
            res.once('close',()=>stream.destroy());res.once('error',()=>stream.destroy());
            res.writeHead(requested===undefined?200:206,headers);stream.pipe(res);
        }catch{this.dispose();if(res.headersSent)res.destroy();else errorResponse(res,409);}
        finally{if(fd!==null)fs.closeSync(fd);}
    }
}

async function test(directory?:string):Promise<void> {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'s3-versioned-delivery-'));
    const name='StageS3-2000-01-01T00-00-00-000Z-a00001',dir=path.join(root,name),recording=path.join(dir,name+'.jsonl');
    const wav=path.join(dir,'Mix.wav'),sidecar=path.join(dir,'sync.json');
    const telemetry=[{kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
        {kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'4000000000'}].map(x=>JSON.stringify(x)).join('\n')+'\n';
    let source:S3VersionedReplayAudioSource|undefined,token=1;
    const load=(choice?:string,signal?:AbortSignal)=>S3VersionedReplayAudioSource.load(root,recording,token,choice,directory,signal);
    const server=http.createServer((req,res)=>{if(source)source.serve(req,res,req.url??'');else errorResponse(res,404);});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    try {
        const addr=server.address();assert.ok(addr&&typeof addr!=='string');const base=`http://127.0.0.1:${addr.port}`;
        fs.mkdirSync(dir);fs.writeFileSync(recording,telemetry);
        assert.equal((await load()).status.status,'missing');
        const supported=(choice?:string,signal?:AbortSignal)=>S3VersionedReplayAudioSource.loadSupportedInWorker(root,recording,token,choice,directory,signal);
        assert.equal((await supported()).status.status,'missing');
        const unsupported=path.join(dir,'Unsupported.mp3');fs.writeFileSync(unsupported,'not decoded');
        assert.equal((await supported()).status.reason,'unsupported_recording_audio_format');
        assert.equal((await supported('Unsupported.mp3')).status.reason,'unsupported_recording_audio_format');
        fs.unlinkSync(unsupported);
        const frames=88217,pcm=Buffer.alloc(44+frames*4);
        pcm.write('RIFF',0);pcm.writeUInt32LE(pcm.length-8,4);pcm.write('WAVEfmt ',8);pcm.writeUInt32LE(16,16);
        pcm.writeUInt16LE(1,20);pcm.writeUInt16LE(2,22);pcm.writeUInt32LE(44100,24);pcm.writeUInt32LE(176400,28);
        pcm.writeUInt16LE(4,32);pcm.writeUInt16LE(16,34);pcm.write('data',36);pcm.writeUInt32LE(frames*4,40);
        for(let i=0;i<frames;i++){pcm.writeInt16LE(Math.round(10000*Math.sin(i*.11)),44+i*4);pcm.writeInt16LE(Math.round(8000*Math.cos(i*.07)),46+i*4);}
        fs.writeFileSync(wav,pcm);
        const files=['Mix.wav'];
        if(directory){const pair=resolveS3DecoderPaths(directory),env:NodeJS.ProcessEnv={...process.env};
            for(const k of Object.keys(env))if(k.toUpperCase()==='FFREPORT')delete env[k];
            for(const [filename,args] of [['Mix.flac',['-c:a','flac']],['CBR.mp3',['-c:a','libmp3lame','-b:a','320k']],
                ['VBR.mp3',['-c:a','libmp3lame','-q:a','2']],['Tagless.mp3',['-c:a','libmp3lame','-b:a','192k','-write_xing','0']]] as const){
                execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-i',wav,...args,path.join(dir,filename)],
                    {env,cwd:path.dirname(pair.ffmpeg),windowsHide:true,timeout:30000,maxBuffer:1024*1024});files.push(filename);
            }
            assert.equal((await load()).status.status,'ambiguous');
            assert.equal((await S3VersionedReplayAudioSource.load(root,recording,token,'Mix.flac')).status.reason,'compressed_decoder_unavailable');
            const bad=path.join(dir,'Broken.flac');fs.writeFileSync(bad,fs.readFileSync(path.join(dir,'Mix.flac')).subarray(0,-1));
            assert.equal((await load('Broken.flac')).status.status,'refused');fs.unlinkSync(bad);
            const controller=new AbortController(),opening=load('Mix.flac',controller.signal);controller.abort();
            assert.equal((await opening).status.reason,'decode_cancelled');
            const stale=load('Mix.flac');fs.appendFileSync(recording,'\n');
            assert.equal((await stale).status.status,'refused');fs.writeFileSync(recording,telemetry);
        }
        if(directory)assert.equal((await supported()).status.reason,'multiple_supported_audio_candidates');
        else {
            fs.writeFileSync(unsupported,'not decoded');
            const mixed=await supported();assert.equal(mixed.status.status,'delivery_ready');
            assert.equal(mixed.status.filename,'Mix.wav');assert.equal(mixed.status.candidates.length,1);mixed.dispose();
            fs.unlinkSync(unsupported);
        }
        assert.equal((await supported('../Mix.wav')).status.reason,'invalid_audio_selection');
        assert.equal((await S3VersionedReplayAudioSource.loadSupportedInWorker(root,recording,0)).status.reason,'invalid_session_token');
        const workerAbort=new AbortController();const cancelling=supported('Mix.wav',workerAbort.signal);workerAbort.abort();
        assert.equal((await cancelling).status.reason,'decode_cancelled');
        const changing=supported('Mix.wav');fs.appendFileSync(recording,'\n');
        assert.equal((await changing).status.status,'refused');fs.writeFileSync(recording,telemetry);
        for(const filename of files.filter(f=>!f.endsWith('.mp3'))){
            const progress:S3ProcessingProgress[]=[];
            source=await S3VersionedReplayAudioSource.loadSupportedInWorker(root,recording,token,filename,directory,undefined,p=>progress.push(p));const s=source.status;
            assert.equal(s.status,'delivery_ready',s.reason??'');if(s.status!=='delivery_ready')throw new Error('worker delivery unavailable');
            const hash=progress.filter(p=>p.phase==='hash_audio');assert.equal(hash[0].completed,0);
            assert.equal(hash[hash.length-1].completed,s.identity.bytes);
            if(s.identity.kind==='flac'){const frames=progress.filter(p=>p.phase==='decode_audio');
                assert.equal(frames[0].completed,0);assert.equal(frames[frames.length-1].completed,s.timeline.sampleFrames);}
            console.log('R6G1B1 worker delivery progress and terminal result: PASS '+filename);
            const direct=await load(filename);assert.equal(direct.status.status,'delivery_ready');
            if(direct.status.status!=='delivery_ready')throw new Error('direct delivery unavailable');
            assert.deepEqual(s.identity,direct.status.identity);assert.deepEqual(s.timeline,direct.status.timeline);direct.dispose();
            assert.ok(Object.isFrozen(s)&&Object.isFrozen(s.identity)&&Object.isFrozen(s.timeline)&&Object.isFrozen(s.candidates));
            assert.ok(s.candidates.every(c=>c.formatHint!=='mp3'));assert.ok(source.isCurrent());
            const r=await fetch(base+s.url,{headers:{Range:'bytes=0-43'}});assert.equal(r.status,206);
            assert.deepEqual(Buffer.from(await r.arrayBuffer()),fs.readFileSync(path.join(dir,filename)).subarray(0,44));
            fs.appendFileSync(recording,'\n');assert.equal((await fetch(base+s.url)).status,409);fs.writeFileSync(recording,telemetry);
            source.dispose();assert.equal((await fetch(base+s.url)).status,404);
        }
        console.log('R6F1 supported worker delivery, original byte ranges, identity parity, cancellation, stale inputs and MP3 refusal: PASS');
        assert.equal((await load('../Mix.wav')).status.status,'refused');
        const abort=new AbortController();abort.abort();assert.equal((await load('Mix.wav',abort.signal)).status.reason,'decode_cancelled');
        for(const filename of files){
            source?.dispose();token++;source=await load(filename);const s=source.status;
            assert.equal(s.status,'delivery_ready',s.reason??'');if(s.status!=='delivery_ready')throw new Error('not ready');
            const file=path.join(dir,filename),original=fs.readFileSync(file),size=original.length,url=base+s.url;
            assert.equal(s.mimeType,MIME[s.identity.kind]);assert.equal(s.identity.sha256,createHash('sha256').update(original).digest('hex'));
            const preview=await previewS3RecordingSyncV2(root,recording,{method:'manual_offset',offsetNs:'0',rateCorrectionPpb:0},filename,directory);
            assert.deepEqual(s.identity,preview.audio);assert.ok(!JSON.stringify(s).includes(root));
            const head=await fetch(url,{method:'HEAD'});assert.equal(head.status,200);assert.equal(head.headers.get('content-length'),String(size));
            assert.equal(head.headers.get('content-type'),s.mimeType);assert.equal(head.headers.get('accept-ranges'),'bytes');
            assert.equal(head.headers.get('cross-origin-resource-policy'),'same-origin');
            const full=await fetch(url);assert.equal(full.status,200);assert.deepEqual(Buffer.from(await full.arrayBuffer()),original);
            for(const [range,a,b] of [['bytes=0-43',0,43],['bytes=44-',44,size-1],['bytes=-10',size-10,size-1],
                [`bytes=0-${size+100}`,0,size-1]] as const){
                const r=await fetch(url,{headers:{Range:range}});assert.equal(r.status,206);
                assert.equal(r.headers.get('content-range'),`bytes ${a}-${b}/${size}`);assert.deepEqual(Buffer.from(await r.arrayBuffer()),original.subarray(a,b+1));
            }
            const rh=await fetch(url,{method:'HEAD',headers:{Range:'bytes=0-9'}});assert.equal(rh.status,206);assert.equal(rh.headers.get('content-length'),'10');assert.equal((await rh.arrayBuffer()).byteLength,0);
            for(const range of [`bytes=${size}-`,'bytes=-0','bytes=10-2','bytes=0-1,4-5','bytes=9007199254740992-']){
                const r=await fetch(url,{headers:{Range:range}});assert.equal(r.status,416);assert.equal(r.headers.get('content-range'),`bytes */${size}`);
            }
            assert.equal((await fetch(url,{method:'POST'})).status,405);assert.equal((await fetch(base+`/api/replay/audio/${token-1}`)).status,404);
            assert.equal((await fetch(url+'?other=1')).status,404);
            fs.writeFileSync(sidecar,'fixture');assert.ok(source.isCurrent());fs.unlinkSync(sidecar);
            const altered=Buffer.from(original);altered[altered.length-1]^=1;fs.writeFileSync(file,altered);
            assert.equal((await fetch(url)).status,409);assert.equal((await fetch(url)).status,404);assert.ok(!source.isCurrent());
            fs.writeFileSync(file,original);assert.deepEqual(fs.readFileSync(file),original);
            console.log(`${filename}: original bytes, identity parity, MIME, HEAD/ranges, stale source and token refusal PASS`);
        }
        source=await load('Mix.wav');const url=base+source.status.url;
        fs.appendFileSync(recording,'\n');assert.equal((await fetch(url)).status,409);fs.writeFileSync(recording,telemetry);
        source=await load('Mix.wav');const candidate=path.join(dir,'Other.wav');fs.copyFileSync(wav,candidate);
        assert.equal((await fetch(url)).status,409);fs.unlinkSync(candidate);
        source=await load('Mix.wav');source.dispose();assert.equal((await fetch(url)).status,404);
        // A large sparse PCM fixture keeps real HTTP transfers backpressured
        // without allocating its full contents in the test process.
        const large=path.join(dir,'Large.wav'),dataBytes=64*1024*1024,header=Buffer.from(pcm.subarray(0,44));
        header.writeUInt32LE(dataBytes+36,4);header.writeUInt32LE(dataBytes,40);
        fs.writeFileSync(large,header);fs.truncateSync(large,44+dataBytes);
        token++;source=await load('Large.wav');assert.equal(source.status.status,'delivery_ready');
        const largeUrl=base+source.status.url,clients:http.IncomingMessage[]=[];
        try {
            for(let i=0;i<MAX_STREAMS;i++){
                const incoming=await new Promise<http.IncomingMessage>((resolve,reject)=>{
                    const request=http.get(largeUrl,res=>{res.pause();res.on('error',()=>{});resolve(res);});
                    request.on('error',reject);request.setTimeout(10000,()=>request.destroy(new Error('delivery_test_timeout')));
                });
                clients.push(incoming);assert.equal(incoming.statusCode,200);
            }
            assert.equal((await fetch(largeUrl,{method:'HEAD'})).status,503);
            const ended=clients.map(client=>new Promise<void>((resolve,reject)=>{
                const timeout=setTimeout(()=>reject(new Error('delivery_dispose_timeout')),10000);
                client.once('close',()=>{clearTimeout(timeout);if(client.complete)reject(new Error('unexpected_complete_transfer'));else resolve();});
            }));
            const draining=source.disposeAndWait();for(const client of clients)client.resume();
            await Promise.all([draining,...ended]);await source.disposeAndWait();
            assert.equal((await fetch(largeUrl)).status,404);
            console.log('R6E1 eight-stream limit and active-transfer disposal: PASS');
            console.log('R7D4B1 active HTTP transfers and awaited descriptor drain: PASS');
        }finally{for(const client of clients)client.destroy();await source.disposeAndWait();fs.unlinkSync(large);}
        assert.deepEqual(fs.readFileSync(wav),pcm);assert.equal(fs.readFileSync(recording,'utf8'),telemetry);assert.ok(!fs.existsSync(sidecar));
        console.log('R6E1 session delivery, stale telemetry/candidates, cancellation and original preservation: PASS (hardware NONE)');
    } finally{source?.dispose();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));fs.rmSync(root,{recursive:true,force:true});}
}
async function main():Promise<void>{
    const args=process.argv.slice(2);assert.ok(args.length===0||(args.length===2&&args[0]==='--probe'),'Usage: s3-versioned-replay-audio-source.js [--probe <absolute decoder directory>]');await test(args[1]);
}
async function deliveryWorkerMain():Promise<void>{
    assert.ok(parentPort);const port=parentPort,job=workerData as DeliveryJob,controller=new AbortController();
    port.on('message',message=>{if(message==='cancel')controller.abort();});
    let source:S3VersionedReplayAudioSource|undefined;
    try{
        source=await S3VersionedReplayAudioSource.load(job.root,job.recording,job.token,job.choice,job.directory,controller.signal,job.reportProgress?value=>{
            if(!controller.signal.aborted)port.postMessage({kind:'progress',value});
        }:undefined);
        port.postMessage(source.status);
    }finally{source?.dispose();port.close();}
}
if(require.main===module){
    if(isMainThread)void main().catch(error=>{console.error('R6E1 audio delivery FAILED:',error);process.exitCode=1;});
    else void deliveryWorkerMain().catch(error=>{console.error('R6F1 audio delivery worker FAILED:',error);process.exitCode=1;parentPort?.close();});
}
