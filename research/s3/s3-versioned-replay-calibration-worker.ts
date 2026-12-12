import * as assert from 'node:assert/strict';
import { reportS3Progress } from './s3-processing-progress';
import type { S3ProgressSink, S3ProcessingProgress } from './s3-processing-progress';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { sourceGuard, readSidecar, resolveS3VersionedSyncPath, readS3RecordingSyncVersioned } from './s3-recording-sync-persistence';
import type { S3VersionedRecordingSync } from './s3-recording-sync-persistence';
import { S3VersionedReplayAudioSource } from './s3-versioned-replay-audio-source';
import type { S3SyncAudioIdentity } from './s3-recording-sync-v2';
import { S3VersionedManualCalibration } from './s3-versioned-manual-calibration';
import type { S3VersionedManualPreview, S3VersionedManualSave, S3AutomaticManualHandoff } from './s3-versioned-manual-calibration';
import { resolveS3DecoderPaths } from './s3-audio-decoder-runtime';

// R6F4: one calibration worker per admitted supported audio session/epoch.
// Never recreate a worker under the same epoch (revisions are worker-local).
// Owner serializes session switches, awaits close, and revalidates saved
// bindings independently. No playback authority or browser-provided paths.
type Job=Readonly<{root:string;recording:string;token:number;identity:S3SyncAudioIdentity;directory?:string}>;
type Command={kind:'begin';seconds:string}|{kind:'automatic'}|{kind:'replace'}|
    {kind:'nudge';revision:number;deltaMs:number}|{kind:'offset';revision:number;seconds:string}|
    {kind:'save';revision:number}|{kind:'clear'};
type Request=(Command & {reportProgress?:boolean})|{kind:'close'};
type Reply={kind:'preview';value:S3VersionedManualPreview}|{kind:'automatic';value:S3AutomaticManualHandoff}|
    {kind:'saved';value:S3VersionedManualSave}|{kind:'cleared'}|{kind:'failed';reason:string};
type Pending={resolve:(reply:Reply)=>void;reject:(error:Error)=>void;progress?:S3ProgressSink};
type Sidecar=Readonly<{file:string;content:ReturnType<typeof readSidecar>}>|null;
function sameSidecar(a:Sidecar,b:Sidecar):boolean {
    if(a===null||b===null)return a===b;
    const x=a.content,y=b.content;
    return a.file===b.file&&(x===null?y===null:y!==null&&x.identity===y.identity&&x.bytes.equals(y.bytes));
}
function checkSync(job:Job,sync:S3VersionedRecordingSync):void {
    assert.equal(sync.telemetry.filename,path.basename(job.recording));
    const id=job.identity;
    if(sync.version===1){assert.equal(id.kind,'wav');const {filename,bytes,sha256,sampleRate,sampleFrames}=id;
        assert.deepEqual(sync.wav,{filename,bytes,sha256,sampleRate,sampleFrames});}
    else{assert.equal(sync.version,2);assert.deepEqual(sync.audio,id);}
}
function guardJob(job:Job):()=>void {
    assert.ok(job.identity.kind==='wav'||job.identity.kind==='flac','unsupported_recording_audio_format');
    const {guard}=sourceGuard(job.root,job.recording,job.identity.filename);
    assert.ok(guard,'calibration_source_changed');
    assert.equal(guard.selected.filename,job.identity.filename);assert.equal(guard.selected.bytes,job.identity.bytes);
    assert.equal(guard.selected.formatHint,job.identity.kind);
    const decoderStamp=()=>{
        if(job.identity.kind==='wav')return [];
        assert.ok(job.directory,'compressed_decoder_unavailable');const pair=resolveS3DecoderPaths(job.directory);
        return [pair.ffmpeg,pair.ffprobe].map(file=>{const s=fs.lstatSync(file,{bigint:true});
            assert.ok(s.isFile()&&!s.isSymbolicLink()&&s.size>0n,'calibration_decoder_invalid');
            return [file,s.dev,s.ino,s.mode,s.size,s.mtimeNs,s.ctimeNs].join(':');});
    };
    const before=decoderStamp();return ()=>{guard.verify();assert.deepEqual(decoderStamp(),before,'calibration_decoder_changed');};
}
export class S3VersionedReplayCalibrationWorker {
    #closed=false;#busy=false;#pending:Pending|null=null;
    #preview:S3VersionedManualPreview|null=null;#sidecar:Sidecar=null;
    readonly #worker:Worker;readonly #exit:Promise<void>;
    private constructor(private readonly job:Job,private readonly verify:()=>void){
        this.#worker=new Worker(__filename,{workerData:job});
        this.#worker.on('message',(reply:Reply|{kind:'progress';value:S3ProcessingProgress})=>{
            if(reply.kind==='progress'){if(!this.#closed)reportS3Progress(this.#pending?.progress,reply.value);return;}
            const p=this.#pending;this.#pending=null;if(!p)return;
            if(reply.kind==='failed')p.reject(Error(reply.reason));else p.resolve(reply);});
        this.#worker.once('error',()=>{/* Exit settles the pending request. */});
        this.#exit=new Promise(resolve=>this.#worker.once('exit',()=>{this.#closed=true;this.#preview=null;
            const p=this.#pending;this.#pending=null;p?.reject(Error('calibration_worker_exited_save_outcome_may_require_reload'));resolve();}));
    }
    static open(root:string,recording:string,token:number,source:S3VersionedReplayAudioSource,directory?:string):S3VersionedReplayCalibrationWorker {
        const s=source.status;
        assert.ok(Number.isSafeInteger(token)&&token>0&&s.status==='delivery_ready'&&s.url===`/api/replay/audio/${token}`&&source.isCurrent(),
            'calibration_no_current_source');
        const job:Job={root:path.resolve(root),recording:path.resolve(recording),token,identity:s.identity,directory};
        const guard=guardJob(job),verify=()=>{assert.ok(source.isCurrent(),'calibration_source_changed');guard();};verify();
        return new S3VersionedReplayCalibrationWorker(job,verify);
    }
    private sidecar():Sidecar{const file=resolveS3VersionedSyncPath(this.job.root,this.job.recording,this.job.identity.filename);return {file,content:readSidecar(file)};}
    currentPreview(token:number):S3VersionedManualPreview|null {
        if(this.#closed||this.#busy||token!==this.job.token||!this.#preview)return null;
        try{this.verify();assert.ok(sameSidecar(this.#sidecar,this.sidecar()),'calibration_sidecar_changed');return structuredClone(this.#preview);}
        catch{void this.close();return null;}
    }
    private async command(token:number,command:Command,progress?:S3ProgressSink):Promise<Reply>{
        assert.ok(!this.#closed&&!this.#busy&&token===this.job.token,'calibration_closed_busy_or_stale');
        if('revision' in command)assert.ok(this.currentPreview(token)?.revision===command.revision&&this.#preview!==null,'calibration_stale_revision');
        this.verify();const before=this.sidecar();this.#busy=true;this.#preview=null;
        try{
            const reply=await new Promise<Reply>((resolve,reject)=>{this.#pending={resolve,reject,progress};try{this.#worker.postMessage({...command,reportProgress:!!progress});}catch{this.#pending=null;reject(Error('calibration_worker_send_failed'));}});
            // A save may have published before close/source invalidation. Do
            // not turn a successful publication into a cancellation result.
            // Owner must independently reload the persisted binding.
            if(command.kind==='save'){assert.equal(reply.kind,'saved');return reply;}
            assert.ok(!this.#closed,'calibration_closed');this.verify();
            assert.ok(sameSidecar(before,this.sidecar()),'calibration_sidecar_changed');
            const p=reply.kind==='preview'?reply.value:reply.kind==='automatic'?reply.value.preview:null;
            if(p){assert.equal(p.sessionToken,token);checkSync(this.job,p.sync);this.#preview=structuredClone(p);this.#sidecar=before;}
            return reply;
        }catch(error){this.#preview=null;throw error;}
        finally{this.#busy=false;}
    }
    async begin(token:number,seconds:string,progress?:S3ProgressSink):Promise<S3VersionedManualPreview>{const r=await this.command(token,{kind:'begin',seconds},progress);assert.equal(r.kind,'preview');return r.value;}
    async beginAutomatic(token:number,progress?:S3ProgressSink):Promise<S3AutomaticManualHandoff>{const r=await this.command(token,{kind:'automatic'},progress);assert.equal(r.kind,'automatic');return r.value;}
    async beginRecalibration(token:number,progress?:S3ProgressSink):Promise<S3VersionedManualPreview>{const r=await this.command(token,{kind:'replace'},progress);assert.equal(r.kind,'preview');return r.value;}
    async nudge(token:number,revision:number,deltaMs:number):Promise<S3VersionedManualPreview>{const r=await this.command(token,{kind:'nudge',revision,deltaMs});assert.equal(r.kind,'preview');return r.value;}
    async setOffset(token:number,revision:number,seconds:string):Promise<S3VersionedManualPreview>{const r=await this.command(token,{kind:'offset',revision,seconds});assert.equal(r.kind,'preview');return r.value;}
    async save(token:number,revision:number,progress?:S3ProgressSink):Promise<S3VersionedManualSave>{const r=await this.command(token,{kind:'save',revision},progress);assert.equal(r.kind,'saved');return r.value;}
    async clear(token:number):Promise<void>{const r=await this.command(token,{kind:'clear'});assert.equal(r.kind,'cleared');}
    async close():Promise<void>{if(!this.#closed){this.#closed=true;this.#preview=null;try{this.#worker.postMessage({kind:'close'} satisfies Request);}catch{/* Already exiting. */}}await this.#exit;}
}
async function runWorker(job:Job):Promise<void>{
    const port=parentPort!,service=new S3VersionedManualCalibration(),verify=guardJob(job);
    let closing=false,busy=false,saving=false;
    port.on('message',(request:Request)=>{
        if(request.kind==='close'){closing=true;if(!saving)service.clear();if(!busy)port.close();return;}
        if(closing||busy)return;
        busy=true;saving=request.kind==='save';
        void (async()=>{
            try{
                verify();let reply:Reply;const {root,recording,token,identity,directory}=job,choice=identity.filename;
                const progress:S3ProgressSink|undefined=request.reportProgress?value=>{if(!closing)port.postMessage({kind:'progress',value});}:undefined;
                switch(request.kind){
                    case 'begin':reply={kind:'preview',value:await service.begin(root,recording,token,request.seconds,choice,directory,progress)};break;
                    case 'automatic':reply={kind:'automatic',value:await service.beginAutomatic(root,recording,token,choice,directory,progress)};break;
                    case 'replace':reply={kind:'preview',value:await service.beginRecalibration(root,recording,token,choice,directory,progress)};break;
                    case 'nudge':reply={kind:'preview',value:service.nudge(token,request.revision,request.deltaMs)};break;
                    case 'offset':reply={kind:'preview',value:service.setOffset(token,request.revision,request.seconds)};break;
                    case 'clear':service.clear();reply={kind:'cleared'};break;
                    case 'save':{const p=service.get(token);assert.ok(p&&p.revision===request.revision,'calibration_stale_revision');checkSync(job,p.sync);
                        reply={kind:'saved',value:await service.save(token,request.revision,progress)};break;}
                }
                if(reply.kind!=='saved'){
                    assert.ok(!closing,'calibration_closed');verify();
                    const p=reply.kind==='preview'?reply.value:reply.kind==='automatic'?reply.value.preview:null;
                    if(p)checkSync(job,p.sync);
                }
                port.postMessage(reply);
            }catch{service.clear();port.postMessage({kind:'failed',reason:saving?'calibration_save_failed_reload_required':'calibration_operation_refused'} satisfies Reply);}
            finally{busy=false;saving=false;if(closing){service.clear();port.close();}}
        })();
    });
}

async function test(directory?:string):Promise<void>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'s3-calibration-worker-'));
    const name='StageS3-2000-01-01T00-00-00-000Z-a00001',dir=path.join(root,name),recording=path.join(dir,name+'.jsonl'),sidecar=path.join(dir,'sync.json');
    const wav=path.join(dir,'Mix.wav'),flac=path.join(dir,'Mix.flac'),frames=88217,pcm=Buffer.alloc(44+frames*4);
    pcm.write('RIFF',0);pcm.writeUInt32LE(pcm.length-8,4);pcm.write('WAVEfmt ',8);pcm.writeUInt32LE(16,16);
    pcm.writeUInt16LE(1,20);pcm.writeUInt16LE(2,22);pcm.writeUInt32LE(44100,24);pcm.writeUInt32LE(176400,28);
    pcm.writeUInt16LE(4,32);pcm.writeUInt16LE(16,34);pcm.write('data',36);pcm.writeUInt32LE(frames*4,40);
    for(let i=0;i<frames;i++){pcm.writeInt16LE(Math.round(10000*Math.sin(i*.11)),44+i*4);pcm.writeInt16LE(Math.round(8000*Math.cos(i*.07)),46+i*4);}
    const telemetry=[{kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
        {kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'4000000000'}].map(x=>JSON.stringify(x)).join('\n')+'\n';
    let source:S3VersionedReplayAudioSource|undefined,worker:S3VersionedReplayCalibrationWorker|undefined,token=1;
    try{
        fs.mkdirSync(dir);fs.writeFileSync(recording,telemetry);fs.writeFileSync(wav,pcm);
        if(directory){const pair=resolveS3DecoderPaths(directory),env={...process.env};for(const k of Object.keys(env))if(k.toUpperCase()==='FFREPORT')delete env[k];
            execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-i',wav,'-c:a','flac',flac],{env,cwd:path.dirname(pair.ffmpeg),windowsHide:true,timeout:30000,maxBuffer:1024*1024});}
        for(const file of directory?[wav,flac]:[wav]){
            const original=fs.readFileSync(file),choice=path.basename(file);token++;
            source=await S3VersionedReplayAudioSource.loadSupportedInWorker(root,recording,token,choice,directory);
            assert.equal(source.status.status,'delivery_ready',source.status.reason??'');
            worker=S3VersionedReplayCalibrationWorker.open(root,recording,token,source,directory);
            const progress:S3ProcessingProgress[]=[];
            const p=await worker.begin(token,'-0.125000001',v=>progress.push(v));assert.equal(p.mode,'create');assert.equal(p.draft.calibration.offsetNs,'-125000001');
            assert.equal(progress[0]?.phase,'validate_telemetry');
            assert.ok(progress.some(v=>v.phase==='hash_audio'&&v.completed===original.length&&v.total===original.length));
            if(file===flac)assert.ok(progress.some(v=>v.phase==='decode_audio'&&v.completed===frames&&v.total===frames));
            assert.equal(progress[progress.length-1]?.phase,'finalize_calibration');
            progress.length=0;
            assert.equal(worker.currentPreview(token+1),null);assert.ok(!fs.existsSync(sidecar));
            const q=await worker.nudge(token,p.revision,10);assert.equal(q.draft.calibration.offsetNs,'-115000001');
            await assert.rejects(worker.nudge(token,p.revision,1),/stale/);
            const current=worker.currentPreview(token);assert.deepEqual(current,q);assert.notEqual(current,q);
            const pending=worker.save(token,q.revision,v=>progress.push(v));await assert.rejects(worker.begin(token,'0'),/busy/);
            const saved=await pending;assert.equal(saved.mode,'create');assert.deepEqual(saved.sync,q.sync);assert.equal(worker.currentPreview(token),null);
            assert.ok(progress.some(v=>v.phase==='hash_audio'&&v.completed===original.length));
            console.log('R6G1B2B '+choice+' calibration worker preview/save progress: PASS');
            const before=fs.readFileSync(sidecar);const edit=await worker.beginRecalibration(token);assert.equal(edit.mode,'replace');assert.ok(edit.revision>q.revision);
            const next=await worker.setOffset(token,edit.revision,'0.250000001');assert.deepEqual(fs.readFileSync(sidecar),before);
            // Closing during save must wait, and must not hide publication.
            const replacement=worker.save(token,next.revision),closed=worker.close();const replaced=await replacement;await closed;
            assert.equal(replaced.mode,'replace');if(replaced.mode!=='replace')throw Error('replacement missing');
            assert.deepEqual(replaced.sync,next.sync);assert.deepEqual(fs.readFileSync(path.join(dir,replaced.backupFilename)),before);
            assert.deepEqual(JSON.parse(fs.readFileSync(sidecar,'utf8')),next.sync);
            await assert.rejects(worker.begin(token,'0'),/closed/);source.dispose();
            // New worker requires a fresh epoch. Check stale sidecar refusal.
            token++;source=await S3VersionedReplayAudioSource.loadSupportedInWorker(root,recording,token,choice,directory);
            worker=S3VersionedReplayCalibrationWorker.open(root,recording,token,source,directory);
            const stale=await worker.beginRecalibration(token);fs.appendFileSync(sidecar,'\n');assert.equal(worker.currentPreview(token),null);
            await assert.rejects(worker.save(token,stale.revision));await worker.close();source.dispose();fs.unlinkSync(sidecar);
            token++;source=await S3VersionedReplayAudioSource.loadSupportedInWorker(root,recording,token,choice,directory);
            worker=S3VersionedReplayCalibrationWorker.open(root,recording,token,source,directory);
            const opening=worker.begin(token,'0'),rejected=assert.rejects(opening);await worker.close();await rejected;
            assert.ok(!fs.existsSync(sidecar));source.dispose();assert.deepEqual(fs.readFileSync(file),original);
            console.log(`R6F4 ${choice} worker create, revision editing, replacement/backup, close during save, stale sidecar and opening cancellation: PASS`);
        }
        assert.equal(fs.readFileSync(recording,'utf8'),telemetry);assert.deepEqual(fs.readFileSync(wav),pcm);
        console.log('R6F4 original recording preservation: PASS (hardware NONE)');
    }finally{await worker?.close();source?.dispose();fs.rmSync(root,{recursive:true,force:true});}
}
// Use the previously validated R6D2B2 fader-transition fixture for the full
// repository automatic-worker regression. No fake estimator in this test.
async function testAutomatic(directory?:string):Promise<void>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'s3-calibration-auto-worker-'));
    const name='StageS3-2000-01-01T00-00-00-000Z-a00001',dir=path.join(root,name),recording=path.join(dir,name+'.jsonl');
    const wav=path.join(dir,'Mix.wav'),flac=path.join(dir,'Mix.flac'),sidecar=path.join(dir,'sync.json');
    const rate=44100,frames=rate*45+17,transitions=[2,5,9,13,18,24,30,36],rows:Record<string,unknown>[]=[];
    const row=(seconds:number,kind:string,fields:Record<string,unknown>={})=>rows.push({generation:1,kind,localElapsedNs:String(Math.round(seconds*1e9)),...fields});
    row(0,'recordingStarted',{format:'StageS1-compatible-telemetry'});
    row(0,'connected',{bootstrapSnapshot:true,deviceToken:'test'});
    row(0,'bootstrapSnapshot',{sourceDeviceToken:'test',mixerMapping:'default_sc_live4'});
    for(let i=1;i<=4;i++)row(0,'stateMap',{path:`/Mixer/CH${i}faderPosition`,raw:{value:0},deviceToken:'test',bootstrapSnapshot:true});
    transitions.forEach((seconds,i)=>row(seconds+2.77,'stateMap',{path:'/Mixer/CH1faderPosition',raw:{value:i%2===0?1.27:0},deviceToken:'test'}));
    row(45,'finished',{recordsBeforeFinish:rows.length});
    const encode=(items:readonly Record<string,unknown>[])=>items.map(x=>JSON.stringify(x)).join('\n')+'\n';
    const telemetry=encode(rows),pcm=Buffer.alloc(44+frames*4);
    pcm.write('RIFF',0);pcm.writeUInt32LE(pcm.length-8,4);pcm.write('WAVEfmt ',8);pcm.writeUInt32LE(16,16);
    pcm.writeUInt16LE(1,20);pcm.writeUInt16LE(2,22);pcm.writeUInt32LE(rate,24);pcm.writeUInt32LE(rate*4,28);
    pcm.writeUInt16LE(4,32);pcm.writeUInt16LE(16,34);pcm.write('data',36);pcm.writeUInt32LE(frames*4,40);
    let j=0;for(let i=0;i<frames;i++){if(j<transitions.length&&i>=transitions[j]*rate)j++;
        if(j%2){pcm.writeInt16LE(Math.round(10000*Math.sin(i*.123)),44+i*4);pcm.writeInt16LE(Math.round(8000*Math.cos(i*.071)),46+i*4);}}
    let source:S3VersionedReplayAudioSource|undefined,worker:S3VersionedReplayCalibrationWorker|undefined,token=1;
    try{
        fs.mkdirSync(dir);fs.writeFileSync(recording,telemetry);fs.writeFileSync(wav,pcm);
        if(directory){const pair=resolveS3DecoderPaths(directory),env={...process.env};for(const k of Object.keys(env))if(k.toUpperCase()==='FFREPORT')delete env[k];
            execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-i',wav,'-c:a','flac',flac],{env,cwd:path.dirname(pair.ffmpeg),windowsHide:true,timeout:30000,maxBuffer:1024*1024});}
        for(const file of directory?[wav,flac]:[wav]){
            const choice=path.basename(file),original=fs.readFileSync(file);token++;
            source=await S3VersionedReplayAudioSource.loadSupportedInWorker(root,recording,token,choice,directory);
            assert.equal(source.status.status,'delivery_ready',source.status.reason??'');
            worker=S3VersionedReplayCalibrationWorker.open(root,recording,token,source,directory);
            const progress:S3ProcessingProgress[]=[];
            const handoff=await worker.beginAutomatic(token,v=>progress.push(v)),p=handoff.preview;
            assert.ok(progress.some(v=>v.phase==='scan_telemetry'&&v.completed===Buffer.byteLength(telemetry)));
            assert.ok(progress.some(v=>v.phase==='analyse_evidence'));
            if(file===flac)assert.ok(progress.filter(v=>v.phase==='decode_audio'&&v.completed===frames).length>=2);
            console.log('R6G1B2B '+choice+' automatic evidence and preview progress: PASS');
            assert.equal(handoff.evaluation.proposal.status,'proposed');assert.equal(handoff.evaluation.proposal.offsetNs,'2770000000');
            assert.ok(p&&p.sync.version===2);assert.equal(p.draft.status,'preview_only');assert.equal(p.draft.calibration.offsetNs,'2770000000');
            assert.equal(p.sync.audio.filename,choice);assert.ok(!fs.existsSync(sidecar));
            const edited=await worker.nudge(token,p.revision,10);assert.equal(edited.draft.calibration.offsetNs,'2780000000');
            assert.ok(!fs.existsSync(sidecar));const saved=await worker.save(token,edited.revision);assert.deepEqual(saved.sync,edited.sync);
            assert.deepEqual(JSON.parse(fs.readFileSync(sidecar,'utf8')),edited.sync);await worker.close();source.dispose();fs.unlinkSync(sidecar);
            fs.writeFileSync(recording,encode(rows.slice(0,-1)));token++;
            source=await S3VersionedReplayAudioSource.loadSupportedInWorker(root,recording,token,choice,directory);
            worker=S3VersionedReplayCalibrationWorker.open(root,recording,token,source,directory);
            const incomplete=await worker.beginAutomatic(token);assert.equal(incomplete.evaluation.proposal.status,'refused');assert.equal(incomplete.preview,null);
            assert.equal(worker.currentPreview(token),null);assert.ok(!fs.existsSync(sidecar));await worker.close();source.dispose();
            fs.writeFileSync(recording,telemetry);assert.deepEqual(fs.readFileSync(file),original);
            console.log(`R6F4 ${choice} actual automatic proposal, explicit preview save and interrupted refusal: PASS`);
        }
        if(directory){
            // Reproduce the UI defect with a FLAC binding already present,
            // then one-click-style automatic estimation and save for WAV.
            let primary:Buffer|null=null;
            for(const file of [flac,wav]){
                const choice=path.basename(file);token++;
                source=await S3VersionedReplayAudioSource.loadSupportedInWorker(root,recording,token,choice,directory);
                worker=S3VersionedReplayCalibrationWorker.open(root,recording,token,source,directory);
                const selected=resolveS3VersionedSyncPath(root,recording,choice);
                assert.equal((await readS3RecordingSyncVersioned(root,recording,choice,directory)).reason,'no_calibration');
                const {preview}=await worker.beginAutomatic(token);assert.ok(preview);
                assert.equal(preview.sync.version,2);assert.equal(preview.draft.calibration.offsetNs,'2770000000');
                assert.ok(!fs.existsSync(selected));
                const saved=await worker.save(token,preview.revision);assert.deepEqual(saved.sync,preview.sync);
                assert.deepEqual((await readS3RecordingSyncVersioned(root,recording,choice,directory)).sync,saved.sync);
                if(primary){assert.notEqual(selected,sidecar);assert.deepEqual(fs.readFileSync(sidecar),primary);}
                else{assert.equal(selected,sidecar);primary=fs.readFileSync(sidecar);}
                await worker.close();source.dispose();
            }
            const f=await readS3RecordingSyncVersioned(root,recording,'Mix.flac',directory),w=await readS3RecordingSyncVersioned(root,recording,'Mix.wav',directory);
            assert.ok(f.sync?.version===2&&w.sync?.version===2);assert.equal(f.sync.audio.filename,'Mix.flac');assert.equal(w.sync.audio.filename,'Mix.wav');
            assert.deepEqual(fs.readFileSync(sidecar),primary);
            console.log('R6F6D automatic FLAC then WAV calibration and independent saved binding: PASS');
        }
    }finally{await worker?.close();source?.dispose();fs.rmSync(root,{recursive:true,force:true});}
}
if(!isMainThread&&require.main===module)void runWorker(workerData as Job).catch(()=>{parentPort?.close();process.exitCode=1;});
else if(require.main===module){const args=process.argv.slice(2),automatic=args[0]==='--automatic';if(automatic)args.shift();void (async()=>{assert.ok(args.length===0||(args.length===2&&args[0]==='--probe'));await (automatic?testAutomatic:test)(args[1]);})().catch(error=>{console.error('R6F4 calibration worker FAILED:',error);process.exitCode=1;});}
