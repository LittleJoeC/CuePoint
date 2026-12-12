'use strict';
// R6G2B diagnostic only. Capture the actual dashboard's detached media
// element at native 1x in a muted Web Audio graph. No production hooks,
// decoder substitutions, telemetry changes, or clock correction changes.
const assert=require('node:assert/strict');
const {performance}=require('node:perf_hooks');
const CAPTURE=2048, RATE=48000, LIMIT=.35;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

// Serialized into the real dashboard document, after transport admission.
async function installSampleProbe(rate){
    const el=window.__s3ObservedAudio();
    if(!el||!el.paused||el.seeking||el.readyState<1)throw Error('sample probe requires settled paused media');
    const ctx=new AudioContext({sampleRate:rate});
    let input,capture,mute,url,seekCount=0,rateCount=0;
    const seeking=()=>seekCount++,ratechange=()=>rateCount++;
    const timeout=(p,label)=>{let timer;return Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label+' timeout')),4000);})]).finally(()=>clearTimeout(timer));};
    const pending=new Map();let serial=0;
    const counters=()=>({seekCount,rateCount});
    const dispose=async()=>{
        el.removeEventListener('seeking',seeking);el.removeEventListener('ratechange',ratechange);
        if(capture){capture.port.postMessage({kind:'cancel'});capture.port.close();capture.disconnect();}
        input?.disconnect();mute?.disconnect();pending.clear();
        if(url)URL.revokeObjectURL(url);
        if(ctx.state!=='closed')await ctx.close();
        delete window.__s3SampleProbe;
    };
    try{
        if(ctx.sampleRate!==rate)throw Error('unexpected sample probe context rate');
        // Nonperiodic left-channel PCM oracle. The output of this worklet
        // stays zero; the observed input is transferred to the renderer.
        const source=`class S3Capture extends AudioWorkletProcessor {
            constructor(){super();this.active=null;this.port.onmessage=e=>{
                if(e.data.kind==='arm'){this.active={id:e.data.id,n:0,buf:new Float32Array(2048)};this.port.postMessage({kind:'armed',id:e.data.id});}
                else this.active=null;
            };}
            process(inputs){const a=this.active,x=inputs[0]?.[0];if(!a||!x)return true;
                for(let i=0;i<x.length;i++){
                    if(a.n===0&&Math.abs(x[i])<1e-5)continue;
                    a.buf[a.n++]=x[i];if(a.n===a.buf.length){this.active=null;this.port.postMessage({kind:'samples',id:a.id,buf:a.buf},[a.buf.buffer]);break;}
                }return true;
            }
        }registerProcessor('s3-dashboard-sample-probe',S3Capture);`;
        url=URL.createObjectURL(new Blob([source],{type:'application/javascript'}));
        await timeout(ctx.audioWorklet.addModule(url),'sample worklet');
        URL.revokeObjectURL(url);url=null;
        input=ctx.createMediaElementSource(el);capture=new AudioWorkletNode(ctx,'s3-dashboard-sample-probe');mute=ctx.createGain();mute.gain.value=0;
        input.connect(capture).connect(mute).connect(ctx.destination);
        capture.port.onmessage=e=>{const key=e.data.kind+':'+e.data.id,fn=pending.get(key);if(fn){pending.delete(key);fn(e.data.buf);}};
        el.addEventListener('seeking',seeking);el.addEventListener('ratechange',ratechange);
        await timeout(ctx.resume(),'sample context resume');
        const message=(kind,id)=>timeout(new Promise(resolve=>pending.set(kind+':'+id,resolve)),kind);
        const settled=()=>window.__s3ObservedAudio()===el&&!document.hidden&&!el.paused&&!el.seeking&&el.readyState>=3&&el.playbackRate===1&&ctx.state==='running';
        window.__s3SampleProbe={counters,dispose,capture:async()=>{
            if(!settled())return {valid:false,reason:'media not settled at native 1x'};
            const before={...counters(),media:el.currentTime},id=++serial;
            try{
                const armed=message('armed',id);capture.port.postMessage({kind:'arm',id});await armed;
                const samples=await message('samples',id),after={...counters(),media:el.currentTime};
                if(!settled()||before.seekCount!==after.seekCount||before.rateCount!==after.rateCount||after.media<before.media)
                    return {valid:false,reason:'media changed during capture'};
                return {valid:true,before:before.media,after:after.media,samples:Array.from(samples)};
            }finally{capture.port.postMessage({kind:'cancel'});pending.clear();}
        }};
        return {sampleRate:ctx.sampleRate,state:ctx.state};
    }catch(error){await dispose();throw error;}
}
function distance(value,a,b){return Math.max(Math.min(a,b)-value,value-Math.max(a,b),0);}
function measureCapture(locate,reference,capture,a,b,wallMs){
    assert.ok(capture.valid&&Array.isArray(capture.samples)&&capture.samples.length===CAPTURE&&capture.samples.every(Number.isFinite),'invalid captured PCM');
    assert.ok(Number.isFinite(capture.before)&&Number.isFinite(capture.after)&&capture.after>=capture.before&&Number.isFinite(a)&&Number.isFinite(b)&&b>=a,'invalid capture bracket');
    assert.ok(wallMs>=0&&wallMs<=650&&b-a<=.65,'sample capture interval too wide');
    // Locate independently in the known nonperiodic PCM. The media bracket
    // only centers the bounded search; the telemetry bracket is independent.
    const match=locate(reference,capture.samples,(capture.before+capture.after)/2,RATE);
    assert.ok(match.correlation>=.75&&match.correlation-match.alternate>=.15,'decoded sample correlation weak or ambiguous: '+JSON.stringify(match));
    const seconds=match.foundFrame/RATE,telemetryError=distance(seconds,a,b),mediaError=distance(seconds,capture.before,capture.after);
    assert.ok(telemetryError<=LIMIT&&mediaError<=.15,'decoded PCM alignment outside acceptance: '+JSON.stringify({seconds,a,b,telemetryError,mediaError,match}));
    return {frame:match.foundFrame,seconds,correlation:match.correlation,alternate:match.alternate,
        telemetryErrorMs:telemetryError*1000,mediaErrorMs:mediaError*1000,bracketMs:(b-a)*1000,wallMs,
        // Preserve signed interval endpoints so drift is compared without
        // pretending the exact backend sampling instant is known.
        errorInterval:[seconds-b,seconds-a]};
}
async function runDecodedChecks({evaluate,get,read,validate,waitPlaying,seek,speed,click,waitControl,paused,item,frames}){
    const {fixture,locate}=require('./s3-browser-audio-timing.cjs');
    const reference=fixture({rate:RATE,frames}).left;
    await speed(1);await seek(8);
    const installed=await evaluate('('+installSampleProbe.toString()+')('+RATE+')',true);
    assert.deepEqual(installed,{sampleRate:RATE,state:'running'});
    let skipped=0;const samples=[],seekSamples=[];
    const readCounters=()=>evaluate('window.__s3SampleProbe.counters()');
    const start=async()=>{await waitControl('Play');await click('Play');await waitPlaying();};
    const stop=async()=>{await waitControl('Pause');await click('Pause');await paused();await waitControl('Play');};
    const capture=async(label)=>{
        // A corrected rate or in-flight seek is not eligible for raw 1x
        // correlation. Log every skip; a bounded retry may not hide weak
        // correlation, a bad timeline, media errors, or a lost session.
        const end=performance.now()+5000;
        for(;;){
            const t=performance.now(),a=await get(),p=validate(a),o=await read();
            assert.ok(a.playbackState==='playing'&&a.playbackSpeed===1&&p.shouldPlay&&o.media?.src===p.url&&!o.media.error&&!o.hidden,'sample session unavailable');
            const captured=await evaluate('window.__s3SampleProbe.capture()');
            const b=await get(),q=validate(b),wall=performance.now()-t;
            assert.ok(b.playbackState==='playing'&&b.playbackSpeed===1&&q.shouldPlay,'sample session stopped');
            if(captured.valid){const result=measureCapture(locate,reference,captured,p.targetSeconds,q.targetSeconds,wall);
                console.log('[PCM] '+item.choice+' '+label+' '+JSON.stringify(result)+' PASS');return result;}
            skipped++;console.log('[PCM] '+item.choice+' '+label+' skipped: '+captured.reason);
            assert.ok(performance.now()<end,'no eligible native-rate sample capture: '+label);await sleep(150);
        }
    };
    try{
        for(const target of [8.125,20.731,4.375]){
            await seek(target);await start();await sleep(200);
            seekSamples.push({target,...await capture('after seek '+target)});await stop();
        }
        await seek(8);await start();await sleep(500);
        const before=await readCounters(),started=performance.now();let next=0,worst=0,observations=0,unsettled=0,corrected=0;
        // Keep the real controller running for 90 wall-clock seconds. Read
        // media position between PCM checkpoints instead of merely checking
        // the endpoints. Do not pause/reseek to manufacture stable samples.
        while(performance.now()-started<90000||samples.length<10){
            const elapsed=performance.now()-started;
            assert.ok(elapsed<100000,'sustained playback watchdog');
            if(samples.length<10&&elapsed>=next){samples.push(await capture('sustained '+Math.round(elapsed/1000)+'s'));next+=10000;}
            const a=await get(),p=validate(a),o=await read(),b=await get(),q=validate(b),m=o.media;
            assert.ok(a.playbackState==='playing'&&b.playbackState==='playing'&&p.shouldPlay&&q.shouldPlay&&a.playbackSpeed===1&&b.playbackSpeed===1&&m?.src===p.url&&!m.paused&&!m.error&&!o.hidden,'sustained media unavailable');
            if(m.seeking||m.readyState<3)unsettled++;
            else{observations++;if(m.rate!==1)corrected++;worst=Math.max(worst,distance(m.currentTime,p.targetSeconds,q.targetSeconds));assert.ok(worst<=LIMIT,'sustained media position exceeds 350 ms');}
            await sleep(250);
        }
        const after=await readCounters(),wallSeconds=(performance.now()-started)/1000;
        const first=samples[0],last=samples[samples.length-1];
        const drift=distance(0,last.errorInterval[0]-first.errorInterval[1],last.errorInterval[1]-first.errorInterval[0]);
        assert.ok(last.seconds-first.seconds>=85&&observations>=180&&drift<=LIMIT,'insufficient sustained playback or drift exceeds 350 ms');
        const report={seekSamples,samples,wallSeconds,observations,unsettled,corrected,skipped,hardSeekEvents:after.seekCount-before.seekCount,rateChanges:after.rateCount-before.rateCount,worstMediaMs:worst*1000,minimumDriftMs:drift*1000};
        console.log('[PCM] '+item.choice+' sustained summary '+JSON.stringify({...report,seekSamples:seekSamples.length,samples:samples.length})+' PASS');
        await stop();return report;
    }finally{await evaluate('window.__s3SampleProbe?.dispose()');}
}
function selfTest(){
    const {fixture,locate}=require('./s3-browser-audio-timing.cjs');
    const ref=fixture({rate:RATE,frames:RATE*3}).left,start=RATE+37;
    const capture={valid:true,before:.99,after:1.06,samples:Array.from(ref.subarray(start,start+CAPTURE))};
    const m=measureCapture(locate,ref,capture,.98,1.09,110);assert.equal(m.frame,start);assert.ok(m.correlation>.99);assert.equal(m.telemetryErrorMs,0);
    assert.throws(()=>measureCapture(locate,ref,capture,.1,.2,100),/alignment/);
    assert.throws(()=>measureCapture(locate,ref,capture,.98,1.09,651),/interval/);
    assert.throws(()=>measureCapture(locate,ref,{...capture,samples:Array(CAPTURE).fill(0)},.98,1.09,110),/correlation/);
    assert.throws(()=>measureCapture(locate,ref,{...capture,samples:[0]},.98,1.09,110),/PCM/);
    assert.equal(distance(0,-.03,.02),0);assert.equal(distance(0,.1,.2),.1);
    new (require('node:vm').Script)('('+installSampleProbe.toString()+')');
    console.log('R6G2B independent PCM location, correlation refusal, timing brackets, drift interval and renderer syntax: PASS');
}
module.exports={runDecodedChecks,selfTest,installSampleProbe,measureCapture};
if(require.main===module){try{selfTest();}catch(e){console.error(e);process.exitCode=1;}}
