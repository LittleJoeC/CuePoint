'use strict';
// R7D4C3A: actual offline HTTP listener and trusted IN-PROCESS control.
// No command-line recording path, browser authorization or hardware. Every
// mutation is confined to a new disposable fixture created by this test.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const http=require('node:http'),{spawn}=require('node:child_process'),{randomUUID}=require('node:crypto');
const BASE='http://127.0.0.1:3768',NAME='StageS3-2001-02-03T04-05-06-007Z-ab0001',FILE=NAME+'.jsonl';
const FIRST='Recovered fixture',SECOND='Renamed fixture',THIRD='Shutdown fixture';
const dist=name=>require('../dist/research/s3/'+name+'.js');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function run(){
    assert.equal(process.platform,'win32','Windows integration test required');
    assert.deepEqual(process.argv.slice(2),['--fixture-child']);
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7d4c3a-http-')));
    const source=path.join(root,NAME),first=path.join(root,FIRST),second=path.join(root,SECOND),third=path.join(root,THIRD);
    const {acquireS3RecordingManagementLease,S3_MANAGEMENT_LOCK_FILENAME}=dist('s3-recording-management-lease');
    const {prepareS3RenameJournal,markS3RenameAttempt,readS3ArchivedManagementJournal,S3_MANAGEMENT_JOURNAL_DIRECTORY}=dist('s3-recording-management-journal');
    const {captureS3RecordingManagementInventory}=dist('s3-recording-management-inventory');
    const {establishS3RecordingSessionIdentity}=dist('s3-recording-session-identity');
    const {runS3OfflineReplayDashboard}=dist('s3-dashboard-offline-replay-server');
    const telemetry=[{kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
        {kind:'connected',generation:1,deviceToken:'test',bootstrapSnapshot:true,localElapsedNs:'0'},
        {kind:'beatInfo',generation:1,deviceToken:'test',deck:'A',beat:1,bpm:120,samplesRaw:16000,verifiedLive:true,localElapsedNs:'1000000000'},
        {kind:'finished',generation:1,recordsBeforeFinish:3,localElapsedNs:'2000000000'}].map(e=>JSON.stringify(e)).join('\n')+'\n';
    const pcm=Buffer.alloc(44+64000);pcm.write('RIFF',0);pcm.writeUInt32LE(pcm.length-8,4);pcm.write('WAVEfmt ',8);
    pcm.writeUInt32LE(16,16);pcm.writeUInt16LE(1,20);pcm.writeUInt16LE(1,22);pcm.writeUInt32LE(16000,24);
    pcm.writeUInt32LE(32000,28);pcm.writeUInt16LE(2,32);pcm.writeUInt16LE(16,34);pcm.write('data',36);pcm.writeUInt32LE(64000,40);
    let control,slow;
    const get=async(route,code=200)=>{const res=await fetch(BASE+route,{signal:AbortSignal.timeout(10000)});assert.equal(res.status,code,route);return res;};
    const post=async(route,body,code=200)=>{const res=await fetch(BASE+'/api/replay/'+route,{method:'POST',headers:{'Content-Type':'application/json',Origin:BASE,'X-S3-Replay-Control':'1'},body:JSON.stringify(body),signal:AbortSignal.timeout(120000)});const t=await res.text();assert.equal(res.status,code,route+': '+t.slice(0,1000));return code===200?JSON.parse(t):t;};
    const checkOriginal=folder=>{assert.equal(fs.readFileSync(path.join(folder,FILE),'utf8'),telemetry);assert.deepEqual(fs.readFileSync(path.join(folder,'Mix.wav')),pcm);};
    try{
        fs.mkdirSync(source);fs.writeFileSync(path.join(source,FILE),telemetry);fs.writeFileSync(path.join(source,'Mix.wav'),pcm);
        const identity=establishS3RecordingSessionIdentity(root,path.join(source,FILE),()=>{});
        // Construct an interrupted operation in the PRIVATE fixture. No live
        // owner retains the lease, and no competing application uses this root.
        const inventory=captureS3RecordingManagementInventory(root,source),lease=acquireS3RecordingManagementLease(root,()=>{});
        const prepared=prepareS3RenameJournal(root,lease,NAME,FIRST,identity,inventory.contentSha256);
        markS3RenameAttempt(root,lease,prepared.revision);fs.renameSync(source,first);
        for(const key of Object.keys(process.env))if(['S3_DESKTOP_RECORDING_ROOT','S3_DESKTOP_LIBRARY_SETTINGS','S3_DESKTOP_REPLAY_RUNTIME'].includes(key.toUpperCase()))delete process.env[key];
        process.env.S3_DESKTOP_RECORDING_ROOT=root;process.argv.push('--desktop');
        control=await runS3OfflineReplayDashboard();assert.ok(control);
        await get('/',200);await get('/api/replay/status',503);await post('load',{filename:FILE},503);
        const inspection=await control.management.inspect();assert.equal(inspection.status,'classified');assert.equal(inspection.outcome,'completed');
        await get('/api/replay/recordings',503);
        const evidence={root,conditionsId:randomUUID(),method:'operator_verified_exclusion',exclusiveAccessEstablished:true,recovery:null};
        const recovery={...evidence,recovery:{confirmationId:randomUUID(),operationId:inspection.operationId,inspectionRevision:inspection.inspectionRevision,previousOwnerExcluded:true,competingRecoveryExcluded:true}};
        const recovered=await control.management.execute({kind:'recover',inspection},()=>recovery);
        assert.equal(recovered.kind,'recover');assert.equal(readS3ArchivedManagementJournal(first,recovered.result.operationId).status,'settled');
        checkOriginal(first);assert.ok(!fs.existsSync(path.join(root,S3_MANAGEMENT_LOCK_FILENAME)));
        let status=await post('load',{filename:FILE});assert.equal(status.loaded,true);assert.equal(status.audioSource.status,'available');const oldToken=status.sessionToken;
        // A browser cannot mint evidence or invoke mutation endpoints.
        await post('management/rename',{sessionId:identity.sessionId,destinationFolder:SECOND,evidence},405);
        assert.ok(fs.existsSync(first)&&!fs.existsSync(second));
        console.log('R7D4C3A HTTP pending startup blocks replay, trusted recovery restores admission, untrusted mutation route refused: PASS');

        // Hold an admitted request body open. The lifecycle must close new
        // admission but not settle management until the old command drains.
        let finishSlow;const slowReply=new Promise((resolve,reject)=>{
            slow=http.request(BASE+'/api/replay/load',{method:'POST',headers:{'Content-Type':'application/json',Origin:BASE,'X-S3-Replay-Control':'1'}},res=>{res.resume();res.once('end',()=>resolve(res.statusCode));});
            slow.on('error',reject);slow.setTimeout(30000,()=>slow.destroy(Error('slow command timeout')));
            finishSlow=()=>slow.end('}');slow.write('{');
        });
        void slowReply.catch(()=>{});await sleep(100);await get('/api/replay/status');
        const request={kind:'rename',sessionId:identity.sessionId,destinationFolder:SECOND};
        const moving=control.management.execute(request,()=>evidence);void moving.catch(()=>{});
        assert.throws(()=>control.management.inspect(),/not_available/);
        try{
            await get('/',200);await get('/api/replay/status',503);await post('load',{filename:FILE},503);
            assert.ok(fs.existsSync(first)&&!fs.existsSync(second),'move occurred before command drain');
        }finally{finishSlow();}
        assert.ok([400,503].includes(await slowReply));slow=null;
        const moved=await moving;assert.equal(moved.kind,'rename');assert.ok(!fs.existsSync(first)&&fs.existsSync(second));
        status=await (await get('/api/replay/status')).json();assert.equal(status.loaded,false);assert.notEqual(status.sessionToken,oldToken);
        await get('/api/replay/audio/'+oldToken,404);
        const listing=await (await get('/api/replay/recordings')).json();assert.ok(listing.recordings.some(x=>x.name===FILE&&x.bytes===Buffer.byteLength(telemetry)));
        status=await post('load',{filename:FILE});assert.equal(status.audioSource.status,'available');checkOriginal(second);
        assert.equal(readS3ArchivedManagementJournal(second,moved.result.operationId).status,'settled');
        assert.equal(readS3ArchivedManagementJournal(second,recovered.result.operationId).status,'settled');
        console.log('R7D4C3A HTTP admitted-command drain, static dashboard availability, physical rename, fresh catalog, stale epoch and reload: PASS');

        let checks=0,stopping=false;
        const final=await control.management.execute({kind:'rename',sessionId:identity.sessionId,destinationFolder:THIRD},()=>{
            if(++checks===5){stopping=true;control.stop();}
            return evidence;
        });
        assert.ok(stopping);await control.stopped;assert.equal(final.kind,'rename');checkOriginal(third);
        assert.ok(!fs.existsSync(path.join(root,S3_MANAGEMENT_LOCK_FILENAME))&&!fs.existsSync(path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY)));
        assert.equal(readS3ArchivedManagementJournal(third,final.result.operationId).status,'settled');
        console.log('R7D4C3A actual dashboard shutdown waits for active management and portable history: PASS');
        console.log('Stage S3-R7D4C3A dashboard management HTTP integration: PASS (hardware NONE)');
    }finally{
        slow?.destroy();
        if(control){control.stop();await control.stopped;}
        fs.rmSync(root,{recursive:true,force:true});
    }
}
if(process.argv[2]==='--fixture-child')run().catch(error=>{console.error('Stage S3-R7D4C3A HTTP FAILED:',error);process.exitCode=1;});
else{
    assert.equal(process.argv.length,2,'No recording paths accepted');
    const child=spawn(process.execPath,[__filename,'--fixture-child'],{stdio:['pipe','inherit','inherit'],windowsHide:true,shell:false});
    child.stdin.on('error',()=>{});child.once('error',error=>{console.error(error);process.exitCode=1;});
    child.once('close',(code,signal)=>{child.stdin.destroy();if(code!==0){console.error('Stage S3-R7D4C3A HTTP FAILED: '+String(signal??code));process.exitCode=1;}});
}
