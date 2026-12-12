import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { execFileSync } from 'node:child_process';
import { resolveS3DecoderPaths, S3DecoderExecution } from './s3-audio-decoder-runtime';
import { createHash } from 'node:crypto';
import * as http from 'node:http';
import { resolveS3RecordingSession } from './s3-recording-session-resolver';
import { sourceGuard, readS3RecordingSyncVersioned } from './s3-recording-sync-persistence';
import { assertS3CalibrationWriteClear } from './s3-calibration-write-admission';
import { telemetryIdentity, saveS3RecordingSync } from './s3-recording-sync-contract';
import { inspectS3ReconstructionAudio } from './s3-composite-recording-replay';
import { admitS3HistoricalAudio } from './s3-flac-decoder-compatibility';
import type { S3FlacCompatibilityAdmission } from './s3-flac-decoder-compatibility';
import { reconstructionFileStamp, reconstructionDirectoryStamp } from './s3-recording-reconstruction-contract';
import { buildS3RecordingWaveform } from './s3-recording-waveform';
import type { S3WaveformLevel } from './s3-recording-waveform';
import { S3SessionCompressedWaveform } from './s3-session-compressed-waveform';
import { StageS3OfflineRecordingReplay } from './s3-offline-recording-replay';
import { selectS3SupportedRecordingAudio } from './s3-supported-recording-audio';
import { reportS3Indeterminate } from './s3-processing-progress';
import type { S3ProgressSink } from './s3-processing-progress';
import type { S3SyncAudioIdentity } from './s3-recording-sync-v2';
import type { S3VersionedRecordingSync } from './s3-recording-sync-persistence';
import type { S3ManagementProgressSink } from './s3-management-progress';
import { reportManagementProgress } from './s3-management-progress';

// Read-only, operation-scoped preview. No accepted alignment, publication
// authority, or persisted files. One measured overview for the shared audio.
export type S3ReconstructionPreviewRequest=Readonly<{owner:string;audio:string;segments:readonly string[]}>;
type Track=Readonly<{deck:string;title:string|null;artist:string|null;loaded:boolean;faderPosition:number|null}>;
type Segment=Readonly<{name:string;folderName:string|null;durationNs:string;completion:'finished'|'interrupted';
    startUtc:string|null;startUtcNs:string|null;startTracks:readonly Track[];endTracks:readonly Track[];startTrackSampleNs:string;
    anchorOffsetNs:string|null;anchorReason:string;calibrationOffsetNs:string|null;calibrationReason:string;
    telemetryIdentity:ReturnType<typeof telemetryIdentity>}>;
export type S3ReconstructionPreview=Readonly<{status:'refused';reason:string}>|Readonly<{
    status:'available';owner:string;audio:string;kind:'wav'|'flac';sampleRate:number;sampleFrames:number;channels:number;
    durationNs:string;framesPerBin:number;peaks:readonly number[];segments:readonly Segment[];audioIdentity:S3SyncAudioIdentity}>;
const TAG='S3_RECONSTRUCTION_PREVIEW_V1',BILLION=1_000_000_000n,MAX_BINS=32768;
const selector=(v:unknown):v is string=>typeof v==='string'&&v.length<=255&&/^StageS3-[A-Za-z0-9._-]+\.jsonl$/.test(v)&&!/[\r\n]/.test(v);
const audioName=(v:unknown):v is string=>typeof v==='string'&&v.length<=255&&/^.+\.(wav|flac)$/i.test(v)&&!/[\\/:\x00-\x1f\x7f]/.test(v);
export function parseS3ReconstructionPreviewRequest(value:unknown):S3ReconstructionPreviewRequest{
    assert.ok(value&&typeof value==='object'&&!Array.isArray(value),'reconstruction_preview_request_invalid');
    const v=value as Record<string,unknown>;
    assert.deepEqual(Object.keys(v).sort(),['audio','owner','segments'],'reconstruction_preview_request_invalid');
    assert.ok(selector(v.owner)&&audioName(v.audio)&&Array.isArray(v.segments)&&v.segments.length>=2&&v.segments.length<=32&&
        v.segments.every(selector)&&new Set(v.segments).size===v.segments.length,'reconstruction_preview_selection_invalid');
    return {owner:v.owner,audio:v.audio,segments:[...v.segments]};
}
// The live recorder writes canonical ISO UTC on recordingStarted (millisecond
// precision). Its event-local elapsed time is zero. Do not parse the folder
// name, infer nanosecond wall time, or use creation/modified timestamps.
function startTime(file:string):{utc:string;ns:string}|null{
    const fd=fs.openSync(file,'r');
    try{
        const buffer=Buffer.alloc(256*1024+1);let n=0;
        while(n<buffer.length){const read=fs.readSync(fd,buffer,n,buffer.length-n,n);if(!read)break;n+=read;if(buffer.subarray(0,n).indexOf(10)>=0)break;}
        const end=buffer.subarray(0,n).indexOf(10);if(end<0)return null;
        const row=JSON.parse(buffer.subarray(0,end).toString('utf8'));
        if(row?.kind!=='recordingStarted'||row.generation!==1||row.localElapsedNs!=='0'||typeof row.utc!=='string'||
            !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(row.utc))return null;
        const ms=Date.parse(row.utc);if(!Number.isSafeInteger(ms)||ms<0||new Date(ms).toISOString()!==row.utc)return null;
        return {utc:row.utc,ns:(BigInt(ms)*1_000_000n).toString()};
    }catch{return null;}finally{fs.closeSync(fd);}
}
function boundedPeaks(levels:readonly S3WaveformLevel[],channels:number,sampleFrames:number):{framesPerBin:number;peaks:number[]}{
    const l=levels.find(x=>x.binCount<=MAX_BINS);assert.ok(l&&l.binCount>0&&l.binCount===Math.ceil(sampleFrames/l.framesPerBin)&&
        l.peaks.length===l.binCount*channels*2,'reconstruction_waveform_extent_mismatch');
    const peaks:number[]=[];
    for(let i=0;i<l.binCount;i++){
        let lo=Infinity,hi=-Infinity;
        for(let c=0;c<channels;c++){const p=(i*channels+c)*2;lo=Math.min(lo,l.peaks[p]);hi=Math.max(hi,l.peaks[p+1]);}
        assert.ok(Number.isFinite(lo)&&Number.isFinite(hi)&&lo<=hi&&lo>=-1.000001&&hi<=1.000001,'reconstruction_waveform_invalid_peak');
        peaks.push(lo,hi);
    }
    return {framesPerBin:l.framesPerBin,peaks};
}
async function sameAudio(sync:S3VersionedRecordingSync,audio:S3SyncAudioIdentity,execution:S3DecoderExecution|undefined,admissions:S3FlacCompatibilityAdmission[]):Promise<boolean>{
    const binding=sync.version===1?sync.wav:sync.audio;
    if(binding.sha256!==audio.sha256||binding.bytes!==audio.bytes||binding.sampleRate!==audio.sampleRate||binding.sampleFrames!==audio.sampleFrames)return false;
    if(sync.version===1)return audio.kind==='wav';
    // The established shared-audio filename exception is restricted to this
    // anchor boundary. All other identity fields remain bound.
    try{const admission=await admitS3HistoricalAudio(sync.audio,audio,execution,undefined,'shared_audio');
        if(admission)admissions.push(admission);return true;}catch{return false;}
}
function emptyDeckTracks():Track[]{
    return ['A','B','C','D'].map<Track>(deck=>({deck,title:null,artist:null,loaded:false,faderPosition:null}));
}
async function prepare(root:string,request:S3ReconstructionPreviewRequest,decoderDirectory?:string,progress?:S3ProgressSink):Promise<S3ReconstructionPreview>{
    let stage='source_admission';
    try{
        const r=parseS3ReconstructionPreviewRequest(request);
        const rootStamp=reconstructionDirectoryStamp(root);
        const admitted=new Map([...new Set([r.owner,...r.segments])].map(name=>{
            const resolved=resolveS3RecordingSession(root,{name});assert.ok(resolved.status==='available','reconstruction_source_unavailable');
            const session=resolved.session,folder=path.dirname(session.fullPath),fileStamp=reconstructionFileStamp(session.fullPath),dirStamp=reconstructionDirectoryStamp(folder);
            return [name,{session,folder,fileStamp,dirStamp}] as const;
        }));
        const owner=admitted.get(r.owner)!;
        assert.ok(owner.session.folderName!==null,'reconstruction_audio_owner_unavailable');
        const {found,guard}=sourceGuard(root,owner.session.fullPath,r.audio);
        assert.ok(guard&&found.selectedPath&&found.selected&&(found.selected.formatHint==='wav'||found.selected.formatHint==='flac'),'reconstruction_audio_unavailable');
        const audioFile=found.selectedPath;
        const admissions:S3FlacCompatibilityAdmission[]=[];
        const execution=found.selected.formatHint==='flac'&&decoderDirectory?S3DecoderExecution.capture(decoderDirectory):undefined;
        const verify=()=>{
            execution?.verify();
            for(const admission of admissions)admission.verify();
            assert.equal(reconstructionDirectoryStamp(root),rootStamp,'reconstruction_root_changed');
            guard.verify();
            for(const {session,folder,fileStamp,dirStamp} of admitted.values()){
                assert.equal(reconstructionFileStamp(session.fullPath),fileStamp,'reconstruction_telemetry_changed');
                assert.equal(reconstructionDirectoryStamp(folder),dirStamp,'reconstruction_folder_changed');
            }
        };
        verify();stage='audio_qualification';reportS3Indeterminate(progress,'probe_audio');
        const audio=await inspectS3ReconstructionAudio(audioFile,decoderDirectory,undefined,progress);
        assert.ok(audio.kind==='wav'||audio.kind==='flac');verify();
        stage='waveform';let waveform:{framesPerBin:number;peaks:number[]};
        if(audio.kind==='wav'){
            const w=buildS3RecordingWaveform(root,owner.session.fullPath,r.audio,progress);
            assert.equal(w.filename,audio.filename);assert.equal(w.format.sampleFrames,audio.sampleFrames);
            assert.equal(w.format.sampleRate,audio.sampleRate);assert.equal(w.format.channels,audio.channels);
            waveform=boundedPeaks(w.levels,audio.channels,audio.sampleFrames);
        }else{
            assert.ok(decoderDirectory,'compressed_decoder_unavailable');
            const w=await S3SessionCompressedWaveform.open(root,owner.session.fullPath,r.audio,decoderDirectory,undefined,progress);
            try{
                const overview=w.overview(),t=overview.audit.decoded.timeline;
                assert.equal(overview.filename,audio.filename);assert.equal(t.sampleFrames,audio.sampleFrames);
                assert.equal(t.sampleRate,audio.sampleRate);assert.equal(t.channels,audio.channels);
                const audit=overview.audit,e=audit.decoded;
                assert.equal(e.timelinePolicy,audio.timelinePolicy);assert.equal(audit.extentEvidence,audio.extentEvidence);
                assert.deepEqual({version:e.decoderVersion,name:e.decoderName,configurationSha256:createHash('sha256').update(e.decoderConfiguration).digest('hex'),
                    nativeSampleFormat:audit.nativeSampleFormat,flacDeclaredFrames:audit.flacDeclaredFrames,mp3TrimmedFrames:audit.mp3TrimmedFrames},audio.decoder,'reconstruction_waveform_decoder_changed');
                verify();waveform=boundedPeaks(overview.levels,audio.channels,audio.sampleFrames);
            }finally{await w.close();}
        }
        verify();const segments:Segment[]=[];const hashes=new Set<string>();
        for(const name of r.segments){
            stage='telemetry_validation';reportS3Indeterminate(progress,'validate_telemetry');
            const {session,folder}=admitted.get(name)!;
            const identity=telemetryIdentity(session.fullPath);assert.equal(identity.bytes,session.bytes);
            if(session.identity)assert.deepEqual(session.identity.telemetry,{filename:identity.filename,bytes:identity.bytes,sha256:identity.sha256});
            assert.ok(!hashes.has(identity.sha256),'reconstruction_duplicate_telemetry');hashes.add(identity.sha256);
            const header=startTime(session.fullPath),duration=BigInt(identity.durationNs);
            stage='track_boundaries';reportS3Indeterminate(progress,'analyse_evidence');
            // Observe accepted track loads during the existing indexed scan.
            // Decks may first load at different times; these are identification
            // summaries, not simultaneous boundary snapshots or audible state.
            const startTracks=emptyDeckTracks(),endTracks=emptyDeckTracks();
            let startAt=duration;
            const replay=new StageS3OfflineRecordingReplay(session.fullPath,true,'indexed',(deck,track,atNs)=>{
                const i=startTracks.findIndex(d=>d.deck===deck);
                const observed:Track={deck,...track,loaded:true};
                if(!startTracks[i].loaded)startTracks[i]=observed;
                endTracks[i]=observed;
                if(atNs<startAt)startAt=atNs;
            });
            replay.assertIndexedSourceBinding(identity);assert.equal(replay.durationNs,duration);
            // Retain the existing display field as the earliest accepted
            // load on any deck (zero when none); never a shared snapshot time.
            if(!startTracks.some(d=>d.loaded))startAt=0n;
            verify();
            // A saved offset is independent of UTC-anchor eligibility.
            stage='anchor_validation';let calibrationOffsetNs:string|null=null,calibrationReason='no_matching_saved_calibration';
            if(session.folderName!==null){
                try{
                    assertS3CalibrationWriteClear(folder);
                    const candidates=selectS3SupportedRecordingAudio(root,session.fullPath).candidates.filter(c=>c.formatHint===audio.kind&&c.bytes===audio.bytes);
                    for(const c of candidates){
                        const saved=await readS3RecordingSyncVersioned(root,session.fullPath,c.filename,decoderDirectory,undefined,progress);
                        if(saved.status!=='available'||!await sameAudio(saved.sync,audio,execution,admissions))continue;
                        if(saved.sync.calibration.rateCorrectionPpb!==0){if(calibrationOffsetNs===null)calibrationReason='nonzero_drift_not_supported';continue;}
                        assert.deepEqual(saved.sync.telemetry,identity,'reconstruction_anchor_telemetry_changed');
                        const offset=saved.sync.calibration.offsetNs;
                        const start=-BigInt(offset),audioEnd=BigInt(audio.sampleFrames)*BILLION/BigInt(audio.sampleRate);
                        if(start>=audioEnd||start+duration<=0n){if(calibrationOffsetNs===null)calibrationReason='saved_calibration_outside_shared_audio';continue;}
                        if(calibrationOffsetNs!==null&&calibrationOffsetNs!==offset){calibrationOffsetNs=null;calibrationReason='conflicting_saved_calibrations';break;}
                        calibrationOffsetNs=offset;calibrationReason='validated_zero_drift';
                    }
                    assertS3CalibrationWriteClear(folder);
                }catch{calibrationOffsetNs=null;calibrationReason='saved_calibration_unverified_or_pending';}
            }
            const anchorOffsetNs=header?calibrationOffsetNs:null;
            const anchorReason=header?(calibrationReason==='nonzero_drift_not_supported'?'nonzero_drift_not_supported_for_automatic_alignment':calibrationReason):'recording_start_utc_unavailable';
            verify();segments.push({name,folderName:session.folderName,durationNs:identity.durationNs,completion:identity.completion??'finished',
                startUtc:header?.utc??null,startUtcNs:header?.ns??null,startTracks,endTracks,startTrackSampleNs:startAt.toString(),anchorOffsetNs,anchorReason,
                calibrationOffsetNs,calibrationReason,telemetryIdentity:identity});
        }
        stage='final_verification';reportS3Indeterminate(progress,'finalize_calibration');verify();
        for(const [name,{session}] of admitted){const again=resolveS3RecordingSession(root,{name});assert.ok(again.status==='available');assert.deepEqual(again.session,session);}
        verify();return {status:'available',owner:r.owner,audio:r.audio,kind:audio.kind,sampleRate:audio.sampleRate,sampleFrames:audio.sampleFrames,channels:audio.channels,
            durationNs:(BigInt(audio.sampleFrames)*BILLION/BigInt(audio.sampleRate)).toString(),...waveform,segments,audioIdentity:audio};
    }catch(error){
        // Stage names aid troubleshooting without exposing local paths or
        // promoting partially examined data to alignment evidence.
        const message=error instanceof Error?error.message:'';
        return {status:'refused',reason:stage+(/^[a-z][a-z0-9_]{2,100}$/.test(message)?': '+message:'_unverified')};
    }
}
export function previewS3ReconstructionInWorker(root:string,request:S3ReconstructionPreviewRequest,decoderDirectory?:string,progress?:S3ManagementProgressSink):Promise<S3ReconstructionPreview>{
    const selection=parseS3ReconstructionPreviewRequest(request);
    return new Promise((resolve,reject)=>{
        const worker=new Worker(__filename,{workerData:{tag:TAG,root,request:selection,decoderDirectory}});
        let result:S3ReconstructionPreview|null=null,failure:Error|null=null;
        worker.on('message',m=>{
            if(m?.kind==='progress'){if(!result&&!failure)reportManagementProgress(progress,m.value);return;}
            if(result||m?.kind!=='result'||!['available','refused'].includes(m.value?.status)){failure??=Error('reconstruction_preview_worker_protocol');return;}
            result=m.value;
        });
        worker.once('error',e=>{failure??=e;});
        // Like the existing management workers, wait for real exit/drain.
        worker.once('exit',code=>{if(failure)reject(failure);else if(code!==0||!result)reject(Error('reconstruction_preview_worker_exit_unverified'));else resolve(result);});
    });
}
// Exercise the actual management lifecycle and original-byte delivery on a
// tiny disposable recording. No real root, hardware or persisted mutation.
async function testAudition(root:string,request:S3ReconstructionPreviewRequest,wav:Buffer):Promise<void>{
    const {S3DashboardManagementLifecycle}=await import('./s3-dashboard-management-lifecycle');
    const {S3ReplayLifecycleAdmission}=await import('./s3-replay-lifecycle-admission');
    const gate=new S3ReplayLifecycleAdmission();let unloads=0;
    const management=new S3DashboardManagementLifecycle(root,{verify:()=>{}},gate,()=>{unloads++;},()=>{},
        {settingsFile:path.join(root,'test-settings.json')});
    const server=http.createServer((req,res)=>management.serveReconstructionAudition(req,res,req.url??''));
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    try{
        const address=server.address();assert.ok(address&&typeof address!=='string');const base='http://127.0.0.1:'+address.port;
        const preview=await management.reconstructionPreview(request);assert.equal(preview.status,'available',JSON.stringify(preview));
        assert.ok(preview.status==='available'&&typeof preview.auditionPath==='string');
        assert.ok(preview.draftId);
        assert.equal((await management.applyReconstructionCalibrations(preview.draftId)).status,'refused');
        const url=base+preview.auditionPath;
        assert.equal((await fetch(base+'/api/reconstruction/audition/not-a-capability')).status,404);
        const head=await fetch(url,{method:'HEAD'});assert.equal(head.status,200);assert.equal(head.headers.get('content-length'),String(wav.length));
        assert.equal(head.headers.get('cross-origin-resource-policy'),'cross-origin');
        const response=await fetch(url,{headers:{Range:'bytes=44-59'}});assert.equal(response.status,206);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()),wav.subarray(44,60));
        assert.equal((await fetch(url,{method:'POST'})).status,405);
        assert.equal((await fetch(url,{headers:{Range:'bytes=99999999-'}})).status,416);
        assert.deepEqual(await management.closeReconstructionAudition(),{status:'closed'});
        assert.equal((await management.applyReconstructionCalibrations(preview.draftId)).status,'refused');
        assert.equal((await fetch(url)).status,404);assert.ok(management.replayAllowed);
        const next=await management.reconstructionPreview(request);assert.ok(next.status==='available'&&typeof next.auditionPath==='string');
        assert.notEqual(next.auditionPath,preview.auditionPath);
        await management.reconstructionSources(null);assert.equal((await fetch(base+next.auditionPath)).status,404);
        const last=await management.reconstructionPreview(request);assert.ok(last.status==='available'&&typeof last.auditionPath==='string');
        await management.beginShutdown();management.assertShutdownDrained();
        assert.equal((await fetch(base+last.auditionPath)).status,404);assert.ok(unloads>=5);
        console.log('R9C audition: exact WAV byte ranges, private capability, explicit close, management retirement and verified shutdown PASS');
    }finally{await management.beginShutdown();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
}
// Disposable test fixture: the second recording has no usable UTC anchor,
// but an independently saved calibration against identical audio is valid.
async function testSavedCalibrationApplication(root:string,request:S3ReconstructionPreviewRequest,wav:Buffer):Promise<void>{
    const {S3DashboardManagementLifecycle}=await import('./s3-dashboard-management-lifecycle');
    const {S3ReplayLifecycleAdmission}=await import('./s3-replay-lifecycle-admission');
    const second=path.join(root,request.segments[1].slice(0,-6),request.segments[1]);
    const folder=path.dirname(second),sidecar=path.join(folder,'sync.json');
    const lines=fs.readFileSync(second,'utf8').trimEnd().split('\n');
    const header=JSON.parse(lines[0]);delete header.utc;lines[0]=JSON.stringify(header);
    fs.writeFileSync(second,lines.join('\n')+'\n');
    fs.writeFileSync(path.join(folder,request.audio),wav); // test-owned fixture only
    const save=(offsetNs:string)=>saveS3RecordingSync(root,second,{method:'manual_offset',offsetNs,rateCorrectionPpb:0},request.audio);
    save('-1000000000');
    const originalSync=fs.readFileSync(sidecar),originalTelemetry=fs.readFileSync(second);
    const management=new S3DashboardManagementLifecycle(root,{verify:()=>{}},new S3ReplayLifecycleAdmission(),()=>{},()=>{},
        {settingsFile:path.join(root,'test-settings.json')});
    try{
        const prepared=await management.reconstructionPreview(request);
        assert.ok(prepared.status==='available'&&prepared.draftId,JSON.stringify(prepared));
        assert.equal(prepared.segments[1].startUtcNs,null);assert.equal(prepared.segments[1].anchorOffsetNs,null);
        assert.equal(prepared.segments[1].calibrationOffsetNs,'-1000000000');
        const ready=await management.applyReconstructionCalibrations(prepared.draftId);
        assert.deepEqual(ready,{status:'ready',draftId:prepared.draftId,positions:[
            {name:request.segments[0],startNs:'0'},{name:request.segments[1],startNs:'1000000000'}]});
        assert.deepEqual(fs.readFileSync(sidecar),originalSync);assert.deepEqual(fs.readFileSync(second),originalTelemetry);
        assert.deepEqual(fs.readFileSync(path.join(folder,request.audio)),wav);
        // Only this synthetic sidecar is replaced to exercise overlap refusal.
        await management.closeReconstructionAudition();fs.unlinkSync(sidecar);save('-500000000');
        const conflict=await management.reconstructionPreview(request);
        assert.ok(conflict.status==='available'&&conflict.draftId,JSON.stringify(conflict));
        assert.equal((await management.applyReconstructionCalibrations(prepared.draftId)).status,'refused');
        const refused=await management.applyReconstructionCalibrations(conflict.draftId);
        assert.equal(refused.status,'refused');assert.ok(refused.status==='refused'&&refused.reason.includes('overlap'));
        assert.deepEqual(await management.applyReconstructionCalibrations(conflict.draftId),refused);
        fs.appendFileSync(second,'\n');
        const stale=await management.applyReconstructionCalibrations(conflict.draftId);
        assert.ok(stale.status==='refused'&&stale.reason.includes('changed'));
        assert.equal((await management.applyReconstructionCalibrations(conflict.draftId)).status,'refused');
        assert.ok(management.replayAllowed);
        console.log('R9C saved calibration application: PASS (UTC independence, exact offsets, R8 overlap refusal, stale generation/source, original preservation)');
    }finally{await management.beginShutdown();}
}
// Exercise the existing versioned replay calibration service against a second
// recording with NO audio copy. Only the draft receives accepted offsets.
async function testIndividualCalibrationTransition(root:string,request:S3ReconstructionPreviewRequest):Promise<void>{
    const {S3DashboardManagementLifecycle}=await import('./s3-dashboard-management-lifecycle');
    const {S3ReplayLifecycleAdmission}=await import('./s3-replay-lifecycle-admission');
    const {S3VersionedReplayDashboardAudio}=await import('./s3-versioned-replay-dashboard-audio');
    const gate=new S3ReplayLifecycleAdmission(),api=new S3VersionedReplayDashboardAudio(root,root,{platform:'win32',electron:'45.5.0',chrome:'156.0.8078.109'});
    const management=new S3DashboardManagementLifecycle(root,{verify:()=>{}},gate,()=>management.retireReconstructionAudition(),
        ()=>gate.retire(()=>api.reset()),{settingsFile:path.join(root,'test-settings.json')});
    const transport={state:'paused' as const,speed:1 as const,elapsedNs:0n,durationNs:1000000000n};
    const name=request.segments[1],selected=resolveS3RecordingSession(root,{name});assert.ok(selected.status==='available');
    const original=fs.readFileSync(selected.session.fullPath),folder=path.dirname(selected.session.fullPath),entries=fs.readdirSync(folder).sort();
    let token=20;
    const open=(id:string,startNs:string|null)=>management.openIndividualCalibration(id,name,startNs,context=>{
        api.startReconstruction(context,++token);assert.ok(api.status(transport)?.preview);return token;
    });
    const finish=(id:string,revision:number|null)=>management.finishIndividualCalibration(id,token,revision,(t,r)=>api.acceptReconstruction(t,r));
    const offset=()=>api.status(transport)?.preview?.draft.calibration.offsetNs;
    try{
        const preview=await management.reconstructionPreview(request);
        assert.ok(preview.status==='available'&&preview.draftId&&preview.auditionPath);
        const id=preview.draftId;
        await assert.rejects(management.openIndividualCalibration(id,'unselected.jsonl','0',()=>0),/not_selected/);
        const opened=await open(id,'1000000000');assert.deepEqual(opened,{status:'opened',draftId:id,name,sessionToken:token});
        assert.ok(management.individualCalibrationActive&&gate.admitting);assert.equal(offset(),'-1000000000');
        const p=api.status(transport)!.preview!;
        await api.execute('/api/replay/versioned/offset',{sessionToken:token,revision:p.revision,offsetSeconds:'-1.000000001'},transport);
        await assert.rejects(finish(id,p.revision),/stale/);assert.ok(management.individualCalibrationActive);
        const returned=await finish(id,api.status(transport)!.preview!.revision);
        assert.deepEqual(returned.receipt,{draftId:id,name,offsetNs:'-1000000001'});
        assert.ok(returned.draftAvailable&&returned.auditionPath&&returned.auditionPath!==preview.auditionPath);
        assert.ok(!api.active&&!management.individualCalibrationActive&&gate.admitting);
        assert.deepEqual(await management.applyReconstructionCalibrations(id),{status:'ready',draftId:id,positions:[{name:request.owner,startNs:'0'},{name,startNs:'1000000001'}]});
        assert.equal((await open(id,'0')).status,'opened');assert.equal(offset(),'-1000000001');
        const q=api.status(transport)!.preview!;
        await api.execute('/api/replay/versioned/nudge',{sessionToken:token,revision:q.revision,deltaMs:10},transport);
        const cancelled=await finish(id,null);assert.equal(cancelled.receipt,null);assert.ok(cancelled.draftAvailable&&cancelled.auditionPath!==returned.auditionPath);
        assert.equal((await open(id,'0')).status,'opened');assert.equal(offset(),'-1000000001');await finish(id,null);
        const refused=await management.openIndividualCalibration(id,name,'0',()=>{throw Error('synthetic activation refusal');});
        assert.ok(refused.status==='refused'&&refused.draftAvailable&&refused.auditionPath&&gate.admitting&&!api.active);
        assert.equal((await open(id,'0')).status,'opened');await management.closeReconstructionAudition();
        assert.ok(!management.individualCalibrationActive&&!api.active);
        assert.equal((await management.applyReconstructionCalibrations(id)).status,'refused');
        assert.deepEqual(fs.readdirSync(folder).sort(),entries);assert.deepEqual(fs.readFileSync(selected.session.fullPath),original);
        console.log('R9C individual calibration transitions: PASS (draft retained, exact revision, cancel, activation refusal, fresh audition, ordinary retirement)');
    }finally{await management.beginShutdown();}
}
async function testIndividualCalibration(root:string,request:S3ReconstructionPreviewRequest,decoderDirectory?:string):Promise<void>{
    const {S3ReconstructionCalibrationDraft}=await import('./s3-reconstruction-calibration-draft');
    const {S3VersionedReplayDashboardAudio}=await import('./s3-versioned-replay-dashboard-audio');
    const owner=resolveS3RecordingSession(root,{name:request.owner});assert.ok(owner.status==='available');
    const bound=sourceGuard(root,owner.session.fullPath,request.audio);assert.ok(bound.guard&&bound.found.selectedPath);
    const capture=S3ReconstructionCalibrationDraft.capture(root,request);
    const measured=await previewS3ReconstructionInWorker(root,request,decoderDirectory);assert.ok(measured.status==='available',JSON.stringify(measured));
    const draft=capture(measured,bound.guard.verify),name=request.segments[1];
    const selected=resolveS3RecordingSession(root,{name});assert.ok(selected.status==='available');
    const folder=path.dirname(selected.session.fullPath),entries=fs.readdirSync(folder).sort();
    const originalTelemetry=fs.readFileSync(selected.session.fullPath),audio=fs.readFileSync(bound.found.selectedPath);
    const ownerSyncFile=path.join(path.dirname(owner.session.fullPath),'sync.json'),ownerSync=fs.readFileSync(ownerSyncFile);
    assert.ok(!fs.existsSync(path.join(folder,request.audio))&&!fs.existsSync(path.join(folder,'sync.json')));
    // Publication may use a valid timeline before individual calibration.
    const placements=[{name,startNs:'1000000000'},{name:request.owner,startNs:'0'}];
    const publication=draft.createPublicationRequest('Publication fixture',placements);
    assert.equal(publication.root,root);assert.equal(publication.sourceRoot,root);
    assert.equal(publication.destinationName,'Publication fixture');assert.equal(publication.audioFile,bound.found.selectedPath);
    assert.deepEqual(publication.manifest.audio,measured.audioIdentity);
    assert.deepEqual(publication.manifest.segments.map(s=>s.telemetry),measured.segments.map(s=>s.telemetryIdentity));
    assert.deepEqual(publication.manifest.segments.map(s=>s.calibration.offsetNs),['0','-1000000000']);
    assert.ok(!fs.existsSync(path.join(root,publication.destinationName)));
    assert.throws(()=>draft.createPublicationRequest('Archive',placements),/reserved_folder_name/);
    assert.throws(()=>draft.createPublicationRequest('archive',placements),/reserved_folder_name/);
    assert.throws(()=>draft.createPublicationRequest('../escape',placements),/invalid_folder_name/);
    assert.throws(()=>draft.createPublicationRequest('Fixture',placements.slice(0,1)),/incomplete_placement/);
    assert.throws(()=>draft.createPublicationRequest('Fixture',[placements[0],placements[0]]),/invalid_selection/);
    assert.throws(()=>draft.createPublicationRequest('Fixture',[{name:'unselected.jsonl',startNs:'0'},placements[0]]),/invalid_selection/);
    assert.throws(()=>draft.createPublicationRequest('Fixture',[{...placements[0],sha256:'invented'},placements[1]]),/invalid_position/);
    assert.throws(()=>draft.createPublicationRequest('Fixture',[{...placements[0],startNs:'01'},placements[1]]),/invalid_start/);
    assert.throws(()=>draft.createPublicationRequest('Fixture',[{...placements[0],startNs:'1000000000\n'},placements[1]]),/invalid_start/);
    assert.throws(()=>draft.createPublicationRequest('Fixture',[{...placements[0],startNs:'999999999'},placements[1]]),/overlap/);
    assert.throws(()=>draft.createPublicationRequest('Fixture',[{...placements[0],startNs:'2000000000'},placements[1]]),/coverage/);
    const clipped=draft.createPublicationRequest('Fixture',[placements[0],{...placements[1],startNs:'-1'}]);
    assert.equal(clipped.manifest.segments[0].calibration.offsetNs,'1');
    assert.ok(clipped.manifest.segments.every(s=>s.trimStartAudioNs===null&&s.trimEndAudioNs===null));
    assert.throws(()=>draft.openCalibration('../unselected.jsonl','0'),/not_selected/);
    assert.throws(()=>draft.openCalibration(name,'2000000000'),/overlap/);
    const api=new S3VersionedReplayDashboardAudio(root,decoderDirectory??root,{platform:'win32',electron:'45.5.0',chrome:'156.0.8078.109'});
    const server=http.createServer((req,res)=>api.serve(req,res,req.url??''));
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    let token=101;
    const transport={state:'paused' as const,speed:1 as const,elapsedNs:500000000n,durationNs:1000000000n};
    const status=()=>api.status(transport)!;
    const command=(action:string,extra:Record<string,unknown>={})=>api.execute('/api/replay/versioned/'+action,{sessionToken:token,...extra},transport);
    try{
        const context=draft.openCalibration(name,'1000000000');
        assert.equal(context.initialOffsetNs,'-1000000000');assert.equal(context.recording,selected.session.fullPath);
        assert.equal(context.audioFile,bound.found.selectedPath);assert.notEqual(context.audioRecording,context.recording);
        assert.throws(()=>draft.openCalibration(request.owner,'0'),/already_open/);
        assert.equal(draft.apply().status,'refused');
        assert.throws(()=>draft.createPublicationRequest('Fixture',placements),/already_open/);
        api.startReconstruction(context,token);
        const state=status(),p=state.preview;assert.ok(p&&p.sync.version===2&&state.reconstructionCalibration);
        assert.deepEqual(p.sync.telemetry,measured.segments[1].telemetryIdentity);assert.deepEqual(p.sync.audio,measured.audioIdentity);
        assert.equal(p.draft.calibration.offsetNs,'-1000000000');assert.equal(state.saved.status,'missing');
        assert.equal(state.plans.preview?.targetSeconds,1.5);assert.equal(state.plans.preview?.shouldPlay,false);
        await assert.rejects(command('save',{revision:p.revision}),/sidecar_write_refused/);
        for(const action of ['begin','automatic','recalibrate'])await assert.rejects(command(action,{offsetSeconds:'0'}),/ordinary_worker_refused/);
        await assert.rejects(command('nudge',{sessionToken:token-1,revision:p.revision,deltaMs:1}),/stale/);
        const opened=(await command('visual/open')) as {result:{recordingFilename:string;audioFilename:string;telemetryDurationNs:string}};
        assert.equal(opened.result.recordingFilename,name);assert.equal(opened.result.audioFilename,request.audio);assert.equal(opened.result.telemetryDurationNs,'1000000000');
        const view=(await command('visual/window',{bins:32,audio:{startFrame:10,endFrame:20},telemetry:{startNs:'0',endNs:'1000000000'}})) as
            {result:{audio:{startFrame:number;endFrame:number;framesPerBin:number;peaks:number[]};telemetry:{endNs:string}}};
        assert.equal(view.result.audio.startFrame,10);assert.equal(view.result.audio.endFrame,20);assert.equal(view.result.audio.framesPerBin,1);
        assert.equal(view.result.audio.peaks.length,40);assert.equal(view.result.telemetry.endNs,'1000000000');
        for(let i=0;i<10;i++)for(let c=0;c<2;c++)for(let k=0;k<2;k++)
            assert.equal(view.result.audio.peaks[i*4+c*2+k],c===1?0:((i+10)%2?12000/32768:-16000/32768));
        const address=server.address();assert.ok(address&&typeof address!=='string');
        const url='http://127.0.0.1:'+address.port+'/api/replay/audio/'+token;
        const media=await fetch(url,{headers:{Range:'bytes=0-19'}});assert.equal(media.status,206);assert.deepEqual(Buffer.from(await media.arrayBuffer()),audio.subarray(0,20));
        await command('nudge',{revision:p.revision,deltaMs:1});const q=status().preview!;
        assert.equal(q.draft.calibration.offsetNs,'-999000000');
        await assert.rejects(api.acceptReconstruction(token,p.revision),/stale/);
        await command('offset',{revision:q.revision,offsetSeconds:'-1.000000001'});const acceptedPreview=status().preview!;
        const receipt=await api.acceptReconstruction(token,acceptedPreview.revision);
        assert.deepEqual(receipt,{draftId:draft.id,name,offsetNs:'-1000000001'});
        assert.throws(()=>context.accept('0'),/stale/);
        await api.reset();assert.equal((await fetch(url)).status,404);
        const next=draft.openCalibration(name,'0');assert.equal(next.initialOffsetNs,'-1000000001');
        api.startReconstruction(next,++token);const previous=status().preview!;
        await command('nudge',{revision:previous.revision,deltaMs:100});await command('cancel');await api.reset();
        const afterCancel=draft.openCalibration(name,'0');assert.equal(afterCancel.initialOffsetNs,'-1000000001');afterCancel.cancel();
        // Combined application remains atomic and independently checks overlap.
        if(measured.segments[0].calibrationOffsetNs===null){const first=draft.openCalibration(request.owner,'0');first.accept('0');}
        assert.deepEqual(draft.apply(),{status:'ready',draftId:draft.id,positions:[{name:request.owner,startNs:'0'},{name,startNs:'1000000001'}]});
        // The current placement, not a differing accepted calibration, is authoritative.
        const finalPlacement=draft.createPublicationRequest('Fixture',placements);
        assert.deepEqual(finalPlacement.manifest.segments.map(s=>s.calibration.offsetNs),['0','-1000000000']);
        assert.deepEqual(draft.apply(),{status:'ready',draftId:draft.id,positions:[{name:request.owner,startNs:'0'},{name,startNs:'1000000001'}]});
        console.log('R9C trusted publication draft: PASS (exact placement, identity binding, overlap and invalid input refusal)');
        const stale=draft.openCalibration(name,'0');draft.invalidate();assert.throws(()=>stale.accept('0'),/stale/);assert.throws(()=>draft.apply(),/stale/);
        assert.deepEqual(fs.readdirSync(folder).sort(),entries);assert.deepEqual(fs.readFileSync(selected.session.fullPath),originalTelemetry);
        assert.throws(()=>draft.createPublicationRequest('Fixture',placements),/stale/);
        assert.deepEqual(fs.readFileSync(ownerSyncFile),ownerSync);assert.deepEqual(fs.readFileSync(bound.found.selectedPath),audio);
        console.log('R9C individual shared '+measured.kind.toUpperCase()+' calibration: PASS (existing replay clock, actual detailed waveform, exact revisions, no sidecar writes, cancellation, draft acceptance and no duplicate audio)');
    }finally{await api.reset();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
}
// Exercise the real dashboard authorization, worker, catalog, and draft
// transition on the same disposable waveform fixture. Native mutation is
// deliberately restricted to the qualified Windows runtime.
async function testDashboardPublication(root:string,request:S3ReconstructionPreviewRequest):Promise<void>{
    if(process.platform!=='win32')return;
    const {S3DashboardManagementLifecycle}=await import('./s3-dashboard-management-lifecycle');
    const {S3ReplayLifecycleAdmission}=await import('./s3-replay-lifecycle-admission');
    const {StageS3CompositeRecordingReplay}=await import('./s3-composite-recording-replay');
    const {randomUUID}=await import('node:crypto');
    const gate=new S3ReplayLifecycleAdmission();let unloads=0,checks=0;
    const management=new S3DashboardManagementLifecycle(root,{verify:()=>{}},gate,()=>{unloads++;},()=>{},
        {settingsFile:path.join(root,'test-settings.json')});
    type Request=import('./s3-dashboard-management-authorization').S3ReconstructionManagementRequest;
    const execute=(request:Request)=>{
        const evidence:import("./s3-dashboard-management-authorization").S3ExclusiveAccessEvidence={root,conditionsId:randomUUID(),method:'single_user_authorized' as const,recovery:null,reconstructionOperation:{confirmationId:randomUUID(),request}};
        return management.execute(request,()=>evidence,async()=>{checks++;});
    };
    const folders=request.segments.map(n=>n.slice(0,-6));
    const before=request.segments.map((n,i)=>fs.readFileSync(path.join(root,folders[i],n)));
    const positions=request.segments.map((name,i)=>({name,startNs:String(i*1000000000)}));
    try{
        const publish=async(destinationName:string,archiveOriginals:boolean)=>{
            const preview=await management.reconstructionPreview(request);assert.ok(preview.status==='available'&&preview.draftId,JSON.stringify(preview));
            const result=await execute({kind:'publish_reconstruction',draftId:preview.draftId,destinationName,archiveOriginals,positions});
            assert.ok(result.kind==='publish_reconstruction'&&!('status' in result.result),JSON.stringify(result));
            assert.equal(result.result.archiveOriginals,archiveOriginals);assert.ok(management.replayAllowed);
            const replay=await StageS3CompositeRecordingReplay.open(result.result.directory);replay.verify();
            assert.deepEqual(result.result.archived,archiveOriginals?folders:[]);
        };
        await publish('Dashboard Keep Originals',false);
        const preview=await management.reconstructionPreview(request);assert.ok(preview.status==='available'&&preview.draftId);
        const conflict=await execute({kind:'publish_reconstruction',draftId:preview.draftId,destinationName:'Dashboard Keep Originals',archiveOriginals:true,positions});
        assert.ok(conflict.kind==='publish_reconstruction'&&'status' in conflict.result&&conflict.result.status==='refused');assert.ok(management.replayAllowed);
        await publish('Dashboard Archive Originals',true);
        const listed=await management.archivedRecordings();assert.ok(listed.status==='available');assert.equal(listed.entries.length,2);
        for(const row of listed.entries){
            assert.ok(!fs.existsSync(path.join(root,row.folderName)));
            const restored=await execute({kind:'restore_archived_recording',recording:row});
            assert.ok(restored.kind==='restore_archived_recording'&&!('status' in restored.result)&&restored.result.outcome==='completed');assert.ok(management.replayAllowed);
        }
        const after=await management.archivedRecordings();assert.ok(after.status==='available'&&after.entries.length===0);
        assert.deepEqual(request.segments.map((n,i)=>fs.readFileSync(path.join(root,folders[i],n))),before);
        assert.ok(unloads>=5&&checks>=5);assert.ok(!fs.readdirSync(root).some(n=>n.startsWith('.s3-')));
        console.log('R9C dashboard V4 publication, clean refusal, archive and restore lifecycle: PASS');
    }finally{await management.beginShutdown();}
}
async function test(decoderDirectory?:string):Promise<void>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'s3-r9c-preview-'));
    try{
        const stems=['StageS3-2000-01-01T00-00-00-000Z-a00003','StageS3-2000-01-01T00-01-00-000Z-a00004'];
        for(let i=0;i<stems.length;i++){
            const stem=stems[i],dir=path.join(root,stem);fs.mkdirSync(dir);
            const rows:Record<string,unknown>[]=[{kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0',utc:`2026-11-26T00:00:0${i}.000Z`}];
            if(i===0){
                const load=(localElapsedNs:string,deck:string,networkPath:string,title:string)=>
                    ({kind:'trackLoaded',generation:1,localElapsedNs,deck,networkPath,title,artist:'Fixture'});
                rows.push(load('1000000','1D','net://ignored','Before connection'),
                    {kind:'connected',generation:1,localElapsedNs:'10000000',deviceToken:'fixture-device'},
                    load('20000000','1C','','Unidentified'),
                    load('100000000','1A','net://first-a','First A'),
                    load('250000000','1B','net://first-b','First B'),
                    load('600000000','1A','net://last-a','Last A'),
                    {kind:'connected',generation:1,localElapsedNs:'800000000',deviceToken:'reconnected-device'});
            }else{
                // A track-free segment still needs a valid connected source
                // for the existing detailed visual calibration index.
                rows.push({kind:'connected',generation:1,localElapsedNs:'10000000',deviceToken:'fixture-second-device'});
            }
            rows.push({kind:'finished',generation:1,recordsBeforeFinish:rows.length,localElapsedNs:'1000000000'});
            fs.writeFileSync(path.join(dir,stem+'.jsonl'),rows.map(x=>JSON.stringify(x)).join('\n')+'\n');
        }
        const frames=88200,wav=Buffer.alloc(44+frames*4);wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);
        wav.writeUInt16LE(1,20);wav.writeUInt16LE(2,22);wav.writeUInt32LE(44100,24);wav.writeUInt32LE(176400,28);wav.writeUInt16LE(4,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(frames*4,40);
        for(let i=0;i<frames;i++)wav.writeInt16LE(i%2?12000:-16000,44+i*4);
        const file=path.join(root,stems[0],'Mix.wav');fs.writeFileSync(file,wav);
        const segments=stems.map(s=>s+'.jsonl'),request={owner:segments[0],audio:'Mix.wav',segments};
        const anchorRecording=path.join(root,stems[0],segments[0]);
        saveS3RecordingSync(root,anchorRecording,{method:'manual_offset',offsetNs:'0',rateCorrectionPpb:0},'Mix.wav');
        const syncBefore=fs.readFileSync(path.join(root,stems[0],'sync.json'));
        const result=await previewS3ReconstructionInWorker(root,request);assert.equal(result.status,'available',JSON.stringify(result));
        if(result.status!=='available')throw Error('preview refused');
        assert.equal(result.audioIdentity.sha256,createHash('sha256').update(wav).digest('hex'));
        assert.equal(result.durationNs,'2000000000');assert.equal(result.segments.length,2);assert.equal(result.segments[0].anchorOffsetNs,'0');assert.equal(result.segments[1].anchorOffsetNs,null);
        assert.equal(BigInt(result.segments[1].startUtcNs!)-BigInt(result.segments[0].startUtcNs!),BILLION);
        assert.ok(result.peaks.some(x=>x<0)&&result.peaks.some(x=>x>0));assert.equal(result.segments[0].startTracks.length,4);
        const first=result.segments[0],empty=result.segments[1];
        assert.equal(first.startTrackSampleNs,'100000000');
        assert.deepEqual(first.startTracks.map(d=>d.title),['First A','First B',null,null]);
        assert.deepEqual(first.endTracks.map(d=>d.title),['Last A','First B',null,null]);
        assert.deepEqual(first.startTracks.map(d=>d.loaded),[true,true,false,false]);
        assert.deepEqual(first.endTracks.map(d=>d.loaded),[true,true,false,false]);
        assert.ok([...empty.startTracks,...empty.endTracks].every(d=>!d.loaded&&d.title===null));
        assert.equal(empty.startTrackSampleNs,'0');
        // The tooltip summary must not alter normal replay state: after the
        // reconnect the live boundary snapshot is correctly empty.
        const ordinary=new StageS3OfflineRecordingReplay(anchorRecording,true,'indexed');
        ordinary.seekTo(0n);assert.ok(ordinary.snapshot().decks.every(d=>d.trackKey===null));
        ordinary.seekTo(250000000n);assert.deepEqual(ordinary.snapshot().decks.map(d=>d.title),['First A','First B',null,null]);
        ordinary.seekTo(ordinary.durationNs);assert.ok(ordinary.snapshot().decks.every(d=>d.trackKey===null));
        console.log('R9C first/last observed tracks per deck: PASS (delayed loads, different first times, ignored invalid loads, reconnect, unused decks and ordinary replay isolation)');
        assert.deepEqual(fs.readFileSync(file),wav);assert.deepEqual(fs.readFileSync(path.join(root,stems[0],'sync.json')),syncBefore);assert.ok(!JSON.stringify(result).includes(root));
        assert.throws(()=>parseS3ReconstructionPreviewRequest({...request,segments:[segments[0],segments[0]]}));
        assert.throws(()=>parseS3ReconstructionPreviewRequest({...request,audio:'../Mix.wav'}));
        assert.throws(()=>parseS3ReconstructionPreviewRequest({...request,path:root}));
        const refused=await previewS3ReconstructionInWorker(root,{...request,audio:'Missing.wav'});assert.equal(refused.status,'refused');
        console.log('R9C measured reconstruction preview: PASS (worker, actual WAV peaks, exact UTC, validated saved anchor, four decks, source preservation and refusal)');
        await testAudition(root,request,wav);
        await testIndividualCalibration(root,request);
        await testIndividualCalibrationTransition(root,request);
        if(decoderDirectory){
            const pair=resolveS3DecoderPaths(decoderDirectory),flac=path.join(root,stems[0],'Mix.flac');
            const env={...process.env};for(const k of Object.keys(env))if(k.toUpperCase()==='FFREPORT')delete env[k];
            execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-i',file,'-c:a','flac',flac],{env,cwd:path.dirname(pair.ffmpeg),windowsHide:true,timeout:30000,maxBuffer:1024*1024});
            const compressedBefore=fs.readFileSync(flac),compressed=await previewS3ReconstructionInWorker(root,{...request,audio:'Mix.flac'},decoderDirectory);
            assert.equal(compressed.status,'available',JSON.stringify(compressed));
            if(compressed.status!=='available')throw Error('FLAC preview refused');
            assert.equal(compressed.kind,'flac');assert.equal(compressed.durationNs,result.durationNs);assert.equal(compressed.sampleFrames,frames);
            assert.equal(compressed.segments[0].anchorOffsetNs,null);assert.ok(compressed.peaks.some(x=>x<0)&&compressed.peaks.some(x=>x>0));
            assert.deepEqual(fs.readFileSync(flac),compressedBefore);assert.deepEqual(fs.readFileSync(path.join(root,stems[0],'sync.json')),syncBefore);
            console.log('R9C qualified FLAC measured reconstruction preview: PASS');
            await testIndividualCalibration(root,{...request,audio:'Mix.flac'},decoderDirectory);
        }
        await testDashboardPublication(root,request);
        await testSavedCalibrationApplication(root,request,wav);
    }finally{fs.rmSync(root,{recursive:true,force:true});}
}
if(require.main===module){
    if(isMainThread){
        const args=process.argv.slice(2);
        if(args.length!==0&&!(args.length===2&&args[0]==='--probe')){console.error('Usage: s3-reconstruction-preview.js [--probe <absolute decoder directory>]');process.exitCode=1;}
        else void test(args[1]).catch(error=>{console.error('R9C reconstruction preview FAILED:',error);process.exitCode=1;});
    }
    else{
        assert.ok(parentPort&&workerData?.tag===TAG&&typeof workerData.root==='string','reconstruction_preview_worker_job_invalid');
        const port=parentPort;
        void prepare(workerData.root,workerData.request,workerData.decoderDirectory,v=>port.postMessage({kind:'progress',value:v})).then(value=>port.postMessage({kind:'result',value})).finally(()=>port.close());
    }
}
