'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const vm=require('node:vm');const path=require('node:path');const {EventEmitter}=require('node:events');const {pathToFileURL}=require('node:url');
const {LibrarySetupController}=require('./library-setup-controller.cjs');
const source=fs.readFileSync(path.join(__dirname,'main.cjs'),'utf8');
async function fixture(Controller=LibrarySetupController,selected='11111111-1111-4111-8111-111111111111',profileError=null){
  const handlers=new Map();const app=new EventEmitter();let quits=0,win,backend,worker,closeRelease=null,exit={code:0,signal:null};
  const exits=[],errors=[];
  app.isPackaged=false;app.setName=()=>{};app.setPath=()=>{};app.setAppUserModelId=()=>{};app.requestSingleInstanceLock=()=>true;app.whenReady=()=>Promise.resolve();app.getPath=()=>__dirname;app.quit=()=>{quits++;};
  app.exit=code=>exits.push(code);if(profileError)app.setPath=()=>{throw profileError;};
  class Window extends EventEmitter{constructor(){super();this.webContents=new EventEmitter();this.webContents.mainFrame={url:pathToFileURL(path.join(__dirname,'index.html')).href};this.webContents.session={setPermissionRequestHandler(){},setPermissionCheckHandler(){}};this.webContents.setWindowOpenHandler=()=>{};win=this;}isDestroyed(){return false;}loadFile(){return Promise.resolve();}}
  const view={localLibraries:[],remoteLibraries:[],savedAssociations:[],remotePhase:'offline',timingAuthorized:false};
  class Worker{constructor(){worker=this;this.child=null;}async open(){this.child={};return view;}async request(){return view;}async close(){if(closeRelease)await closeRelease.promise;this.child=null;return exit;}}
  class Backend extends EventEmitter{constructor(){super();backend=this;this.child=null;this.state={phase:'idle',log:''};this.starts=0;}snapshot(){return this.state;}start(mode,lan,recordings,librarySettingsFile){assert.equal(librarySettingsFile,path.join(__dirname,'studio-libraries.json'));assert.equal(worker.child,null,'Worker still active at launch');this.starts++;this.child={};return this.state;}}
  const modules={electron:{app,BrowserWindow:Window,ipcMain:{handle:(name,fn)=>handlers.set(name,fn)},Menu:{setApplicationMenu(){}},dialog:{},clipboard:{}},'./preflight.cjs':{preflight:async()=>({files:{ok:true}})},'./dashboard-process.cjs':{DashboardProcess:Backend},'./settings.cjs':{DEFAULT_RECORDINGS:'X',loadSettings:()=>({recordings:'X',error:null}),saveSettings:()=>({})},'./library-setup-process.cjs':{LibrarySetupProcess:Worker},'./library-setup-controller.cjs':{LibrarySetupController:Controller},'./device-selection.cjs':{ControllerSelection:class{async select(){assert.equal(worker.child,null);return selected;}snapshot(){return {message:selected?'Fixture':'No compatible controller',deviceToken:selected};}}}};
  modules.electron.dialog.showErrorBox=(...args)=>errors.push(args);
  let guidePreference=null;
  const {validatePreference}=require('./onboarding-preference.cjs');
  modules['./onboarding-preference.cjs']={
    readOnboarding:profile=>{assert.equal(profile,__dirname);return {preference:guidePreference,fresh:guidePreference===null};},
    saveOnboarding:(profile,value)=>{assert.equal(profile,__dirname);guidePreference=validatePreference(value);return guidePreference;}
  };
  const filename=path.join(__dirname,'main.cjs'),mainModule={exports:{}};
  const load=id=>Object.hasOwn(modules,id)?modules[id]:require(id);
  // CommonJS permits an early return from the module wrapper on profile failure.
  const execute=vm.runInNewContext(require('node:module').wrap(source),{process:{env:{npm_node_execpath:process.execPath}},console:{error(){}}},{filename});
  execute.call(mainModule.exports,mainModule.exports,load,mainModule,filename,__dirname);
  await new Promise(resolve=>setImmediate(resolve));
  return {handlers,invoke:(name,...args)=>handlers.get('studio:'+name)({sender:win.webContents,senderFrame:win.webContents.mainFrame},...args),app,backend,worker,win,exits,errors,quits:()=>quits,badExit:()=>{exit={code:null,signal:'SIGTERM'};},holdClose:()=>{let resolve;const promise=new Promise(r=>{resolve=r;});closeRelease={promise};return resolve;}};
}
test('profile initialization failure exits before admitting a launcher or backend',async()=>{
  const f=await fixture(LibrarySetupController,null,Error('Fixture profile unavailable'));
  assert.deepEqual(f.exits,[1]);assert.equal(f.errors.length,1);
  assert.equal(f.errors[0][0],'CuePoint profile unavailable');
  assert.match(f.errors[0][1],/Fixture profile unavailable/);
  assert.equal(f.handlers.size,0);assert.equal(f.win,undefined);assert.equal(f.backend,undefined);assert.equal(f.worker,undefined);
});
test('normal device nonselection preserves offline access and never launches live',async()=>{
  const f=await fixture(LibrarySetupController,null);
  assert.equal((await f.invoke('choose-device')).deviceToken,null);
  const view=await f.invoke('discover-libraries');assert.equal(view.remotePhase,'offline');assert.equal(view.controllerSelection.deviceToken,null);
  assert.equal((await f.invoke('launch','live',false)).controllerSelection.deviceToken,null);assert.equal(f.backend.starts,0);
  await f.invoke('launch','offline',false);assert.equal(f.backend.starts,1);
});
test('launcher awaits worker exit and excludes competing setup operations',async()=>{
  const f=await fixture();await f.invoke('libraries');const release=f.holdClose();const launching=f.invoke('launch','live',false);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.backend.starts,0);assert.ok(f.worker.child);await assert.rejects(f.invoke('discover-libraries'),/current operation/);release();await launching;assert.equal(f.backend.starts,1);await assert.rejects(f.invoke('libraries'),/stop the dashboard/);
});
test('abnormal worker retirement refuses this dashboard launch',async()=>{
  const f=await fixture();await f.invoke('libraries');f.badExit();await assert.rejects(f.invoke('launch','offline',false),/did not exit cleanly/);assert.equal(f.backend.starts,0);
});
test('launcher close waits for setup retirement and prevents pending launch',async()=>{
  const f=await fixture();await f.invoke('libraries');const release=f.holdClose();const launching=f.invoke('launch','live',false);const refused=assert.rejects(launching,/Launcher closing/);await new Promise(resolve=>setImmediate(resolve));
  let prevented=false;f.win.emit('close',{preventDefault(){prevented=true;}});assert.ok(prevented);assert.equal(f.quits(),0);release();await refused;await new Promise(resolve=>setImmediate(resolve));assert.equal(f.backend.starts,0);assert.equal(f.quits(),1);
});

// Exercise the actual main/preload boundary with an injected trusted controller.
// Controller/worker contracts have their own component tests; no hardware here.
function preload(f){
  let api;const calls=[];
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'preload.cjs'),'utf8'),{
    require:id=>{assert.equal(id,'electron');return {contextBridge:{exposeInMainWorld(name,value){assert.equal(name,'studio');api=value;}},ipcRenderer:{invoke(channel,...args){calls.push([channel,...args]);return f.invoke(channel.slice('studio:'.length),...args);}}};}
  },{filename:'preload.cjs'});
  return {api,calls};
}
const selection={deviceToken:'device',sourceName:'Library B (SD)',remoteUuid:'remote-uuid'};
const progressValue={total:352,processed:218,retrieved:217,unavailable:1,bytes:12345};
const plain=value=>JSON.parse(JSON.stringify(value));
function deferred(){let resolve,reject;const promise=new Promise((r,j)=>{resolve=r;reject=j;});return {promise,resolve,reject};}
test('setup guide IPC uses the active profile, strict state and existing admission guard',async()=>{
  const f=await fixture(),{api}=preload(f),value={version:1,status:'active',step:2};
  assert.deepEqual(plain(await api.onboarding()),{preference:null,fresh:true});
  assert.deepEqual(plain(await api.saveOnboarding(value)),value);
  assert.deepEqual(plain(await api.onboarding()),{preference:value,fresh:false});
  assert.throws(()=>f.invoke('save-onboarding',{...value,path:'untrusted'}),/Invalid setup guide preference/);
  assert.throws(()=>f.invoke('save-onboarding',value,'extra'),/Invalid setup guide arguments/);
  assert.throws(()=>f.invoke('onboarding','extra'),/Invalid setup guide arguments/);
  for(const name of ['onboarding','save-onboarding'])assert.throws(()=>f.handlers.get('studio:'+name)({sender:{},senderFrame:f.win.webContents.mainFrame},value),/Untrusted sender/);
  await f.invoke('launch','offline',false);
  assert.throws(()=>f.invoke('save-onboarding',{...value,status:'dismissed'}),/stop the dashboard/);
});
test('narrow preload methods route only to matching trusted controller methods',async()=>{
  const calls=[];
  const partial={download:{kind:'executed',artwork:{status:'partial'},installation:{backupName:'recovery.bak'}}};
  class Controller extends LibrarySetupController{
    async listBackups(...args){calls.push(['list',...args]);return {maintenance:{kind:'backups',backups:[]}};}
    async updateLibrary(id,progress){calls.push(['update',id,typeof progress]);return {maintenance:{kind:'cancelled'}};}
    async restoreLibrary(...args){calls.push(['restore',...args]);return {maintenance:{kind:'executed',artwork:{status:'database-only'}}};}
    async downloadLibrary(expected,progress){calls.push(['download',expected,typeof progress]);return partial;}
  }
  const f=await fixture(Controller);const {api}=preload(f);
  assert.equal((await api.listLibraryBackups('local')).maintenance.kind,'backups');
  assert.equal((await api.updateLibrary('local')).maintenance.kind,'cancelled');
  assert.equal((await api.restoreLibrary('local','backup.bak')).maintenance.artwork.status,'database-only');
  assert.equal(await api.downloadLibrary(selection),partial);
  assert.deepEqual(calls,[['list','local'],['update','local','function'],['restore','local','backup.bak'],['download',selection,'function']]);
  assert.ok(Object.isFrozen(api));
  for(const key of ['request','invoke','execute','send','on','ipcRenderer','prepareDownload','confirmMaintenance'])assert.equal(api[key],undefined);
});
test('new IPC routes reject untrusted senders, subframes and extra arguments',async()=>{
  let called=0;
  class Controller extends LibrarySetupController{
    async listBackups(){called++;}async updateLibrary(){called++;}async restoreLibrary(){called++;}async downloadLibrary(){called++;}
  }
  const f=await fixture(Controller);
  for(const [name,args] of [['list-library-backups',['local']],['update-library',['local']],['restore-library',['local','backup.bak']],['download-library',[selection]]]){
    const handler=f.handlers.get('studio:'+name);
    await assert.rejects(handler({sender:{},senderFrame:f.win.webContents.mainFrame},...args),/Untrusted sender/);
    await assert.rejects(handler({sender:f.win.webContents,senderFrame:{url:f.win.webContents.mainFrame.url}},...args),/Untrusted sender/);
    await assert.rejects(f.invoke(name,...args,{confirmed:true}),/Invalid library operation arguments/);
    await assert.rejects(f.invoke(name),/Invalid library operation arguments/);
  }
  assert.equal(called,0);assert.equal((await f.invoke('status')).libraryOperation,null);
});
test('status exposes only current validated progress and guards the entire update',async()=>{
  const finish=deferred();let emit;
  class Controller extends LibrarySetupController{
    async updateLibrary(id,progress){emit=progress;return finish.promise;}
  }
  const f=await fixture(Controller);const {api}=preload(f);const updating=api.updateLibrary('local');
  assert.deepEqual(plain((await api.status()).libraryOperation),{kind:'update',artworkProgress:null});
  emit({...progressValue,privatePlan:'not exposed'});
  assert.deepEqual(plain((await api.status()).libraryOperation),{kind:'update',artworkProgress:progressValue});
  await assert.rejects(api.launch('live',false),/current operation/);
  await assert.rejects(api.discoverLibraries(),/current operation/);
  await assert.rejects(api.listLibraryBackups('local'),/current operation/);
  await assert.rejects(api.restoreLibrary('local','backup.bak'),/current operation/);
  await assert.rejects(api.downloadLibrary(selection),/current operation/);
  finish.resolve({maintenance:{kind:'executed',artwork:{status:'partial'}}});
  assert.equal((await updating).maintenance.artwork.status,'partial');
  emit(progressValue);assert.equal((await api.status()).libraryOperation,null);
  await api.launch('offline',false);assert.equal(f.backend.starts,1);
  for(const call of [()=>api.updateLibrary('local'),()=>api.restoreLibrary('local','backup.bak'),()=>api.downloadLibrary(selection),()=>api.listLibraryBackups('local')])await assert.rejects(call(),/stop the dashboard/);
});
test('download progress is independent; failures clear state and old callbacks cannot change a later operation',async()=>{
  const first=deferred(),second=deferred();let oldEmit,newEmit;
  class Controller extends LibrarySetupController{
    async downloadLibrary(expected,progress){oldEmit=progress;return first.promise;}
    async updateLibrary(id,progress){newEmit=progress;return second.promise;}
  }
  const f=await fixture(Controller);const {api}=preload(f);
  const download=api.downloadLibrary(selection);const rejected=assert.rejects(download,/outcome unknown/);
  oldEmit(progressValue);assert.deepEqual(plain((await api.status()).libraryOperation),{kind:'download',artworkProgress:progressValue});
  first.reject(Error('outcome unknown'));await rejected;assert.equal((await api.status()).libraryOperation,null);
  const update=api.updateLibrary('local');oldEmit(progressValue);
  assert.deepEqual(plain((await api.status()).libraryOperation),{kind:'update',artworkProgress:null});
  newEmit(progressValue);second.resolve({maintenance:{kind:'cancelled'}});await update;
  assert.equal((await api.status()).libraryOperation,null);
});
test('quit waits for active offline restore and then retires setup worker',async()=>{
  const finish=deferred();
  class Controller extends LibrarySetupController{async restoreLibrary(){await this.snapshot();return finish.promise;}}
  const f=await fixture(Controller);const {api}=preload(f);const restoring=api.restoreLibrary('local','backup.bak');
  assert.deepEqual(plain((await api.status()).libraryOperation),{kind:'restore',artworkProgress:null});
  let prevented=false;f.win.emit('close',{preventDefault(){prevented=true;}});assert.ok(prevented);assert.equal(f.quits(),0);assert.ok(f.worker.child);
  await assert.rejects(api.launch('offline',false),/current operation/);
  finish.resolve({maintenance:{kind:'executed'}});await restoring;await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.quits(),1);assert.equal(f.worker.child,null);assert.equal(f.backend.starts,0);
});
