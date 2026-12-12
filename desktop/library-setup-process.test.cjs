'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {LibrarySetupProcess}=require('./library-setup-process.cjs');
if(process.argv.includes('--fixture')){
  const {randomUUID}=require('node:crypto');
  let download=null, maintenance=null;
  const art=(overrides={})=>({status:'complete',installed:1,replaced:0,unchanged:0,unavailable:0,retained:0,countsComplete:true,reason:null,timingAuthorized:false,...overrides});
  process.on('message',m=>{
    if(m.op==='close'){process.disconnect();return;}
    if(m.args?.mode==='hang')return;
    if(m.args?.mode==='bad'){process.send({id:m.id+1,ok:true,view:{}});return;}
    if(m.args?.mode==='exit'){process.disconnect();return;}
    if(m.args?.mode==='refuse'){process.send({id:m.id,ok:false,error:'Fixture refusal'});return;}
    const view={localLibraries:[],remoteLibraries:[],savedAssociations:[],timingAuthorized:false,remotePhase:'offline'};
    if(m.op==='maintenance-list-backups')view.maintenance={kind:'backups',backups:[]};
    if(m.args?.mode==='wrong-kind')view.maintenance={kind:'cancelled',planId:m.args.planId};
    if(m.args?.mode==='unexpected-bytes')view.maintenance={kind:'backups',backups:[],bytes:[1,2,3]};
    if(m.op==='maintenance-prepare-update'){
      maintenance={planId:randomUUID(),operation:'update',configurationId:m.args.configurationId,databasePath:path.join(os.tmpdir(),'Engine Library','Database2','m.db'),
        previousSha256:'b'.repeat(64),previousBytes:4096,candidateSha256:'a'.repeat(64),candidateBytes:4096,sourceName:'A (SD)',backupName:null,expiresAt:Date.now()+300000,timingAuthorized:false};
      view.maintenance={kind:'preview',preview:{...maintenance}};
    }
    if(m.op==='maintenance-execute'&&maintenance){
      const a=maintenance;maintenance=null;
      const recoveryBackupName=`m.db.${a.configurationId}.20261125T120000000Z.${randomUUID()}.${a.previousSha256}.bak`;
      view.maintenance={kind:'executed',recoveryBackupName,outgoingCheckpoint:'verified',artwork:art(),result:{status:'replaced',databasePath:a.databasePath,previousSha256:a.previousSha256,currentSha256:a.candidateSha256,currentInformationUuid:randomUUID(),backupName:recoveryBackupName,timingAuthorized:false}};
      if(m.args.mode==='wrong-recovery')view.maintenance.recoveryBackupName=recoveryBackupName.replace(a.configurationId,randomUUID());
      if(m.args.mode==='wrong-hash')view.maintenance.result.currentSha256='c'.repeat(64);
      if(m.args.mode==='wrong-checkpoint')view.maintenance.outgoingCheckpoint='database-unreadable';
      if(m.args.mode==='progress'){
        process.send({id:m.id,progress:{total:1,processed:0,retrieved:0,unavailable:0,bytes:0}});
        process.send({id:m.id,progress:{total:1,processed:1,retrieved:1,unavailable:0,bytes:120}});
      }
    }
    if(m.op==='download-prepare'){
      const {deviceToken,sourceName,remoteUuid,selectedFolder}=m.args;
      download={planId:randomUUID(),configurationId:randomUUID(),selectedFolder,
        databasePath:path.join(selectedFolder,'Engine Library','Database2','m.db'),deviceToken,sourceName,informationUuid:remoteUuid,
        sha256:'a'.repeat(64),imageBytes:4096,expiresAt:Date.now()+300000,timingAuthorized:false};
      view.download={kind:'preview',preview:{...download}};
      if(m.args.mode==='wrong-source')view.download.preview.sourceName='Other (SD)';
      if(m.args.mode==='bytes')view.download.preview.bytes=[1,2,3];
    }
    if(m.op==='download-cancel'){
      view.download={kind:'cancelled',planId:m.args.planId};download=null;
    }
    if(m.op==='download-execute'&&download){
      const d=download,c={configurationId:d.configurationId,selectedFolder:d.selectedFolder};
      const installation={configuration:c,databasePath:d.databasePath,artworkFolder:path.join(c.selectedFolder,'Engine Library','Artwork'),
        backupName:`m.db.${c.configurationId}.20261125T120000000Z.${randomUUID()}.${d.sha256}.bak`,sha256:d.sha256,
        informationUuid:d.informationUuid,imageBytes:d.imageBytes,timingAuthorized:false};
      view.download={kind:'executed',planId:m.args.planId,installation,initialCheckpoint:'verified',artwork:art()};
      view.localLibraries=[{...c,databasePath:d.databasePath,informationUuid:d.informationUuid,status:'ready'}];
      view.savedAssociations=[{deviceToken:d.deviceToken,sourceName:d.sourceName,remoteInformationUuid:d.informationUuid,
        localConfigurationId:c.configurationId,localInformationUuid:d.informationUuid,localDatabasePath:d.databasePath}];
      if(m.args.mode==='wrong-backup')installation.backupName=installation.backupName.replace(c.configurationId,randomUUID());
      if(m.args.mode==='missing-association')view.savedAssociations=[];
      if(m.args.mode==='null-association')view.savedAssociations=[null];
      if(m.args.mode==='wrong-artwork')view.download.artwork.timingAuthorized=true;
      if(m.args.mode==='wrong-checkpoint')view.download.initialCheckpoint='unavailable';
      if(m.args.mode==='partial')view.download.artwork=art({status:'partial',unavailable:1,reason:'Missing artwork'});
      if(m.args.mode==='progress'||m.args.mode==='bad-progress'||m.args.mode==='duplicate-progress'||m.args.mode==='stall-progress'||m.args.mode==='long-progress'){
        const send=(progress,id=m.id)=>process.send({id,progress});
        const initial={total:2,processed:0,retrieved:0,unavailable:0,bytes:0};
        send(initial,m.args.mode==='bad-progress'?m.id+1:m.id);
        download=null;
        if(m.args.mode==='bad-progress'||m.args.mode==='stall-progress')return;
        if(m.args.mode==='duplicate-progress'){send(initial);return;}
        if(m.args.mode==='long-progress'){
          send({...initial,processed:1,retrieved:1,bytes:120});
          setTimeout(()=>send({...initial,processed:2,retrieved:1,unavailable:1,bytes:120}),50);
          return;
        }
        setTimeout(()=>send({...initial,processed:1,retrieved:1,bytes:120}),110);
        setTimeout(()=>send({...initial,processed:2,retrieved:1,unavailable:1,bytes:120}),220);
        view.download.artwork=art({status:'partial',unavailable:1,reason:'Missing artwork'});
        setTimeout(()=>process.send({id:m.id,ok:true,view}),330);return;
      }
      download=null;
    }
    if(m.args?.mode==='unexpected-download')view.download={kind:'cancelled',planId:randomUUID()};
    setTimeout(()=>process.send({id:m.id,ok:true,view}),m.args?.mode==='slow'?80:0);
  });
}else{
  const fixture=(options={})=>new LibrarySetupProcess(__dirname,process.execPath,{spawnChild:(exe,_args,opts)=>spawn(exe,[__filename,'--fixture'],opts),requestMs:3000,stopMs:1000,...options});
  const settings=path.join(os.tmpdir(),'unused-studio-libraries.json');
  test('private IPC round trip, ordinary refusal, one request, close and reopen',async()=>{
    const p=fixture();try{
      assert.equal((await p.open(settings)).remotePhase,'offline');
      await assert.rejects(p.open(settings),/already running/);
      await assert.rejects(p.request('unknown'),/Unsupported/);
      await assert.rejects(p.request('refresh-local',{mode:'refuse'}),/Fixture refusal/);
      const pending=p.request('refresh-local',{mode:'slow'});
      await assert.rejects(p.request('snapshot'),/already in progress/);
      await assert.rejects(p.close(),/current/);
      assert.equal((await pending).timingAuthorized,false);
      assert.equal((await p.request('refresh-remote')).timingAuthorized,false);
      assert.deepEqual(await p.close(),{code:0,signal:null});assert.equal(p.child,null);
      await p.open(settings);
    }finally{await p.close();}
  });
  test('invalid response, unexpected IPC disconnect and timeout retire child',async()=>{
    for(const mode of ['bad','exit','hang']){
      const p=fixture();try{
        await p.open(settings);p.requestMs=100;
        await assert.rejects(p.request('refresh-local',{mode}),/Invalid|disconnected|exited|timed out/);
        await p.close();assert.equal(p.child,null);
      }finally{await p.close();}
    }
  });
  test('maintenance IPC permits only operation-specific response shapes',async()=>{
    const configurationId=require('node:crypto').randomUUID();
    for(const mode of ['wrong-kind','unexpected-bytes']){
      const p=fixture();try{
        await p.open(settings);
        const good=await p.request('maintenance-list-backups',{configurationId});
        assert.deepEqual(good.maintenance,{kind:'backups',backups:[]});
        await assert.rejects(p.request('maintenance-list-backups',{configurationId,mode}),/Invalid library setup response/);
        await p.close();assert.equal(p.child,null);
      }finally{await p.close();}
    }
  });
  test('download IPC validates preview, cancellation, installation and association against approval',async()=>{
    const {randomUUID}=require('node:crypto');
    const args={deviceToken:randomUUID(),sourceName:'A (SD)',remoteUuid:randomUUID(),selectedFolder:path.join(os.tmpdir(),'New Library')};
    const p=fixture();try{
      await p.open(settings);
      const cancelled=(await p.request('download-prepare',args)).download.preview;
      assert.equal((await p.request('download-cancel',{planId:cancelled.planId})).download.planId,cancelled.planId);
      const approved=(await p.request('download-prepare',args)).download.preview;
      const done=await p.request('download-execute',{planId:approved.planId,confirmed:true,writersClosed:true});
      assert.equal(done.download.installation.configuration.configurationId,approved.configurationId);
      assert.equal(done.savedAssociations[0].localConfigurationId,approved.configurationId);
      assert.equal(Object.hasOwn(await p.request('snapshot'),'download'),false);
    }finally{await p.close();}
    for(const mode of ['wrong-source','bytes','wrong-backup','missing-association','null-association','unexpected-download','wrong-artwork','wrong-checkpoint']){
      const q=fixture();try{
        await q.open(settings);
        if(mode==='unexpected-download')await assert.rejects(q.request('snapshot',{mode}),/Invalid library setup response/);
        else if(mode==='wrong-source'||mode==='bytes')await assert.rejects(q.request('download-prepare',{...args,mode}),/Invalid library setup response/);
        else{
          const v=(await q.request('download-prepare',args)).download.preview;
          await assert.rejects(q.request('download-execute',{planId:v.planId,confirmed:true,writersClosed:true,mode}),/Invalid library setup response/);
        }
        await q.close();assert.equal(q.child,null);
      }finally{await q.close();}
    }
  });
  test('combined download progress is scoped, monotonic and bounded by idle and absolute deadlines',async()=>{
    const {randomUUID}=require('node:crypto');
    const args={deviceToken:randomUUID(),sourceName:'A (SD)',remoteUuid:randomUUID(),selectedFolder:path.join(os.tmpdir(),'New Library')};
    for(const mode of ['progress','bad-progress','duplicate-progress','stall-progress','long-progress']){
      const p=fixture({combinedMaxMs:mode==='long-progress'?90:3000});try{
        await p.open(settings);
        const v=(await p.request('download-prepare',args)).download.preview;
        p.requestMs=200;const steps=[];
        const promise=p.request('download-execute',{planId:v.planId,confirmed:true,writersClosed:true,mode},value=>steps.push(value.processed));
        if(mode==='progress'){
          const result=await promise;assert.deepEqual(steps,[0,1,2]);assert.equal(result.download.artwork.status,'partial');
        }else{
          await assert.rejects(promise,/Invalid library setup progress|timed out/);
          await p.close();assert.equal(p.child,null);
        }
      }finally{await p.close();}
    }
  });
  test('combined update result and recovery backup match approved maintenance plan',async()=>{
    const configurationId=require('node:crypto').randomUUID();
    for(const mode of ['progress','wrong-recovery','wrong-hash','wrong-checkpoint']){
      const p=fixture();try{
        await p.open(settings);
        const v=(await p.request('maintenance-prepare-update',{configurationId})).maintenance.preview;
        const steps=[];const promise=p.request('maintenance-execute',{planId:v.planId,confirmed:true,writersClosed:true,mode},value=>steps.push(value.processed));
        if(mode==='progress'){
          const done=(await promise).maintenance;assert.deepEqual(steps,[0,1]);assert.equal(done.result.currentSha256,v.candidateSha256);assert.equal(done.recoveryBackupName,done.result.backupName);
        }else{await assert.rejects(promise,/Invalid library setup response/);await p.close();assert.equal(p.child,null);}
      }finally{await p.close();}
    }
  });
  // Actual compiled worker smoke test: no device connection, temporary settings only.
  // Explicit opt-in because the repository's native SQLite dependency is needed.
  test('real offline worker and persistence', {skip:process.env.S3_TEST_REAL_LIBRARY_WORKER!=='1'},async()=>{
    const root=path.resolve(__dirname,'..');const temp=fs.mkdtempSync(path.join(os.tmpdir(),'s3-worker-'));
    const file=path.join(temp,'studio-libraries.json');const p=new LibrarySetupProcess(root,process.execPath);
    try{
      const first=await p.open(file);assert.equal(first.remotePhase,'offline');
      await assert.rejects(p.request('refresh-remote',{unexpected:true}),/Invalid IPC fields/);assert.deepEqual(first.localLibraries,[]);assert.equal(fs.existsSync(file),false);
      await assert.rejects(p.request('choose-folder',{folder:path.join(temp,'missing'),replaceId:null}));
      assert.equal(fs.existsSync(file),false);assert.deepEqual((await p.request('snapshot')).localLibraries,[]);
      const Database=require('better-sqlite3-multiple-ciphers');
      const {randomUUID}=require('node:crypto');
      const folder=path.join(temp,'Backup'),dbFolder=path.join(folder,'Engine Library','Database2');
      fs.mkdirSync(dbFolder,{recursive:true});const dbFile=path.join(dbFolder,'m.db');
      const db=new Database(':memory:');try{
        db.exec(`CREATE TABLE Information(id INTEGER PRIMARY KEY, uuid TEXT);
          CREATE TABLE Track(id INTEGER PRIMARY KEY, path TEXT, filename TEXT, title TEXT, artist TEXT, album TEXT, albumArtId INTEGER, originDatabaseUuid TEXT, originTrackId INTEGER, length REAL, bpmAnalyzed REAL);
          CREATE TABLE PerformanceData(trackId INTEGER PRIMARY KEY, trackData BLOB, beatData BLOB, quickCues BLOB, loops BLOB);
          CREATE TABLE AlbumArt(id INTEGER PRIMARY KEY, hash BLOB, albumArt BLOB);`);
        db.prepare('INSERT INTO Information VALUES(1,?)').run(randomUUID());
        db.prepare('INSERT INTO Track(id,path,albumArtId) VALUES(1,?,1)').run('Music/A.flac');
        db.prepare('INSERT INTO AlbumArt(id,hash,albumArt) VALUES(1,?,NULL)').run(Buffer.alloc(20,7));
        fs.writeFileSync(dbFile,db.serialize());
      }finally{db.close();}
      const original=fs.readFileSync(dbFile);
      const chosen=await p.request('choose-folder',{folder,replaceId:null});assert.equal(chosen.localLibraries.length,1);assert.equal(chosen.localLibraries[0].status,'ready');
      const id=chosen.localLibraries[0].configurationId;assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).localLibraries[0].configurationId,id);
      await assert.rejects(p.request('remove-folder',{configurationId:id,extra:true}),/Invalid IPC fields/);
      // Construct a valid retained backup in this temporary fixture only. No
      // real library, hardware connection or renderer is needed for recovery.
      const {createHash}=require('node:crypto');
      const sha=createHash('sha256').update(original).digest('hex');
      const name=`m.db.${id}.20261125T120000000Z.${randomUUID()}.${sha}.bak`;
      fs.writeFileSync(path.join(dbFolder,name),original,{flag:'wx'});
      const listed=await p.request('maintenance-list-backups',{configurationId:id});
      assert.deepEqual(listed.maintenance.backups.map(b=>b.name),[name]);
      await assert.rejects(p.request('maintenance-prepare-update',{configurationId:id}),/Discover remote/);
      await assert.rejects(p.request('maintenance-prepare-restore',{configurationId:id,backupName:'../m.db'}),/not listed/);
      fs.writeFileSync(dbFile,Buffer.alloc(0));
      const prepare=()=>p.request('maintenance-prepare-restore',{configurationId:id,backupName:name});
      const firstPlan=(await prepare()).maintenance.preview;
      assert.equal(firstPlan.previousBytes,0);assert.equal(firstPlan.operation,'restore');
      const downloadArgs={deviceToken:randomUUID(),sourceName:'A (SD)',remoteUuid:randomUUID(),selectedFolder:path.join(temp,'New')};
      await assert.rejects(p.request('download-prepare',downloadArgs),/awaits confirmation/);
      await assert.rejects(p.request('download-execute',{planId:firstPlan.planId,confirmed:true,writersClosed:true}),/awaits confirmation/);
      await assert.rejects(p.request('refresh-local'),/awaits confirmation/);
      assert.equal(fs.existsSync(downloadArgs.selectedFolder),false);
      await assert.rejects(p.request('maintenance-execute',{planId:firstPlan.planId,confirmed:false,writersClosed:true}),/Explicit confirmation/);
      await assert.rejects(p.request('maintenance-execute',{planId:firstPlan.planId,confirmed:true,writersClosed:false}),/Explicit confirmation/);
      assert.equal(fs.statSync(dbFile).size,0);
      assert.equal((await p.request('maintenance-cancel',{planId:firstPlan.planId})).maintenance.planId,firstPlan.planId);
      await assert.rejects(p.request('maintenance-execute',{planId:firstPlan.planId,confirmed:true,writersClosed:true}),/Unknown/);
      await assert.rejects(p.request('download-prepare',downloadArgs),/Discover remote/);
      await assert.rejects(p.request('download-execute',{planId:randomUUID(),confirmed:false,writersClosed:true}),/Explicit confirmation/);
      await assert.rejects(p.request('download-execute',{planId:randomUUID(),confirmed:true,writersClosed:true}),/Unknown/);
      assert.equal(fs.existsSync(downloadArgs.selectedFolder),false);
      const plan=(await prepare()).maintenance.preview;
      const executed=await p.request('maintenance-execute',{planId:plan.planId,confirmed:true,writersClosed:true});
      assert.equal(executed.maintenance.result.status,'replaced');assert.equal(executed.localLibraries[0].status,'ready');
      assert.deepEqual(fs.readFileSync(dbFile),original);
      assert.equal(fs.statSync(path.join(dbFolder,executed.maintenance.result.backupName)).size,0);
      assert.equal((await p.request('maintenance-list-backups',{configurationId:id})).maintenance.backups.length,2);
      await assert.rejects(p.request('maintenance-execute',{planId:plan.planId,confirmed:true,writersClosed:true}),/Unknown/);
      assert.equal(Object.hasOwn(await p.request('snapshot'),'maintenance'),false);
      assert.equal(executed.maintenance.artwork.status,'database-only');
      assert.equal(executed.maintenance.outgoingCheckpoint,'database-unreadable');
      assert.equal(executed.maintenance.recoveryBackupName,executed.maintenance.result.backupName);
      console.log('Offline worker: confirmation, cancellation, verified restore and undo backup: PASS');
      const {createS3DatabaseRecoveryBackup,inspectS3MaintenanceTarget}=require('../dist/research/s3/s3-local-library-maintenance');
      const {createS3ArtworkCheckpoint,readS3ArtworkCheckpoint}=require('../dist/research/s3/s3-library-artwork-checkpoint');
      const {artworkTestImages}=require('../dist/research/s3/s3-library-artwork-image');
      const config={configurationId:id,selectedFolder:folder};
      const artworkFolder=path.join(folder,'Engine Library','Artwork');fs.mkdirSync(artworkFolder);
      const artFile=path.join(artworkFolder,Buffer.alloc(20,7).toString('base64url')+'.jpg');
      const {jpegA,jpegB}=artworkTestImages();fs.writeFileSync(artFile,jpegA);
      const target=inspectS3MaintenanceTarget(config),recovery=createS3DatabaseRecoveryBackup(config,target);
      createS3ArtworkCheckpoint(config,target,recovery.name);fs.writeFileSync(artFile,jpegB);
      const artPlan=(await p.request('maintenance-prepare-restore',{configurationId:id,backupName:recovery.name})).maintenance.preview;
      const artDone=(await p.request('maintenance-execute',{planId:artPlan.planId,confirmed:true,writersClosed:true})).maintenance;
      assert.equal(artDone.result.status,'unchanged');assert.equal(artDone.artwork.status,'complete');assert.equal(artDone.artwork.replaced,1);
      assert.equal(artDone.outgoingCheckpoint,'verified');assert.deepEqual(fs.readFileSync(artFile),jpegA);
      const undo=readS3ArtworkCheckpoint(config,artDone.recoveryBackupName);
      assert.equal(undo.files[0].sha256,createHash('sha256').update(jpegB).digest('hex'));
      console.log('Offline worker: combined artwork restore and linked undo checkpoint: PASS');

      await p.close();const restored=await p.open(file);assert.equal(restored.localLibraries[0].configurationId,id);
      assert.equal(restored.localLibraries[0].status,'ready');assert.deepEqual((await p.request('remove-folder',{configurationId:id})).localLibraries,[]);
      assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')).localLibraries,[]);assert.deepEqual(fs.readFileSync(dbFile),original);
      await p.close();fs.writeFileSync(file,'{broken');await assert.rejects(p.open(file));assert.equal(fs.readFileSync(file,'utf8'),'{broken');assert.equal(p.child,null);
    }finally{await p.close();fs.rmSync(temp,{recursive:true,force:true});}
  });
  // Explicit hardware opt-in; do not run beside a live dashboard.
  test('real live worker discovery, refresh and clean session retirement', {skip:process.env.S3_TEST_LIVE_LIBRARY_WORKER!=='1',timeout:420000},async()=>{
    const root=path.resolve(__dirname,'..');const temp=fs.mkdtempSync(path.join(os.tmpdir(),'s3-live-worker-'));
    const file=path.join(temp,'studio-libraries.json');const p=new LibrarySetupProcess(root,process.execPath,{requestMs:180000,stopMs:30000});
    try{
      await p.open(file);
      const folder=process.env.S3_TEST_LIBRARY_FOLDER;
      if(folder){const chosen=await p.request('choose-folder',{folder,replaceId:null});assert.equal(chosen.localLibraries[0].status,'ready');}
      const first=await p.request('refresh-remote');
      console.log('LIVE STARTUP INVENTORY:',JSON.stringify(first,null,2));
      assert.equal(first.remotePhase,'ready');assert.ok(first.remoteLibraries.length>0);
      assert.ok(first.remoteLibraries.every(r=>r.status==='ready'&&r.association?.status==='unassociated'));
      const next=await p.request('refresh-remote');assert.equal(next.remotePhase,'ready');
      assert.deepEqual(next.remoteLibraries.map(r=>[r.sourceName,r.informationUuid]).sort(),first.remoteLibraries.map(r=>[r.sourceName,r.informationUuid]).sort());
      assert.ok(next.remoteLibraries.every(r=>r.status==='ready'));
      assert.deepEqual(next.savedAssociations,[]);assert.equal(next.timingAuthorized,false);
      const result=await p.close();assert.deepEqual(result,{code:0,signal:null});assert.equal(p.child,null);
      assert.match(p.log,/Library setup StageLinQ session disconnected/);
      console.log('LIVE SHUTDOWN:',JSON.stringify(result));
      const reopened=await p.open(file);assert.equal(reopened.remotePhase,'offline');assert.deepEqual(reopened.remoteLibraries,[]);
      if(folder)assert.equal(reopened.localLibraries[0].status,'ready');
      assert.deepEqual(await p.close(),{code:0,signal:null});
    }finally{await p.close();fs.rmSync(temp,{recursive:true,force:true});}
  });
}
