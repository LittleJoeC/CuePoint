'use strict';
// BUG-02: actual live dashboard assets in installed Electron, loopback-only
// fixture HTTP server. No StageLinQ connection, recording, or Engine database.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const http = require('node:http');
const root = path.resolve(__dirname, '..');
const ids = ['A','B','C','D'];
const sleep = ms => new Promise(resolve => setTimeout(resolve,ms));
async function until(label,fn) {
    const end = Date.now()+15000;
    let last;
    while(Date.now()<end){last=await fn();if(last)return last;await sleep(70);}
    throw Error(label+' timed out');
}
function observe(){
    const box = e => {const r=e.getBoundingClientRect();return [r.x,r.y,r.width,r.height];};
    return [...document.querySelectorAll('.deck')].map(card=>{
        const q=s=>card.querySelector(s),timeline=q('.f9c2c-timeline'),cover=q('.f9b8-cover'),img=cover.querySelector('img');
        const markers=[...timeline.querySelectorAll('.f9c2c-marker')],head=timeline.querySelector('.f9c2d-playhead');
        const prior=window.__bug02Nodes?.get(card.dataset.deck);
        return {deck:card.dataset.deck,title:q('.f9b8-title').textContent,artist:q('.f9b8-artist').textContent,
            clock:q('[data-field="status"]').textContent,position:q('[data-field="position"]').textContent,
            beat:q('[data-field="beat"]').textContent,bpm:q('[data-field="bpm"]').textContent,
            image:img?.getAttribute('src')??null,imageReady:!!img&&img.complete&&img.naturalWidth>0,
            timelineHidden:timeline.hidden,markers:markers.length,headVisible:!!head&&!head.hidden&&getComputedStyle(head).display!=='none',
            current:q('.f9c2d-scale-now').textContent,overlap:!!q('.pad-cell[data-overlap="true"]'),
            active:!!q('.pad-cell[data-active="true"],.pad-cell[data-trigger="true"]'),saved:!!q('.pad-cell[data-saved="true"]'),
            bank:q('.pad-tab[aria-pressed="true"]')?.textContent??null,
            rect:box(card),timelineRect:box(timeline),coverRect:box(cover),
            sameImage:!!prior&&prior.img===img,sameMarkers:!!prior&&prior.markers.length===markers.length&&prior.markers.every((e,i)=>e===markers[i])};
    });
}
async function probe(base,profile,reportFile){
    const {app,BrowserWindow}=require('electron');
    const traceFile=path.join(path.dirname(reportFile),'startup.log');
    const trace=message=>{fs.appendFileSync(traceFile,new Date().toISOString()+' '+message+'\n');console.log(message);};
    trace('BUG-02 diagnostic main entered (Electron '+process.versions.electron+', Chrome '+process.versions.chrome+')');
    app.setPath('userData',profile);let win;let code=1;
    try{
        trace('Waiting for Electron ready');await app.whenReady();trace('Electron ready; opening fixture window');win=new BrowserWindow({show:true,width:1500,height:900,autoHideMenuBar:true,
            webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
        win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
        win.webContents.on('render-process-gone',(_event,details)=>{trace('Renderer terminated: '+JSON.stringify(details));app.exit(1);});
        win.webContents.on('did-fail-load',(_event,code,description,url,isMainFrame)=>{if(isMainFrame)trace('Page load failure: '+code+' '+description+' '+url);});
        const evaluate=source=>win.webContents.executeJavaScript(source);
        const read=()=>evaluate('('+observe.toString()+')()');
        const phase=async name=>{const response=await fetch(base+'/__fixture?phase='+name);assert.equal(response.status,200);};
        const check=async(label,predicate)=>{
            let last=null;trace('Checking: '+label);
            try{return await until(label,async()=>{last=await read();return last.length===4&&predicate(last)?last:false;});}
            catch(error){trace('Last observation: '+JSON.stringify(last));throw error;}
        };
        await win.loadURL(base);trace('Fixture page loaded');
        await check('initial four-deck presentation',r=>r.every(x=>x.imageReady&&x.markers===2&&x.headVisible&&x.saved&&x.clock==='fresh'));
        // Allow the recorder and startup presentation to finish mounting.
        await sleep(650);
        await evaluate(`document.querySelector('[data-deck="B"] .pad-tab:nth-child(2)').click();`);
        const initial=await check('manual loop selection',r=>r.find(x=>x.deck==='B').bank==='LOOP');
        await evaluate(`window.__bug02Nodes=new Map([...document.querySelectorAll('.deck')].map(c=>[c.dataset.deck,{img:c.querySelector('.f9b8-cover img'),markers:[...c.querySelectorAll('.f9c2c-marker')]}]));`);
        const geometry=(a,b)=>{for(const k of ['rect','timelineRect','coverRect'])for(let i=0;i<4;i++)assert.ok(Math.abs(a[k][i]-b[k][i])<1,`${a.deck} ${k} changed: ${a[k]} -> ${b[k]}`);};
        await phase('loss');const lost=await check('all-deck timing loss',r=>r.every(x=>x.clock==='unavailable'&&!x.headVisible&&x.current==='SOURCE —'));
        for(const x of lost){const a=initial.find(y=>y.deck===x.deck);geometry(a,x);assert.equal(x.title,a.title);assert.equal(x.artist,a.artist);assert.equal(x.image,a.image);assert.ok(x.sameImage&&x.sameMarkers&&x.saved&&!x.overlap&&!x.active&&!x.timelineHidden);assert.equal(x.position,'--:--.---');assert.equal(x.beat,'—');assert.equal(x.bpm,'—');assert.equal(x.bank,a.bank);}
        await phase('reacquired');const restored=await check('valid timing restored',r=>r.every(x=>x.clock==='fresh'&&x.headVisible&&x.current!==initial.find(y=>y.deck===x.deck).current));
        for(const x of restored){geometry(initial.find(y=>y.deck===x.deck),x);assert.ok(x.sameImage&&x.sameMarkers);}
        console.log('BUG-02 real Electron geometry, static node reuse, saved pads and clock reacquisition: PASS');
        await phase('replace');await check('replace A during clock loss',r=>r.find(x=>x.deck==='A').title==='Replacement'&&r.every(x=>!x.headVisible));
        await evaluate(`{const old=window.__bug02Nodes.get('A').img;if(old.onerror)old.onerror();}`);
        const replacement=await check('stale image callback refusal',r=>r.find(x=>x.deck==='A').imageReady);
        assert.ok(!replacement.find(x=>x.deck==='A').sameImage);assert.ok(replacement.filter(x=>x.deck!=='A').every(x=>x.sameImage&&x.sameMarkers));
        await phase('unload');await check('unload B during clock loss',r=>{const b=r.find(x=>x.deck==='B');return b.title==='No track available'&&!b.image&&b.timelineHidden&&!b.saved;});
        await phase('catalog');await check('library invalidation',r=>r.every(x=>!x.image&&x.timelineHidden&&!x.saved));
        await phase('disconnect');await check('source termination',r=>r.every(x=>x.title==='No track available'&&!x.image&&x.timelineHidden&&!x.headVisible));
        await phase('reset');await check('new fixture session',r=>r.every(x=>x.imageReady&&x.headVisible));
        await phase('httpFailure');await check('failed state read invalidates display',r=>r.every(x=>x.title==='No track available'&&!x.image&&!x.headVisible&&!x.saved&&x.clock==='unavailable'));
        console.log('BUG-02 replacement/unload, stale artwork callback, library/session/HTTP invalidation: PASS');
        fs.writeFileSync(reportFile,JSON.stringify({passed:true,electron:process.versions.electron,chrome:process.versions.chrome}),{flag:'wx'});trace('All renderer assertions passed');code=0;
    }catch(error){trace('BUG-02 Electron probe failed: '+String(error.stack??error));}finally{if(win&&!win.isDestroyed())win.destroy();app.exit(code);}
}
async function main(){
    process.chdir(root);
    const {browserFiles}=require('../dist/research/s3/s3-dashboard-live-artwork-server.js');
    const {StageS3LiveTrackLoadIdentity,projectS3LivePresentation}=require('../dist/research/s3/s3-live-track-load-identity.js');
    const {projectS3SdDisplayPads}=require('../dist/research/s3/s3-dashboard-sd-display-projection.js');
    const assets=browserFiles(),device='11111111-1111-4111-8111-111111111111';
    let token=7,ns=0n,tracker,phase='fresh';
    const event=(kind,fields)=>tracker.observe(token,kind,fields,ns+=1_000_000n);
    const state=(deck,field,raw)=>event('stateMap',{deviceToken:device,path:`/Engine/Deck${ids.indexOf(deck)+1}/Track/${field}`,raw});
    const load=(deck,title)=>{const key=`net://${device}/Fixture Library/Engine Library/Music/${title}.flac`;state(deck,'TrackNetworkPath',{string:key});state(deck,'SongLoaded',{state:false});state(deck,'SampleRate',{value:48000});state(deck,'SongLoaded',{state:true});event('trackLoaded',{deck:'1'+deck,networkPath:key});};
    const reset=()=>{tracker=new StageS3LiveTrackLoadIdentity(device,token,true);event('connected',{deviceToken:device});ids.forEach(d=>load(d,'Track '+d));};reset();
    const change=p=>{if(p==='replace')load('A','Replacement');if(p==='unload')state('B','SongLoaded',{state:false});if(p==='disconnect')tracker.close();if(p==='reset'){token++;reset();}phase=p;};
    const fixture=(id)=>{const key=id.networkPath,title=key.split('/').pop().replace(/\.flac$/,'');
        const image=createHash('sha256').update(`${token}:${id.deck}:${id.loadRevision}:${key}`).digest('hex').slice(0,32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/,'$1-$2-$3-$4-$5');
        return {display:{title,artist:'Fixture Artist',album:null,sourceName:'Fixture Library',metadataStatus:'verified_sd_row',artworkUrl:'/api/library-artwork/'+image,timingAuthorized:false},
            entry:{metadata:{sdTrackId:1,networkPath:key,title,artist:'Fixture Artist',album:null,performanceStatus:'unique',hasTrackData:true,hasQuickCues:true,hasLoops:true,provenance:'SD_IMAGE_DISPLAY_ONLY'},
                pads:{provenance:'SD_IMAGE_DISPLAY_ONLY',timingStatus:'available',timingReason:null,timing:{sampleRate:48000,sampleCount:4800000,durationSeconds:100},
                    cues:{status:'available',reason:null,slots:[{slot:1,state:'saved',label:'Cue',seconds:10,sampleOffset:480000,colorHex:'#22aaee',alpha:255}]},
                    loops:{status:'available',reason:null,slots:[{slot:1,state:'saved',label:'Loop',startSeconds:8,endSeconds:12,startSamples:384000,endSamples:576000,colorHex:'#22bb88',alpha:255}]}}}};};
    const snapshot=()=>{const fresh=['fresh','reacquired','reset'].includes(phase),ready=phase!=='disconnect',catalog=phase!=='catalog';return {mode:'live',sourceStatus:ready?'ready':'disconnected',sessionToken:token,displayCatalogStatus:catalog?'ready':'failed',crossfaderPosition:fresh?.5:null,
        decks:ids.map(deck=>{const id=ready?tracker.readPresentation(deck):null,raw={deck,trackKey:fresh?id?.networkPath??null:null,clockStatus:fresh?'fresh':'unavailable',positionSeconds:fresh?(phase==='reacquired'?11:10):null,ageMs:fresh?1:null,beat:fresh?21:null,bpm:fresh?120:null,faderPosition:fresh?.5:null};
            const view=projectS3LivePresentation(raw,id,token,ns+10_000_000n),data=id&&catalog?fixture(id):null;return {...view,display:data?.display??null,padBanks:data?projectS3SdDisplayPads(view,data.entry,true):null,padEvent:null,timingEvidence:null};})};};
    // A tiny valid PNG; no access to real user artwork.
    const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGPUCKhgYGBgYmBgYGBgAAALGgD0KRPd0QAAAABJRU5ErkJggg==','base64');
    const server=http.createServer((req,res)=>{const url=new URL(req.url,'http://127.0.0.1');const send=(status,type,body)=>{res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store'});res.end(body);};
        if(url.pathname==='/__fixture'){const p=url.searchParams.get('phase');if(!['loss','reacquired','replace','unload','catalog','disconnect','reset','httpFailure'].includes(p))return send(400,'text/plain','bad phase');change(p);return send(200,'text/plain','ok');}
        if(url.pathname==='/api/state')return phase==='httpFailure'?send(503,'text/plain','fixture failure'):send(200,'application/json',JSON.stringify(snapshot()));
        if(url.pathname==='/api/recording/status')return send(200,'application/json',JSON.stringify({state:'idle',sourceReady:true,elapsedSeconds:0,records:0,bytes:0,completion:'none',filename:null}));
        if(/^\/api\/library-artwork\/[a-f0-9-]{36}$/.test(url.pathname))return send(200,'image/png',png);
        const value={'/':assets.html,'/s3-dashboard.js':assets.originalJs,'/s3-dashboard-artwork.js':assets.artworkJs,'/s3-dashboard-recording.js':assets.recordingJs}[url.pathname];return typeof value==='string'?send(200,url.pathname==='/'?'text/html; charset=utf-8':'application/javascript; charset=utf-8',value):send(404,'text/plain','not found');});
    const work=fs.mkdtempSync(path.join(os.tmpdir(),'cuepoint-bug02-'));
    const profile=path.join(work,'profile'),appDir=path.join(work,'app'),reportFile=path.join(work,'result.json'),traceFile=path.join(work,'startup.log');
    let child,log='',completed=false;try{
        fs.mkdirSync(profile);fs.mkdirSync(appDir);
        await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});const base=`http://127.0.0.1:${server.address().port}`;
        // Match the repository's existing Windows Electron qualification launcher:
        // give Electron an explicit app directory rather than a bare .cjs path.
        fs.writeFileSync(path.join(appDir,'package.json'),JSON.stringify({name:'cuepoint-bug02-diagnostic',version:'1.0.0',main:'main.cjs'}));
        fs.writeFileSync(path.join(appDir,'main.cjs'),`require(${JSON.stringify(__filename)}).probe(${[base,profile,reportFile].map(value=>JSON.stringify(value)).join(',')}).catch(e=>{console.error(e);require('electron').app.exit(1);});\n`);
        const env={...process.env};for(const k of Object.keys(env))if(k.toUpperCase()==='ELECTRON_RUN_AS_NODE')delete env[k];
        const binary=require('electron');assert.ok(typeof binary==='string'&&fs.statSync(binary).isFile(),'Electron executable unavailable');
        child=spawn(binary,[appDir],{cwd:__dirname,env,stdio:['ignore','pipe','pipe'],shell:false,windowsHide:false});
        for(const stream of [child.stdout,child.stderr]){stream.setEncoding('utf8');stream.on('data',chunk=>{log=(log+chunk).slice(-64000);process.stdout.write(chunk);});}
        const exit=await new Promise((resolve,reject)=>{let timedOut=false;const timer=setTimeout(()=>{timedOut=true;child.kill();},180000);child.once('spawn',()=>console.log('BUG-02 Electron started (PID '+child.pid+')'));child.once('error',e=>{clearTimeout(timer);reject(e);});child.once('close',(code,signal)=>{clearTimeout(timer);resolve({code,signal,timedOut});});});
        assert.ok(!exit.timedOut,'Electron regression timed out');assert.equal(exit.code,0,'Electron subprocess exited: '+JSON.stringify(exit));
        assert.ok(fs.existsSync(reportFile),'Electron exited without a successful measurement report');
        const report=JSON.parse(fs.readFileSync(reportFile,'utf8'));assert.equal(report.passed,true);assert.ok(report.electron&&report.chrome,'Missing Electron runtime evidence');
        console.log('BUG-02 installed Electron presentation regression: PASS (hardware NONE)');completed=true;
    }catch(error){
        console.error('BUG-02 launcher failure:',error);console.error('Child output:',log||'(none)');
        console.error('Startup trace:',fs.existsSync(traceFile)?fs.readFileSync(traceFile,'utf8'):'(not reached: diagnostic main did not enter)');
        console.error('Diagnostic files retained at:',work);throw error;
    }finally{if(child&&child.exitCode===null&&child.signalCode===null)child.kill();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));if(completed)fs.rmSync(work,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
}
module.exports={probe};
if(!process.versions.electron&&require.main===module)main().catch(e=>{console.error(e);process.exitCode=1;});
