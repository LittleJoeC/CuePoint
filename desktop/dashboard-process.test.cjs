'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),{spawn}=require('node:child_process'),{once}=require('node:events'),path=require('node:path');
const {DashboardProcess,MODES}=require('./dashboard-process.cjs');
const root=process.cwd();
const program=marker=>`const r=require('node:readline').createInterface({input:process.stdin});let done=false;function stop(){if(done)return;done=true;clearTimeout(ready);r.close();setTimeout(()=>{console.log('finalized');},35);}r.on('line',v=>{if(v==='quit')stop();});r.on('close',stop);const ready=setTimeout(()=>console.log(${JSON.stringify(marker)}),30);`;
const make=(code,inspect=()=>{},timings={})=>new DashboardProcess(root,process.execPath,{startMs:2000,stopMs:2000,...timings,spawnChild(exe,args,opts){inspect(exe,args,opts);return spawn(exe,['-e',code],opts);}});
function deadline(p){let timer;return Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('timeout')),5000);})]).finally(()=>clearTimeout(timer));}
test('launch local offline; wait for owned ready marker, then graceful exit',async()=>{
 const d=make(program(MODES.offline.marker),(exe,args,opts)=>{assert.equal(exe,process.execPath);assert.deepEqual(args,[path.join(root,'dist','research','s3',MODES.offline.file),'--desktop']);assert.equal(opts.cwd,root);assert.equal(opts.shell,false);assert.deepEqual(opts.stdio,['pipe','pipe','pipe','ipc']);assert.equal(opts.env.S3_DESKTOP_RECORDING_ROOT,'D:\\Custom Recordings');});
 const ready=once(d,'ready');assert.equal(d.start('offline',false,'D:/Custom Recordings').phase,'starting');assert.equal((await deadline(ready))[0].url,MODES.offline.url);assert.throws(()=>d.start('live',true,'D:/Fixture Recordings'));const stop=once(d,'stopped');assert.equal(d.stop().phase,'stopping');assert.equal((await deadline(stop))[0].clean,true);assert.match(d.snapshot().log,/finalized/);assert.equal(d.snapshot().phase,'idle');
});
test('live --lan argument only for opt-in; rejects offline LAN',async()=>{
 const d=make(program(MODES.live.marker),(_exe,args,opts)=>{assert.deepEqual(args.slice(-2),['--desktop','--lan']);assert.deepEqual(opts.stdio,['pipe','pipe','pipe']);});assert.throws(()=>d.start('offline',true,'D:/Fixture Recordings'));const ready=once(d,'ready');d.start('live',true,'D:/Fixture Recordings');assert.equal((await deadline(ready))[0].lan,true);const stop=once(d,'stopped');d.stop();await deadline(stop);
});
test('failed server cannot admit a dashboard window',async()=>{
 const d=make("console.error('EADDRINUSE'); process.exitCode=1;");let ready=false;d.on('ready',()=>ready=true);const stop=once(d,'stopped');d.start('offline',false,'D:/Fixture Recordings');assert.equal((await deadline(stop))[0].clean,false);assert.equal(ready,false);assert.match(d.snapshot().log,/EADDRINUSE/);
});
test('stop before readiness never opens a window',async()=>{
 const d=make(program(MODES.offline.marker));let ready=false;d.on('ready',()=>ready=true);const stop=once(d,'stopped');d.start('offline',false,'D:/Fixture Recordings');d.stop();assert.equal((await deadline(stop))[0].clean,true);assert.equal(ready,false);
});
test('shutdown timeout is informational, never force-kills child',async()=>{
 const d=make(`const r=require('node:readline').createInterface({input:process.stdin});console.log(${JSON.stringify(MODES.live.marker)});r.on('line',()=>{setTimeout(()=>{r.close();console.log('finished');},200);});`,()=>{},{stopMs:20});const ready=once(d,'ready');d.start('live',false,'D:/Fixture Recordings');await deadline(ready);const stopped=once(d,'stopped');const waiting=new Promise(resolve=>d.on('state',s=>{if(s.message.includes('still pending'))resolve(s);}));d.stop();await deadline(waiting);assert.ok(d.child);assert.equal((await deadline(stopped))[0].clean,true);assert.match(d.snapshot().log,/finished/);
});

test('offline child receives only the launcher runtime snapshot; live and non-Electron launches omit it',async()=>{
 const key='S3_DESKTOP_REPLAY_RUNTIME',old=process.env[key];
 const runtime={platform:'win32',electron:'45.5.0',chrome:'156.0.8078.109'},expected=JSON.stringify(runtime);
 process.env[key]='stale inherited value';
 try{
   const run=async(mode,identity,wanted)=>{
     const code=`console.log('runtime='+String(process.env[${JSON.stringify(key)}]));`+program(MODES[mode].marker);
     const d=make(code,(_exe,_args,opts)=>{
       assert.equal(opts.env[key],wanted);
       assert.equal(Object.keys(opts.env).filter(k=>k.toUpperCase()===key).length,wanted===undefined?0:1);
     },{runtime:identity});
     const ready=once(d,'ready');d.start(mode,false,'D:/Fixture Recordings');await deadline(ready);
     const stopped=once(d,'stopped');d.stop();assert.equal((await deadline(stopped))[0].clean,true);
     assert.ok(d.snapshot().log.includes('runtime='+String(wanted)));
   };
   await run('offline',runtime,expected);
   await run('live',runtime,undefined);
   await run('offline',{platform:'win32'},undefined);
   await run('offline',{...runtime,electron:'invalid'},undefined);
   assert.equal(process.env[key],'stale inherited value');
 }finally{if(old===undefined)delete process.env[key];else process.env[key]=old;}
});


test('offline legacy snapshot comes only from its selected private profile, not inherited environment',async()=>{
 const fs=require('node:fs'),os=require('node:os');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cuepoint-launch-legacy-'));
 const key='S3_DESKTOP_LEGACY_CONTEXT',old=process.env[key];
 const installed=path.join(dir,'installed'),portable=path.join(dir,'portable');
 fs.mkdirSync(installed);fs.mkdirSync(portable);
 const identity={version:1,deviceToken:'12345678-1234-4567-89ab-123456789abc',sourceName:'Fixture Library (SD)'};
 const expected=JSON.stringify(identity);
 fs.writeFileSync(path.join(installed,'studio-legacy-compatibility.json'),expected);
 process.env[key]='inherited identity must not win';
 try{
   const run=async(mode,profile,wanted)=>{
     const d=new DashboardProcess(path.resolve(__dirname,'..'),process.execPath,{profileDirectory:profile,startMs:2000,stopMs:2000,
       spawnChild(exe,args,opts){assert.equal(opts.env[key],wanted);assert.equal(args.some(a=>a.includes(identity.deviceToken)),false);
         assert.equal(Object.keys(opts.env).filter(k=>k.toUpperCase()===key).length,wanted===undefined?0:1);
         return spawn(exe,['-e',program(MODES[mode].marker)],opts);}});
     const ready=once(d,'ready');d.start(mode,false,'D:/Fixture Recordings');await deadline(ready);
     const stop=once(d,'stopped');d.stop();await deadline(stop);
   };
   await run('offline',installed,expected);
   await run('offline',portable,undefined);
   await run('live',installed,undefined);
   fs.writeFileSync(path.join(portable,'studio-legacy-compatibility.json'),'malformed');
   await run('offline',portable,'invalid');
   assert.equal(fs.readFileSync(path.join(installed,'studio-legacy-compatibility.json'),'utf8'),expected);
   assert.equal(process.env[key],'inherited identity must not win');
 }finally{if(old===undefined)delete process.env[key];else process.env[key]=old;fs.rmSync(dir,{recursive:true,force:true});}
});
