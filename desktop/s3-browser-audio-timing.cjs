'use strict';
// R6E3A: disposable browser diagnostic. Never grants production clock authority.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const {execFileSync,spawn}=require('node:child_process');
const RATE=44100,FRAMES=RATE*12+217,CAPTURE=2048;
const FIXTURES=[['Mix.wav',null],['Mix.flac',['-c:a','flac']],['CBR.mp3',['-c:a','libmp3lame','-b:a','320k']],['VBR.mp3',['-c:a','libmp3lame','-q:a','2']],['Tagless.mp3',['-c:a','libmp3lame','-b:a','192k','-write_xing','0']]];
const SEEKS=[.375,6.123,2.345,11.5,.731], REPEATS=3;
const SPEEDS=[.25,.5,1,2,4];
const DEFAULT_PROFILE=Object.freeze({rate:RATE,frames:FRAMES,fixtures:FIXTURES,seeks:SEEKS,repeats:REPEATS,qualification:false});
// Bounded synthetic qualification only. Preserve the original MP3 research run.
// Long-session runtime/resource acceptance remains a separate checkpoint.
function flacProfile(rate){
    assert.ok(rate===48000||rate===96000,'qualification sample rate must be 48000 or 96000');
    return Object.freeze({rate,frames:rate*120+217,fixtures:FIXTURES.slice(0,2),
        seeks:[.375,60.123,2.345,119.5,31.731,96.417,12.019],repeats:REPEATS,qualification:true});
}
// Nonperiodic deterministic stereo signal: repeated sine phases would make
// a displaced seek falsely appear correct. Use exact integer PCM as oracle.
function fixture(profile=DEFAULT_PROFILE){
    const {rate:RATE,frames:FRAMES}=profile;
    const b=Buffer.alloc(44+FRAMES*4),left=new Float32Array(FRAMES);
    b.write('RIFF',0);b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);
    b.writeUInt16LE(1,20);b.writeUInt16LE(2,22);b.writeUInt32LE(RATE,24);b.writeUInt32LE(RATE*4,28);
    b.writeUInt16LE(4,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(FRAMES*4,40);
    let seed=0x12345678,l=0,r=0;
    const noise=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/2147483648-1;};
    for(let i=0;i<FRAMES;i++){l=.45*l+.55*noise();r=.45*r+.55*noise();const a=Math.round(l*20000),c=Math.round(r*20000);b.writeInt16LE(a,44+i*4);b.writeInt16LE(c,46+i*4);left[i]=a/32768;}
    return {b,left};
}
// Verify FFmpeg's entire lossless decode against the original PCM, including
// both channels and arbitrary stream chunk boundaries. Reuse the original left
// reference in the browser; do not accumulate a second decoded recording.
function losslessVerifier(wav,frames){
    let seen=0,tail=Buffer.alloc(0);
    return {push(chunk){
        const data=tail.length?Buffer.concat([tail,chunk]):chunk;
        const end=data.length-data.length%4;
        for(let i=0;i<end;i+=4){
            assert.ok(seen<frames*2,'FLAC emitted too many samples');
            if(data.readFloatLE(i)!==wav.readInt16LE(44+seen*2)/32768)throw Error('FLAC PCM mismatch at sample '+seen);
            seen++;
        }
        tail=Buffer.from(data.subarray(end));
    },finish(){assert.equal(tail.length,0);assert.equal(seen,frames*2,'FLAC sample count mismatch');}};
}
const WORKLET=`class Capture extends AudioWorkletProcessor {
    constructor(){super();this.active=null;this.port.onmessage=e=>{
        if(e.data.kind==='arm'){this.active={id:e.data.id,buf:new Float32Array(${CAPTURE}),n:0};this.port.postMessage({kind:'armed',id:e.data.id});}else this.active=null;
    };}
    process(inputs){const a=this.active,x=inputs[0]?.[0];if(!a||!x)return true;
        for(let i=0;i<x.length;i++){
            // Skip leading zero-filled render quanta while the element is paused.
            if(a.n===0&&Math.abs(x[i])<1e-5)continue;
            a.buf[a.n++]=x[i];if(a.n===a.buf.length){this.active=null;this.port.postMessage({kind:'samples',id:a.id,buf:a.buf},[a.buf.buffer]);break;}
        }return true;
    }
}registerProcessor('timing-capture',Capture);`;
function locate(ref,samples,seconds,rate){
    const target=Math.round(seconds*rate),lo=Math.max(0,target-Math.round(.3*rate)),hi=Math.min(ref.length-samples.length,target+Math.round(.3*rate));
    const score=(p,stride)=>{let xy=0,xx=0,yy=0;for(let i=0;i<samples.length;i+=stride){const x=samples[i],y=ref[p+i];xy+=x*y;xx+=x*x;yy+=y*y;}return xx>0&&yy>0?xy/Math.sqrt(xx*yy):-1;};
    let best=-Infinity,at=-1;const scores=new Float64Array(Math.max(0,hi-lo+1));
    for(let p=lo;p<=hi;p++){const q=score(p,8);scores[p-lo]=q;if(q>best){best=q;at=p;}}
    if(at<0)throw Error('reference search empty');
    let full=-1,found=at;for(let p=Math.max(lo,at-8);p<=Math.min(hi,at+8);p++){const q=score(p,1);if(q>full){full=q;found=p;}}
    let alternate=-1;for(let p=lo;p<=hi;p++)if(Math.abs(p-found)>32)alternate=Math.max(alternate,scores[p-lo]);
    const errorMs=(found/rate-seconds)*1000;
    return {target:seconds,foundFrame:found,errorMs,correlation:full,alternate,pass:full>=.75&&full-alternate>=.15&&Math.abs(errorMs)<=25};
}
// Shared browser-side implementation; Electron and Chromium exercise this same code.
async function runBrowser(){
    const progress=text=>{document.getElementById('progress').textContent=text;console.log('[timing] '+text);};
    progress('Loading manifest…');
    const delay=ms=>new Promise(r=>setTimeout(r,ms));
    const timeout=(promise,label,ms=8000)=>{let timer;return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label+' timeout')),ms);})]).finally(()=>clearTimeout(timer));};
    const meta=await timeout(fetch('/manifest').then(r=>{if(!r.ok)throw Error('manifest request failed');return r.json();}),'manifest'),results=[];
    const event=(el,name)=>{let done,bad;return timeout(new Promise((resolve,reject)=>{
        done=()=>resolve();bad=()=>reject(Error('media error '+el.error?.code));
        el.addEventListener(name,done,{once:true});el.addEventListener('error',bad,{once:true});
    }),name).finally(()=>{el.removeEventListener(name,done);el.removeEventListener('error',bad);});};
    progress('Starting audio context…');
    const ctx=new AudioContext({sampleRate:meta.rate});
    try{
    if(ctx.sampleRate!==meta.rate)throw Error('unexpected AudioContext rate '+ctx.sampleRate);
    await timeout(ctx.audioWorklet.addModule('/capture.js'),'worklet');await timeout(ctx.resume(),'context resume');
    // Independently locate output content in the decoded oracle, +/-300 ms.
    // A weak/ambiguous correlation fails even if currentTime looks correct.
    for(const f of meta.files){
        progress(f.filename+': loading metadata and reference…');
        const el=document.createElement('audio');el.preload='auto';document.body.append(el);
        const input=ctx.createMediaElementSource(el),capture=new AudioWorkletNode(ctx,'timing-capture'),mute=ctx.createGain();
        mute.gain.value=0;input.connect(capture).connect(mute).connect(ctx.destination);
        let id=0;const pending=new Map();capture.port.onmessage=e=>{const key=e.data.kind+':'+e.data.id,fn=pending.get(key);if(fn){pending.delete(key);fn(e.data.buf);}};
        const message=(kind,n)=>timeout(new Promise(resolve=>pending.set(kind+':'+n,resolve)),kind);
        const grab=async(keepPlaying=false)=>{const n=++id;let succeeded=false;
            try{const armed=message('armed',n);capture.port.postMessage({kind:'arm',id:n});await armed;
                const samples=(await Promise.all([message('samples',n),timeout(el.play(),'play')]))[0];succeeded=true;return samples;
            }finally{if(!keepPlaying||!succeeded)el.pause();capture.port.postMessage({kind:'cancel'});pending.clear();}
        };
        const seek=async seconds=>{el.pause();if(Math.abs(el.currentTime-seconds)>1e-7){const p=event(el,'seeked');el.currentTime=seconds;await p;}if(el.seeking||Math.abs(el.currentTime-seconds)>.025)throw Error('reported seek not settled');await delay(80);};
        const result={filename:f.filename,expectedSeconds:f.seconds,durationSeconds:null,durationErrorMs:null,durationPass:false,seeks:[],speeds:[],error:null};
        try{
            const loaded=event(el,'loadedmetadata');el.src=f.url;await loaded;
            result.durationSeconds=el.duration;result.durationErrorMs=(el.duration-f.seconds)*1000;result.durationPass=Number.isFinite(el.duration)&&Math.abs(result.durationErrorMs)<=50;
            const response=await timeout(fetch(f.reference),'reference headers');if(!response.ok)throw Error('reference request failed');const ref=new Float32Array(await timeout(response.arrayBuffer(),'reference samples'));if(ref.length!==f.frames)throw Error('reference length mismatch');
            el.playbackRate=1;
            for(let repeat=1;repeat<=meta.repeats;repeat++)for(const seconds of meta.seeks){
                progress(`${f.filename}: seek ${seconds}s (repeat ${repeat}/${meta.repeats})`);
                await seek(seconds);const measured={repeat,...locate(ref,await grab(),seconds,meta.rate)};result.seeks.push(measured);
                console.log(`[timing] ${f.filename} seek ${seconds}s #${repeat}: ${measured.errorMs.toFixed(3)} ms, corr=${measured.correlation.toFixed(4)}, ${measured.pass?'PASS':'FAIL'}`);
            }
            // Start once, confirm decoded output, then measure progression
            // during continuous playback against actual monotonic wall time.
            // Still a smoke test, not a sample-accurate drift/rate proof.
            for(const rate of meta.speeds){let ok=false,delta=null,wallSeconds=null,err=null;
                progress(`${f.filename}: playback speed ${rate}x`);
                try{el.playbackRate=rate;await seek(3);await grab(true);const before=el.currentTime,start=performance.now();
                    await delay(650);wallSeconds=(performance.now()-start)/1000;delta=el.currentTime-before;
                    ok=el.playbackRate===rate&&wallSeconds>=.5&&wallSeconds<=2&&delta>0&&Math.abs(delta-rate*wallSeconds)<=Math.max(.18,rate*.25);
                }catch(e){err=String(e);}finally{el.pause();}
                result.speeds.push({rate,delta,wallSeconds,pass:ok,error:err});
            }
        }catch(e){result.error=String(e);}
        finally{el.pause();el.removeAttribute('src');el.load();el.remove();input.disconnect();capture.disconnect();mute.disconnect();capture.port.close();pending.clear();}
        results.push(result);progress(f.filename+': measurements complete'+(result.error?' (error)':''));
    }return {userAgent:navigator.userAgent,sampleRate:ctx.sampleRate,results};}finally{await ctx.close();}
}
async function createHarness(directory,signal,progress=()=>{},profile=DEFAULT_PROFILE){
    const {rate:RATE,frames:FRAMES,fixtures:FIXTURES,seeks:SEEKS,repeats:REPEATS}=profile;
    const {S3VersionedReplayAudioSource}=require('../dist/research/s3/s3-versioned-replay-audio-source.js');
    const {auditS3DecodedFrames}=require('../dist/research/s3/s3-decoded-frame-audit.js');
    const {resolveS3DecoderPaths}=require('../dist/research/s3/s3-audio-decoder-runtime.js');
    const deadline=Date.now()+180000;
    const check=()=>{assert.ok(!signal?.aborted,'diagnostic_preparation_cancelled');assert.ok(Date.now()<deadline,'diagnostic_preparation_timeout');};
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'s3-browser-timing-')),name='StageS3-2002-01-24T05-17-24-177Z-742a77',dir=path.join(root,name),recording=path.join(dir,name+'.jsonl');
    const sources=new Map(),references=new Map(),files=[];let server;
    const close=async()=>{for(const s of sources.values())s.dispose();if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}fs.rmSync(root,{recursive:true,force:true});};
    try{
        check();progress('Creating disposable recording and WAV fixture');
        fs.mkdirSync(dir);fs.writeFileSync(recording,[{kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},{kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:String(BigInt(Math.ceil(FRAMES/RATE))*1000000000n)}].map(x=>JSON.stringify(x)).join('\n')+'\n');
        const {b,left}=fixture(profile),wav=path.join(dir,'Mix.wav');fs.writeFileSync(wav,b);
        const pair=resolveS3DecoderPaths(directory),env={...process.env};for(const k of Object.keys(env))if(k.toUpperCase()==='FFREPORT')delete env[k];
        for(const [filename,args] of FIXTURES)if(args){check();progress('Encoding '+filename);execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-i',wav,...args,path.join(dir,filename)],{env,cwd:path.dirname(pair.ffmpeg),windowsHide:true,timeout:Math.min(30000,Math.max(1,deadline-Date.now())),maxBuffer:1024*1024});check();}
        for(const [i,[filename,args]] of FIXTURES.entries()){
            check();progress('Validating delivery: '+filename);
            const source=await S3VersionedReplayAudioSource.load(root,recording,i+1,filename,directory,signal),s=source.status;sources.set(i+1,source);check();assert.equal(s.status,'delivery_ready',s.reason??'');let reference=left;
            if(profile.qualification&&args){
                progress('Verifying lossless PCM: '+filename);
                const verify=losslessVerifier(b,FRAMES);
                const audit=await auditS3DecodedFrames(directory,path.join(dir,filename),signal,decoded=>{
                    assert.equal(decoded.timeline.channels,2);assert.equal(decoded.timeline.sampleRate,RATE);
                    assert.equal(decoded.timeline.sampleFrames,FRAMES);return chunk=>verify.push(chunk);
                });
                verify.finish();assert.equal(audit.extentEvidence,'declared_flac_samples_match');
                assert.equal(audit.decoded.timeline.sampleFrames,s.timeline.sampleFrames);
                progress('FLAC entire decoded PCM matches original WAV: PASS');
            }else if(args){progress('Decoding reference: '+filename);const chunks=[];let total=0;const audit=await auditS3DecodedFrames(directory,path.join(dir,filename),signal,decoded=>{
                assert.equal(decoded.timeline.channels,2);assert.equal(decoded.timeline.sampleRate,RATE);assert.ok(decoded.timeline.sampleFrames<=RATE*13);
                return chunk=>{total+=chunk.length;assert.ok(total<=RATE*13*8);chunks.push(Buffer.from(chunk));};});
                const raw=Buffer.concat(chunks);assert.equal(raw.length,audit.decoded.timeline.sampleFrames*8);reference=new Float32Array(raw.length/8);for(let j=0;j<reference.length;j++)reference[j]=raw.readFloatLE(j*8);assert.equal(audit.decoded.timeline.sampleFrames,s.timeline.sampleFrames);
            }
            check();assert.equal(s.timeline.sampleFrames,reference.length);assert.equal(s.timeline.sampleRate,RATE);
            const refUrl='/reference/'+(i+1);references.set(refUrl,Buffer.from(reference.buffer,reference.byteOffset,reference.byteLength));files.push({filename,url:s.url,reference:refUrl,frames:reference.length,seconds:s.timeline.durationSeconds});
        }
        const manifest=JSON.stringify({rate:RATE,seeks:SEEKS,repeats:REPEATS,speeds:SPEEDS,files});
        const page='<!doctype html><html><meta charset="utf-8"><title>R6E3 timing</title><style>body{font:16px system-ui;padding:16px;max-width:860px}button{padding:8px 18px}pre{white-space:pre-wrap;font-size:12px}</style><body><h1>Disposable browser timing diagnostic</h1><p>Muted synthetic samples only. Keep this window visible.</p><button id="start">Start test</button><p id="progress" role="status">Ready.</p><pre id="results"></pre><script src="/test.js"></script></body></html>';
        const send=(res,type,body)=>{res.writeHead(200,{'Content-Type':type,'Content-Length':Buffer.byteLength(body),'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(body);};
        server=http.createServer((req,res)=>{
            if(req.headers.host!==`127.0.0.1:${server.address().port}`){res.writeHead(403);res.end();return;}
            const url=req.url??'',match=/^\/api\/replay\/audio\/([1-5])$/.exec(url);
            if(match){const source=sources.get(Number(match[1]));if(source)source.serve(req,res,url);else{res.writeHead(404);res.end();}return;}if(req.method!=='GET'){res.writeHead(405);res.end();return;}
            if(url==='/')send(res,'text/html; charset=utf-8',page);else if(url==='/manifest')send(res,'application/json',manifest);else if(url==='/capture.js')send(res,'application/javascript',WORKLET);
            else if(url==='/test.js')send(res,'application/javascript',`${locate.toString()}\n${runBrowser.toString()}\n${installPage.toString()}\ninstallPage();`);else if(references.has(url))send(res,'application/octet-stream',references.get(url));else{res.writeHead(404);res.end();}
        });
        await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});check();return {url:`http://127.0.0.1:${server.address().port}`,close};
    }catch(error){await close();throw error;}
}
function installPage(){
    let running;
    const button=document.getElementById('start'),progress=document.getElementById('progress'),output=document.getElementById('results');
    window.runTimingTests=()=>{
        if(running)return running;
        button.disabled=true;
        running=runBrowser().then(value=>{output.textContent=JSON.stringify(value,null,2);progress.textContent='Measurements finished. See results below.';return value;},error=>{progress.textContent='Diagnostic failed: '+String(error);throw error;});
        return running;
    };
    button.addEventListener('click',()=>void window.runTimingTests().catch(console.error));
}
function report(value,profile=DEFAULT_PROFILE){
    const {rate:RATE,frames:FRAMES,fixtures:FIXTURES,seeks:SEEKS,repeats:REPEATS}=profile;
    assert.equal(value.sampleRate,RATE);assert.equal(value.results.length,FIXTURES.length);console.log('Browser:',value.userAgent,'| sample rate:',value.sampleRate);let complete=true,qualified=true;
    for(const [i,r] of value.results.entries()){
        assert.equal(r.filename,FIXTURES[i][0]);
        console.log(`${r.filename}: duration=${r.durationSeconds} expected=${r.expectedSeconds} error=${r.durationErrorMs?.toFixed(3)} ms ${r.durationPass?'PASS':'FAIL'}`);
        const durationMeasured=Number.isFinite(r.durationSeconds)&&Number.isFinite(r.expectedSeconds)&&r.expectedSeconds>0&&Number.isFinite(r.durationErrorMs);
        let measured=durationMeasured&&(!profile.qualification||Math.abs(r.expectedSeconds-FRAMES/RATE)<1e-9)&&r.seeks.length===SEEKS.length*REPEATS&&r.speeds.length===SPEEDS.length&&!r.error;
        for(const [j,s] of r.seeks.entries()){
            const valid=s.target===SEEKS[j%SEEKS.length]&&s.repeat===Math.floor(j/SEEKS.length)+1&&Number.isSafeInteger(s.foundFrame)&&s.foundFrame>=0&&Number.isFinite(s.errorMs)&&Number.isFinite(s.correlation)&&Number.isFinite(s.alternate)&&typeof s.pass==='boolean';
            measured=measured&&valid;
            console.log(`  seek ${s.target}s #${s.repeat}: error=${s.errorMs?.toFixed(3)} ms corr=${s.correlation?.toFixed(4)} alternate=${s.alternate?.toFixed(4)} ${s.pass?'PASS':'FAIL'}`);
        }
        for(const [j,s] of r.speeds.entries()){
            measured=measured&&s.rate===SPEEDS[j]&&Number.isFinite(s.delta)&&Number.isFinite(s.wallSeconds)&&s.wallSeconds>=.5&&s.wallSeconds<=2&&typeof s.pass==='boolean'&&!s.error;
            console.log(`  rate ${s.rate}x: media delta=${s.delta?.toFixed(3)} s wall=${s.wallSeconds?.toFixed(3)} s ${s.pass?'PASS':'FAIL'} ${s.error??''}`);
        }
        if(r.error)console.log('  diagnostic error:',r.error);
        const timing=measured&&r.durationPass&&r.seeks.every(s=>s.pass)&&r.speeds.every(s=>s.pass);
        // WAV is the lossless control. A failed control cannot establish a
        // usable diagnostic run. Measured codec failures are valid evidence.
        complete=complete&&measured&&(i!==0||timing);qualified=qualified&&timing;
        console.log(`  ${r.filename} timing qualification: ${timing?'PASS':'FAIL'}`);
    }
    const stage=profile.qualification?`R6E3B2 ${RATE} Hz WAV/FLAC`:'R6E3A';
    console.log(`${stage} diagnostic execution: ${complete?'PASS':'FAIL'}`);
    console.log(`${stage} all-format timing qualification: ${qualified?'PASS':'FAIL'} (no production playback authority)`);
    return {complete,qualified};
}
// Use the same package-directory entry convention as the working desktop app.
// All bootstrap files and startup traces live in a disposable private folder.
// Configuration is generated by the local parent, not parsed from Chromium's
// command line. Keep only the app directory as the Electron launch argument.
function createElectronEntry(work,url,script=__filename){
    const appDir=path.join(work,'app'),traceFile=path.join(work,'startup.log');
    const config={url,resultFile:path.join(work,'result.json'),profile:path.join(work,'profile')};
    fs.mkdirSync(appDir);
    fs.writeFileSync(path.join(appDir,'package.json'),JSON.stringify({name:'s3-browser-timing-diagnostic',version:'1.0.0',private:true,main:'main.cjs'}),{flag:'wx'});
    fs.writeFileSync(path.join(appDir,'diagnostic.json'),JSON.stringify(config),{flag:'wx'});
    fs.writeFileSync(path.join(appDir,'main.cjs'),`'use strict';\nconst fs=require('node:fs'),path=require('node:path');\nconst trace=message=>fs.appendFileSync(${JSON.stringify(traceFile)},String(message)+'\\n');\ntrace('Bootstrap entered');\nPromise.resolve().then(()=>{const config=JSON.parse(fs.readFileSync(path.join(__dirname,'diagnostic.json'),'utf8'));const diagnostic=require(${JSON.stringify(script)});trace('Diagnostic module loaded');return diagnostic.electronMain(config);}).catch(error=>{trace(String(error.stack??error));console.error(error);if(process.versions.electron)require('electron').app.exit(1);else process.exitCode=1;});\n`,{flag:'wx'});
    return {appDir,traceFile};
}
function traceStartup(file,message){
    fs.appendFileSync(file,String(message).slice(0,4096)+'\n');
    console.log(message);
}
function selfTest(){
    const work=fs.mkdtempSync(path.join(os.tmpdir(),'s3-entry-test-'));
    try{
        const fake=path.join(work,'entry with spaces.cjs');
        fs.writeFileSync(fake,"'use strict';exports.electronMain=config=>require('node:fs').writeFileSync(config.resultFile,JSON.stringify(config));\n");
        const url='http://127.0.0.1:12345';
        const {appDir,traceFile}=createElectronEntry(work,url,fake);
        assert.equal(JSON.parse(fs.readFileSync(path.join(appDir,'package.json'),'utf8')).main,'main.cjs');
        const config=JSON.parse(fs.readFileSync(path.join(appDir,'diagnostic.json'),'utf8'));
        assert.deepEqual(config,{url,resultFile:path.join(work,'result.json'),profile:path.join(work,'profile')});
        // Same single positional application-directory argument as the
        // successful Windows startup control. No custom Chromium switches.
        execFileSync(process.execPath,[appDir],{timeout:10000,windowsHide:true});
        assert.deepEqual(JSON.parse(fs.readFileSync(config.resultFile,'utf8')),config);
        assert.equal(fs.readFileSync(traceFile,'utf8'),'Bootstrap entered\nDiagnostic module loaded\n');
        fs.rmSync(config.resultFile);
        fs.writeFileSync(path.join(appDir,'diagnostic.json'),'invalid JSON');
        assert.throws(()=>execFileSync(process.execPath,[appDir],{timeout:10000,windowsHide:true,stdio:'pipe'}));
        assert.ok(!fs.existsSync(config.resultFile));
        assert.match(fs.readFileSync(traceFile,'utf8'),/SyntaxError/);
        console.log('R6E3A disposable package-directory bootstrap, configuration handoff and failure trace: PASS');
    }finally{fs.rmSync(work,{recursive:true,force:true});}
    const {left}=fixture(),target=6.123,at=Math.round(target*RATE);
    for(const shift of [-1400,-800,0,800,1400]){
        const capture=left.slice(at+shift,at+shift+CAPTURE),result=locate(left,capture,target,RATE);
        assert.equal(result.foundFrame,at+shift);assert.ok(result.correlation>.999);
        assert.equal(result.pass,Math.abs(result.errorMs)<=25);
    }
    assert.equal(locate(left,new Float32Array(CAPTURE),target,RATE).pass,false);
    const repeated=new Float32Array(FRAMES).fill(.125);
    assert.equal(locate(repeated,repeated.subarray(0,CAPTURE),target,RATE).pass,false);
    console.log('R6E3A exact sample location, signed displacement, silence and ambiguous match controls: PASS');
    const sample={sampleRate:RATE,userAgent:'synthetic report control',results:FIXTURES.map(([filename])=>({filename,expectedSeconds:12,durationSeconds:12,durationErrorMs:0,durationPass:true,seeks:Array.from({length:SEEKS.length*REPEATS},(_,i)=>({target:SEEKS[i%SEEKS.length],repeat:Math.floor(i/SEEKS.length)+1,foundFrame:Math.round(SEEKS[i%SEEKS.length]*RATE),errorMs:0,correlation:1,alternate:.1,pass:true})),speeds:SPEEDS.map(rate=>({rate,delta:rate*.65,wallSeconds:.65,pass:true,error:null})),error:null}))};
    const log=console.log;try{console.log=()=>{};
        assert.deepEqual(report(sample),{complete:true,qualified:true});
        sample.results[2].seeks[0].pass=false;assert.deepEqual(report(sample),{complete:true,qualified:false});
        sample.results[0].seeks[0].pass=false;assert.deepEqual(report(sample),{complete:false,qualified:false});
        sample.results[0].seeks[0].pass=true;sample.results[2].speeds[0].error='timeout';assert.deepEqual(report(sample),{complete:false,qualified:false});
    }finally{console.log=log;}
    console.log('R6E3A diagnostic completion vs codec qualification, WAV control and incomplete measurement refusal: PASS');
    assert.throws(()=>flacProfile(44100));
    for(const rate of [48000,96000]){
        const p=flacProfile(rate),f=fixture({...p,frames:217});
        assert.equal(f.b.readUInt32LE(24),rate);assert.equal(f.b.readUInt32LE(40),217*4);
        const raw=Buffer.alloc(217*8);for(let i=0;i<434;i++)raw.writeFloatLE(f.b.readInt16LE(44+i*2)/32768,i*4);
        const verifier=losslessVerifier(f.b,217);for(let i=0;i<raw.length;i+=13)verifier.push(raw.subarray(i,i+13));verifier.finish();
        const incomplete=losslessVerifier(f.b,217);incomplete.push(raw.subarray(0,-1));assert.throws(()=>incomplete.finish());
        const changed=Buffer.from(raw);changed.writeFloatLE(0,4);assert.throws(()=>losslessVerifier(f.b,217).push(changed));
        const extra=losslessVerifier(f.b,217);assert.throws(()=>extra.push(Buffer.concat([raw,Buffer.alloc(4)])));
        const control={sampleRate:rate,userAgent:'synthetic FLAC qualification control',results:p.fixtures.map(([filename])=>({filename,
            expectedSeconds:p.frames/rate,durationSeconds:p.frames/rate,durationErrorMs:0,durationPass:true,
            seeks:Array.from({length:p.seeks.length*p.repeats},(_,i)=>({target:p.seeks[i%p.seeks.length],repeat:Math.floor(i/p.seeks.length)+1,
                foundFrame:Math.round(p.seeks[i%p.seeks.length]*rate),errorMs:0,correlation:1,alternate:.1,pass:true})),
            speeds:SPEEDS.map(rate=>({rate,delta:rate*.65,wallSeconds:.65,pass:true,error:null})),error:null}))};
        try{console.log=()=>{};assert.deepEqual(report(control,p),{complete:true,qualified:true});
            control.results[1].seeks[0].pass=false;assert.deepEqual(report(control,p),{complete:true,qualified:false});
            control.results[1].seeks[0].pass=true;control.results[1].expectedSeconds=12;assert.deepEqual(report(control,p),{complete:false,qualified:false});
        }finally{console.log=log;}
    }
    console.log('R6E3B2 bounded qualification profiles, exact stereo PCM verifier, truncation/mismatch refusal and report controls: PASS');
}
// Node owns decoder preparation and loopback delivery. Electron only runs the
// diagnostic page, so killing a stuck renderer cannot orphan decoder work.
function runChild(executable,args,signal,limit=360000){
    return new Promise((resolve,reject)=>{
        if(signal?.aborted){reject(Error('diagnostic_cancelled'));return;}
        const env={...process.env};for(const k of Object.keys(env))if(k.toUpperCase()==='ELECTRON_RUN_AS_NODE')delete env[k];
        const child=spawn(executable,args,{env,cwd:__dirname,stdio:'inherit',shell:false,windowsHide:false});
        let reason=null;
        const stop=why=>{if(reason===null){reason=why;child.kill();}};
        const cancel=()=>stop('diagnostic_cancelled');signal?.addEventListener('abort',cancel,{once:true});
        const timer=setTimeout(()=>stop('Electron process watchdog timeout'),limit);
        child.once('spawn',()=>console.log('Electron process started (PID '+child.pid+')'));
        child.once('error',error=>{reason=String(error);});
        child.once('close',(code,termination)=>{clearTimeout(timer);signal?.removeEventListener('abort',cancel);
            if(reason||code!==0)reject(Error(reason??`Electron exited (${code??termination})`));else resolve();});
    });
}
async function electronMain(config){
    const {app,BrowserWindow}=require('electron');
    const {url,resultFile,profile}=config;
    assert.ok(typeof url==='string'&&/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(url)&&Number(new URL(url).port)<=65535&&
        typeof resultFile==='string'&&path.isAbsolute(resultFile)&&typeof profile==='string'&&path.isAbsolute(profile)&&
        profile===path.join(path.dirname(resultFile),'profile')&&path.basename(resultFile)==='result.json','invalid diagnostic child configuration');
    const traceFile=path.join(path.dirname(resultFile),'startup.log');
    const trace=message=>traceStartup(traceFile,message);
    trace('Diagnostic main entered (Electron '+process.versions.electron+')');
    app.setPath('userData',profile);app.commandLine.appendSwitch('autoplay-policy','no-user-gesture-required');
    let win,code=1,watchdog;
    const execute=async()=>{
        trace('Waiting for Electron app ready');await app.whenReady();trace('Electron ready; opening diagnostic window');
        win=new BrowserWindow({show:true,width:780,height:620,autoHideMenuBar:true,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true,backgroundThrottling:false}});
        win.webContents.setWindowOpenHandler(()=>({action:'deny'}));win.webContents.on('will-navigate',e=>e.preventDefault());
        win.webContents.on('render-process-gone',()=>app.exit(1));win.on('closed',()=>{if(code!==0)app.exit(1);});
        await win.loadURL(url);trace('Electron diagnostic page loaded; running measurements');
        const value=await win.webContents.executeJavaScript('window.runTimingTests()',true);
        const bytes=JSON.stringify(value);assert.ok(Buffer.byteLength(bytes)<=128*1024,'diagnostic result limit');fs.writeFileSync(resultFile,bytes,{flag:'wx'});trace('Measurements returned');code=0;
    };
    try{await Promise.race([execute(),new Promise((_,reject)=>{watchdog=setTimeout(()=>reject(Error('Electron diagnostic watchdog (5 minutes)')),300000);})]);}
    catch(error){trace('Electron diagnostic FAILED: '+String(error.stack??error));}finally{clearTimeout(watchdog);if(win&&!win.isDestroyed())win.destroy();app.exit(code);}
}
async function nodeMain(args){
    if(args.includes('--self-test')){selfTest();return;}
    const probe=args.indexOf('--probe'),directory=args[probe+1];assert.ok(probe>=0&&directory&&path.isAbsolute(directory)&&(args.includes('--serve')||args.includes('--launch')),'Usage: node desktop/s3-browser-audio-timing.cjs --launch|--serve --probe <absolute decoder directory>');
    const qualification=args.indexOf('--flac-qualification');
    const profile=qualification<0?DEFAULT_PROFILE:flacProfile(Number(args[qualification+1]));
    if(profile.qualification)console.log(`R6E3B2 WAV/FLAC qualification: ${profile.rate} Hz, stereo, ${profile.frames/profile.rate} seconds, ${profile.seeks.length*profile.repeats} seeks per format`);
    const serve=args.includes('--serve'),controller=new AbortController(),cancel=()=>controller.abort();
    let h,work;
    process.once('SIGINT',cancel);process.once('SIGTERM',cancel);
    const timer=setTimeout(cancel,180000);
    try{
        h=await createHarness(directory,controller.signal,text=>console.log('[prepare] '+text),profile);clearTimeout(timer);
        console.log('Diagnostic URL:',h.url);
        if(serve){console.log('Open URL and click Start test; Ctrl+C stops the server.');if(!controller.signal.aborted)await new Promise(resolve=>controller.signal.addEventListener('abort',resolve,{once:true}));return;}
        const executable=require('electron');assert.ok(typeof executable==='string'&&path.isAbsolute(executable)&&fs.statSync(executable).isFile(),'Electron executable unavailable');
        work=fs.mkdtempSync(path.join(os.tmpdir(),'s3-browser-launch-'));const electronProfile=path.join(work,'profile'),resultFile=path.join(work,'result.json');fs.mkdirSync(electronProfile);
        const {appDir,traceFile}=createElectronEntry(work,h.url);
        console.log('Launching installed Electron application directory:',executable);
        try{
            await runChild(executable,[appDir],controller.signal);
        }finally{
            console.log('Electron startup trace:');
            if(fs.existsSync(traceFile))console.log(fs.readFileSync(traceFile,'utf8').slice(0,16384));
            else console.log('(bootstrap was not reached)');
        }
        const stat=fs.lstatSync(resultFile);assert.ok(stat.isFile()&&!stat.isSymbolicLink()&&stat.size>0&&stat.size<=128*1024,'invalid diagnostic result file');
        const value=JSON.parse(fs.readFileSync(resultFile,'utf8'));const outcome=report(value,profile);if(!outcome.complete||(profile.qualification&&!outcome.qualified))process.exitCode=1;
    }finally{
        clearTimeout(timer);process.removeListener('SIGINT',cancel);process.removeListener('SIGTERM',cancel);
        if(h)await h.close();if(work){try{fs.rmSync(work,{recursive:true,force:true,maxRetries:5,retryDelay:200});}catch{console.warn('Disposable Electron profile could not be removed:',work);}}
    }
}
module.exports={createHarness,report,locate,runChild,electronMain,flacProfile,fixture,losslessVerifier};
// Electron's generated package entry calls electronMain explicitly. Importing
// this module must not start either the renderer or the Node launcher.
if(!process.versions.electron&&require.main===module)void nodeMain(process.argv.slice(2)).catch(error=>{console.error('R6E3A diagnostic FAILED:',error);process.exitCode=1;});
