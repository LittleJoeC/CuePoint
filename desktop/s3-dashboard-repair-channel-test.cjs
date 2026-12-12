'use strict';
// Private disposable test fixtures only. No real recording root, hardware,
// operator authorization, or actual library publication is used here.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawn}=require('node:child_process'),{once}=require('node:events'),{randomUUID}=require('node:crypto');
const {DashboardManagementChannel}=require('./dashboard-management-channel.cjs');
const {DashboardProcess}=require('./dashboard-process.cjs');
const dist=name=>require('../dist/research/s3/'+name+'.js');
const TAG='S3_MANAGEMENT_IPC_V1',NAME='StageS3-2001-02-03T04-05-06-007Z-ab0001';
const BASE='http://127.0.0.1:3768';
const hashA='a'.repeat(64),hashB='b'.repeat(64);
function deadline(task,label,ms=120000){let timer;return Promise.race([task,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label+' timeout')),ms);})]).finally(()=>clearTimeout(timer));}
function evidence(root){return {root,conditionsId:randomUUID(),method:'single_user_authorized',recovery:null};}
async function synthetic(){
    // Real inherited IPC, synthetic in-process control with no file writer.
    const modulePath=require.resolve('../dist/research/s3/s3-dashboard-management-channel.js');
    const program=`const {attachS3DashboardManagementChannel}=require(${JSON.stringify(modulePath)});
        let finish,active=null,stopping=false;const stopped=new Promise(r=>finish=r);
        function stop(){stopping=true;if(!active)finish();}
        function track(action){active=action();return active.finally(()=>{active=null;if(stopping)finish();});}
        const control={management:{inspect:async()=>({status:'idle',reason:null}),
          assessRepair(selector,choice){return track(async()=>{console.log('ASSESSING');await new Promise(r=>setTimeout(r,20));
            return {status:'assessed',assessmentRevision:'a'.repeat(64),recordingFilename:selector.name,sessionId:selector.sessionId,choice,
              mutationAuthorized:false,timingAuthorized:false};});},
          async previewArtworkRepair(assessmentRevision){return {status:'previewed',assessmentRevision:assessmentRevision==='f'.repeat(64)?'a'.repeat(64):assessmentRevision,
            previewRevision:'b'.repeat(64),mutationAuthorized:false,timingAuthorized:false};},
          async reconstructionSources(owner){return {status:'available',recordings:[],refusedCount:0,
            audio:owner===null?null:{owner,status:'missing',reason:'no_audio_in_session',candidates:[]}};},
          async reconstructionPreview(request){return {status:'refused',reason:'fixture_preview_refused'};},
          async applyReconstructionCalibrations(draftId){return {status:'refused',draftId,reason:'fixture_draft_refused'};},
          async closeReconstructionAudition(){return {status:'closed'};},
          execute(request,read,check){return track(async()=>{for(let i=0;i<4;i++){read();await check();read();}
            return {kind:request.kind,result:{fixture:true}};});}},stop,stopped};
        const input=require('node:readline').createInterface({input:process.stdin});input.on('line',stop);input.on('close',stop);
        stopped.then(()=>input.close());attachS3DashboardManagementChannel(control);console.log('READY');`;
    const child=spawn(process.execPath,['-e',program,'--','--desktop'],{stdio:['pipe','pipe','inherit','ipc'],windowsHide:true,shell:false});
    child.stdin.on('error',()=>{});const closed=once(child,'close');
    const root='C:\\Synthetic recording root',channel=new DashboardManagementChannel(child,root);
    try{
        await deadline(new Promise(resolve=>{child.stdout.on('data',b=>{if(String(b).includes('READY'))resolve();});}),'synthetic ready');
        assert.deepEqual(await channel.inspect(),{status:'idle',reason:null});
        assert.throws(()=>channel.reconstructionSources('../Mix.wav'),/selector invalid/);
        assert.deepEqual(await channel.reconstructionSources(null),{status:'available',recordings:[],refusedCount:0,audio:null});
        assert.deepEqual((await channel.reconstructionSources(NAME+'.jsonl')).audio,{owner:NAME+'.jsonl',status:'missing',reason:'no_audio_in_session',candidates:[]});
        const selected={sessionId:randomUUID()},originalId=selected.sessionId;
        assert.throws(()=>channel.assessRepair({...selected,settingsFile:'untrusted'}),/selector invalid/);
        assert.throws(()=>channel.assessRepair(selected,''),/choice invalid/);
        assert.throws(()=>channel.previewArtworkRepair('invalid'),/revision invalid/);
        const assessing=channel.assessRepair(selected,'Mix.wav');selected.sessionId=randomUUID();
        assert.throws(()=>channel.inspect(),/already active/);
        const report=await assessing;assert.equal(report.sessionId,originalId);assert.equal(report.choice,'Mix.wav');
        assert.equal((await channel.assessRepair({name:'Fixture.jsonl'})).recordingFilename,'Fixture.jsonl');
        const preview=await channel.previewArtworkRepair(report.assessmentRevision);assert.equal(preview.previewRevision,hashB);
        await assert.rejects(channel.previewArtworkRepair('f'.repeat(64)),/response unverified/);
        const selection={owner:NAME+'.jsonl',audio:'Mix.wav',segments:[NAME+'.jsonl','StageS3-second.jsonl']};
        assert.throws(()=>channel.reconstructionPreview({...selection,segments:[selection.owner,selection.owner]}),/selection invalid/);
        assert.throws(()=>channel.reconstructionPreview({...selection,audio:'../Mix.wav'}),/selection invalid/);
        assert.deepEqual(await channel.reconstructionPreview(selection),{status:'refused',reason:'fixture_preview_refused'});
        const draftId=randomUUID();assert.throws(()=>channel.applyReconstructionCalibrations('invalid'),/draft ID invalid/);
        assert.deepEqual(await channel.applyReconstructionCalibrations(draftId),{status:'refused',draftId,reason:'fixture_draft_refused'});
        assert.deepEqual(await channel.closeReconstructionAudition(),{status:'closed'});
        // Bypass supervisor validation to test the independent child checks.
        async function raw(kind,request,extra={}){
            const id=randomUUID();
            const response=new Promise(resolve=>{
                const read=m=>{if(m.id===id){child.off('message',read);resolve(m);}};child.on('message',read);
            });
            child.send({tag:TAG,kind,id,request,...extra});
            return deadline(response,'invalid private request');
        }
        for(const request of [{owner:'../Mix.wav'},{owner:null,path:'untrusted'},{}]){
            const result=await raw('reconstruction_sources',request);assert.equal(result.kind,'failed');
        }
        for(const request of [{...selection,segments:[selection.owner,selection.owner]},{...selection,audio:'../Mix.wav'},{...selection,path:'untrusted'}]){
            const result=await raw('reconstruction_preview',request);assert.equal(result.kind,'failed');
        }
        for(const request of [{draftId:'invalid'},{draftId,offsetNs:'0'},{draftId,path:'untrusted'}]){
            const result=await raw('apply_reconstruction_calibrations',request);assert.equal(result.kind,'failed');
        }
        for(const result of [
            await raw('assess_repair',{selector:{sessionId:originalId},settingsFile:'untrusted'}),
            await raw('assess_repair',{selector:{sessionId:originalId,name:'other'}}),
            await raw('preview_artwork',{assessmentRevision:hashA,assessment:{}}),
            await raw('preview_artwork',{assessmentRevision:hashA},{evidence:{}})]){
            assert.equal(result.kind,'failed');assert.match(result.reason,/management_repair_/);
        }
        const operations=[{kind:'rename',sessionId:originalId,destinationFolder:'Fixture'},{kind:'recover',inspection:{}},
            {kind:'recover_artwork',inspection:{},disposition:null},
            {kind:'publish_artwork',sessionId:originalId,assessmentRevision:hashA,previewRevision:hashB},
            {kind:'establish_identity',recordingFilename:NAME+'.jsonl',assessmentRevision:hashA},
            {kind:'recover_identity',inspection:{}}];
        for(const operation of operations){
            let guards=0;const authority=evidence(root);
            assert.equal((await channel.execute(operation,()=>{guards++;return authority;})).kind,operation.kind);
            assert.equal(guards,5);
        }
        let checks=0;const proof=evidence(root);
        await assert.rejects(channel.execute(operations[3],()=>++checks<3?proof:{...proof,conditionsId:randomUUID()}),/refused|unavailable/);
        console.log('R7E2B5C3B private IPC selectors, revision binding, injected paths/reports refusal, artwork dispatch and live authority: PASS');
        const admitted=new Promise(resolve=>{const seen=b=>{if(String(b).includes('ASSESSING')){child.stdout.off('data',seen);resolve();}};child.stdout.on('data',seen);});
        const final=channel.assessRepair({sessionId:originalId});await deadline(admitted,'assessment admitted');child.stdin.end('quit\n');
        assert.equal((await final).sessionId,originalId);assert.equal((await deadline(closed,'synthetic shutdown'))[0],0);
        console.log('R7E2B5C3B read-only command result survives cooperative shutdown: PASS');
    }finally{if(child.exitCode===null&&child.signalCode===null){child.stdin.end('quit\n');await deadline(closed,'synthetic cleanup');}}
}
async function windows(){
    assert.equal(process.platform,'win32');
    const temporary=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7e2b5c3b-'))),root=path.join(temporary,'Recordings');
    const folder=path.join(root,NAME),filename=NAME+'.jsonl',file=path.join(folder,filename),settingsFile=path.join(temporary,'studio-libraries.json');
    const {readS3RecordingSessionIdentity}=dist('s3-recording-session-identity');
    const {acquireS3RecordingManagementLease,S3_MANAGEMENT_LOCK_FILENAME}=dist('s3-recording-management-lease');
    const {S3_MANAGEMENT_JOURNAL_DIRECTORY}=dist('s3-recording-management-journal');
    const {captureS3RecordingManagementInventory}=dist('s3-recording-management-inventory');
    const {encodeS3ArtworkOperationRecord:encode,hashS3ArtworkOperationRecord:hash}=dist('s3-recording-artwork-operation-contract');
    const {readS3VersionedArchivedManagementJournal}=dist('s3-recording-operation-journal');
    const data=Buffer.from([{kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
        {kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'2000000000'}].map(x=>JSON.stringify(x)).join('\n')+'\n');
    const backend=new DashboardProcess(path.resolve(__dirname,'..'),process.execPath);let stopped;
    async function start(){const ready=once(backend,'ready');stopped=once(backend,'stopped');backend.start('offline',false,root,settingsFile);
        await deadline(Promise.race([ready,stopped.then(()=>{throw Error('Unexpected backend exit: '+backend.snapshot().log);})]),'owned dashboard startup');}
    async function stop(){if(!backend.child)return;backend.stop();assert.equal((await deadline(stopped,'dashboard shutdown'))[0].clean,true,backend.snapshot().log);}
    async function status(code){const r=await fetch(BASE+'/api/replay/status',{signal:AbortSignal.timeout(10000)});assert.equal(r.status,code);}
    try{
        fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(file,data);
        fs.writeFileSync(settingsFile,JSON.stringify({version:1,localLibraries:[],associations:[]}));
        assert.throws(()=>backend.assessRepair({name:filename}),/Offline dashboard unavailable/);
        await start();await status(200);
        const legacy=await deadline(backend.assessRepair({name:filename}),'actual legacy assessment');
        assert.equal(legacy.status,'assessed',JSON.stringify(legacy));assert.equal(legacy.sessionId,null);
        const establish={kind:'establish_identity',recordingFilename:filename,assessmentRevision:legacy.assessmentRevision};
        const authorization={...evidence(root),identityEstablishment:{confirmationId:randomUUID(),recordingFilename:filename,assessmentRevision:legacy.assessmentRevision}};
        let checks=0;
        // Revoke after the manifest exists. The actual writer must preserve
        // the recorded proposal and attempt; restarting is not auto-recovery.
        await assert.rejects(deadline(backend.executeManagement(establish,()=>{
            checks++;if(fs.existsSync(path.join(folder,'session.json')))throw Error('test revoke after identity creation');return authorization;
        }),'actual interrupted identity establishment'),/refused|denied|unavailable/);
        assert.ok(checks>5&&fs.existsSync(path.join(folder,'session.json')));
        await status(503);await stop();await start();await status(503);
        const inspection3=await deadline(backend.inspectManagement(),'actual V3 inspection');
        assert.equal(inspection3.status,'classified',JSON.stringify(inspection3));assert.equal(inspection3.version,3);assert.equal(inspection3.outcome,'completed');
        const recover3={kind:'recover_identity',inspection:inspection3};
        const authority3={...evidence(root),recovery:{confirmationId:randomUUID(),operationId:inspection3.operationId,inspectionRevision:inspection3.inspectionRevision,
            identityOutcome:{proposedSessionId:inspection3.proposedSessionId,
                establishedSessionId:inspection3.establishedSessionId,outcome:inspection3.outcome}}};
        await assert.rejects(backend.executeManagement(recover3,()=>({...authority3,recovery:{...authority3.recovery,identityOutcome:{...authority3.recovery.identityOutcome,outcome:'not_created'}}})),/outcome_not_confirmed/);
        const receipt=await deadline(backend.executeManagement(recover3,()=>authority3),'actual V3 recovery');
        assert.equal(receipt.kind,'recover_identity');assert.equal(receipt.result.establishedSessionId,inspection3.establishedSessionId);
        const verified3=readS3VersionedArchivedManagementJournal(folder,inspection3.operationId);
        assert.equal(verified3.status,'available');assert.equal(verified3.version,3);assert.equal(verified3.journal.contentSha256,receipt.result.historySha256);
        assert.deepEqual(fs.readdirSync(root),[NAME]);await status(200);
        const admitted=readS3RecordingSessionIdentity(folder);assert.equal(admitted.status,'available');
        const identity=admitted.identity,before=captureS3RecordingManagementInventory(root,folder);
        assert.equal(identity.sessionId,inspection3.establishedSessionId);
        console.log('R7E3A5 actual private IPC establishment, revocation after manifest creation, explicit V3 recovery and clean root: PASS');
        const assessment=await deadline(backend.assessRepair({sessionId:identity.sessionId}),'actual assessment');
        assert.equal(assessment.status,'assessed',JSON.stringify(assessment));assert.equal(assessment.sessionId,identity.sessionId);
        assert.equal(assessment.mutationAuthorized,false);assert.equal(assessment.timingAuthorized,false);
        const preview=await deadline(backend.previewArtworkRepair(assessment.assessmentRevision),'actual preview refusal');
        assert.equal(preview.status,'refused'); // No metadata in this fixture.
        assert.notEqual(preview.reason,'repair_evidence_assessment_not_accepted');
        const request={kind:'publish_artwork',sessionId:identity.sessionId,assessmentRevision:assessment.assessmentRevision,previewRevision:hashB};
        const proof={...evidence(root),publication:{confirmationId:randomUUID(),sessionId:request.sessionId,
            assessmentRevision:request.assessmentRevision,previewRevision:request.previewRevision}};
        await assert.rejects(backend.executeManagement(request,()=>proof),/preview_not_accepted/);
        assert.deepEqual(captureS3RecordingManagementInventory(root,folder),before);assert.deepEqual(fs.readdirSync(root),[NAME]);
        await status(200);await stop();
        console.log('R7E2B5C3B actual dashboard configuration, assessment worker, missing preview publication refusal and clean root: PASS');

        // Private fixture simulates an abandoned, prepared V2 operation. No
        // previous writer is running and no image has been staged/published.
        const meta=Buffer.from('synthetic bound metadata');fs.writeFileSync(path.join(folder,NAME+'.metadata.json'),meta);
        const inv=captureS3RecordingManagementInventory(root,folder),lease=acquireS3RecordingManagementLease(root,()=>{}),id=lease.operationId;
        const image=Buffer.from('synthetic planned image'),imageName='recovered-'+randomUUID()+'-1-'+hash(image)+'.jpg';
        const manifest=Buffer.from('synthetic planned manifest');
        const plan={format:'StageS3-artwork-publication-plan',version:1,operationId:id,observedTracks:1,capturedPreserved:0,candidateTracks:1,
            unavailableTracks:0,manifestObservedTracks:1,entries:[{name:'manifest.json',bytes:manifest.length,sha256:hash(manifest)},
                {name:imageName,bytes:image.length,sha256:hash(image)}]};
        const pb=encode(plan),intent=encode({format:'StageS3-recording-management-journal',version:2,operationId:id,recordedUtc:new Date().toISOString(),
            kind:'artwork_publication',phase:'intent',folderName:NAME,directoryIdentity:inv.directoryIdentity,identity,
            inventorySha256:inv.contentSha256,inventoryRevision:inv.revision,assessmentRevision:hashA,previewRevision:hashB,
            metadataSha256:hash(meta),telemetrySha256:identity.telemetry.sha256,settingsRevision:'c'.repeat(64),manifestSha256:hash(manifest),planSha256:hash(pb),planBytes:pb.length});
        const journal=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY,id);fs.mkdirSync(journal,{recursive:true});
        fs.writeFileSync(path.join(journal,'plan.json'),pb);fs.writeFileSync(path.join(journal,'intent.json'),intent);
        await start();await status(503);
        const inspection=await deadline(backend.inspectManagement(),'actual artwork inspection');
        assert.equal(inspection.status,'classified',JSON.stringify(inspection));assert.equal(inspection.version,2);assert.equal(inspection.outcome,'not_attempted');
        const confirmation={...evidence(root),recovery:{confirmationId:randomUUID(),operationId:id,inspectionRevision:inspection.inspectionRevision,
            artworkDisposition:null}};
        const recovery={kind:'recover_artwork',inspection,disposition:null};
        await assert.rejects(backend.executeManagement(recovery,()=>({...confirmation,recovery:{...confirmation.recovery,artworkDisposition:'retain_unpublished'}})),/disposition_not_confirmed/);
        let guards=0;const done=await deadline(backend.executeManagement(recovery,()=>{guards++;return confirmation;}),'actual artwork recovery');
        assert.equal(done.kind,'recover_artwork');assert.equal(done.result.operationId,id);assert.ok(guards>5);
        const archive=readS3VersionedArchivedManagementJournal(folder,id);assert.equal(archive.status,'available');assert.equal(archive.version,2);
        assert.equal(archive.journal.settlement.outcome,'not_attempted');assert.equal(done.result.historySha256,archive.journal.contentSha256);
        assert.deepEqual(fs.readdirSync(root),[NAME]);assert.ok(!fs.existsSync(path.join(root,S3_MANAGEMENT_LOCK_FILENAME)));
        assert.deepEqual(fs.readFileSync(file),data);assert.deepEqual(fs.readFileSync(path.join(folder,NAME+'.metadata.json')),meta);
        assert.ok(!fs.existsSync(path.join(folder,NAME+'.recovered-artwork')));await status(200);await stop();
        console.log('R7E2B5C3B actual V2 inspection, disposition refusal, authorized worker recovery, portable history and replay admission: PASS');
    }finally{await stop();fs.rmSync(temporary,{recursive:true,force:true});}
}
void(async()=>{
    assert.ok(process.argv.length===2||(process.argv.length===3&&process.argv[2]==='--self-test'));
    await synthetic();if(process.argv.length===2)await windows();
    console.log('Stage S3-R7E2B5C3B trusted repair management channel: PASS (hardware NONE)');
})().catch(error=>{console.error('Stage S3-R7E2B5C3B FAILED:',error);process.exitCode=1;});
