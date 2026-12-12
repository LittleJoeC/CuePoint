'use strict';
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {isDeepStrictEqual}=require('node:util');
const {pathToFileURL}=require('node:url');
const {validSelector}=require('./playback-history.cjs');
const PAGE=path.join(__dirname,'index.html');
const PAGE_URL=pathToFileURL(PAGE).href;
const PREFIX='recording-management:';
const basename=v=>typeof v==='string'&&v.length>0&&v.length<=255&&!/[\\/:\x00-\x1f\x7f]/.test(v)&&v!=='.'&&v!=='..';
const text=v=>typeof v==='string'?v:null;
const reconstructionSelector=v=>basename(v)&&/^StageS3-[A-Za-z0-9._-]+\.jsonl$/i.test(v);
function reconstructionPreviewRequest(r){
  if(!r||typeof r!=='object'||Array.isArray(r)||Object.keys(r).sort().join(',')!=='audio,owner,segments'||
    !reconstructionSelector(r.owner)||!basename(r.audio)||!/^.+\.(wav|flac)$/i.test(r.audio)||!Array.isArray(r.segments)||r.segments.length<2||r.segments.length>32||
    !r.segments.every(reconstructionSelector)||new Set(r.segments).size!==r.segments.length)throw Error('Invalid reconstruction preview selection.');
  return {owner:r.owner,audio:r.audio,segments:[...r.segments]};
}
function reconstructionPreviewSummary(r,request,origin){
  if(r?.status==='refused'&&typeof r.reason==='string')return {status:'refused',reason:r.reason.slice(0,256)};
  const int=(v,max)=>Number.isSafeInteger(v)&&v>0&&v<=max;
  const ns=(v,signed=false)=>typeof v==='string'&&(signed?/^(0|-?[1-9]\d{0,13})$/:/^(0|[1-9]\d{0,13})$/).test(v)&&BigInt(v)>= (signed?-21600000000000n:0n)&&BigInt(v)<=21600000000000n;
  if(r?.status!=='available'||r.owner!==request.owner||r.audio!==request.audio||!['wav','flac'].includes(r.kind)||!r.audio.toLowerCase().endsWith('.'+r.kind)||
    !int(r.sampleRate,192000)||!int(r.sampleFrames,192000*21600)||!int(r.channels,2)||!ns(r.durationNs)||BigInt(r.durationNs)<=0n||
    BigInt(r.durationNs)!==BigInt(r.sampleFrames)*1000000000n/BigInt(r.sampleRate)||!int(r.framesPerBin,Number.MAX_SAFE_INTEGER)||
    !Array.isArray(r.peaks)||r.peaks.length!==Math.ceil(r.sampleFrames/r.framesPerBin)*2||r.peaks.length>65536||
    !r.peaks.every((v,i)=>typeof v==='number'&&Number.isFinite(v)&&v>=-1.000001&&v<=1.000001&&(i%2===0||r.peaks[i-1]<=v))||
    !Array.isArray(r.segments)||r.segments.length!==request.segments.length)throw Error('Unverified reconstruction preview.');
  const trackText=v=>v===null||typeof v==='string'&&v.length<=4096;
  const tracks=v=>{
    if(!Array.isArray(v)||v.length!==4)throw Error('Unverified reconstruction track boundaries.');
    return v.map((d,i)=>{
      if(d?.deck!==['A','B','C','D'][i]||!trackText(d.title)||!trackText(d.artist)||typeof d.loaded!=='boolean'||!(d.faderPosition===null||Number.isFinite(d.faderPosition)))throw Error('Unverified reconstruction deck.');
      return {deck:d.deck,title:d.title,artist:d.artist,loaded:d.loaded,faderPosition:d.faderPosition};
    });
  };
  const segments=r.segments.map((s,i)=>{
    if(s?.name!==request.segments[i]||!(s.folderName===null||basename(s.folderName))||!ns(s.durationNs)||BigInt(s.durationNs)<=0n||!['finished','interrupted'].includes(s.completion)||
      !ns(s.startTrackSampleNs)||BigInt(s.startTrackSampleNs)>BigInt(s.durationNs)||typeof s.anchorReason!=='string'||s.anchorReason.length>128||
      !(s.anchorOffsetNs===null||ns(s.anchorOffsetNs,true))||!(s.startUtc===null&&s.startUtcNs===null||typeof s.startUtc==='string'&&typeof s.startUtcNs==='string'&&/^\d{1,20}$/.test(s.startUtcNs)&&
      Number.isSafeInteger(Date.parse(s.startUtc))&&new Date(Date.parse(s.startUtc)).toISOString()===s.startUtc&&BigInt(Date.parse(s.startUtc))*1000000n===BigInt(s.startUtcNs))||
      (s.anchorOffsetNs!==null&&(s.startUtcNs===null||s.anchorReason!=='validated_zero_drift'))||
      !(s.calibrationOffsetNs===null||ns(s.calibrationOffsetNs,true))||typeof s.calibrationReason!=='string'||s.calibrationReason.length>128||
      (s.calibrationOffsetNs!==null)!==(s.calibrationReason==='validated_zero_drift')||
      s.anchorOffsetNs!==(s.startUtcNs===null?null:s.calibrationOffsetNs))throw Error('Unverified reconstruction segment.');
    return {name:s.name,folderName:s.folderName,durationNs:s.durationNs,completion:s.completion,startUtc:s.startUtc,startUtcNs:s.startUtcNs,
      startTrackSampleNs:s.startTrackSampleNs,startTracks:tracks(s.startTracks),endTracks:tracks(s.endTracks),anchorOffsetNs:s.anchorOffsetNs,anchorReason:s.anchorReason,
      calibrationOffsetNs:s.calibrationOffsetNs,calibrationReason:s.calibrationReason};
  });
  if(!(r.draftId===null||uuid(r.draftId)))throw Error('Unverified reconstruction draft ID.');
  const path=r.auditionPath;
  if(!(path===null&&typeof r.auditionReason==='string'&&r.auditionReason.length<=256||typeof path==='string'&&
    /^\/api\/reconstruction\/audition\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(path)&&r.auditionReason===null))throw Error('Unverified reconstruction audition response.');
  if(new URL(origin).origin!=='http://127.0.0.1:3768')throw Error('Unverified reconstruction audition origin.');
  return {status:'available',owner:r.owner,audio:r.audio,kind:r.kind,sampleRate:r.sampleRate,sampleFrames:r.sampleFrames,channels:r.channels,durationNs:r.durationNs,
    framesPerBin:r.framesPerBin,peaks:[...r.peaks],segments,draftId:r.draftId,auditionUrl:path===null?null:new URL(path,origin).href,auditionReason:r.auditionReason};
}
function reconstructionCalibrationReceipt(result,draft){
  if(result?.draftId!==draft.draftId)throw Error('Unverified reconstruction calibration receipt.');
  if(result.status==='refused'&&typeof result.reason==='string')return {status:'refused',draftId:draft.draftId,reason:result.reason.slice(0,256)};
  if(result.status!=='ready'||!Array.isArray(result.positions)||result.positions.length!==draft.segments.length)throw Error('Unverified reconstruction calibration receipt.');
  const seen=new Set(),positions=result.positions.map(p=>{
    const segment=draft.segments.find(s=>s.name===p?.name);
    if(!segment||seen.has(p.name)||typeof segment.calibrationOffsetNs!=='string'||typeof p.startNs!=='string'||
      !/^(0|-?[1-9]\d{0,13})$/.test(p.startNs)||BigInt(p.startNs)!==-BigInt(segment.calibrationOffsetNs))throw Error('Unverified reconstruction calibration position.');
    seen.add(p.name);return {name:p.name,startNs:p.startNs};
  });
  return {status:'ready',draftId:draft.draftId,positions};
}
function reconstructionSourceSummary(r,owner){
  if(r?.status==='refused'&&typeof r.reason==='string')return {status:'refused',reason:r.reason};
  if(r?.status!=='available'||!Array.isArray(r.recordings)||!Number.isSafeInteger(r.refusedCount)||r.refusedCount<0)throw Error('Unverified reconstruction catalog.');
  const seen=new Set(),recordings=r.recordings.map(x=>{
    if(!reconstructionSelector(x?.name)||seen.has(x.name)||!(x.folderName===null||basename(x.folderName))||!Number.isSafeInteger(x.bytes)||x.bytes<=0)throw Error('Unverified reconstruction recording.');
    seen.add(x.name);return {name:x.name,folderName:x.folderName,bytes:x.bytes};
  });
  let audio=null;
  if(owner===null){if(r.audio!==null)throw Error('Unexpected reconstruction audio candidates.');}
  else{
    const a=r.audio;
    if(a?.owner!==owner||!['available','missing','ambiguous','refused','unsupported'].includes(a.status)||!Array.isArray(a.candidates)||
      !(a.reason===null||typeof a.reason==='string')||a.status==='refused'&&a.candidates.length)throw Error('Unverified reconstruction audio candidates.');
    const files=new Set(),candidates=a.candidates.map(x=>{
      if(!basename(x?.filename)||files.has(x.filename)||!['wav','flac'].includes(x.formatHint)||!x.filename.toLowerCase().endsWith('.'+x.formatHint)||!Number.isSafeInteger(x.bytes)||x.bytes<=0)throw Error('Unverified reconstruction audio candidate.');
      files.add(x.filename);return {filename:x.filename,bytes:x.bytes,formatHint:x.formatHint};
    });
    if(candidates.length&&!recordings.some(x=>x.name===owner&&x.folderName!==null))throw Error('Reconstruction audio owner changed.');
    audio={owner,status:a.status,reason:a.reason,candidates};
  }
  return {status:'available',recordings,refusedCount:r.refusedCount,audio};
}
function snapshotSelection(status){
  if(status?.loaded!==true)return {kind:'none',name:null,audioChoice:null};
  if(status.reconstruction)return {kind:'reconstruction',name:text(status.filename),audioChoice:null};
  if(!basename(status.filename)||!/\.jsonl$/i.test(status.filename))return {kind:'none',name:null,audioChoice:null};
  const a=status.versionedAudio?.audio;
  return {kind:'recording',name:status.filename,audioChoice:a?.status==='delivery_ready'&&basename(a.filename)&&/\.(wav|flac)$/i.test(a.filename)?a.filename:null};
}
// Only classify a backend-owned inspection; never accept renderer evidence.
function recoveryRequest(i){
  if(i?.status==='classified'&&i.version==='track_recovery_v1'&&i.kind==='track_recovery_replacement'&&i.reason===null&&uuid(i.operationId)&&revision(i.inspectionRevision)&&
    (revision(i.lockRevision)||i.lockRevision===null&&!i.stagePresent)&&typeof i.stagePresent==='boolean'&&
    ['completed','previous_valid','initial_not_created'].includes(i.outcome)&&trackRecoveryIdentity(i.recordingIdentity)&&
    (i.scope===undefined||trackRecoveryScope(i.scope)))return {kind:'recover_track_recovery',inspection:structuredClone(i)};
  if(i?.status==='classified'&&i.version===4&&uuid(i.operationId)&&revision(i.journalRevision)&&
    (revision(i.lockRevision)||i.lockRevision===null&&i.terminal===true)&&typeof i.stagePresent==='boolean'&&typeof i.terminal==='boolean'&&
    ['reconstruction_publication','archived_recording_restoration'].includes(i.kind)&&Array.isArray(i.steps)&&i.steps.length>=1&&i.steps.length<=33&&
    i.steps.every(s=>Number.isInteger(s.index)&&s.index>=0&&s.index<=32&&['publish','archive','restore'].includes(s.kind)&&
      typeof s.source==='string'&&s.source.length<=300&&typeof s.destination==='string'&&s.destination.length<=300&&['completed','not_moved','not_attempted'].includes(s.outcome)))
    return {kind:'recover_reconstruction',inspection:structuredClone(i),discardStage:false};
  if(i?.status!=='classified'||i.reason!==null||!uuid(i.operationId)||!folderName(i.folderName)||
    ![i.journalContentSha256,i.inventorySha256,i.inspectionRevision,i.lockRevision].every(revision))return null;
  if(i.version===3&&i.kind==='identity_establishment'&&uuid(i.proposedSessionId)&&basename(i.recordingFilename)&&/\.jsonl$/i.test(i.recordingFilename)&&
    ['prepared','attempted','settled','archived'].includes(i.phase)&&
    ((i.outcome==='completed'&&i.establishedSessionId===i.proposedSessionId)||(['not_attempted','not_created'].includes(i.outcome)&&i.establishedSessionId===null)))
    return {kind:'recover_identity',inspection:structuredClone(i)};
  if(i.version===2&&i.kind==='artwork_publication'&&uuid(i.sessionId)&&['prepared','staged','attempted','settled','archived'].includes(i.phase)){
    const directoryId=typeof i.outputDirectoryIdentity==='string'&&/^(?:0|[1-9]\d{0,39}):(?:0|[1-9]\d{0,39}):(?:0|[1-9]\d{0,39})$/.test(i.outputDirectoryIdentity)&&!/[\r\n]/.test(i.outputDirectoryIdentity);
    const retain=directoryId&&['stage','retained'].includes(i.outputLocation)&&['not_attempted','not_published'].includes(i.outcome);
    if(retain||directoryId&&i.outcome==='completed'&&i.outputLocation==='destination'||i.outcome==='not_attempted'&&i.outputLocation==='absent'&&i.outputDirectoryIdentity===null)
      return {kind:'recover_artwork',inspection:structuredClone(i),disposition:retain?'retain_unpublished':null};
  }
  if(!('version' in i)&&!('kind' in i)&&uuid(i.sessionId)&&['not_attempted','not_moved','completed'].includes(i.outcome)&&
    ['prepared','attempted','settled','archived'].includes(i.phase))return {kind:'recover',inspection:structuredClone(i)};
  return null;
}
function rootSummary(r){
  if(!r||!['idle','classified','unresolved'].includes(r.status))throw Error('Unverified management inspection response.');
  const request=recoveryRequest(r);
  return {status:r.status,...(request?.kind==='recover_reconstruction'?{stagePresent:r.stagePresent,terminal:r.terminal,steps:r.steps.map(({kind,source,destination,outcome})=>({kind,source,destination,outcome}))}:{}),reason:text(r.reason),operationId:text(r.operationId),folderName:text(r.folderName),phase:text(r.phase),outcome:text(r.outcome),
    recoveryKind:request?.kind??null,retainUnpublished:request?.disposition==='retain_unpublished',
    proposedSessionId:request?.kind==='recover_identity'?r.proposedSessionId:null,
    establishedSessionId:request?.kind==='recover_identity'?r.establishedSessionId:null};
}
function repairHistorySummary(value){
  if(!value||!['available','partial','refused','not_applicable'].includes(value.status)||!Array.isArray(value.entries)||value.entries.length>128)
    return {status:'refused',reason:'Repair history unavailable; inspect again with the updated backend.',entries:[]};
  const rows=[];
  for(const r of value.entries){
    if(!r||!['verified','unverified','retained'].includes(r.status)||!uuid(r.operationId))return {status:'refused',reason:'Unverified history response.',entries:[]};
    rows.push({status:r.status,operationId:r.operationId,kind:text(r.kind),outcome:text(r.outcome),recordedUtc:text(r.recordedUtc),detail:text(r.detail)});
  }
  return {status:value.status,reason:text(value.reason),entries:rows};
}
// This is a display-only approximation of the existing saved calibration
// transform, not a new synchronization or publication contract.
function extent(health){
  const t=health?.base?.telemetry,strict=health?.base?.strictTelemetry;
  const ns=v=>typeof v==='string'&&/^(0|-?[1-9]\d*)$/.test(v)?Number(v)/1e9:NaN;
  const start=0,end=ns(t?.durationNs); // Replay normalizes the first event to zero.
  const verified=strict?.status==='available'&&Number.isFinite(start)&&Number.isFinite(end)&&start>=0&&end>=start;
  const audio=health?.audioValidation;
  const duration=['validated_wav','decoded_flac'].includes(audio?.status)?audio.timeline?.durationSeconds:null;
  const audioSeconds=Number.isFinite(duration)&&duration>0?duration:null;
  const result={audioSeconds,telemetrySeconds:verified?end-start:null,completion:verified?strict.completion:null,alignment:'unverified',startSeconds:null,endSeconds:null,coveredSeconds:null};
  const c=health?.calibration?.sync?.calibration;
  if(!verified||audioSeconds===null||health.calibration.status!=='available'||!c)return result;
  const offset=ns(c.offsetNs),rate=1+c.rateCorrectionPpb/1e9;
  if(!Number.isFinite(offset)||!Number.isFinite(rate)||rate<=0)return result;
  const a=(start-offset)/rate,b=(end-offset)/rate;
  const covered=Math.max(0,Math.min(audioSeconds,b)-Math.max(0,a));
  return {...result,alignment:'validated_saved',startSeconds:a,endSeconds:b,coveredSeconds:covered};
}
function assessmentSummary(r){
  if(r?.status==='refused')return {status:'refused',reason:text(r.reason)};
  if(r?.status!=='assessed'||r.mutationAuthorized!==false||r.timingAuthorized!==false||!r.health||!r.findings)throw Error('Unverified repair assessment response.');
  const h=r.health,f=r.findings;
  return {status:'assessed',recordingFilename:r.recordingFilename,folderName:r.folderName,sessionId:r.sessionId,scope:r.scope,
    unresolvedCalibrationOperation:r.unresolvedCalibrationOperation,
    findings:{telemetry:f.telemetry,metadata:f.metadata,artwork:f.artwork,artworkCoverage:f.artworkCoverage,audio:f.audio,calibration:f.calibration},
    audioName:h.audioValidation?.filename??null,audioReason:h.audioValidation?.reason??null,
    calibrationReason:text(h.calibration?.reason),
    candidates:(h.audioSelection?.candidates??[]).filter(c=>basename(c.filename)&&['wav','flac'].includes(c.formatHint)).map(c=>c.filename),
    timeline:extent(h),capabilities:capabilities(r),repairHistory:repairHistorySummary(r.repairHistory)};
}
const revision=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
const trackRecoveryScope=v=>v&&typeof v==='object'&&Object.keys(v).sort().join(',')==='manifestSha256,reconstructionId,segmentId'&&uuid(v.reconstructionId)&&uuid(v.segmentId)&&revision(v.manifestSha256);
const trackRecoveryIdentity=v=>v&&typeof v==='object'&&Object.keys(v).sort().join(',')==='bytes,filename,sessionId,sha256'&&reconstructionSelector(v.filename)&&Number.isSafeInteger(v.bytes)&&v.bytes>0&&v.bytes<=2147483648&&revision(v.sha256)&&(v.sessionId===null||uuid(v.sessionId));
function trackRecoveryReview(raw,target){
  if(raw?.status==='refused'&&typeof raw.reason==='string')return {status:'refused',reason:raw.reason.slice(0,1000)};
  if(raw?.status!=='ready'||raw.timingAuthorized!==false||!isDeepStrictEqual(raw.selection,target)||!trackRecoveryIdentity(raw.identity)||raw.identity.filename!==target.filename||
    !Number.isSafeInteger(raw.revision?.revision)||raw.revision.revision<0||raw.revision.revision>512||(raw.revision.revision===0?raw.revision.sha256!==null:!revision(raw.revision.sha256))||
    !Array.isArray(raw.findings)||raw.findings.length>1024||!Array.isArray(raw.history)||raw.history.length!==raw.revision.revision||
    typeof raw.detectorVersion!=='string'||!Number.isSafeInteger(raw.prematureComplete)||raw.prematureComplete<0)throw Error('Unverified Track Recovery review.');
  const ids=new Set(),validText=v=>v===null||typeof v==='string'&&v.length<=8192;
  const findings=raw.findings.map(f=>{
    if(!revision(f.id)||ids.has(f.id)||!['missing_transition','metadata_completion','startup_identity'].includes(f.type)||!['qualified','ambiguous','insufficient'].includes(f.status)||!['A','B','C','D'].includes(f.deck)||
      !validText(f.title)||!validText(f.artist)||typeof f.reason!=='string'||f.reason.length>256||!Number.isSafeInteger(f.evidenceCount)||f.evidenceCount<1||f.evidenceCount>128||
      !(f.effectiveNs===null||typeof f.effectiveNs==='string'&&/^\d{1,14}$/.test(f.effectiveNs))||typeof f.accepted!=='boolean'||typeof f.active!=='boolean'||(f.active&&!f.accepted)||
      (f.status==='qualified'?f.effectiveNs===null: f.active||f.accepted||f.effectiveNs!==null))throw Error('Unverified Track Recovery finding.');
    ids.add(f.id);const {id,type,status,reason,deck,title,artist,effectiveNs,evidenceCount,accepted,active}=f;
    return {id,type,status,reason,deck,title,artist,effectiveNs,evidenceCount,accepted,active};
  });
  const history=raw.history.map((h,i)=>{
    if(h.revision!==i+1||!uuid(h.operationId)||typeof h.recordedUtc!=='string'||!Number.isFinite(Date.parse(h.recordedUtc))||!['apply','reverse','restore_uncorrected'].includes(h.action)||
      !Array.isArray(h.correctionIds)||h.correctionIds.length<1||h.correctionIds.length>1024||!h.correctionIds.every(id=>ids.has(id)))throw Error('Unverified Track Recovery history.');
    return {revision:h.revision,operationId:h.operationId,recordedUtc:h.recordedUtc,action:h.action,correctionIds:[...h.correctionIds]};
  });
  return {status:'ready',revision:raw.revision.revision,detectorVersion:raw.detectorVersion,findings,history,prematureComplete:raw.prematureComplete,timingAuthorized:false};
}
function folderName(v){
  return typeof v==='string'&&v.length>0&&v.length<=255&&v===v.trim()&&v===v.normalize('NFC')&&
    !/[\x00-\x1f\x7f<>:"/\\|?*]/.test(v)&&!/[\uD800-\uDFFF]/u.test(v)&&!v.endsWith('.')&&
    !/^\.s3-/i.test(v)&&!/^StageS3-.*\.jsonl$/i.test(v)&&
    !/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$|CLOCK\$)$/i.test(v.split('.')[0].trimEnd());
}
// Navigation only: calibration writes remain exclusively in the existing replay
// calibration worker. Refused/ambiguous or interrupted write evidence is never
// treated as a missing calibration or an eligible replacement.
function calibrationMode(a){
  const h=a?.health,c=h?.calibration,v=h?.audioValidation;
  if(a?.status!=='assessed'||!revision(a.assessmentRevision)||!a.inventory||
    a.unresolvedCalibrationOperation!==false||h?.base?.strictTelemetry?.status!=='available'||
    a.findings?.audio!=='validated'||!['validated_wav','decoded_flac'].includes(v?.status)||
    !basename(v.filename)||!/^.+\.(wav|flac)$/i.test(v.filename))return null;
  if(a.findings.calibration==='prepare_calibration_preview'&&c?.status==='missing'&&c.reason==='no_calibration')return 'create';
  if(a.findings.calibration==='preserve_valid'&&c?.status==='available'&&c.sync?.calibration?.rateCorrectionPpb===0)return 'replace';
  return null;
}
function canReturnToCalibration(s){
  return !s.renameMode&&s.selection?.kind==='recording'&&s.restore?.payload?.filename===s.selection.name;
}
function capabilities(a){
  const assessed=a?.status==='assessed'&&revision(a.assessmentRevision)&&a.inventory&&a.unresolvedCalibrationOperation===false;
  const managed=assessed&&a.scope==='managed_inventory'&&uuid(a.sessionId)&&folderName(a.folderName);
  return {calibrationMode:calibrationMode(a),establishIdentity:!!(assessed&&a.scope==='legacy_grouped_inventory'&&a.sessionId===null&&
    /^StageS3-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{6}\.jsonl$/.test(a.recordingFilename)&&
    a.folderName===a.recordingFilename.slice(0,-6)&&a.health?.base?.strictTelemetry?.status==='available'),
    rename:!!managed,previewArtwork:!!(assessed&&a.folderName&&a.scope!=='legacy_flat_unbound'&&a.findings.artwork==='review_local_candidates')};
}
function previewSummary(p,a){
  if(p?.status==='refused')return {status:'refused',reason:text(p.reason)};
  if(p?.status!=='previewed'||p.mutationAuthorized!==false||p.timingAuthorized!==false||p.assessmentRevision!==a.assessmentRevision||
    p.sessionId!==a.sessionId||p.recordingFilename!==a.recordingFilename||p.folderName!==a.folderName||!revision(p.previewRevision)||
    !Array.isArray(p.candidates)||p.candidateTracks!==p.candidates.length||p.candidates.length>512||
    ![p.observedTracks,p.capturedPreserved,p.candidateTracks,p.unavailableTracks].every(n=>Number.isSafeInteger(n)&&n>=0)||
    p.observedTracks!==p.capturedPreserved+p.candidateTracks+p.unavailableTracks)throw Error('Unverified artwork preview.');
  return {status:'previewed',observedTracks:p.observedTracks,capturedPreserved:p.capturedPreserved,candidateTracks:p.candidateTracks,
    unavailableTracks:p.unavailableTracks,canPublish:capabilities(a).rename&&p.candidateTracks>0,
    candidates:p.candidates.map(c=>({track:text(c.networkPath),library:text(c.sourceName),matchBasis:text(c.matchBasis),originalStatus:text(c.originalStatus)}))};
}
// Capture the transport separately from the management selection. A header
// rename can target a different recording than the one currently playing.
function replayPosition(status){
  if(status?.reconstruction){
    const r=status.reconstruction;
    if(![r.elapsedNs,r.durationNs].every(v=>typeof v==='string'&&/^\d{1,18}$/.test(v)))return null;
    return {seconds:Number(r.elapsedNs)/1e9,duration:Number(r.durationNs)/1e9};
  }
  return {seconds:status?.snapshot?.elapsedSeconds,duration:status?.snapshot?.durationSeconds};
}
function snapshotReplay(status){
  if(status?.loaded!==true||status.transportError!=null||!['paused','playing','ended'].includes(status.playbackState)||
    !Number.isSafeInteger(status.sessionToken)||status.sessionToken<=0||![.25,.5,1,2,4].includes(status.playbackSpeed))return null;
  const selection=snapshotSelection(status),position=replayPosition(status);
  if(!position||!Number.isFinite(position.seconds)||!Number.isFinite(position.duration)||position.seconds<0||position.seconds>position.duration)return null;
  let payload;
  if(selection.kind==='reconstruction'){
    if(!uuid(status.reconstruction.reconstructionId))return null;
    payload={reconstructionId:status.reconstruction.reconstructionId};
  }else if(selection.kind==='recording'){
    payload={filename:selection.name,audioMode:'versioned',...(selection.audioChoice?{audioChoice:selection.audioChoice}:{})};
  }else return null;
  return {payload,oldToken:status.sessionToken,speed:status.playbackSpeed,completed:status.playbackState==='ended',...position};
}
// Fixed, ordinary replay commands, not a mutation endpoint. The server still
// owns admission, source validation and calibration, and every command uses
// the new session token. No play command is ever issued here.
async function replayCommand(origin,action,payload){
  if(!['load','speed','seek'].includes(action))throw Error('Invalid restoration command.');
  const url=new URL('/api/replay/'+action,origin);
  const res=await fetch(url,{method:'POST',redirect:'error',cache:'no-store',headers:{'Content-Type':'application/json',Origin:url.origin,'X-S3-Replay-Control':'1'},body:JSON.stringify(payload)});
  if(!res.ok)throw Error('Replay '+action+' refused (HTTP '+res.status+').');
  return res.json();
}
async function restoreReplay(origin,saved,command,assertLive){
  let token=null;
  function verify(status){
    const position=replayPosition(status);
    if(status?.loaded!==true||status.transportError!=null||!['paused','ended'].includes(status.playbackState)||
      !Number.isSafeInteger(status.sessionToken)||status.sessionToken<=0||status.sessionToken===saved.oldToken||
      (token!==null&&status.sessionToken!==token)||
      (saved.payload.reconstructionId?status.reconstruction?.reconstructionId!==saved.payload.reconstructionId:status.reconstruction!=null||status.filename!==saved.payload.filename)||
      !position||!Number.isFinite(position.seconds)||!Number.isFinite(position.duration)||Math.abs(position.duration-saved.duration)>1e-6)
      throw Error('Reloaded recording or transport could not be verified.');
    token=status.sessionToken;return position;
  }
  async function send(action,body){assertLive();const result=await command(origin,action,body);assertLive();verify(result);return result;}
  let result=await send('load',saved.payload);
  if(result.playbackSpeed!==saved.speed)result=await send('speed',{sessionToken:token,speed:saved.speed});
  if(result.playbackSpeed!==saved.speed)throw Error('Playback speed restoration could not be verified.');
  if(Math.abs(replayPosition(result).seconds-saved.seconds)>1e-6)result=await send('seek',{sessionToken:token,seconds:saved.seconds});
  if(Math.abs(replayPosition(result).seconds-saved.seconds)>1e-6||result.playbackSpeed!==saved.speed)throw Error('Playback position restoration could not be verified.');
  return result;
}
async function readStatus(origin){
  const res=await fetch(new URL('/api/replay/status',origin),{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(10000)});
  if(res.status===503)return null; // A blocked root may still require management.
  if(!res.ok)throw Error('Replay status unavailable ('+res.status+').');
  return res.json();
}
async function readCatalog(origin){
  const res=await fetch(new URL('/api/replay/recordings',origin),{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(10000)});
  if(!res.ok)throw Error('Recording catalog unavailable ('+res.status+').');
  return res.json();
}
// Only the exact local management page can request scoped operations. Native
// confirmation and backend-held evidence are required for every mutation.
function installManagementIpc({ipcMain,backend,getDashboard,closeAudioPopups=()=>{},fetchStatus=readStatus,
  getRecordingRoot=()=>null,confirmOperation=async()=>false,fetchCatalog=readCatalog,commandReplay=replayCommand,reportRestoreFailure=async()=>{},playbackHistory=null}){
  let session=null,historyBusy=false,checkpointGeneration=0,closingHistoryChild=null;
  function rememberStatus(root,status){
    ++checkpointGeneration;
    try{if(status?.versionedAudio?.phase!=='preparing')playbackHistory?.capture(root,snapshotReplay(status));}
    catch(error){console.warn('Playback history not saved:',String(error.message??error));}
  }
  // Read the authoritative server status, never a renderer-supplied playhead.
  // Older asynchronous reads cannot overwrite newer checkpoints.
  async function checkpointReplay({shutdown=false}={}){
    if(shutdown)closingHistoryChild=backend.child;
    if(!playbackHistory||session||historyBusy||backend.state.phase!=='running'||backend.state.mode!=='offline'||!backend.child||(!shutdown&&closingHistoryChild===backend.child))return null;
    const generation=++checkpointGeneration,child=backend.child,root=getRecordingRoot(),origin=backend.state.url;
    if(typeof origin!=='string')return null;
    try{
      const status=await fetchStatus(origin);
      if(generation!==checkpointGeneration||session||historyBusy||backend.child!==child||backend.state.phase!=='running'||backend.state.mode!=='offline'||backend.state.url!==origin||getRecordingRoot()!==root)return null;
      rememberStatus(root,status);return status;
    }catch(error){console.warn('Playback history checkpoint unavailable:',String(error.message??error));return null;}
  }
  function live(view,child){
    if(!view||view.isDestroyed()||getDashboard()!==view||backend.child!==child||!child||backend.state.phase!=='running'||backend.state.mode!=='offline')throw Error('Offline dashboard unavailable.');
  }
  function trusted(event,url){
    const view=getDashboard(),child=backend.child;live(view,child);
    if(event.sender!==view.webContents||event.senderFrame!==view.webContents.mainFrame||event.senderFrame?.url!==url)throw Error('Untrusted management sender.');
    return {view,child};
  }
  function current(event){
    const {view,child}=trusted(event,PAGE_URL);
    if(!session||session.view!==view||session.child!==child)throw Error('Management session unavailable.');
    return session;
  }
  function run(s,work){
    live(s.view,s.child);
    if(s.pending)throw Error('Management inspection already in progress.');
    const task=Promise.resolve().then(work).finally(()=>{if(s.pending===task)s.pending=null;});
    s.pending=task;return task;
  }
  async function open(event,args,renameMode,trackRecoveryMode=false){
    if(renameMode?args.length!==1||!basename(args[0])||!/\.jsonl$/i.test(args[0]):args.length!==0)throw Error('Invalid management navigation arguments.');
    const origin=backend.state.url;
    if(typeof origin!=='string')throw Error('Offline dashboard unavailable.');
    const {view,child}=trusted(event,new URL(origin).href);
    if(session||historyBusy||closingHistoryChild===child)throw Error('Management view already opening or open, or replay restoration active.');
    const s={view,child,origin,selection:null,selectionError:null,root:null,pending:null,initial:null,lastAssessment:null,acceptedAssessment:null,acceptedPreview:null,renameMode,restore:null,recoveryInspection:null};session=s;
    view.once('closed',()=>{if(session===s)session=null;});
    try{
      let status=null;
      try{status=await fetchStatus(origin);}catch(error){s.selectionError=String(error.message??error);}
      live(view,child);trusted(event,new URL(origin).href);
      s.selection=snapshotSelection(status);
      s.restore=snapshotReplay(status);
      s.trackRecoveryMode=trackRecoveryMode;
      s.trackRecoveryReconstructionId=s.selection.kind==='reconstruction'&&uuid(status?.reconstruction?.reconstructionId)?status.reconstruction.reconstructionId:null;
      s.trackRecoveryPreferredSegment=uuid(status?.reconstruction?.activeSegmentId)?status.reconstruction.activeSegmentId:null;
      rememberStatus(getRecordingRoot(),status);
      if(renameMode){
        const catalog=await fetchCatalog(origin);
        live(view,child);trusted(event,new URL(origin).href);
        const matches=Array.isArray(catalog?.recordings)?catalog.recordings.filter(r=>r.name===args[0]):[];
        if(matches.length!==1||!folderName(matches[0].folderName))throw Error('Select an admitted grouped recording to rename.');
        const audioChoice=s.selection.kind==='recording'&&s.selection.name===args[0]?s.selection.audioChoice:null;
        s.selection={kind:'recording',name:args[0],audioChoice,displayName:matches[0].folderName};s.selectionError=null;
      }
      closeAudioPopups();
      // Root inspection owns the existing hold/unload/drain barrier. Start it
      // before navigation so the backend never depends on the renderer to drain.
      s.initial=run(s,async()=>{try{const raw=await backend.inspectManagement();s.root=rootSummary(raw);s.recoveryInspection=s.root.recoveryKind?structuredClone(raw):null;}catch(error){s.root={status:'error',reason:String(error.message??error)};}return s.root;});
      await view.loadFile(PAGE);live(view,child);
      return true;
    }catch(error){
      // Do not return to replay before the admitted read-only work settles.
      if(s.initial)await s.initial;
      if(session===s)session=null;
      if(!view.isDestroyed()&&getDashboard()===view&&backend.child===child&&backend.state.phase==='running'&&view.webContents.getURL()!==new URL(origin).href)await view.loadURL(origin).catch(()=>{});
      throw error;
    }
  }
  function historyContext(event){
    const origin=backend.state.url;
    if(typeof origin!=='string'||session||historyBusy||(backend.child&&closingHistoryChild===backend.child))throw Error('Replay history unavailable during management or restoration.');
    const {view,child}=trusted(event,new URL(origin).href);
    return {origin,view,child,root:getRecordingRoot()};
  }
  function assertHistoryContext(event,c){
    live(c.view,c.child);
    if(session||closingHistoryChild===c.child||backend.state.url!==c.origin||getRecordingRoot()!==c.root)throw Error('Replay history context changed.');
    trusted(event,new URL(c.origin).href);
  }
  ipcMain.handle(PREFIX+'history-checkpoint',async(event,...args)=>{
    if(args.length)throw Error('Invalid history checkpoint arguments.');
    const c=historyContext(event);await checkpointReplay();assertHistoryContext(event,c);return true;
  });
  ipcMain.handle(PREFIX+'history-lookup',async(event,...args)=>{
    if(args.length!==1||!validSelector(args[0]))throw Error('Invalid playback history selector.');
    const c=historyContext(event);await checkpointReplay();assertHistoryContext(event,c);
    try{return playbackHistory?.get(c.root,args[0])??null;}
    catch(error){console.warn('Playback history unavailable:',String(error.message??error));return null;}
  });
  ipcMain.handle(PREFIX+'history-resume',async(event,...args)=>{
    if(args.length!==2||!validSelector(args[0])||!uuid(args[1]))throw Error('Invalid playback history resume arguments.');
    const c=historyContext(event),selector=args[0],entry=playbackHistory?.get(c.root,selector);
    if(!entry||entry.revision!==args[1])throw Error('Playback history changed. Select Load again.');
    // Save the old recording immediately before switching, but retain the
    // exact history entry the user reviewed (even if it was the same set).
    const status=await checkpointReplay();assertHistoryContext(event,c);
    if(historyBusy)throw Error('Replay history restoration already active.');
    historyBusy=true;++checkpointGeneration;
    try{
      const payload=selector.startsWith('reconstruction:')?{reconstructionId:selector.slice(15)}:
        {filename:selector,audioMode:'versioned',...(entry.audioChoice?{audioChoice:entry.audioChoice}:{})};
      const saved={payload,oldToken:status?.sessionToken??null,seconds:entry.seconds,duration:entry.duration,speed:entry.speed};
      const result=await restoreReplay(c.origin,saved,commandReplay,()=>assertHistoryContext(event,c));
      rememberStatus(c.root,result);return result;
    }finally{historyBusy=false;}
  });
  ipcMain.handle(PREFIX+'open',(event,...args)=>open(event,args,false));
  ipcMain.handle(PREFIX+'open-rename',(event,...args)=>open(event,args,true));
  ipcMain.handle(PREFIX+'open-track-recovery',(event,...args)=>open(event,args,false,true));
  // Read-only observation, scoped to the current management page and session.
  ipcMain.handle(PREFIX+'progress',async(event,...args)=>{
    if(args.length)throw Error('Invalid progress arguments.');
    const s=current(event);
    return s.pending?backend.managementProgress?.()??null:null;
  });
  ipcMain.handle(PREFIX+'initial',async(event,...args)=>{
    if(args.length)throw Error('Invalid management initialization arguments.');
    const s=current(event);await s.initial;current(event);
    const restored=s.restoredReconstruction??null;s.restoredReconstruction=null;
    return {selection:s.selection,selectionError:s.selectionError,root:s.root,renameMode:s.renameMode,...(s.trackRecoveryMode?{trackRecoveryMode:true}:{}),...(restored?{restoredReconstruction:restored}:{})};
  });
  ipcMain.handle(PREFIX+'track-recovery-targets',async(event,...args)=>{
    const s=current(event);if(args.length||s.root?.status!=='idle'||s.renameMode)throw Error('Idle recording management required.');
    return run(s,async()=>{
      const root=getRecordingRoot();s.trackRecoveryTargets=null;s.trackRecoveryReview=null;
      let entries=[];
      if(s.selection?.kind==='recording'&&reconstructionSelector(s.selection.name))entries=[{filename:s.selection.name}];
      else if(s.selection?.kind==='reconstruction'&&uuid(s.trackRecoveryReconstructionId)){
        const r=await backend.trackRecoverySegments(s.trackRecoveryReconstructionId);current(event);
        if(r?.status==='refused')return {status:'refused',reason:String(r.reason).slice(0,1000)};
        if(r?.status!=='available'||!Array.isArray(r.entries)||r.entries.length<2||r.entries.length>32||r.entries.some(e=>!reconstructionSelector(e.filename)||!trackRecoveryScope(e.scope)||e.scope.reconstructionId!==s.trackRecoveryReconstructionId)||new Set(r.entries.map(e=>e.scope.segmentId)).size!==r.entries.length)throw Error('Unverified reconstruction segment listing.');
        entries=r.entries.map(e=>({filename:e.filename,scope:structuredClone(e.scope)}));
      }
      if(root!==getRecordingRoot())throw Error('Recording root changed.');
      s.trackRecoveryTargets={root,entries};const selectedIndex=Math.max(0,entries.findIndex(e=>e.scope?.segmentId===s.trackRecoveryPreferredSegment));
      return {status:'available',entries:entries.map((e,i)=>({index:i,label:e.scope?'Segment '+(i+1)+' · '+e.filename:(s.selection.displayName??e.filename)})),selectedIndex};
    });
  });
  ipcMain.handle(PREFIX+'preview-track-recovery',async(event,...args)=>{
    const s=current(event),i=args[0],targets=s.trackRecoveryTargets;
    if(args.length!==1||!Number.isSafeInteger(i)||!targets||targets.root!==getRecordingRoot()||!targets.entries[i]||s.root?.status!=='idle'||s.renameMode)throw Error('Select a current Track Recovery target.');
    return run(s,async()=>{
      s.trackRecoveryReview=null;s.acceptedAssessment=null;s.acceptedPreview=null;s.lastAssessment=null;
      const target=targets.entries[i],r=await backend.previewTrackRecovery(structuredClone(target));current(event);
      if(targets.root!==getRecordingRoot()||targets!==s.trackRecoveryTargets)throw Error('Track Recovery target changed.');
      const summary=trackRecoveryReview(r,target);
      if(summary.status==='ready')s.trackRecoveryReview={root:targets.root,target:structuredClone(target),raw:structuredClone(r),summary:structuredClone(summary)};
      return summary;
    });
  });
  async function executeTrackRecovery(event,s,request,detail){
    const root=getRecordingRoot();if(typeof root!=='string'||!path.win32.isAbsolute(root))throw Error('Trusted recording root unavailable.');
    const accepted=await confirmOperation(s.view,{title:'Track Recovery',message:request.kind==='recover_track_recovery'?'Settle the interrupted replacement?':'Apply this exact Track Recovery change?',detail:detail+'\n\nOriginal telemetry, audio and alignment remain unchanged. Confirm only if this is your exclusive recording-management session and no other program is changing these files.'});
    current(event);if(accepted!==true)return {status:'cancelled'};
    if(root!==getRecordingRoot())throw Error('Management conditions changed.');
    const evidence={root:path.win32.resolve(root),conditionsId:randomUUID(),method:'single_user_authorized',recovery:null,trackRecoveryOperation:{confirmationId:randomUUID(),request:structuredClone(request)}};
    s.trackRecoveryReview=null;s.acceptedAssessment=null;s.acceptedPreview=null;s.lastAssessment=null;
    try{
      const result=await backend.executeManagement(request,()=>{if(backend.child!==s.child||getRecordingRoot()!==root)throw Error('Management ownership changed.');return evidence;});
      current(event);if(root!==getRecordingRoot()||result?.kind!==request.kind)throw Error('Unverified Track Recovery completion.');
      const r=result.result;
      if(request.kind==='change_track_recovery'){
        if(r?.status==='refused'&&typeof r.reason==='string')return {status:'refused',reason:r.reason.slice(0,1000)};
        if(r?.status!=='completed'||!uuid(r.operationId)||!isDeepStrictEqual(r.identity,request.identity)||!isDeepStrictEqual(r.scope,request.scope)||r.revision!==request.expected.revision+1||!revision(r.sha256)||r.sha256===request.expected.sha256||!Number.isSafeInteger(r.active)||r.active<0||r.active>1024)throw Error('Unverified Track Recovery revision.');
        return {status:'completed',operationId:r.operationId,revision:r.revision,active:r.active};
      }
      if(r?.operationId!==request.inspection.operationId||r.outcome!==request.inspection.outcome)throw Error('Unverified interrupted Track Recovery settlement.');
      s.root=rootSummary({status:'idle',reason:null});s.recoveryInspection=null;s.renameMode=false;
      return {status:'completed',kind:request.kind,operationId:r.operationId,outcome:r.outcome,root:s.root,selection:s.selection,selectionError:s.selectionError,renameMode:false};
    }catch(error){s.root={status:'error',reason:'Track Recovery not verified. Stop and reopen the dashboard to inspect pending evidence.'};return {status:'unverified',reason:String(error.message??error),root:s.root};}
  }
  ipcMain.handle(PREFIX+'change-track-recovery',async(event,...args)=>{
    const s=current(event),v=args[0],review=s.trackRecoveryReview;
    if(args.length!==1||!v||typeof v!=='object'||Array.isArray(v)||!review||review.root!==getRecordingRoot()||s.root?.status!=='idle'||s.renameMode)throw Error('Fresh Track Recovery review required.');
    const action=v.action,fields=Object.keys(v).sort().join(',');let ids,change;
    if(action==='restore_uncorrected'&&fields==='action'){ids=review.summary.findings.filter(f=>f.active).map(f=>f.id);change={action};}
    else if(['apply','reverse'].includes(action)&&fields==='action,correctionIds'&&Array.isArray(v.correctionIds)&&v.correctionIds.length>0&&v.correctionIds.length<=1024&&v.correctionIds.every(revision)&&new Set(v.correctionIds).size===v.correctionIds.length){ids=[...v.correctionIds];change={action,correctionIds:ids};}
    else throw Error('Invalid Track Recovery change.');
    const rows=ids.map(id=>review.summary.findings.find(f=>f.id===id));
    if(!rows.length||rows.some(f=>!f||f.status!=='qualified'||(action==='apply'?f.active:!f.active)))throw Error('Selection is not eligible for this Track Recovery action.');
    const request={kind:'change_track_recovery',identity:structuredClone(review.raw.identity),expected:structuredClone(review.raw.revision),change,...(review.target.scope?{scope:structuredClone(review.target.scope)}:{})};
    const detail=[review.target.filename,review.target.scope?'Reconstruction segment: '+review.target.scope.segmentId:null,'Action: '+action.replaceAll('_',' '),'Current revision: '+review.summary.revision,...rows.map(f=>'Deck '+f.deck+' · '+(f.artist??'')+' — '+(f.title??''))].filter(Boolean).join('\n');
    return run(s,()=>executeTrackRecovery(event,s,request,detail));
  });
  ipcMain.handle(PREFIX+'reconstruction-sources',async(event,...args)=>{
    const s=current(event);
    if(args.length!==1||!(args[0]===null||reconstructionSelector(args[0])))throw Error('Invalid reconstruction source selector.');
    if(s.root?.status!=='idle'||s.renameMode)throw Error('An idle recording root and ordinary management session are required.');
    const owner=args[0],root=getRecordingRoot();
    return run(s,async()=>{
      s.reconstructionDraft=null;
      const result=await backend.reconstructionSources(owner);
      s.auditionOpen=false;
      current(event);if(getRecordingRoot()!==root)throw Error('Recording root changed.');
      return reconstructionSourceSummary(result,owner);
    });
  });
  ipcMain.handle(PREFIX+'reconstruction-preview',async(event,...args)=>{
    const s=current(event);
    if(args.length!==1)throw Error('Invalid reconstruction preview arguments.');
    if(s.root?.status!=='idle'||s.renameMode)throw Error('An idle recording root and ordinary management session are required.');
    const request=reconstructionPreviewRequest(args[0]),root=getRecordingRoot();
    return run(s,async()=>{
      s.reconstructionDraft=null;
      const result=await backend.reconstructionPreview(request);
      // Even without a playable audition a prepared draft owns a lifetime.
      s.auditionOpen=result?.status==='available'&&(typeof result.auditionPath==='string'||typeof result.draftId==='string');
      current(event);if(getRecordingRoot()!==root)throw Error('Recording root changed.');
      const summary=reconstructionPreviewSummary(result,request,s.origin);
      if(summary.status==='available'&&summary.draftId)s.reconstructionDraft={draftId:summary.draftId,segments:summary.segments,root,preview:summary};
      return summary;
    });
  });
  ipcMain.handle(PREFIX+'apply-reconstruction-calibrations',async(event,...args)=>{
    const s=current(event),draft=s.reconstructionDraft;
    if(args.length!==1||!uuid(args[0])||!draft||args[0]!==draft.draftId||draft.root!==getRecordingRoot()||s.root?.status!=='idle'||s.renameMode)throw Error('Invalid or stale reconstruction draft.');
    return run(s,async()=>{
      const result=await backend.applyReconstructionCalibrations(draft.draftId);
      current(event);if(s.reconstructionDraft!==draft||draft.root!==getRecordingRoot())throw Error('Reconstruction draft changed.');
      return reconstructionCalibrationReceipt(result,draft);
    });
  });
  // The retained snapshot is presentation state only. Backend selectors
  // remain bound to the trusted measured preview and private draft capability.
  function restoreIndividualSummary(s,draft,result,name,accepted){
    if(result?.draftId!==draft.draftId||typeof result.draftAvailable!=='boolean')throw Error('Unverified calibration return.');
    const p=result.auditionPath;
    if(result.draftAvailable?typeof p!=='string'||!/^\/api\/reconstruction\/audition\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(p)||result.auditionReason!==null:
      p!==null||typeof result.auditionReason!=='string')throw Error('Unverified restored audition.');
    const receipt=result.receipt??null;
    if(receipt!==null){
      if(!accepted||!result.draftAvailable||receipt.draftId!==draft.draftId||receipt.name!==name||typeof receipt.offsetNs!=='string'||! /^(0|-?[1-9]\d{0,13})$/.test(receipt.offsetNs)||BigInt(receipt.offsetNs)<-21600000000000n||BigInt(receipt.offsetNs)>21600000000000n)throw Error('Unverified individual calibration receipt.');
      const segment=draft.segments.find(x=>x.name===name);if(!segment)throw Error('Unknown calibration segment.');
      segment.calibrationOffsetNs=receipt.offsetNs;segment.calibrationReason='validated_zero_drift';
      segment.anchorOffsetNs=segment.startUtcNs===null?null:receipt.offsetNs;
      segment.anchorReason=segment.startUtcNs===null?'recording_start_utc_unavailable':'validated_zero_drift';
    }else if(accepted&&result.draftAvailable)throw Error('Accepted calibration receipt missing.');
    const preview={...draft.preview,draftId:result.draftAvailable?draft.draftId:null,auditionUrl:p===null?null:new URL(p,s.origin).href,auditionReason:result.auditionReason};
    draft.preview=preview;s.auditionOpen=result.draftAvailable;
    if(!result.draftAvailable)s.reconstructionDraft=null;
    return {preview,receipt};
  }
  ipcMain.handle(PREFIX+'open-individual-calibration',async(event,...args)=>{
    const s=current(event),draft=s.reconstructionDraft,r=args[0];
    if(args.length!==1||!r||typeof r!=='object'||Object.keys(r).sort().join(',')!=='draftId,name,startNs,workspace'||
      !draft||s.individualCalibration||r.draftId!==draft.draftId||draft.root!==getRecordingRoot()||s.root?.status!=='idle'||s.renameMode||
      !draft.segments.some(x=>x.name===r.name)||!(r.startNs===null||typeof r.startNs==='string'&&/^(0|-?[1-9]\d{0,13})$/.test(r.startNs))||
      !r.workspace||typeof r.workspace!=='object'||r.workspace.timeline?.draftId!==draft.draftId||JSON.stringify(r.workspace).length>4000000)throw Error('Invalid individual calibration request.');
    const workspace=structuredClone(r.workspace);
    return run(s,async()=>{
      const result=await backend.openIndividualCalibration(draft.draftId,r.name,r.startNs);
      current(event);if(s.reconstructionDraft!==draft||draft.root!==getRecordingRoot())throw Error('Reconstruction draft changed.');
      if(result?.status==='refused')return {status:'refused',reason:result.reason,...restoreIndividualSummary(s,draft,result,r.name,false)};
      if(result?.status!=='opened'||result.draftId!==draft.draftId||result.name!==r.name||!Number.isSafeInteger(result.sessionToken)||result.sessionToken<=0)throw Error('Unverified individual calibration session.');
      s.individualCalibration={draft,name:r.name,token:result.sessionToken,workspace};
      closeAudioPopups();
      try{await s.view.loadURL(s.origin);live(s.view,s.child);}
      catch(error){
        const returned=await backend.finishIndividualCalibration(draft.draftId,result.sessionToken,null);
        const restored=restoreIndividualSummary(s,draft,returned,r.name,false);s.individualCalibration=null;
        if(!s.view.isDestroyed()&&s.view.webContents.getURL()!==PAGE_URL){s.restoredReconstruction={workspace,...restored};await s.view.loadFile(PAGE);}
        return {status:'refused',reason:String(error.message??error),...restored};
      }
      return {status:'opened'};
    });
  });
  ipcMain.handle(PREFIX+'finish-individual-calibration',async(event,...args)=>{
    const origin=backend.state.url;if(typeof origin!=='string')throw Error('Offline dashboard unavailable.');
    const {view,child}=trusted(event,new URL(origin).href),s=session,edit=s?.individualCalibration;
    const [token,revision]=args;
    if(args.length!==2||!s||s.view!==view||s.child!==child||!edit||edit.token!==token||edit.draft!==s.reconstructionDraft||edit.draft.root!==getRecordingRoot()||
      !(revision===null||Number.isSafeInteger(revision)&&revision>0))throw Error('Invalid or stale individual calibration return.');
    return run(s,async()=>{
      let result;
      try{result=await backend.finishIndividualCalibration(edit.draft.draftId,token,revision);}
      catch(error){
        // Explicit cancellation only: if replay invalidation already destroyed
        // the context, retire remaining resources and show the old layout for
        // reference. Never retry an uncertain acceptance.
        if(revision!==null)throw error;
        const closed=await backend.closeReconstructionAudition();if(closed?.status!=='closed')throw error;
        result={status:'returned',draftId:edit.draft.draftId,name:edit.name,receipt:null,draftAvailable:false,auditionPath:null,auditionReason:'Calibration session no longer current; prepare alignment again.'};
      }
      live(view,child);if(result?.status!=='returned'||result.name!==edit.name)throw Error('Unverified individual calibration return.');
      const restored=restoreIndividualSummary(s,edit.draft,result,edit.name,revision!==null);
      s.individualCalibration=null;s.restoredReconstruction={workspace:edit.workspace,...restored};
      await view.loadFile(PAGE);live(view,child);return true;
    });
  });
  async function closeAudition(s){
    s.reconstructionDraft=null;
    if(!s.auditionOpen)return;
    const result=await backend.closeReconstructionAudition();
    if(result?.status!=='closed')throw Error('Reconstruction audition drain unverified.');
    s.auditionOpen=false;
  }
  ipcMain.handle(PREFIX+'close-reconstruction-audition',async(event,...args)=>{
    const s=current(event);if(args.length)throw Error('Invalid reconstruction audition closure arguments.');
    await run(s,()=>closeAudition(s));return true;
  });
  ipcMain.handle(PREFIX+'assess',async(event,...args)=>{
    const s=current(event);
    if(args.length>1||s.selection?.kind!=='recording'||s.root?.status!=='idle')throw Error('Select an ordinary recording and resolve pending management evidence first.');
    const requested=args[0];
    if(requested!==undefined&&requested!==null&&(!basename(requested)||!s.lastAssessment?.candidates?.includes(requested)))throw Error('Audio choice is not from the inspected recording.');
    const choice=requested??s.selection.audioChoice??undefined;
    return run(s,async()=>{
      s.acceptedAssessment=null;s.acceptedPreview=null;s.lastAssessment=null;
      const raw=await backend.assessRepair({name:s.selection.name},choice);
      const result=assessmentSummary(raw);
      live(s.view,s.child);current(event);
      if(result.status==='assessed'&&result.recordingFilename!==s.selection.name)throw Error('Assessment selection changed.');
      if(result.status==='assessed'&&!canReturnToCalibration(s))result.capabilities.calibrationMode=null;
      s.lastAssessment=result.status==='assessed'?result:null;
      s.acceptedAssessment=result.status==='assessed'?structuredClone(raw):null;
      return result;
    });
  });
  function requireAssessment(s,capability){
    if(s.root?.status!=='idle'||s.selection?.kind!=='recording'||!capabilities(s.acceptedAssessment)[capability])throw Error('Fresh eligible recording inspection required.');
    return s.acceptedAssessment;
  }
  ipcMain.handle(PREFIX+'preview-artwork',async(event,...args)=>{
    if(args.length)throw Error('Invalid preview arguments.');
    const s=current(event);
    return run(s,async()=>{
      const a=requireAssessment(s,'previewArtwork');s.acceptedPreview=null;
      const p=await backend.previewArtworkRepair(a.assessmentRevision);
      live(s.view,s.child);current(event);
      const summary=previewSummary(p,a);
      if(summary.status==='previewed')s.acceptedPreview=structuredClone(p);
      else{s.acceptedAssessment=null;s.lastAssessment=null;}
      return summary;
    });
  });
  async function mutate(event,capability,args){
    const s=current(event);
    return run(s,async()=>{
      const a=requireAssessment(s,capability),p=s.acceptedPreview;
      let request,title,message,detail;
      if(capability==='establishIdentity'){
        if(args.length)throw Error('Invalid identity arguments.');
        request={kind:'establish_identity',recordingFilename:a.recordingFilename,assessmentRevision:a.assessmentRevision};
        title='Establish recording identity';message='Establish a permanent recording identity?';
        detail='Recording: '+a.recordingFilename+'\nFolder: '+a.folderName+'\nCreates session.json and portable operation history. Existing telemetry, audio and companions are preserved.';
      }else if(capability==='rename'){
        const dest=args[0];
        if(args.length!==1||!folderName(dest)||dest.toLowerCase()===a.folderName.toLowerCase())throw Error('Enter a valid, different Windows folder name.');
        request={kind:'rename',sessionId:a.sessionId,destinationFolder:dest};title='Rename recording folder';message='Physically rename this recording folder?';
        detail='From: '+a.folderName+'\nTo: '+dest+'\nOnly the outer folder name changes. Existing internal filenames and contents are preserved.';
      }else{
        if(args.length||!p||!previewSummary(p,a).canPublish)throw Error('Fresh eligible artwork preview required.');
        request={kind:'publish_artwork',sessionId:a.sessionId,assessmentRevision:a.assessmentRevision,previewRevision:p.previewRevision};
        title='Publish recovered artwork';message='Publish the reviewed artwork candidates?';
        detail='Folder: '+a.folderName+'\nCandidates: '+p.candidateTracks+'\nCaptured artwork remains unchanged. Recovered artwork is display-only; existing recovery will not be overwritten.';
      }
      const configuredRoot=getRecordingRoot();
      if(typeof configuredRoot!=='string'||!path.win32.isAbsolute(configuredRoot))throw Error('Trusted recording root unavailable.');
      const root=path.win32.resolve(configuredRoot);
      // Modal confirmation is obtained in main, never from a renderer flag.
      const accepted=await confirmOperation(s.view,{title,message,detail:detail+'\n\nContinue only if this is your exclusive recording-management session and no other program is changing these files.'});
      current(event);
      if(accepted!==true)return {status:'cancelled'};
      if(getRecordingRoot()!==configuredRoot||s.acceptedAssessment!==a||s.acceptedPreview!==p)throw Error('Management conditions changed.');
      const evidence={root,conditionsId:randomUUID(),method:'single_user_authorized',recovery:null,
        ...(request.kind==='establish_identity'?{identityEstablishment:{confirmationId:randomUUID(),recordingFilename:request.recordingFilename,assessmentRevision:request.assessmentRevision}}:{}),
        ...(request.kind==='publish_artwork'?{publication:{confirmationId:randomUUID(),sessionId:request.sessionId,assessmentRevision:request.assessmentRevision,previewRevision:request.previewRevision}}:{})};
      s.acceptedAssessment=null;s.acceptedPreview=null;s.lastAssessment=null;
      try{
        // Do not revoke an already admitted action merely because its window
        // closes. Shutdown waits for the owned child and its operation drain.
        const result=await backend.executeManagement(request,()=>{
          if(backend.child!==s.child||getRecordingRoot()!==configuredRoot)throw Error('Management ownership changed.');
          return evidence;
        });
        const r=result?.result;
        if(result?.kind!==request.kind||!uuid(r?.operationId))throw Error('Unverified management completion.');
        let folder=a.folderName,id=a.sessionId;
        if(request.kind==='establish_identity'){
          if(r.recordingFilename!==a.recordingFilename||r.folderName!==folder||r.outcome!=='completed'||!uuid(r.establishedSessionId)||r.establishedSessionId!==r.proposedSessionId)throw Error('Unverified identity completion.');
          id=r.establishedSessionId;
        }else if(request.kind==='rename'){
          if(r.sessionId!==id||r.sourceFolder!==folder||r.destinationFolder!==request.destinationFolder)throw Error('Unverified rename completion.');
          folder=r.destinationFolder;
        }else if(r.sessionId!==id||r.folderName!==folder||r.candidateTracks!==p.candidateTracks)throw Error('Unverified artwork completion.');
        s.selection.audioChoice=a.health?.audioValidation?.filename??s.selection.audioChoice;
        return {status:'completed',kind:request.kind,folderName:folder,sessionId:id,operationId:r.operationId};
      }catch(error){
        // Do not assume a failed response means no mutation. Fresh dashboard
        // ownership and inspection are needed before another operation.
        s.root={status:'error',reason:'Operation not verified. Stop and reopen the dashboard to inspect the recording and any pending operation.'};
        return {status:'unverified',reason:String(error.message??error)};
      }
    });
  }
  // V4 operations share the same trusted main-process confirmation, child
  // authority, busy state and private IPC as existing management operations.
  async function v4Execute(event,s,request,dialog){
    const configuredRoot=getRecordingRoot();
    if(typeof configuredRoot!=='string'||!path.win32.isAbsolute(configuredRoot))throw Error('Trusted recording root unavailable.');
    const accepted=await confirmOperation(s.view,{...dialog,detail:dialog.detail+'\n\nContinue only if this is your exclusive recording-management session and no other program is changing these files.'});
    current(event);if(accepted!==true)return {status:'cancelled'};
    if(getRecordingRoot()!==configuredRoot)throw Error('Management conditions changed.');
    const evidence={root:path.win32.resolve(configuredRoot),conditionsId:randomUUID(),method:'single_user_authorized',recovery:null,
      reconstructionOperation:{confirmationId:randomUUID(),request:structuredClone(request)}};
    s.acceptedAssessment=null;s.acceptedPreview=null;s.lastAssessment=null;
    try{
      const result=await backend.executeManagement(request,()=>{
        if(backend.child!==s.child||getRecordingRoot()!==configuredRoot)throw Error('Management ownership changed.');
        return evidence;
      });
      const r=result?.result;
      if(result?.kind===request.kind&&request.kind!=='recover_reconstruction'&&r?.status==='refused'&&typeof r.reason==='string'){
        s.reconstructionDraft=null;s.auditionOpen=false;s.archiveListing=null;
        return {status:'refused',reason:r.reason,root:s.root};
      }
      if(result?.kind!==request.kind||!uuid(r?.operationId))throw Error('Unverified reconstruction management completion.');
      let receipt;
      if(request.kind==='publish_reconstruction'){
        if(!uuid(r.reconstructionId)||r.archiveOriginals!==request.archiveOriginals||!Array.isArray(r.archived)||!Array.isArray(r.remainingActive)||!Array.isArray(r.warnings)||
          ![...r.archived,...r.remainingActive].every(basename)||!r.warnings.every(v=>typeof v==='string')||
          path.win32.relative(path.win32.join(configuredRoot,request.destinationName),r.directory)!=='')throw Error('Unverified reconstruction publication result.');
        // Do not resume a source which has just been archived; let the user
        // explicitly load the independently published reconstruction.
        s.restore=null;s.selection={kind:'none',name:null,audioChoice:null};
        receipt={reconstructionId:r.reconstructionId,destinationName:request.destinationName,archived:r.archived,remainingActive:r.remainingActive,warnings:r.warnings};
      }else if(request.kind==='restore_archived_recording'){
        if(r.folderName!==request.recording.folderName||r.name!==request.recording.name||!reconstructionSelector(r.name)||!['completed','not_moved'].includes(r.outcome)||!Array.isArray(r.warnings)||!r.warnings.every(v=>typeof v==='string'))throw Error('Unverified archive restoration result.');
        receipt={folderName:r.folderName,name:r.name,outcome:r.outcome,warnings:r.warnings};
      }else{
        if(r.operationId!==request.inspection.operationId||!['settled','stage_retained'].includes(r.status)||JSON.stringify(r.steps)!==JSON.stringify(request.inspection.steps)||
          r.status==='stage_retained'&&(!request.inspection.stagePresent||request.discardStage))throw Error('Unverified reconstruction recovery result.');
        if(r.status==='stage_retained')return {status:'retained',root:s.root,operationId:r.operationId};
        receipt={outcome:'settled'};s.restore=null;
      }
      s.root=rootSummary({status:'idle',reason:null});s.recoveryInspection=null;s.reconstructionDraft=null;s.auditionOpen=false;s.archiveListing=null;
      return {status:'completed',kind:request.kind,operationId:r.operationId,root:s.root,selection:s.selection,selectionError:s.selectionError,...receipt};
    }catch(error){
      s.reconstructionDraft=null;s.archiveListing=null;
      s.root={status:'error',reason:'Operation not verified. Stop and reopen the dashboard to inspect any pending evidence.'};
      return {status:'unverified',reason:String(error.message??error),root:s.root};
    }
  }
  ipcMain.handle(PREFIX+'publish-reconstruction',async(event,...args)=>{
    const s=current(event),draft=s.reconstructionDraft,r=args[0];
    if(args.length!==1||!r||typeof r!=='object'||Array.isArray(r)||Object.keys(r).sort().join(',')!=='archiveOriginals,destinationName,draftId,positions'||
      !draft||r.draftId!==draft.draftId||draft.root!==getRecordingRoot()||s.root?.status!=='idle'||s.renameMode||s.individualCalibration||
      !folderName(r.destinationName)||/^Archive$/i.test(r.destinationName)||/^StageS3-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{6}$/i.test(r.destinationName)||typeof r.archiveOriginals!=='boolean'||
      !Array.isArray(r.positions)||r.positions.length!==draft.segments.length)throw Error('Invalid or stale reconstruction publication request.');
    const segments=new Map(draft.segments.map(s=>[s.name,s])),seen=new Set(),total=BigInt(draft.preview.durationNs);
    const positions=r.positions.map(p=>{
      if(!p||Object.keys(p).sort().join(',')!=='name,startNs'||!segments.has(p.name)||seen.has(p.name)||typeof p.startNs!=='string'||!/^(0|-?[1-9]\d{0,13})$/.test(p.startNs)||/[\r\n]/.test(p.startNs))throw Error('Invalid reconstruction timeline position.');
      seen.add(p.name);return {name:p.name,startNs:p.startNs};
    });
    const coverage=positions.map(p=>{const start=BigInt(p.startNs),end=start+BigInt(segments.get(p.name).durationNs);if(start< -21600000000000n||start>21600000000000n)throw Error('Timeline position outside recording capacity.');return {start:start<0n?0n:start,end:end>total?total:end};}).sort((a,b)=>a.start<b.start?-1:a.start>b.start?1:0);
    if(coverage.some((p,i)=>p.end<=p.start||i>0&&coverage[i-1].end>p.start))throw Error('All segments must be positioned without overlap.');
    const request={kind:'publish_reconstruction',draftId:r.draftId,destinationName:r.destinationName,archiveOriginals:r.archiveOriginals,positions};
    const detail=['Destination: '+r.destinationName,'Shared audio: '+draft.preview.audio,...positions.map(p=>{const ns=BigInt(p.startNs),abs=ns<0n?-ns:ns;return (segments.get(p.name).folderName??p.name)+' · timeline start '+(ns<0n?'-':'')+(abs/1000000000n)+'.'+(abs%1000000000n).toString().padStart(9,'0')+' s';}),
      r.archiveOriginals?'Archive eligible selected original folders only after verified publication. Unselected audio owners remain active.':'Keep all original recordings active.','No overwrite or automatic rollback.'].join('\n');
    return run(s,()=>v4Execute(event,s,request,{title:'Publish reconstruction',message:'Publish this exact reconstruction placement?',detail}));
  });
  ipcMain.handle(PREFIX+'archived-recordings',async(event,...args)=>{
    const s=current(event);if(args.length||s.root?.status!=='idle'||s.renameMode)throw Error('Idle recording management required.');
    return run(s,async()=>{
      const root=getRecordingRoot();s.archiveListing=null;
      const result=await backend.archivedRecordings();current(event);if(root!==getRecordingRoot())throw Error('Recording root changed.');
      if(result?.status==='refused'&&typeof result.reason==='string')return {status:'refused',reason:result.reason};
      if(result?.status!=='available'||!Array.isArray(result.entries)||result.entries.length>32768||result.entries.some(r=>!folderName(r.folderName)||!reconstructionSelector(r.name)||!Number.isSafeInteger(r.bytes)||r.bytes<=0||!(r.sessionId===null||uuid(r.sessionId))))throw Error('Unverified archive listing.');
      const entries=result.entries.map(({folderName,name,bytes,sessionId})=>({folderName,name,bytes,sessionId}));
      s.archiveListing={root,entries};return {status:'available',entries};
    });
  });
  ipcMain.handle(PREFIX+'restore-archived-recording',async(event,...args)=>{
    const s=current(event),folder=args[0],listing=s.archiveListing;
    if(args.length!==1||!folderName(folder)||s.root?.status!=='idle'||s.renameMode||!listing||listing.root!==getRecordingRoot()||!listing.entries.some(e=>e.folderName===folder))throw Error('Refresh the archive listing before restoration.');
    return run(s,()=>v4Execute(event,s,{kind:'restore_archived_recording',recording:structuredClone(listing.entries.find(e=>e.folderName===folder))},{title:'Restore archived recording',message:'Restore this original recording?',detail:'Folder: '+folder+'\nMove the intact folder back into the active recording root. Existing destinations or duplicate recording identities are refused.'}));
  });
  ipcMain.handle(PREFIX+'recover-reconstruction',async(event,...args)=>{
    const s=current(event),request=recoveryRequest(s.recoveryInspection),discardStage=args[0];
    if(args.length!==1||typeof discardStage!=='boolean'||s.root?.status!=='classified'||request?.kind!=='recover_reconstruction'||discardStage&&!request.inspection.stagePresent)throw Error('Fresh V4 recovery inspection required.');
    request.discardStage=discardStage;
    const i=request.inspection,detail=['Operation: '+i.operationId,...i.steps.map(s=>s.kind+': '+s.source+' → '+s.destination+' ('+s.outcome+')'),
      i.stagePresent?(discardStage?'Discard only the verified unpublished staging tree.':'Retain unpublished staging and its recovery evidence; replay remains blocked.'):null,
      'No publication, archiving or restoration move will be repeated.'].filter(Boolean).join('\n');
    return run(s,()=>v4Execute(event,s,request,{title:'Recover reconstruction operation',message:i.stagePresent&&!discardStage?'Retain verified unpublished staging?':'Settle the verified operation?',detail}));
  });
  ipcMain.handle(PREFIX+'recover',async(event,...args)=>{
    if(args.length)throw Error('Invalid recovery arguments.');
    const s=current(event);
    return run(s,async()=>{
      const inspection=s.recoveryInspection,request=recoveryRequest(inspection);
      if(s.root?.status!=='classified'||!request||request.kind==='recover_reconstruction')throw Error('Fresh classified recovery inspection required.');
      if(request.kind==='recover_track_recovery')return executeTrackRecovery(event,s,request,['Recording: '+inspection.recordingIdentity.filename,'Operation: '+inspection.operationId,'Outcome: '+inspection.outcome,'Remove only verified temporary replacement evidence; do not publish staged content or repeat the mutation.'].join('\n'));
      const configuredRoot=getRecordingRoot();
      if(typeof configuredRoot!=='string'||!path.win32.isAbsolute(configuredRoot))throw Error('Trusted recording root unavailable.');
      const detail=['Folder: '+inspection.folderName,'Operation: '+inspection.operationId,'Phase: '+inspection.phase,'Classified outcome: '+inspection.outcome,
        ...(request.kind==='recover_identity'?['Proposed UUID: '+inspection.proposedSessionId,'Established UUID: '+(inspection.establishedSessionId??'None')]:[]),
        ...(request.disposition==='retain_unpublished'?['Unpublished artwork will be retained as evidence, not published.']:[]),
        'This settles the classified operation; it does not repeat the original mutation.',
        'Confirm only if the previous owner has stopped and no other program or recovery session is changing these files.'].join('\n');
      const accepted=await confirmOperation(s.view,{title:'Recover interrupted management operation',message:'Settle the classified interrupted operation?',detail});
      current(event);
      if(accepted!==true)return {status:'cancelled'};
      if(getRecordingRoot()!==configuredRoot||s.recoveryInspection!==inspection)throw Error('Management conditions changed.');
      const recovery={confirmationId:randomUUID(),operationId:inspection.operationId,inspectionRevision:inspection.inspectionRevision,
        ...(request.kind==='recover_artwork'?{artworkDisposition:request.disposition}:{}),
        ...(request.kind==='recover_identity'?{identityOutcome:{proposedSessionId:inspection.proposedSessionId,establishedSessionId:inspection.establishedSessionId,outcome:inspection.outcome}}:{})};
      const evidence={root:path.win32.resolve(configuredRoot),conditionsId:randomUUID(),method:'single_user_authorized',recovery};
      s.recoveryInspection=null;s.acceptedAssessment=null;s.acceptedPreview=null;s.lastAssessment=null;
      try{
        const result=await backend.executeManagement(request,()=>{
          if(backend.child!==s.child||getRecordingRoot()!==configuredRoot)throw Error('Management ownership changed.');
          return evidence;
        });
        const r=result?.result;
        if(result?.kind!==request.kind||r?.operationId!==inspection.operationId||r.folderName!==inspection.folderName||r.outcome!==inspection.outcome||!revision(r.historySha256)||
          (request.kind==='recover_identity'?(r.recordingFilename!==inspection.recordingFilename||r.proposedSessionId!==inspection.proposedSessionId||r.establishedSessionId!==inspection.establishedSessionId):r.sessionId!==inspection.sessionId))
          throw Error('Unverified recovery completion.');
        // The lifecycle independently verified the settled root and refreshed
        // its full catalog before returning. History navigation is optional.
        s.root=rootSummary({status:'idle',reason:null});s.renameMode=false;
        try{
          const catalog=await fetchCatalog(s.origin);live(s.view,s.child);
          const matches=Array.isArray(catalog?.recordings)?catalog.recordings.filter(x=>x.folderName===r.folderName&&basename(x.name)&&/\.jsonl$/i.test(x.name)):[];
          if(matches.length===1&&(request.kind!=='recover_identity'||matches[0].name===r.recordingFilename)){
            const audioChoice=s.selection?.name===matches[0].name?s.selection.audioChoice:null;
            s.selection={kind:'recording',name:matches[0].name,audioChoice,displayName:r.folderName};s.selectionError=null;
          }
        }catch{/* Settled recovery is not undone by optional catalog presentation. */}
        return {status:'completed',kind:request.kind,operationId:r.operationId,outcome:r.outcome,root:s.root,selection:s.selection,selectionError:s.selectionError,renameMode:false};
      }catch(error){
        s.root={status:'error',reason:'Recovery not verified. Stop and reopen the dashboard for fresh inspection. Preserve all evidence.'};
        return {status:'unverified',reason:String(error.message??error),root:s.root};
      }
    });
  });
  ipcMain.handle(PREFIX+'establish-identity',(event,...args)=>mutate(event,'establishIdentity',args));
  ipcMain.handle(PREFIX+'rename',(event,...args)=>mutate(event,'rename',args));
  ipcMain.handle(PREFIX+'publish-artwork',(event,...args)=>mutate(event,'previewArtwork',args));
  ipcMain.handle(PREFIX+'open-calibration',async(event,...args)=>{
    if(args.length)throw Error('Invalid calibration navigation arguments.');
    const s=current(event);if(s.pending)throw Error('Wait for the current inspection to finish.');
    const a=requireAssessment(s,'calibrationMode');
    if(!canReturnToCalibration(s)||a.recordingFilename!==s.selection.name)throw Error('Load and inspect the recording before opening calibration tools.');
    // Keep the admitted replay position/speed, but deliberately use the exact
    // inspected audio instead of any prior choice or playback history hint.
    const saved={...s.restore,payload:{filename:a.recordingFilename,audioMode:'versioned',audioChoice:a.health.audioValidation.filename}};
    return returnToReplay(s,saved);
  });
  async function returnToReplay(s,override){
    await run(s,async()=>{
      await closeAudition(s);
      const saved=override??s.restore;s.restore=null; // One attempt; never retry an uncertain command.
      if(saved){
        try{
          if(s.root?.status!=='idle')throw Error('Recording management evidence is not settled.');
          await restoreReplay(s.origin,saved,commandReplay,()=>live(s.view,s.child));
        }catch(error){
          live(s.view,s.child);
          await reportRestoreFailure(s.view,String(error.message??error).slice(0,500));
        }
      }
      live(s.view,s.child);await s.view.loadURL(s.origin);
    });
    if(session===s)session=null;
    return true;
  }
  ipcMain.handle(PREFIX+'back',async(event,...args)=>{
    if(args.length)throw Error('Invalid management navigation arguments.');
    const s=current(event);if(s.pending)throw Error('Wait for the current inspection to finish.');
    return returnToReplay(s);
  });
  return checkpointReplay;
}
module.exports={installManagementIpc,snapshotSelection,assessmentSummary,extent,PAGE_URL};
