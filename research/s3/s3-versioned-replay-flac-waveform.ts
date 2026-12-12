import * as assert from 'node:assert/strict';
import { S3ProgressCounter, reportS3Progress } from './s3-processing-progress';
import type { S3ProcessingProgress, S3ProgressSink } from './s3-processing-progress';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { sourceGuard } from './s3-recording-sync-persistence';
import { hashFile } from './s3-recording-sync-contract';
import { S3VersionedReplayAudioSource } from './s3-versioned-replay-audio-source';
import type { S3SyncAudioIdentity } from './s3-recording-sync-v2';
import type { S3AudioTimeline } from './s3-recording-audio-validator';
import { S3SessionCompressedWaveform } from './s3-session-compressed-waveform';
import type { S3SessionCompressedOverview } from './s3-session-compressed-waveform';
import type { S3VerifiedCompressedDetail } from './s3-verified-compressed-detail';
import type { S3WaveformLevel } from './s3-recording-waveform';
import { resolveS3DecoderPaths } from './s3-audio-decoder-runtime';

// R6F3: persistent, read-only FLAC waveform worker for ONE admitted source.
// The session owner supplies the epoch, selected source and trusted decoder
// directory. No browser paths, calibration or playback authority. WAV keeps
// its established visual service. Closing cancels and awaits decoder work;
// never force-terminate a worker that may own a running FFmpeg process.
type Job=Readonly<{root:string;recording:string;token:number;identity:S3SyncAudioIdentity;timeline:S3AudioTimeline;directory:string;reportProgress?:boolean}>;
export type S3ReplayFlacOverview=Readonly<{sessionToken:number;filename:string;timeline:S3AudioTimeline;
    indexBytes:number;levels:readonly S3WaveformLevel[]}>;
export type S3ReplayFlacDetail=Readonly<{sessionToken:number;filename:string}> & S3VerifiedCompressedDetail;
type Request={kind:'detail';start:number;end:number;bin:number}|{kind:'close'};
type Reply={kind:'ready';overview:S3ReplayFlacOverview}|{kind:'detail';detail:S3ReplayFlacDetail}|{kind:'failed';reason:string};
type Pending={resolve:(reply:Reply)=>void;reject:(error:Error)=>void};
const MAX_FRAMES=192000*30,MAX_BINS=8192,MAX_BYTES=64*1024*1024*1024;
function checkRequest(t:S3AudioTimeline,start:number,end:number,bin:number):void {
    assert.ok(Number.isSafeInteger(start)&&Number.isSafeInteger(end)&&start>=0&&end>start&&end<=t.sampleFrames&&
        end-start<=MAX_FRAMES&&Number.isSafeInteger(bin)&&bin>=1&&bin<=MAX_FRAMES&&Math.ceil((end-start)/bin)<=MAX_BINS,
        'flac_waveform_detail_limit');
}
function verifyOverview(job:Job,o:S3SessionCompressedOverview):void {
    const id=job.identity,a=o.audit,e=a.decoded;
    assert.ok(id.kind==='flac'&&id.decoder);
    assert.equal(o.filename,id.filename);assert.equal(e.kind,id.kind);assert.equal(e.fileBytes,id.bytes);
    assert.deepEqual(e.timeline,job.timeline);assert.equal(e.timelinePolicy,id.timelinePolicy);
    assert.equal(a.extentEvidence,id.extentEvidence);
    assert.deepEqual({version:e.decoderVersion,name:e.decoderName,configurationSha256:createHash('sha256').update(e.decoderConfiguration).digest('hex'),
        nativeSampleFormat:a.nativeSampleFormat,flacDeclaredFrames:a.flacDeclaredFrames,mp3TrimmedFrames:a.mp3TrimmedFrames},id.decoder);
}
export class S3VersionedReplayFlacWaveform {
    #closed=false;
    #pending:Pending|null=null;
    #overview:S3ReplayFlacOverview|null=null;
    readonly #worker:Worker;
    readonly #exit:Promise<void>;
    private constructor(private readonly job:Job,private readonly verify:()=>void,progress?:S3ProgressSink) {
        this.#worker=new Worker(__filename,{workerData:job});
        let failure:Error|undefined;
        this.#worker.on('message',(reply:Reply|{kind:'progress';value:S3ProcessingProgress})=>{
            if(reply.kind==='progress'){if(!this.#closed&&this.#pending&&!this.#overview)reportS3Progress(progress,reply.value);return;}
            const p=this.#pending;this.#pending=null;
            if(!p)return;
            if(this.#closed)p.reject(Error('flac_waveform_closed'));
            else if(reply.kind==='failed')p.reject(Error(reply.reason));
            else p.resolve(reply);
        });
        this.#worker.once('error',()=>{failure=Error('flac_waveform_worker_failed');});
        this.#exit=new Promise(resolve=>this.#worker.once('exit',()=>{
            this.#closed=true;this.#overview=null;
            const p=this.#pending;this.#pending=null;p?.reject(failure??Error('flac_waveform_worker_exited'));resolve();
        }));
    }
    private receive(request?:Request):Promise<Reply> {
        assert.ok(!this.#closed&&!this.#pending,'flac_waveform_closed_or_busy');
        return new Promise((resolve,reject)=>{
            this.#pending={resolve,reject};
            if(request)try{this.#worker.postMessage(request);}catch{this.#pending=null;reject(Error('flac_waveform_worker_failed'));}
        });
    }
    static async open(root:string,recording:string,token:number,source:S3VersionedReplayAudioSource,
        directory:string,signal?:AbortSignal,progress?:S3ProgressSink):Promise<S3VersionedReplayFlacWaveform> {
        assert.ok(!signal?.aborted,'decode_cancelled');
        const s=source.status;
        assert.ok(Number.isSafeInteger(token)&&token>0&&s.status==='delivery_ready'&&s.url===`/api/replay/audio/${token}`&&source.isCurrent(),
            'flac_waveform_no_current_source');
        assert.equal(s.identity.kind,'flac','flac_waveform_requires_flac');
        assert.ok(path.isAbsolute(directory),'compressed_decoder_unavailable');
        root=path.resolve(root);recording=path.resolve(recording);
        const {guard}=sourceGuard(root,recording,s.filename);
        assert.ok(guard&&guard.selected.filename===s.identity.filename&&guard.selected.bytes===s.identity.bytes&&guard.selected.formatHint==='flac',
            'flac_waveform_source_changed');
        const decoderStamp=()=>{
            const pair=resolveS3DecoderPaths(directory);
            return [pair.ffmpeg,pair.ffprobe].map(file=>{
                const st=fs.lstatSync(file,{bigint:true});
                assert.ok(st.isFile()&&!st.isSymbolicLink()&&st.size>0n,'flac_waveform_decoder_invalid');
                return [file,st.dev,st.ino,st.mode,st.size,st.mtimeNs,st.ctimeNs].join(':');
            });
        };
        const decoders=decoderStamp();
        const verify=()=>{
            assert.ok(source.isCurrent(),'flac_waveform_source_changed');guard.verify();
            assert.deepEqual(decoderStamp(),decoders,'flac_waveform_decoder_changed');
        };
        verify();
        const h=new S3VersionedReplayFlacWaveform({root,recording,token,identity:s.identity,timeline:s.timeline,directory,reportProgress:!!progress},verify,progress);
        const abort=()=>{void h.close();};signal?.addEventListener('abort',abort,{once:true});
        try {
            const ready=h.receive();if(signal?.aborted)abort();
            const reply=await ready;assert.ok(!signal?.aborted,'decode_cancelled');verify();
            assert.equal(reply.kind,'ready');if(reply.kind!=='ready')throw Error('flac_waveform_worker_protocol');
            assert.equal(reply.overview.sessionToken,token);assert.equal(reply.overview.filename,s.filename);
            assert.deepEqual(reply.overview.timeline,s.timeline);h.#overview=reply.overview;return h;
        }catch(error){await h.close();if(signal?.aborted)throw Error('decode_cancelled');throw error;}
        finally{signal?.removeEventListener('abort',abort);}
    }
    private current(token:number):S3ReplayFlacOverview {
        assert.ok(!this.#closed&&this.#overview&&token===this.job.token,'flac_waveform_closed_or_stale');
        try{this.verify();return this.#overview;}
        catch{void this.close();throw Error('flac_waveform_source_changed');}
    }
    overview(token:number):S3ReplayFlacOverview {
        // Typed arrays are mutable; never return the stored overview itself.
        return structuredClone(this.current(token));
    }
    async read(token:number,start:number,end:number,bin:number,signal?:AbortSignal):Promise<S3ReplayFlacDetail> {
        const o=this.current(token);checkRequest(o.timeline,start,end,bin);
        assert.ok(!signal?.aborted,'decode_cancelled');assert.ok(!this.#pending,'flac_waveform_busy');
        const abort=()=>{void this.close();};signal?.addEventListener('abort',abort,{once:true});
        try {
            const pending=this.receive({kind:'detail',start,end,bin});if(signal?.aborted)abort();
            const reply=await pending;assert.ok(!signal?.aborted,'decode_cancelled');this.current(token);
            assert.equal(reply.kind,'detail');if(reply.kind!=='detail')throw Error('flac_waveform_worker_protocol');
            const d=reply.detail;assert.equal(d.sessionToken,token);assert.equal(d.filename,o.filename);
            assert.equal(d.startFrame,start);assert.equal(d.endFrame,end);assert.equal(d.level.framesPerBin,bin);
            assert.equal(d.level.binCount,Math.ceil((end-start)/bin));assert.equal(d.level.peaks.length,d.level.binCount*o.timeline.channels*2);
            return d;
        }catch(error){await this.close();if(signal?.aborted)throw Error('decode_cancelled');throw error;}
        finally{signal?.removeEventListener('abort',abort);}
    }
    // Native-frame window compatible with the existing visual renderer. The
    // cached pyramid is never copied in full for each viewport request.
    async visualWindow(token:number,start:number,end:number,bins:number,signal?:AbortSignal) {
        const o=this.current(token),t=o.timeline;
        assert.ok(!this.#pending&&!signal?.aborted,'flac_waveform_busy_or_cancelled');
        assert.ok(Number.isSafeInteger(start)&&Number.isSafeInteger(end)&&start>=0&&end>start&&end<=t.sampleFrames&&
            Number.isSafeInteger(bins)&&bins>=1&&bins<=2048,'flac_visual_window_limit');
        const desired=Math.max(1,Math.ceil((end-start)/bins));
        if(desired<o.levels[0].framesPerBin&&end-start<=MAX_FRAMES){
            const d=await this.read(token,start,end,desired,signal);
            return {startFrame:d.startFrame,endFrame:d.endFrame,framesPerBin:d.level.framesPerBin,
                binCount:d.level.binCount,peaks:Array.from(d.level.peaks)};
        }
        const l=o.levels.find(l=>Math.ceil(end/l.framesPerBin)-Math.floor(start/l.framesPerBin)<=bins)
            ??o.levels[o.levels.length-1];
        const i=Math.floor(start/l.framesPerBin),j=Math.min(l.binCount,Math.ceil(end/l.framesPerBin));
        this.current(token);
        return {startFrame:i*l.framesPerBin,endFrame:Math.min(t.sampleFrames,j*l.framesPerBin),
            framesPerBin:l.framesPerBin,binCount:j-i,peaks:Array.from(l.peaks.subarray(i*t.channels*2,j*t.channels*2))};
    }
    async close():Promise<void> {
        if(!this.#closed){this.#closed=true;this.#overview=null;try{this.#worker.postMessage({kind:'close'} satisfies Request);}catch{/* Already exiting. */}}
        await this.#exit;
    }
}
async function runWorker(job:Job):Promise<void> {
    const port=parentPort!;const controller=new AbortController();let handle:S3SessionCompressedWaveform|undefined;
    let closing=false,busy=true;
    const finish=async()=>{await handle?.close();port.close();};
    const fail=()=>{closing=true;controller.abort();port.postMessage({kind:'failed',reason:'flac_waveform_worker_refused'} satisfies Reply);};
    port.on('message',(request:Request)=>{
        if(request.kind==='close'){closing=true;controller.abort();if(!busy)void finish();return;}
        if(closing||busy||!handle||request.kind!=='detail')return;
        busy=true;void (async()=>{
            try{checkRequest(job.timeline,request.start,request.end,request.bin);
                const d=await handle!.read(request.start,request.end,request.bin,controller.signal);
                if(!closing)port.postMessage({kind:'detail',detail:{...d,sessionToken:job.token,filename:job.identity.filename}} satisfies Reply);
            }catch{if(!closing)fail();}
            finally{busy=false;if(closing)await finish();}
        })();
    });
    try {
        assert.equal(job.identity.kind,'flac');const {found,guard}=sourceGuard(job.root,job.recording,job.identity.filename,controller.signal);
        assert.ok(guard&&found.selectedPath&&guard.selected.formatHint==='flac');
        // Verify original content, not just the name, byte size or duration.
        const {filename,bytes,sha256}=job.identity;
        const progress:S3ProgressSink|undefined=job.reportProgress?value=>{if(!closing&&!controller.signal.aborted)port.postMessage({kind:'progress',value});}:undefined;
        let hashed=0;const counter=progress?new S3ProgressCounter(progress,'hash_audio',bytes):undefined;
        assert.deepEqual(hashFile(found.selectedPath,MAX_BYTES,counter?chunk=>{hashed+=chunk.length;counter.update(hashed);}:undefined),{filename,bytes,sha256});
        guard.verify();counter?.finish();
        handle=await S3SessionCompressedWaveform.open(job.root,job.recording,filename,job.directory,controller.signal,progress);
        guard.verify();const o=handle.overview();verifyOverview(job,o);
        if(!closing)port.postMessage({kind:'ready',overview:{sessionToken:job.token,filename,timeline:job.timeline,indexBytes:o.indexBytes,levels:o.levels}} satisfies Reply);
    }catch{if(!closing)fail();}
    finally{busy=false;if(closing)await finish();}
}
async function test(directory:string):Promise<void> {
    const pair=resolveS3DecoderPaths(directory),root=fs.mkdtempSync(path.join(os.tmpdir(),'s3-replay-flac-waveform-'));
    const name='StageS3-2002-01-24T05-59-00-305Z-85e380',dir=path.join(root,name),recording=path.join(dir,name+'.jsonl');
    const wav=path.join(dir,'Mix.wav'),flac=path.join(dir,'Mix.flac'),frames=8*44100+217,rate=44100,token=7;
    const telemetry='{}\n',pcm=Buffer.alloc(44+frames*4);let h:S3VersionedReplayFlacWaveform|undefined,source:S3VersionedReplayAudioSource|undefined;
    pcm.write('RIFF',0);pcm.writeUInt32LE(pcm.length-8,4);pcm.write('WAVEfmt ',8);pcm.writeUInt32LE(16,16);
    pcm.writeUInt16LE(1,20);pcm.writeUInt16LE(2,22);pcm.writeUInt32LE(rate,24);pcm.writeUInt32LE(rate*4,28);
    pcm.writeUInt16LE(4,32);pcm.writeUInt16LE(16,34);pcm.write('data',36);pcm.writeUInt32LE(frames*4,40);
    for(let i=0;i<frames;i++){pcm.writeInt16LE(Math.round(12000*Math.sin(i*.11)),44+i*4);pcm.writeInt16LE(Math.round(9000*Math.cos(i*.07)),46+i*4);}
    try {
        fs.mkdirSync(dir);fs.writeFileSync(recording,telemetry);fs.writeFileSync(wav,pcm);
        const env={...process.env};for(const k of Object.keys(env))if(k.toUpperCase()==='FFREPORT')delete env[k];
        execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-i',wav,'-c:a','flac',flac],
            {env,cwd:path.dirname(pair.ffmpeg),windowsHide:true,timeout:30000,maxBuffer:1024*1024});
        const original=fs.readFileSync(flac);
        const load=(choice:string)=>S3VersionedReplayAudioSource.loadSupportedInWorker(root,recording,token,choice,directory);
        source=await load('Mix.wav');await assert.rejects(()=>S3VersionedReplayFlacWaveform.open(root,recording,token,source!,directory),/requires_flac/);source.dispose();
        source=await load('Mix.flac');assert.equal(source.status.status,'delivery_ready',source.status.reason??'');
        const open=(signal?:AbortSignal)=>S3VersionedReplayFlacWaveform.open(root,recording,token,source!,directory,signal);
        await assert.rejects(()=>S3VersionedReplayFlacWaveform.open(root,recording,token+1,source!,directory),/no_current_source/);
        const cancelled=new AbortController();cancelled.abort();await assert.rejects(()=>open(cancelled.signal),/decode_cancelled/);
        const progress:S3ProcessingProgress[]=[];
        h=await S3VersionedReplayFlacWaveform.open(root,recording,token,source!,directory,undefined,p=>progress.push(p));
        const o=h.overview(token);assert.equal(o.filename,'Mix.flac');assert.equal(o.timeline.sampleFrames,frames);
        const hash=progress.filter(p=>p.phase==='hash_audio'),decoded=progress.filter(p=>p.phase==='decode_audio');
        assert.equal(hash[0].completed,0);assert.equal(hash[hash.length-1].completed,original.length);
        assert.equal(decoded[0].completed,0);assert.equal(decoded[decoded.length-1].completed,frames);
        console.log('R6G1B1 waveform worker progress and independent terminal reply: PASS');
        assert.equal(o.levels[0].binCount,Math.ceil(frames/o.levels[0].framesPerBin));assert.ok(o.indexBytes>0);
        assert.throws(()=>h!.overview(token+1));o.levels[0].peaks.fill(0);assert.notDeepEqual(h.overview(token).levels[0].peaks,o.levels[0].peaks);
        // Independent PCM extrema for the overview and each requested native-frame bin.
        const compare=async(start:number,end:number,bin:number)=>{
            const result=await h!.read(token,start,end,bin);const peaks:number[]=[];
            for(let p=start;p<end;p+=bin)for(let channel=0;channel<2;channel++){
                let min=Infinity,max=-Infinity;for(let i=p;i<Math.min(end,p+bin);i++){const x=pcm.readInt16LE(44+i*4+channel*2)/32768;min=Math.min(min,x);max=Math.max(max,x);}peaks.push(min,max);
            }assert.deepEqual(result.level.peaks,Float32Array.from(peaks));
        };
        const level=h.overview(token).levels[0];
        for(let i=0;i<level.binCount;i++)for(let channel=0;channel<2;channel++){
            let min=Infinity,max=-Infinity;for(let f=i*level.framesPerBin;f<Math.min(frames,(i+1)*level.framesPerBin);f++){
                const x=pcm.readInt16LE(44+f*4+channel*2)/32768;min=Math.min(min,x);max=Math.max(max,x);
            }
            assert.equal(level.peaks[i*4+channel*2],min);assert.equal(level.peaks[i*4+channel*2+1],max);
        }
        await compare(9000,10000,13);await compare(5,300,1);await compare(frames-900,frames,23);
        await assert.rejects(()=>h!.read(token,0,frames+1,1),/detail_limit/);
        const active=h.read(token,1000,2000,10);await assert.rejects(()=>h!.read(token,0,100,1),/busy/);await active;
        console.log('R6F3 persistent worker, exact stereo overview/detail, bounded requests, token and ownership controls: PASS');
        fs.appendFileSync(recording,'\n');assert.throws(()=>h!.overview(token),/source_changed/);await h.close();h=undefined;source.dispose();fs.writeFileSync(recording,telemetry);
        source=await load('Mix.flac');const stop=new AbortController();const opening=open(stop.signal);stop.abort();await assert.rejects(()=>opening,/decode_cancelled/);
        h=await open();const abort=new AbortController(),reading=h.read(token,10000,16000,2,abort.signal);abort.abort();await assert.rejects(()=>reading,/decode_cancelled/);await h.close();
        assert.throws(()=>h!.overview(token));source.dispose();assert.deepEqual(fs.readFileSync(flac),original);assert.deepEqual(fs.readFileSync(wav),pcm);
        assert.equal(fs.readFileSync(recording,'utf8'),telemetry);assert.ok(!fs.existsSync(path.join(dir,'sync.json')));
        console.log('R6F3 stale source refusal, cooperative opening/detail cancellation and original preservation: PASS (hardware NONE)');
    }finally{await h?.close();source?.dispose();fs.rmSync(root,{recursive:true,force:true});}
}
if(!isMainThread&&require.main===module)void runWorker(workerData as Job).catch(()=>{parentPort?.close();process.exitCode=1;});
else if(require.main===module)void (async()=>{
    const args=process.argv.slice(2);assert.ok(args.length===2&&args[0]==='--probe','Usage: s3-versioned-replay-flac-waveform.js --probe <absolute decoder directory>');await test(args[1]);
})().catch(error=>{console.error('R6F3 FLAC waveform worker FAILED:',error);process.exitCode=1;});
