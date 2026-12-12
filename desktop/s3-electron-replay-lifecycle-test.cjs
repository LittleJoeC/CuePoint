'use strict';
// R6G3B: actual Electron, served dashboard, and production DashboardProcess.
// Isolated profile and fixture root. No DJ discovery, real recordings, or
// production modifications. Native close handler models main.cjs requestStop.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawn,execFileSync}=require('node:child_process');
const {makeWav,telemetry,digest,checkEpoch,activeStage,waitProcessDrain}=require('./s3-replay-lifecycle-stress-test.cjs');
const BASE='http://127.0.0.1:3768',RATE=48000,FRAMES=RATE*600;
const RUNTIME={platform:'win32',electron:'45.5.0',chrome:'156.0.8078.109'};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function deadline(p,label,ms=120000){let timer;return Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label+' timeout')),ms);})]).finally(()=>clearTimeout(timer));}
async function until(label,fn,ms=120000){const end=Date.now()+ms;do{const v=await fn();if(v)return v;await sleep(35);}while(Date.now()<end);throw Error(label+' timeout');}
function observeMedia(){
    const original=document.createElement,media=[];
    document.createElement=function(...args){const el=Reflect.apply(original,this,args);if(el.localName==='audio')media.push(el);return el;};
    window.__s3Lifecycle=()=>({hidden:document.hidden,loading:!!document.querySelector('#s3-replay-loading[open]'),
        panels:document.querySelectorAll('#s3-replay-loading').length,
        media:media.map(e=>({src:e.getAttribute('src'),paused:e.paused,seeking:e.seeking,ready:e.readyState,time:e.currentTime,error:e.error?.code??null})),
        caption:document.querySelector('.offline-sync-caption')?.textContent??''});
}
function currentMedia(o,token,playing){
    if(o.hidden||o.loading)return false;
    const expected='/api/replay/audio/'+token,live=o.media.filter(e=>e.src!==null);
    if(live.length!==1||live[0].src!==expected||o.media.some(e=>e.src===null&&!e.paused))return false;
    const m=live[0];return m.error===null&&m.ready>=3&&!m.seeking&&m.paused===!playing?m:false;
}
function control(label,scope){
    const buttons=[...document.querySelectorAll(scope+' button')].filter(b=>(b.getAttribute('aria-label')||b.textContent.trim())===label);
    if(buttons.length>1)throw Error('Ambiguous control: '+label);return buttons[0]??null;
}
async function get(){const r=await fetch(BASE+'/api/replay/status',{signal:AbortSignal.timeout(10000)});assert.equal(r.status,200);const s=await r.json();checkEpoch(s);return s;}
async function post(route,body,code=200){const r=await fetch(BASE+'/api/replay/'+route,{method:'POST',headers:{'Content-Type':'application/json',Origin:BASE,'X-S3-Replay-Control':'1'},body:JSON.stringify(body),signal:AbortSignal.timeout(120000)});const t=await r.text();assert.equal(r.status,code,route+': '+t.slice(0,2000));return code===200?JSON.parse(t):t;}
async function audioReady(item,oldToken,saved){return until(item.choice+' ready',async()=>{const s=await get(),v=s.versionedAudio;if(s.filename!==item.filename||s.sessionToken===oldToken||v?.phase!=='ready')return false;assert.equal(v.audio?.status,'delivery_ready',v.audioReason);assert.equal(v.audio.filename,item.choice);assert.equal(v.saved.status,saved?'available':'missing');return s;});}
async function electronMain(config){
    const {app,BrowserWindow}=require('electron'),{DashboardProcess}=require('./dashboard-process.cjs');
    assert.deepEqual({platform:process.platform,electron:process.versions.electron,chrome:process.versions.chrome},RUNTIME);
    assert.ok(path.isAbsolute(config.profile)&&path.isAbsolute(config.root)&&path.isAbsolute(config.node));
    app.setPath('userData',config.profile);
    // Keep this diagnostic main process alive while the last view closes.
    // The real launcher retains its own window during this same drain.
    app.on('window-all-closed',()=>{});await app.whenReady();
    // Do not invoke the real launcher renderer's automatic library discovery.
    const backend=new DashboardProcess(path.resolve(__dirname,'..'),config.node);
    let view=null,stopPromise=null,code=1;
    const pids=[],results=[];
    async function start(){
        assert.equal(backend.child,null);stopPromise=null;
        const ready=new Promise((resolve,reject)=>{const onReady=s=>{backend.off('stopped',onStop);resolve(s);};const onStop=s=>{backend.off('ready',onReady);reject(Error('backend exited before readiness: '+JSON.stringify(s)));};backend.once('ready',onReady);backend.once('stopped',onStop);});
        backend.start('offline',false,config.root);assert.ok(backend.child?.pid);pids.push(backend.child.pid);
        fs.writeFileSync(config.pidFile,JSON.stringify(pids));
        const s=await deadline(ready,'supervisor readiness');assert.equal(s.url,BASE);
    }
    function stop(){
        if(stopPromise)return stopPromise;
        stopPromise=(async()=>{
            const child=backend.child;
            if(view&&!view.isDestroyed())view.destroy();view=null;
            if(!child)return;
            const ended=new Promise(resolve=>backend.once('stopped',resolve));backend.stop();
            const result=await deadline(ended,'supervisor cooperative stop');assert.equal(result.clean,true,backend.snapshot().log);
            assert.match(backend.snapshot().log,/F9C9B offline dashboard shutdown complete\./);
            assert.equal(backend.snapshot().phase,'idle');assert.equal(backend.child,null);
            await waitProcessDrain('Electron backend shutdown',child.pid,config.root,true);
        })();return stopPromise;
    }
    async function openView(){
        assert.equal(view,null);const w=new BrowserWindow({show:true,width:1500,height:900,autoHideMenuBar:true,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true}});view=w;
        w.webContents.setAudioMuted(true);w.webContents.setWindowOpenHandler(()=>({action:'deny'}));w.webContents.on('will-navigate',e=>e.preventDefault());
        w.on('close',e=>{if(backend.child){e.preventDefault();void stop().catch(error=>console.error('native close stop failed:',error));}});
        await w.loadURL(BASE);await evaluate('('+observeMedia.toString()+')()');
    }
    const evaluate=(js,gesture=false)=>{assert.ok(view&&!view.isDestroyed(),'dashboard view closed');return deadline(view.webContents.executeJavaScript(js,gesture),'renderer evaluation',15000);};
    const read=()=>evaluate('window.__s3Lifecycle()');
    const expression=(label,scope)=>`(${control.toString()})(${JSON.stringify(label)},${JSON.stringify(scope)})`;
    async function click(label,scope='#s3-offline-toolbar'){
        await until(label+' enabled',()=>evaluate(`(()=>{const b=${expression(label,scope)};return !!b&&!b.disabled&&!document.querySelector('#s3-replay-loading[open]');})()`));
        await evaluate(`(()=>{const b=${expression(label,scope)};if(!b||b.disabled)throw Error('Control changed');b.click();})()`,true);
    }
    async function load(item){
        await until('recording selector',()=>evaluate(`(()=>{const e=document.querySelector('select[aria-label="Local StageS3 recording"]');return !!e&&!e.disabled&&[...e.options].some(o=>o.value===${JSON.stringify(item.filename)})&&!document.querySelector('#s3-replay-loading[open]');})()`));
        await evaluate(`(()=>{const e=document.querySelector('select[aria-label="Local StageS3 recording"]');e.value=${JSON.stringify(item.filename)};if(document.getElementById('s3-versioned-audio-mode'))throw Error('Temporary WAV/FLAC checkbox remains');})()`);
        await click('Load recording','#s3-offline-load-host');
    }
    async function waitMedia(item,token,playing){return until(item.choice+' '+(playing?'playing':'paused')+' media',async()=>{
        const s=await get(),o=await read();assert.equal(s.sessionToken,token);assert.equal(s.filename,item.filename);
        const m=currentMedia(o,token,playing);return s.playbackState===(playing?'playing':'paused')&&m?{s,o,m}:false;
    });}
    async function closeDuring(item,token,operation){
        const observed=await until(operation+' visible decoding',async()=>{const s=await get(),o=await read();return activeStage(s,token,operation,'decode_audio')&&o.loading?{s,o}:false;});
        assert.equal(observed.o.panels,1);console.log('[Electron] native close during '+operation+' at '+observed.s.versionedAudio.processing.stage.completed+' frames');
        const w=view;w.close();await until('native close requested cooperative stop',()=>!!stopPromise,10000);await stopPromise;assert.ok(w.isDestroyed());
        results.push({closedDuring:operation,filename:item.choice});
    }
    try{
        await start();
        // Create saved calibrations via authoritative server commands before
        // exercising the real dashboard controls. Never manufacture sidecars.
        let previous=null;
        for(const item of config.items){const l=await post('load',{filename:item.filename,audioMode:'versioned',audioChoice:item.choice});const s=await audioReady(item,previous,false);assert.equal(s.sessionToken,l.sessionToken);previous=s.sessionToken;
            const p=(await post('versioned/begin',{sessionToken:previous,offsetSeconds:'0'})).result;await post('versioned/save',{sessionToken:previous,revision:p.revision});assert.equal((await get()).versionedAudio.saved.status,'available');}
        // Start the observed renderer against an unloaded backend so every
        // dashboard-created media element is included in the observation.
        await stop();await start();await openView();
        for(const item of [config.items[0],config.items[1],config.items[0],config.items[1]]){
            const old=(await get()).sessionToken;await load(item);const s=await audioReady(item,old,true),token=s.sessionToken;
            const paused=await waitMedia(item,token,false);assert.ok(paused.o.panels<=1);assert.ok(Math.abs(paused.m.time)<=.025+1/RATE);
            if(Number.isSafeInteger(old)&&old>0){const stale=await fetch(BASE+'/api/replay/audio/'+old,{signal:AbortSignal.timeout(10000)});assert.equal(stale.status,404);await stale.arrayBuffer();await post('play',{sessionToken:old},400);}
            await click('Play');const playing=await waitMedia(item,token,true);
            await sleep(400);const later=await waitMedia(item,token,true);assert.ok(later.m.time>playing.m.time,'media did not advance');
            results.push({switched:item.choice,token,created:later.o.media.length,released:later.o.media.filter(e=>e.src===null&&e.paused).length});
            console.log('[Electron] '+item.choice+' epoch '+token+' default WAV/FLAC load, playback, stale URL/command refusal and previous source release: PASS');
        }
        await click('Pause');const s=await get();await waitMedia(config.items[1],s.sessionToken,false);
        // Recalibration opens the real manual visual workflow. Close during
        // the subsequent waveform index, not during a saved write.
        await click('Recalibrate saved audio synchronization','#s3-offline-audio-panel');
        await closeDuring(config.items[1],s.sessionToken,'open_flac_waveform');
        await start();await openView();const old=(await get()).sessionToken;await load(config.items[1]);
        const next=await until('new preparation epoch',async()=>{const s=await get();return s.filename===config.items[1].filename&&s.sessionToken!==old?s:false;});
        await closeDuring(config.items[1],next.sessionToken,'prepare_audio');
        await start();await openView();await load(config.items[0]);const reloaded=await audioReady(config.items[0],null,true);await waitMedia(config.items[0],reloaded.sessionToken,false);
        await click('Play');await waitMedia(config.items[0],reloaded.sessionToken,true);await stop();
        fs.writeFileSync(config.resultFile,JSON.stringify({runtime:RUNTIME,results,reopened:true}),{flag:'wx'});code=0;
    }catch(error){console.error('R6G3B Electron FAILED:',error);if(view&&!view.isDestroyed())try{console.error(await read());}catch{}console.error(backend.snapshot().log);}
    finally{try{await stop();}catch(e){console.error('R6G3B shutdown failed:',e);code=1;}app.exit(code);}
}
async function main(args){
    if(args.length===1&&args[0]==='--self-test'){
        const m={src:'/api/replay/audio/8',paused:false,ready:4,seeking:false,error:null};const released={...m,src:null,paused:true};const o={hidden:false,loading:false,media:[released,m]};
        assert.equal(currentMedia(o,8,true),m);assert.equal(currentMedia(o,7,true),false);assert.equal(currentMedia({...o,loading:true},8,true),false);assert.equal(currentMedia({...o,media:[{...released,paused:false},m]},8,true),false);assert.equal(currentMedia({...o,media:[m,m]},8,true),false);
        const doc={hidden:false,createElement(name){return {localName:name,paused:true,seeking:false,readyState:0,currentTime:0,getAttribute:()=>null};},querySelector:()=>null,querySelectorAll:()=>[]};const window={};require('node:vm').runInNewContext('('+observeMedia.toString()+')()',{document:doc,window});doc.createElement('div');doc.createElement('audio');assert.equal(window.__s3Lifecycle().media.length,1);
        console.log('R6G3B media ownership, stale epoch, modal and observer controls: PASS');return;
    }
    assert.ok(process.platform==='win32'&&args.length===1&&args[0]==='--run','Windows: --run required; bundled development decoder must be installed');
    const executable=require('electron');assert.ok(typeof executable==='string'&&fs.statSync(executable).isFile());
    const {resolveS3DecoderPaths,s3BundledDecoderDirectory}=require('../dist/research/s3/s3-audio-decoder-runtime.js');const pair=resolveS3DecoderPaths(s3BundledDecoderDirectory());
    const work=fs.mkdtempSync(path.join(os.tmpdir(),'s3-electron-lifecycle-')),root=path.join(work,'recordings'),profile=path.join(work,'profile'),appDir=path.join(work,'app');
    for(const dir of [root,profile,appDir])fs.mkdirSync(dir);
    const pidFile=path.join(work,'pids.json'),resultFile=path.join(work,'result.json'),items=[],originals=new Map();let safeCleanup=true;
    const env={...process.env};for(const k of Object.keys(env))if(['ELECTRON_RUN_AS_NODE','FFREPORT','S3_DESKTOP_RECORDING_ROOT','S3_DESKTOP_LIBRARY_SETTINGS','S3_DESKTOP_REPLAY_RUNTIME'].includes(k.toUpperCase()))delete env[k];
    try{
        for(const [suffix,choice] of [['ab0001','Mix.wav'],['ab0002','Mix.flac']]){
            const name='StageS3-2001-02-03T04-05-06-007Z-'+suffix,dir=path.join(root,name),filename=name+'.jsonl',recording=path.join(dir,filename),audio=path.join(dir,choice);fs.mkdirSync(dir);fs.writeFileSync(recording,telemetry(602));
            if(choice.endsWith('.wav'))makeWav(audio,FRAMES);else{const wav=path.join(work,'source.wav');makeWav(wav,FRAMES);execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-i',wav,'-c:a','flac',audio],{env,windowsHide:true,timeout:120000,maxBuffer:1024*1024});fs.unlinkSync(wav);}
            items.push({filename,choice});for(const file of [recording,audio])originals.set(file,await digest(file));
        }
        const config={profile,root,node:process.execPath,items,pidFile,resultFile};
        fs.writeFileSync(path.join(appDir,'package.json'),JSON.stringify({name:'s3-electron-lifecycle-diagnostic',version:'1.0.0',main:'main.cjs'}));
        fs.writeFileSync(path.join(appDir,'main.cjs'),`require(${JSON.stringify(__filename)}).electronMain(${JSON.stringify(config)}).catch(e=>{console.error(e);require('electron').app.exit(1);});\n`);
        const child=spawn(executable,[appDir],{env,cwd:__dirname,stdio:'inherit',shell:false});
        safeCleanup=false;const exit=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));});
        if(fs.existsSync(pidFile)){for(const pid of JSON.parse(fs.readFileSync(pidFile,'utf8')))await waitProcessDrain('parent verification of backend exit',pid,root,true);safeCleanup=true;}
        assert.equal(exit.code,0,JSON.stringify(exit));assert.ok(safeCleanup,'backend inventory not available');
        const report=JSON.parse(fs.readFileSync(resultFile,'utf8'));assert.deepEqual(report.runtime,RUNTIME);assert.equal(report.reopened,true);assert.deepEqual(report.results.filter(r=>r.switched).map(r=>r.switched),['Mix.wav','Mix.flac','Mix.wav','Mix.flac']);assert.deepEqual(report.results.filter(r=>r.closedDuring).map(r=>r.closedDuring),['open_flac_waveform','prepare_audio']);
        for(const [file,sha] of originals)assert.equal(await digest(file),sha,'original fixture changed');console.log(JSON.stringify(report,null,2));console.log('R6G3B actual Electron session switches, native close, supervisor drain, reopen and original preservation: PASS (hardware NONE)');
    }finally{if(safeCleanup)fs.rmSync(work,{recursive:true,force:true,maxRetries:5,retryDelay:200});else console.error('Fixture retained because process cleanup was not verified:',work);}
}
module.exports={electronMain};
if(!process.versions.electron&&require.main===module)main(process.argv.slice(2)).catch(error=>{console.error('R6G3B CHECKPOINT FAILED:',error);process.exitCode=1;});
