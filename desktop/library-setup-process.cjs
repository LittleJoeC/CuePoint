'use strict';
const {spawn}=require('node:child_process');
const path=require('node:path');
const MAINTENANCE=new Map([
  ['maintenance-list-backups','backups'],['maintenance-prepare-update','preview'],['maintenance-prepare-restore','preview'],
  ['maintenance-cancel','cancelled'],['maintenance-execute','executed']
]);
const DOWNLOAD=new Map([['download-prepare','preview'],['download-cancel','cancelled'],['download-execute','executed']]);
const OPS=new Set(['snapshot','refresh-local','refresh-remote','choose-folder','remove-folder','confirm-association','remove-association',...MAINTENANCE.keys(),...DOWNLOAD.keys()]);
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const hash=v=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v);
const str=(v,max=4096)=>typeof v==='string'&&v.length>0&&v.length<=max&&!/[\x00-\x1f\x7f]/.test(v);
const size=v=>Number.isSafeInteger(v)&&v>=0&&v<=128*1024*1024;
const fields=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.prototype.hasOwnProperty.call(v,k));
const backupName=v=>str(v,256)&&/^m\.db\.[0-9a-f-]{36}\.\d{8}T\d{9}Z\.[0-9a-f-]{36}\.[0-9a-f]{64}\.bak$/.test(v);
const EXECUTE=new Set(['maintenance-execute','download-execute']);
const count=v=>Number.isSafeInteger(v)&&v>=0&&v<=100000;
function validArtwork(a,allowDatabaseOnly){
  return fields(a,['status','installed','replaced','unchanged','unavailable','retained','countsComplete','reason','timingAuthorized'])&&
    [a.installed,a.replaced,a.unchanged,a.unavailable,a.retained].every(count)&&a.installed+a.replaced+a.unchanged<=10000&&
    typeof a.countsComplete==='boolean'&&a.timingAuthorized===false&&
    (a.status==='complete'?a.countsComplete&&a.reason===null&&a.unavailable===0&&a.retained===0:
      a.status==='partial'?typeof a.reason==='string'&&a.reason.length>0&&a.reason.length<=32768:
      allowDatabaseOnly&&a.status==='database-only'&&a.countsComplete&&typeof a.reason==='string'&&a.reason.length>0&&a.reason.length<=32768&&
      a.installed+a.replaced+a.unchanged+a.unavailable+a.retained===0);
}
function validProgress(v,previous){
  return fields(v,['total','processed','retrieved','unavailable','bytes'])&&
    [v.total,v.processed,v.retrieved,v.unavailable].every(count)&&v.total<=10000&&v.processed<=v.total&&
    v.retrieved+v.unavailable===v.processed&&Number.isSafeInteger(v.bytes)&&v.bytes>=0&&v.bytes<=512*1024*1024&&
    (previous?v.total===previous.total&&v.processed===previous.processed+1&&v.retrieved>=previous.retrieved&&v.unavailable>=previous.unavailable&&
      v.bytes>=previous.bytes&&(v.retrieved===previous.retrieved?v.bytes===previous.bytes:v.bytes>previous.bytes):v.processed===0&&v.bytes===0);
}
function validMaintenance(view,p,approved){
  const expected=MAINTENANCE.get(p.op),m=view.maintenance;
  if(!expected)return !Object.prototype.hasOwnProperty.call(view,'maintenance');
  if(!p.args||typeof p.args!=='object'||!m||m.kind!==expected)return false;
  if(expected==='backups')return fields(m,['kind','backups'])&&Array.isArray(m.backups)&&m.backups.every(b=>
    fields(b,['name','timestamp','sha256','bytes'])&&backupName(b.name)&&uuid(p.args.configurationId)&&b.name.startsWith('m.db.'+p.args.configurationId.toLowerCase()+'.')&&/^\d{8}T\d{9}Z$/.test(b.timestamp)&&hash(b.sha256)&&size(b.bytes));
  if(expected==='cancelled')return fields(m,['kind','planId'])&&uuid(m.planId)&&m.planId===p.args.planId;
  if(expected==='preview'){
    const v=m.preview,update=p.op==='maintenance-prepare-update';
    return fields(m,['kind','preview'])&&fields(v,['planId','operation','configurationId','databasePath','previousSha256','previousBytes','candidateSha256','candidateBytes','sourceName','backupName','expiresAt','timingAuthorized'])&&
      uuid(v.planId)&&v.operation===(update?'update':'restore')&&uuid(v.configurationId)&&v.configurationId===p.args.configurationId&&str(v.databasePath)&&hash(v.previousSha256)&&size(v.previousBytes)&&hash(v.candidateSha256)&&size(v.candidateBytes)&&
      (update?str(v.sourceName,128)&&v.backupName===null:v.sourceName===null&&backupName(v.backupName)&&v.backupName===p.args.backupName)&&Number.isSafeInteger(v.expiresAt)&&v.expiresAt>0&&v.timingAuthorized===false;
  }
  const r=m.result;
  return fields(m,['kind','result','recoveryBackupName','outgoingCheckpoint','artwork'])&&approved&&approved.planId===p.args.planId&&
    backupName(m.recoveryBackupName)&&m.recoveryBackupName.startsWith('m.db.'+approved.configurationId.toLowerCase()+'.')&&m.recoveryBackupName.endsWith('.'+approved.previousSha256+'.bak')&&
    (m.outgoingCheckpoint==='verified'||(approved.operation==='restore'&&m.outgoingCheckpoint==='database-unreadable'))&&validArtwork(m.artwork,approved.operation==='restore')&&fields(r,['status','databasePath','previousSha256','currentSha256','currentInformationUuid','backupName','timingAuthorized'])&&
    r.databasePath===approved.databasePath&&r.previousSha256===approved.previousSha256&&r.currentSha256===approved.candidateSha256&&hash(r.previousSha256)&&hash(r.currentSha256)&&(r.currentInformationUuid===null||uuid(r.currentInformationUuid))&&r.timingAuthorized===false&&
    (r.status==='unchanged'?r.backupName===null&&r.previousSha256===r.currentSha256:r.status==='replaced'&&r.backupName===m.recoveryBackupName&&r.previousSha256!==r.currentSha256);
}
function validDownload(view,p,approved){
  const expected=DOWNLOAD.get(p.op),d=view.download;
  if(!expected)return !Object.prototype.hasOwnProperty.call(view,'download');
  if(!p.args||typeof p.args!=='object'||!d||d.kind!==expected)return false;
  if(expected==='cancelled')return fields(d,['kind','planId'])&&uuid(d.planId)&&d.planId===p.args.planId;
  if(expected==='preview'){
    const v=d.preview;
    return fields(d,['kind','preview'])&&fields(v,['planId','configurationId','selectedFolder','databasePath','deviceToken','sourceName','informationUuid','sha256','imageBytes','expiresAt','timingAuthorized'])&&
      uuid(v.planId)&&uuid(v.configurationId)&&str(v.selectedFolder)&&path.isAbsolute(v.selectedFolder)&&str(v.databasePath)&&v.databasePath===path.join(v.selectedFolder,'Engine Library','Database2','m.db')&&
      uuid(v.deviceToken)&&v.deviceToken===p.args.deviceToken&&str(v.sourceName,128)&&v.sourceName===p.args.sourceName&&uuid(v.informationUuid)&&v.informationUuid===p.args.remoteUuid&&
      hash(v.sha256)&&size(v.imageBytes)&&v.imageBytes>=512&&Number.isSafeInteger(v.expiresAt)&&v.expiresAt>0&&v.timingAuthorized===false;
  }
  const i=d.installation,c=i?.configuration;
  return fields(d,['kind','planId','installation','initialCheckpoint','artwork'])&&validArtwork(d.artwork,false)&&d.artwork.retained===0&&
    (d.initialCheckpoint==='verified'||(d.initialCheckpoint==='unavailable'&&d.artwork.status==='partial'))&&uuid(d.planId)&&d.planId===p.args.planId&&approved&&approved.planId===d.planId&&
    fields(i,['configuration','databasePath','artworkFolder','backupName','sha256','informationUuid','imageBytes','timingAuthorized'])&&
    fields(c,['configurationId','selectedFolder'])&&c.configurationId===approved.configurationId&&c.selectedFolder===approved.selectedFolder&&
    i.databasePath===approved.databasePath&&i.artworkFolder===path.join(c.selectedFolder,'Engine Library','Artwork')&&backupName(i.backupName)&&i.backupName.startsWith('m.db.'+c.configurationId+'.')&&i.backupName.endsWith('.'+approved.sha256+'.bak')&&
    i.sha256===approved.sha256&&i.informationUuid===approved.informationUuid&&i.imageBytes===approved.imageBytes&&i.timingAuthorized===false&&
    view.localLibraries.filter(l=>l?.configurationId===c.configurationId&&l.selectedFolder===c.selectedFolder&&l.databasePath===i.databasePath&&l.informationUuid===i.informationUuid&&l.status==='ready').length===1&&
    view.savedAssociations.filter(a=>a?.deviceToken===approved.deviceToken&&a.sourceName===approved.sourceName&&a.remoteInformationUuid===approved.informationUuid&&a.localConfigurationId===c.configurationId&&a.localInformationUuid===i.informationUuid&&a.localDatabasePath===i.databasePath).length===1;
}
// Trusted main-process only. Do not expose generic request() to the renderer.
// Own exactly one child, permit one in-flight request, and keep ownership until
// the OS reports close. A timed-out mutation may have saved; reopen to reload.
class LibrarySetupProcess {
  constructor(root,executable,{spawnChild=spawn,requestMs=120000,stopMs=10000,combinedMaxMs=1800000}={}){
    this.root=root;this.executable=executable;this.spawnChild=spawnChild;this.requestMs=requestMs;this.stopMs=stopMs;this.combinedMaxMs=combinedMaxMs;
    this.child=null;this.pending=null;this.downloadPreview=null;this.maintenancePreview=null;this.nextId=0;this.stopping=false;this.closed=null;this.log='';
  }
  async open(settingsFile,selectedDeviceToken=null){
    if(this.child)throw Error('Library setup already running or shutting down.');
    if(!this.executable||!path.isAbsolute(this.executable)||!path.isAbsolute(settingsFile))throw Error('Expected absolute Node executable and settings file.');
    if(selectedDeviceToken!==null&&(!uuid(selectedDeviceToken)||selectedDeviceToken==='00000000-0000-0000-0000-000000000000'))throw Error('Invalid selected controller.');
    this.log='';this.stopping=false;this.downloadPreview=null;this.maintenancePreview=null;
    const child=this.spawnChild(this.executable,[path.join(this.root,'dist','research','s3','s3-library-setup-worker.js'),settingsFile,...(selectedDeviceToken===null?[]:[selectedDeviceToken])],{
      cwd:this.root,windowsHide:true,shell:false,stdio:['ignore','pipe','pipe','ipc']
    });
    this.child=child;
    this.closed=new Promise(resolve=>{
      child.once('close',(code,signal)=>{
        if(this.child===child){this.rejectPending(Error(`Library setup exited (${signal??code??'unknown'}).`));this.child=null;this.stopping=false;}
        resolve({code,signal});
      });
    });
    const log=chunk=>{if(this.child===child)this.log=(this.log+String(chunk)).slice(-16000);};
    child.stdout?.on('data',log);child.stderr?.on('data',log);
    child.on('error',error=>{if(this.child===child){this.rejectPending(error);this.retire(child);}});
    child.on('disconnect',()=>{if(this.child===child&&!this.stopping){this.rejectPending(Error('Library setup IPC disconnected.'));this.retire(child);}});
    child.on('message',message=>{
      if(this.child!==child||this.stopping)return;
      const p=this.pending;
      if(message&&Object.prototype.hasOwnProperty.call(message,'progress')){
        const preview=p?.op==='download-execute'?this.downloadPreview:this.maintenancePreview;
        const valid=p&&EXECUTE.has(p.op)&&preview&&preview.planId===p.args?.planId&&p.args.confirmed===true&&p.args.writersClosed===true&&
          (p.op==='download-execute'||preview.operation==='update')&&fields(message,['id','progress'])&&message.id===p.id&&validProgress(message.progress,p.progress);
        if(!valid){this.rejectPending(Error('Invalid library setup progress.'));this.retire(child);return;}
        p.progress=Object.freeze({...message.progress});this.armTimeout(p,child);
        try{p.onProgress?.(p.progress);}catch(error){this.log=(this.log+'\nArtwork progress listener: '+String(error)).slice(-16000);}
        return;
      }
      const valid=message&&typeof message==='object'&&!Array.isArray(message)&&p&&message.id===p.id&&
        ((message.ok===true&&Object.keys(message).length===3&&message.view&&typeof message.view==='object'&&!Array.isArray(message.view)&&message.view.timingAuthorized===false&&Array.isArray(message.view.localLibraries)&&Array.isArray(message.view.remoteLibraries)&&Array.isArray(message.view.savedAssociations)&&validMaintenance(message.view,p,this.maintenancePreview)&&validDownload(message.view,p,this.downloadPreview))||
         (message.ok===false&&Object.keys(message).length===3&&typeof message.error==='string'));
      if(!valid){this.rejectPending(Error('Invalid library setup response.'));this.retire(child);return;}
      this.pending=null;clearTimeout(p.timer);
      if(message.ok){
        if(p.op==='maintenance-prepare-update'||p.op==='maintenance-prepare-restore')this.maintenancePreview=Object.freeze({...message.view.maintenance.preview});
        if(p.op==='maintenance-execute'||p.op==='maintenance-cancel')this.maintenancePreview=null;
        if(p.op==='download-prepare')this.downloadPreview=Object.freeze({...message.view.download.preview});
        if(p.op==='download-execute'||p.op==='download-cancel')this.downloadPreview=null;
        p.resolve(message.view);
      }else{
        // A failed execute may have written files; do not treat its preview as
        // approval for a new operation. Worker still enforces single-use plans.
        if(p.op==='download-execute'&&p.args?.confirmed===true&&p.args?.writersClosed===true&&p.args.planId===this.downloadPreview?.planId)this.downloadPreview=null;
        if(p.op==='maintenance-execute'&&p.args?.confirmed===true&&p.args?.writersClosed===true&&p.args.planId===this.maintenancePreview?.planId)this.maintenancePreview=null;
        p.reject(Error(message.error));
      }
    });
    try{return await this.request('snapshot',{});}catch(error){await this.close();throw error;}
  }
  rejectPending(error){const p=this.pending;if(p){this.pending=null;clearTimeout(p.timer);p.reject(error);}}
  retire(child){if(this.child!==child)return;this.stopping=true;try{child.kill();}catch{/* retain ownership until close */}}
  // Progress is an idle watchdog, not permission for an unbounded operation.
  armTimeout(p,child){
    clearTimeout(p.timer);
    const remaining=p.deadline-Date.now();
    p.timer=setTimeout(()=>{
      if(this.pending!==p)return;
      this.rejectPending(Error('Library setup request timed out. Reopen setup to reload saved settings.'));this.retire(child);
    },Math.max(0,Math.min(this.requestMs,remaining)));
  }
  async request(op,args={},onProgress){
    if(onProgress!==undefined&&(typeof onProgress!=='function'||!EXECUTE.has(op)))throw Error('Unsupported progress listener.');
    if(!OPS.has(op))throw Error('Unsupported library setup operation.');
    const child=this.child;
    if(!child||this.stopping||!child.connected)throw Error('Library setup not available.');
    if(this.pending)throw Error('Library setup request already in progress.');
    const id=++this.nextId;
    return new Promise((resolve,reject)=>{
      this.pending={id,op,args,resolve,reject,timer:null,progress:null,onProgress,deadline:Date.now()+(EXECUTE.has(op)?this.combinedMaxMs:this.requestMs)};
      this.armTimeout(this.pending,child);
      const failed=error=>{if(error&&this.child===child&&this.pending?.id===id){this.rejectPending(error);this.retire(child);}};
      try{child.send({id,op,args},failed);}catch(error){failed(error);}
    });
  }
  async close(){
    const child=this.child;if(!child)return;
    const closed=this.closed;
    if(!this.stopping){
      if(this.pending)throw Error('Wait for the current library setup request to finish.');
      this.stopping=true;
      try{child.send({id:++this.nextId,op:'close',args:{}},error=>{if(error)this.retire(child);});}catch{this.retire(child);}
    }
    const timer=setTimeout(()=>this.retire(child),this.stopMs);
    try{return await closed;}finally{clearTimeout(timer);}
  }
}
module.exports={LibrarySetupProcess};
