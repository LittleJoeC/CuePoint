'use strict';
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const TAG='S3_MANAGEMENT_IPC_V1';
const name=v=>typeof v==='string'&&v.length>0&&v.length<=255&&!/[\x00-\x1f\x7f]/.test(v);
const id=v=>typeof v==='string'&&v.length===36&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
const revision=v=>typeof v==='string'&&v.length===64&&/^[a-f0-9]{64}$/.test(v);
const indeterminatePhases=new Set(['probe_audio','validate_telemetry','analyse_evidence','finalize_calibration','validate_legacy','drain_replay','inspect_root','verify_root','verify_recording','load_artwork_libraries','verify_artwork_candidates','prepare_artwork','stage_artwork','verify_staged_artwork','publish_artwork','archive_history','prepare_identity','create_identity','prepare_rename','move_recording','verify_recording_move','recover_operation','verify_catalog','prepare_reconstruction','publish_reconstruction','archive_originals','settle_reconstruction','restore_archived_recording']);
const progressUnits=new Map([['hash_audio','bytes'],['scan_telemetry','bytes'],['decode_audio','frames'],['index_wav','frames'],['match_artwork','tracks'],['write_artwork','files']]);
function progressSummary(v){
  if(!v||typeof v!=='object')return null;
  const {phase,unit,completed,total,sampleRate}=v;
  if(indeterminatePhases.has(phase))return unit===null&&completed===0&&total===null&&sampleRate===null?{phase,unit,completed,total,sampleRate}:null;
  if(!progressUnits.has(phase)||progressUnits.get(phase)!==unit||!Number.isSafeInteger(completed)||!Number.isSafeInteger(total)||total<=0||completed<0||completed>total)return null;
  if(unit==='frames'?(!Number.isSafeInteger(sampleRate)||sampleRate<=0):sampleRate!==null)return null;
  return {phase,unit,completed,total,sampleRate};
}
function repairResponse(a,r){
  if(r.status==='refused')return typeof r.reason==='string';
  if(a.kind==='assess_repair')return r.status==='assessed'&&revision(r.assessmentRevision)&&r.mutationAuthorized===false&&r.timingAuthorized===false&&
    (Object.hasOwn(a.request.selector,'name')?r.recordingFilename===a.request.selector.name:r.sessionId===a.request.selector.sessionId);
  if(a.kind==='preview_artwork')return r.status==='previewed'&&revision(r.previewRevision)&&r.assessmentRevision===a.request.assessmentRevision&&
    r.mutationAuthorized===false&&r.timingAuthorized===false;
  return false;
}
// Internal supervisor API. readEvidence must be a trusted main-process
// provider, never data or a callback supplied by a renderer. No proof is
// fabricated here. An accepted confirmation is scoped to one request.
class DashboardManagementChannel {
  #child;#root;#pending=null;#closed=false;
  constructor(child,root){
    this.#child=child;this.#root=root;
    child.on('message',m=>this.#receive(m));
    child.once('disconnect',()=>{this.#closed=true;if(this.#pending)this.#pending.denied=true;});
    const ended=()=>{
      this.#closed=true;const a=this.#pending;this.#pending=null;
      if(a)a.reject(Error('Management child exited without a verified response; inspect recovery evidence.'));
    };
    child.once('exit',()=>{if(this.#closed)ended();});child.once('close',ended);
  }
  #send(m,onError){
    try{assert.ok(!this.#closed&&this.#child.connected&&typeof this.#child.send==='function','Management IPC unavailable.');
      this.#child.send({tag:TAG,...m},error=>{if(error)onError(error);});
    }catch(error){onError(error);}
  }
  #evidence(a){
    assert.ok(this.#pending===a&&!a.denied&&!this.#closed&&this.#child.connected,'Management authority unavailable.');
    const e=structuredClone(a.readEvidence());
    assert.ok(e&&e.root===this.#root,'Management recording-root authorization is not established.');
    assert.ok(this.#pending===a&&!a.denied&&!this.#closed,'Management authority revoked.');
    return e;
  }
  #receive(m){
    const a=this.#pending;
    if(!a||!m||m.tag!==TAG||m.id!==a.id)return;
    if(m.kind==='progress'){
      const value=progressSummary(m.progress);
      if(value&&!a.denied&&!this.#closed)a.progress=value;
      return;
    }
    if(m.kind==='guard'){
      let ok=false;
      try{
        assert.ok(a.kind==='execute'&&Number.isSafeInteger(m.sequence)&&m.sequence===a.sequence+1,'Management guard sequence invalid.');
        a.sequence=m.sequence;
        assert.deepEqual(this.#evidence(a),a.evidence,'Exclusive access conditions changed.');ok=true;
      }catch{a.denied=true;}
      this.#send({kind:'guard_reply',id:a.id,sequence:m.sequence,ok},()=>{a.denied=true;this.#closed=true;});
      return;
    }
    if(m.kind!=='done'&&m.kind!=='failed')return;
    this.#pending=null;
    if(m.kind==='failed'||a.denied)a.reject(Error(typeof m.reason==='string'?m.reason.slice(0,2048):'Management authority refused; inspect evidence.'));
    else if(!m.result||typeof m.result!=='object'||(a.kind==='execute'&&m.result.kind!==a.request.kind)||
      (a.kind==='inspect'&&!['idle','classified','unresolved'].includes(m.result.status))||
      (a.kind==='archived_recordings'&&!(m.result.status==='refused'&&typeof m.result.reason==='string'||m.result.status==='available'&&Array.isArray(m.result.entries)))||
      (a.kind==='track_recovery_segments'&&!(m.result.status==='refused'&&typeof m.result.reason==='string'||m.result.status==='available'&&Array.isArray(m.result.entries)&&m.result.entries.length<=32&&m.result.entries.every(e=>e.scope?.reconstructionId===a.request.reconstructionId)))||
      (a.kind==='preview_track_recovery'&&!(m.result.status==='refused'&&typeof m.result.reason==='string'||m.result.status==='ready'&&m.result.identity?.filename===a.request.filename&&m.result.timingAuthorized===false&&Array.isArray(m.result.findings)&&m.result.findings.length<=1024))||
      (a.kind==='close_reconstruction_audition'&&m.result.status!=='closed')||
      (a.kind==='open_individual_calibration'&&!(m.result.draftId===a.request.draftId&&(m.result.status==='opened'&&m.result.name===a.request.name&&Number.isSafeInteger(m.result.sessionToken)&&m.result.sessionToken>0||m.result.status==='refused'&&typeof m.result.reason==='string')))||
      (a.kind==='finish_individual_calibration'&&!(m.result.status==='returned'&&m.result.draftId===a.request.draftId&&typeof m.result.draftAvailable==='boolean'))||
      (a.kind==='apply_reconstruction_calibrations'&&!(m.result.draftId===a.request.draftId&&(m.result.status==='refused'&&typeof m.result.reason==='string'||m.result.status==='ready'&&Array.isArray(m.result.positions))))||
      (a.kind==='reconstruction_sources'&&!(m.result.status==='refused'&&typeof m.result.reason==='string'||m.result.status==='available'&&Array.isArray(m.result.recordings)&&
        (a.request.owner===null?m.result.audio===null:m.result.audio?.owner===a.request.owner)))||
      (a.kind==='reconstruction_preview'&&!(m.result.status==='refused'&&typeof m.result.reason==='string'||m.result.status==='available'&&
        m.result.owner===a.request.owner&&m.result.audio===a.request.audio&&Array.isArray(m.result.segments)&&m.result.segments.length===a.request.segments.length&&m.result.segments.every((s,i)=>s.name===a.request.segments[i])))||
      (['assess_repair','preview_artwork'].includes(a.kind)&&!repairResponse(a,m.result)))a.reject(Error('Management response unverified.'));
    else a.resolve(m.result);
  }
  #start(kind,request,readEvidence){
    assert.ok(!this.#closed&&this.#child.connected&&typeof this.#child.send==='function','Management IPC unavailable.');
    assert.equal(this.#pending,null,'Management command already active.');
    return new Promise((resolve,reject)=>{
      const a={id:randomUUID(),kind,request,readEvidence,evidence:null,sequence:0,denied:false,progress:null,resolve,reject};
      this.#pending=a;
      try{if(kind==='execute')a.evidence=this.#evidence(a);}
      catch(error){this.#pending=null;reject(error);return;}
      const payload=kind==='inspect'?{kind,id:a.id}:kind==='execute'?{kind,id:a.id,request:a.request,evidence:a.evidence}:
        {kind,id:a.id,request:a.request};
      this.#send(payload,()=>{
        // Send failure is not proof that the child never accepted a mutation.
        // Stay occupied until its response or actual process exit. No retry.
        a.denied=true;this.#closed=true;
      });
    });
  }
  inspect(){return this.#start('inspect',null,null);}
  assessRepair(selector,choice){
    assert.ok(selector&&typeof selector==='object'&&!Array.isArray(selector)&&Object.keys(selector).length===1&&
      (Object.hasOwn(selector,'name')&&name(selector.name)||Object.hasOwn(selector,'sessionId')&&id(selector.sessionId)),'Repair selector invalid.');
    assert.ok(choice===undefined||name(choice),'Repair audio choice invalid.');
    return this.#start('assess_repair',{selector:structuredClone(selector),...(choice===undefined?{}:{choice})},null);
  }
  previewArtworkRepair(assessmentRevision){
    assert.ok(revision(assessmentRevision),'Repair assessment revision invalid.');
    return this.#start('preview_artwork',{assessmentRevision},null);
  }
  reconstructionSources(owner){
    assert.ok(owner===null||name(owner)&&/^StageS3-[A-Za-z0-9._-]+\.jsonl$/i.test(owner),'Reconstruction source selector invalid.');
    return this.#start('reconstruction_sources',{owner},null);
  }
  reconstructionPreview(request){
    const selector=v=>name(v)&&/^StageS3-[A-Za-z0-9._-]+\.jsonl$/.test(v);
    assert.ok(request&&typeof request==='object'&&!Array.isArray(request)&&Object.keys(request).sort().join(',')==='audio,owner,segments'&&
      selector(request.owner)&&name(request.audio)&&/^.+\.(wav|flac)$/i.test(request.audio)&&!/[\\/:]/.test(request.audio)&&
      Array.isArray(request.segments)&&request.segments.length>=2&&request.segments.length<=32&&request.segments.every(selector)&&new Set(request.segments).size===request.segments.length,'Reconstruction preview selection invalid.');
    return this.#start('reconstruction_preview',structuredClone(request),null);
  }
  closeReconstructionAudition(){return this.#start('close_reconstruction_audition',null,null);}
  openIndividualCalibration(draftId,name,startNs){
    assert.ok(id(draftId)&&typeof name==='string'&&/^StageS3-[A-Za-z0-9._-]+\.jsonl$/i.test(name)&&name.length<=255&&(startNs===null||typeof startNs==='string'&&/^(0|-?[1-9]\d{0,13})$/.test(startNs)),'Individual calibration selector invalid.');
    return this.#start('open_individual_calibration',{draftId,name,startNs},null);
  }
  finishIndividualCalibration(draftId,sessionToken,revision){
    const positive=v=>Number.isSafeInteger(v)&&v>0;assert.ok(id(draftId)&&positive(sessionToken)&&(revision===null||positive(revision)),'Individual calibration return invalid.');
    return this.#start('finish_individual_calibration',{draftId,sessionToken,revision},null);
  }
  applyReconstructionCalibrations(draftId){
    assert.ok(typeof draftId==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(draftId),'Reconstruction draft ID invalid.');
    return this.#start('apply_reconstruction_calibrations',{draftId},null);
  }
  archivedRecordings(){return this.#start('archived_recordings',null,null);}
  trackRecoverySegments(reconstructionId){assert.ok(id(reconstructionId));return this.#start('track_recovery_segments',{reconstructionId},null);}
  previewTrackRecovery(selection){assert.ok(selection&&name(selection.filename));return this.#start('preview_track_recovery',structuredClone(selection),null);}
  execute(request,readEvidence){
    assert.ok(request&&['rename','recover','recover_artwork','publish_artwork','establish_identity','recover_identity','publish_reconstruction','restore_archived_recording','recover_reconstruction','change_track_recovery','recover_track_recovery'].includes(request.kind)&&typeof readEvidence==='function','Trusted management request and evidence reader required.');
    return this.#start('execute',structuredClone(request),readEvidence);
  }
  progress(){const a=this.#pending;return a&&!a.denied&&!this.#closed&&a.progress?{...a.progress}:null;}
  revoke(){if(this.#pending)this.#pending.denied=true;}
}
module.exports={DashboardManagementChannel};
