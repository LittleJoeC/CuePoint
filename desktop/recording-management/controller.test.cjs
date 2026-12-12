'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {installManagementIpc,snapshotSelection,assessmentSummary,extent,PAGE_URL}=require('./controller.cjs');
const origin='http://127.0.0.1:3768',replayUrl=origin+'/',name='StageS3-2001-01-01T01-00-00-000Z-aa0001.jsonl';
function fixtureHealth({offset='10000000000',rate=0,calibrated=true,strict=true}={}){
  return {base:{telemetry:{durationNs:'90000000000',firstElapsedNs:'123456789'},strictTelemetry:{status:strict?'available':'refused',completion:'interrupted'}},
    audioValidation:{status:'decoded_flac',filename:'Mix.flac',timeline:{durationSeconds:100}},audioSelection:{candidates:[{filename:'Mix.flac',formatHint:'flac'},{filename:'Mix.wav',formatHint:'wav'}]},
    calibration:{status:calibrated?'available':'missing',sync:calibrated?{calibration:{offsetNs:offset,rateCorrectionPpb:rate}}:null}};
}
function report(){return {status:'assessed',mutationAuthorized:false,timingAuthorized:false,recordingFilename:name,folderName:'Example',sessionId:null,scope:'legacy_grouped_inventory',unresolvedCalibrationOperation:false,
  health:fixtureHealth(),findings:{telemetry:'preserve_interrupted',metadata:'missing',artwork:'missing_or_incomplete',artworkCoverage:null,audio:'validated',calibration:'preserve_valid'}};}
function fixture({root={status:'idle',reason:null},status={loaded:true,filename:name,versionedAudio:{audio:{status:'delivery_ready',filename:'Mix.flac'}}},inspect,assess,confirm,execute,preview,commandReplay,reportRestoreFailure,playbackHistory,catalog={recordings:[{name,folderName:"Example"}]}}={}){
  const handlers=new Map(),calls=[];let url=replayUrl,view=new EventEmitter(),child={};
  view.isDestroyed=()=>false;view.webContents={mainFrame:{url},getURL:()=>url};
  const navigate=u=>{url=u;view.webContents.mainFrame={url:u};};
  view.loadFile=async()=>{calls.push(['page']);navigate(PAGE_URL);};view.loadURL=async u=>{calls.push(['back',u]);navigate(new URL(u).href);};
  const backend={child,state:{phase:'running',mode:'offline',url:origin},inspectManagement:async()=>{calls.push(['inspect']);return inspect?inspect():root;},assessRepair:async(s,c)=>{calls.push(['assess',s,c]);return assess?assess(s,c):report();},previewArtworkRepair:async rev=>{calls.push(['preview',rev]);return preview(rev);},executeManagement:async(req,read)=>{calls.push(['execute',req]);return execute(req,read);}};
  installManagementIpc({ipcMain:{handle:(k,f)=>handlers.set(k,f)},backend,getDashboard:()=>view,closeAudioPopups:()=>calls.push(['close-popups']),fetchStatus:async()=>status,fetchCatalog:async()=>catalog,commandReplay,reportRestoreFailure,playbackHistory,getRecordingRoot:()=> 'K:\\Fixture Media\\Recordings',confirmOperation:async(v,opts)=>{assert.equal(v,view);calls.push(['confirm',opts]);return confirm?confirm(opts):false;}});
  const event=()=>({sender:view.webContents,senderFrame:view.webContents.mainFrame});
  const invoke=(k,...args)=>handlers.get('recording-management:'+k)(event(),...args);
  return {invoke,event,handlers,calls,backend,view,navigate};
}
test('snapshot is a loaded exact ordinary basename; no reconstructed or absent selection is promoted',()=>{
  assert.deepEqual(snapshotSelection(null),{kind:'none',name:null,audioChoice:null});
  assert.equal(snapshotSelection({loaded:true,filename:'../x.jsonl'}).kind,'none');
  assert.equal(snapshotSelection({loaded:true,filename:'Set',reconstruction:{}}).kind,'reconstruction');
  assert.deepEqual(snapshotSelection({loaded:true,filename:name,versionedAudio:{audio:{status:'delivery_ready',filename:'Mix.flac'}}}),{kind:'recording',name,audioChoice:'Mix.flac'});
});
test('display bounds normalize first event, invert saved offset, honor drift and refuse unverified alignment',()=>{
  const a=extent(fixtureHealth());assert.equal(a.telemetrySeconds,90);assert.equal(a.startSeconds,-10);assert.equal(a.endSeconds,80);assert.equal(a.coveredSeconds,80);
  const b=extent(fixtureHealth({offset:'-20000000000'}));assert.equal(b.startSeconds,20);assert.equal(b.endSeconds,110);assert.equal(b.coveredSeconds,80);
  const c=extent(fixtureHealth({offset:'0',rate:1000000}));assert.ok(Math.abs(c.endSeconds-90/1.001)<1e-9);
  assert.equal(extent(fixtureHealth({calibrated:false})).coveredSeconds,null);
  assert.equal(extent(fixtureHealth({strict:false})).telemetrySeconds,null);
  assert.equal(assessmentSummary(report()).timeline.alignment,'validated_saved');
  assert.throws(()=>assessmentSummary({...report(),mutationAuthorized:true}));
});
test('same window navigation, root drain, read-only scoped assessment, exact candidate choice and back',async()=>{
  const f=fixture();await assert.rejects(f.invoke('initial'),/Untrusted/);
  await f.invoke('open');const init=await f.invoke('initial');assert.equal(init.root.status,'idle');assert.equal(init.selection.name,name);
  assert.deepEqual(f.calls.slice(0,3),[['close-popups'],['page'],['inspect']]);
  await assert.rejects(f.invoke('open'),/Untrusted/);
  await assert.rejects(f.invoke('assess','../other.wav'),/not from/);
  const r=await f.invoke('assess');assert.equal(r.status,'assessed');assert.deepEqual(f.calls.at(-1),['assess',{name},'Mix.flac']);
  await f.invoke('assess','Mix.wav');assert.deepEqual(f.calls.at(-1),['assess',{name},'Mix.wav']);
  await f.invoke('back');assert.deepEqual(f.calls.at(-1),['back',origin]);
  await f.invoke('open');assert.equal((await f.invoke('initial')).root.status,'idle');
});
test('reject subframes, foreign windows, unexpected args, stale child and live mode',async()=>{
  const f=fixture(),open=f.handlers.get('recording-management:open');
  await assert.rejects(open({...f.event(),senderFrame:{url:replayUrl}}),/Untrusted/);
  await assert.rejects(open({...f.event(),sender:{}}),/Untrusted/);
  await assert.rejects(f.invoke('open','path'),/Invalid/);
  f.backend.state.mode='live';await assert.rejects(f.invoke('open'),/unavailable/);f.backend.state.mode='offline';
  await f.invoke('open');await f.invoke('initial');f.backend.child={};await assert.rejects(f.invoke('assess'),/session unavailable/);
});
test('reconstruction catalog uses trusted private management session, exact owner and display-only evidence',async()=>{
  const f=fixture();const calls=[];
  f.backend.reconstructionSources=async owner=>{calls.push(owner);return {status:'available',recordings:[{name,folderName:'Example',bytes:123,fullPath:'private'}],refusedCount:0,
    audio:owner===null?null:{owner,status:'available',reason:null,candidates:[{filename:'Mix.wav',bytes:456,formatHint:'wav',fullPath:'private'}]}};};
  await assert.rejects(f.invoke('reconstruction-sources',null),/Untrusted/);
  await f.invoke('open');await f.invoke('initial');
  await assert.rejects(f.invoke('reconstruction-sources','../bad.jsonl'),/Invalid/);
  await assert.rejects(f.invoke('reconstruction-sources',null,'extra'),/Invalid/);
  assert.deepEqual(await f.invoke('reconstruction-sources',null),{status:'available',recordings:[{name,folderName:'Example',bytes:123}],refusedCount:0,audio:null});
  const r=await f.invoke('reconstruction-sources',name);
  assert.deepEqual(r.audio,{owner:name,status:'available',reason:null,candidates:[{filename:'Mix.wav',bytes:456,formatHint:'wav'}]});
  assert.deepEqual(calls,[null,name]);assert.ok(!f.calls.some(c=>c[0]==='execute'||c[0]==='confirm'));
  await f.invoke('back');
  const blocked=fixture({root:{status:'unresolved',reason:'pending'}});await blocked.invoke('open');await blocked.invoke('initial');
  await assert.rejects(blocked.invoke('reconstruction-sources',null),/idle recording root/);
});
test('measured reconstruction preview is read-only, exact selection bound, and refuses unverified results',async()=>{
  const f=fixture(),other='StageS3-2001-01-01T02-00-00-000Z-aa0002.jsonl',request={owner:name,audio:'Mix.wav',segments:[name,other]};
  const decks=['A','B','C','D'].map(deck=>({deck,title:null,artist:null,loaded:false,faderPosition:null}));
  const makeSegment=(name,calibrationOffsetNs)=>({name,folderName:'Example',durationNs:'1000000000',completion:'finished',startUtc:null,startUtcNs:null,startTrackSampleNs:'0',startTracks:decks,endTracks:decks,anchorOffsetNs:null,anchorReason:'recording_start_utc_unavailable',calibrationOffsetNs,calibrationReason:'validated_zero_drift',telemetryIdentity:{private:true}});
  const auditionPath='/api/reconstruction/audition/11111111-1111-4111-8111-111111111111',draftId='22222222-2222-4222-8222-222222222222';let closes=0;
  let reply={status:'available',owner:name,audio:'Mix.wav',kind:'wav',sampleRate:44100,sampleFrames:88200,channels:2,durationNs:'2000000000',framesPerBin:88200,peaks:[-.25,.5],segments:[makeSegment(name,'0'),makeSegment(other,'-1000000000')],privatePath:'not exposed',audioIdentity:{private:true},auditionPath,auditionReason:null,draftId};
  f.backend.reconstructionPreview=async r=>{assert.deepEqual(r,request);return reply;};
  let receipt={status:'ready',draftId,positions:[{name,startNs:'0'},{name:other,startNs:'1000000000'}]};
  f.backend.applyReconstructionCalibrations=async id=>{assert.equal(id,draftId);return receipt;};
  f.backend.closeReconstructionAudition=async()=>{closes++;return {status:'closed'};};
  await assert.rejects(f.invoke('reconstruction-preview',request),/Untrusted/);await f.invoke('open');await f.invoke('initial');
  await assert.rejects(f.invoke('reconstruction-preview',{...request,audio:'../Mix.wav'}),/Invalid/);
  await assert.rejects(f.invoke('reconstruction-preview',{...request,segments:[name,name]}),/Invalid/);
  const result=await f.invoke('reconstruction-preview',request);assert.equal(result.status,'available');assert.equal('privatePath' in result,false);assert.deepEqual(result.peaks,[-.25,.5]);
  assert.equal('audioIdentity' in result,false);assert.equal(result.auditionUrl,'http://127.0.0.1:3768'+auditionPath);
  assert.equal('telemetryIdentity' in result.segments[0],false);assert.equal(result.segments[1].calibrationOffsetNs,'-1000000000');
  await assert.rejects(f.invoke('apply-reconstruction-calibrations','11111111-1111-4111-8111-111111111111'),/stale/);
  assert.deepEqual(await f.invoke('apply-reconstruction-calibrations',draftId),receipt);
  receipt={...receipt,positions:[receipt.positions[0],{name:other,startNs:'1000000001'}]};
  await assert.rejects(f.invoke('apply-reconstruction-calibrations',draftId),/Unverified/);
  // Individual calibration stays scoped to this measured draft. The exact
  // renderer snapshot is returned, with only the trusted accepted offset updated.
  const nextPath='/api/reconstruction/audition/33333333-3333-4333-8333-333333333333';
  const workspace={timeline:{draftId,positions:[[name,'0'],[other,'1000000000']],undo:[],redo:[],playhead:'750000000',viewSpan:1},selected:[name,other]};
  const openRequest={draftId,name:other,startNs:'1000000000',workspace};
  f.backend.openIndividualCalibration=async(id,segment,start)=>{assert.equal(id,draftId);assert.equal(segment,other);assert.equal(start,'1000000000');return {status:'opened',draftId,name:other,sessionToken:42};};
  f.backend.finishIndividualCalibration=async(id,token,revision)=>{assert.equal(id,draftId);assert.equal(token,42);return {status:'returned',draftId,name:other,draftAvailable:true,auditionPath:nextPath,auditionReason:null,receipt:revision===null?null:{draftId,name:other,offsetNs:'-1000000001'}};};
  await assert.rejects(f.invoke('open-individual-calibration',{...openRequest,name:'../bad.jsonl'}),/Invalid/);
  await assert.rejects(f.invoke('finish-individual-calibration',42,null),/Untrusted/);
  assert.deepEqual(await f.invoke('open-individual-calibration',openRequest),{status:'opened'});
  await assert.rejects(f.invoke('finish-individual-calibration',41,1),/stale/);
  await f.invoke('finish-individual-calibration',42,1);
  const returned=(await f.invoke('initial')).restoredReconstruction;
  assert.deepEqual(returned.workspace,workspace);assert.equal(returned.preview.auditionUrl,origin+nextPath);
  assert.equal(returned.preview.segments[1].calibrationOffsetNs,'-1000000001');
  assert.equal((await f.invoke('initial')).restoredReconstruction,undefined);
  receipt={status:'ready',draftId,positions:[{name,startNs:'0'},{name:other,startNs:'1000000001'}]};
  assert.deepEqual(await f.invoke('apply-reconstruction-calibrations',draftId),receipt);
  await f.invoke('open-individual-calibration',openRequest);await f.invoke('finish-individual-calibration',42,null);
  const cancelled=(await f.invoke('initial')).restoredReconstruction;
  assert.deepEqual(cancelled.workspace,workspace);assert.equal(cancelled.receipt,null);assert.equal(cancelled.preview.segments[1].calibrationOffsetNs,'-1000000001');
  await assert.rejects(f.invoke('close-reconstruction-audition','extra'),/Invalid/);
  assert.equal(await f.invoke('close-reconstruction-audition'),true);assert.equal(closes,1);
  await assert.rejects(f.invoke('apply-reconstruction-calibrations',draftId),/stale/);
  reply={...reply,auditionPath:'http://evil.example/audio'};await assert.rejects(f.invoke('reconstruction-preview',request),/Unverified/);
  reply={...reply,auditionPath,peaks:[.5,-.25]};await assert.rejects(f.invoke('reconstruction-preview',request),/Unverified/);
  assert.ok(!f.calls.some(c=>c[0]==='execute'||c[0]==='confirm'));await f.invoke('back');assert.equal(closes,2);
});
test('blocked root remains inspectable without replay selection and never admits ordinary assessment',async()=>{
  const f=fixture({status:null,root:{status:'classified',operationId:'op',folderName:'Example',phase:'attempted'}});
  await f.invoke('open');const init=await f.invoke('initial');assert.equal(init.selection.kind,'none');assert.equal(init.root.status,'classified');
  await assert.rejects(f.invoke('assess'),/resolve pending/);await f.invoke('back');assert.ok(!f.calls.some(c=>c[0]==='assess'));
});
test('back and competing assessments refuse while a management worker is pending',async()=>{
  let release;const f=fixture({assess:()=>new Promise(resolve=>{release=resolve;})});await f.invoke('open');await f.invoke('initial');
  const pending=f.invoke('assess');await Promise.resolve();await assert.rejects(f.invoke('back'),/Wait/);await assert.rejects(f.invoke('assess'),/already in progress/);release(report());await pending;await f.invoke('back');
});
const sessionId='11111111-1111-4111-8111-111111111111',operationId='22222222-2222-4222-8222-222222222222',revision='a'.repeat(64),previewRevision='b'.repeat(64);
function eligible(managed=false){const a=report();return {...a,folderName:managed?'Example':name.slice(0,-6),scope:managed?'managed_inventory':'legacy_grouped_inventory',sessionId:managed?sessionId:null,assessmentRevision:revision,inventory:{revision:'c'.repeat(64)},findings:{...a.findings,artwork:'review_local_candidates'}};}
function candidate(a){return {status:'previewed',mutationAuthorized:false,timingAuthorized:false,assessmentRevision:revision,previewRevision,recordingFilename:a.recordingFilename,sessionId:a.sessionId,folderName:a.folderName,observedTracks:3,capturedPreserved:1,candidateTracks:1,unavailableTracks:1,candidates:[{networkPath:'Music/Track.flac',sourceName:'Library A (SD)',matchBasis:'exact',originalStatus:'missing'}]};}
async function ready(f){await f.invoke('open');await f.invoke('initial');return f.invoke('assess');}
test('identity requires fresh eligible assessment and explicit native confirmation, never renderer evidence',async()=>{
  const a=eligible();let allow=false;
  const f=fixture({assess:()=>a,confirm:()=>allow,execute:(req,read)=>{
    assert.deepEqual(req,{kind:'establish_identity',recordingFilename:name,assessmentRevision:revision});
    const proof=read();assert.equal(proof.root,'K:\\Fixture Media\\Recordings');assert.equal(proof.method,'single_user_authorized');assert.equal(proof.recovery,null);
    assert.equal(proof.identityEstablishment.assessmentRevision,revision);assert.deepEqual(read(),proof);
    // An admitted operation retains its proof when shutdown starts.
    f.backend.state.phase='stopping';assert.deepEqual(read(),proof);f.backend.state.phase='running';
    return {kind:req.kind,result:{operationId,recordingFilename:name,folderName:a.folderName,outcome:'completed',establishedSessionId:sessionId,proposedSessionId:sessionId}};
  }});
  const r=await ready(f);assert.equal(r.capabilities.establishIdentity,true);assert.equal(r.capabilities.rename,false);
  assert.equal('assessmentRevision' in r,false);
  await assert.rejects(f.invoke('establish-identity',{root:'fake'}),/Invalid/);
  assert.deepEqual(await f.invoke('establish-identity'),{status:'cancelled'});assert.ok(!f.calls.some(c=>c[0]==='execute'));
  allow=true;const done=await f.invoke('establish-identity');assert.equal(done.sessionId,sessionId);
  await assert.rejects(f.invoke('establish-identity'),/Fresh eligible/);
});
test('rename validates Windows folder component and binds session UUID, preserving explicit cancel',async()=>{
  const a=eligible(true);const f=fixture({assess:()=>a,confirm:()=>true,execute:(req,read)=>{
    assert.deepEqual(req,{kind:'rename',sessionId,destinationFolder:'DJ Set 01'});assert.equal(read().recovery,null);
    return {kind:'rename',result:{operationId,sessionId,sourceFolder:a.folderName,destinationFolder:req.destinationFolder}};
  }});
  const r=await ready(f);assert.equal(r.capabilities.rename,true);
  for(const bad of ['..','../outside','CON','NUL.txt','COM¹',' bad','bad.','Example','.s3-lock','StageS3-test.jsonl'])await assert.rejects(f.invoke('rename',bad),/valid, different/);
  assert.ok(!f.calls.some(c=>c[0]==='confirm'));
  assert.equal((await f.invoke('rename','DJ Set 01')).folderName,'DJ Set 01');await assert.rejects(f.invoke('rename','Another'),/Fresh eligible/);
});
test('legacy artwork preview cannot publish, managed publication uses only accepted main-process revisions',async()=>{
  const legacy=eligible();const l=fixture({assess:()=>legacy,preview:()=>candidate(legacy)});await ready(l);
  assert.equal((await l.invoke('preview-artwork')).canPublish,false);await assert.rejects(l.invoke('publish-artwork'),/Fresh eligible artwork/);
  const a=eligible(true);const f=fixture({assess:()=>a,preview:rev=>{assert.equal(rev,revision);return candidate(a);},confirm:()=>true,execute:(req,read)=>{
    assert.deepEqual(req,{kind:'publish_artwork',sessionId,assessmentRevision:revision,previewRevision});const p=read().publication;assert.equal(p.sessionId,sessionId);assert.equal(p.previewRevision,previewRevision);
    return {kind:'publish_artwork',result:{operationId,sessionId,folderName:a.folderName,candidateTracks:1}};
  }});await ready(f);await assert.rejects(f.invoke('publish-artwork'),/Fresh eligible artwork/);
  const p=await f.invoke('preview-artwork');assert.equal(p.canPublish,true);assert.equal('previewRevision' in p,false);
  await assert.rejects(f.invoke('publish-artwork',{previewRevision:'forged'}),/Fresh eligible artwork/);
  assert.equal((await f.invoke('publish-artwork')).status,'completed');await assert.rejects(f.invoke('publish-artwork'),/Fresh eligible/);
});
test('new assessment invalidates preview and unverified mutation blocks additional assessment or execution',async()=>{
  const a=eligible(true);const f=fixture({assess:()=>a,preview:()=>candidate(a),confirm:()=>true,execute:()=>{throw Error('unknown outcome');}});
  await ready(f);await f.invoke('preview-artwork');await f.invoke('assess');await assert.rejects(f.invoke('publish-artwork'),/Fresh eligible artwork/);
  const r=await f.invoke('rename','Different');assert.equal(r.status,'unverified');assert.match(r.reason,/unknown outcome/);
  await assert.rejects(f.invoke('assess'),/resolve pending/);await assert.rejects(f.invoke('rename','Other'),/Fresh eligible/);
});
test('native confirmation holds management slot and rejects another mutation or back navigation',async()=>{
  let release;const f=fixture({assess:()=>eligible(),confirm:()=>new Promise(resolve=>{release=resolve;})});await ready(f);
  const pending=f.invoke('establish-identity');await Promise.resolve();await assert.rejects(f.invoke('back'),/Wait/);await assert.rejects(f.invoke('establish-identity'),/already in progress/);release(false);assert.equal((await pending).status,'cancelled');
});

test('header rename admits only the exact grouped catalog choice without loading it',async()=>{
  const f=fixture({status:null,assess:()=>eligible(true),confirm:()=>true,execute:(req,read)=>({kind:req.kind,result:{operationId,sessionId,sourceFolder:'Example',destinationFolder:req.destinationFolder}})});
  for(const bad of ['../x.jsonl','reconstruction:abc','unknown.jsonl'])await assert.rejects(f.invoke('open-rename',bad));
  assert.equal(f.calls.length,0);
  await f.invoke('open-rename',name);const init=await f.invoke('initial');assert.equal(init.renameMode,true);assert.equal(init.selection.displayName,'Example');assert.equal(init.selection.name,name);
  await f.invoke('assess');assert.deepEqual(f.calls.at(-1),['assess',{name},undefined]);
  assert.equal((await f.invoke('rename','DJ Set')).folderName,'DJ Set');await f.invoke('back');
});
test('header rename refuses flat and conflicting catalog choices before unloading replay',async()=>{
  for(const recordings of [[{name,folderName:null}],[{name,folderName:'One'},{name,folderName:'Two'}]]){
    const f=fixture({catalog:{recordings}});await assert.rejects(f.invoke('open-rename',name),/admitted grouped/);assert.equal(f.calls.length,0);
  }
});

test('header rename of a legacy grouped recording uses confirmed identity, fresh assessment and UUID-bound rename',async()=>{
  const old=eligible();let current=old;
  const f=fixture({status:null,catalog:{recordings:[{name,folderName:old.folderName}]},assess:()=>current,confirm:()=>true,execute:(req,read)=>{
    if(req.kind==='establish_identity'){
      assert.equal(read().identityEstablishment.recordingFilename,name);
      current={...eligible(true),folderName:old.folderName};
      return {kind:req.kind,result:{operationId,recordingFilename:name,folderName:old.folderName,outcome:'completed',establishedSessionId:sessionId,proposedSessionId:sessionId}};
    }
    assert.deepEqual(req,{kind:'rename',sessionId,destinationFolder:'New name'});
    return {kind:req.kind,result:{operationId,sessionId,sourceFolder:old.folderName,destinationFolder:'New name'}};
  }});
  await f.invoke('open-rename',name);await f.invoke('initial');assert.equal((await f.invoke('assess')).capabilities.establishIdentity,true);
  await assert.rejects(f.invoke('rename','New name'),/Fresh eligible/);
  assert.equal((await f.invoke('establish-identity')).sessionId,sessionId);
  await assert.rejects(f.invoke('rename','New name'),/Fresh eligible/);
  assert.equal((await f.invoke('assess')).capabilities.rename,true);
  assert.equal((await f.invoke('rename','New name')).folderName,'New name');
  assert.equal(f.calls.filter(c=>c[0]==='confirm').length,2);
  await f.invoke('back');
});

test('progress is read-only and scoped to pending work in the trusted management page',async()=>{
  let release;const f=fixture({assess:()=>new Promise(resolve=>{release=resolve;})});
  await assert.rejects(f.invoke('progress'),/Untrusted/);
  await f.invoke('open');await f.invoke('initial');
  f.backend.managementProgress=()=>({phase:'hash_audio',unit:'bytes',completed:10,total:20,sampleRate:null});
  assert.equal(await f.invoke('progress'),null);
  const pending=f.invoke('assess');await Promise.resolve();
  assert.deepEqual(await f.invoke('progress'),{phase:'hash_audio',unit:'bytes',completed:10,total:20,sampleRate:null});
  await assert.rejects(f.invoke('progress','untrusted'),/Invalid/);
  await assert.rejects(f.handlers.get('recording-management:progress')({...f.event(),senderFrame:{url:PAGE_URL}}),/Untrusted/);
  release(report());await pending;assert.equal(await f.invoke('progress'),null);
  await f.invoke('back');await assert.rejects(f.invoke('progress'),/Untrusted/);
});

function loadedReplay(extra={}){
  return {loaded:true,filename:name,sessionToken:7,playbackState:'playing',playbackSpeed:2,transportError:null,
    snapshot:{elapsedSeconds:51.25,durationSeconds:100},versionedAudio:{audio:{status:'delivery_ready',filename:'Mix.flac'}},...extra};
}
function restoreFixture(status,options={}){
  const commands=[],warnings=[];let current={...status,sessionToken:9,playbackState:'paused',playbackSpeed:1,
    snapshot:{elapsedSeconds:0,durationSeconds:100}};
  if(status.reconstruction)current.reconstruction={...status.reconstruction,elapsedNs:'0'};
  const f=fixture({status,...options,reportRestoreFailure:async(_v,reason)=>warnings.push(reason),commandReplay:async(o,action,body)=>{
    assert.equal(o,origin);commands.push([action,structuredClone(body)]);
    if(options.refuse===action)throw Error('test refusal');
    if(action==='speed')current.playbackSpeed=body.speed;
    if(action==='seek'){
      if(current.reconstruction)current.reconstruction.elapsedNs=String(Math.round(body.seconds*1e9));
      else current.snapshot.elapsedSeconds=body.seconds;
    }
    if(options.wrongToken===action)current.sessionToken=10;
    return structuredClone(current);
  }});return {f,commands,warnings};
}
test('return restores original recording, explicit audio, speed and position with new token and never plays',async()=>{
  const {f,commands,warnings}=restoreFixture(loadedReplay());await f.invoke('open');await f.invoke('initial');
  await f.invoke('assess');await f.invoke('assess','Mix.wav');await f.invoke('back');
  assert.deepEqual(commands,[['load',{filename:name,audioMode:'versioned',audioChoice:'Mix.flac'}],['speed',{sessionToken:9,speed:2}],['seek',{sessionToken:9,seconds:51.25}]]);
  assert.deepEqual(warnings,[]);assert.deepEqual(f.calls.at(-1),['back',origin]);
});
test('quick rename of a different recording restores the original loaded recording, not the rename target',async()=>{
  const other='StageS3-2001-01-01T02-00-00-000Z-aa0002.jsonl';const {f,commands}=restoreFixture(loadedReplay(),{catalog:{recordings:[{name:other,folderName:'Other'}]}});
  await f.invoke('open-rename',other);assert.equal((await f.invoke('initial')).selection.name,other);await f.invoke('back');assert.equal(commands[0][1].filename,name);
});
test('reconstruction restore uses canonical time even when the telemetry snapshot is absent',async()=>{
  const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',s=loadedReplay({filename:'Reconstruction',snapshot:null,reconstruction:{reconstructionId:id,elapsedNs:'80000000000',durationNs:'100000000000'}});
  const {f,commands}=restoreFixture(s);await f.invoke('open');await f.invoke('initial');await f.invoke('back');
  assert.deepEqual(commands,[['load',{reconstructionId:id}],['speed',{sessionToken:9,speed:2}],['seek',{sessionToken:9,seconds:80}]]);
});
test('blocked root skips restoration, and refusal or changed epoch does not retry or issue further commands',async()=>{
  for(const [options,count] of [[{root:{status:'unresolved',reason:'pending'}},0],[{refuse:'load'},1],[{wrongToken:'speed'},2]]){
    const {f,commands,warnings}=restoreFixture(loadedReplay(),options);await f.invoke('open');await f.invoke('initial');await f.invoke('back');
    assert.equal(commands.length,count);assert.equal(warnings.length,1);assert.deepEqual(f.calls.at(-1),['back',origin]);
  }
});


test('history IPC is trusted, captures server status, restores an exact reviewed entry and never plays in main',async()=>{
  const entries=new Map(),rev='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const history={capture:(root,saved)=>{assert.equal(root,'K:\\Fixture Media\\Recordings');if(saved)entries.set(saved.payload.filename,{revision:rev,seconds:saved.seconds,duration:saved.duration,speed:saved.speed,audioChoice:saved.payload.audioChoice??null});},get:(_root,selector)=>entries.get(selector)??null};
  const {f,commands}=restoreFixture(loadedReplay(),{playbackHistory:history});
  await assert.rejects(f.invoke('history-lookup','../bad.jsonl'),/Invalid/);
  await assert.rejects(f.handlers.get('recording-management:history-lookup')({...f.event(),senderFrame:{url:replayUrl}},name),/Untrusted/);
  assert.equal((await f.invoke('history-lookup',name)).seconds,51.25);
  await assert.rejects(f.invoke('history-resume',name,'00000000-0000-4000-8000-000000000000'),/changed/);
  const result=await f.invoke('history-resume',name,rev);
  assert.equal(result.snapshot.elapsedSeconds,51.25);assert.equal(result.playbackState,'paused');
  assert.deepEqual(commands.map(c=>c[0]),['load','speed','seek']);
  await f.invoke('open');await f.invoke('initial');await assert.rejects(f.invoke('history-lookup',name),/unavailable/);
  await f.invoke('back');assert.deepEqual(commands.map(c=>c[0]),['load','speed','seek','load']);
});

test('calibration navigation uses exact inspected audio and original paused transport, without a mutation or play command',async()=>{
  for(const mode of ['create','replace']){
    const a=eligible(true);
    a.health.audioValidation={...a.health.audioValidation,status:'validated_wav',filename:'Mix.wav'};
    if(mode==='create'){
      a.health.calibration={status:'missing',reason:'no_calibration',sync:null};
      a.findings.calibration='prepare_calibration_preview';
    }
    const {f,commands,warnings}=restoreFixture(loadedReplay(),{assess:()=>a});
    await assert.rejects(f.invoke('open-calibration'),/Untrusted/);
    await f.invoke('open');await f.invoke('initial');
    await assert.rejects(f.invoke('open-calibration'),/Fresh eligible/);
    const r=await f.invoke('assess');assert.equal(r.capabilities.calibrationMode,mode);
    await assert.rejects(f.invoke('open-calibration','another.wav'),/Invalid/);
    await assert.rejects(f.handlers.get('recording-management:open-calibration')({...f.event(),senderFrame:{url:PAGE_URL}}),/Untrusted/);
    await f.invoke('open-calibration');
    assert.deepEqual(commands,[['load',{filename:name,audioMode:'versioned',audioChoice:'Mix.wav'}],['speed',{sessionToken:9,speed:2}],['seek',{sessionToken:9,seconds:51.25}]]);
    assert.deepEqual(warnings,[]);assert.ok(!f.calls.some(c=>['execute','confirm'].includes(c[0])));
    assert.deepEqual(f.calls.at(-1),['back',origin]);
  }
});
test('calibration navigation preserves invalid, ambiguous, drift-corrected and pending evidence',async()=>{
  const mutations=[
    a=>{a.findings.calibration='refused_preserve';a.health.calibration={status:'refused',reason:'binding_changed',sync:null};},
    a=>{a.findings.calibration='choose_binding';a.health.calibration={status:'ambiguous',reason:'multiple_bindings',sync:null};},
    a=>{a.health.calibration.sync.calibration.rateCorrectionPpb=100;},
    a=>{a.unresolvedCalibrationOperation=true;a.findings.calibration='blocked_pending_operation';},
    a=>{a.health.base.strictTelemetry.status='refused';},
    a=>{a.health.audioValidation.status='refused';},
    a=>{a.findings.calibration='prepare_calibration_preview';a.health.calibration={status:'missing',reason:'unexpected_reason',sync:null};},
    a=>{a.health.audioValidation.filename='../Mix.wav';},
    a=>{a.assessmentRevision='bad';}
  ];
  for(const change of mutations){
    const a=eligible(true);change(a);
    const {f,commands}=restoreFixture(loadedReplay(),{assess:()=>a});
    const r=await ready(f);assert.equal(r.capabilities.calibrationMode,null);
    await assert.rejects(f.invoke('open-calibration'),/Fresh eligible/);assert.deepEqual(commands,[]);
  }
});
test('calibration handoff is unavailable without a restorable recording or during header rename',async()=>{
  const a=eligible(true);
  const f=fixture({assess:()=>a});assert.equal((await ready(f)).capabilities.calibrationMode,null);
  await assert.rejects(f.invoke('open-calibration'),/Load and inspect/);
  const {f:rename,commands}=restoreFixture(loadedReplay(),{assess:()=>a});
  await rename.invoke('open-rename',name);await rename.invoke('initial');
  assert.equal((await rename.invoke('assess')).capabilities.calibrationMode,null);
  await assert.rejects(rename.invoke('open-calibration'),/Load and inspect/);assert.deepEqual(commands,[]);
});
test('calibration handoff refuses concurrent work and never retries a refused reload',async()=>{
  const a=eligible(true);let release;
  const {f,commands,warnings}=restoreFixture(loadedReplay(),{assess:()=>new Promise(resolve=>{release=resolve;}),refuse:'load'});
  await f.invoke('open');await f.invoke('initial');
  const pending=f.invoke('assess');await Promise.resolve();await assert.rejects(f.invoke('open-calibration'),/Wait/);release(a);await pending;
  await f.invoke('open-calibration');assert.equal(commands.length,1);assert.equal(warnings.length,1);assert.deepEqual(f.calls.at(-1),['back',origin]);
});

const classifiedRecovery=(version=1,overrides={})=>{
  const common={status:'classified',reason:null,operationId,folderName:'Example',phase:'attempted',outcome:'completed',journalContentSha256:revision,inventorySha256:revision,inspectionRevision:revision,lockRevision:revision};
  return {...common,...(version===1?{sessionId}:version===2?{version:2,kind:'artwork_publication',sessionId,outputLocation:'destination',outputDirectoryIdentity:'1:2:3'}:{version:3,kind:'identity_establishment',recordingFilename:name,proposedSessionId:sessionId,establishedSessionId:sessionId}),...overrides};
};
test('recovery uses only the accepted classified V1/V2/V3 evidence and exact confirmed disposition',async()=>{
  for(const inspection of [classifiedRecovery(),classifiedRecovery(2),classifiedRecovery(2,{outcome:'not_published',outputLocation:'stage'}),classifiedRecovery(3),classifiedRecovery(3,{outcome:'not_created',establishedSessionId:null})]){
    let allow=false;const kind=inspection.version===3?'recover_identity':inspection.version===2?'recover_artwork':'recover';
    const f=fixture({status:null,root:inspection,confirm:opts=>{assert.match(opts.detail,/previous owner has stopped/);return allow;},execute:(req,read)=>{
      assert.equal(req.kind,kind);assert.deepEqual(req.inspection,inspection);
      const evidence=read();assert.equal(evidence.method,'single_user_authorized');assert.equal(evidence.recovery.operationId,operationId);assert.equal(evidence.recovery.inspectionRevision,revision);
      if(kind==='recover_artwork'){assert.equal(req.disposition,inspection.outputLocation==='stage'?'retain_unpublished':null);assert.equal(evidence.recovery.artworkDisposition,req.disposition);}
      if(kind==='recover_identity')assert.deepEqual(evidence.recovery.identityOutcome,{proposedSessionId:sessionId,establishedSessionId:inspection.establishedSessionId,outcome:inspection.outcome});
      f.backend.state.phase='stopping';assert.deepEqual(read(),evidence);f.backend.state.phase='running';
      const {folderName,outcome}=inspection;
      return {kind,result:{operationId,folderName,outcome,historySha256:revision,...(kind==='recover_identity'?{recordingFilename:name,proposedSessionId:sessionId,establishedSessionId:inspection.establishedSessionId}:{sessionId})}};
    }});
    await f.invoke('open');const init=await f.invoke('initial');assert.equal(init.root.recoveryKind,kind);assert.equal('inspectionRevision' in init.root,false);
    await assert.rejects(f.invoke('recover',inspection),/Invalid/);
    assert.deepEqual(await f.invoke('recover'),{status:'cancelled'});assert.equal(f.calls.filter(c=>c[0]==='execute').length,0);
    allow=true;const r=await f.invoke('recover');assert.equal(r.status,'completed');assert.equal(r.root.status,'idle');assert.equal(r.selection.name,name);
    await assert.rejects(f.invoke('recover'),/classified/);await f.invoke('assess');
  }
});
test('unresolved or malformed classification cannot recover; uncertain result cannot retry',async()=>{
  for(const root of [{status:'unresolved',reason:'orphan',operationId},classifiedRecovery(3,{establishedSessionId:null}),classifiedRecovery(2,{outputLocation:'absent'}),classifiedRecovery(1,{inspectionRevision:'bad'})]){
    const f=fixture({root,status:null,confirm:()=>true});await f.invoke('open');assert.equal((await f.invoke('initial')).root.recoveryKind,null);await assert.rejects(f.invoke('recover'),/classified/);
  }
  const f=fixture({root:classifiedRecovery(),status:null,confirm:()=>true,execute:()=>{throw Error('outcome uncertain');}});
  await f.invoke('open');await f.invoke('initial');assert.equal((await f.invoke('recover')).status,'unverified');await assert.rejects(f.invoke('recover'),/classified/);await assert.rejects(f.invoke('assess'),/resolve pending/);
  assert.equal(f.calls.filter(c=>c[0]==='execute').length,1);
});
test('repair history presentation is read-only and never forwards raw archive fields',()=>{
  const a=eligible(true);const row={status:'verified',operationId,kind:'rename',outcome:'completed',recordedUtc:'2026-12-04T00:00:00.000Z',detail:'Old → New',rawPath:'K:\\private'};
  const summary=assessmentSummary({...a,repairHistory:{status:'available',reason:null,entries:[row]}});
  assert.deepEqual(summary.repairHistory.entries,[{status:row.status,operationId,kind:row.kind,outcome:row.outcome,recordedUtc:row.recordedUtc,detail:row.detail}]);
  assert.equal(assessmentSummary({...a,repairHistory:{status:'available',entries:[{...row,operationId:'../bad'}]}}).repairHistory.status,'refused');
});

test('V4 publication confirms exact current placement and archive preference; refuses invalid selections and private paths',async()=>{
  const other='StageS3-2001-01-01T02-00-00-000Z-aa0002.jsonl',draftId='22222222-2222-4222-8222-222222222222',reconstructionId='33333333-3333-4333-8333-333333333333';
  const operationId='44444444-4444-4444-8444-444444444444',decks=['A','B','C','D'].map(deck=>({deck,title:null,artist:null,loaded:false,faderPosition:null}));
  const make=(name,folderName)=>({name,folderName,durationNs:'1000000000',completion:'finished',startUtc:null,startUtcNs:null,startTrackSampleNs:'0',startTracks:decks,endTracks:decks,anchorOffsetNs:null,anchorReason:'recording_start_utc_unavailable',calibrationOffsetNs:null,calibrationReason:'missing'});
  const selection={owner:name,audio:'Mix.wav',segments:[name,other]},request={draftId,destinationName:'Composite',archiveOriginals:true,positions:[{name,startNs:'0'},{name:other,startNs:'1000000000'}]};
  let allowed=false,executions=0;
  const f=fixture({confirm:opts=>{assert.match(opts.detail,/Archive eligible selected/);assert.match(opts.detail,/1\.000000000 s/);return allowed;},execute:(req,read)=>{
    ++executions;assert.deepEqual(req,{kind:'publish_reconstruction',...request});assert.deepEqual(read().reconstructionOperation.request,req);
    assert.equal(read().recovery,null);return {kind:req.kind,result:{operationId,reconstructionId,archiveOriginals:true,directory:'K:\\Fixture Media\\Recordings\\Composite',archived:['Example'],remainingActive:['Other'],warnings:['Other: refused']}};
  }});
  f.backend.reconstructionPreview=async()=>({status:'available',owner:name,audio:'Mix.wav',kind:'wav',sampleRate:44100,sampleFrames:88200,channels:2,durationNs:'2000000000',framesPerBin:88200,peaks:[0,0],segments:[make(name,'Example'),make(other,'Other')],draftId,auditionPath:null,auditionReason:'Fixture'});
  await assert.rejects(f.invoke('publish-reconstruction',request),/Untrusted/);await f.invoke('open');await f.invoke('initial');
  await assert.rejects(f.invoke('publish-reconstruction',request),/stale/);await f.invoke('reconstruction-preview',selection);
  for(const bad of [{...request,root:'K:\\'}, {...request,destinationName:'Archive'}, {...request,positions:[request.positions[0]]}, {...request,positions:[request.positions[0],{name:other,startNs:'1'}]}, {...request,positions:[request.positions[0],{name:'../bad',startNs:'1000000000'}]}])await assert.rejects(f.invoke('publish-reconstruction',bad));
  assert.equal((await f.invoke('publish-reconstruction',request)).status,'cancelled');assert.equal(executions,0);
  allowed=true;const result=await f.invoke('publish-reconstruction',request);assert.equal(result.status,'completed');assert.equal(result.reconstructionId,reconstructionId);assert.deepEqual(result.archived,['Example']);assert.deepEqual(result.remainingActive,['Other']);assert.equal('directory' in result,false);assert.equal(executions,1);
  await assert.rejects(f.invoke('publish-reconstruction',request),/stale/);
});

test('V4 archive restoration requires a current listed identity; verified collision does not block replay',async()=>{
  const recording={folderName:'Example',name,bytes:123,sessionId:null};let refused=true,executions=0;
  const f=fixture({confirm:()=>true,execute:(req,read)=>{executions++;assert.deepEqual(req,{kind:'restore_archived_recording',recording});assert.deepEqual(read().reconstructionOperation.request,req);return {kind:req.kind,result:refused?{status:'refused',reason:'archive_destination_exists'}:{operationId:'44444444-4444-4444-8444-444444444444',folderName:recording.folderName,name,outcome:'completed',warnings:[]}};}});
  f.backend.archivedRecordings=async()=>({status:'available',entries:[{...recording,fullPath:'private'}]});
  await f.invoke('open');await f.invoke('initial');await assert.rejects(f.invoke('restore-archived-recording','Example'),/Refresh/);
  assert.deepEqual(await f.invoke('archived-recordings'),{status:'available',entries:[recording]});await assert.rejects(f.invoke('restore-archived-recording','../Other'),/Refresh/);
  const collision=await f.invoke('restore-archived-recording','Example');assert.equal(collision.status,'refused');assert.equal(collision.root.status,'idle');
  await assert.rejects(f.invoke('restore-archived-recording','Example'),/Refresh/);refused=false;await f.invoke('archived-recordings');assert.equal((await f.invoke('restore-archived-recording','Example')).outcome,'completed');assert.equal(executions,2);
});

test('V4 recovery uses exact backend inspection; retaining staging remains blocked, explicit discard settles',async()=>{
  const operationId='44444444-4444-4444-8444-444444444444',inspection={status:'classified',version:4,operationId,kind:'reconstruction_publication',journalRevision:'a'.repeat(64),lockRevision:'b'.repeat(64),terminal:false,stagePresent:true,steps:[{index:0,kind:'publish',source:'.s3-reconstruction-stage-'+operationId,destination:'Composite',outcome:'not_attempted'}]};
  let discard=false;const f=fixture({status:null,root:inspection,confirm:()=>true,execute:(req,read)=>{assert.deepEqual(req,{kind:'recover_reconstruction',inspection,discardStage:discard});assert.deepEqual(read().reconstructionOperation.request,req);return {kind:req.kind,result:{operationId,status:discard?'settled':'stage_retained',steps:inspection.steps}};}});
  await f.invoke('open');const init=await f.invoke('initial');assert.equal(init.root.recoveryKind,'recover_reconstruction');assert.equal(init.root.stagePresent,true);
  await assert.rejects(f.invoke('recover'),/classified/);await assert.rejects(f.invoke('recover-reconstruction',inspection),/Fresh V4/);
  assert.equal((await f.invoke('recover-reconstruction',false)).status,'retained');assert.equal((await f.invoke('initial')).root.status,'classified');
  discard=true;const result=await f.invoke('recover-reconstruction',true);assert.equal(result.status,'completed');assert.equal(result.root.status,'idle');
});
