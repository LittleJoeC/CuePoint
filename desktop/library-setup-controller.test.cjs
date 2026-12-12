'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const {LibrarySetupController}=require('./library-setup-controller.cjs');
function fixture(){
  const local={configurationId:'local',status:'ready',selectedFolder:'backup',informationUuid:'local-uuid',databasePath:'db'};
  const remote={deviceToken:'device',sourceName:'Library A (SD)',status:'ready',informationUuid:'remote-uuid'};
  const binding={deviceToken:'device',sourceName:remote.sourceName,localDatabasePath:'db',localConfigurationId:'local'};
  const view={localLibraries:[local],remoteLibraries:[remote],savedAssociations:[binding]};
  const expected={deviceToken:'device',sourceName:remote.sourceName,configurationId:'local',remoteUuid:'remote-uuid',localUuid:'local-uuid',databasePath:'db'};
  const calls=[];let consent=false,cancel=false,exit={code:0,signal:null};
  const worker={child:null,open:async file=>{calls.push(['open',file]);worker.child={};return view;},request:async(op,args)=>{calls.push([op,args]);return view;},close:async()=>{calls.push(['close']);worker.child=null;return exit;}};
  const dialogs={showOpenDialog:async()=>({canceled:cancel,filePaths:['chosen']}),showMessageBox:async()=>({response:consent?1:0})};
  const controller=new LibrarySetupController(worker,'settings',dialogs,()=>({}));
  return {controller,worker,calls,expected,consent:()=>{consent=true;},cancel:()=>{cancel=true;},badExit:()=>{exit={code:null,signal:'SIGTERM'};}};
}
test('native folder picker, canceled replacement and confirmed replacement',async()=>{
  const f=fixture();await f.controller.chooseFolder();assert.deepEqual(f.calls.at(-1),['choose-folder',{folder:'chosen',replaceId:null}]);
  await f.controller.chooseFolder('local');assert.equal(f.calls.at(-1)[0],'snapshot');
  f.consent();await f.controller.chooseFolder('local');assert.deepEqual(f.calls.at(-1),['choose-folder',{folder:'chosen',replaceId:'local'}]);
  f.cancel();await f.controller.chooseFolder();assert.equal(f.calls.at(-1)[0],'snapshot');
  await assert.rejects(f.controller.chooseFolder('missing'),/no longer exists/);
});
test('association requires exact current identities and native confirmation',async()=>{
  const f=fixture();await f.controller.confirmAssociation(f.expected);assert.equal(f.calls.at(-1)[0],'open');
  f.consent();await assert.rejects(f.controller.confirmAssociation({...f.expected,remoteUuid:'changed'}),/identity changed/);
  await f.controller.confirmAssociation(f.expected);assert.deepEqual(f.calls.at(-1),['confirm-association',f.expected]);
});
test('removal requires confirmation; retry closes old worker; abnormal close refuses',async()=>{
  const f=fixture();await f.controller.removeFolder('local');assert.equal(f.calls.at(-1)[0],'open');
  f.consent();await f.controller.removeFolder('local');assert.deepEqual(f.calls.at(-1),['remove-folder',{configurationId:'local'}]);
  await f.controller.removeAssociation('device','Library A (SD)');assert.deepEqual(f.calls.at(-1),['remove-association',{deviceToken:'device',sourceName:'Library A (SD)'}]);
  await f.controller.retryRemote();assert.deepEqual(f.calls.slice(-3).map(x=>x[0]),['close','open','refresh-remote']);
  f.badExit();await assert.rejects(f.controller.close(),/did not exit cleanly/);assert.equal(f.worker.child,null);
});

// Controller-only fixtures: no filesystem writes, SQLite, Electron or hardware.
function maintenanceFixture(){
  const path=require('node:path');
  const local={configurationId:'local',status:'ready',selectedFolder:'backup',informationUuid:'local-uuid',databasePath:path.resolve('backup','Engine Library','Database2','m.db')};
  const remote={deviceToken:'device',sourceName:'Library A (SD)',status:'ready',informationUuid:'remote-uuid',association:{status:'associated',localConfigurationId:'local'}};
  const binding={deviceToken:remote.deviceToken,sourceName:remote.sourceName,remoteInformationUuid:remote.informationUuid,localDatabasePath:local.databasePath,localConfigurationId:local.configurationId,localInformationUuid:local.informationUuid};
  const backup={name:'selected.bak',timestamp:'20261125T123456789Z',sha256:'b'.repeat(64),bytes:1024};
  const view={remotePhase:'ready',localLibraries:[local],remoteLibraries:[remote],savedAssociations:[binding],timingAuthorized:false};
  const calls=[],messages=[];let plan=null;
  const f={view,local,remote,binding,backup,calls,messages,consent:false,previewPatch:{},dialogError:null,expireDuringDialog:false,executeError:null};
  const worker={child:{},request:async(op,args,onProgress)=>{
    calls.push([op,args]);
    if(op==='snapshot')return view;
    if(op==='maintenance-list-backups')return {...view,maintenance:{kind:'backups',backups:[backup]}};
    if(op==='maintenance-prepare-update'||op==='maintenance-prepare-restore'){
      const update=op.endsWith('update');
      plan={planId:'private-plan',operation:update?'update':'restore',configurationId:'local',databasePath:binding.localDatabasePath,previousSha256:'a'.repeat(64),previousBytes:512,candidateSha256:backup.sha256,candidateBytes:backup.bytes,sourceName:update?remote.sourceName:null,backupName:update?null:backup.name,expiresAt:Date.now()+300000,timingAuthorized:false,...f.previewPatch};
      return {...view,maintenance:{kind:'preview',preview:plan}};
    }
    if(op==='maintenance-cancel')return {...view,maintenance:{kind:'cancelled',planId:args.planId}};
    if(op==='maintenance-execute'){
      if(f.executeError)throw f.executeError;
      onProgress?.({total:352,processed:218,retrieved:217,unavailable:1,bytes:12345});
      return {...view,maintenance:{kind:'executed',recoveryBackupName:'outgoing.bak',outgoingCheckpoint:'verified',artwork:{status:'partial',reason:'Unavailable'}}};
    }
    throw Error('Unexpected operation '+op);
  }};
  const dialogs={showMessageBox:async(_parent,opts)=>{
    messages.push(opts);calls.push(['dialog']);
    if(f.dialogError)throw f.dialogError;
    if(f.expireDuringDialog)plan.expiresAt=Date.now()-1;
    return {response:f.consent?1:0};
  }};
  f.controller=new LibrarySetupController(worker,'settings',dialogs,()=>({}));
  return f;
}
test('update refuses offline, unknown, ambiguous or stale association before preparing',async()=>{
  for(const invalidate of [f=>f.view.remotePhase='offline',f=>f.view.localLibraries=[],f=>f.view.savedAssociations.push(f.binding),f=>f.local.informationUuid='changed',f=>f.remote.informationUuid='changed',f=>f.remote.association.status='unassociated']){
    const f=maintenanceFixture();invalidate(f);
    await assert.rejects(f.controller.updateLibrary('local'));
    assert.deepEqual(f.calls.map(c=>c[0]),['snapshot']);
  }
});
test('update cancellation sends private plan cancellation; no execution',async()=>{
  const f=maintenanceFixture();const result=await f.controller.updateLibrary('local');
  assert.equal(result.maintenance.kind,'cancelled');
  assert.deepEqual(f.calls.map(c=>c[0]),['snapshot','maintenance-prepare-update','dialog','maintenance-cancel']);
  assert.deepEqual(f.calls.at(-1),['maintenance-cancel',{planId:'private-plan'}]);
  const dialog=f.messages[0];assert.equal(dialog.defaultId,0);assert.equal(dialog.cancelId,0);
  assert.ok(dialog.detail.includes(f.local.databasePath));assert.ok(dialog.detail.includes(f.remote.sourceName));
  assert.match(dialog.detail,/NOT a merge/);assert.match(dialog.detail,/Engine DJ/);
});
test('confirmed update uses only trusted plan, forwards progress and retains partial results',async()=>{
  const f=maintenanceFixture();f.consent=true;const progress=[];
  const result=await f.controller.updateLibrary('local',p=>progress.push(p));
  assert.deepEqual(f.calls.at(-1),['maintenance-execute',{planId:'private-plan',confirmed:true,writersClosed:true}]);
  assert.equal(progress[0].processed,218);assert.equal(result.maintenance.artwork.status,'partial');
  assert.equal(result.maintenance.recoveryBackupName,'outgoing.bak');
});
test('invalid preview, failed dialog and expired approval never execute',async()=>{
  for(const configure of [f=>f.previewPatch={sourceName:'Other (SD)'},f=>f.previewPatch={databasePath:'wrong'},f=>f.dialogError=Error('Native dialog failed'),f=>f.expireDuringDialog=true]){
    const f=maintenanceFixture();f.consent=true;configure(f);
    await assert.rejects(f.controller.updateLibrary('local'));
    assert.ok(!f.calls.some(c=>c[0]==='maintenance-execute'));
    assert.equal(f.calls.at(-1)[0],f.expireDuringDialog?'snapshot':'maintenance-cancel');
  }
});
test('execute failure is not retried or cancelled',async()=>{
  const f=maintenanceFixture();f.consent=true;f.executeError=Error('Mutation outcome unknown');
  await assert.rejects(f.controller.updateLibrary('local'),/Mutation outcome unknown/);
  assert.equal(f.calls.at(-1)[0],'maintenance-execute');
  assert.equal(f.calls.filter(c=>c[0]==='maintenance-execute').length,1);
});
test('offline backup listing is scoped; unlisted or cross-library backup refuses before preparation',async()=>{
  const f=maintenanceFixture();f.view.remotePhase='offline';f.view.remoteLibraries=[];
  assert.deepEqual((await f.controller.listBackups('local')).maintenance.backups,[f.backup]);
  await assert.rejects(f.controller.listBackups('other'),/missing or ambiguous/);
  await assert.rejects(f.controller.restoreLibrary('local','other.bak'),/Backup not listed/);
  assert.ok(!f.calls.some(c=>c[0]==='maintenance-prepare-restore'));
});
test('offline restore re-lists, confirms exact backup, and can recover refused local database',async()=>{
  const f=maintenanceFixture();f.view.remotePhase='offline';f.view.remoteLibraries=[];f.local.status='refused';f.local.databasePath=null;
  assert.equal((await f.controller.restoreLibrary('local',f.backup.name)).maintenance.kind,'cancelled');
  f.consent=true;const result=await f.controller.restoreLibrary('local',f.backup.name);
  assert.equal(result.maintenance.kind,'executed');
  assert.deepEqual(f.calls.slice(-5).map(c=>c[0]),['snapshot','maintenance-list-backups','maintenance-prepare-restore','dialog','maintenance-execute']);
  assert.ok(f.messages.at(-1).detail.includes(f.backup.name));assert.match(f.messages.at(-1).detail,/older backup without one restores only the database/);
});
test('restore refuses changed backup hash or size before native confirmation',async()=>{
  for(const previewPatch of [{candidateSha256:'c'.repeat(64)},{candidateBytes:2048},{backupName:'other.bak'}]){
    const f=maintenanceFixture();f.previewPatch=previewPatch;f.consent=true;
    await assert.rejects(f.controller.restoreLibrary('local',f.backup.name),/Restore preview does not match/);
    assert.equal(f.messages.length,0);assert.equal(f.calls.at(-1)[0],'maintenance-cancel');
  }
});

// Download fixtures use temporary directories solely for read-only parent and
// collision checks; the simulated worker never creates or installs a library.
async function downloadFixture(t){
  const path=require('node:path'),fs=require('node:fs/promises'),os=require('node:os');
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'s3-controller-download-'));
  t.after(()=>fs.rm(temp,{recursive:true,force:true}));
  const parent=await fs.realpath(temp);
  const remote={deviceToken:'device',sourceName:'Library B (SD)',status:'ready',informationUuid:'remote-uuid',association:{status:'unassociated',localConfigurationId:null}};
  const view={remotePhase:'ready',localLibraries:[],remoteLibraries:[remote],savedAssociations:[],timingAuthorized:false};
  const expected={deviceToken:remote.deviceToken,sourceName:remote.sourceName,remoteUuid:remote.informationUuid};
  const calls=[],messages=[],pickers=[];let plan;
  const f={parent,remote,view,expected,calls,messages,pickers,consent:false,pickerCanceled:false,paths:[parent],patch:{},expire:false,dialogError:null,executeError:null,cancelError:null};
  const worker={child:{},request:async(op,args,onProgress)=>{
    calls.push([op,args]);
    if(op==='snapshot')return view;
    if(op==='download-prepare'){
      plan={planId:'download-plan',configurationId:'new-local',deviceToken:args.deviceToken,sourceName:args.sourceName,informationUuid:args.remoteUuid,selectedFolder:args.selectedFolder,databasePath:path.join(args.selectedFolder,'Engine Library','Database2','m.db'),expiresAt:Date.now()+300000,timingAuthorized:false,...f.patch};
      return {...view,download:{kind:'preview',preview:plan}};
    }
    if(op==='download-cancel'){
      if(f.cancelError)throw f.cancelError;
      return {...view,download:{kind:'cancelled',planId:args.planId}};
    }
    if(op==='download-execute'){
      if(f.executeError)throw f.executeError;
      onProgress?.({total:107,processed:15,retrieved:14,unavailable:1,bytes:1000});
      return {...view,localLibraries:[{configurationId:plan.configurationId,selectedFolder:plan.selectedFolder,status:'ready'}],savedAssociations:[{localConfigurationId:plan.configurationId,sourceName:plan.sourceName}],download:{kind:'executed',planId:plan.planId,initialCheckpoint:'verified',installation:{configuration:{configurationId:plan.configurationId,selectedFolder:plan.selectedFolder},backupName:'initial.bak'},artwork:{status:'partial',reason:'Unavailable'}}};
    }
    throw Error('Unexpected operation '+op);
  }};
  const dialogs={showOpenDialog:async(_parent,opts)=>{pickers.push(opts);calls.push(['picker']);return {canceled:f.pickerCanceled,filePaths:f.paths};},showMessageBox:async(_parent,opts)=>{
    messages.push(opts);calls.push(['dialog']);if(f.dialogError)throw f.dialogError;if(f.expire)plan.expiresAt=Date.now()-1;return {response:f.consent?1:0};
  }};
  f.controller=new LibrarySetupController(worker,'settings',dialogs,()=>({}));return f;
}
test('download rejects extra renderer fields and invalid progress callback without worker request',async t=>{
  const f=await downloadFixture(t);
  for(const expected of [null,[],{...f.expected,selectedFolder:f.parent},{...f.expected,planId:'arbitrary'},{...f.expected,remoteUuid:null}])await assert.rejects(f.controller.downloadLibrary(expected),/Invalid remote download selection/);
  await assert.rejects(f.controller.downloadLibrary(f.expected,true),/Invalid progress listener/);
  assert.deepEqual(f.calls,[]);
});
test('download refuses offline, stale, ambiguous, associated or review-required remote selections',async t=>{
  for(const invalidate of [f=>f.view.remotePhase='offline',f=>f.view.remoteLibraries=[],f=>f.remote.informationUuid='other',f=>f.remote.status='refused',f=>f.view.remoteLibraries.push({...f.remote,sourceName:f.remote.sourceName.toUpperCase()}),f=>f.remote.association.status='associated',f=>f.remote.association.status='review-required',f=>f.view.savedAssociations.push({deviceToken:f.remote.deviceToken,sourceName:f.remote.sourceName.toUpperCase()})]){
    const f=await downloadFixture(t);invalidate(f);await assert.rejects(f.controller.downloadLibrary(f.expected));assert.deepEqual(f.calls.map(c=>c[0]),['snapshot']);
  }
});
test('download refuses unsafe child names, invalid native selections and occupied destination',async t=>{
  const path=require('node:path'),fs=require('node:fs/promises');
  for(const name of ['..','a/b','a\\b','CON','bad.',' bad','bad:name','x'.repeat(129)]){
    const f=await downloadFixture(t);f.remote.sourceName=f.expected.sourceName=name;
    await assert.rejects(f.controller.downloadLibrary(f.expected),/safe new folder name/);assert.equal(f.pickers.length,0);
  }
  for(const paths of [[],['relative'],['one','two']]){
    const f=await downloadFixture(t);f.paths=paths;await assert.rejects(f.controller.downloadLibrary(f.expected),/absolute parent folder/);assert.equal(f.messages.length,0);
  }
  const f=await downloadFixture(t);const dest=path.join(f.parent,f.remote.sourceName);await fs.mkdir(dest);
  await assert.rejects(f.controller.downloadLibrary(f.expected),/Destination already exists/);
  assert.deepEqual(f.calls.map(c=>c[0]),['snapshot','picker']);assert.deepEqual(await fs.readdir(dest),[]);
});
test('download native picker cancellation never prepares or creates a folder',async t=>{
  const f=await downloadFixture(t);f.pickerCanceled=true;
  assert.equal(await f.controller.downloadLibrary(f.expected),f.view);assert.deepEqual(f.calls.map(c=>c[0]),['snapshot','picker']);
  assert.deepEqual(await require('node:fs/promises').readdir(f.parent),[]);
});
test('download confirmation cancellation releases private approval without writing',async t=>{
  const f=await downloadFixture(t),path=require('node:path');
  const result=await f.controller.downloadLibrary(f.expected);
  assert.equal(result.download.kind,'cancelled');assert.deepEqual(f.calls.map(c=>c[0]),['snapshot','picker','download-prepare','dialog','download-cancel']);
  assert.deepEqual(f.calls[2],['download-prepare',{...f.expected,selectedFolder:path.join(f.parent,f.remote.sourceName)}]);
  assert.deepEqual(f.calls.at(-1),['download-cancel',{planId:'download-plan'}]);
  const msg=f.messages[0];assert.equal(msg.defaultId,0);assert.equal(msg.cancelId,0);assert.ok(msg.detail.includes(path.join(f.parent,f.remote.sourceName,'Engine Library','Database2','m.db')));assert.match(msg.detail,/Engine DJ/);assert.match(msg.detail,/Music files are not transferred/);
  assert.deepEqual(await require('node:fs/promises').readdir(f.parent),[]);
});
test('confirmed download forwards progress and preserves registered partial result and recovery identity',async t=>{
  const f=await downloadFixture(t);f.consent=true;const progress=[];
  const result=await f.controller.downloadLibrary(f.expected,p=>progress.push(p));
  assert.deepEqual(f.calls.at(-1),['download-execute',{planId:'download-plan',confirmed:true,writersClosed:true}]);assert.equal(progress[0].processed,15);
  assert.equal(result.localLibraries[0].configurationId,'new-local');assert.equal(result.savedAssociations[0].sourceName,f.remote.sourceName);assert.equal(result.download.artwork.status,'partial');assert.equal(result.download.installation.backupName,'initial.bak');
});
test('download preview identity or destination mismatch, dialog failure and expiry never execute',async t=>{
  for(const setup of [f=>f.patch={sourceName:'Other'},f=>f.patch={deviceToken:'Other'},f=>f.patch={informationUuid:'Other'},f=>f.patch={selectedFolder:'Other'},f=>f.patch={databasePath:'Other'},f=>f.dialogError=Error('Dialog failure'),f=>f.expire=true,f=>f.patch={expiresAt:Date.now()-1}]){
    const f=await downloadFixture(t);f.consent=true;setup(f);await assert.rejects(f.controller.downloadLibrary(f.expected));assert.ok(!f.calls.some(c=>c[0]==='download-execute'));
    assert.equal(f.calls.at(-1)[0],f.expire||f.patch.expiresAt?'snapshot':'download-cancel');
  }
});
test('download failure never retries execution; cancellation failure explicitly requires reopening setup',async t=>{
  const f=await downloadFixture(t);f.consent=true;f.executeError=Error('Unknown installation outcome');
  await assert.rejects(f.controller.downloadLibrary(f.expected),/Unknown installation outcome/);assert.equal(f.calls.at(-1)[0],'download-execute');assert.equal(f.calls.filter(c=>c[0]==='download-execute').length,1);
  const g=await downloadFixture(t);g.dialogError=Error('Dialog failure');g.cancelError=Error('Worker failure');await assert.rejects(g.controller.downloadLibrary(g.expected),/Reopen setup before retrying/);assert.equal(g.calls.at(-1)[0],'download-cancel');
});
