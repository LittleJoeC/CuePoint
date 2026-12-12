'use strict';
// Trusted Electron main-process adapter. The renderer never supplies a folder
// path or a generic worker operation; native dialogs and current inventory
// determine what can be persisted.
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs/promises');
class LibrarySetupController {
  constructor(worker,file,dialogs,parent){this.worker=worker;this.file=file;this.dialogs=dialogs;this.parent=parent;this.selectedDeviceToken=null;}
  async snapshot(){return this.worker.child?this.worker.request('snapshot'):this.worker.open(this.file,this.selectedDeviceToken);}
  async refreshLocal(){await this.snapshot();return this.worker.request('refresh-local');}
  async refreshRemote(){await this.snapshot();return this.worker.request('refresh-remote');}
  async retryRemote(){await this.close();return this.refreshRemote();}
  async ask(message,detail){
    const result=await this.dialogs.showMessageBox(this.parent(),{type:'question',title:'Library setup',message,detail,buttons:['Cancel','Confirm'],defaultId:0,cancelId:0,noLink:true});
    return result.response===1;
  }
  async chooseFolder(replaceId=null){
    const view=await this.snapshot();
    assert.ok(replaceId===null||typeof replaceId==='string','Invalid local configuration');
    const old=replaceId===null?null:view.localLibraries.find(l=>l.configurationId===replaceId);
    assert.ok(replaceId===null||old,'Local configuration no longer exists');
    const options={title:old?'Choose replacement database folder':'Choose database folder',properties:['openDirectory']};
    if(old)options.defaultPath=old.selectedFolder;
    const result=await this.dialogs.showOpenDialog(this.parent(),options);
    if(result.canceled)return view;
    assert.equal(result.filePaths.length,1,'Expected one folder');
    const folder=result.filePaths[0];
    if(old&&!await this.ask('Replace this library folder?',`${old.selectedFolder}\n→ ${folder}\n\nAny existing association will be removed and must be confirmed again. No music or database files will be deleted.`))return view;
    return this.worker.request('choose-folder',{folder,replaceId});
  }
  async removeFolder(configurationId){
    const view=await this.snapshot();
    const local=view.localLibraries.find(l=>l.configurationId===configurationId);
    assert.ok(local,'Local configuration no longer exists');
    if(!await this.ask('Remove this library from Studio?',`${local.selectedFolder}\n\nIts saved association will also be removed. No files will be deleted.`))return view;
    return this.worker.request('remove-folder',{configurationId});
  }
  async confirmAssociation(expected){
    const view=await this.snapshot();
    assert.ok(expected&&typeof expected==='object'&&!Array.isArray(expected),'Invalid association request');
    const remote=view.remoteLibraries.find(r=>r.deviceToken===expected.deviceToken&&r.sourceName===expected.sourceName&&r.status==='ready');
    const local=view.localLibraries.find(l=>l.configurationId===expected.configurationId&&l.status==='ready');
    assert.ok(remote&&local&&remote.informationUuid&&local.informationUuid&&local.databasePath,'Both libraries must be ready');
    assert.ok(remote.informationUuid===expected.remoteUuid&&local.informationUuid===expected.localUuid&&local.databasePath===expected.databasePath,'Library identity changed; refresh and review');
    const args={deviceToken:remote.deviceToken,sourceName:remote.sourceName,configurationId:local.configurationId,remoteUuid:remote.informationUuid,localUuid:local.informationUuid,databasePath:local.databasePath};
    if(!await this.ask('Confirm library association?',`${remote.sourceName}\n↔ ${local.selectedFolder}\n\nConfirm only if this folder is the backup belonging to this remote library. Any existing association for this source will be replaced.`))return view;
    return this.worker.request('confirm-association',args);
  }
  async removeAssociation(deviceToken,sourceName){
    const view=await this.snapshot();
    const binding=view.savedAssociations.find(a=>a.deviceToken===deviceToken&&a.sourceName===sourceName);
    assert.ok(binding,'Saved association no longer exists');
    if(!await this.ask('Remove this association?',`${binding.sourceName}\n↔ ${binding.localDatabasePath}\n\nBoth libraries and their files will remain intact.`))return view;
    return this.worker.request('remove-association',{deviceToken:binding.deviceToken,sourceName:binding.sourceName});
  }
  // These methods run under the main-process setupHandler guard for the
  // entire prepare/dialog/execute sequence, including native dialog time.
  async listBackups(configurationId){
    const view=await this.snapshot();
    assert.equal(view.localLibraries.filter(l=>l.configurationId===configurationId).length,1,'Local configuration missing or ambiguous');
    return this.worker.request('maintenance-list-backups',{configurationId});
  }
  async updateLibrary(configurationId,onProgress){
    assert.ok(onProgress===undefined||typeof onProgress==='function','Invalid progress listener');
    const view=await this.snapshot();
    assert.equal(view.remotePhase,'ready','Discover remote libraries before updating');
    const locals=view.localLibraries.filter(l=>l.configurationId===configurationId);
    const bindings=view.savedAssociations.filter(a=>a.localConfigurationId===configurationId);
    assert.ok(locals.length===1&&bindings.length===1,'Expected one configured local library and confirmed association');
    const local=locals[0],binding=bindings[0];
    assert.ok(local.status==='ready'&&local.databasePath&&local.informationUuid&&local.databasePath===binding.localDatabasePath&&local.informationUuid===binding.localInformationUuid,'Local identity requires review');
    const remotes=view.remoteLibraries.filter(r=>r.deviceToken===binding.deviceToken&&r.sourceName===binding.sourceName);
    assert.ok(remotes.length===1&&remotes[0].status==='ready'&&remotes[0].informationUuid&&remotes[0].informationUuid===binding.remoteInformationUuid&&remotes[0].association?.status==='associated'&&remotes[0].association.localConfigurationId===configurationId,'Remote identity or association requires review');
    const prepared=await this.worker.request('maintenance-prepare-update',{configurationId});
    return this.confirmMaintenance(prepared,plan=>{
      assert.ok(plan.operation==='update'&&plan.configurationId===configurationId&&plan.sourceName===binding.sourceName&&plan.databasePath===local.databasePath,'Update preview does not match selected association');
      return ['Update local library with StageLinQ?',`Source: ${plan.sourceName}\nController: ${binding.deviceToken}\nDestination: ${plan.databasePath}\n\nThis replaces the local database; it is NOT a merge. Desktop-only metadata may be lost from the active database, but the outgoing database is backed up. External artwork will be updated with recovery protection. Existing backups are retained.\n\nBy choosing Confirm, you approve this exact operation and confirm Engine DJ and all other external database and artwork writers are closed.`];
    },onProgress);
  }
  async restoreLibrary(configurationId,backupName){
    assert.ok(typeof backupName==='string'&&backupName.length>0&&backupName.length<=256,'Invalid backup selection');
    // Re-enumerate on the trusted side; a renderer cannot supply a path or
    // restore a backup belonging to another configuration.
    const listed=await this.listBackups(configurationId);
    const matches=listed.maintenance.backups.filter(b=>b.name===backupName);
    assert.equal(matches.length,1,'Backup not listed for selected configuration');
    const backup=matches[0];
    const local=listed.localLibraries.find(l=>l.configurationId===configurationId);
    const prepared=await this.worker.request('maintenance-prepare-restore',{configurationId,backupName:backup.name});
    return this.confirmMaintenance(prepared,plan=>{
      assert.ok(plan.operation==='restore'&&plan.configurationId===configurationId&&plan.backupName===backup.name&&plan.candidateSha256===backup.sha256&&plan.candidateBytes===backup.bytes&&(!local.databasePath||plan.databasePath===local.databasePath),'Restore preview does not match selected backup');
      return ['Restore selected library backup?',`Library: ${local.selectedFolder}\nDestination: ${plan.databasePath}\nBackup: ${backup.name}\n\nThe active database will be replaced by this backup. The outgoing database and available artwork recovery data will be preserved before replacement. A verified artwork checkpoint will be restored when present; an older backup without one restores only the database and retains existing artwork. Invalid checkpoints are refused.\n\nBy choosing Confirm, you approve this exact operation and confirm Engine DJ and all other external database and artwork writers are closed.`];
    });
  }
  async cancelMaintenance(plan){
    // The worker drops expired approvals on its next request. An expired
    // dialog is never permission to execute or to prepare a replacement plan.
    if(Date.now()>=plan.expiresAt)return this.worker.request('snapshot');
    return this.worker.request('maintenance-cancel',{planId:plan.planId});
  }
  async confirmMaintenance(prepared,describe,onProgress){
    const plan=prepared.maintenance.preview;
    let confirmed;
    try{
      const [message,detail]=describe(plan);
      assert.ok(Date.now()<plan.expiresAt,'Maintenance preview expired; prepare again');
      confirmed=await this.ask(message,detail);
      if(confirmed)assert.ok(Date.now()<plan.expiresAt,'Maintenance preview expired; prepare again');
    }catch(error){
      try{await this.cancelMaintenance(plan);}catch(cancelError){throw new AggregateError([error,cancelError],`${error.message}; could not cancel maintenance approval: ${cancelError.message}. Reopen setup before retrying.`);}
      throw error;
    }
    if(!confirmed)return this.cancelMaintenance(plan);
    // Once execution starts it may have committed changes even if it throws.
    // Never auto-retry, re-prepare, or send cancellation after execution.
    return this.worker.request('maintenance-execute',{planId:plan.planId,confirmed:true,writersClosed:true},onProgress);
  }
  // The renderer selects a discovered identity, never a destination or plan.
  // Pick an existing parent; the worker alone creates the new child directory.
  async downloadLibrary(expected,onProgress){
    assert.ok(onProgress===undefined||typeof onProgress==='function','Invalid progress listener');
    assert.ok(expected&&typeof expected==='object'&&!Array.isArray(expected)&&Object.keys(expected).length===3&&
      ['deviceToken','sourceName','remoteUuid'].every(k=>Object.hasOwn(expected,k)&&typeof expected[k]==='string'&&expected[k].length>0),'Invalid remote download selection');
    const view=await this.snapshot();
    assert.equal(view.remotePhase,'ready','Discover remote libraries before downloading');
    const key=name=>name.normalize('NFC').toLowerCase();
    const matches=view.remoteLibraries.filter(r=>r.deviceToken===expected.deviceToken&&key(r.sourceName)===key(expected.sourceName));
    assert.equal(matches.length,1,'Remote source missing or ambiguous');
    const remote=matches[0];
    assert.ok(remote.status==='ready'&&remote.sourceName===expected.sourceName&&remote.informationUuid===expected.remoteUuid&&remote.informationUuid,'Remote download identity changed');
    assert.ok(remote.association?.status==='unassociated'&&!view.savedAssociations.some(a=>a.deviceToken===remote.deviceToken&&key(a.sourceName)===key(remote.sourceName)),'Remote source already has an association or requires review');
    const name=remote.sourceName;
    // Match the installer's Windows-safe child-name contract. Never sanitize
    // two different remote names into the same automatically selected folder.
    assert.ok(name.length<=128&&name.trim()===name&&name!=='.'&&name!=='..'&&!/[<>:"/\\|?*\x00-\x1f\x7f]/.test(name)&&!/[. ]$/.test(name)&&
      !/^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(name),'Remote source name is not a safe new folder name');
    const chosen=await this.dialogs.showOpenDialog(this.parent(),{title:`Choose parent folder for new library: ${name}`,properties:['openDirectory']});
    if(chosen.canceled)return view;
    assert.ok(Array.isArray(chosen.filePaths)&&chosen.filePaths.length===1&&typeof chosen.filePaths[0]==='string'&&path.isAbsolute(chosen.filePaths[0]),'Expected one absolute parent folder');
    const parent=await fs.realpath(chosen.filePaths[0]);
    assert.ok((await fs.stat(parent)).isDirectory(),'Selected parent is not a directory');
    const selectedFolder=path.join(parent,name);
    assert.ok(selectedFolder.length<=4096&&!/[\x00-\x1f\x7f]/.test(selectedFolder),'Invalid new library folder path');
    try{await fs.lstat(selectedFolder);throw Error('Destination already exists. Select a parent without a folder named '+name+'.');}
    catch(error){if(error.code!=='ENOENT')throw error;}
    const prepared=await this.worker.request('download-prepare',{deviceToken:remote.deviceToken,sourceName:name,remoteUuid:remote.informationUuid,selectedFolder});
    const plan=prepared.download.preview;
    let confirmed;
    try{
      assert.ok(plan.deviceToken===remote.deviceToken&&plan.sourceName===name&&plan.informationUuid===remote.informationUuid&&
        plan.selectedFolder===selectedFolder&&plan.databasePath===path.join(selectedFolder,'Engine Library','Database2','m.db'),'Download preview does not match selected source or destination');
      assert.ok(Date.now()<plan.expiresAt,'Download preview expired; prepare again');
      confirmed=await this.ask('Download new library from StageLinQ?',`Source: ${name}\nController: ${remote.deviceToken}\nNew folder: ${plan.selectedFolder}\nDatabase: ${plan.databasePath}\n\nThe database and external artwork will be downloaded into a new library folder. Studio will create and verify initial database recovery copies, register the library and associate it with this remote source. Existing folders will not be overwritten. Music files are not transferred. Artwork or checkpoint failures after database installation may result in partial completion.\n\nBy choosing Confirm, you approve this exact operation and confirm Engine DJ and all other external database and artwork writers are closed.`);
      if(confirmed)assert.ok(Date.now()<plan.expiresAt,'Download preview expired; prepare again');
    }catch(error){
      try{await this.cancelDownload(plan);}catch(cancelError){throw new AggregateError([error,cancelError],`${error.message}; could not cancel download approval: ${cancelError.message}. Reopen setup before retrying.`);}
      throw error;
    }
    if(!confirmed)return this.cancelDownload(plan);
    // A failed execution may have installed files or persisted registration.
    // Never automatically retry or cancel a consumed approval.
    return this.worker.request('download-execute',{planId:plan.planId,confirmed:true,writersClosed:true},onProgress);
  }
  async cancelDownload(plan){
    if(Date.now()>=plan.expiresAt)return this.worker.request('snapshot');
    return this.worker.request('download-cancel',{planId:plan.planId});
  }
  async close(){
    if(!this.worker.child)return;
    const exit=await this.worker.close();
    assert.ok(!this.worker.child,'Library worker still running');
    assert.ok(exit?.code===0&&exit.signal===null,'Library worker did not exit cleanly. Review diagnostics before retrying.');
  }
}
module.exports={LibrarySetupController};
