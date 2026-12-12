'use strict';
const {app,BrowserWindow,ipcMain,Menu,dialog,clipboard}=require('electron');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {preflight}=require('./preflight.cjs');
const {DashboardProcess}=require('./dashboard-process.cjs');
const {loadSettings,saveSettings,resetSettings}=require('./settings.cjs');
const {readOnboarding,saveOnboarding}=require('./onboarding-preference.cjs');
const {LibrarySetupProcess}=require('./library-setup-process.cjs');
const {LibrarySetupController}=require('./library-setup-controller.cjs');
const {ControllerSelection}=require('./device-selection.cjs');
const {installManagementIpc}=require('./recording-management/controller.cjs');
const {PlaybackHistory}=require('./recording-management/playback-history.cjs');
const icon=path.join(__dirname,'assets','cuepoint.ico');
// Select the profile before Electron readiness and the single-instance lock.
try{require('./profile-mode.cjs').configureProfile(app);}
catch(error){
  dialog.showErrorBox('CuePoint profile unavailable','CuePoint could not initialize its profile. No fallback or settings migration was attempted.\n\n'+String(error.message??error));
  app.exit(1);return;
}
app.setAppUserModelId('CuePoint');
let settingsFile,settings,setup,deviceSelection,checkpointReplay=async()=>null;
// F9C9D: packaged backends run outside the Electron application folder.
const root=app.isPackaged?path.join(process.resourcesPath,'backend'):path.resolve(__dirname,'..');
const page=path.join(__dirname,'index.html');
const executable=app.isPackaged?path.join(root,'runtime','node.exe'):process.env.npm_node_execpath;
const backend=new DashboardProcess(root,executable,{profileDirectory:app.getPath('userData')});
const setupWorker=new LibrarySetupProcess(root,executable);
let win=null,dashboard=null,checking=false,asking=false,quitAfterStop=false,allowQuit=false;
let quitAfterSetup=false,closingSetup=false;
let libraryOperation=null;
const popups=new Set();
function trusted(event){
  if(!win||win.isDestroyed()||event.sender!==win.webContents||event.senderFrame?.url!==pathToFileURL(page).href||event.senderFrame!==win.webContents.mainFrame)throw Error('Untrusted sender');
}
function closeViews(){
  for(const popup of popups)if(!popup.isDestroyed())popup.destroy();
  popups.clear();if(dashboard&&!dashboard.isDestroyed())dashboard.destroy();dashboard=null;
}
function finishQuit(){allowQuit=true;app.quit();}
// Keep the application alive until setup work has finished and its child is gone.
async function maybeQuitSetup(){
  if(!quitAfterSetup||checking||closingSetup||backend.child||allowQuit)return;
  closingSetup=true;
  try{await setup?.close();}catch(error){console.error('Library setup shutdown:',error);}
  finally{closingSetup=false;}
  if(!setupWorker.child)finishQuit();else quitAfterSetup=false;
}
function endCheck(){checking=false;void maybeQuitSetup();}
function guardSetup(){if(checking||backend.child||quitAfterSetup||allowQuit)throw Error('Wait for the current operation or stop the dashboard.');}
function canSelectDevice(){return !!win&&!win.isDestroyed()&&!quitAfterSetup&&!allowQuit&&!backend.child&&!setupWorker.child;}
async function selectDevice(force=false){
  await setup.close();setup.selectedDeviceToken=null;
  if(!canSelectDevice())throw Error('Launcher closing or library setup still active');
  const id=await deviceSelection.select(force);
  if(!canSelectDevice())throw Error('Launcher closing or library setup still active');
  setup.selectedDeviceToken=id;return id;
}
async function discoverLibraries(){const selected=await selectDevice();return selected===null?{...await setup.snapshot(),controllerSelection:deviceSelection.snapshot()}:setup.refreshRemote();}
function setupHandler(channel,action){
  ipcMain.handle(channel,async(event,...args)=>{
    trusted(event);guardSetup();checking=true;
    try{return await action(...args);}finally{endCheck();}
  });
}
// The launcher already polls status. Keep only the latest validated progress
// for the single guarded operation; never expose worker requests or callbacks.
function libraryOperationHandler(channel,kind,arity,action){
  setupHandler(channel,async(...args)=>{
    if(args.length!==arity)throw Error('Invalid library operation arguments');
    const current={kind,artworkProgress:null};
    libraryOperation=current;
    const progress=value=>{
      if(libraryOperation!==current)return;
      // LibrarySetupProcess has validated the request scope and monotonic counts.
      const {total,processed,retrieved,unavailable,bytes}=value;
      current.artworkProgress={total,processed,retrieved,unavailable,bytes};
    };
    try{return await action(args,progress);}finally{libraryOperation=null;}
  });
}
async function requestStop(quit=false){
  if(!backend.child){if(quit){quitAfterSetup=true;await maybeQuitSetup();}return backend.snapshot();}
  if(backend.state.phase==='stopping'){if(quit)quitAfterStop=true;return backend.snapshot();}
  if(asking)return backend.snapshot();
  asking=true;
  try{
    if(backend.state.mode==='live'){
      const parent=dashboard&&!dashboard.isDestroyed()?dashboard:win;
      const opts={type:'question',buttons:['Keep running','Stop dashboard'],defaultId:0,cancelId:0,title:'Stop Recording Studio?',message:'Stop Recording Studio and finalize any active telemetry recording?',detail:'The application will wait for the server to finish its shutdown.'};
      const answer=parent&&!parent.isDestroyed()?await dialog.showMessageBox(parent,opts):await dialog.showMessageBox(opts);
      if(answer.response!==1)return backend.snapshot();
    }
    if(quit)quitAfterStop=true;
    if(backend.state.mode==='offline')await checkpointReplay({shutdown:true});
    // Close clients first; server waits for admitted saves and recording finalization.
    closeViews();
    if(backend.child)return backend.stop();
    if(quitAfterStop)finishQuit();
    return backend.snapshot();
  }finally{asking=false;}
}
function sameOrigin(raw,origin){try{return new URL(raw).origin===origin;}catch{return false;}}
function restrictView(view,origin,mode){
  view.webContents.on('will-navigate',(event,url)=>{if(!sameOrigin(url,origin))event.preventDefault();});
  view.webContents.on('will-redirect',(event,url)=>{if(!sameOrigin(url,origin))event.preventDefault();});
  view.webContents.setWindowOpenHandler(({url})=>{
    // Retain the existing offline raw-WAV preview link; no arbitrary popups.
    if(mode==='offline'&&sameOrigin(url,origin)&&/^\/api\/replay\/audio\/[1-9][0-9]*$/.test(new URL(url).pathname))return {action:'allow',overrideBrowserWindowOptions:{width:850,height:420,icon,autoHideMenuBar:true,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true}}};
    return {action:'deny'};
  });
  view.webContents.on('did-create-window',popup=>{
    popups.add(popup);popup.webContents.setWindowOpenHandler(()=>({action:'deny'}));
    popup.webContents.on('will-navigate',(event,url)=>{if(!sameOrigin(url,origin))event.preventDefault();});
    popup.webContents.on('will-redirect',(event,url)=>{if(!sameOrigin(url,origin))event.preventDefault();});
    popup.on('closed',()=>popups.delete(popup));
  });
}
backend.on('ready',state=>{
  if(!win||win.isDestroyed()||backend.state.phase!=='running')return;
  const view=new BrowserWindow({width:1500,height:900,minWidth:800,minHeight:600,backgroundColor:'#111722',icon,title:state.mode==='live'?'CuePoint — Recording Studio':'CuePoint — Offline Replay',autoHideMenuBar:true,webPreferences:{...(state.mode==='offline'?{preload:path.join(__dirname,'recording-management','preload.cjs')}:{ }),sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true}});
  dashboard=view;restrictView(view,state.url,state.mode);
  view.on('close',event=>{if(backend.child){event.preventDefault();void requestStop(false).catch(error=>console.error(error));}});
  view.on('closed',()=>{if(dashboard===view)dashboard=null;});
  view.loadURL(state.url).catch(error=>{console.error('Dashboard navigation failed:',error);backend.update({message:'Dashboard window failed to load. Stop and retry.'});});
});
backend.on('stopped',()=>{closeViews();if(quitAfterStop)finishQuit();else if(win&&!win.isDestroyed()){win.show();win.focus();}});
if(!app.requestSingleInstanceLock())app.quit();
else {
  app.on('second-instance',()=>{if(win&&!win.isDestroyed()){if(win.isMinimized())win.restore();win.focus();}});
  app.whenReady().then(()=>{
    Menu.setApplicationMenu(null);
    checkpointReplay=installManagementIpc({ipcMain,backend,getDashboard:()=>dashboard,getRecordingRoot:()=>settings.recordings,
      playbackHistory:new PlaybackHistory(path.join(app.getPath('userData'),'studio-playback-history.json')),
      confirmOperation:async(view,details)=>{
        const answer=await dialog.showMessageBox(view,{type:'question',title:details.title,message:details.message,
          detail:details.detail,buttons:['Cancel','Confirm'],defaultId:0,cancelId:0,noLink:true});
        return answer.response===1;
      },
      reportRestoreFailure:async(view,reason)=>{
        await dialog.showMessageBox(view,{type:'warning',title:'Replay restoration incomplete',
          message:'The previous replay could not be fully restored.',detail:reason+'\nReturn to replay to review the current state. No automatic retry will be attempted.',buttons:['OK'],noLink:true});
      },
      closeAudioPopups:()=>{
      for(const popup of popups)if(!popup.isDestroyed())popup.destroy();
      popups.clear();
    }});
    settingsFile=path.join(app.getPath('userData'),'studio-settings.json');
    settings=loadSettings(settingsFile);
    deviceSelection=new ControllerSelection(path.join(app.getPath('userData'),'studio-device.json'),root,executable,dialog,()=>win,{canContinue:canSelectDevice});
    setup=new LibrarySetupController(setupWorker,path.join(app.getPath('userData'),'studio-libraries.json'),dialog,()=>win);
    win=new BrowserWindow({width:820,height:880,minWidth:620,minHeight:580,backgroundColor:'#111722',icon,title:'CuePoint',webPreferences:{preload:path.join(__dirname,'preload.cjs'),contextIsolation:true,sandbox:true,nodeIntegration:false,webSecurity:true}});
    win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
    win.webContents.on('will-navigate',event=>event.preventDefault());
    win.webContents.session.setPermissionRequestHandler((_wc,_permission,callback)=>callback(false));
    win.webContents.session.setPermissionCheckHandler(()=>false);
    setupHandler('studio:libraries',()=>setup.snapshot());
    setupHandler('studio:refresh-local-libraries',()=>setup.refreshLocal());
    setupHandler('studio:discover-libraries',discoverLibraries);
    setupHandler('studio:retry-discovery',discoverLibraries);
    setupHandler('studio:choose-device',async(...args)=>{
      if(args.length)throw Error('Invalid controller selection arguments');
      await selectDevice(true);return deviceSelection.snapshot();
    });
    setupHandler('studio:choose-library',id=>setup.chooseFolder(id));
    setupHandler('studio:remove-library',id=>setup.removeFolder(id));
    setupHandler('studio:confirm-library',expected=>setup.confirmAssociation(expected));
    setupHandler('studio:remove-association',(token,source)=>setup.removeAssociation(token,source));
    setupHandler('studio:list-library-backups',(...args)=>{
      if(args.length!==1)throw Error('Invalid library operation arguments');
      return setup.listBackups(args[0]);
    });
    libraryOperationHandler('studio:update-library','update',1,([id],progress)=>setup.updateLibrary(id,progress));
    libraryOperationHandler('studio:restore-library','restore',2,([id,backup])=>setup.restoreLibrary(id,backup));
    libraryOperationHandler('studio:download-library','download',1,([expected],progress)=>setup.downloadLibrary(expected,progress));
    ipcMain.handle('studio:settings',event=>{trusted(event);return settings;});
    ipcMain.handle('studio:onboarding',(event,...args)=>{trusted(event);if(args.length)throw Error('Invalid setup guide arguments');return readOnboarding(app.getPath('userData'));});
    ipcMain.handle('studio:save-onboarding',(event,...args)=>{trusted(event);guardSetup();if(args.length!==1)throw Error('Invalid setup guide arguments');return saveOnboarding(app.getPath('userData'),args[0]);});
    ipcMain.handle('studio:choose-recordings',async event=>{
      trusted(event);guardSetup();
      checking=true;
      try{
        const result=await dialog.showOpenDialog(win,{title:'Select recordings directory',...(settings.recordings?{defaultPath:settings.recordings}:{}),properties:['openDirectory']});
        if(result.canceled)return settings;
        settings=saveSettings(settingsFile,result.filePaths[0]);return settings;
      }finally{endCheck();}
    });
    ipcMain.handle('studio:reset-recordings',event=>{
      trusted(event);guardSetup();
      // Clearing is explicit; it never removes any recordings or library settings.
      settings=resetSettings(settingsFile);return settings;
    });
    ipcMain.handle('studio:copy-diagnostics',event=>{
      trusted(event);const state=backend.snapshot();
      clipboard.writeText(['CuePoint diagnostics','Recording directory: '+(settings.recordings??'Not selected'),'Dashboard: '+(state.mode??'none'),'Status: '+state.message,'','Library setup diagnostics:',setupWorker.log,'','Dashboard diagnostics:',state.log].join('\n'));return true;
    });
    ipcMain.handle('studio:preflight',async event=>{
      trusted(event);guardSetup();
      checking=true;try{const report=await preflight(root,executable,settings.recordings);if(settings.error)report.recordings={ok:false,detail:settings.error};return report;}finally{endCheck();}
    });
    ipcMain.handle('studio:launch',async(event,mode,lan)=>{
      trusted(event);guardSetup();
      if(!['live','offline'].includes(mode)||typeof lan!=='boolean'||(mode==='offline'&&lan))throw Error('Invalid launch request');
      checking=true;
      try{
        if(settings.error)throw Error(settings.error);
        const report=await preflight(root,executable,settings.recordings);
        if(!Object.values(report).every(item=>item.ok))throw Error('Compatibility check failed. Review the compatibility results.');
        await setup.close();
        if(!canSelectDevice())throw Error('Launcher closing or library setup still active');
        const selected=mode==='live'?await selectDevice():null;
        if(!canSelectDevice())throw Error('Launcher closing or library setup still active');
        if(mode==='live'&&selected===null)return {...backend.snapshot(),controllerSelection:deviceSelection.snapshot()};
        return backend.start(mode,lan,settings.recordings,setup.file,selected);
      }finally{endCheck();}
    });
    ipcMain.handle('studio:status',event=>{trusted(event);return {...backend.snapshot(),deviceSelection:deviceSelection.snapshot(),librarySetupOpen:!!setupWorker.child,libraryOperation:libraryOperation?{kind:libraryOperation.kind,artworkProgress:libraryOperation.artworkProgress?{...libraryOperation.artworkProgress}:null}:null};});
    ipcMain.handle('studio:stop',event=>{trusted(event);return requestStop(false);});
    win.loadFile(page).catch(error=>{console.error(error);app.exit(1);});
    win.on('close',event=>{if(!allowQuit&&(backend.child||setupWorker.child||checking||closingSetup)){event.preventDefault();void requestStop(true).catch(error=>console.error(error));}});
    win.on('closed',()=>{win=null;});
  });
  app.on('before-quit',event=>{if(!allowQuit&&(backend.child||setupWorker.child||checking||closingSetup)){event.preventDefault();void requestStop(true).catch(error=>console.error(error));}});
  app.on('window-all-closed',()=>app.quit());
}
