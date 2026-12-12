'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {installManagementIpc,PAGE_URL}=require('./controller.cjs');
const name='StageS3-2026-01-01T00-00-00-000Z-abcdef.jsonl',origin='http://127.0.0.1:3768',root='K:\\Fixture Media\\Recordings';
const id='11111111-1111-4111-8111-111111111111',segment='22222222-2222-4222-8222-222222222222',other='33333333-3333-4333-8333-333333333333';
const hash='a'.repeat(64),correction='b'.repeat(64),digest='c'.repeat(64),identity={filename:name,bytes:123,sha256:hash,sessionId:null};
const scope={reconstructionId:id,segmentId:segment,manifestSha256:hash};
function fixture({reconstructed=false,allow=true,inspection={status:'idle',reason:null}}={}){
  const handlers=new Map(),calls=[],view=new EventEmitter(),child={};let url=origin+'/';
  view.isDestroyed=()=>false;view.webContents={mainFrame:{url},getURL:()=>url};const nav=v=>{url=v;view.webContents.mainFrame={url:v};};
  view.loadFile=async()=>nav(PAGE_URL);view.loadURL=async v=>nav(new URL(v).href);
  const backend={child,state:{phase:'running',mode:'offline',url:origin},inspectManagement:async()=>inspection,
    trackRecoverySegments:async reconstructionId=>{assert.equal(reconstructionId,id);return {status:'available',entries:[{filename:name,scope},{filename:name,scope:{...scope,segmentId:other}}]};},
    previewTrackRecovery:async selection=>({status:'ready',selection,identity,revision:{revision:0,sha256:null},detectorVersion:'R10-detector-2',findings:[{id:correction,type:'missing_transition',status:'qualified',reason:'corroborated_load',deck:'A',title:'Track',artist:'Artist',effectiveNs:'1000000000',evidenceCount:6,accepted:false,active:false}],prematureComplete:0,history:[],timingAuthorized:false,privatePath:'not exposed'}),
    executeManagement:async (request,readEvidence)=>{const e=readEvidence();assert.equal(e.root,root);assert.deepEqual(e.trackRecoveryOperation.request,request);calls.push(request);
      if(request.kind==='recover_track_recovery')return {kind:request.kind,result:{operationId:request.inspection.operationId,outcome:request.inspection.outcome}};
      return {kind:request.kind,result:{status:'completed',operationId:id,identity:request.identity,revision:1,sha256:digest,active:1,...(request.scope?{scope:request.scope}:{})}};}};
  installManagementIpc({ipcMain:{handle:(k,f)=>handlers.set(k,f)},backend,getDashboard:()=>view,getRecordingRoot:()=>root,
    fetchStatus:async()=>({loaded:true,filename:reconstructed?'Reconstruction':name,...(reconstructed?{reconstruction:{reconstructionId:id,activeSegmentId:other}}:{})}),confirmOperation:async()=>allow});
  const invoke=(k,...args)=>handlers.get('recording-management:'+k)({sender:view.webContents,senderFrame:view.webContents.mainFrame},...args);
  return {invoke,backend,calls};
}
test('direct navigation, trusted review projection and selected application',async()=>{
  const f=fixture();await assert.rejects(f.invoke('track-recovery-targets'),/Untrusted/);await f.invoke('open-track-recovery');assert.equal((await f.invoke('initial')).trackRecoveryMode,true);
  const targets=await f.invoke('track-recovery-targets');assert.equal(targets.entries.length,1);await assert.rejects(f.invoke('preview-track-recovery','../foreign'),/current/);
  const p=await f.invoke('preview-track-recovery',0);assert.equal(p.status,'ready');assert.equal('identity' in p,false);assert.equal('privatePath' in p,false);
  await assert.rejects(f.invoke('change-track-recovery',{action:'apply',correctionIds:['d'.repeat(64)]}),/eligible/);
  await assert.rejects(f.invoke('change-track-recovery',{action:'apply',correctionIds:[correction],root:'foreign'}),/Invalid/);
  const result=await f.invoke('change-track-recovery',{action:'apply',correctionIds:[correction]});assert.equal(result.status,'completed');assert.equal(result.revision,1);
  assert.deepEqual(f.calls[0],{kind:'change_track_recovery',identity,expected:{revision:0,sha256:null},change:{action:'apply',correctionIds:[correction]}});
  await assert.rejects(f.invoke('change-track-recovery',{action:'apply',correctionIds:[correction]}),/Fresh/);await f.invoke('back');
});
test('reconstruction segment selection binds the copied scope, native cancellation never dispatches',async()=>{
  const f=fixture({reconstructed:true});await f.invoke('open-track-recovery');await f.invoke('initial');const targets=await f.invoke('track-recovery-targets');assert.equal(targets.selectedIndex,1);
  await f.invoke('preview-track-recovery',1);await f.invoke('change-track-recovery',{action:'apply',correctionIds:[correction]});assert.deepEqual(f.calls[0].scope,{...scope,segmentId:other});
  const cancelled=fixture({allow:false});await cancelled.invoke('open-track-recovery');await cancelled.invoke('initial');await cancelled.invoke('track-recovery-targets');await cancelled.invoke('preview-track-recovery',0);
  assert.equal((await cancelled.invoke('change-track-recovery',{action:'apply',correctionIds:[correction]})).status,'cancelled');assert.equal(cancelled.calls.length,0);
});
test('interrupted Track Recovery uses explicit cleanup-only request',async()=>{
  const inspection={status:'classified',version:'track_recovery_v1',kind:'track_recovery_replacement',reason:null,operationId:id,recordingIdentity:identity,outcome:'previous_valid',lockRevision:hash,stagePresent:true,inspectionRevision:digest,scope};
  const f=fixture({inspection});await f.invoke('open');const init=await f.invoke('initial');assert.equal(init.root.recoveryKind,'recover_track_recovery');assert.equal('inspectionRevision' in init.root,false);
  const result=await f.invoke('recover');assert.equal(result.status,'completed');assert.equal(result.root.status,'idle');assert.deepEqual(f.calls,[{kind:'recover_track_recovery',inspection}]);
});
