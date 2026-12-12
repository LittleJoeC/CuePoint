import * as assert from 'node:assert/strict';
import type { S3ProgressSink } from './s3-processing-progress';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { discoverS3RecordingAudio } from './s3-recording-audio-discovery';
import type { S3AudioDiscovery } from './s3-recording-audio-discovery';
import { PeakAccumulator } from './s3-compressed-waveform';
import { S3VerifiedCompressedDetailIndex } from './s3-verified-compressed-detail';
import type { S3VerifiedCompressedDetail } from './s3-verified-compressed-detail';
import type { S3WaveformLevel } from './s3-recording-waveform';
import type { S3DecodedFrameAudit } from './s3-decoded-frame-audit';
import { resolveS3DecoderPaths } from './s3-audio-decoder-runtime';
import { readS3CompressedWaveformDetailReference } from './s3-compressed-waveform-detail';

// R6C2D: worker-owned compressed waveform handle for ONE admitted session.
// Caller cancels a pending open and closes/awaits the old handle before
// changing sessions. No HTTP path input, calibration or playback authority.
// Overview, analysis and index share the same audited PCM pass.
function snapshot(file:string, directory=false):string {
    const s=fs.lstatSync(file,{bigint:true});
    assert.ok(!s.isSymbolicLink() && (directory?s.isDirectory():s.isFile()&&s.size>0n),'waveform_session_invalid_source');
    // The folder's identity, not mtime, matters: creating a sync sidecar
    // must not invalidate an otherwise unchanged audio/telemetry pair.
    return (directory?[s.dev,s.ino,s.mode]:[s.dev,s.ino,s.mode,s.size,s.mtimeNs,s.ctimeNs]).join(':');
}
function equalDiscovery(a:S3AudioDiscovery,b:S3AudioDiscovery):boolean {
    return b.status==='available' && a.selectedPath===b.selectedPath && a.selected?.filename===b.selected?.filename &&
        a.candidates.length===b.candidates.length && a.candidates.every((c,i)=>c.filename===b.candidates[i].filename&&
            c.bytes===b.candidates[i].bytes&&c.formatHint===b.candidates[i].formatHint);
}
function copyLevel(l:S3WaveformLevel):S3WaveformLevel {
    return Object.freeze({framesPerBin:l.framesPerBin,binCount:l.binCount,peaks:l.peaks.slice()});
}
export type S3SessionCompressedOverview=Readonly<{
    filename:string; audit:S3DecodedFrameAudit; indexBytes:number;
    levels:readonly S3WaveformLevel[]; analysis:S3WaveformLevel;
}>;
export class S3SessionCompressedWaveform {
    #index:S3VerifiedCompressedDetailIndex|null;
    #data:Pick<S3SessionCompressedOverview,'levels'|'analysis'>|null;
    #active:Promise<S3VerifiedCompressedDetail>|null=null;
    #cancel:AbortController|null=null;
    #closed=false;
    private constructor(private readonly verifySource:()=>void,index:S3VerifiedCompressedDetailIndex,
        data:Pick<S3SessionCompressedOverview,'levels'|'analysis'>,private readonly filename:string) {
        this.#index=index;this.#data=data;
    }
    static async open(root:string,recording:string,choice:string|undefined,directory:string,
        signal?:AbortSignal,progress?:S3ProgressSink):Promise<S3SessionCompressedWaveform> {
        assert.ok(!signal?.aborted,'decode_cancelled');
        root=path.resolve(root);recording=path.resolve(recording);
        const found=discoverS3RecordingAudio(root,recording,choice);
        assert.ok(found.status==='available'&&found.selected&&found.selectedPath,found.reason??'waveform_session_unavailable');
        const file=found.selectedPath,selected=found.selected;
        assert.ok(selected.formatHint==='flac'||selected.formatHint==='mp3','waveform_session_not_compressed');
        const capture=()=>[snapshot(path.dirname(file),true),snapshot(recording),snapshot(file)];
        const before=capture();
        const verify=()=>{
            assert.ok(equalDiscovery(found,discoverS3RecordingAudio(root,recording,choice))&&
                capture().every((s,i)=>s===before[i]),'waveform_session_source_changed');
        };
        assert.equal(fs.lstatSync(file,{bigint:true}).size,BigInt(selected.bytes),'waveform_session_source_changed');
        verify();
        let accumulator:PeakAccumulator|undefined;
        const index=await S3VerifiedCompressedDetailIndex.build(directory,file,signal,decoded=>{
            assert.equal(decoded.kind,selected.formatHint,'waveform_session_format_mismatch');
            assert.equal(decoded.fileBytes,selected.bytes,'waveform_session_size_mismatch');
            const a=new PeakAccumulator(decoded.timeline);accumulator=a;
            return chunk=>a.add(chunk);
        },progress);
        assert.ok(!signal?.aborted,'decode_cancelled');
        verify();index.assertCurrent(signal);
        assert.ok(accumulator,'waveform_session_consumer_missing');
        return new S3SessionCompressedWaveform(verify,index,accumulator.finish(),selected.filename);
    }
    private current():S3VerifiedCompressedDetailIndex {
        assert.ok(!this.#closed&&this.#index&&this.#data,'waveform_session_closed');
        try{this.verifySource();this.#index.assertCurrent();return this.#index;}
        catch{this.#closed=true;this.#cancel?.abort();this.#index=null;this.#data=null;throw new Error('waveform_session_source_changed');}
    }
    overview():S3SessionCompressedOverview {
        const index=this.current(),data=this.#data!;
        // Never expose the stored mutable typed arrays to callers.
        const levels=Object.freeze(data.levels.map(copyLevel));
        const analysis=data.analysis===data.levels[0]?levels[0]:copyLevel(data.analysis);
        return Object.freeze({filename:this.filename,audit:index.audit,indexBytes:index.indexBytes,levels,analysis});
    }
    async read(start:number,end:number,bin:number,signal?:AbortSignal):Promise<S3VerifiedCompressedDetail> {
        const index=this.current();assert.ok(!this.#active,'waveform_session_busy');
        assert.ok(!signal?.aborted,'decode_cancelled');
        const controller=new AbortController();this.#cancel=controller;
        const cancel=()=>controller.abort();signal?.addEventListener('abort',cancel,{once:true});
        if(signal?.aborted)cancel();
        const operation=(async()=>{
            const result=await index.read(start,end,bin,controller.signal);
            assert.ok(!controller.signal.aborted,'decode_cancelled');
            this.current();return result;
        })();
        this.#active=operation;
        try{return await operation;}
        catch(error){if(!this.#closed)this.current();throw error;}
        finally{signal?.removeEventListener('abort',cancel);this.#active=null;this.#cancel=null;}
    }
    async close():Promise<void> {
        this.#closed=true;this.#cancel?.abort();
        this.#data=null;this.#index=null;
        const pending=this.#active;
        if(pending)await pending.catch(()=>{});
    }
}
function unit():void {
    const l={framesPerBin:1,binCount:1,peaks:new Float32Array([-1,1])};
    const c=copyLevel(l);c.peaks[0]=0;assert.equal(l.peaks[0],-1);
    console.log('R6C2D overview ownership and defensive copy: PASS');
}
async function actual(directory:string):Promise<void> {
    const pair=resolveS3DecoderPaths(directory),root=fs.mkdtempSync(path.join(os.tmpdir(),'s3-session-waveform-'));
    const name='StageS3-2000-01-01T00-00-00-000Z-a00002',dir=path.join(root,name),recording=path.join(dir,name+'.jsonl');
    const flac=path.join(dir,'Reference.flac'),mp3=path.join(dir,'Mix.mp3');
    const env={...process.env};for(const k of Object.keys(env))if(k.toUpperCase()==='FFREPORT')delete env[k];
    let handle:S3SessionCompressedWaveform|undefined;
    const open=(choice?:string,signal?:AbortSignal)=>S3SessionCompressedWaveform.open(root,recording,choice,directory,signal);
    try {
        fs.mkdirSync(dir);fs.writeFileSync(recording,'{}\n');
        for(const [file,args] of [[flac,['-c:a','flac']],[mp3,['-c:a','libmp3lame','-q:a','2']]] as const)
            execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-f','lavfi','-i',
                'sine=frequency=440:sample_rate=44100:duration=5','-ac','2',...args,file],
                {env,cwd:path.dirname(pair.ffmpeg),windowsHide:true,timeout:30000,maxBuffer:1024*1024});
        await assert.rejects(open(),/multiple_audio_candidates/);
        await assert.rejects(open('../Mix.mp3'),/invalid_audio_selection/);
        const before=fs.readFileSync(flac);
        handle=await open('Reference.flac');
        const overview=handle.overview();assert.equal(overview.audit.decoded.timeline.sampleFrames,220500);
        assert.ok(overview.indexBytes>0);assert.equal(overview.filename,'Reference.flac');
        const old=overview.levels[0].peaks[0];overview.levels[0].peaks[0]=99;
        assert.equal(handle.overview().levels[0].peaks[0],old);
        fs.writeFileSync(path.join(dir,'sync.json'),'{}');
        const start=44100*4+13,end=start+255;
        const got=await handle.read(start,end,7),ref=await readS3CompressedWaveformDetailReference(directory,flac,start,end,7);
        assert.ok(got.level.peaks.every((v,i)=>v===ref.level.peaks[i]));
        await assert.rejects(handle.read(-1,2,1),/request_limit/);
        const cancel=new AbortController();cancel.abort();await assert.rejects(handle.read(0,1,1,cancel.signal),/decode_cancelled/);
        const running=handle.read(start,end,1);const rejected=assert.rejects(running,/decode_cancelled|waveform_session_closed/);
        await assert.rejects(handle.read(0,1,1),/waveform_session_busy/);
        await handle.close();await rejected;await handle.close();
        assert.throws(()=>handle!.overview(),/waveform_session_closed/);
        assert.deepEqual(fs.readFileSync(flac),before);
        handle=await open('Mix.mp3');
        assert.equal(handle.overview().audit.decoded.timeline.sampleFrames,220500);
        const m=await handle.read(start,end,7),mr=await readS3CompressedWaveformDetailReference(directory,mp3,start,end,7);
        assert.ok(m.level.peaks.every((v,i)=>v===mr.level.peaks[i]));
        fs.writeFileSync(path.join(dir,'Other.mp3'),'new candidate');
        assert.throws(()=>handle!.overview(),/waveform_session_source_changed/);
        await handle.close();fs.unlinkSync(path.join(dir,'Other.mp3'));
        handle=await open('Reference.flac');fs.appendFileSync(flac,'x');
        await assert.rejects(handle.read(0,1,1),/waveform_session_source_changed/);
        await handle.close();
        fs.writeFileSync(flac,before);handle=await open('Reference.flac');fs.appendFileSync(recording,'{}\n');
        assert.throws(()=>handle!.overview(),/waveform_session_source_changed/);
        console.log('R6C2D real combined FLAC/MP3 waveform and index, exact detail, close/cancel and stale session refusal: PASS (hardware NONE)');
    }finally{await handle?.close();fs.rmSync(root,{recursive:true,force:true});}
}
async function main():Promise<void>{
    unit();if(process.argv.length===2)return;
    assert.ok(process.argv.length===4&&process.argv[2]==='--probe','Usage: s3-session-compressed-waveform.js [--probe <absolute decoder directory>]');
    await actual(process.argv[3]);
}
if(require.main===module)void main().catch(error=>{console.error('R6C2D session compressed waveform FAILED:',error);process.exitCode=1;});
