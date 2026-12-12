import { withoutS3LegacyContext } from './s3-legacy-compatibility';
import * as assert from 'node:assert/strict';
import type { S3ProgressSink } from './s3-processing-progress';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { auditS3DecodedFrames } from './s3-decoded-frame-audit';
import type { S3DecodedFrameAudit } from './s3-decoded-frame-audit';
import type { S3CompressedDecodeProbe } from './s3-compressed-audio-decode-probe';
import { resolveS3DecoderPaths } from './s3-audio-decoder-runtime';
import type { S3WaveformLevel } from './s3-recording-waveform';
import { readS3CompressedWaveformDetailReference } from './s3-compressed-waveform-detail';

// R6C2C: worker-side research API. Every covering PCM block must match the
// initial audited decode. No persistent PCM, no approximate seek admission.
const BLOCK = 8192, HASH = 32, MAX_FRAMES = 192000 * 30, MAX_BINS = 8192;
function stamp(file: string): string {
    const s = fs.lstatSync(file, { bigint: true });
    assert.ok(s.isFile() && !s.isSymbolicLink() && s.size > 0n, 'detail_invalid_source');
    return [s.dev,s.ino,s.mode,s.size,s.mtimeNs,s.ctimeNs].join(':');
}
function env(): NodeJS.ProcessEnv {
    const e: NodeJS.ProcessEnv = { ...withoutS3LegacyContext(process.env), AV_LOG_FORCE_NOCOLOR: '1' };
    for (const key of Object.keys(e)) if (key.toUpperCase() === 'FFREPORT') delete e[key];
    return e;
}
function cancelled(signal?: AbortSignal): void { assert.ok(!signal?.aborted, 'decode_cancelled'); }
function range(start: number, end: number, bin: number): void {
    assert.ok(Number.isSafeInteger(start) && start >= 0 && Number.isSafeInteger(end) && end > start &&
        end-start <= MAX_FRAMES && Number.isSafeInteger(bin) && bin >= 1 && bin <= MAX_FRAMES &&
        Math.ceil((end-start)/bin) <= MAX_BINS, 'detail_request_limit');
}
class BlockHashes {
    private readonly hashes: Buffer;
    private seen = 0; private block = 0; private pending = 0;
    private hash = createHash('sha256');
    constructor(private readonly total: number, private readonly blockBytes: number) {
        this.hashes = Buffer.alloc(Math.ceil(total/blockBytes)*HASH);
    }
    add(chunk: Buffer): void {
        assert.ok(chunk.length <= this.total-this.seen, 'detail_index_overrun');
        let off = 0;
        while (off < chunk.length) {
            const n = Math.min(chunk.length-off, this.blockBytes-this.pending);
            this.hash.update(chunk.subarray(off,off+n)); off+=n; this.seen+=n; this.pending+=n;
            if (this.pending === this.blockBytes || this.seen === this.total) {
                this.hash.digest().copy(this.hashes,this.block++*HASH);
                this.hash = createHash('sha256'); this.pending=0;
            }
        }
    }
    finish(): Buffer {
        assert.ok(this.seen===this.total && this.pending===0 && this.block*HASH===this.hashes.length,'detail_index_incomplete');
        return this.hashes;
    }
}
function matchBlocks(raw: Buffer, hashes: Buffer, first: number, blockBytes: number): boolean {
    for (let off=0, block=first; off<raw.length; off+=blockBytes,block++) {
        const expected=hashes.subarray(block*HASH,(block+1)*HASH);
        if (expected.length!==HASH || !createHash('sha256').update(raw.subarray(off,off+blockBytes)).digest().equals(expected)) return false;
    }
    return raw.length>0;
}
function peaks(raw: Buffer, channels: number, start: number, end: number, bin: number): S3WaveformLevel {
    const binCount=Math.ceil((end-start)/bin), values=new Float32Array(binCount*channels*2);
    for(let i=0;i<values.length;i+=2){values[i]=Infinity;values[i+1]=-Infinity;}
    for(let i=start;i<end;i++) for(let c=0;c<channels;c++) {
        const v=raw.readFloatLE((i*channels+c)*4), p=(Math.floor((i-start)/bin)*channels+c)*2;
        assert.ok(Number.isFinite(v),'detail_nonfinite_pcm');
        if(v<values[p])values[p]=v;if(v>values[p+1])values[p+1]=v;
    }
    return Object.freeze({framesPerBin:bin,binCount,peaks:values});
}
// Bounded output buffer; settle only after child and pipes close.
function decodeWindow(exe:string,file:string,audit:S3DecodedFrameAudit,start:number,end:number,
    seekSeconds:number,signal?:AbortSignal):Promise<Buffer>{
    cancelled(signal);
    const t=audit.decoded.timeline, base=seekSeconds*t.sampleRate;
    const raw=Buffer.alloc((end-start)*t.channels*4);
    const args=['-hide_banner','-nostdin','-v','error','-xerror','-max_alloc','67108864',
        '-protocol_whitelist','file,pipe','-err_detect','crccheck+explode','-threads','1','-f',audit.decoded.kind,
        '-c:a',audit.decoded.decoderName,...(seekSeconds>0?['-ss',String(seekSeconds)]:[]),'-i',file,
        '-map','0:a:0','-vn','-sn','-dn','-filter_threads','1','-af',`atrim=start_sample=${start-base}:end_sample=${end-base}`,
        '-c:a','pcm_f32le','-f','f32le','pipe:1'];
    return new Promise((resolve,reject)=>{
        const child=spawn(exe,args,{cwd:path.dirname(exe),env:env(),shell:false,windowsHide:true,stdio:['ignore','pipe','pipe']});
        let failure:Error|null=null, count=0;
        const fail=(error:Error)=>{if(failure!==null)return;failure=error;try{child.kill('SIGKILL');}catch{/* close owns settlement */}};
        const cancel=()=>fail(new Error('decode_cancelled'));
        const timer=setTimeout(()=>fail(new Error('detail_window_timeout')),30*60*1000);
        signal?.addEventListener('abort',cancel,{once:true});
        child.on('error',()=>fail(new Error('detail_window_process_error')));
        child.stdout.on('error',()=>fail(new Error('detail_window_stdout_error')));
        child.stderr.on('error',()=>fail(new Error('detail_window_stderr_error')));
        child.stderr.on('data',(b:Buffer)=>{if(b.length)fail(new Error('detail_window_decoder_error'));});
        child.stdout.on('data',(b:Buffer)=>{
            if(failure!==null)return;
            if(b.length>raw.length-count){fail(new Error('detail_window_overrun'));return;}
            b.copy(raw,count);count+=b.length;
        });
        child.once('close',code=>{
            clearTimeout(timer);signal?.removeEventListener('abort',cancel);
            if(failure!==null)reject(failure);
            else if(code!==0||count!==raw.length)reject(new Error('detail_window_count_mismatch'));
            else resolve(raw);
        });
        if(signal?.aborted)cancel();
    });
}
export type S3VerifiedCompressedDetail=Readonly<{
    startFrame:number;endFrame:number;level:S3WaveformLevel;
    strategy:'verified_input_seek'|'verified_from_start';
}>;
export class S3VerifiedCompressedDetailIndex {
    #hashes:Buffer; #files:readonly string[]; #stamps:readonly string[]; #busy=false;
    private constructor(files:readonly string[], stamps:readonly string[],
        public readonly audit:S3DecodedFrameAudit, hashes:Buffer){
        this.#files=files;this.#stamps=stamps;this.#hashes=hashes;
    }
    get indexBytes():number{return this.#hashes.length;}
    private verify(signal?:AbortSignal):void{
        cancelled(signal);
        assert.ok(this.#files.every((f,i)=>stamp(f)===this.#stamps[i]),'detail_index_source_changed');
    }
    assertCurrent(signal?:AbortSignal):void { this.verify(signal); }
    static async build(directory:string,file:string,signal?:AbortSignal,
        createConsumer?: (decoded:S3CompressedDecodeProbe)=>(chunk:Buffer)=>void, progress?:S3ProgressSink):Promise<S3VerifiedCompressedDetailIndex>{
        cancelled(signal);
        const pair=resolveS3DecoderPaths(directory), files=[file,pair.ffmpeg,pair.ffprobe], before=files.map(stamp);
        let index:BlockHashes|undefined;
        const audit=await auditS3DecodedFrames(directory,file,signal,decoded=>{
            const t=decoded.timeline;
            const h=new BlockHashes(t.sampleFrames*t.channels*4,BLOCK*t.channels*4);index=h;
            const consume=createConsumer?.(decoded);
            return chunk=>{h.add(chunk);consume?.(chunk);};
        },progress);
        assert.ok(index!==undefined,'detail_index_missing');
        const result=new S3VerifiedCompressedDetailIndex(files,before,audit,index.finish());
        result.verify(signal);return result;
    }
    async read(start:number,end:number,bin:number,signal?:AbortSignal):Promise<S3VerifiedCompressedDetail>{
        range(start,end,bin);this.verify(signal);
        const t=this.audit.decoded.timeline;
        assert.ok(end<=t.sampleFrames,'detail_range_exceeds_audio');
        assert.ok(!this.#busy,'detail_index_busy');this.#busy=true;
        try{
            const first=Math.floor(start/BLOCK), a=first*BLOCK,
                b=Math.min(t.sampleFrames,Math.ceil(end/BLOCK)*BLOCK);
            // Whole-second seek with two seconds of preroll. Hashes, not
            // seek timestamps, are the authority for the returned samples.
            const seek=Math.max(0,Math.floor(a/t.sampleRate)-2);
            const attempt=async(seconds:number)=>{
                this.verify(signal);
                const raw=await decodeWindow(this.#files[1],this.#files[0],this.audit,a,b,seconds,signal);
                this.verify(signal);
                assert.ok(matchBlocks(raw,this.#hashes,first,BLOCK*t.channels*4),'detail_window_hash_mismatch');
                return peaks(raw,t.channels,start-a,end-a,bin);
            };
            let level:S3WaveformLevel|undefined;
            if(seek>0){
                try{level=await attempt(seek);}catch{this.verify(signal);}
                if(level!==undefined)return Object.freeze({startFrame:start,endFrame:end,level,strategy:'verified_input_seek'});
            }
            level=await attempt(0);
            return Object.freeze({startFrame:start,endFrame:end,level,strategy:'verified_from_start'});
        }finally{this.#busy=false;}
    }
}
function unit():void{
    const bytes=Buffer.from('0123456789abcdefghi'), h=new BlockHashes(bytes.length,8);
    for(let i=0;i<bytes.length;i+=3)h.add(bytes.subarray(i,i+3));
    const index=h.finish();assert.equal(index.length,96);
    assert.ok(matchBlocks(bytes,index,0,8));assert.ok(matchBlocks(bytes.subarray(8),index,1,8));
    const altered=Buffer.from(bytes);altered[9]^=1;assert.ok(!matchBlocks(altered,index,0,8));
    assert.ok(!matchBlocks(bytes.subarray(8),index,0,8));
    const incomplete=new BlockHashes(10,8);incomplete.add(Buffer.alloc(9));assert.throws(()=>incomplete.finish(),/incomplete/);
    assert.throws(()=>range(0,8193,1),/request_limit/);
    console.log('R6C2C split hash blocks, partial tail, mismatch and range refusal: PASS');
}
async function actual(directory:string):Promise<void>{
    const pair=resolveS3DecoderPaths(directory),root=fs.mkdtempSync(path.join(os.tmpdir(),'s3-verified-detail-'));
    try{
        const wav=path.join(root,'reference.wav'),n=44100*12+17,raw=Buffer.alloc(44+n*4);
        raw.write('RIFF',0);raw.writeUInt32LE(raw.length-8,4);raw.write('WAVEfmt ',8);raw.writeUInt32LE(16,16);
        raw.writeUInt16LE(1,20);raw.writeUInt16LE(2,22);raw.writeUInt32LE(44100,24);raw.writeUInt32LE(176400,28);
        raw.writeUInt16LE(4,32);raw.writeUInt16LE(16,34);raw.write('data',36);raw.writeUInt32LE(n*4,40);
        for(let i=0;i<n;i++){
            raw.writeInt16LE(Math.round(10000*Math.sin(i*.1+i*i*1e-9)),44+i*4);
            raw.writeInt16LE(Math.round(8000*Math.cos(i*.07+i*i*2e-9)),46+i*4);
        }
        fs.writeFileSync(wav,raw);
        let flacFast=false;
        for(const [name,args] of [['Reference.flac',['-c:a','flac']],['CBR.mp3',['-c:a','libmp3lame','-b:a','320k']],
            ['VBR.mp3',['-c:a','libmp3lame','-q:a','2']],['Tagless.mp3',['-c:a','libmp3lame','-b:a','192k','-write_xing','0']]] as const){
            const file=path.join(root,name);
            execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-i',wav,...args,file],
                {cwd:path.dirname(pair.ffmpeg),env:env(),windowsHide:true,timeout:30000,maxBuffer:1024*1024});
            const original=fs.readFileSync(file),index=await S3VerifiedCompressedDetailIndex.build(directory,file);
            const frames=index.audit.decoded.timeline.sampleFrames, strategies:string[]=[];
            for(const [start,end,bin] of [[17,19,1],[44100*8+13,44100*8+1051,7],[frames-259,frames,17]]){
                const got=await index.read(start,end,bin),ref=await readS3CompressedWaveformDetailReference(directory,file,start,end,bin);
                assert.equal(got.level.framesPerBin,ref.level.framesPerBin);assert.equal(got.level.binCount,ref.level.binCount);
                assert.ok(got.level.peaks.every((v,i)=>v===ref.level.peaks[i]),'verified_detail_differs_from_reference');
                strategies.push(got.strategy);
                if(name.endsWith('.flac')&&got.strategy==='verified_input_seek')flacFast=true;
            }
            console.log(`${name}: index=${index.indexBytes} bytes; ${strategies.join(', ')}`);
            const abort=new AbortController();abort.abort();await assert.rejects(index.read(0,1,1,abort.signal),/decode_cancelled/);
            assert.deepEqual(fs.readFileSync(file),original);
            fs.appendFileSync(file,'x');await assert.rejects(index.read(0,1,1),/source_changed/);
        }
        assert.ok(flacFast,'FLAC fixture did not demonstrate accelerated seek');
        console.log('R6C2C real FLAC/CBR/VBR/tagless reference parity, verified seek and stale refusal: PASS (hardware NONE)');
    }finally{fs.rmSync(root,{recursive:true,force:true});}
}
async function main():Promise<void>{
    unit();if(process.argv.length===2)return;
    assert.ok(process.argv.length===4&&process.argv[2]==='--probe','Usage: s3-verified-compressed-detail.js [--probe <absolute decoder directory>]');
    await actual(process.argv[3]);
}
if(require.main===module)void main().catch(error=>{console.error('R6C2C verified compressed detail FAILED:',error);process.exitCode=1;});
