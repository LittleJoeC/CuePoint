'use strict';
// R6G2A: actual served dashboard + installed Electron. Disposable recordings
// only. Observe the dashboard-owned media element, not a replacement player.
// currentTime is NOT decoded sample accuracy; that is a separate checkpoint.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawn,execFileSync}=require('node:child_process');
const {createHash}=require('node:crypto');
const BASE='http://127.0.0.1:3768',MARKER='F9C5A2 offline dashboard: '+BASE;
const RUNTIME=Object.freeze({platform:'win32',electron:'45.5.0',chrome:'156.0.8078.109'});
const RATE=48000;
let FRAMES=RATE*24+217,DURATION=FRAMES/RATE,TELEMETRY_SECONDS=36;
function sampleProfile(){FRAMES=RATE*120+217;DURATION=FRAMES/RATE;TELEMETRY_SECONDS=132;}
const SPEEDS=[.25,.5,1,2,4],SEEK_LIMIT=.025+1/RATE,PLAY_LIMIT=.35;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function deadline(p,label,ms=120000){let timer;return Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label+' timeout')),ms);})]).finally(()=>clearTimeout(timer));}
async function until(label,fn,ms=25000){const end=Date.now()+ms;let value;do{value=await fn();if(value)return value;await sleep(80);}while(Date.now()<end);throw Error(label+' timeout');}
function oracle(seconds,offset){const audio=seconds-offset;return {state:audio<0?'before_audio':audio>=DURATION?'after_audio':'within_audio',target:Math.max(0,Math.min(DURATION,audio))};}
function outside(value,a,b){return Math.max(Math.min(a,b)-value,value-Math.max(a,b),0);}
function validatePlan(status,item,token){
    assert.equal(status.sessionToken,token);assert.equal(status.filename,item.filename);assert.equal(status.transportError,null);
    const v=status.versionedAudio,p=v?.plans?.saved;
    assert.ok(v?.sessionToken===token&&v.phase==='ready'&&v.audio?.status==='delivery_ready'&&v.saved?.status==='available');
    assert.equal(v.audio.filename,item.choice);assert.equal(v.saved.sync.calibration.offsetNs,String(Math.round(item.offset*1e9)));
    assert.equal(v.saved.sync.calibration.rateCorrectionPpb,0);assert.equal(v.playbackRestriction,null);
    assert.ok(p&&p.sessionToken===token&&p.url==='/api/replay/audio/'+token);
    const expected=oracle(status.snapshot.elapsedSeconds,item.offset);
    assert.equal(p.state,expected.state);assert.ok(Math.abs(p.targetSeconds-expected.target)<=1/RATE,'backend target differs from independent offset oracle');
    assert.ok(Math.abs(p.durationSeconds-DURATION)<=1/RATE);assert.equal(p.playbackRate,status.playbackSpeed);
    assert.equal(p.shouldPlay,status.playbackState==='playing'&&expected.state==='within_audio');return p;
}
// A new document is used for the test. Install after load, before the first
// recording load. The production controller creates detached audio elements;
// document.querySelector cannot find them. Do not override play/pause, clocks,
// seek events, requests, the decoder, or the synchronization controller.
function observeMedia(){
    const original=document.createElement,media=[];
    document.createElement=function(...args){const el=Reflect.apply(original,this,args);if(el.localName==='audio')media.push(el);return el;};
    window.__s3ObservedAudio=()=>media[media.length-1]??null;
    window.__s3TransportObservation=()=>{
        const e=media[media.length-1];
        return {created:media.length,oldReleased:media.slice(0,-1).every(x=>x.paused&&!x.hasAttribute('src')),
            hidden:document.hidden,loading:!!document.querySelector('#s3-replay-loading[open]'),
            media:e?{src:e.getAttribute('src'),currentTime:e.currentTime,duration:Number.isFinite(e.duration)?e.duration:null,
                paused:e.paused,seeking:e.seeking,readyState:e.readyState,rate:e.playbackRate,error:e.error?.code??null}:null,
            caption:document.querySelector('.offline-sync-caption')?.textContent??''};
    };
}
// Compact transport buttons have SVG content, not visible text. Match the
// exact accessible label used by offlineIcon; retain text for Load recording.
function findReplayButton(scope,label){
    const name=label==='Restart'?'Return to the start and pause':label;
    const buttons=[...document.querySelectorAll(scope+' button')];
    const matches=buttons.filter(b=>(b.getAttribute('aria-label')||b.textContent.trim())===name);
    if(matches.length>1)throw Error('Ambiguous replay control: '+label);
    return matches[0]??null;
}
async function electronMain(config){
    const {app,BrowserWindow}=require('electron');
    if(config.samples===true)sampleProfile();
    const runtime={platform:process.platform,electron:process.versions.electron,chrome:process.versions.chrome};
    assert.deepEqual(runtime,RUNTIME,'actual runtime must match the server qualification');
    assert.equal(config.url,BASE);assert.ok(path.isAbsolute(config.profile)&&path.isAbsolute(config.resultFile));
    app.setPath('userData',config.profile);
    let win,code=1;
    try{
        await app.whenReady();
        win=new BrowserWindow({show:true,width:1500,height:900,backgroundColor:'#111722',autoHideMenuBar:true,
            webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true}});
        win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
        win.webContents.on('will-navigate',e=>e.preventDefault());win.webContents.on('render-process-gone',()=>app.exit(1));
        win.on('closed',()=>{if(code!==0)app.exit(1);});
        // Suppress diagnostic audio at the output, without pausing or changing
        // the media element's rate. No autoplay-policy override.
        win.webContents.setAudioMuted(true);
        const evaluate=(js,gesture=false)=>deadline(win.webContents.executeJavaScript(js,gesture),'renderer evaluation',15000);
        const get=async()=>{const r=await fetch(BASE+'/api/replay/status',{signal:AbortSignal.timeout(10000)});assert.equal(r.status,200);return r.json();};
        await win.loadURL(BASE);await evaluate('('+observeMedia.toString()+')()');
        const read=()=>evaluate('window.__s3TransportObservation()');
        // Exercise the actual button/range/select handlers. executeJavaScript's
        // userGesture flag supplies activation for the diagnostic interaction.
        const buttonExpression=(label,scope)=>`(${findReplayButton.toString()})(${JSON.stringify(scope)},${JSON.stringify(label)})`;
        const click=async(label,scope='#s3-offline-toolbar')=>evaluate(`(()=>{const b=${buttonExpression(label,scope)};if(!b||b.disabled)throw Error('Unavailable button: '+${JSON.stringify(label)});b.click();return true;})()`,true);
        const change=async(selector,value,events)=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e||e.disabled)throw Error('Unavailable control: '+${JSON.stringify(selector)});e.value=${JSON.stringify(String(value))};if(Number.isFinite(Number(${JSON.stringify(String(value))}))&&Math.abs(Number(e.value)-Number(${JSON.stringify(String(value))}))>1e-7)throw Error('Control value clamped');for(const name of ${JSON.stringify(events)})e.dispatchEvent(new Event(name,{bubbles:true}));return true;})()`,true);
        const waitControl=async(label,scope='#s3-offline-toolbar')=>{
            try{return await until(label+' enabled',()=>evaluate(`(()=>{const b=${buttonExpression(label,scope)};return !!b&&!b.disabled&&!document.querySelector('#s3-replay-loading[open]');})()`));}
            catch(error){console.error('Transport controls:',await evaluate(`[...document.querySelectorAll(${JSON.stringify(scope+' button')})].map(b=>({label:b.getAttribute('aria-label'),text:b.textContent.trim(),disabled:b.disabled,icon:b.dataset.icon??null}))`));throw error;}
        };
        const waitMedia=async(item,token,predicate,label)=>{let last;try{return await until(item.choice+' '+label,async()=>{
            const s=await get(),o=await read();if(s.sessionToken!==token||s.versionedAudio?.phase!=='ready')return false;
            const p=validatePlan(s,item,token),m=o.media;last={state:s.playbackState,elapsed:s.snapshot.elapsedSeconds,plan:p,observation:o};
            if(m?.error)throw Error('media error '+m.error+' '+o.caption);
            if(o.hidden||o.loading||!m||m.src!==p.url||m.readyState<1||m.seeking)return false;
            assert.ok(o.oldReleased,'prior audio element still owns a source');
            assert.ok(Number.isFinite(m.duration)&&Math.abs(m.duration-DURATION)<=.05,'media duration mismatch');
            return predicate(s,p,m)?{s,p,m}:false;
        });}catch(error){console.error('Last observation for '+label+':',JSON.stringify(last??null));throw error;}};
        let lastToken=null,results=[];
        for(const item of config.items){
            console.log('[Electron] '+item.choice+' offset '+item.offset+' s');
            await waitControl('Load recording','#s3-offline-load-host');
            await change('select[aria-label="Local StageS3 recording"]',item.filename,[]);
            assert.equal(await evaluate(`document.getElementById('s3-versioned-audio-mode')===null`),true);
            await click('Load recording','#s3-offline-load-host');
            const loaded=await until('new replay epoch',async()=>{const s=await get();return s.filename===item.filename&&s.sessionToken!==lastToken&&s.versionedAudio?.phase==='ready'?s:false;});
            const token=loaded.sessionToken;lastToken=token;validatePlan(loaded,item,token);
            const result={filename:item.choice,offset:item.offset,pausedSeeks:[],speeds:[],boundaries:[]};
            const paused=()=>waitMedia(item,token,(s,p,m)=>s.playbackState==='paused'&&m.paused&&Math.abs(m.currentTime-p.targetSeconds)<=SEEK_LIMIT,'paused synchronization');
            const seek=async(seconds)=>{
                await change('input[aria-label="Replay position"]',seconds,['input','change']);
                const v=await waitMedia(item,token,(s,p,m)=>s.playbackState==='paused'&&Math.abs(s.snapshot.elapsedSeconds-seconds)<=1e-6&&m.paused&&Math.abs(m.currentTime-oracle(seconds,item.offset).target)<=SEEK_LIMIT,'seek '+seconds);
                await waitControl('Play');
                result.pausedSeeks.push({telemetrySeconds:seconds,mediaSeconds:v.m.currentTime,errorMs:1000*(v.m.currentTime-oracle(seconds,item.offset).target)});return v;
            };
            const speed=async(rate)=>{
                await change('select[aria-label="Replay playback speed"]',rate,['change']);
                await until('speed '+rate,async()=>{const s=await get();return s.sessionToken===token&&s.playbackSpeed===rate&&s.playbackState==='paused';});await waitControl('Play');
            };
            await paused();await waitControl('Play');
            for(const seconds of [0,8.125,20.731,4.375,TELEMETRY_SECONDS-4])await seek(seconds);
            await speed(1);
            // Play after the audio ends but while telemetry still has time.
            await click('Play');await waitMedia(item,token,(s,p,m)=>s.playbackState==='playing'&&p.state==='after_audio'&&m.paused,'after-audio silence');
            result.boundaries.push('after_audio');await waitControl('Pause');await click('Pause');await paused();await waitControl('Play');
            if(item.offset>0){
                await seek(0);await click('Play');
                await waitMedia(item,token,(s,p,m)=>s.playbackState==='playing'&&p.state==='before_audio'&&m.paused,'before-audio silence');
                result.boundaries.push('before_audio');
                await waitMedia(item,token,(s,p,m)=>s.playbackState==='playing'&&p.state==='within_audio'&&!m.paused&&m.readyState>=3,'crossing audio start');
                result.boundaries.push('crossed_start');await waitControl('Pause');await click('Pause');await paused();await waitControl('Play');
            }
            for(const rate of SPEEDS){
                await speed(rate);await seek(8);await click('Play');
                await waitMedia(item,token,(s,p,m)=>s.playbackState==='playing'&&p.shouldPlay&&!m.paused&&m.readyState>=3,'play '+rate);
                await sleep(450);
                let first=null,last=null,worst=0,count=0;
                const start=Date.now();
                while(Date.now()-start<1500){
                    const a=await get(),o=await read(),b=await get(),m=o.media;
                    const p=validatePlan(a,item,token),q=validatePlan(b,item,token);
                    assert.ok(a.playbackState==='playing'&&b.playbackState==='playing'&&a.playbackSpeed===rate&&b.playbackSpeed===rate&&p.shouldPlay&&q.shouldPlay);
                    assert.ok(m&&m.src===p.url&&!m.paused&&!m.error&&!o.hidden,'active media unavailable: '+o.caption);
                    // A seek-in-flight is not a settled position measurement.
                    if(!m.seeking&&m.readyState>=3){
                        assert.ok(Math.abs(m.rate-rate)<=rate*.03001,'unexpected correction rate');
                        const error=outside(m.currentTime,p.targetSeconds,q.targetSeconds);worst=Math.max(worst,error);
                        const row={media:m.currentTime,telemetry:(a.snapshot.elapsedSeconds+b.snapshot.elapsedSeconds)/2};
                        first??=row;last=row;count++;
                    }
                    await sleep(125);
                }
                assert.ok(count>=5&&first&&last,'too few settled playback observations');
                const delta=last.media-first.media,telemetryDelta=last.telemetry-first.telemetry;
                const deltaError=Math.abs(delta-telemetryDelta);
                assert.ok(telemetryDelta>rate*.5&&delta>0&&worst<=PLAY_LIMIT&&deltaError<=PLAY_LIMIT,`running synchronization ${rate}x: worst=${worst}, deltaError=${deltaError}`);
                const row={rate,count,worstMs:worst*1000,deltaErrorMs:deltaError*1000};result.speeds.push(row);console.log('[Electron] '+item.choice+' '+rate+'x '+JSON.stringify(row)+' PASS');
                await waitControl('Pause');await click('Pause');const p=await paused();await sleep(300);const still=await paused();
                assert.ok(Math.abs(still.m.currentTime-p.m.currentTime)<=SEEK_LIMIT,'media advanced while paused');await waitControl('Play');
                await click('Play');await waitMedia(item,token,(s,p,m)=>s.playbackState==='playing'&&p.shouldPlay&&!m.paused,'resume');
                await waitControl('Pause');await click('Pause');await paused();await waitControl('Play');
            }
            if(config.samples===true){
                const {runDecodedChecks}=require('./s3-electron-replay-sample-probe.cjs');
                result.decoded=await runDecodedChecks({evaluate,get,read,validate:s=>validatePlan(s,item,token),
                    waitPlaying:()=>waitMedia(item,token,(s,p,m)=>s.playbackState==='playing'&&p.shouldPlay&&!m.paused&&m.readyState>=3,'PCM playback'),
                    seek,speed,click,waitControl,paused,item,frames:FRAMES});
            }
            await speed(1);await waitControl('Restart');await click('Restart');
            await waitMedia(item,token,(s,p,m)=>s.playbackState==='paused'&&s.snapshot.elapsedSeconds===0&&m.paused&&Math.abs(m.currentTime-p.targetSeconds)<=SEEK_LIMIT,'restart');
            console.log('[Electron] '+item.choice+' paused seeks, playback boundaries, pause/resume and restart: PASS');results.push(result);
        }
        fs.writeFileSync(config.resultFile,JSON.stringify({runtime,results}),{flag:'wx'});code=0;
    }catch(error){console.error('R6G2A Electron FAILED:',error);if(win&&!win.isDestroyed())try{console.error(await win.webContents.executeJavaScript('window.__s3TransportObservation?.()'));}catch{}}
    finally{if(win&&!win.isDestroyed())win.destroy();app.exit(code);}
}
async function main(args){
    if(args.length===1&&args[0]==='--self-test'){
        assert.equal(oracle(0,1.25).state,'before_audio');assert.equal(oracle(1.25,1.25).state,'within_audio');
        assert.equal(oracle(0,-1.25).target,1.25);assert.equal(oracle(32,-1.25).state,'after_audio');
        assert.equal(outside(2,1,3),0);assert.equal(outside(4,3,1),1);
        const item={filename:'fixture.jsonl',choice:'Mix.wav',offset:1.25};
        const token=7,p={sessionToken:token,url:'/api/replay/audio/7',state:'within_audio',targetSeconds:6.75,durationSeconds:DURATION,playbackRate:1,shouldPlay:true};
        const status={sessionToken:token,filename:item.filename,transportError:null,playbackState:'playing',playbackSpeed:1,snapshot:{elapsedSeconds:8},
            versionedAudio:{sessionToken:token,phase:'ready',audio:{status:'delivery_ready',filename:item.choice},saved:{status:'available',sync:{calibration:{offsetNs:'1250000000',rateCorrectionPpb:0}}},playbackRestriction:null,plans:{saved:p}}};
        assert.equal(validatePlan(status,item,token),p);assert.throws(()=>validatePlan(status,item,8));
        assert.throws(()=>validatePlan({...status,snapshot:{elapsedSeconds:9}},item,token),/oracle/);
        const doc={hidden:false,createElement(name){return {localName:name,paused:true,hasAttribute:()=>false,getAttribute:()=>null,currentTime:0,duration:NaN,seeking:false,readyState:0,playbackRate:1};},querySelector:()=>null};
        const win={};require('node:vm').runInNewContext('('+observeMedia.toString()+')()',{document:doc,window:win});
        doc.createElement('div');assert.equal(win.__s3TransportObservation().created,0);
        const first=doc.createElement('audio');doc.createElement('audio');assert.equal(win.__s3TransportObservation().created,2);assert.equal(win.__s3TransportObservation().oldReleased,true);
        first.paused=false;assert.equal(win.__s3TransportObservation().oldReleased,false);
        const button=(label,text='',disabled=false)=>({textContent:text,disabled,getAttribute:k=>k==='aria-label'?label:null});
        const play=button('Play'),restart=button('Return to the start and pause'),load=button(null,'Load recording');
        const buttons=[play,restart];
        const find=require('node:vm').runInNewContext('('+findReplayButton.toString()+')',{document:{querySelectorAll:s=>{if(s==='#s3-offline-load-host button')return [load];assert.equal(s,'#s3-offline-toolbar button');return buttons;}}});
        assert.equal(find('#s3-offline-toolbar','Play'),play);
        assert.equal(find('#s3-offline-toolbar','Restart'),restart);
        assert.equal(find('#s3-offline-load-host','Load recording'),load);
        assert.equal(find('#s3-offline-toolbar','Load recording'),null);
        assert.equal(find('#s3-offline-toolbar','Pause'),null);
        const pause=button('Pause','',true);buttons[0]=pause;
        assert.equal(find('#s3-offline-toolbar','Pause'),pause);assert.equal(pause.disabled,true);
        buttons.push(button('Pause'));assert.throws(()=>find('#s3-offline-toolbar','Pause'),/Ambiguous/);
        console.log('R6G2A compact SVG transport accessible labels, text fallback, disabled and ambiguous controls: PASS');
        console.log('R6G2A timing oracle, interval distance, stale token refusal and media observer controls: PASS');return;
    }
    const samples=args[0]==='--samples';if(samples){args=args.slice(1);sampleProfile();}
    const directory=args[1];assert.ok(process.platform==='win32'&&args.length===2&&args[0]==='--probe'&&path.isAbsolute(directory),'Windows: [--samples] --probe <absolute decoder directory> required');
    const {fixture,runChild}=require('./s3-browser-audio-timing.cjs');
    const executable=require('electron');assert.ok(typeof executable==='string'&&fs.statSync(executable).isFile(),'Electron unavailable');
    const backend=path.resolve(__dirname,'..'),script=path.join(backend,'dist','research','s3','s3-dashboard-offline-replay-server.js');
    const {resolveS3DecoderPaths}=require('../dist/research/s3/s3-audio-decoder-runtime.js');const pair=resolveS3DecoderPaths(directory);
    const work=fs.mkdtempSync(path.join(os.tmpdir(),'s3-electron-transport-')),root=path.join(work,'recordings');fs.mkdirSync(root);
    const env={...process.env};for(const k of Object.keys(env))if(['FFREPORT','S3_DESKTOP_RECORDING_ROOT','S3_DESKTOP_LIBRARY_SETTINGS','S3_DESKTOP_REPLAY_RUNTIME','ELECTRON_RUN_AS_NODE'].includes(k.toUpperCase()))delete env[k];
    env.S3_DESKTOP_RECORDING_ROOT=root;env.S3_DESKTOP_REPLAY_RUNTIME=JSON.stringify(RUNTIME);
    const {b:pcm}=fixture({rate:RATE,frames:FRAMES});
    const rows=[{kind:'recordingStarted',format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
        {kind:'connected',deviceToken:'test',bootstrapSnapshot:true,localElapsedNs:'0'},
        {kind:'stateMap',deviceToken:'test',path:'/Mixer/CH1faderPosition',raw:{value:1.27},localElapsedNs:'500000000'},
        {kind:'beatInfo',deviceToken:'test',deck:'A',beat:1,bpm:120,samplesRaw:48000,verifiedLive:true,localElapsedNs:'1000000000'},
        {kind:'finished',recordsBeforeFinish:4,localElapsedNs:String(TELEMETRY_SECONDS*1e9)}];
    const telemetry=rows.map(r=>JSON.stringify({generation:1,...r})).join('\n')+'\n';
    const items=[],originals=new Map();let child,exited,log='',ready=false,partial='';
    const hash=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    try{
        for(const [suffix,choice,offset] of [['ab0001','Mix.wav',1.25],['ab0002','Mix.flac',-1.25]]){
            const name='StageS3-2001-02-03T04-05-06-007Z-'+suffix,dir=path.join(root,name),filename=name+'.jsonl',recording=path.join(dir,filename),audio=path.join(dir,choice);
            fs.mkdirSync(dir);fs.writeFileSync(recording,telemetry);
            if(choice.endsWith('.wav'))fs.writeFileSync(audio,pcm);else{const input=path.join(work,'source.wav');fs.writeFileSync(input,pcm);execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-i',input,'-c:a','flac',audio],{env,cwd:path.dirname(pair.ffmpeg),windowsHide:true,timeout:60000,maxBuffer:1024*1024});fs.unlinkSync(input);}
            items.push({filename,choice,offset});originals.set(recording,hash(recording));originals.set(audio,hash(audio));
        }
        child=spawn(process.execPath,[script,'--desktop','--replay-decoder-probe',directory],{cwd:backend,env,stdio:['pipe','pipe','pipe'],shell:false,windowsHide:true});
        child.stdin.on('error',()=>{});let error;child.on('error',e=>{error=e;});exited=new Promise(resolve=>child.once('close',(code,signal)=>resolve({code,signal,error})));
        child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');child.stdout.on('data',chunk=>{log=(log+chunk).slice(-64000);const lines=(partial+chunk).split(/\r?\n/);partial=lines.pop().slice(-4096);if(lines.some(l=>l.trim()===MARKER))ready=true;});child.stderr.on('data',chunk=>{log=(log+chunk).slice(-64000);});
        await until('owned server startup',()=>{if(error||child.exitCode!==null||child.signalCode!==null)throw Error('server exited before readiness');return ready;});
        const get=async()=>{const r=await fetch(BASE+'/api/replay/status',{signal:AbortSignal.timeout(10000)});assert.equal(r.status,200);return r.json();};
        const post=async(route,body)=>{const r=await fetch(BASE+'/api/replay/'+route,{method:'POST',headers:{'Content-Type':'application/json',Origin:BASE,'X-S3-Replay-Control':'1'},body:JSON.stringify(body),signal:AbortSignal.timeout(120000)});const text=await r.text();assert.equal(r.status,200,route+': '+text.slice(0,2000));return JSON.parse(text);};
        for(const item of items){
            const s=await post('load',{filename:item.filename,audioMode:'versioned',audioChoice:item.choice}),token=s.sessionToken;
            await until('fixture audio preparation',async()=>{const v=await get();assert.equal(v.sessionToken,token);if(v.versionedAudio.phase!=='ready')return false;assert.equal(v.versionedAudio.audio.status,'delivery_ready');return true;});
            const p=(await post('versioned/begin',{sessionToken:token,offsetSeconds:String(item.offset)})).result;
            await post('versioned/save',{sessionToken:token,revision:p.revision});validatePlan(await get(),item,token);
        }
        const appDir=path.join(work,'app'),profile=path.join(work,'profile'),resultFile=path.join(work,'result.json');fs.mkdirSync(appDir);fs.mkdirSync(profile);
        const config={url:BASE,profile,resultFile,items,samples};
        fs.writeFileSync(path.join(appDir,'package.json'),JSON.stringify({name:'s3-electron-transport-diagnostic',version:'1.0.0',main:'main.cjs'}));
        fs.writeFileSync(path.join(appDir,'main.cjs'),`require(${JSON.stringify(__filename)}).electronMain(${JSON.stringify(config)}).catch(e=>{console.error(e);require('electron').app.exit(1);});\n`);
        await runChild(executable,[appDir],undefined,samples?420000:300000);
        const st=fs.statSync(resultFile);assert.ok(st.isFile()&&st.size>0&&st.size<65536);const report=JSON.parse(fs.readFileSync(resultFile,'utf8'));
        assert.deepEqual(report.runtime,RUNTIME);assert.equal(report.results.length,items.length);
        for(const [i,r] of report.results.entries()){assert.equal(r.filename,items[i].choice);assert.deepEqual(r.speeds.map(x=>x.rate),SPEEDS);assert.ok(r.pausedSeeks.length>=10);assert.ok(r.boundaries.includes('after_audio'));if(samples){assert.equal(r.decoded.samples.length,10);assert.equal(r.decoded.seekSamples.length,3);assert.ok(r.decoded.wallSeconds>=90);}}
        for(const [file,original] of originals)assert.equal(hash(file),original,'original fixture changed');
        console.log(JSON.stringify(report,null,2));console.log('R6G2A actual Electron dashboard transport and media-position measurements: PASS');
        if(samples)console.log('R6G2B decoded PCM and sustained dashboard synchronization: PASS');
    }catch(e){console.error(log);throw e;}
    finally{
        if(child&&exited){if(child.exitCode===null&&child.signalCode===null)child.stdin.end('quit\n');const result=await deadline(exited,'graceful server shutdown');assert.equal(result.code,0,JSON.stringify(result));assert.match(log,/F9C9B offline dashboard shutdown complete\./);}
        fs.rmSync(work,{recursive:true,force:true,maxRetries:5,retryDelay:200});
    }
    console.log('R6G2A original preservation, graceful shutdown and fixture cleanup: PASS (hardware NONE)');
}
module.exports={electronMain};
if(!process.versions.electron&&require.main===module)main(process.argv.slice(2)).catch(error=>{console.error('R6G2A CHECKPOINT FAILED:',error);process.exitCode=1;});
