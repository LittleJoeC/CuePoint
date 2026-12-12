'use strict';
// R6F6C Windows-only integration test against the actual offline server. Uses
// a disposable recording root and a synthetic trusted launcher identity;
// this is not an Electron or hardware playback test. Never reads DJ recordings.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawn,execFileSync}=require('node:child_process');
const BASE='http://127.0.0.1:3768',MARKER='F9C5A2 offline dashboard: '+BASE;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function main(){
    const args=process.argv.slice(2),directory=args[1];
    assert.ok(process.platform==='win32'&&args.length===2&&args[0]==='--probe'&&path.isAbsolute(directory),'Windows: --probe <absolute decoder directory> required');
    const backend=path.resolve(__dirname,'..'),script=path.join(backend,'dist','research','s3','s3-dashboard-offline-replay-server.js');
    const {resolveS3DecoderPaths}=require('../dist/research/s3/s3-audio-decoder-runtime.js');
    const pair=resolveS3DecoderPaths(directory);
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'s3-versioned-http-'));
    const env={...process.env};for(const key of Object.keys(env))if(['FFREPORT','S3_DESKTOP_RECORDING_ROOT','S3_DESKTOP_LIBRARY_SETTINGS','S3_DESKTOP_REPLAY_RUNTIME'].includes(key.toUpperCase()))delete env[key];
    env.S3_DESKTOP_RECORDING_ROOT=root;env.S3_DESKTOP_REPLAY_RUNTIME=JSON.stringify({platform:'win32',electron:'45.5.0',chrome:'156.0.8078.109'});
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
    const fixture=(suffix)=>{const name='StageS3-2001-02-03T04-05-06-007Z-'+suffix,dir=path.join(root,name),filename=name+'.jsonl';
        fs.mkdirSync(dir);fs.writeFileSync(path.join(dir,filename),telemetry);return {dir,filename};};
    let child,exited,log='',ready=false,partial='';
    const deadline=(promise,label,ms=180000)=>{let timer;return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label+' timeout')),ms);})]).finally(()=>clearTimeout(timer));};
    try{
        const wav=fixture('ab0001'),mixed=fixture('ab0002'),unsupported=fixture('742a79');
        fs.writeFileSync(path.join(wav.dir,'Mix.wav'),pcm);fs.writeFileSync(path.join(mixed.dir,'Mix.wav'),pcm);fs.writeFileSync(path.join(unsupported.dir,'Research.mp3'),'research fixture');
        const flac=path.join(mixed.dir,'Mix.flac');execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-i',path.join(mixed.dir,'Mix.wav'),'-c:a','flac',flac],
            {env,cwd:path.dirname(pair.ffmpeg),windowsHide:true,timeout:30000,maxBuffer:1024*1024});
        const originalFlac=fs.readFileSync(flac);
        child=spawn(process.execPath,[script,'--desktop','--replay-decoder-probe',directory],{cwd:backend,env,stdio:['pipe','pipe','pipe'],shell:false,windowsHide:true});
        child.stdin.on('error',()=>{});let error;
        child.on('error',e=>{error=e;});exited=new Promise(resolve=>child.once('close',(code,signal)=>resolve({code,signal,error})));
        child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
        child.stdout.on('data',chunk=>{log=(log+chunk).slice(-64000);const lines=(partial+chunk).split(/\r?\n/);partial=lines.pop().slice(-4096);if(lines.some(line=>line.trim()===MARKER))ready=true;});
        child.stderr.on('data',chunk=>{log=(log+chunk).slice(-64000);});
        await deadline(Promise.race([(async()=>{while(!ready){if(child.exitCode!==null||child.signalCode!==null||error)throw Error('offline server exited before readiness');await sleep(50);}})(),exited.then(()=>{throw Error('offline server exited before readiness');})]),'owned server startup');
        const post=async(route,body,expected=200,origin=BASE)=>{
            const response=await fetch(BASE+'/api/replay/'+route,{method:'POST',headers:{'Content-Type':'application/json','Origin':origin,'X-S3-Replay-Control':'1'},body:JSON.stringify(body),signal:AbortSignal.timeout(180000)});
            const text=await response.text();assert.equal(response.status,expected,route+': '+text.slice(0,2000));return expected===200?JSON.parse(text):text;
        };
        const get=async()=>{const r=await fetch(BASE+'/api/replay/status',{signal:AbortSignal.timeout(10000)});assert.equal(r.status,200);return r.json();};
        const readyAudio=async(token)=>{const end=Date.now()+180000;for(;;){const s=await get();assert.equal(s.sessionToken,token);assert.ok(s.versionedAudio);if(s.versionedAudio.phase==='ready')return s;assert.ok(Date.now()<end,'audio preparation timeout');await sleep(40);}};
        const browserResponse=await fetch(BASE+'/s3-dashboard-offline-replay.js',{signal:AbortSignal.timeout(10000)});
        assert.equal(browserResponse.status,200);const browserSource=await browserResponse.text();
        new (require('node:vm').Script)(browserSource);
        for(const anchor of ['versionedAudioLoadPayload(select.value)','function sendVersionedManual','versionedVisualCommand','Drag audio','s3-offline-load-host'])assert.ok(browserSource.includes(anchor),anchor);
        assert.ok(!browserSource.includes('s3-versioned-audio-mode'));
        console.log('R9B actual served browser default audio and visual command anchors: PASS');
        let s=await post('load',{filename:wav.filename});assert.equal(s.versionedAudio,null);assert.equal(s.audioSource.status,'available');const legacyToken=s.sessionToken;
        await post('unload',{sessionToken:legacyToken-1},400);
        await post('unload',{sessionToken:legacyToken},403,'http://example.invalid');
        s=await post('unload',{sessionToken:legacyToken});assert.equal(s.loaded,false);assert.equal(s.audioSource,null);assert.notEqual(s.sessionToken,legacyToken);
        assert.equal((await fetch(BASE+`/api/replay/audio/${legacyToken}`)).status,404);
        assert.equal((await fetch(BASE+'/')).status,200);
        // Disposable fixture only. Check the outer folder can be moved with
        // the backend still listening, then restore it before further tests.
        const legacyMoved=wav.dir+'-drain-control';fs.renameSync(wav.dir,legacyMoved);fs.renameSync(legacyMoved,wav.dir);
        s=await post('load',{filename:mixed.filename,audioMode:'versioned'});s=await readyAudio(s.sessionToken);assert.equal(s.audioSource,null);assert.equal(s.versionedAudio.audio.status,'ambiguous');
        assert.equal((await fetch(BASE+`/api/replay/audio/${legacyToken}`)).status,404);
        await post('manual/begin',{sessionToken:s.sessionToken,offsetSeconds:'0'},400);
        await post('load',{filename:mixed.filename,audioMode:'versioned',audioChoice:'../Mix.wav'},400);
        assert.equal((await get()).sessionToken,s.sessionToken);
        console.log('R6F6C HTTP legacy WAV, mixed-candidate selection, legacy writer isolation and stale URL refusal: PASS');
        for(const [item,choice,original] of [[wav,'Mix.wav',pcm],[mixed,'Mix.flac',originalFlac]]){
            s=await post('load',{filename:item.filename,audioMode:'versioned',audioChoice:choice});const token=s.sessionToken;
            s=await readyAudio(token);assert.equal(s.versionedAudio.audio.status,'delivery_ready');assert.equal(s.versionedAudio.saved.reason,'no_calibration');
            const command=(action,body={},expected=200)=>post('versioned/'+action,{sessionToken:token,...body},expected);
            await command('begin',{sessionToken:token-1,offsetSeconds:'0'},400);
            await post('versioned/begin',{sessionToken:token,offsetSeconds:'0'},403,'http://example.invalid');
            await command('visual/open',{sessionToken:token-1},400);
            const summary=(await command('visual/open')).result;
            assert.equal(summary.audioFilename,choice);assert.equal(summary.sampleFrames,frames);assert.equal(summary.telemetryDurationNs,'4000000000');
            const req={bins:128,audio:{startFrame:0,endFrame:frames},telemetry:{startNs:'0',endNs:'4000000000'}};
            const overview=(await command('visual/window',req)).result;
            assert.ok(overview.audio.binCount<=128);assert.equal(overview.audio.endFrame,frames);
            assert.equal(overview.telemetry.beats.A.points[0].timeNs,'1000000000');
            assert.equal(overview.telemetry.mixer.A.points[0].value,1);
            const detail=(await command('visual/window',{...req,audio:{startFrame:100,endFrame:120}})).result;
            assert.equal(detail.audio.framesPerBin,1);assert.equal(detail.audio.peaks.length,80);
            for(let i=0;i<20;i++)for(let c=0;c<2;c++)for(let k=0;k<2;k++)assert.equal(detail.audio.peaks[i*4+c*2+k],pcm.readInt16LE(44+(100+i)*4+c*2)/32768);
            await command('visual/window',{...req,bins:2049},400);
            console.log(`R6F6D HTTP ${choice}: unified visual lanes, exact zoom and bounded requests: PASS`);
            await post('seek',{sessionToken:token,seconds:1});
            const preview=(await command('begin',{offsetSeconds:'0.125'})).result;
            s=await get();assert.equal(s.versionedAudio.plans.preview.targetSeconds,.875);assert.equal(s.versionedAudio.plans.preview.shouldPlay,false);
            assert.ok(!fs.existsSync(path.join(item.dir,'sync.json')));await command('save',{revision:preview.revision+1},400);
            const saved=(await command('save',{revision:preview.revision})).result;assert.deepEqual(saved.sync,preview.sync);
            s=await get();assert.equal(s.versionedAudio.saved.status,'available');assert.equal(s.versionedAudio.plans.saved.targetSeconds,.875);
            const audioUrl=BASE+`/api/replay/audio/${token}`,range=await fetch(audioUrl,{headers:{Range:'bytes=0-19'}});assert.equal(range.status,206);assert.deepEqual(Buffer.from(await range.arrayBuffer()),original.subarray(0,20));
            assert.equal((await fetch(audioUrl+'?unexpected=1')).status,404);
            if(choice.endsWith('.flac')){const view=(await command('waveform/open')).result;assert.equal(view.timeline.sampleFrames,frames);assert.ok(view.levels.every(l=>l.binCount<=8192));
                const detail=(await command('waveform/window',{startFrame:100,endFrame:120,framesPerBin:1})).result;assert.equal(detail.level.peaks.length,80);}
            s=await post('load',{filename:item.filename,audioMode:'versioned',audioChoice:choice});s=await readyAudio(s.sessionToken);
            assert.equal(s.versionedAudio.saved.status,'available');assert.equal((await fetch(audioUrl)).status,404);
            assert.deepEqual(fs.readFileSync(path.join(item.dir,choice)),original);assert.equal(fs.readFileSync(path.join(item.dir,item.filename),'utf8'),telemetry);
            console.log(`R6F6C HTTP ${choice}: preview, explicit save, saved reload, transport projection, ranges and original preservation: PASS`);
            // Open a fresh worker on the reloaded epoch, then unload it.
            const drainToken=s.sessionToken;
            await post('versioned/visual/open',{sessionToken:drainToken});
            s=await post('unload',{sessionToken:drainToken});
            assert.equal(s.loaded,false);assert.equal(s.versionedAudio,null);assert.equal(s.audioSource,null);assert.notEqual(s.sessionToken,drainToken);
            assert.equal((await fetch(BASE+`/api/replay/audio/${drainToken}`)).status,404);
            await post('versioned/visual/open',{sessionToken:drainToken},400);
            assert.equal((await fetch(BASE+'/')).status,200);
            const moved=item.dir+'-drain-control';fs.renameSync(item.dir,moved);fs.renameSync(moved,item.dir);
            assert.deepEqual(fs.readFileSync(path.join(item.dir,choice)),original);
            console.log(`R7D4B2 HTTP ${choice}: explicit unload, worker drain, stale epoch refusal, dashboard remains available: PASS`);
        }
        // The same recording can retain independent calibrations for each audio file.
        const primary=path.join(mixed.dir,'sync.json'),flacBinding=fs.readFileSync(primary);
        const loadMixed=async choice=>readyAudio((await post('load',{filename:mixed.filename,audioMode:'versioned',audioChoice:choice})).sessionToken);
        s=await loadMixed('Mix.wav');assert.equal(s.versionedAudio.saved.reason,'no_calibration');
        const wavToken=s.sessionToken,command=(action,body={})=>post('versioned/'+action,{sessionToken:wavToken,...body});
        const wavePreview=(await command('begin',{offsetSeconds:'0.25'})).result;
        assert.deepEqual(fs.readFileSync(primary),flacBinding);
        const created=(await command('save',{revision:wavePreview.revision})).result;assert.deepEqual(created.sync,wavePreview.sync);
        const slots=fs.readdirSync(mixed.dir).filter(name=>/^sync\.audio-[a-f0-9]{64}\.json$/.test(name));assert.equal(slots.length,1);
        const alternate=path.join(mixed.dir,slots[0]),wavBinding=fs.readFileSync(alternate);
        assert.deepEqual(fs.readFileSync(primary),flacBinding);assert.equal(JSON.parse(wavBinding.toString('utf8')).audio.filename,'Mix.wav');
        s=await loadMixed('Mix.flac');assert.equal(s.versionedAudio.saved.status,'available');assert.equal(s.versionedAudio.saved.sync.calibration.offsetNs,'125000000');
        s=await loadMixed('Mix.wav');assert.equal(s.versionedAudio.saved.status,'available');assert.equal(s.versionedAudio.saved.sync.calibration.offsetNs,'250000000');
        const change=(action,body={})=>post('versioned/'+action,{sessionToken:s.sessionToken,...body});
        const edit=(await change('recalibrate')).result;assert.equal(edit.mode,'replace');
        const edited=(await change('offset',{revision:edit.revision,offsetSeconds:'0.375'})).result;
        const replaced=(await change('save',{revision:edited.revision})).result;assert.equal(replaced.mode,'replace');
        assert.deepEqual(fs.readFileSync(path.join(mixed.dir,replaced.backupFilename)),wavBinding);
        assert.deepEqual(fs.readFileSync(primary),flacBinding);
        s=await loadMixed('Mix.wav');assert.equal(s.versionedAudio.saved.sync.calibration.offsetNs,'375000000');
        // A corrupt selected slot never inherits the other audio's calibration.
        const replacement=fs.readFileSync(alternate);fs.writeFileSync(alternate,'{');
        s=await loadMixed('Mix.wav');assert.equal(s.versionedAudio.saved.status,'refused');
        assert.equal(s.versionedAudio.plans.saved.shouldPlay,false);
        await post('versioned/begin',{sessionToken:s.sessionToken,offsetSeconds:'0'},400);
        s=await loadMixed('Mix.flac');assert.equal(s.versionedAudio.saved.sync.calibration.offsetNs,'125000000');
        assert.deepEqual(fs.readFileSync(primary),flacBinding);assert.equal(fs.readFileSync(alternate,'utf8'),'{');
        fs.writeFileSync(alternate,replacement);
        assert.deepEqual(fs.readFileSync(path.join(mixed.dir,'Mix.wav')),pcm);assert.deepEqual(fs.readFileSync(flac),originalFlac);
        console.log('R6F6D same-session FLAC/WAV independent calibration, reload, replacement backup and corrupt-slot refusal: PASS');
        const prefer=async(item,choice)=>readyAudio((await post('load',{filename:item.filename,audioMode:'versioned',audioPreference:choice})).sessionToken);
        s=await prefer(mixed,'Mix.flac');assert.equal(s.versionedAudio.audio.filename,'Mix.flac');
        assert.equal(s.versionedAudio.saved.sync.calibration.offsetNs,'125000000');
        s=await prefer(mixed,'Mix.wav');assert.equal(s.versionedAudio.audio.filename,'Mix.wav');
        assert.equal(s.versionedAudio.saved.sync.calibration.offsetNs,'375000000');
        s=await prefer(mixed,'Absent.flac');assert.equal(s.versionedAudio.audio.status,'ambiguous');
        s=await prefer(wav,'Absent.flac');assert.equal(s.versionedAudio.audio.filename,'Mix.wav');
        s=await readyAudio((await post('load',{filename:wav.filename,audioMode:'versioned',audioChoice:'Absent.flac'})).sessionToken);
        assert.equal(s.versionedAudio.audioReason,'audio_selection_not_found');
        for(const invalid of [{audioPreference:'Mix.wav'},{audioMode:'versioned',audioPreference:'../Mix.wav'},
            {audioMode:'versioned',audioChoice:'Mix.wav',audioPreference:'Mix.flac'}])await post('load',{filename:wav.filename,...invalid},400);
        console.log('R6F6D HTTP remembered audio selection, saved calibration restore, missing preference fallback and strict selection refusal: PASS');
        s=await post('load',{filename:unsupported.filename,audioMode:'versioned'});s=await readyAudio(s.sessionToken);assert.equal(s.versionedAudio.audioReason,'unsupported_recording_audio_format');assert.equal((await fetch(BASE+`/api/replay/audio/${s.sessionToken}`)).status,404);
        // Reenter legacy mode and ensure the ordinary UI contract remains intact.
        s=await post('load',{filename:wav.filename});assert.equal(s.versionedAudio,null);assert.equal(s.audioSource.status,'available');
        await post('versioned/begin',{sessionToken:s.sessionToken,offsetSeconds:'0'},400);
        console.log('R6F6C HTTP MP3 refusal, origin/revision guards and return to legacy mode: PASS');

        // R7C2B2: only the disposable, INACTIVE fixture is managed/renamed.
        // This is not an application rename operation. Existing independent
        // calibration sidecars and the exact inner filenames stay unchanged.
        const {establishS3RecordingSessionIdentity}=require('../dist/research/s3/s3-recording-session-identity.js');
        const identity=establishS3RecordingSessionIdentity(root,path.join(mixed.dir,mixed.filename),()=>{});
        const identityBytes=fs.readFileSync(path.join(mixed.dir,'session.json'));
        const renamed=path.join(root,'Renamed managed HTTP recording');fs.renameSync(mixed.dir,renamed);mixed.dir=renamed;
        const listing=async()=>{const r=await fetch(BASE+'/api/replay/recordings',{signal:AbortSignal.timeout(10000)});assert.equal(r.status,200);return (await r.json()).recordings;};
        assert.ok((await listing()).some(e=>e.name===mixed.filename&&e.bytes===identity.telemetry.bytes&&e.folderName===path.basename(renamed)));
        s=await loadMixed('Mix.flac');assert.equal(s.versionedAudio.saved.status,'available');assert.equal(s.versionedAudio.saved.sync.calibration.offsetNs,'125000000');
        s=await loadMixed('Mix.wav');assert.equal(s.versionedAudio.saved.status,'available');assert.equal(s.versionedAudio.saved.sync.calibration.offsetNs,'375000000');
        s=await post('load',{filename:mixed.filename});assert.equal(s.versionedAudio,null);assert.equal(s.audioSource.status,'available');
        s=await post('load',{filename:wav.filename});const stableToken=s.sessionToken;
        const duplicate=path.join(root,'Conflicting identity claim');fs.mkdirSync(duplicate);
        fs.writeFileSync(path.join(duplicate,'session.json'),identityBytes);
        try{
            assert.ok(!(await listing()).some(e=>e.name===mixed.filename));
            await post('load',{filename:mixed.filename,audioMode:'versioned'},400);
            assert.equal((await get()).sessionToken,stableToken);
        }finally{fs.rmSync(duplicate,{recursive:true});}
        const managedFile=path.join(renamed,mixed.filename),changed=telemetry.replace('4000000000','5000000000');
        assert.equal(Buffer.byteLength(changed),Buffer.byteLength(telemetry));fs.writeFileSync(managedFile,changed);
        try{
            assert.ok((await listing()).some(e=>e.name===mixed.filename)); // lightweight, not hash authority
            await post('load',{filename:mixed.filename,audioMode:'versioned'},400);
            assert.equal((await get()).sessionToken,stableToken);
        }finally{fs.writeFileSync(managedFile,telemetry);}
        s=await loadMixed('Mix.wav');assert.equal(s.versionedAudio.saved.status,'available');
        assert.equal(s.versionedAudio.saved.sync.calibration.offsetNs,'375000000');
        assert.deepEqual(fs.readFileSync(path.join(renamed,'session.json')),identityBytes);
        assert.deepEqual(fs.readFileSync(path.join(renamed,'sync.json')),flacBinding);
        assert.deepEqual(fs.readFileSync(path.join(renamed,path.basename(alternate))),replacement);
        assert.deepEqual(fs.readFileSync(path.join(renamed,'Mix.wav')),pcm);
        assert.deepEqual(fs.readFileSync(path.join(renamed,'Mix.flac')),originalFlac);
        assert.equal(fs.readFileSync(managedFile,'utf8'),telemetry);
        console.log('R7C2B2 HTTP managed rename, both calibration bindings, duplicate and same-size telemetry refusal: PASS');
    }catch(error){console.error(log);throw error;}
    finally{
        if(child&&exited){if(child.exitCode===null&&child.signalCode===null)child.stdin.end('quit\n');const result=await deadline(exited,'graceful server shutdown');
            // Only remove fixtures after the actual server process has exited.
            fs.rmSync(root,{recursive:true,force:true});assert.equal(result.code,0,JSON.stringify(result));assert.match(log,/F9C9B offline dashboard shutdown complete\./);}
        else fs.rmSync(root,{recursive:true,force:true});
    }
    console.log('R6F6C actual dashboard HTTP integration and graceful shutdown: PASS (hardware NONE; synthetic runtime)');
}
main().catch(error=>{console.error('R6F6C dashboard HTTP integration FAILED:',error);process.exitCode=1;});
