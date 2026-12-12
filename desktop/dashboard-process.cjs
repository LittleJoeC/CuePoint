'use strict';
const {spawn}=require('node:child_process');
const {EventEmitter}=require('node:events');
const path=require('node:path');
const {DashboardManagementChannel}=require('./dashboard-management-channel.cjs');
const {DEFAULT_RECORDINGS,validateRoot}=require('./settings.cjs');
const MODES=Object.freeze({
  live:{file:'s3-dashboard-live-artwork-server.js',url:'http://127.0.0.1:3767',marker:'F9B8 dashboard: http://127.0.0.1:3767'},
  offline:{file:'s3-dashboard-offline-replay-server.js',url:'http://127.0.0.1:3768',marker:'F9C5A2 offline dashboard: http://127.0.0.1:3768'}
});
// Snapshot main-process versions, never a renderer user agent or inherited env.
const RUNTIME_ENV='S3_DESKTOP_REPLAY_RUNTIME';
const LEGACY_ENV='S3_DESKTOP_LEGACY_CONTEXT';
function replayRuntime(runtime){
  if(!runtime||!['win32','linux','darwin'].includes(runtime.platform))return null;
  const version=v=>typeof v==='string'&&v.length<=64&&/^\d+(?:\.\d+){1,3}$/.test(v);
  if(!version(runtime.electron)||!version(runtime.chrome))return null;
  return JSON.stringify({platform:runtime.platform,electron:runtime.electron,chrome:runtime.chrome});
}
class DashboardProcess extends EventEmitter {
  constructor(root,executable,{spawnChild=spawn,startMs=90000,stopMs=30000,
    runtime={platform:process.platform,electron:process.versions.electron,chrome:process.versions.chrome},profileDirectory=null}={}){
    super();this.root=root;this.executable=executable;this.#runtime=replayRuntime(runtime);this.#profileDirectory=profileDirectory;this.spawnChild=spawnChild;this.startMs=startMs;this.stopMs=stopMs;this.child=null;this.timer=null;this.state={phase:'idle',mode:null,lan:false,url:null,lanUrls:[],message:'Ready to launch.',log:''};
  }
  #runtime;
  #profileDirectory;
  #management=null;
  snapshot(){return {...this.state,lanUrls:[...this.state.lanUrls]};}
  update(patch){Object.assign(this.state,patch);this.emit('state',this.snapshot());}
  clearTimer(){clearTimeout(this.timer);this.timer=null;}
  start(mode,lan,recordings=DEFAULT_RECORDINGS,librarySettingsFile=null,selectedDeviceToken=null){
    if(this.child)throw Error('A dashboard is already running or shutting down.');
    if(!Object.hasOwn(MODES,mode)||typeof lan!=='boolean'||(mode==='offline'&&lan))throw Error('Invalid dashboard launch.');
    if(selectedDeviceToken!==null&&(mode!=='live'||typeof selectedDeviceToken!=='string'||!(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(selectedDeviceToken))||selectedDeviceToken==='00000000-0000-0000-0000-000000000000'))throw Error('Invalid selected controller.');
    if(!this.executable||!path.isAbsolute(this.executable))throw Error('Node executable unavailable. Start the shell using npm.');
    const recordingRoot=validateRoot(recordings);
    if(librarySettingsFile!==null&&(typeof librarySettingsFile!=='string'||!path.isAbsolute(librarySettingsFile)||librarySettingsFile.length>4096||/[\x00-\x1f\x7f]/.test(librarySettingsFile)))throw Error('Invalid absolute library settings path.');
    const env={...process.env,S3_DESKTOP_RECORDING_ROOT:recordingRoot};
    // Never inherit a stale or differently-cased Windows setting from the shell.
    for(const key of Object.keys(env))if(['S3_DESKTOP_LIBRARY_SETTINGS','S3_DESKTOP_SELECTED_DEVICE',RUNTIME_ENV,LEGACY_ENV].includes(key.toUpperCase()))delete env[key];
    if(librarySettingsFile!==null)env.S3_DESKTOP_LIBRARY_SETTINGS=librarySettingsFile;
    if(mode==='live'&&selectedDeviceToken!==null)env.S3_DESKTOP_SELECTED_DEVICE=selectedDeviceToken;
    if(mode==='offline'&&this.#runtime!==null)env[RUNTIME_ENV]=this.#runtime;
    // One snapshot from the trusted launcher profile for this offline backend.
    // Do not pass the file path or reread it from individual worker threads.
    if(mode==='offline'&&this.#profileDirectory!==null){
      const legacy=require(path.join(this.root,'dist','research','s3','s3-legacy-compatibility.js'));
      const snapshot=legacy.serializeS3LegacyContext(legacy.readS3LegacyProfile(this.#profileDirectory));
      if(snapshot!==undefined)env[LEGACY_ENV]=snapshot;
    }
    const spec=MODES[mode];this.update({phase:'starting',mode,lan,url:null,lanUrls:[],message:'Starting '+mode+' dashboard…',log:''});
    let child;
    try{child=this.spawnChild(this.executable,[path.join(this.root,'dist','research','s3',spec.file),'--desktop',...(lan?['--lan']:[])],{cwd:this.root,env,windowsHide:true,stdio:mode==='offline'?['pipe','pipe','pipe','ipc']:['pipe','pipe','pipe'],shell:false});}
    catch(error){this.update({phase:'idle',mode:null,lan:false,message:'Launch failed: '+String(error)});throw error;}
    this.child=child;let partial='',failure=null;
    this.#management=mode==='offline'?new DashboardManagementChannel(child,path.win32.resolve(recordingRoot)):null;
    const log=(chunk,isStdout)=>{
      if(this.child!==child)return;
      const value=String(chunk);this.state.log=(this.state.log+value).slice(-16000);
      if(!isStdout)return;
      const lines=(partial+value).split(/\r?\n/);partial=lines.pop().slice(-4096);
      for(const line of lines){
        if(mode==='live'&&lan){
          const match=line.match(/F9B8 dashboard: (http:\/\/(?!127\.0\.0\.1:)\d+\.\d+\.\d+\.\d+:3767)\s*$/);
          if(match&&!this.state.lanUrls.includes(match[1]))this.state.lanUrls.push(match[1]);
        }
        // Only our spawned child's successful listen marker can admit a window.
        // A listener already running on this port cannot satisfy this check.
        if(this.state.phase==='starting'&&line.trim().endsWith(spec.marker)){
          this.clearTimer();this.update({phase:'running',url:spec.url,message:mode==='live'&&lan?'Live dashboard running with LAN enabled.':'Dashboard running.'});
          this.emit('ready',this.snapshot());
        }
      }
    };
    child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
    child.stdout.on('data',v=>log(v,true));child.stderr.on('data',v=>log(v,false));
    child.stdin.on('error',error=>{if(this.child===child){this.state.log=(this.state.log+'\nstdin: '+String(error)).slice(-16000);}});
    child.on('error',error=>{failure=error;if(this.child===child)this.update({message:'Dashboard process error: '+String(error)});});
    child.once('close',(code,signal)=>{
      if(this.child!==child)return;
      const expected=this.state.phase==='stopping';this.clearTimer();this.child=null;this.#management=null;
      this.update({phase:'idle',mode:null,lan:false,url:null,lanUrls:[],message:expected&&code===0?'Dashboard stopped cleanly.':`Dashboard exited (${failure?.message??signal??code??'unknown'}). Review diagnostics if unexpected.`});
      this.emit('stopped',{clean:expected&&code===0,code,signal});
    });
    this.timer=setTimeout(()=>{if(this.child===child&&this.state.phase==='starting'){this.update({message:'Startup has not completed. Check diagnostics or stop the dashboard.'});}},this.startMs);
    return this.snapshot();
  }
  // Trusted main-process methods only; do not expose via launcher preload or
  // browser endpoints. A future UI must establish operator evidence first.
  inspectManagement(){
    if(this.state.phase!=='running'||!this.#management)throw Error('Offline dashboard unavailable.');
    return this.#management.inspect();
  }
  assessRepair(selector,choice){
    if(this.state.phase!=='running'||!this.#management)throw Error('Offline dashboard unavailable.');
    return this.#management.assessRepair(selector,choice);
  }
  previewArtworkRepair(assessmentRevision){
    if(this.state.phase!=='running'||!this.#management)throw Error('Offline dashboard unavailable.');
    return this.#management.previewArtworkRepair(assessmentRevision);
  }
  reconstructionSources(owner){
    if(this.state.phase!=='running'||!this.#management)throw Error('Offline dashboard unavailable.');
    return this.#management.reconstructionSources(owner);
  }
  reconstructionPreview(request){
    if(this.state.phase!=='running'||!this.#management)throw Error('Offline dashboard unavailable.');
    return this.#management.reconstructionPreview(request);
  }
  closeReconstructionAudition(){
    if(this.state.phase!=='running'||!this.#management)throw Error('Offline dashboard unavailable.');
    return this.#management.closeReconstructionAudition();
  }
  applyReconstructionCalibrations(draftId){
    if(this.state.phase!=='running'||!this.#management)throw Error('Offline dashboard unavailable.');
    return this.#management.applyReconstructionCalibrations(draftId);
  }
  openIndividualCalibration(draftId,name,startNs){
    if(this.state.phase!=='running'||!this.#management)throw Error('Offline dashboard unavailable.');
    return this.#management.openIndividualCalibration(draftId,name,startNs);
  }
  finishIndividualCalibration(draftId,sessionToken,revision){
    if(this.state.phase!=='running'||!this.#management)throw Error('Offline dashboard unavailable.');
    return this.#management.finishIndividualCalibration(draftId,sessionToken,revision);
  }
  archivedRecordings(){
    if(this.state.phase!=='running'||!this.#management)throw Error('Offline dashboard unavailable.');
    return this.#management.archivedRecordings();
  }
  trackRecoverySegments(reconstructionId){
    if(this.state.phase!=='running'||!this.#management)throw Error('Offline dashboard unavailable.');
    return this.#management.trackRecoverySegments(reconstructionId);
  }
  previewTrackRecovery(selection){
    if(this.state.phase!=='running'||!this.#management)throw Error('Offline dashboard unavailable.');
    return this.#management.previewTrackRecovery(selection);
  }
  executeManagement(request,readEvidence){
    if(this.state.phase!=='running'||!this.#management)throw Error('Offline dashboard unavailable.');
    return this.#management.execute(request,readEvidence);
  }
  managementProgress(){return this.state.phase==='running'?this.#management?.progress()??null:null;}
  revokeManagement(){this.#management?.revoke();}
  stop(){
    if(!this.child||this.state.phase==='stopping')return this.snapshot();
    const child=this.child;this.clearTimer();this.update({phase:'stopping',url:null,message:'Stopping dashboard safely. Waiting for pending work…'});
    // Both --desktop servers honor quit and EOF. Never terminate a child while
    // it might be finalizing a live recording or persisting a calibration.
    try{child.stdin.end('quit\n');}catch(error){this.update({message:'Unable to send quit: '+String(error)});}
    this.timer=setTimeout(()=>{if(this.child===child)this.update({message:'Shutdown is still pending. The application will remain open to protect recording data.'});},this.stopMs);
    return this.snapshot();
  }
}
module.exports={DashboardProcess,MODES};
