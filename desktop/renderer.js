'use strict';
const $=id=>document.getElementById(id);
const lan=$('lan'),desc=$('lan-description'),warning=$('lan-warning');
const button=$('check'),status=$('status'),results=$('results'),live=$('launch-live'),offline=$('launch-offline'),stop=$('stop');
let checked=false,busy=false,polling=false,state={phase:'idle',log:'',message:'Ready to launch.'};
let libraryView=null,libraryError=false,startupDiscoveryAttempted=false,backupSelection=null,operationView=null;
const guide=new CuePointGuide(window.studio,()=>controls());
const guideView=new CuePointGuideView(guide,document,window);
lan.checked=false;
lan.addEventListener('change',()=>{desc.textContent=lan.checked?'Private network access · --lan':'Local computer only · LAN off';warning.hidden=!lan.checked;});
function controls(){
  const idle=state.phase==='idle',blocked=busy||guide.saving;button.disabled=blocked||!idle;live.disabled=blocked||!idle||!checked;offline.disabled=live.disabled;lan.disabled=blocked||!idle;
  $('choose-recordings').disabled=blocked||!idle;$('reset-recordings').disabled=blocked||!idle;
  stop.disabled=blocked||idle||state.phase==='stopping';
  for(const el of $('library-setup').querySelectorAll('button,select'))el.disabled=blocked||!idle||!checked||el.dataset.unavailable==='true';
  $('library-operation-close').disabled=blocked||operationView?.running===true;
  $('choose-device').disabled=blocked||!idle||!checked;
  $('device-summary').textContent=state.deviceSelection?.message??'Controller not yet checked.';
  $('open-library-setup').disabled=blocked||!idle;
  $('library-done').disabled=blocked||!idle;
  $('managed').hidden=idle&&!state.log&&state.message==='Ready to launch.';
  $('process-title').textContent=state.mode==='live'?'Recording Studio':state.mode==='offline'?'Offline Replay':'Dashboard status';
  $('process-status').textContent=state.message??'';
  if($('server-log').textContent!==state.log)$('server-log').textContent=state.log??'';
  const urls=state.mode==='live'&&state.lan&&state.phase==='running'?state.lanUrls??[]:[];
  $('lan-urls').hidden=urls.length===0;$('lan-urls').textContent=urls.length?'LAN addresses:\n'+[...new Set(urls)].join('\n'):'';
  $('open-guide').disabled=blocked||!idle||guide.active||!$('library-setup').hidden;
  guideView.update({busy,idle,libraryOpen:!$('library-setup').hidden,checked});
}
function element(tag,text,cls){const el=document.createElement(tag);if(text!==undefined)el.textContent=text;if(cls)el.className=cls;return el;}
function action(label,fn,disabled=false){const el=element('button',label);el.dataset.unavailable=String(disabled);el.addEventListener('click',fn);return el;}
function row(title,stateText,kind,detail){const el=element('div',undefined,'library-row');el.append(element('strong',title),element('span',stateText,'library-state '+kind));if(detail)el.append(element('p',detail));return el;}
function actionRow(...buttons){const el=element('div',undefined,'library-actions');el.append(...buttons);return el;}
function expected(remote,local){return {deviceToken:remote.deviceToken,sourceName:remote.sourceName,configurationId:local.configurationId,remoteUuid:remote.informationUuid,localUuid:local.informationUuid,databasePath:local.databasePath};}
// Display eligibility mirrors the trusted controller; the controller and
// worker still revalidate every selection before permitting a mutation.
function canUpdate(view,local){
  if(view.remotePhase!=='ready'||local.status!=='ready'||!local.databasePath||!local.informationUuid)return false;
  const bindings=view.savedAssociations.filter(a=>a.localConfigurationId===local.configurationId);
  if(bindings.length!==1||view.localLibraries.filter(l=>l.configurationId===local.configurationId).length!==1)return false;
  const a=bindings[0];
  if(a.localDatabasePath!==local.databasePath||a.localInformationUuid!==local.informationUuid)return false;
  const rows=view.remoteLibraries.filter(r=>r.deviceToken===a.deviceToken&&r.sourceName===a.sourceName);
  return rows.length===1&&rows[0].status==='ready'&&!!rows[0].informationUuid&&rows[0].informationUuid===a.remoteInformationUuid&&rows[0].association?.status==='associated'&&rows[0].association.localConfigurationId===local.configurationId;
}
function canDownload(view,remote){
  const key=name=>name.normalize('NFC').toLowerCase();
  return view.remotePhase==='ready'&&remote.status==='ready'&&!!remote.deviceToken&&!!remote.informationUuid&&remote.association?.status==='unassociated'&&
    view.remoteLibraries.filter(r=>r.deviceToken===remote.deviceToken&&key(r.sourceName)===key(remote.sourceName)).length===1&&
    !view.savedAssociations.some(a=>a.deviceToken===remote.deviceToken&&key(a.sourceName)===key(remote.sourceName));
}
function maintenanceButton(label,fn,kind,disabled=false){
  const el=action(label,fn,disabled);el.className='library-maintenance-button library-'+kind;return el;
}
function showBackups(local){
  return libraryAction('Finding backups for '+local.selectedFolder+'…',async()=>{
    const next=await window.studio.listLibraryBackups(local.configurationId);
    if(next.maintenance?.kind!=='backups')throw Error('Backup list unavailable');
    backupSelection={configurationId:local.configurationId,backups:next.maintenance.backups};
    return next;
  });
}
function closeBackupDialog(){
  backupSelection=null;
  const dialog=$('library-backup-dialog');
  if(dialog.open)dialog.close();
  $('library-backup-content').replaceChildren();
}
function dismissBackups(){
  if(busy)return;
  const id=backupSelection?.configurationId;
  closeBackupDialog();
  // The listing request rebuilt the cards, so restore focus to the current button.
  const opener=[...$('local-libraries').querySelectorAll('button')].find(el=>el.dataset.backupConfiguration===id);
  opener?.focus();
}
function renderBackups(local){
  const dialog=$('library-backup-dialog'),panel=$('library-backup-content');
  panel.replaceChildren();
  const backups=backupSelection.backups;
  $('library-backup-folder').textContent=local.selectedFolder;
  if(backups.length){
    const select=element('select');select.setAttribute('aria-label','Database backup for '+local.selectedFolder);
    const placeholder=element('option','Select a timestamped backup…');placeholder.value='';select.append(placeholder);select.value='';
    for(const b of backups){
      const t=b.timestamp;
      const stamp=`${t.slice(0,4)}-${t.slice(4,6)}-${t.slice(6,8)} ${t.slice(9,11)}:${t.slice(11,13)}:${t.slice(13,15)}.${t.slice(15,18)} UTC`;
      const opt=element('option',`${stamp} · ${(b.bytes/1048576).toFixed(2)} MiB · ${b.sha256.slice(0,12)}`);opt.value=b.name;select.append(opt);
    }
    const restore=maintenanceButton('Restore selected backup…',()=>{
      const b=backups.find(b=>b.name===select.value);
      if(b)return libraryAction('Preparing selected backup restoration…',()=>window.studio.restoreLibrary(local.configurationId,b.name),'restore',local.selectedFolder);
    },'restore',true);
    select.addEventListener('change',()=>{restore.dataset.unavailable=String(!backups.some(b=>b.name===select.value));controls();});
    panel.append(select,element('p','Studio will ask for native confirmation before replacing the database.'),actionRow(restore));
  }else panel.append(element('p','No database backups found for this library.'));
  panel.append(actionRow(action('Close backup list',dismissBackups)));
  if(!dialog.open)dialog.showModal();
}
// Separate launcher/setup pages. Only the initial discovery may navigate
// automatically; subsequent edits and refreshes leave the operator in setup.
function showLibraryPage(open){
  if(!open)closeBackupDialog();
  $('library-setup').hidden=!open;$('launcher-page').hidden=open;
  window.scrollTo(0,0);
  (open?$('library-title'):$('open-library-setup')).focus({preventScroll:true});
  controls();
}
function needsLibrarySetup(view){
  return view?.remotePhase==='ready'&&view.remoteLibraries.some(r=>r.status!=='ready'||r.association?.status!=='associated');
}
function renderLibrarySummary(){
  const view=libraryView,summary=$('library-summary');
  if(libraryError){summary.textContent='Library setup needs attention. Open setup to review or retry.';return;}
  if(!view){summary.textContent='Open library setup to load or refresh the saved libraries.';return;}
  if(view.remotePhase==='ready'&&view.remoteLibraries.length){
    const count=view.remoteLibraries.filter(r=>r.status==='ready'&&r.association?.status==='associated').length;
    summary.textContent=`${count} of ${view.remoteLibraries.length} remote libraries associated. ${view.localLibraries.length} local folder(s) configured.`;
  }else{
    summary.textContent=`${view.localLibraries.length} local folder(s) configured. ${view.remotePhase==='ready'?'No remote sources discovered.':'Remote inventory unavailable; offline use is supported.'}`;
  }
}
function renderLibraries(){
  renderLibrarySummary();
  const rem=$('remote-libraries'),loc=$('local-libraries'),saved=$('saved-associations');rem.replaceChildren();loc.replaceChildren();saved.replaceChildren();
  $('retry-discovery').hidden=!libraryError;
  const view=libraryView;
  $('choose-library').textContent=view?.localLibraries.length?'Add another database folder…':'Choose database folder…';
  $('discover-libraries').textContent=view?.remotePhase==='ready'?'Refresh remote libraries':'Discover remote libraries';
  if(!view){closeBackupDialog();rem.append(element('p','Remote inventory not loaded.'));loc.append(element('p','Local inventory not loaded.'));saved.append(element('p','Saved associations not loaded.'));controls();return;}
  if(!view.remoteLibraries.length)rem.append(element('p',view.remotePhase==='ready'?'No database sources discovered.':'Discover remote libraries to connect to the controller.'));
  if(!view.localLibraries.length)loc.append(element('p','No local database folders configured.'));
  if(!view.savedAssociations.length)saved.append(element('p','No confirmed associations.'));
  for(const l of view.localLibraries){
    const box=row(l.selectedFolder,l.status==='ready'?'Ready':l.status,l.status,l.reason||l.databasePath);
    const actions=actionRow(
      maintenanceButton('Change folder…',()=>void libraryAction('Validating replacement…',()=>window.studio.chooseLibrary(l.configurationId)),'change'),
      maintenanceButton('Remove library…',()=>void libraryAction('Removing configuration…',()=>window.studio.removeLibrary(l.configurationId)),'remove'),
      maintenanceButton('Restore database…',()=>showBackups(l),'restore'),
      maintenanceButton('Update Local with StageLinQ',()=>libraryAction('Preparing library update…',()=>window.studio.updateLibrary(l.configurationId),'update',l.selectedFolder),'update',!canUpdate(view,l)));
    actions.className='library-actions library-maintenance-actions';
    actions.children[2].dataset.backupConfiguration=l.configurationId;
    box.append(actions);
    loc.append(box);
  }
  for(const r of view.remoteLibraries){
    const association=r.association;
    const binding=view.savedAssociations.find(a=>a.deviceToken===r.deviceToken&&a.sourceName===r.sourceName);
    const associatedFolder=view.localLibraries.find(l=>l.configurationId===association?.localConfigurationId||l.configurationId===binding?.localConfigurationId);
    const box=row(r.sourceName,r.status==='ready'?'Ready':r.status,r.status,r.reason);
    if(association)box.append(element('p',({associated:'Associated',unassociated:'Not associated','local-unavailable':'Local backup unavailable','review-required':'Review required'})[association.status]||association.status));
    if(associatedFolder)box.append(element('p',associatedFolder.selectedFolder));
    if(association?.reason)box.append(element('p',association.reason));
    if(r.status==='ready'&&r.deviceToken&&r.informationUuid){
      const choices=view.localLibraries.filter(l=>l.status==='ready'&&l.informationUuid&&l.databasePath&&!view.savedAssociations.some(a=>a.localConfigurationId===l.configurationId&&(a.deviceToken!==r.deviceToken||a.sourceName!==r.sourceName)));
      const select=element('select');select.setAttribute('aria-label','Local database folder for '+r.sourceName);
      const placeholder=element('option','Select an existing local folder…');placeholder.value='';select.append(placeholder);
      for(const l of choices){const opt=element('option',l.selectedFolder);opt.value=l.configurationId;select.append(opt);}
      if(associatedFolder&&choices.includes(associatedFolder))select.value=associatedFolder.configurationId;
      select.dataset.unavailable=String(!choices.length);
      const bind=action('Confirm association…',()=>{const local=choices.find(l=>l.configurationId===select.value);if(local)void libraryAction('Revalidating libraries and saving association…',()=>window.studio.confirmLibrary(expected(r,local)));},!select.value);
      select.addEventListener('change',()=>{bind.dataset.unavailable=String(!select.value);controls();});
      box.append(select,actionRow(bind,action('Choose database folder…',()=>void libraryAction('Choosing and validating database folder…',async()=>{
        const next=await window.studio.chooseLibrary();
        const added=next.localLibraries.find(l=>!view.localLibraries.some(previous=>previous.configurationId===l.configurationId));
        if(!added)return next;
        // The new local folder is saved independently; cancellation of the
        // subsequent native association confirmation leaves it unassociated.
        libraryView=next;
        return window.studio.confirmLibrary(expected(r,added));
      }))));
    }
    if(canDownload(view,r))box.append(actionRow(maintenanceButton('Download Database…',()=>libraryAction('Preparing library download…',()=>window.studio.downloadLibrary({deviceToken:r.deviceToken,sourceName:r.sourceName,remoteUuid:r.informationUuid}),'download',r.sourceName),'update')));
    rem.append(box);
  }
  for(const a of view.savedAssociations){
    const box=row(a.sourceName,'Saved','',a.localDatabasePath);
    box.append(actionRow(action('Remove association…',()=>void libraryAction('Removing association…',()=>window.studio.removeAssociation(a.deviceToken,a.sourceName)))));saved.append(box);
  }
  const selected=view.localLibraries.find(l=>l.configurationId===backupSelection?.configurationId);
  if(selected&&!$('library-setup').hidden)renderBackups(selected);else closeBackupDialog();
  controls();
}
// Presentation only: the controller owns authorization and the worker owns
// mutation. Retrieval progress is not a database/artwork completion receipt.
const operationTitles={update:'Update local library',download:'Download database',restore:'Restore database'};
function startOperation(kind,target){
  operationView={kind,running:true,progress:null};
  $('library-operation-title').textContent=operationTitles[kind];
  $('library-operation-target').textContent=target||'';
  $('library-operation-state').textContent='Preparing operation…';
  $('library-operation-state').className='operation-state';
  $('library-operation-detail').textContent='Waiting for preparation and native confirmation. No completion has been confirmed.';
  $('library-operation-counts').textContent='';
  $('library-operation-result').replaceChildren();
  const bar=$('library-operation-progress');bar.hidden=false;bar.removeAttribute('value');
  $('library-operation-close').disabled=true;
  $('library-operation-dialog').showModal();
}
function dismissOperation(){
  if(busy||operationView?.running)return;
  operationView=null;
  const dialog=$('library-operation-dialog');if(dialog.open)dialog.close();
  $('library-title').focus();
}
function reportProgress(current,remote){
  // A status request begun before a new operation must not update that dialog.
  if(!current||current!==operationView||!current.running||remote?.kind!==current.kind||current.kind==='restore')return;
  const p=remote.artworkProgress;
  if(!p)return;
  current.progress=p;
  const bar=$('library-operation-progress');
  bar.max=p.total||1;bar.value=p.total?p.processed:0;
  $('library-operation-state').textContent=p.processed===p.total?'Finalizing operation…':'Retrieving external artwork…';
  $('library-operation-detail').textContent=p.total===0?'No external artwork files to retrieve. Waiting for the final result.':p.processed===p.total?'Retrieval finished. Waiting for installation and recovery results.':'Artwork retrieval in progress. Installation results will be reported separately.';
  $('library-operation-counts').textContent=`${p.processed} / ${p.total} processed · ${p.retrieved} retrieved · ${p.unavailable} unavailable · ${(p.bytes/1048576).toFixed(2)} MiB retrieved`;
}
function recoveryPath(database,name){
  if(typeof database!=='string'||!database||!name)return name||'Not reported';
  const i=Math.max(database.lastIndexOf('/'),database.lastIndexOf('\\'));
  return i<0?name:database.slice(0,i+1)+name;
}
function finishOperation(reply,error){
  if(!operationView)return;
  const current=operationView;current.running=false;
  const stateEl=$('library-operation-state'),detail=$('library-operation-detail'),panel=$('library-operation-result');
  $('library-operation-progress').hidden=true;
  $('library-operation-counts').textContent='';panel.replaceChildren();
  const field=(label,value)=>{if(value!==null&&value!==undefined)panel.append(element('strong',label),element('p',String(value)));};
  let summary;
  if(error){
    summary='Operation did not return a confirmed result.';
    stateEl.className='operation-state warning';
    detail.textContent='Files or registration may already have changed. Review the current inventory and recovery files before retrying.';
    field('Reported error',String(error));
  }else if(reply?.kind==='executed'){
    const a=reply.artwork,download=current.kind==='download';
    const checkpoint=download?reply.initialCheckpoint:reply.outgoingCheckpoint;
    const database=download?reply.installation.databasePath:reply.result?.databasePath;
    const backup=download?reply.installation.backupName:reply.recoveryBackupName;
    // Missing/unknown checkpoint status is not promoted to a verified result.
    const complete=a.status==='complete'&&checkpoint==='verified';
    summary=complete?'Completed.':a.status==='database-only'?'Database restored; artwork retained.':'Partially completed; inspect artwork and recovery details.';
    stateEl.className='operation-state '+(complete?'complete':'warning');
    detail.textContent=download?'Database installed and registered.':reply.result?.status==='unchanged'?'Database bytes unchanged.':reply.result?.status==='replaced'?'Active database replaced.':'Database operation reported as executed.';
    field('Active database',database);
    field('Recovery backup',recoveryPath(database,backup));
    field(download?'Initial artwork checkpoint':'Outgoing artwork checkpoint',checkpoint==='verified'?'Verified':checkpoint==='database-unreadable'?'Outgoing database unreadable; no outgoing artwork checkpoint.':checkpoint==='unavailable'?'Unavailable':'Not reported');
    field('Artwork result',a.status==='database-only'?'Database only; existing artwork retained':a.status==='complete'?'Complete':'Partial');
    if(a.status!=='database-only'){
      const counts=[['Installed',a.installed],['Replaced',a.replaced],['Unchanged',a.unchanged],['Unavailable',a.unavailable],['Retained',a.retained]];
      field(a.countsComplete===true?'Artwork counts':'Artwork counts (incomplete)',counts.filter(([,n])=>Number.isSafeInteger(n)).map(([k,n])=>`${k}: ${n}`).join(' · ')||'Not reported');
    }
    if(a.reason)field('Details',a.reason);
    if(!download&&checkpoint==='database-unreadable')field('Recovery limitation','Database recovery copy retained; outgoing artwork checkpoint could not be created.');
  }else{
    summary='Operation not executed.';
    stateEl.className='operation-state';detail.textContent='No execution result was reported. The operation was cancelled or not approved.';
  }
  stateEl.textContent=summary;
  $('library-status').textContent=summary;
}
async function libraryAction(message,fn,operation=null,target=null){
  if(busy||operationView||!checked||state.phase!=='idle')return;
  closeBackupDialog();busy=true;controls();$('library-status').textContent=message;$('library-summary').textContent=message;
  try{
    if(operation)startOperation(operation,target);
    libraryView=await fn();libraryError=false;
    $('library-status').textContent=libraryView.controllerSelection?.message??(libraryView.remotePhase==='ready'?`${libraryView.remoteLibraries.length} remote source(s) discovered. ${libraryView.localLibraries.length} local folder(s) configured.`:`${libraryView.localLibraries.length} local folder(s) configured. Remote discovery is optional.`);
    if(operation)finishOperation(operation==='download'?libraryView.download:libraryView.maintenance);
  }catch(error){
    closeBackupDialog();libraryError=true;libraryView=null;
    // A remote error or refused mutation must not hide otherwise usable local
    // folders. Reload the trusted worker's current projection; never reuse
    // a pre-mutation view if the outcome is uncertain.
    try{libraryView=await window.studio.libraries();}catch{/* no valid inventory */}
    $('library-status').textContent='Library setup: '+String(error)+'\nRefresh local folders or reconnect if needed.';
    if(operation)finishOperation(null,error);
  }
  finally{busy=false;renderLibraries();if(operationView&&!operationView.running)$('library-operation-close').focus();}
}
async function check(){
  if(busy||state.phase!=='idle')return;busy=true;checked=false;controls();status.textContent='Checking compiled files, Node / SQLite and recordings directory…';results.replaceChildren();
  try{await guide.init();const config=await window.studio.settings();$('recordings-path').textContent=config.recordings??'Choose a recordings folder';const report=await window.studio.check();
    for(const [key,title] of [['files','Dashboard files'],['runtime','Native SQLite runtime'],['recordings','Recordings directory']]){
      const item=report[key],row=document.createElement('div');row.className='result';
      const tag=document.createElement('strong');tag.className=item.ok?'pass':'fail';tag.textContent=item.ok?'PASS':'CHECK';
      const label=document.createElement('strong');label.textContent=title;const detail=document.createElement('p');detail.textContent=item.detail;row.append(tag,label,detail);results.append(row);
    }
    checked=Object.values(report).every(item=>item.ok);status.textContent=checked?'Compatibility checks passed. Ready to launch.':'One or more compatibility checks need attention.';
    await guide.afterCheck(checked);
  }catch(error){status.textContent='Check failed: '+String(error);await guide.afterCheck(false);}finally{busy=false;controls();}
  if(checked&&!libraryView)await libraryAction('Loading saved library configuration…',()=>window.studio.libraries());
  if(checked&&!startupDiscoveryAttempted&&!guide.suppressed){
    startupDiscoveryAttempted=true;
    if(libraryView&&!libraryError){
      await libraryAction('Discovering remote libraries and checking saved associations…',()=>window.studio.discoverLibraries());
      if(!libraryError&&needsLibrarySetup(libraryView))showLibraryPage(true);
    }
  }
}
async function poll(){if(polling)return;polling=true;const current=operationView;try{const next=await window.studio.status();state=next;reportProgress(current,next.libraryOperation);if(!busy&&libraryView&&!next.librarySetupOpen){closeBackupDialog();libraryView=null;$('library-status').textContent='Setup worker closed. Refresh folders to reopen setup.';renderLibraries();}controls();}catch(error){status.textContent='Status unavailable: '+String(error);if(current&&current===operationView&&current.running)$('library-operation-detail').textContent='Progress status temporarily unavailable. Waiting for the operation result; do not retry.';}finally{polling=false;}}
async function launch(mode){
  if(busy||!checked||state.phase!=='idle')return;busy=true;controls();
  try{state=await window.studio.launch(mode,mode==='live'&&lan.checked);closeBackupDialog();libraryView=null;const message=state.controllerSelection?.message;$('library-status').textContent=message??'Library setup closed for dashboard launch.';if(message)status.textContent=message;renderLibraries();}
  catch(error){status.textContent='Launch refused: '+String(error);}
  finally{busy=false;await poll();controls();}
}
button.addEventListener('click',check);live.addEventListener('click',()=>void launch('live'));offline.addEventListener('click',()=>void launch('offline'));
stop.addEventListener('click',async()=>{if(busy)return;busy=true;controls();try{state=await window.studio.stop();}catch(error){status.textContent='Stop failed: '+String(error);}finally{busy=false;await poll();controls();}});
async function changeFolder(reset){
  if(busy||state.phase!=='idle')return;busy=true;controls();let success=false;
  try{const config=await (reset?window.studio.resetRecordings():window.studio.chooseRecordings());$('recordings-path').textContent=config.recordings??'Choose a recordings folder';checked=false;success=true;}
  catch(error){status.textContent='Folder change failed: '+String(error);}
  finally{busy=false;controls();}
  if(success)await check();
}
$('choose-recordings').addEventListener('click',()=>void changeFolder(false));
$('reset-recordings').addEventListener('click',()=>void changeFolder(true));
$('choose-device').addEventListener('click',async()=>{
  if(busy||!checked||state.phase!=='idle')return;busy=true;controls();
  status.textContent='Discovering compatible DJ equipment…';
  try{const selected=await window.studio.chooseDevice();status.textContent=selected.deviceToken?'Controller selected. Open Library setup or launch Recording Studio.':selected.message;await guide.equipment(Boolean(selected.deviceToken));}
  catch(error){status.textContent='Controller selection: '+String(error);}
  finally{libraryView=null;libraryError=false;closeBackupDialog();renderLibraries();busy=false;await poll();controls();}
});
$('copy-diagnostics').addEventListener('click',async()=>{try{await window.studio.copyDiagnostics();$('copy-status').textContent='Copied.';}catch(error){$('copy-status').textContent='Copy failed: '+String(error);}});
$('open-library-setup').addEventListener('click',async()=>{
  if(busy||state.phase!=='idle')return;
  showLibraryPage(true);
  if(checked&&!libraryView)await libraryAction('Loading saved library configuration…',()=>window.studio.libraries());
});
$('library-operation-close').addEventListener('click',dismissOperation);
$('library-operation-dialog').addEventListener('cancel',event=>{event.preventDefault();dismissOperation();});
$('library-backup-dialog').addEventListener('cancel',event=>{event.preventDefault();dismissBackups();});
$('library-done').addEventListener('click',async()=>{if(!busy&&!guide.saving&&state.phase==='idle'){await guide.libraryDone();showLibraryPage(false);}});
$('choose-library').addEventListener('click',()=>void libraryAction('Choosing database folder…',()=>window.studio.chooseLibrary()));
$('refresh-local-libraries').addEventListener('click',()=>void libraryAction('Refreshing local databases…',()=>window.studio.refreshLocalLibraries()));
$('discover-libraries').addEventListener('click',()=>void libraryAction('Discovering remote libraries and acquiring databases…',()=>window.studio.discoverLibraries()));
$('retry-discovery').addEventListener('click',()=>void libraryAction('Reconnecting and acquiring databases…',()=>window.studio.retryDiscovery()));
$('open-guide').addEventListener('click',async()=>{if(!busy&&!guide.saving&&state.phase==='idle'&&$('library-setup').hidden){await guide.reopen(false);await check();}});
$('guide-skip').addEventListener('click',async()=>{if(!busy&&state.phase==='idle'){await guide.skip();$('open-guide').focus();}});
$('guide-later').addEventListener('click',async()=>{if(!busy&&state.phase==='idle')await guide.later();});
$('guide-finish').addEventListener('click',async()=>{if(!busy&&checked&&state.phase==='idle'){await guide.finish();$('open-guide').focus();}});
setInterval(()=>void poll(),750);renderLibraries();void check();
