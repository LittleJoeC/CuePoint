'use strict';
// R6G1: disposable six-hour backend acceptance. Actual HTTP server; no DJ
// hardware, no Electron media playback. Synthetic runtime identity only.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawn,execFileSync}=require('node:child_process');
const {createHash}=require('node:crypto');
const BASE='http://127.0.0.1:3768',MARKER='F9C5A2 offline dashboard: '+BASE;
const RATE=48000,MiB=1024**2,GiB=1024**3,SECOND=1000000000n;
const LIMITS={loadMs:15000,visualMs:60000,detailMs:250,statusP95Ms:25,workingSetMiB:768};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function sample(frame,channel){
    const second=Math.floor(frame/RATE),i=frame%RATE;
    // A distinct second signature plus deterministic continuous test tones.
    if(i<16)return channel===0?second-12000+i*17:12000-second-i*19;
    return Math.round((channel===0?10000:8000)*Math.sin(2*Math.PI*(channel===0?227:313)*i/RATE));
}
function writeAll(fd,b){let at=0;while(at<b.length){const n=fs.writeSync(fd,b,at,b.length-at);assert.ok(n>0);at+=n;}}
function makeFixture(root,seconds){
    const name='StageS3-2001-02-03T04-05-06-007Z-6a6001',dir=path.join(root,name),filename=name+'.jsonl';
    fs.mkdirSync(dir);
    const recording=path.join(dir,filename),wav=path.join(dir,'Mix.wav'),flac=path.join(dir,'Mix.flac');
    const durationNs=BigInt(seconds)*SECOND,frames=seconds*RATE,deviceToken='12345678-1234-4123-8123-123456789abc';
    let events=0,buffer='',last=0n;
    const fd=fs.openSync(recording,'wx');
    try{
        const append=(kind,time,fields={})=>{assert.ok(time>=last&&time<=durationNs);last=time;
            buffer+=JSON.stringify({kind,generation:1,localElapsedNs:time.toString(),...fields})+'\n';events++;
            if(buffer.length>=1024*1024){writeAll(fd,Buffer.from(buffer));buffer='';}};
        append('recordingStarted',0n,{format:'StageS1-compatible-telemetry'});
        append('connected',0n,{deviceToken,bootstrapSnapshot:true});
        for(let i=0;i<4;i++)append('stateMap',0n,{deviceToken,path:`/Engine/Deck${i+1}/Track/SampleRate`,raw:{value:RATE},bootstrapSnapshot:true});
        // Synthetic padding approximates the earlier large-recording byte
        // workload without inventing additional semantic telemetry fields.
        const diagnosticPadding='x'.repeat(120);
        let step=0;
        for(let t=0n;t<durationNs;t+=35000000n,step++){
            for(let d=0;d<4;d++)append('beatInfo',t,{deviceToken,deck:'ABCD'[d],beat:Number(t)/5e8,bpm:120,samplesRaw:Number(t)*RATE/1e9,verifiedLive:true,diagnosticPadding});
            if(step%4===0)append('stateMap',t,{deviceToken,path:`/Mixer/CH${1+Math.floor(step/4)%4}faderPosition`,raw:{value:Math.floor(step/16)%2?1.27:0}});
        }
        append('finished',durationNs,{recordsBeforeFinish:events});
        if(buffer)writeAll(fd,Buffer.from(buffer));
    }finally{fs.closeSync(fd);}
    const header=Buffer.alloc(44),dataBytes=frames*4;
    header.write('RIFF',0);header.writeUInt32LE(dataBytes+36,4);header.write('WAVEfmt ',8);header.writeUInt32LE(16,16);
    header.writeUInt16LE(1,20);header.writeUInt16LE(2,22);header.writeUInt32LE(RATE,24);header.writeUInt32LE(RATE*4,28);
    header.writeUInt16LE(4,32);header.writeUInt16LE(16,34);header.write('data',36);header.writeUInt32LE(dataBytes,40);
    const pcm=Buffer.alloc(RATE*4);for(let i=0;i<RATE;i++)for(let c=0;c<2;c++)pcm.writeInt16LE(sample(i,c),i*4+c*2);
    const wave=fs.openSync(wav,'wx');
    try{writeAll(wave,header);for(let s=0;s<seconds;s++){
        for(let i=0;i<16;i++)for(let c=0;c<2;c++)pcm.writeInt16LE(sample(s*RATE+i,c),i*4+c*2);
        writeAll(wave,pcm);
    }}finally{fs.closeSync(wave);}
    assert.equal(fs.statSync(wav).size,dataBytes+44);
    return {dir,filename,recording,wav,flac,frames,events,durationNs:durationNs.toString(),seconds};
}
async function digest(file){const h=createHash('sha256');for await(const b of fs.createReadStream(file))h.update(b);return h.digest('hex');}
function percentile(values,p){assert.ok(values.length);return [...values].sort((a,b)=>a-b)[Math.ceil(p*values.length)-1];}
function deadline(p,label,ms){let timer;return Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label+' timeout')),ms);})]).finally(()=>clearTimeout(timer));}
function assertDetail(view,start,end){
    const a=view.audio;assert.ok(a);assert.equal(a.startFrame,start);assert.equal(a.endFrame,end);assert.equal(a.framesPerBin,1);
    assert.equal(a.binCount,end-start);assert.equal(a.peaks.length,(end-start)*4);
    for(let i=0;i<end-start;i++)for(let c=0;c<2;c++)for(let k=0;k<2;k++)assert.equal(a.peaks[i*4+c*2+k],sample(start+i,c)/32768,'native PCM detail mismatch');
}
function encode(pair,f,env){
    // Fixture generation only. The product does not convert user recordings.
    console.log('Generating lossless FLAC fixture (not timed as application work)...');
    execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-i',f.wav,'-c:a','flac','-compression_level','1',f.flac],
        {env,cwd:path.dirname(pair.ffmpeg),windowsHide:true,timeout:900000,maxBuffer:1024*1024});
    assert.ok(fs.statSync(f.flac).size>0);
}
// Sample actual process-tree working sets (Node workers share their process,
// decoder subprocesses are counted separately). Sum may double count shared
// pages, and sampling cannot establish an instantaneous peak. No PID guessing.
function startMemorySampler(pid){
    const script=`$ErrorActionPreference='Stop'; $rootId=${pid}; while($true) { $all=@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,WorkingSetSize,Name); if(-not ($all | Where-Object {$_.ProcessId -eq $rootId})){break}; $ids=@($rootId); do { $n=$ids.Count; foreach($p in $all){if(($ids -contains $p.ParentProcessId) -and -not ($ids -contains $p.ProcessId)){$ids+= [int]$p.ProcessId}} }while($ids.Count -ne $n); $rows=@($all | Where-Object {$ids -contains $_.ProcessId}); $sum=0L; foreach($p in $rows){$sum += [long]$p.WorkingSetSize}; $dec=@($rows | Where-Object {$_.Name -match '^ff(mpeg|probe)(\\.exe)?$'}).Count; [Console]::WriteLine(('{"bytes":'+$sum+',"processes":'+$rows.Count+',"decoders":'+$dec+'}')); Start-Sleep -Milliseconds 1000 }`;
    const child=spawn('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,stdio:['ignore','pipe','pipe']});
    const data={samples:0,maxBytes:0,maxProcesses:0,maxDecoders:0,error:null};let rest='',stderr='';
    child.stdout.setEncoding('utf8');child.stdout.on('data',chunk=>{const lines=(rest+chunk).split(/\r?\n/);rest=lines.pop();for(const line of lines){if(!line.trim())continue;try{const r=JSON.parse(line);assert.ok(Number.isFinite(r.bytes)&&r.bytes>0&&r.processes>=1);data.samples++;data.maxBytes=Math.max(data.maxBytes,r.bytes);data.maxProcesses=Math.max(data.maxProcesses,r.processes);data.maxDecoders=Math.max(data.maxDecoders,r.decoders);}catch(e){data.error=String(e);}}});
    child.stderr.setEncoding('utf8');child.stderr.on('data',chunk=>stderr=(stderr+chunk).slice(-4000));
    child.on('error',e=>data.error=String(e));
    const exit=new Promise(resolve=>child.once('close',code=>{if(code!==0)data.error=data.error??`memory sampler exit ${code}: ${stderr}`;resolve();}));
    return {child,data,exit};
}
async function main(){
    const args=process.argv.slice(2),fixtureOnly=args[0]==='--fixture-smoke';
    const smoke=args[0]==='--smoke'||fixtureOnly;if(smoke)args.shift();
    assert.ok(args.length===2&&args[0]==='--probe'&&path.isAbsolute(args[1]),'Usage: [--smoke] --probe <absolute decoder directory>');
    assert.ok(fixtureOnly||process.platform==='win32','Actual dashboard test requires Windows');
    const directory=args[1],backend=path.resolve(__dirname,'..');
    const pair=fixtureOnly?{ffmpeg:path.join(directory,process.platform==='win32'?'ffmpeg.exe':'ffmpeg'),ffprobe:path.join(directory,process.platform==='win32'?'ffprobe.exe':'ffprobe')}:
        require('../dist/research/s3/s3-audio-decoder-runtime.js').resolveS3DecoderPaths(directory);
    const env={...process.env};for(const key of Object.keys(env))if(['FFREPORT','S3_DESKTOP_RECORDING_ROOT','S3_DESKTOP_LIBRARY_SETTINGS','S3_DESKTOP_REPLAY_RUNTIME'].includes(key.toUpperCase()))delete env[key];
    const free=fs.statfsSync(os.tmpdir(),{bigint:true});assert.ok(free.bavail*free.bsize>=BigInt(smoke?128*MiB:12*GiB),'Need 12 GiB free on temporary drive (128 MiB smoke)');
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'s3-r6g1-'));let child,exited,sampler,log='',ready=false,spawnError,partial='',shutdownOK=false;
    const failures=[],measurements=[];
    const gate=(label,value,limit,strict=false)=>{const ok=strict?value<limit:value<=limit;console.log(`${label}: ${value.toFixed(3)} / ${limit} ${ok?'PASS':'FAIL'}`);if(!ok)failures.push(label);};
    const reportStatus=(label,values)=>{assert.ok(values.length>0,'no status samples');const p95=percentile(values,.95);console.log(`${label}: status samples=${values.length}, P95=${p95.toFixed(3)} ms, max=${Math.max(...values).toFixed(3)} ms`);return p95;};
    try{
        console.log(`Fixture root: ${root}`);console.log(`Generating ${smoke?'short smoke':'six-hour'} telemetry and 48 kHz stereo PCM16 WAV...`);
        const f=makeFixture(root,smoke?8:21600);encode(pair,f,env);
        console.log(`Fixture: ${f.events} events, ${(fs.statSync(f.recording).size/MiB).toFixed(2)} MiB telemetry, ${(fs.statSync(f.wav).size/GiB).toFixed(3)} GiB WAV, ${(fs.statSync(f.flac).size/GiB).toFixed(3)} GiB FLAC; ${f.frames} frames`);
        const files=[f.recording,f.wav,f.flac],hashes=await Promise.all(files.map(digest));
        if(fixtureOnly){
            const decoded=execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-i',f.flac,'-f','s16le','-acodec','pcm_s16le','pipe:1'],{env,maxBuffer:8*MiB,timeout:30000});
            assert.deepEqual(decoded,fs.readFileSync(f.wav).subarray(44));const start=RATE*3,end=start+128;
            const peaks=[];for(let i=start;i<end;i++)for(let c=0;c<2;c++){const v=decoded.readInt16LE(i*4+c*2)/32768;peaks.push(v,v);}
            assertDetail({audio:{startFrame:start,endFrame:end,framesPerBin:1,binCount:end-start,peaks}},start,end);
            assert.equal(fs.readFileSync(f.recording,'utf8').trimEnd().split('\n').length,f.events);
            console.log('Fixture generation, FLAC PCM parity, reference detail and telemetry count: PASS (smoke only)');return;
        }
        env.S3_DESKTOP_RECORDING_ROOT=root;env.S3_DESKTOP_REPLAY_RUNTIME=JSON.stringify({platform:'win32',electron:'45.5.0',chrome:'156.0.8078.109'});
        child=spawn(process.execPath,[path.join(backend,'dist','research','s3','s3-dashboard-offline-replay-server.js'),'--desktop','--replay-decoder-probe',directory],{cwd:backend,env,stdio:['pipe','pipe','pipe'],windowsHide:true,shell:false});
        child.stdin.on('error',()=>{});child.on('error',e=>spawnError=e);exited=new Promise(resolve=>child.once('close',(code,signal)=>resolve({code,signal,error:spawnError})));
        child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');child.stdout.on('data',chunk=>{log=(log+chunk).slice(-64000);const lines=(partial+chunk).split(/\r?\n/);partial=lines.pop();if(lines.some(line=>line.trim()===MARKER))ready=true;});child.stderr.on('data',chunk=>log=(log+chunk).slice(-64000));
        await deadline(Promise.race([(async()=>{while(!ready){if(spawnError||child.exitCode!==null||child.signalCode!==null)throw Error('dashboard exited before readiness');await sleep(50);}})(),exited.then(()=>{throw Error('dashboard exited before readiness');})]),'dashboard startup',180000);
        sampler=startMemorySampler(child.pid);
        const post=async(route,body)=>{const r=await fetch(BASE+'/api/replay/'+route,{method:'POST',headers:{'Content-Type':'application/json','Origin':BASE,'X-S3-Replay-Control':'1'},body:JSON.stringify(body),signal:AbortSignal.timeout(600000)});const raw=await r.text();assert.equal(r.status,200,route+': '+raw.slice(0,2000));return JSON.parse(raw);};
        const get=async()=>{const start=performance.now();const r=await fetch(BASE+'/api/replay/status',{signal:AbortSignal.timeout(10000)});assert.equal(r.status,200);const s=await r.json();return {s,ms:performance.now()-start};};
        let token=0;const checkStatus=s=>{assert.equal(s.sessionToken,token);assert.equal(s.loaded,true);assert.equal(s.transportError,null);assert.ok(s.versionedAudio);};
        const cmd=(action,body={})=>post('versioned/'+action,{sessionToken:token,...body});
        const transport=(action,body={})=>post(action,{sessionToken:token,...body});
        // Progress is informational and scoped to the current epoch. Check
        // the real HTTP snapshots without changing the performance budgets.
        function observeProgress(s,observations,choice){
            const v=s.versionedAudio;
            for(const p of [v.processing,v.visualProcessing]){
                if(!p)continue;
                assert.equal(p.sessionToken,token);assert.ok(Number.isFinite(p.stageElapsedMs)&&p.stageElapsedMs>=0);
                const t=p.stage;if(!t){assert.equal(p.stageEtaMs,null);continue;}
                if(t.total===null){assert.equal(t.completed,0);assert.equal(t.unit,null);assert.equal(p.stageEtaMs,null);continue;}
                assert.ok(Number.isSafeInteger(t.total)&&t.total>0&&Number.isSafeInteger(t.completed)&&t.completed>=0&&t.completed<=t.total);
                assert.ok(['frames','bytes'].includes(t.unit));
                if(t.phase==='decode_audio'||t.phase==='index_wav'){
                    assert.equal(t.unit,'frames');assert.equal(t.sampleRate,RATE);assert.equal(t.total,f.frames);
                }else if(t.phase==='scan_telemetry'||t.phase==='hash_audio'){
                    assert.equal(t.unit,'bytes');assert.equal(t.sampleRate,null);
                    assert.equal(t.total,fs.statSync(t.phase==='scan_telemetry'?f.recording:path.join(f.dir,choice)).size);
                }else assert.fail('Unexpected measurable phase '+t.phase);
                const expected=t.completed===t.total?0:t.completed>0&&p.stageElapsedMs>=1000?Math.ceil(p.stageElapsedMs*(t.total-t.completed)/t.completed):null;
                assert.equal(p.stageEtaMs,expected,'incorrect stage ETA');
                const key=p.operation+'/'+t.phase;
                if(!observations.has(key))observations.set(key,{samples:0,partial:false,eta:false});
                const o=observations.get(key);o.samples++;o.partial||=t.completed>0&&t.completed<t.total;o.eta||=typeof p.stageEtaMs==='number'&&p.stageEtaMs>0;
            }
        }
        function requireProgress(label,observations,keys){
            if(smoke)return; // Short fixtures can legitimately finish between polls.
            for(const key of keys){const o=observations.get(key);assert.ok(o?.partial,label+' did not expose intermediate '+key);
                // Hashing can be faster than the one-second estimation warmup.
                // The formula is checked on every sample above; require an
                // observed ETA for the long scans/decodes, not fast hashes.
                if(!key.endsWith('/hash_audio'))assert.ok(o.eta,label+' did not expose ETA for '+key);
                console.log('R6G1B3 '+label+' '+key+' measured progress: PASS; '+(o.eta?'ETA observed':'ETA warmup not reached'));}

        }
        for(const choice of ['Mix.wav','Mix.flac']){
            console.log(`\n=== ${choice}: full versioned dashboard path ===`);
            const stats=[],phaseP95=[];
            const monitored=async(label,work)=>{
                let stop=false,error=null;const values=[],observations=new Map();const start=performance.now();let lastProgress=start;
                const polling=(async()=>{while(!stop){try{const {s,ms}=await get();checkStatus(s);values.push(ms);stats.push(ms);observeProgress(s,observations,choice);}catch(e){error=e;break;}
                    if(performance.now()-lastProgress>=15000){lastProgress=performance.now();console.log(`${label} still running; status samples=${values.length}`);}if(!stop)await sleep(100);}})();
                let result,ms;try{result=await work();ms=performance.now()-start;}finally{stop=true;await polling;}
                if(error)throw error;if(values.length>=20)phaseP95.push([label,reportStatus(label,values)]);
                console.log(`${label}: ${ms.toFixed(3)} ms`);return {result,ms,observations};
            };
            let start=performance.now(),s=await post('load',{filename:f.filename,audioMode:'versioned',audioChoice:choice});const loadMs=performance.now()-start;
            token=s.sessionToken;checkStatus(s);assert.equal(s.replayStorage,'indexed');assert.equal(s.snapshot.durationSeconds,f.seconds);assert.equal(s.snapshot.totalEvents,f.events);
            gate('Telemetry load (HTTP ms)',loadMs,LIMITS.loadMs);
            const prep=await monitored('Audio preparation',async()=>{const end=Date.now()+600000;while(true){const {s}=await get();checkStatus(s);if(s.versionedAudio.phase==='ready')return s;assert.ok(Date.now()<end,'audio preparation timeout');await sleep(100);}});
            s=prep.result;assert.equal(s.versionedAudio.audio?.status,'delivery_ready',JSON.stringify(s.versionedAudio));assert.equal(s.versionedAudio.audio.filename,choice);assert.equal(s.versionedAudio.audio.identity.sampleFrames,f.frames);assert.equal(s.versionedAudio.saved.reason,'no_calibration');
            const flac=choice==='Mix.flac';
            requireProgress(choice+' preparation',prep.observations,[flac?'prepare_audio/decode_audio':'prepare_audio/hash_audio']);
            const open=await monitored('Visual indexing',()=>cmd('visual/open'));const v=open.result.result;
            requireProgress(choice+' visual indexing',open.observations,['index_visual/scan_telemetry',flac?'open_flac_waveform/decode_audio':'index_visual/index_wav']);
            assert.equal(v.audioFilename,choice);assert.equal(v.sampleFrames,f.frames);assert.equal(v.telemetryDurationNs,f.durationNs);gate('Visual open (HTTP ms)',open.ms,LIMITS.visualMs);
            const overview=await monitored('Full timeline overview',()=>cmd('visual/window',{bins:1024,audio:{startFrame:0,endFrame:f.frames},telemetry:{startNs:'0',endNs:f.durationNs}}));
            const ov=overview.result.result;assert.equal(ov.audio.startFrame,0);assert.equal(ov.audio.endFrame,f.frames);assert.ok(ov.audio.binCount<=1024);assert.ok(ov.telemetry.beats.A.total>0);assert.ok(ov.telemetry.beats.D.total>0);
            const details=[];
            for(const second of [1,Math.floor(f.seconds/2),f.seconds-1]){
                const a=second*RATE,b=a+128;
                const d=await monitored(`Exact zoom at ${second}s`,()=>cmd('visual/window',{bins:128,audio:{startFrame:a,endFrame:b},telemetry:{startNs:String(BigInt(second)*SECOND),endNs:String(BigInt(second)*SECOND+100000000n)}}));
                assertDetail(d.result.result,a,b);details.push(d.ms);gate(`Detail ${second}s (HTTP ms)`,d.ms,LIMITS.detailMs);
            }
            // Measure a complete real manual calibration while both visual and
            // playback resources remain resident. No invented automatic match.
            const preview=await monitored('Manual preview (full source validation)',()=>cmd('begin',{offsetSeconds:'0.125'}));
            const p=preview.result.result;assert.equal(p.draft.calibration.offsetNs,'125000000');assert.equal(p.sync.audio.filename,choice);
            requireProgress(choice+' manual preview',preview.observations,[flac?'calibrate_manual/decode_audio':'calibrate_manual/hash_audio']);
            const saved=await monitored('Save and independent binding reload',()=>cmd('save',{revision:p.revision}));assert.deepEqual(saved.result.result.sync,p.sync);
            requireProgress(choice+' save and independent reload',saved.observations,flac?['save_calibration/decode_audio','validate_saved/decode_audio']:['save_calibration/hash_audio','validate_saved/hash_audio']);
            s=(await get()).s;checkStatus(s);assert.equal(s.versionedAudio.saved.status,'available',JSON.stringify(s.versionedAudio.saved));
            assert.equal(s.versionedAudio.processing,null);assert.equal(s.versionedAudio.visualProcessing,null);
            console.log('R6G1B3 completed-operation progress cleared: PASS');
            const seeks=[];for(const seconds of [f.seconds-.5,1,Math.floor(f.seconds/2),f.seconds-1,2]){
                start=performance.now();s=await transport('seek',{seconds});seeks.push(performance.now()-start);checkStatus(s);assert.equal(s.snapshot.elapsedSeconds,seconds);const plan=s.versionedAudio.plans.saved;assert.ok(Math.abs(plan.targetSeconds-(seconds-.125))<.000001);assert.equal(plan.shouldPlay,false);
            }
            for(const speed of [1,4]){
                await transport('seek',{seconds:1});await transport('speed',{speed});await transport('play');
                const values=[];const end=performance.now()+(smoke?1000:5000);
                while(performance.now()<end){const {s,ms}=await get();checkStatus(s);const plan=s.versionedAudio.plans.saved;
                    assert.equal(plan.shouldPlay,true);assert.equal(plan.playbackRate,speed);assert.ok(Math.abs(plan.targetSeconds-(s.snapshot.elapsedSeconds-.125))<.000001);
                    values.push(ms);stats.push(ms);await sleep(100);}
                await transport('pause');phaseP95.push([`Playback ${speed}x`,reportStatus(`Playback ${speed}x`,values)]);
            }
            const statusP95=reportStatus('Combined busy/playing',stats);gate('Status P95 (ms)',statusP95,LIMITS.statusP95Ms,true);
            for(const [label,p95] of phaseP95)gate(label+' P95 (ms)',p95,LIMITS.statusP95Ms,true);
            console.log('Seek P95 (ms): '+percentile(seeks,.95).toFixed(3));
            measurements.push({choice,loadMs,audioPreparationMs:prep.ms,visualMs:open.ms,overviewMs:overview.ms,detailMs:details,previewMs:preview.ms,saveMs:saved.ms,seekP95Ms:percentile(seeks,.95),statusP95Ms:statusP95,statusSamples:stats.length,phaseP95});
        }
        console.log('Shutting down dashboard and workers...');child.stdin.end('quit\n');const result=await deadline(exited,'graceful dashboard shutdown',180000);assert.equal(result.code,0,JSON.stringify(result));assert.match(log,/F9C9B offline dashboard shutdown complete\./);shutdownOK=true;
        await deadline(sampler.exit,'memory sampler shutdown',30000);assert.equal(sampler.data.error,null);assert.ok(sampler.data.samples>=1,'memory sampling unavailable');
        gate('Combined sampled working set (MiB)',sampler.data.maxBytes/MiB,LIMITS.workingSetMiB,true);
        console.log('Process tree samples: '+JSON.stringify(sampler.data));
        const after=await Promise.all(files.map(digest));assert.deepEqual(after,hashes,'original fixture bytes changed');
        console.log('Original telemetry, WAV and FLAC SHA-256: unchanged; graceful shutdown: PASS');
        console.log('R6G1 measurements:\n'+JSON.stringify({durationSeconds:f.seconds,events:f.events,measurements,memory:sampler.data,failedBudgets:failures},null,2));
        assert.equal(failures.length,0,'Performance budgets failed: '+failures.join(', '));
        console.log(`========== R6G1 ${smoke?'SMOKE':'SIX-HOUR'} - ALL REQUIRED TESTS PASSED ==========`);
    }catch(error){console.error(log);throw error;}
    finally{
        if(child&&exited&&!shutdownOK){if(child.exitCode===null&&child.signalCode===null&&!child.stdin.destroyed)child.stdin.end('quit\n');
            try{const result=await deadline(exited,'cleanup dashboard shutdown',180000);shutdownOK=result.code===0&&/F9C9B offline dashboard shutdown complete\./.test(log);}catch(e){console.error(String(e));}}
        if(sampler){try{await deadline(sampler.exit,'cleanup memory sampler',30000);}catch{sampler.child.kill();}}
        // Never delete fixtures under a server that may still own them. No
        // force-kill of the dashboard or its decoder/worker processes.
        if(!child||shutdownOK){fs.rmSync(root,{recursive:true,force:true});console.log('Disposable fixture removed.');}
        else console.error('Fixture retained because graceful shutdown was not confirmed: '+root);
    }
}
main().catch(error=>{console.error('R6G1 FAILED:',error);console.error('========== R6G1 - CHECKPOINT FAILED - DO NOT COMMIT ==========');process.exitCode=1;});
