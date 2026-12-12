'use strict';
// Only disposable fixture roots. No operator UI, external root argument,
// hardware connection or real recording mutation is admitted by this test.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawn}=require('node:child_process'),{once}=require('node:events'),{randomUUID}=require('node:crypto');
const {DashboardManagementChannel}=require('./dashboard-management-channel.cjs');
const {DashboardProcess}=require('./dashboard-process.cjs');
const dist=name=>require('../dist/research/s3/'+name+'.js');
const BASE='http://127.0.0.1:3768';
function deadline(task,label,ms=120000){let timer;return Promise.race([task,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label+' timeout')),ms);})]).finally(()=>clearTimeout(timer));}
function evidence(root){return {root,conditionsId:randomUUID(),method:'single_user_authorized',recovery:null};}
async function synthetic(){
    // Real inherited Node IPC; synthetic dashboard has NO file mutation path.
    const modulePath=require.resolve('../dist/research/s3/s3-dashboard-management-channel.js');
    const program=`const {attachS3DashboardManagementChannel}=require(${JSON.stringify(modulePath)});
      let finish,active=null,stopping=false;const stopped=new Promise(r=>finish=r);
      function stop(){stopping=true;if(!active)finish();}
      const control={management:{inspect:async()=>({status:'idle',reason:null}),execute(request,read,check){
        active=(async()=>{for(let i=0;i<4;i++){read();await check();read();await new Promise(r=>setTimeout(r,10));}
          return {kind:request.kind,result:{fixture:true}};})();
        return active.finally(()=>{active=null;if(stopping)finish();});}},stop,stopped};
      const input=require('node:readline').createInterface({input:process.stdin});input.on('line',stop);input.on('close',stop);
      stopped.then(()=>input.close());attachS3DashboardManagementChannel(control);console.log('READY');`;
    const child=spawn(process.execPath,['-e',program,'--','--desktop'],{stdio:['pipe','pipe','inherit','ipc'],windowsHide:true,shell:false});
    child.stdin.on('error',()=>{});const closed=once(child,'close');
    const root='C:\\Synthetic recording root',channel=new DashboardManagementChannel(child,root);
    try{
        await deadline(new Promise(resolve=>{child.stdout.on('data',b=>{if(String(b).includes('READY'))resolve();});}),'synthetic ready');
        assert.deepEqual(await channel.inspect(),{status:'idle',reason:null});
        const request={kind:'rename',sessionId:randomUUID(),destinationFolder:'Fixture'},proof=evidence(root);
        await assert.rejects(channel.execute(request,()=>evidence('wrong root')),/not established/);
        let checks=0;const running=channel.execute(request,()=>{checks++;return proof;});
        assert.throws(()=>channel.inspect(),/already active/);assert.equal((await running).result.fixture,true);assert.equal(checks,5);
        checks=0;await assert.rejects(channel.execute(request,()=>++checks<3?proof:{...proof,conditionsId:randomUUID()}),/refused|unavailable/);
        // Changed conditions deny every remaining guard, even if a later
        // callback could have returned the original evidence again.
        const revoked=channel.execute(request,()=>proof);channel.revoke();await assert.rejects(revoked,/refused|unavailable/);
        console.log('R7D4C3B real IPC: root binding, live guard checks, concurrent refusal and sticky revocation: PASS');
        checks=0;const final=channel.execute(request,()=>{if(++checks===3)child.stdin.end('quit\n');return proof;});
        assert.equal((await final).result.fixture,true);assert.equal((await deadline(closed,'synthetic shutdown'))[0],0);
        console.log('R7D4C3B real IPC: parent shutdown keeps authorization channel until result and child exit: PASS');
    }finally{if(child.exitCode===null&&child.signalCode===null){child.stdin.end('quit\n');await deadline(closed,'synthetic cleanup');}}
}
async function disconnected(){
    const modulePath=require.resolve('../dist/research/s3/s3-dashboard-management-channel.js');
    const program=`const {attachS3DashboardManagementChannel}=require(${JSON.stringify(modulePath)});
        let finish,active=false,stopping=false;const stopped=new Promise(r=>finish=r);
        function stop(){stopping=true;if(!active)finish();}
        attachS3DashboardManagementChannel({management:{inspect:async()=>({status:'idle',reason:null}),async execute(request,read,check){
            active=true;try{read();await check();read();throw Error('disconnected guard unexpectedly admitted');}
            finally{active=false;if(stopping)finish();}}},stop,stopped});console.log('READY');`;
    const child=spawn(process.execPath,['-e',program,'--','--desktop'],{stdio:['ignore','pipe','inherit','ipc'],windowsHide:true,shell:false});
    const closed=once(child,'exit'),root='C:\\Synthetic root',channel=new DashboardManagementChannel(child,root);
    try{
        await deadline(new Promise(resolve=>child.stdout.on('data',b=>{if(String(b).includes('READY'))resolve();})),'disconnect ready');
        let checks=0;const proof=evidence(root);
        await assert.rejects(deadline(channel.execute({kind:'rename',sessionId:randomUUID(),destinationFolder:'Fixture'},()=>{
            if(++checks===2)child.disconnect();return proof;
        }),'disconnect result'),/exited without a verified response/);
        assert.equal((await deadline(closed,'disconnect exit'))[0],0);assert.equal(checks,2);
        assert.throws(()=>channel.inspect(),/unavailable/);
        console.log('R7D4C3B real IPC: parent disconnection denies guard and waits for child exit: PASS');
    }finally{if(child.connected)child.disconnect();await deadline(closed,'disconnect cleanup');}
}
async function windows(){
    assert.equal(process.platform,'win32');
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7d4c3b-ipc-')));
    const name='StageS3-2001-02-03T04-05-06-007Z-ab0001',filename=name+'.jsonl',source=path.join(root,name),moved=path.join(root,'Recovered fixture'),final=path.join(root,'Renamed fixture');
    const {establishS3RecordingSessionIdentity}=dist('s3-recording-session-identity');
    const {acquireS3RecordingManagementLease,S3_MANAGEMENT_LOCK_FILENAME}=dist('s3-recording-management-lease');
    const {prepareS3RenameJournal,markS3RenameAttempt,readS3ArchivedManagementJournal,S3_MANAGEMENT_JOURNAL_DIRECTORY}=dist('s3-recording-management-journal');
    const {captureS3RecordingManagementInventory}=dist('s3-recording-management-inventory');
    const data=[{kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
        {kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'2000000000'}].map(e=>JSON.stringify(e)).join('\n')+'\n';
    const audio=Buffer.from('original fixture audio');
    const backend=new DashboardProcess(path.resolve(__dirname,'..'),process.execPath);
    let stopped;
    async function start(){
        const ready=once(backend,'ready');stopped=once(backend,'stopped');backend.start('offline',false,root);
        await deadline(Promise.race([ready,stopped.then(()=>{throw Error('Unexpected backend exit: '+backend.snapshot().log);})]),'owned dashboard startup');
    }
    async function stop(){if(!backend.child)return;backend.stop();assert.equal((await deadline(stopped,'dashboard shutdown'))[0].clean,true,backend.snapshot().log);}
    async function get(route,code){const r=await fetch(BASE+route,{signal:AbortSignal.timeout(10000)});assert.equal(r.status,code,route);return r;}
    async function post(route,body,code=200){const r=await fetch(BASE+'/api/replay/'+route,{method:'POST',headers:{'Content-Type':'application/json',Origin:BASE,'X-S3-Replay-Control':'1'},body:JSON.stringify(body),signal:AbortSignal.timeout(120000)});assert.equal(r.status,code,await (r.status===code?Promise.resolve(''):r.text()));return r;}
    const originals=folder=>{assert.equal(fs.readFileSync(path.join(folder,filename),'utf8'),data);assert.deepEqual(fs.readFileSync(path.join(folder,'Mix.flac')),audio);};
    const recoveryEvidence=report=>({...evidence(root),recovery:{confirmationId:randomUUID(),operationId:report.operationId,inspectionRevision:report.inspectionRevision}});
    try{
        fs.mkdirSync(source);const file=path.join(source,filename);fs.writeFileSync(file,data);fs.writeFileSync(path.join(source,'Mix.flac'),audio);
        const identity=establishS3RecordingSessionIdentity(root,file,()=>{});
        const inv=captureS3RecordingManagementInventory(root,source),lease=acquireS3RecordingManagementLease(root,()=>{});
        const prepared=prepareS3RenameJournal(root,lease,name,path.basename(moved),identity,inv.contentSha256);
        markS3RenameAttempt(root,lease,prepared.revision);fs.renameSync(source,moved);
        const lock=path.join(root,S3_MANAGEMENT_LOCK_FILENAME),journal=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY,lease.operationId);
        await start();await get('/api/replay/status',503);
        const inspection=await deadline(backend.inspectManagement(),'recovery inspection');assert.equal(inspection.status,'classified');
        const proof=recoveryEvidence(inspection),request={kind:'recover',inspection};
        await assert.rejects(backend.executeManagement(request,()=>({...proof,recovery:null})),/exclusion_not_established/);
        // Provider is re-read at actual protected worker boundaries. Deny
        // after a durable settlement exists, before archival cleanup can run.
        let revoked=false;
        await assert.rejects(deadline(backend.executeManagement(request,()=>{
            if(fs.existsSync(path.join(journal,'settlement.json')))revoked=true;
            return revoked?{...proof,conditionsId:'revoked'}:proof;
        }),'revoked worker'),/refused|denied|unavailable/);
        assert.ok(revoked&&fs.existsSync(lock)&&fs.existsSync(path.join(journal,'settlement.json')));originals(moved);
        await get('/api/replay/status',503);await stop();
        console.log('R7D4C3B actual dashboard: provider revocation retains interrupted evidence and refuses replay: PASS');
        await start();const fresh=await backend.inspectManagement();assert.equal(fresh.status,'classified');assert.equal(fresh.phase,'settled');
        const nextProof=recoveryEvidence(fresh);let checks=0;
        const recovered=await deadline(backend.executeManagement({kind:'recover',inspection:fresh},()=>{checks++;return nextProof;}),'protected recovery');
        assert.ok(checks>5);assert.equal(recovered.kind,'recover');assert.equal(readS3ArchivedManagementJournal(moved,recovered.result.operationId).status,'settled');assert.ok(!fs.existsSync(lock));originals(moved);
        const old=await (await post('load',{filename})).json();assert.ok(old.loaded);
        await post('management/rename',{sessionId:identity.sessionId,destinationFolder:path.basename(final),evidence:evidence(root)},405);
        assert.ok(!fs.existsSync(final));
        checks=0;const ordinary=evidence(root);
        const renamed=await deadline(backend.executeManagement({kind:'rename',sessionId:identity.sessionId,destinationFolder:path.basename(final)},()=>{
            if(++checks===8)backend.stop();return ordinary;
        }),'rename during shutdown');
        assert.ok(checks>=8);assert.equal(renamed.kind,'rename');assert.equal((await deadline(stopped,'rename shutdown'))[0].clean,true,backend.snapshot().log);
        originals(final);assert.ok(!fs.existsSync(moved)&&!fs.existsSync(lock));
        assert.equal(readS3ArchivedManagementJournal(final,recovered.result.operationId).status,'settled');
        assert.equal(readS3ArchivedManagementJournal(final,renamed.result.operationId).status,'settled');
        console.log('R7D4C3B actual supervisor, recovery, HTTP isolation, protected rename and shutdown: PASS (hardware NONE)');
    }finally{await stop();fs.rmSync(root,{recursive:true,force:true});}
}
void (async()=>{assert.ok(process.argv.length===2||(process.argv.length===3&&process.argv[2]==='--self-test'));await synthetic();await disconnected();if(process.argv.length===2)await windows();console.log('Stage S3-R7D4C3B management channel: PASS (hardware NONE)');})().catch(error=>{console.error('Stage S3-R7D4C3B FAILED:',error);process.exitCode=1;});
