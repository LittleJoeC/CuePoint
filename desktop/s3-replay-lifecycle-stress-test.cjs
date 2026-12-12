'use strict';
// R6G3A: real offline server lifecycle, disposable inputs, qualified synthetic
// launcher identity. No Electron playback, no hardware, no production writes.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawn,execFileSync}=require('node:child_process');
const {createHash}=require('node:crypto');
const BASE='http://127.0.0.1:3768',MARKER='F9C5A2 offline dashboard: '+BASE;
const RUNTIME={platform:'win32',electron:'45.5.0',chrome:'156.0.8078.109'};
const RATE=48000,SECONDS=600,FRAMES=RATE*SECONDS;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function deadline(p,label,ms=120000){let timer;return Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label+' timeout')),ms);})]).finally(()=>clearTimeout(timer));}
async function until(label,fn,ms=120000){const end=Date.now()+ms;do{const v=await fn();if(v)return v;await sleep(15);}while(Date.now()<end);throw Error(label+' timeout');}
async function digest(file){const h=createHash('sha256');for await(const b of fs.createReadStream(file))h.update(b);return h.digest('hex');}
function makeWav(file,frames){
    const bytes=frames*4;assert.ok(Number.isSafeInteger(frames)&&frames>0&&bytes<=0xffffffff-36);
    const h=Buffer.alloc(44);h.write('RIFF');h.writeUInt32LE(36+bytes,4);h.write('WAVEfmt ',8);h.writeUInt32LE(16,16);
    h.writeUInt16LE(1,20);h.writeUInt16LE(2,22);h.writeUInt32LE(RATE,24);h.writeUInt32LE(RATE*4,28);
    h.writeUInt16LE(4,32);h.writeUInt16LE(16,34);h.write('data',36);h.writeUInt32LE(bytes,40);
    const block=Buffer.alloc(RATE*4);let seed=0x12345678;
    for(let i=0;i<RATE;i++){seed=(Math.imul(seed,1664525)+1013904223)>>>0;block.writeInt16LE(Math.round(10000*Math.sin(i*.027)+(seed>>>24)-128),i*4);block.writeInt16LE(Math.round(8000*Math.sin(i*.039)),i*4+2);}
    const fd=fs.openSync(file,'wx');try{const write=b=>{for(let pos=0;pos<b.length;){const n=fs.writeSync(fd,b,pos,b.length-pos);assert.ok(n>0);pos+=n;}};write(h);for(let left=bytes;left>0;left-=block.length)write(block.subarray(0,Math.min(left,block.length)));}finally{fs.closeSync(fd);}
}
function telemetry(seconds){return [{kind:'recordingStarted',format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
    {kind:'connected',deviceToken:'test',bootstrapSnapshot:true,localElapsedNs:'0'},
    {kind:'stateMap',deviceToken:'test',path:'/Mixer/CH1faderPosition',raw:{value:1.27},localElapsedNs:'500000000'},
    {kind:'beatInfo',deviceToken:'test',deck:'A',beat:1,bpm:120,samplesRaw:RATE,verifiedLive:true,localElapsedNs:'1000000000'},
    {kind:'finished',recordsBeforeFinish:4,localElapsedNs:String(seconds*1e9)}].map(r=>JSON.stringify({generation:1,...r})).join('\n')+'\n';}
function checkEpoch(s){const v=s.versionedAudio;if(!v)return;
    assert.equal(v.sessionToken,s.sessionToken,'audio status escaped its session');
    for(const p of [v.processing,v.visualProcessing,v.plans?.saved,v.plans?.preview,v.preview])if(p)assert.equal(p.sessionToken,s.sessionToken,'stale progress, preview or plan');
    if(v.audio?.status==='delivery_ready')assert.equal(v.audio.url,'/api/replay/audio/'+s.sessionToken);
}
function activeStage(s,token,operation,phase){checkEpoch(s);if(s.sessionToken!==token)return false;
    const p=s.versionedAudio?.processing,stage=p?.stage;
    return p?.operation===operation&&(!phase||stage?.phase===phase&&stage.total>stage.completed);
}
// Enumerate only the owned backend's children, plus FFmpeg/FFprobe whose
// command line names our unique disposable root. No global process killing.
function processSnapshot(pid,root){
    const script=`$ErrorActionPreference='Stop'; $rootId=[int]$env:S3_TEST_ROOT_PID; $root=$env:S3_TEST_FIXTURE; $all=@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,WorkingSetSize,CommandLine); $ids=@($rootId); do {$n=$ids.Count;foreach($p in $all){if(($ids -contains $p.ParentProcessId) -and -not ($ids -contains $p.ProcessId)){$ids += [int]$p.ProcessId}}}while($ids.Count -ne $n); $rows=@($all | Where-Object {($ids -contains $_.ProcessId) -or ($_.Name -match '^ff(mpeg|probe)(\\.exe)?$' -and $_.CommandLine -and $_.CommandLine.IndexOf($root,[StringComparison]::OrdinalIgnoreCase) -ge 0)} | ForEach-Object { [pscustomobject]@{pid=[int]$_.ProcessId;parentPid=[int]$_.ParentProcessId;name=$_.Name;bytes=[long]$_.WorkingSetSize} }); ConvertTo-Json -InputObject $rows -Compress`;
    const output=execFileSync('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command',script],{env:{...process.env,S3_TEST_ROOT_PID:String(pid),S3_TEST_FIXTURE:root},windowsHide:true,encoding:'utf8',timeout:30000,maxBuffer:1024*1024});
    const rows=JSON.parse(output.trim());assert.ok(Array.isArray(rows));return rows;
}
// Windows may attach a console host to the live backend even with windowsHide.
// A console helper is not a decoder or worker. Do not relax the requirement
// for every other child to drain, or the zero-process shutdown gate.
function isConsoleHost(row){return /^conhost(?:\.exe)?$/i.test(row.name);}
function idleBackend(rows,pid){
    const roots=rows.filter(r=>r.pid===pid);
    if(roots.length!==1||!Number.isFinite(roots[0].bytes)||roots[0].bytes<=0)return false;
    const helpers=rows.filter(r=>r.pid!==pid);
    return helpers.every(isConsoleHost)?{backend:roots[0],helpers}:false;
}
async function waitProcessDrain(label,pid,root,requireExit=false){
    let last=null,previous='';
    try{return await until(label,()=>{
        last=processSnapshot(pid,root);
        // Log initial inventory and changes in membership, not each fluctuating
        // working-set sample. Never include other processes' command lines.
        const membership=JSON.stringify(last.map(({pid,parentPid,name})=>({pid,parentPid,name})).sort((a,b)=>a.pid-b.pid));
        if(membership!==previous){previous=membership;console.log(label+' process inventory: '+membership);}
        return requireExit?(last.length===0?[]:false):idleBackend(last,pid);
    },30000);}catch(error){console.error(label+' final process inventory:',JSON.stringify(last));throw error;}
}
async function selfTest(){
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'s3-lifecycle-unit-'));
    try{const file=path.join(root,'fixture.wav');makeWav(file,RATE+217);const b=fs.readFileSync(file);
        assert.equal(b.length,44+(RATE+217)*4);assert.equal(b.readUInt32LE(4),b.length-8);assert.equal(b.readUInt32LE(40),b.length-44);
        assert.equal(b.readUInt32LE(24),RATE);assert.deepEqual(b.subarray(44,44+217*4),b.subarray(44+RATE*4));
        const t=telemetry(12).trim().split('\n').map(x=>JSON.parse(x));assert.equal(t.length,5);assert.equal(t[4].recordsBeforeFinish,4);
        const s={sessionToken:7,versionedAudio:{sessionToken:7,processing:{sessionToken:7,operation:'prepare_audio',stage:{phase:'decode_audio',completed:1,total:100}}}};
        assert.equal(activeStage(s,7,'prepare_audio','decode_audio'),true);assert.equal(activeStage(s,8,'prepare_audio','decode_audio'),false);
        assert.equal(activeStage(s,7,'calibrate_manual'),false);s.versionedAudio.processing.stage.completed=100;assert.equal(activeStage(s,7,'prepare_audio','decode_audio'),false);
        s.versionedAudio.processing.sessionToken=8;assert.throws(()=>checkEpoch(s),/stale/);
        const node={pid:10,parentPid:1,name:'node.exe',bytes:1048576};
        const host={pid:11,parentPid:10,name:'conhost.exe',bytes:65536};
        const decoder={pid:12,parentPid:10,name:'ffmpeg.exe',bytes:65536};
        assert.deepEqual(idleBackend([node],10),{backend:node,helpers:[]});
        assert.deepEqual(idleBackend([host,node],10),{backend:node,helpers:[host]});
        assert.equal(idleBackend([node,host,decoder],10),false);
        assert.equal(idleBackend([node,{...decoder,name:'ffprobe.exe'}],10),false);
        assert.equal(idleBackend([node,{...decoder,name:'node.exe'}],10),false);
        assert.equal(idleBackend([node,{...decoder,name:'conhost-helper.exe'}],10),false);
        assert.equal(idleBackend([host],10),false);
        assert.equal(idleBackend([{...node,bytes:0}],10),false);
        console.log('R6G3A live console helper distinction, decoder and unexpected child refusal: PASS');
        console.log('R6G3A bounded fixture, active-stage detection and stale epoch refusal: PASS');
    }finally{fs.rmSync(root,{recursive:true,force:true});}
}
async function main(args){
    if(args.length===1&&args[0]==='--self-test')return selfTest();
    const directory=args[1];assert.ok(process.platform==='win32'&&args.length===2&&args[0]==='--probe'&&path.isAbsolute(directory),'Windows: --probe <absolute decoder directory> required');
    const backend=path.resolve(__dirname,'..'),script=path.join(backend,'dist','research','s3','s3-dashboard-offline-replay-server.js');
    const {resolveS3DecoderPaths}=require('../dist/research/s3/s3-audio-decoder-runtime.js');const pair=resolveS3DecoderPaths(directory);
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'s3-r6g3-'));let child,exited,log='',partial='',ready=false,stopping=false;
    const env={...process.env};for(const k of Object.keys(env))if(['FFREPORT','S3_DESKTOP_RECORDING_ROOT','S3_DESKTOP_LIBRARY_SETTINGS','S3_DESKTOP_REPLAY_RUNTIME','ELECTRON_RUN_AS_NODE'].includes(k.toUpperCase()))delete env[k];
    env.S3_DESKTOP_RECORDING_ROOT=root;env.S3_DESKTOP_REPLAY_RUNTIME=JSON.stringify(RUNTIME);
    const items=[],originals=new Map(),idle=[];
    const makeItem=(suffix,choice)=>{const name='StageS3-2001-02-03T04-05-06-007Z-'+suffix,dir=path.join(root,name),filename=name+'.jsonl';fs.mkdirSync(dir);const recording=path.join(dir,filename),audio=path.join(dir,choice);fs.writeFileSync(recording,telemetry(SECONDS+2));return {dir,filename,choice,recording,audio};};
    const get=async()=>{const r=await fetch(BASE+'/api/replay/status',{signal:AbortSignal.timeout(10000)});assert.equal(r.status,200);const s=await r.json();checkEpoch(s);return s;};
    const request=async(route,body)=>{const r=await fetch(BASE+'/api/replay/'+route,{method:'POST',headers:{'Content-Type':'application/json','Origin':BASE,'X-S3-Replay-Control':'1'},body:JSON.stringify(body),signal:AbortSignal.timeout(180000)});const text=await r.text();return {code:r.status,value:r.status===200?JSON.parse(text):text};};
    const post=async(route,body,code=200)=>{const r=await request(route,body);assert.equal(r.code,code,route+': '+JSON.stringify(r.value).slice(0,1000));return r.value;};
    const startJob=(route,body)=>{const job={settled:false};job.promise=request(route,body).then(value=>({value}),error=>({error})).finally(()=>{job.settled=true;});return job;};
    const waitJob=async(job,code)=>{const r=await job.promise;if(r.error)throw r.error;assert.equal(r.value.code,code,JSON.stringify(r.value.value).slice(0,1000));return r.value.value;};
    const load=async(item)=>{const s=await post('load',{filename:item.filename,audioMode:'versioned',audioChoice:item.choice});checkEpoch(s);assert.equal(s.filename,item.filename);return s.sessionToken;};
    const waitReady=async(item,token,saved=false)=>until('ready '+item.choice,async()=>{const s=await get();assert.equal(s.sessionToken,token);assert.equal(s.filename,item.filename);const v=s.versionedAudio;assert.ok(v);if(v.phase==='preparing')return false;assert.equal(v.phase,'ready');assert.equal(v.audio.status,'delivery_ready',v.audioReason);assert.equal(v.audio.filename,item.choice);assert.equal(v.processing,null);assert.equal(v.visualProcessing,null);assert.equal(v.busy,false);assert.equal(v.saved.status,saved?'available':'missing',v.saved.reason);assert.equal(v.preview,null);return s;});
    const stale=async(old,token)=>{assert.ok(token>old);const r=await fetch(BASE+'/api/replay/audio/'+old,{headers:{Range:'bytes=0-19'},signal:AbortSignal.timeout(10000)});assert.equal(r.status,404,'stale audio URL');await r.arrayBuffer();await post('seek',{sessionToken:old,seconds:1},400);await post('versioned/begin',{sessionToken:old,offsetSeconds:'0'},400);const s=await get();assert.equal(s.sessionToken,token);assert.equal(s.snapshot.elapsedSeconds,0);};
    const idleCheck=async(label)=>{const state=await waitProcessDrain(label+' decoder drain',child.pid,root);idle.push({label,workingSetMiB:state.backend.bytes/1048576,consoleHelpers:state.helpers.map(r=>({pid:r.pid,name:r.name}))});console.log(label+' — idle decoder and unexpected child process cleanup: PASS');};
    const observe=async(token,operation,phase,job)=>until('observe '+operation+(phase?' / '+phase:''),async()=>{if(job?.settled)throw Error('operation finished before cancellation was exercised: '+operation);const s=await get();assert.equal(s.sessionToken,token);if(operation==='prepare_audio'&&s.versionedAudio?.phase==='ready')throw Error('preparation finished before active decode was observed');return activeStage(s,token,operation,phase);},30000);
    const stop=async()=>{if(!child||!exited)return;if(!stopping){stopping=true;if(child.exitCode===null&&child.signalCode===null)child.stdin.end('quit\n');}const result=await deadline(exited,'graceful backend shutdown');assert.equal(result.code,0,JSON.stringify(result));assert.match(log,/F9C9B offline dashboard shutdown complete\./);const rows=await waitProcessDrain('post-shutdown owned process cleanup',child.pid,root,true);assert.equal(rows.length,0);};
    try{
        assert.ok(fs.statfsSync(root).bavail*fs.statfsSync(root).bsize>=512*1048576,'Need at least 512 MiB free temporary space');
        const wav=makeItem('ab0001','Mix.wav'),flac=makeItem('ab0002','Mix.flac');items.push(wav,flac);makeWav(wav.audio,FRAMES);
        execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-i',wav.audio,'-c:a','flac',flac.audio],{env,cwd:path.dirname(pair.ffmpeg),windowsHide:true,timeout:120000,maxBuffer:1024*1024});
        for(const item of items)for(const f of [item.audio,item.recording])originals.set(f,await digest(f));
        child=spawn(process.execPath,[script,'--desktop','--replay-decoder-probe',directory],{cwd:backend,env,stdio:['pipe','pipe','pipe'],shell:false,windowsHide:true});
        child.stdin.on('error',()=>{});let spawnError;child.on('error',e=>spawnError=e);exited=new Promise(resolve=>child.once('close',(code,signal)=>resolve({code,signal,error:spawnError})));
        child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');child.stdout.on('data',chunk=>{log=(log+chunk).slice(-64000);const lines=(partial+chunk).split(/\r?\n/);partial=lines.pop().slice(-4096);if(lines.some(l=>l.trim()===MARKER))ready=true;});child.stderr.on('data',chunk=>{log=(log+chunk).slice(-64000);});
        await until('owned server startup',()=>{if(spawnError||child.exitCode!==null||child.signalCode!==null)throw Error('server exited before readiness');return ready;});
        let token=await load(wav);await waitReady(wav,token);await idleCheck('Baseline WAV');
        for(let cycle=1;cycle<=3;cycle++){
            const prior=token,old=await load(flac);await stale(prior,old);
            if(cycle>1)await observe(old,'prepare_audio','decode_audio'); // prove active decode, not merely completed work
            token=await load(wav);await stale(old,token);await waitReady(wav,token);await idleCheck('Preparation switch '+cycle);
        }
        // Successful indexing leaves a live worker that must be disposed on switch.
        for(let cycle=1;cycle<=2;cycle++){
            const old=token;const view=await post('versioned/visual/open',{sessionToken:old});assert.equal(view.sessionToken,old);assert.equal(view.result.sampleFrames,FRAMES);
            token=await load(flac);await stale(old,token);await waitReady(flac,token);
            const f=token;const indexed=await post('versioned/visual/open',{sessionToken:f});assert.equal(indexed.result.audioKind,'flac');
            token=await load(wav);await stale(f,token);await waitReady(wav,token);await idleCheck('Completed visual indexes switch '+cycle);
        }
        let old=await load(flac);await waitReady(flac,old);
        let job=startJob('versioned/visual/open',{sessionToken:old});await observe(old,'open_flac_waveform','decode_audio',job);
        token=await load(wav);await waitJob(job,400);await stale(old,token);await waitReady(wav,token);await idleCheck('In-flight visual cancellation');
        old=await load(flac);await waitReady(flac,old);job=startJob('versioned/begin',{sessionToken:old,offsetSeconds:'0.125'});await observe(old,'calibrate_manual','decode_audio',job);
        token=await load(wav);await waitJob(job,400);await stale(old,token);await waitReady(wav,token);assert.ok(!fs.existsSync(path.join(flac.dir,'sync.json')));await idleCheck('In-flight calibration cancellation');
        old=await load(flac);await waitReady(flac,old);const draft=(await post('versioned/begin',{sessionToken:old,offsetSeconds:'0.125'})).result;
        job=startJob('versioned/save',{sessionToken:old,revision:draft.revision});await observe(old,'save_calibration','decode_audio',job);
        token=await load(wav);const saved=await waitJob(job,200);assert.equal(saved.sessionToken,old);assert.deepEqual(saved.result.sync,draft.sync);
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(flac.dir,'sync.json'),'utf8')),draft.sync);await stale(old,token);await waitReady(wav,token);await idleCheck('Admitted save drains before replacement');
        old=await load(flac);const restored=await waitReady(flac,old,true);assert.equal(restored.versionedAudio.saved.sync.calibration.offsetNs,'125000000');
        job=startJob('versioned/visual/open',{sessionToken:old});await observe(old,'open_flac_waveform','decode_audio',job);
        await stop();const outcome=await job.promise;if(!outcome.error)assert.equal(outcome.value.code,400,'visual result published during shutdown');
        for(const [file,sha] of originals)assert.equal(await digest(file),sha,'Original input modified');
        console.log(JSON.stringify({idle,activeCancellation:'observed decode before targeted in-flight cancellations; first preparation switch immediate',shutdown:'graceful',originals:'unchanged'},null,2));
        console.log('R6G3A repeated epochs, stale requests, cancellation, save drain, decoder cleanup and original preservation: PASS (hardware NONE; synthetic runtime)');
    }catch(error){console.error(log);throw error;}
    finally{await stop();fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:200});}
}
module.exports={makeWav,telemetry,digest,checkEpoch,activeStage,waitProcessDrain};
if(require.main===module)main(process.argv.slice(2)).catch(error=>{console.error('R6G3A CHECKPOINT FAILED:',error);process.exitCode=1;});
