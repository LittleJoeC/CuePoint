'use strict';
(() => {
  const $=id=>document.getElementById(id),api=window.replayManagement;
  const tabs=[...document.querySelectorAll('[role=tab]')];
  let context=null,busy=true,leaving=false,assessment=null,preview=null;
  let trackRecoveryTargets=[],trackRecoveryReview=null;const trackRecoverySelected=new Set();
  const r9cEditor=window.S3ReconstructionTimeline.mount($('r9c-editor'),applySavedCalibrations,openIndividualCalibration,updatePublicationControls);
  let r9cRecordings=[],r9cCandidates=[],r9cSelected=new Set(),r9cOwner='',r9cAudio='',r9cLoaded=false;
  async function applySavedCalibrations(draftId){
    if(busy||leaving||context?.root?.status!=='idle'||!r9cEditor.hasPreview())throw Error('Reconstruction draft unavailable.');
    busy=true;controls();
    try{return await api.applyReconstructionCalibrations(draftId);}
    finally{busy=false;controls();}
  }
  async function openIndividualCalibration(draftId,name,startNs){
    if(busy||leaving||context?.root?.status!=='idle'||!r9cEditor.hasPreview())return;
    let timeline;try{timeline=r9cEditor.snapshot();}catch(error){set('r9c-status','Cannot preserve reconstruction: '+String(error.message??error));return;}
    const workspace={timeline,recordings:r9cRecordings,candidates:r9cCandidates,selected:[...r9cSelected],owner:r9cOwner,audio:r9cAudio,filter:$('r9c-filter').value,audioDetail:$('r9c-audio-detail').textContent,destinationName:$('r9c-destination').value,archiveOriginals:$('r9c-archive-originals').checked};
    busy=true;controls();
    try{
      const result=await api.openIndividualCalibration({draftId,name,startNs,workspace});
      if(result?.status==='refused'){r9cEditor.load(result.preview,null,timeline);set('r9c-status','Calibration editor unavailable: '+result.reason);}
    }catch(error){set('r9c-status','Calibration editor unavailable: '+String(error.message??error));}
    finally{busy=false;controls();}
  }
  function restoreReconstruction(result){
    const w=result.workspace;
    r9cRecordings=w.recordings;r9cCandidates=w.candidates;r9cSelected=new Set(w.selected);r9cOwner=w.owner;r9cAudio=w.audio;r9cLoaded=true;
    $('r9c-filter').value=w.filter;set('r9c-audio-detail',w.audioDetail);
    $('r9c-destination').value=typeof w.destinationName==='string'?w.destinationName.slice(0,255):'';$('r9c-archive-originals').checked=w.archiveOriginals!==false;
    tabs.forEach(t=>{const active=t.id==='tab-reconstruction';t.setAttribute('aria-selected',String(active));t.tabIndex=active?0:-1;$(t.getAttribute('aria-controls')).hidden=!active;});
    renderReconstructionSources();renderReconstructionAudio();r9cEditor.load(result.preview,null,w.timeline);renderReconstructionSummary();
    set('r9c-status',!result.preview.draftId?'Sources changed; prepare alignment again. Previous positions shown for reference.':result.receipt?'Calibration accepted into the reconstruction draft. Positions unchanged; use Apply Saved Calibrations when ready.':'Calibration cancelled. Previous workspace restored, paused.');
  }
  const fields=[['Telemetry integrity','telemetry'],['Recording identity','identity'],['Audio files','audio'],['Audio calibration','calibration'],['Library metadata','metadata'],['Track artwork','artwork']];
  const labels={preserve_verified:'Validated, complete',preserve_interrupted:'Validated interrupted prefix — preserve',unverified_preserve:'Unverified — preserve original',captured_display_only:'Captured metadata (display only)',missing:'Missing',refused:'Refused — inspect evidence',uninspected:'Not inspected',complete_for_metadata:'Complete for admitted metadata',review_local_candidates:'Local recovery candidates can be reviewed',preserve_existing_recovery:'Preserve existing recovered artwork',missing_or_incomplete:'Missing or incomplete',validated:'Validated WAV / FLAC',supply_supported_audio:'Supply supported WAV / FLAC',choose_audio:'Choose an audio file',preserve_valid:'Saved calibration validated',prepare_calibration_preview:'Calibration preview recommended',choose_binding:'Choose calibration binding',refused_preserve:'Refused — preserve existing calibration',blocked_pending_operation:'Pending calibration operation'};
  const set=(id,value)=>{$(id).textContent=value??'—';};
  const duration=seconds=>{
    if(!Number.isFinite(seconds))return '—';const sign=seconds<0?'−':'',s=Math.floor(Math.abs(seconds));
    return sign+[Math.floor(s/3600),Math.floor(s/60)%60,s%60].map(v=>String(v).padStart(2,'0')).join(':');
  };
  const reason=v=>typeof v==='string'?v:'No additional evidence.';
  function status(message,error=false){set('status',message);$('status').classList.toggle('error',error);}
  const healthy=new Set(['preserve_verified','captured_display_only','complete_for_metadata','validated','preserve_valid','Established (UUID)']);
  const attention=new Set(['preserve_interrupted','unverified_preserve','missing','refused','review_local_candidates','missing_or_incomplete','supply_supported_audio','choose_audio','prepare_calibration_preview','choose_binding','refused_preserve','blocked_pending_operation','Not established']);
  function healthClass(key,value,coverage){
    if(key==='artwork'&&value==='preserve_existing_recovery')return coverage?.uncovered===0?'good':coverage?.uncovered>0?'error':'muted';
    return healthy.has(value)?'good':attention.has(value)?'error':'muted';
  }
  const phaseLabels={drain_replay:'Releasing replay resources',inspect_root:'Inspecting recording root',verify_root:'Verifying recording root',verify_recording:'Verifying recording evidence',analyse_evidence:'Checking recording evidence and inventory',validate_telemetry:'Validating telemetry and companions',probe_audio:'Inspecting audio format',hash_audio:'Hashing audio',decode_audio:'Decoding audio',index_wav:'Indexing audio waveform',scan_telemetry:'Scanning telemetry',finalize_calibration:'Validating calibration',validate_legacy:'Validating legacy calibration',load_artwork_libraries:'Reading local library backups',match_artwork:'Checking recorded tracks for artwork',verify_artwork_candidates:'Verifying artwork candidates',prepare_artwork:'Preparing reviewed artwork',stage_artwork:'Preparing protected artwork staging',write_artwork:'Writing staged artwork files',verify_staged_artwork:'Verifying staged artwork',publish_artwork:'Publishing and verifying recovered artwork',archive_history:'Archiving repair history',prepare_identity:'Verifying recording for identity establishment',create_identity:'Establishing recording identity',prepare_rename:'Verifying recording for rename',move_recording:'Renaming recording folder',verify_recording_move:'Verifying renamed recording',recover_operation:'Reconciling interrupted operation',verify_catalog:'Verifying final catalog and settlement',prepare_reconstruction:'Verifying selected originals',publish_reconstruction:'Copying and independently verifying reconstruction',archive_originals:'Archiving eligible original recordings',settle_reconstruction:'Verifying final settlement and cleaning journal',restore_archived_recording:'Restoring original recording'};
  let progressGeneration=0,progressTimer=null;
  function startProgress(title,fallback){
    const generation=++progressGeneration,start=performance.now();
    clearTimeout(progressTimer);$('operation-progress').hidden=false;set('progress-title',title);
    const bar=$('progress-bar');bar.removeAttribute('value');set('progress-phase',fallback);set('progress-count','');set('progress-elapsed','00:00:00');
    async function poll(){
      if(generation!==progressGeneration)return;
      set('progress-elapsed',duration((performance.now()-start)/1000));
      try{
        const p=await api.progress();if(generation!==progressGeneration)return;
        const label=p&&Object.hasOwn(phaseLabels,p.phase)?phaseLabels[p.phase]:fallback;
        if($('progress-phase').textContent!==label)set('progress-phase',label);
        if(p&&Number.isSafeInteger(p.total)&&p.total>0&&Number.isSafeInteger(p.completed)&&p.completed>=0&&p.completed<=p.total){
          const percent=p.completed/p.total*100;bar.value=percent;
          const units=p.unit==='bytes'?`${(p.completed/1048576).toFixed(1)} / ${(p.total/1048576).toFixed(1)} MiB`:`${p.completed.toLocaleString()} / ${p.total.toLocaleString()} ${p.unit}`;
          set('progress-count',`${units} · ${Math.floor(percent)}% of stage`);
        }else{bar.removeAttribute('value');set('progress-count','');}
      }catch{if(generation===progressGeneration){bar.removeAttribute('value');set('progress-phase','Progress details unavailable; awaiting operation result');set('progress-count','');}}
      if(generation===progressGeneration)progressTimer=setTimeout(poll,250);
    }
    // Start after the operation call can be queued in the main process.
    progressTimer=setTimeout(poll,0);
  }
  function endProgress(){++progressGeneration;clearTimeout(progressTimer);progressTimer=null;$('operation-progress').hidden=true;}
  function controls(){
    $('back').disabled=busy||leaving;
    for(const tab of tabs)tab.disabled=busy||leaving;
    $('recover').disabled=busy||leaving||!context?.root?.recoveryKind;
    $('recover-discard-stage').disabled=$('recover').disabled;
    $('archive-refresh').disabled=busy||leaving||context?.root?.status!=='idle'||context?.renameMode;
    for(const b of $('archive-list').querySelectorAll('button'))b.disabled=$('archive-refresh').disabled;
    $('inspect').disabled=busy||leaving||context?.selection?.kind!=='recording'||context?.root?.status!=='idle';
    $('audio-select').disabled=busy||leaving;
    const enabled=!busy&&!leaving&&context?.root?.status==='idle';
    trackRecoveryControls(enabled&&!context?.renameMode);
    $('establish-identity').disabled=!enabled||!assessment?.capabilities?.establishIdentity;
    $('rename').disabled=!enabled||!(assessment?.capabilities?.rename||assessment?.capabilities?.establishIdentity);
    $('preview-artwork').disabled=!enabled||!assessment?.capabilities?.previewArtwork;
    $('publish-artwork').disabled=!enabled||!preview?.canPublish;
    $('open-calibration').disabled=!enabled||!assessment?.capabilities?.calibrationMode;
    reconstructionControls(enabled&&!context?.renameMode);
  }
  function reconstructionControls(enabled){
    $('r9c-refresh').disabled=!enabled;
    $('r9c-filter').disabled=!enabled||!r9cLoaded;
    $('r9c-owner').disabled=!enabled||!r9cRecordings.some(r=>r.folderName!==null);
    $('r9c-audio').disabled=!enabled||!r9cCandidates.length;
    $('r9c-prepare').disabled=!enabled||!r9cOwner||!r9cAudio||r9cSelected.size<2||r9cSelected.size>32;
    r9cEditor.setEnabled(enabled);
    updatePublicationControls();
    for(const input of $('r9c-list').querySelectorAll('input'))input.disabled=!enabled;
  }
  function updatePublicationControls(){
    const enabled=!busy&&!leaving&&context?.root?.status==='idle'&&!context?.renameMode;
    $('r9c-publication').hidden=!r9cEditor.hasPreview();
    $('r9c-destination').disabled=!enabled||!r9cEditor.hasPreview();
    $('r9c-archive-originals').disabled=$('r9c-destination').disabled;
    $('r9c-publish').disabled=$('r9c-destination').disabled||!r9cEditor.canPublish()||!validFolder($('r9c-destination').value)||/^Archive$/i.test($('r9c-destination').value);
  }
  const recordingLabel=r=>r.folderName??r.name;
  const sizeLabel=bytes=>(bytes/1048576).toLocaleString(undefined,{maximumFractionDigits:2})+' MiB';
  function renderReconstructionSources(){
    const query=$('r9c-filter').value.trim().toLowerCase();
    const list=$('r9c-list');list.replaceChildren();
    for(const r of r9cRecordings){
      if(query&&!recordingLabel(r).toLowerCase().includes(query)&&!r.name.toLowerCase().includes(query))continue;
      const label=document.createElement('label'),input=document.createElement('input'),detail=document.createElement('span'),title=document.createElement('strong'),sub=document.createElement('span');
      label.className='reconstruction-source';input.type='checkbox';input.checked=r9cSelected.has(r.name);
      title.textContent=recordingLabel(r);sub.className='muted small';sub.textContent=r.name+' · '+sizeLabel(r.bytes);
      detail.append(title,sub);label.append(input,detail);list.append(label);
      input.addEventListener('change',()=>{if(input.checked)r9cSelected.add(r.name);else r9cSelected.delete(r.name);void discardReconstruction();});
    }
    if(!list.children.length){const p=document.createElement('p');p.className='muted small';p.textContent=r9cLoaded?'No matching recordings.':'Refresh to load recordings.';list.append(p);}
    reconstructionControls(!busy&&!leaving&&context?.root?.status==='idle'&&!context?.renameMode);
  }
  function renderReconstructionSummary(){
    set('r9c-count',r9cSelected.size+' selected · '+r9cRecordings.length+' available');
    const list=$('r9c-selected');list.replaceChildren();
    for(const name of r9cSelected){const r=r9cRecordings.find(x=>x.name===name);if(!r)continue;const p=document.createElement('p');p.textContent=recordingLabel(r);p.title=r.name;list.append(p);}
    if(!list.children.length){const p=document.createElement('p');p.className='muted small';p.textContent='No telemetry recordings selected.';list.append(p);}
    set('r9c-summary',r9cSelected.size<2?'Select at least two telemetry recordings.':r9cSelected.size>32?'Select no more than 32 telemetry recordings.':!r9cAudio?'Select one continuous audio file.':r9cEditor.hasPreview()?'Measured preview prepared. Review proposed placement.':'Source choices selected. Prepare alignment to validate audio and telemetry.');
  }
  function renderReconstructionAudio(){
    const owner=$('r9c-owner'),file=$('r9c-audio');owner.replaceChildren(new Option('Choose a recording',''));file.replaceChildren(new Option('Choose a WAV or FLAC file',''));
    for(const r of r9cRecordings)if(r.folderName!==null)owner.add(new Option(recordingLabel(r)+' — '+r.name,r.name));
    owner.value=r9cOwner;
    for(const c of r9cCandidates)file.add(new Option(c.filename+' · '+sizeLabel(c.bytes),c.filename));
    file.value=r9cAudio;
  }
  async function refreshReconstruction(owner=r9cOwner){
    if(busy||leaving||context?.root?.status!=='idle'||context?.renameMode)return;
    const previousAudio=owner===r9cOwner?r9cAudio:'';
    r9cEditor.clear();busy=true;controls();r9cAudio='';r9cCandidates=[];renderReconstructionAudio();
    set('r9c-status','Reading recording catalog and audio candidates…');set('r9c-audio-detail','Audio candidates are not yet validated.');
    startProgress('Selecting reconstruction sources','Inspecting recording catalog');
    try{
      const r=await api.reconstructionSources(owner||null);
      if(r.status!=='available')throw Error(r.reason??'Catalog refused.');
      r9cRecordings=r.recordings;r9cLoaded=true;
      r9cSelected=new Set([...r9cSelected].filter(name=>r9cRecordings.some(x=>x.name===name)));
      r9cOwner=r9cRecordings.some(x=>x.name===owner&&x.folderName!==null)?owner:'';
      r9cCandidates=r9cOwner&&r.audio?.owner===r9cOwner?r.audio.candidates:[];
      r9cAudio=r9cCandidates.some(c=>c.filename===previousAudio)?previousAudio:'';
      set('r9c-audio-detail',r9cOwner?(r9cCandidates.length?'Choose the continuous audio file. Format and contents still require validation.':'No eligible WAV/FLAC candidates: '+(r.audio?.reason??'no_audio_in_session')):'Choose the recording folder containing the shared audio.');
      set('r9c-status','Source catalog loaded.'+(r.refusedCount?' '+r.refusedCount+' conflicting or refused recording entries omitted.':''));
    }catch(error){
      r9cRecordings=[];r9cCandidates=[];r9cSelected.clear();r9cOwner='';r9cAudio='';r9cLoaded=false;
      set('r9c-status','Source selection unavailable: '+String(error.message??error));
    }finally{endProgress();busy=false;renderReconstructionSources();renderReconstructionAudio();renderReconstructionSummary();controls();}
  }
  $('r9c-refresh').addEventListener('click',()=>void refreshReconstruction());
  $('r9c-filter').addEventListener('input',renderReconstructionSources);
  $('r9c-owner').addEventListener('change',()=>void refreshReconstruction($('r9c-owner').value));
  $('r9c-audio').addEventListener('change',()=>{r9cAudio=$('r9c-audio').value;void discardReconstruction();});
  async function discardReconstruction(){
    const hadPreview=r9cEditor.hasPreview();r9cEditor.clear();renderReconstructionSummary();
    if(!hadPreview){controls();return;}
    busy=true;controls();
    try{await api.closeReconstructionAudition();}
    catch(error){set('r9c-status','Audition closure failed: '+String(error.message??error));}
    finally{busy=false;controls();}
  }
  async function prepareReconstruction(){
    if(busy||leaving||context?.root?.status!=='idle'||context?.renameMode||!r9cOwner||!r9cAudio||r9cSelected.size<2||r9cSelected.size>32)return;
    r9cEditor.clear();busy=true;controls();set('r9c-status','Validating shared audio and telemetry, extracting measured waveform and checking saved calibrations…');
    startProgress('Preparing reconstruction alignment','Validating selected sources');
    try{
      const r=await api.reconstructionPreview({owner:r9cOwner,audio:r9cAudio,segments:[...r9cSelected]});
      if(r.status!=='available')throw Error(r.reason??'Preview refused.');
      // Prepare already owns the busy state. Reuse the trusted IPC directly
      // rather than recursively invoking the interactive apply handler.
      let initialReceipt=null;
      if(r.draftId&&window.S3ReconstructionTimeline.hasAllSavedCalibrations(r)){
        set('r9c-status','Verifying saved calibrations for automatic placement…');
        try{initialReceipt=await api.applyReconstructionCalibrations(r.draftId);}
        catch(error){initialReceipt={status:'refused',reason:String(error.message??error)};}
      }
      r9cEditor.load(r,initialReceipt);set('r9c-status','Measured reconstruction preview prepared. No recording changes made.');
    }catch(error){r9cEditor.clear();set('r9c-status','Reconstruction preview unavailable: '+String(error.message??error));}
    finally{endProgress();busy=false;renderReconstructionSummary();controls();}
  }
  $('r9c-prepare').addEventListener('click',()=>void prepareReconstruction());
  async function publishReconstruction(){
    if(busy||leaving||context?.root?.status!=='idle')return;
    let request;try{const placement=r9cEditor.publicationPositions(),destinationName=$('r9c-destination').value;
      if(!validFolder(destinationName)||/^Archive$/i.test(destinationName))throw Error('Enter an available, valid destination name.');
      request={...placement,destinationName,archiveOriginals:$('r9c-archive-originals').checked};
    }catch(error){set('r9c-status',String(error.message??error));return;}
    busy=true;controls();startProgress('Publishing reconstruction','Awaiting confirmation');let refresh=false;
    try{const r=await api.publishReconstruction(request);
      if(r.status==='cancelled'){set('r9c-status','Publication cancelled. Draft retained.');return;}
      if(r.status==='refused'){r9cEditor.clear();context.root=r.root;clearAssessment();set('r9c-status','Publication refused: '+r.reason+' No recording changed. Prepare alignment again.');return;}
      if(r.status==='unverified'){r9cEditor.clear();context.root=r.root;selection();set('r9c-status','Publication not verified: '+r.reason+'. Preserve evidence; do not retry blindly.');return;}
      if(r.status!=='completed')throw Error('Unexpected publication response.');
      context={...context,root:r.root,selection:r.selection,selectionError:r.selectionError};selection();clearAssessment();r9cEditor.clear();r9cSelected.clear();r9cOwner='';r9cAudio='';r9cLoaded=false;
      const message=['Published: '+r.destinationName,'Archived: '+(r.archived.join(', ')||'None'),'Remaining active: '+(r.remainingActive.join(', ')||'None'),...r.warnings].join(' · ');
      set('r9c-status',message);status(message,r.warnings.length>0);refresh=true;
    }catch(error){set('r9c-status','Publication not admitted: '+String(error.message??error));}
    finally{endProgress();busy=false;controls();}
    if(refresh){const message=$('r9c-status').textContent;await refreshReconstruction('');set('r9c-status',message);}
  }
  async function refreshArchive(){
    if(busy||leaving||context?.root?.status!=='idle'||context?.renameMode)return;
    busy=true;controls();startProgress('Listing archived recordings','Validating archive namespace');$('archive-list').replaceChildren();
    try{const r=await api.archivedRecordings();if(r.status!=='available')throw Error(r.reason??'Archive refused.');
      set('archive-status',r.entries.length?r.entries.length+' archived recording(s)':'No archived recordings.');
      for(const e of r.entries){const row=document.createElement('div'),label=document.createElement('span'),button=document.createElement('button');
        row.className='actions archive-entry';label.textContent=e.folderName+' · '+sizeLabel(e.bytes);button.type='button';button.textContent='Restore';button.addEventListener('click',()=>void restoreArchive(e.folderName));row.append(label,button);$('archive-list').append(row);}
    }catch(error){set('archive-status','Archive unavailable: '+String(error.message??error));}
    finally{endProgress();busy=false;controls();}
  }
  async function restoreArchive(folder){
    if(busy||leaving||context?.root?.status!=='idle')return;
    busy=true;controls();startProgress('Restoring archived recording','Awaiting confirmation');let refresh=false;
    try{const r=await api.restoreArchivedRecording(folder);
      if(r.status==='cancelled'){set('archive-status','Restoration cancelled.');return;}
      if(r.status==='refused'){context.root=r.root;clearAssessment();$('archive-list').replaceChildren();set('archive-status','Restoration refused: '+r.reason+' No recording changed. Refresh the archive before retrying.');return;}
      if(r.status==='unverified'){context.root=r.root;selection();set('archive-status','Restoration not verified: '+r.reason);return;}
      if(r.status!=='completed')throw Error('Unexpected restoration response.');
      clearAssessment();context.root=r.root;selection();status(r.outcome==='completed'?'Restored '+folder:'Original remains archived. '+r.warnings.join(' · '),r.outcome!=='completed');refresh=true;
    }catch(error){set('archive-status','Restoration not admitted: '+String(error.message??error));}
    finally{endProgress();busy=false;controls();}
    if(refresh)await refreshArchive();
  }
  $('r9c-publish').addEventListener('click',()=>void publishReconstruction());
  $('r9c-destination').addEventListener('input',()=>reconstructionControls(!busy&&!leaving&&context?.root?.status==='idle'&&!context?.renameMode));
  $('archive-refresh').addEventListener('click',()=>void refreshArchive());
  async function tab(index){if(busy||leaving)return;const reconstruction=tabs[index].id==='tab-reconstruction';
    tabs.forEach((t,i)=>{t.setAttribute('aria-selected',String(i===index));t.tabIndex=i===index?0:-1;$(t.getAttribute('aria-controls')).hidden=i!==index;});
    if(reconstruction)await refreshReconstruction();else {if(r9cEditor.hasPreview())await discardReconstruction();if(tabs[index].id==='tab-archive')await refreshArchive();if(tabs[index].id==='tab-track-recovery')await refreshTrackRecoveryTargets();}}
  tabs.forEach((t,i)=>{t.addEventListener('click',()=>tab(i));t.addEventListener('keydown',e=>{if(busy||leaving)return;const n=e.key==='ArrowRight'?(i+1)%tabs.length:e.key==='ArrowLeft'?(i+tabs.length-1)%tabs.length:e.key==='Home'?0:e.key==='End'?tabs.length-1:null;if(n!==null){e.preventDefault();tab(n);tabs[n].focus();}});});
  function health(values={}){
    $('health').replaceChildren();
    for(const [label,key] of fields){const row=document.createElement('div'),dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=label;dd.textContent=labels[values[key]]??values[key]??'Awaiting inspection';dd.className=healthClass(key,values[key],values.artworkCoverage);row.append(dt,dd);$('health').append(row);}
  }
  function bar(id,a,b,min,max){const el=$(id);el.hidden=!(Number.isFinite(a)&&Number.isFinite(b)&&b>a&&max>min);if(!el.hidden){el.style.left=(100*(a-min)/(max-min))+'%';el.style.width=(100*(b-a)/(max-min))+'%';}}
  function timeline(t){
    $('timeline').hidden=!t;set('alignment','Inspect the recording to see validated extents.');
    if(!t)return;
    set('audio-duration',duration(t.audioSeconds));set('telemetry-duration',duration(t.telemetrySeconds)+(t.completion==='interrupted'?' · interrupted':''));
    set('coverage','—');set('gap','—');$('axis').hidden=true;
    if(t.alignment==='validated_saved'){
      const min=Math.min(0,t.startSeconds),max=Math.max(t.audioSeconds,t.endSeconds);
      bar('audio-bar',0,t.audioSeconds,min,max);bar('telemetry-bar',t.startSeconds,t.endSeconds,min,max);
      $('axis').hidden=false;set('axis-start',duration(min));set('axis-end',duration(max));
      set('alignment','Aligned using validated saved calibration · time zero is the start of the audio.');
      set('coverage',(100*t.coveredSeconds/t.audioSeconds).toFixed(1)+'%');set('gap',duration(Math.max(0,t.audioSeconds-t.coveredSeconds)));
    }else{
      bar('audio-bar',0,t.audioSeconds,0,t.audioSeconds);bar('telemetry-bar',0,t.telemetrySeconds,0,t.telemetrySeconds);
      set('alignment','Relative alignment unverified. Rows show separate durations, not a shared time axis.');
    }
  }
  function selection(){
    const s=context.selection,r=context.root;
    set('selected',s?.displayName??s?.name??(s?.kind==='reconstruction'?'Reconstructed recording':'No recording loaded'));
    set('selection-detail',s?.kind==='recording'?(context.renameMode?'Rename is scoped to the recording selected in the replay header.':'Inspection is scoped to the recording loaded when management opened.'):s?.kind==='reconstruction'?'Reconstructed recording selected. Composite inspection is not yet connected.':'Load an ordinary recording before opening management for recording-specific assessment.');
    if(context.selectionError)set('selection-detail','Replay selection unavailable: '+context.selectionError);
    set('root-state',r.status==='idle'?'No pending management operation':r.status==='classified'?'Interrupted management operation identified':r.status==='unresolved'?'Unresolved management evidence':'Inspection failed');
    $('root-state').className=r.status==='idle'?'good':'error';
    set('root-detail',r.status==='idle'?'Root inspection completed. No repair or mutation was performed.':[r.reason,r.operationId&&'Operation: '+r.operationId,r.folderName&&'Folder: '+r.folderName,r.phase&&'Phase: '+r.phase,r.outcome&&'Outcome: '+r.outcome].filter(Boolean).join(' · ')||'Preserve the evidence and investigate before proceeding.');
    $('root-recovery').hidden=r.status==='idle';
    const kinds={recover:'Folder rename',recover_artwork:'Artwork publication',recover_identity:'Identity establishment',recover_reconstruction:'Reconstruction publication / archive / restoration',recover_track_recovery:'Track Recovery replacement (cleanup only)'};
    $('recover-discard-stage').hidden=!(r.recoveryKind==='recover_reconstruction'&&r.stagePresent);
    $('recover').textContent=r.recoveryKind==='recover_reconstruction'&&r.stagePresent?'Retain unpublished staging':'Review and recover interrupted operation';
    set('recovery-detail',r.recoveryKind?[kinds[r.recoveryKind],...(r.steps??[]).map(s=>s.kind+': '+s.source+' → '+s.destination+' ('+s.outcome+')'),r.terminal?'Verified terminal cleanup only.':null,r.retainUnpublished?'Unpublished artwork will be retained, not published.':null,r.proposedSessionId?'Proposed UUID: '+r.proposedSessionId+' · Established: '+(r.establishedSessionId??'None'):null,'Explicit confirmation is required. Recovery settles the classified outcome; it does not retry the original operation.'].filter(Boolean).join(' · '):'No safe recovery action is available for this evidence. Preserve it and reopen the dashboard after investigation.');
  }
  function clearPreview(){preview=null;$('artwork-preview').hidden=true;$('artwork-candidates').replaceChildren();}
  function showCalibration(r){
    set('calibration-audio',r?.audioName??'Not inspected');
    const mode=r?.capabilities?.calibrationMode,f=r?.findings?.calibration;
    let detail='Inspect a recording to review calibration options.';
    if(r){
      if(mode==='create')detail='No saved calibration for this audio. Open replay at the previous position, paused, and use Auto Calibrate or Manual Calibrate.';
      else if(mode==='replace')detail='Saved calibration validated. To adjust it, open replay and use Manual Calibrate. The existing protected replacement creates a backup when you explicitly save.';
      else if(f==='blocked_pending_operation')detail='An interrupted calibration operation requires investigation. Preserve the existing files and pending evidence; calibration changes are blocked.';
      else if(f==='refused_preserve')detail='Saved calibration could not be validated. Preserve the original; automatic replacement is not available.';
      else if(f==='choose_binding'||r.findings?.audio==='choose_audio')detail='Select the intended audio in Overview and inspect again.';
      else if(f==='preserve_valid')detail='Saved calibration validated. Protected offset replacement is not eligible here; preserve the existing calibration.';
      else if(f==='prepare_calibration_preview')detail='Load this recording in replay and inspect the selected audio again to open calibration tools.';
      else detail='Calibration requires validated telemetry and a selected, supported audio file.';
      if(r.calibrationReason&&r.calibrationReason!=='no_calibration')detail+=' · '+r.calibrationReason;
    }
    set('calibration-detail',detail);
  }
  // Format for display only; archived UTC timestamps remain unchanged.
  function formatHistoryTime(value){
    if(typeof value!=='string'||!value)return null;
    const date=new Date(value);
    if(!Number.isFinite(date.getTime()))return value;
    const parts=new Intl.DateTimeFormat('en-US',{year:'numeric',month:'numeric',day:'numeric',
      hour:'numeric',minute:'2-digit',hour12:true,timeZoneName:'short'}).formatToParts(date);
    const part=type=>parts.find(p=>p.type===type)?.value??'';
    return `${part('month')}/${part('day')}/${part('year')} - ${part('hour')}:${part('minute')}${part('dayPeriod')} ${part('timeZoneName')}`;
  }
  function showHistory(h){
    const host=$('history-entries');host.replaceChildren();host.hidden=true;
    if(!h){set('history-detail','Inspect a recording to view repair history.');return;}
    const verified=h.entries.filter(r=>r.status==='verified').length;
    set('history-detail',h.status==='not_applicable'?'Portable history is not applicable to a flat recording.':h.status==='refused'?'History could not be verified: '+reason(h.reason):`${verified} verified operation${verified===1?'':'s'}${h.status==='partial'?' · Some evidence could not be verified; preserve it.':''}${h.status==='available'&&h.entries.length===0?' · No archived operations.':''}`);
    for(const r of h.entries){const row=document.createElement('div'),heading=document.createElement('strong'),detail=document.createElement('p');
      heading.textContent=[r.kind?.replaceAll('_',' '),r.outcome?.replaceAll('_',' '),r.status].filter(Boolean).join(' · ');heading.className=r.status==='verified'?'good':r.status==='unverified'?'error':'muted';
      detail.textContent=[formatHistoryTime(r.recordedUtc),r.detail,r.operationId].filter(Boolean).join(' · ');detail.className='muted small';row.append(heading,detail);host.append(row);}
    host.hidden=h.entries.length===0;
  }
  function clearAssessment(){assessment=null;clearPreview();health();timeline(null);showCalibration(null);showHistory(null);set('folder','Not inspected');set('identity','Not inspected');set('repair-detail','Inspect a recording to review its findings.');}
  function showAssessment(r){
    if(r.status!=='assessed'){clearAssessment();$('audio-select-row').hidden=true;status('Inspection refused: '+reason(r.reason),true);return;}
    assessment=r;clearPreview();showCalibration(r);showHistory(r.repairHistory);
    set('selected',r.folderName??r.recordingFilename);set('folder',r.folderName??'Legacy flat recording');set('identity',r.sessionId??'Not established');
    health({...r.findings,identity:r.sessionId?'Established (UUID)':'Not established'});
    timeline(r.timeline);
    const select=$('audio-select');select.replaceChildren();
    const placeholder=document.createElement('option');placeholder.value='';placeholder.textContent='Choose audio…';select.append(placeholder);
    for(const name of r.candidates){const option=document.createElement('option');option.value=name;option.textContent=name;select.append(option);}
    select.value=r.audioName??'';$('audio-select-row').hidden=r.candidates.length<=1;
    set('repair-detail',[`Telemetry: ${labels[r.findings.telemetry]}.`,`Artwork: ${labels[r.findings.artwork]}.`,`Calibration: ${labels[r.findings.calibration]}.`,r.capabilities.establishIdentity?'Establish identity before renaming or publishing artwork.':'Available actions depend on the validated findings.'].join(' '));
    status('Read-only inspection completed. '+(r.audioReason?'Audio: '+r.audioReason+'. ':'')+'No files modified.');
  }
  function trackRecoveryControls(enabled){
    const ready=enabled&&trackRecoveryReview?.status==='ready'&&trackRecoveryReview.revision<512,hasTarget=trackRecoveryTargets.length>0;
    $('track-recovery-target').disabled=!enabled||!hasTarget;$('track-recovery-scan').disabled=!enabled||!hasTarget;
    $('track-recovery-select-all').disabled=!ready||!trackRecoveryReview.findings.some(f=>f.status==='qualified'&&!f.active);
    $('track-recovery-apply').disabled=!ready||!trackRecoverySelected.size;
    $('track-recovery-restore').disabled=!ready||!trackRecoveryReview.findings.some(f=>f.active);
    for(const el of $('track-recovery-findings').querySelectorAll('button,input'))el.disabled=!ready;
    $('history-track-recovery').disabled=!enabled;
  }
  function clearTrackRecoveryReview(){trackRecoveryReview=null;trackRecoverySelected.clear();$('track-recovery-findings').replaceChildren();$('track-recovery-history').replaceChildren();$('history-track-recovery-entries').replaceChildren();}
  function renderTrackRecovery(r){
    clearTrackRecoveryReview();if(r?.status!=='ready'){set('track-recovery-status','Track Recovery unavailable: '+reason(r?.reason));return;}
    trackRecoveryReview=r;const pending=r.findings.filter(f=>f.status==='qualified'&&!f.active).length,active=r.findings.filter(f=>f.active).length,ambiguous=r.findings.filter(f=>f.status==='ambiguous').length,insufficient=r.findings.filter(f=>f.status==='insufficient').length;
    set('track-recovery-status',`${pending} qualified remaining · ${active} applied · ${ambiguous} ambiguous · ${insufficient} insufficient · ${r.prematureComplete} premature complete callbacks left unchanged · Revision ${r.revision}`);
    for(const f of r.findings){
      const row=document.createElement('div'),name=document.createElement('strong'),info=document.createElement('p');
      row.className='row';const left=document.createElement('span');left.style.minWidth='0';
      if(f.status==='qualified'&&!f.active){const label=document.createElement('label'),box=document.createElement('input');box.type='checkbox';box.dataset.recoveryId=f.id;box.setAttribute('aria-label','Select '+(f.title??'track')+' on deck '+f.deck);box.addEventListener('change',()=>{if(box.checked)trackRecoverySelected.add(f.id);else trackRecoverySelected.delete(f.id);controls();});label.append(box,document.createTextNode(' '));left.append(label);}
      name.textContent=`Deck ${f.deck} · ${f.artist??'Unknown artist'} — ${f.title??'Unknown title'}`;left.append(name);
      const at=f.effectiveNs===null?'Time not qualified':f.type==='startup_identity'?'Startup':duration(Number(f.effectiveNs)/1e9);
      info.textContent=[at,f.type.replaceAll('_',' '),f.active?'Applied':f.status.replaceAll('_',' '),f.evidenceCount+' supporting observations',f.reason.replaceAll('_',' ')].join(' · ');info.className=f.active?'good':f.status==='qualified'?'warning':'muted';left.append(info);row.append(left);
      if(f.active){const b=document.createElement('button');b.type='button';b.textContent='Reverse';b.addEventListener('click',()=>void changeTrackRecovery({action:'reverse',correctionIds:[f.id]}));row.append(b);}
      $('track-recovery-findings').append(row);
    }
    const byId=new Map(r.findings.map(f=>[f.id,f]));
    for(const h of [...r.history].reverse())for(const target of ['track-recovery-history','history-track-recovery-entries']){const el=document.createElement('div');const date=new Date(h.recordedUtc),dateText=new Intl.DateTimeFormat('en-US',{month:'2-digit',day:'2-digit',year:'numeric'}).format(date)+' – '+new Intl.DateTimeFormat('en-US',{hour:'numeric',minute:'2-digit',timeZoneName:'short'}).format(date);el.textContent=`Revision ${h.revision} · ${dateText} · ${h.action.replaceAll('_',' ')} · ${h.correctionIds.map(id=>{const f=byId.get(id);return f?'Deck '+f.deck+' '+(f.title??'Unknown'):id;}).join('; ')}`;$(target).append(el);}
  }
  async function refreshTrackRecoveryTargets(){
    if(busy||leaving||context?.root?.status!=='idle'||context?.renameMode)return;
    busy=true;trackRecoveryTargets=[];clearTrackRecoveryReview();$('track-recovery-target').replaceChildren();controls();set('track-recovery-status','Checking track integrity…');startProgress('Track Recovery','Resolving recording scope');
    let scan=false;try{
      const r=await api.trackRecoveryTargets();if(r.status!=='available'){set('track-recovery-status','Track Recovery unavailable: '+reason(r.reason));return;}
      trackRecoveryTargets=r.entries;for(const e of r.entries){const o=document.createElement('option');o.value=String(e.index);o.textContent=e.label;$('track-recovery-target').append(o);}
      if(!r.entries.length){set('track-recovery-status','Load a recording before opening Track Recovery.');return;}
      $('track-recovery-target').value=String(r.selectedIndex);scan=true;
    }catch(error){set('track-recovery-status','Track Recovery unavailable: '+String(error.message??error));}
    finally{endProgress();busy=false;controls();}
    if(scan)await scanTrackRecovery();
  }
  async function scanTrackRecovery(){
    if(busy||leaving||context?.root?.status!=='idle'||!trackRecoveryTargets.length)return;
    busy=true;clearTrackRecoveryReview();clearAssessment();controls();set('track-recovery-status','Checking track integrity…');startProgress('Track Recovery','Verifying original track evidence');
    try{renderTrackRecovery(await api.previewTrackRecovery(Number($('track-recovery-target').value)));}
    catch(error){set('track-recovery-status','Track Recovery unavailable: '+String(error.message??error));}
    finally{endProgress();busy=false;controls();}
  }
  async function changeTrackRecovery(change){
    if(busy||leaving||!trackRecoveryReview||context?.root?.status!=='idle')return;
    busy=true;controls();startProgress('Track Recovery','Awaiting explicit confirmation');let refresh=false;
    try{const r=await api.changeTrackRecovery(change);
      if(r.status==='cancelled'){set('track-recovery-status','Cancelled. No recovery revision changed.');return;}
      clearTrackRecoveryReview();if(r.status==='unverified'){context.root=r.root;selection();set('track-recovery-status','Operation not verified. Preserve evidence and reopen the dashboard. '+reason(r.reason));return;}
      if(r.status==='refused'){set('track-recovery-status','Recovery refused: '+reason(r.reason)+'. Review evidence again.');return;}
      if(r.status!=='completed')throw Error('Unexpected Track Recovery result.');refresh=true;status('Track Recovery revision '+r.revision+' accepted. Return to replay to reload it, paused.');
    }catch(error){clearTrackRecoveryReview();set('track-recovery-status','Track Recovery not admitted: '+String(error.message??error));}
    finally{endProgress();busy=false;controls();}
    if(refresh)await scanTrackRecovery();
  }
  $('track-recovery-target').addEventListener('change',()=>void scanTrackRecovery());
  $('track-recovery-scan').addEventListener('click',()=>void scanTrackRecovery());
  $('track-recovery-select-all').addEventListener('click',()=>{for(const box of $('track-recovery-findings').querySelectorAll('input[data-recovery-id]')){box.checked=true;trackRecoverySelected.add(box.dataset.recoveryId);}controls();});
  $('track-recovery-apply').addEventListener('click',()=>void changeTrackRecovery({action:'apply',correctionIds:[...trackRecoverySelected]}));
  $('track-recovery-restore').addEventListener('click',()=>void changeTrackRecovery({action:'restore_uncorrected'}));
  $('history-track-recovery').addEventListener('click',()=>void tab(tabs.findIndex(t=>t.id==='tab-track-recovery')));
  async function inspectRecording(){
    if(busy||leaving)return;busy=true;controls();clearAssessment();status('Inspecting telemetry, audio and companions. Large recordings may take time…');startProgress('Inspecting recording','Preparing recording inspection');
    try{const choice=$('audio-select-row').hidden?undefined:$('audio-select').value||undefined;const r=await api.assess(choice);showAssessment(r);return r;}
    catch(error){$('audio-select-row').hidden=true;status('Inspection failed: '+String(error.message??error),true);}
    finally{endProgress();busy=false;controls();}
  }
  $('inspect').addEventListener('click',()=>void inspectRecording());
  async function recoverOperation(discardStage=false){
    if(busy||leaving||!context?.root?.recoveryKind)return;
    busy=true;controls();startProgress('Recovering interrupted operation','Awaiting explicit confirmation');
    try{
      const r=context.root.recoveryKind==='recover_reconstruction'?await api.recoverReconstruction(discardStage):await api.recover();
      if(r.status==='retained'){status('Verified unpublished staging retained. Recovery is still pending; ordinary replay remains blocked.');return;}
      if(r.status==='cancelled'){status('Recovery cancelled. Existing evidence preserved.');return;}
      clearAssessment();$('audio-select-row').hidden=true;
      if(r.status==='unverified'){context.root=r.root;selection();status('Recovery not verified: '+reason(r.reason)+'. Do not retry blindly.',true);return;}
      if(r.status!=='completed')throw Error('Unexpected recovery result.');
      context={...context,root:r.root,selection:r.selection,selectionError:r.selectionError,renameMode:false};selection();
      status('Recovery settled: '+r.outcome.replaceAll('_',' ')+' · '+r.operationId+(r.kind==='recover_reconstruction'?'. No original mutation repeated.':'. Inspect the recording to view its verified history.'));
    }catch(error){status('Recovery not admitted: '+String(error.message??error),true);}
    finally{endProgress();busy=false;controls();}
  }
  $('recover').addEventListener('click',()=>void recoverOperation());
  $('recover-discard-stage').addEventListener('click',()=>void recoverOperation(true));
  async function operation(title,action){
    if(busy||leaving)return;busy=true;controls();status('Awaiting confirmation and management result…');startProgress(title,'Awaiting confirmation and operation admission');
    try{
      const r=await action();
      if(r.status==='cancelled'){status('Cancelled. No files modified by this request.');return r;}
      if(r.status==='unverified'){
        clearAssessment();context.root={status:'error',reason:'Operation not verified. Stop and reopen the dashboard for fresh inspection.'};selection();
        status('Operation not verified: '+reason(r.reason)+'. Do not retry blindly.',true);return r;
      }
      if(r.status!=='completed')throw Error('Unexpected management result.');
      clearAssessment();$('audio-select-row').hidden=true;$('audio-select').replaceChildren();set('selected',r.folderName);set('folder',r.folderName);set('identity',r.sessionId??'Not established');
      set('root-detail','Operation completed and backend settlement verified. Inspect again before another change.');
      status('Completed: '+r.kind.replaceAll('_',' ')+' · Operation '+r.operationId+'. Inspect again to refresh findings.');return r;
    }catch(error){status('Operation not admitted: '+String(error.message??error),true);}
    finally{endProgress();busy=false;controls();}
  }
  $('establish-identity').addEventListener('click',()=>void operation('Establishing recording identity',()=>api.establishIdentity()));
  function validFolder(v){
    return typeof v==='string'&&v.length>0&&v.length<=255&&v===v.trim()&&v===v.normalize('NFC')&&
      !/[\x00-\x1f\x7f<>:"/\\|?*]/.test(v)&&!/[\uD800-\uDFFF]/u.test(v)&&!v.endsWith('.')&&
      !/^\.s3-/i.test(v)&&!/^StageS3-.*\.jsonl$/i.test(v)&&
      !/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$|CLOCK\$)$/i.test(v.split('.')[0].trimEnd());
  }
  function promptRename(){
    if(busy||leaving||!(assessment?.capabilities?.rename||assessment?.capabilities?.establishIdentity))return;
    $('folder-name').value=assessment.folderName;
    $('rename-guidance').textContent=assessment.capabilities.establishIdentity?'A permanent recording identity must be established first. You will be asked to confirm identity establishment, then the rename.':'Only the outer recording folder will be renamed. Internal filenames stay unchanged.';
    $('rename-dialog').showModal();$('folder-name').select();
  }
  $('rename').addEventListener('click',promptRename);
  $('rename-cancel').addEventListener('click',()=>$('rename-dialog').close());
  $('rename-submit').addEventListener('click',async()=>{
    if(busy||leaving||!assessment)return;
    const value=$('folder-name').value;
    // Check the destination before creating an identity. Backend still owns
    // name, collision and identity verification at the mutation boundary.
    if(!validFolder(value)||value.toLowerCase()===assessment.folderName.toLowerCase()){
      $('rename-guidance').textContent='Enter a valid, different Windows folder name.';return;
    }
    $('rename-dialog').close();
    let established=false;
    if(assessment.capabilities.establishIdentity){
      const identity=await operation('Establishing recording identity',()=>api.establishIdentity());
      if(identity?.status!=='completed')return;
      established=true;
      const fresh=await inspectRecording();
      if(!fresh?.capabilities?.rename||fresh.sessionId!==identity.sessionId){status('Identity established, but fresh rename assessment is unavailable. No rename performed.',true);return;}
    }
    const renamed=await operation('Renaming recording folder',()=>api.rename(value));
    if(renamed?.status==='completed'&&context?.renameMode)await back();
    else if(renamed?.status==='cancelled'&&established)status('Rename cancelled. The newly established recording identity remains saved.');
  });
  $('folder-name').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();$('rename-submit').click();}});
  $('preview-artwork').addEventListener('click',async()=>{
    if(busy||leaving)return;busy=true;clearPreview();controls();status('Inspecting local library artwork candidates…');startProgress('Previewing artwork recovery','Preparing artwork inspection');
    try{
      const r=await api.previewArtwork();
      if(r.status!=='previewed'){clearAssessment();$('audio-select-row').hidden=true;status('Preview refused: '+reason(r.reason)+'. Inspect again before further changes.',true);return;}
      preview=r;set('artwork-summary',`${r.candidateTracks} recoverable · ${r.capturedPreserved} captured preserved · ${r.unavailableTracks} unavailable`);
      for(const c of r.candidates){const row=document.createElement('div');row.textContent=[c.library,c.track,c.matchBasis,c.originalStatus].filter(Boolean).join(' · ');$('artwork-candidates').append(row);}
      $('artwork-preview').hidden=false;status(r.canPublish?'Review the candidates before publication. No files modified.':r.candidateTracks?'Establish a recording identity and inspect again before publication.':'No candidates eligible for publication.');
    }catch(error){clearAssessment();$('audio-select-row').hidden=true;status('Preview failed: '+String(error.message??error),true);}
    finally{endProgress();busy=false;controls();}
  });
  $('publish-artwork').addEventListener('click',()=>void operation('Publishing recovered artwork',()=>api.publishArtwork()));
  async function back(){if(busy||leaving)return;leaving=true;r9cEditor.clear();controls();startProgress('Returning to replay','Restoring previous replay, if available');try{await api.back();}catch(error){leaving=false;status('Cannot return to replay: '+String(error.message??error),true);controls();}finally{endProgress();}}
  $('open-calibration').addEventListener('click',async()=>{
    if(busy||leaving||!assessment?.capabilities?.calibrationMode)return;
    leaving=true;controls();startProgress('Opening calibration tools','Restoring replay with the inspected audio');
    try{await api.openCalibration();}
    catch(error){leaving=false;status('Cannot open calibration tools: '+String(error.message??error),true);controls();}
    finally{endProgress();}
  });
  $('back').addEventListener('click',()=>void back());
  health();controls();startProgress('Inspecting recording root','Releasing replay resources');
  (async()=>{try{context=await api.initial();selection();status(context.root.status==='idle'?'Ready. Inspect the selected recording, or return to replay and load a recording.':'Root inspection did not admit ordinary repair assessment. Review the evidence above.',context.root.status==='error');if(context.restoredReconstruction)restoreReconstruction(context.restoredReconstruction);}
    catch(error){status('Unable to initialize management: '+String(error.message??error),true);}
    finally{endProgress();busy=false;controls();}
    if(context?.trackRecoveryMode&&context.root.status==='idle')await tab(tabs.findIndex(t=>t.id==='tab-track-recovery'));
    if(context?.renameMode&&context.root.status==='idle'){
      const r=await inspectRecording();
      if(r?.capabilities?.rename||r?.capabilities?.establishIdentity)promptRename();
      else status('This recording is not currently eligible for renaming. Review inspection findings.',true);
    }
  })();
})();
