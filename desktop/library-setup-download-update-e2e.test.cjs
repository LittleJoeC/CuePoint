// @ts-nocheck
'use strict';
// F10B3D2: combined download/update lifecycle with synthetic FileTransfer only.
// Native SQLite, actual acquisition/session/settings code and actual offline
// worker on restart. No StageLinQ network connection or real library paths.
// F10B3D4C: optional S3_TEST_FS_PARENT for disposable NAS libraries;
// settings always remain in a separate local temporary directory.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {EventEmitter}=require('node:events');
const {randomUUID,createHash}=require('node:crypto');
const {LibrarySetupProcess}=require('./library-setup-process.cjs');
const {LibrarySetupController}=require('./library-setup-controller.cjs');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const artHash=Buffer.alloc(20,7);
const artName=artHash.toString('base64url')+'.jpg';
const dbLocation=name=>`/${name}/Engine Library/Database2/m.db`;
const artLocation=name=>`/${name}/Engine Library/Artwork/${artName}`;

function databaseImage(Database,uuid,title,png){
  const db=new Database(':memory:');
  try{
    db.exec(`CREATE TABLE Information(id INTEGER PRIMARY KEY, uuid TEXT);
      CREATE TABLE Track(id INTEGER PRIMARY KEY,path TEXT,filename TEXT,title TEXT,artist TEXT,album TEXT,albumArtId INTEGER,originDatabaseUuid TEXT,originTrackId INTEGER,length REAL,bpmAnalyzed REAL);
      CREATE TABLE PerformanceData(trackId INTEGER PRIMARY KEY,trackData BLOB,beatData BLOB,quickCues BLOB,loops BLOB);
      CREATE TABLE AlbumArt(id INTEGER PRIMARY KEY,hash BLOB,albumArt BLOB);`);
    db.prepare('INSERT INTO Information VALUES(1,?)').run(uuid);
    db.prepare('INSERT INTO Track(id,path,title,albumArtId) VALUES(1,?,?,1)').run('Music/Same.flac',title);
    db.prepare('INSERT INTO Track(id,path,title,albumArtId) VALUES(2,?,?,2)').run('Music/Embedded.flac','Embedded artwork');
    const insert=db.prepare('INSERT INTO AlbumArt VALUES(?,?,?)');
    insert.run(1,artHash,null);insert.run(2,null,png);
    return db.serialize();
  }finally{db.close();}
}
function tree(folder){
  const rows=[];
  function visit(dir){
    for(const entry of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
      const file=path.join(dir,entry.name),relative=path.relative(folder,file);
      if(entry.isDirectory()){rows.push([relative,'directory']);visit(file);}
      else{assert.ok(entry.isFile(),'Unexpected fixture entry');rows.push([relative,sha(fs.readFileSync(file))]);}
    }
  }
  visit(folder);return rows;
}
function active(installation,image,art){
  assert.deepEqual(fs.readFileSync(installation.databasePath),image);
  assert.deepEqual(fs.readFileSync(path.join(installation.artworkFolder,artName)),art);
  assert.deepEqual(fs.readdirSync(installation.artworkFolder).filter(n=>n.endsWith('.jpg')),[artName]);
}
function expectProgress(progress,art){
  assert.deepEqual(progress,[
    {total:1,processed:0,retrieved:0,unavailable:0,bytes:0},
    {total:1,processed:1,retrieved:1,unavailable:0,bytes:art.length}
  ]);
}

test('F10B3D2 independent download, update, artwork-only update, persisted restart and undo', {timeout:180000},async()=>{
  const Database=require('better-sqlite3-multiple-ciphers');
  const {StageS3MultiLibraryManager}=require('../dist/research/s3/s3-multi-library-manager');
  const {acquireS3LocalLibrary}=require('../dist/research/s3/s3-local-library-acquisition');
  const {StageS3LibraryStartupRuntime}=require('../dist/research/s3/s3-library-startup-runtime');
  const {StageS3MaintenanceCapture}=require('../dist/research/s3/s3-library-maintenance-capture');
  const {StageS3RemoteLibraryAcquisition}=require('../dist/research/s3/s3-remote-library-acquisition');
  const {StageS3LibraryDownloadSession}=require('../dist/research/s3/s3-library-download-session');
  const {StageS3LibraryMaintenanceSession}=require('../dist/research/s3/s3-library-maintenance-session');
  const {loadS3LibrarySettings,saveS3LibrarySettings}=require('../dist/research/s3/s3-library-settings');
  const {readS3ArtworkCheckpoint}=require('../dist/research/s3/s3-library-artwork-checkpoint');
  const {artworkTestImages}=require('../dist/research/s3/s3-library-artwork-image');
  const {jpegA,jpegB,png}=artworkTestImages();
  assert.notEqual(sha(jpegA),sha(jpegB));
  const token=randomUUID();
  const A={deviceToken:token,sourceName:'A (SD)',remoteInformationUuid:randomUUID()};
  const B={deviceToken:token,sourceName:'B (SD)',remoteInformationUuid:randomUUID()};
  const a1=databaseImage(Database,A.remoteInformationUuid,'A original',png);
  const a2=databaseImage(Database,A.remoteInformationUuid,'A updated',png);
  const b1=databaseImage(Database,B.remoteInformationUuid,'B original',png);
  assert.notEqual(sha(a1),sha(a2));assert.notEqual(sha(a1),sha(b1));
  const requested=process.env.S3_TEST_FS_PARENT||os.tmpdir();
  assert.ok(path.isAbsolute(requested),'S3_TEST_FS_PARENT must be an existing absolute directory');
  const parent=fs.realpathSync(requested);
  assert.ok(fs.statSync(parent).isDirectory(),'Test parent must be an existing directory');
  const localParent=fs.realpathSync(os.tmpdir());
  let temp=null,settingsRoot=null,settingsFile=null;
  const worker=new LibrarySetupProcess(path.resolve(__dirname,'..'),process.execPath);
  const manager=new StageS3MultiLibraryManager();
  let runtime,capture,downloads,maintenance,controller,passed=false,owner=true,closed=false;
  const dbFiles=new Map([[dbLocation(A.sourceName),a1],[dbLocation(B.sourceName),b1]]);
  const artFiles=new Map([[artLocation(A.sourceName),jpegA],[artLocation(B.sourceName),jpegB]]);
  const reads=[];
  const emitter=new EventEmitter();
  // Same SourceLocations message and range contract as existing acquisition self-tests.
  const raw={
    getSources:async()=>{
      const sources=[...dbFiles].map(([location,bytes])=>({name:location.split('/')[1],database:{location,size:bytes.length}}));
      emitter.emit('message',{id:3,message:{sources:sources.map(s=>s.name)}});return sources;
    },
    getFileSize:async location=>(dbFiles.get(location)??artFiles.get(location))?.length??0,
    getFileRange:async(location,offset,length)=>{
      const bytes=dbFiles.get(location)??artFiles.get(location);
      assert.ok(bytes,'Unexpected remote read '+location);
      assert.ok(Number.isSafeInteger(offset)&&Number.isSafeInteger(length)&&offset>=0&&length>=0&&offset+length<=bytes.length,'Invalid remote range');
      reads.push(location);return Buffer.from(bytes.subarray(offset,offset+length));
    },
    addListener:(event,listener)=>emitter.addListener(event,listener),
    removeListener:(event,listener)=>emitter.removeListener(event,listener)
  };
  const checkpoint=(installation,name,image,art)=>{
    const backup=path.join(path.dirname(installation.databasePath),name);
    assert.deepEqual(fs.readFileSync(backup),image);
    const c=readS3ArtworkCheckpoint(installation.configuration,name);
    assert.equal(c.databaseSha256,sha(image));assert.equal(c.configurationId,installation.configuration.configurationId);
    assert.equal(c.embeddedReferences,1);assert.equal(c.timingAuthorized,false);
    assert.deepEqual(c.files.map(row=>[row.filename,row.sha256]),[[artName,sha(art)]]);
    assert.deepEqual(fs.readFileSync(path.join(backup+'.artwork',artName)),art);
  };
  const closeSynthetic=()=>{
    if(closed)return;
    closed=true;owner=false;
    try{maintenance?.close();}finally{try{downloads?.close();}finally{try{capture?.close();}finally{if(runtime)runtime.close();else manager.close();}}}
  };
  try{
    temp=fs.mkdtempSync(path.join(parent,'s3-download-update-e2e-'));
    settingsRoot=fs.mkdtempSync(path.join(localParent,'s3-download-update-settings-'));
    settingsFile=path.join(settingsRoot,'studio-libraries.json');
    console.log('Library fixture parent:',parent,'; local settings:',settingsRoot);
    const loaded=loadS3LibrarySettings(settingsFile);assert.equal(loaded.status,'missing');
    let revision=loaded.revision,saves=0;
    runtime=new StageS3LibraryStartupRuntime(manager,c=>acquireS3LocalLibrary(manager,c),loaded.settings,next=>{
      revision=saveS3LibrarySettings(settingsFile,next,revision).revision;saves++;
    });
    runtime.refreshLocal();
    capture=new StageS3MaintenanceCapture(raw,manager,()=>owner);
    const remote=new StageS3RemoteLibraryAcquisition(manager,capture.service,randomUUID(),token);
    const refresh=()=>runtime.refreshRemote(remote);
    downloads=new StageS3LibraryDownloadSession(runtime,manager);
    maintenance=new StageS3LibraryMaintenanceSession(runtime,manager);
    const initial=await refresh();assert.equal(initial.remotePhase,'ready');
    assert.equal(initial.remoteLibraries.length,2);assert.ok(initial.remoteLibraries.every(r=>r.status==='ready'&&r.association?.status==='unassociated'));
    assert.equal(initial.timingAuthorized,false);
    const prepareDownload=selection=>downloads.prepare(selection,path.join(temp,selection.sourceName),capture,refresh,()=>owner);
    const download=async(selection,art)=>{
      const preview=await prepareDownload(selection);
      assert.equal(fs.existsSync(preview.selectedFolder),false);
      const progress=[],start=reads.length;
      const result=await downloads.executeWithArtwork(preview.planId,remote,p=>progress.push({...p}));
      assert.equal(result.artwork.status,'complete',result.artwork.reason||'Incomplete artwork operation');assert.equal(result.artwork.installed,1);
      assert.equal(result.artwork.countsComplete,true);assert.equal(result.initialCheckpoint,'verified',result.artwork.reason||'Initial checkpoint not verified');
      expectProgress(progress,art);
      assert.deepEqual(reads.slice(start),[artLocation(selection.sourceName)]);
      assert.equal(result.view.timingAuthorized,false);
      assert.equal(result.installation.configuration.configurationId,preview.configurationId);
      return result.installation;
    };
    const cancelled=await prepareDownload(A);downloads.cancel(cancelled.planId);
    assert.equal(fs.existsSync(cancelled.selectedFolder),false);assert.equal(fs.existsSync(settingsFile),false);
    const a=await download(A,jpegA);active(a,a1,jpegA);checkpoint(a,a.backupName,a1,jpegA);
    const firstTree=tree(a.configuration.selectedFolder);
    const b=await download(B,jpegB);active(b,b1,jpegB);checkpoint(b,b.backupName,b1,jpegB);
    assert.deepEqual(tree(a.configuration.selectedFolder),firstTree);
    assert.notEqual(a.configuration.configurationId,b.configuration.configurationId);
    assert.equal(saves,2);
    const persisted=loadS3LibrarySettings(settingsFile);assert.equal(persisted.status,'ready');
    assert.equal(persisted.settings.localLibraries.length,2);assert.equal(persisted.settings.associations.length,2);
    for(const [selection,installation] of [[A,a],[B,b]]){
      const binding=persisted.settings.associations.find(r=>r.sourceName===selection.sourceName);
      assert.ok(binding);assert.equal(binding.deviceToken,token);
      assert.equal(binding.localConfigurationId,installation.configuration.configurationId);
      assert.equal(binding.localDatabasePath,installation.databasePath);
      assert.equal(binding.localInformationUuid,selection.remoteInformationUuid);
      assert.equal(binding.remoteInformationUuid,selection.remoteInformationUuid);
    }
    assert.ok(runtime.snapshot().remoteLibraries.every(r=>r.association?.status==='associated'));
    console.log('Two independent combined downloads, scoped artwork, initial checkpoints and persisted associations: PASS');

    const settingsBefore=fs.readFileSync(settingsFile),bBefore=tree(b.configuration.selectedFolder);
    dbFiles.set(dbLocation(A.sourceName),a2);artFiles.set(artLocation(A.sourceName),jpegB);
    await refresh();
    const update=async(installation,selection,art)=>{
      const preview=await maintenance.prepareUpdate(installation.configuration.configurationId,capture,refresh,()=>owner);
      assert.equal(preview.sourceName,selection.sourceName);assert.equal(preview.databasePath,installation.databasePath);
      const progress=[],start=reads.length;
      const result=await maintenance.executeWithArtwork(preview.planId,remote,p=>progress.push({...p}));
      assert.equal(result.artwork.status,'complete',result.artwork.reason||'Incomplete artwork operation');assert.equal(result.artwork.replaced,1);
      assert.equal(result.artwork.countsComplete,true);assert.equal(result.outgoingCheckpoint,'verified');
      expectProgress(progress,art);assert.deepEqual(reads.slice(start),[artLocation(selection.sourceName)]);
      assert.equal(result.view.timingAuthorized,false);assert.equal(result.artwork.timingAuthorized,false);
      assert.ok(result.view.remoteLibraries.every(r=>r.association?.status==='associated'));
      return result;
    };
    const ua=await update(a,A,jpegB);
    assert.equal(ua.result.status,'replaced');assert.equal(ua.result.currentSha256,sha(a2));assert.equal(ua.result.previousSha256,sha(a1));
    assert.equal(ua.result.backupName,ua.recoveryBackupName);assert.notEqual(ua.recoveryBackupName,a.backupName);
    active(a,a2,jpegB);checkpoint(a,a.backupName,a1,jpegA);checkpoint(a,ua.recoveryBackupName,a1,jpegA);
    assert.deepEqual(tree(b.configuration.selectedFolder),bBefore);assert.deepEqual(fs.readFileSync(settingsFile),settingsBefore);
    console.log('Associated database and artwork update, exact outgoing recovery and independent second library: PASS');

    const aAfter=tree(a.configuration.selectedFolder);
    artFiles.set(artLocation(B.sourceName),jpegA);
    const ub=await update(b,B,jpegA);
    assert.equal(ub.result.status,'unchanged');assert.equal(ub.result.backupName,null);
    assert.equal(ub.result.currentSha256,sha(b1));assert.notEqual(ub.recoveryBackupName,b.backupName);
    active(b,b1,jpegA);checkpoint(b,b.backupName,b1,jpegB);checkpoint(b,ub.recoveryBackupName,b1,jpegB);
    assert.deepEqual(tree(a.configuration.selectedFolder),aAfter);assert.deepEqual(fs.readFileSync(settingsFile),settingsBefore);assert.equal(saves,2);
    console.log('Artwork-only update keeps database unchanged and retains independent recovery checkpoints: PASS');

    closeSynthetic();assert.equal(emitter.listenerCount('message'),0);
    // Reopen actual compiled worker using settings written by the real sessions.
    // No remote discovery: restore is explicitly offline and through controller.
    const dialogs={showMessageBox:async(_parent,options)=>{
      assert.equal(options.defaultId,0);assert.equal(options.cancelId,0);
      assert.ok(options.detail.includes(a.databasePath)&&options.detail.includes(a.backupName));return {response:1};
    }};
    controller=new LibrarySetupController(worker,settingsFile,dialogs,()=>({}));
    const reopened=await controller.snapshot();assert.equal(reopened.remotePhase,'offline');assert.equal(reopened.timingAuthorized,false);
    assert.deepEqual(reopened.savedAssociations,persisted.settings.associations);
    assert.equal(reopened.localLibraries.length,2);assert.ok(reopened.localLibraries.every(r=>r.status==='ready'));
    const listed=async installation=>(await controller.listBackups(installation.configuration.configurationId)).maintenance.backups.map(row=>row.name).sort();
    assert.deepEqual(await listed(a),[a.backupName,ua.recoveryBackupName].sort());
    assert.deepEqual(await listed(b),[b.backupName,ub.recoveryBackupName].sort());
    const bAfter=tree(b.configuration.selectedFolder);
    const restored=await controller.restoreLibrary(a.configuration.configurationId,a.backupName);
    assert.equal(restored.maintenance.kind,'executed');assert.equal(restored.maintenance.result.status,'replaced');
    assert.equal(restored.maintenance.artwork.status,'complete',restored.maintenance.artwork.reason||'Incomplete artwork restoration');assert.equal(restored.maintenance.artwork.replaced,1);
    assert.equal(restored.maintenance.outgoingCheckpoint,'verified');
    active(a,a1,jpegA);checkpoint(a,restored.maintenance.recoveryBackupName,a2,jpegB);
    assert.deepEqual(await listed(a),[a.backupName,ua.recoveryBackupName,restored.maintenance.recoveryBackupName].sort());
    assert.deepEqual(tree(b.configuration.selectedFolder),bAfter);assert.deepEqual(fs.readFileSync(settingsFile),settingsBefore);
    await controller.close();assert.equal(worker.child,null);
    console.log('Actual offline worker reloads downloaded configuration and restores initial checkpoint without cross-library changes: PASS');
    passed=true;
  }finally{
    try{closeSynthetic();}finally{
      try{if(controller)await controller.close();}
      finally{
        if(passed&&!worker.child){
          if(temp)fs.rmSync(temp,{recursive:true,force:true});
          if(settingsRoot)fs.rmSync(settingsRoot,{recursive:true,force:true});
        }else console.error('Disposable fixtures retained for diagnosis:',temp,settingsRoot,'\nWorker log:',worker.log);
      }
    }
  }
});
