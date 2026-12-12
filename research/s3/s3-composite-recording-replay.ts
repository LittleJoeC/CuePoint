import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { audioToTelemetryNs, hashFile, telemetryIdentity } from './s3-recording-sync-contract';
import { inspectS3WavFile } from './s3-recording-wav-validator';
import { auditS3DecodedFrames } from './s3-decoded-frame-audit';
import { createS3AudioTimeline } from './s3-recording-audio-validator';
import { getS3AudioFormatHint } from './s3-recording-audio-discovery';
import type { S3SyncAudioIdentity } from './s3-recording-sync-v2';
import { S3DecoderExecution } from './s3-audio-decoder-runtime';
import { admitS3HistoricalAudio } from './s3-flac-decoder-compatibility';
import type { S3FlacCompatibilityAdmission } from './s3-flac-decoder-compatibility';
import type { S3ProgressSink } from './s3-processing-progress';
import { readS3RecordingSessionIdentity } from './s3-recording-session-identity';
import { StageS3OfflineRecordingReplay } from './s3-offline-recording-replay';
import type { S3OfflineReplaySnapshot } from './s3-offline-recording-replay';
import type { S3ReplayTransportTarget } from './s3-offline-replay-transport';
import { deriveS3ReconstructionTimeline, readS3RecordingReconstruction, reconstructionSegmentPath,
    reconstructionFileStamp, reconstructionDirectoryStamp, validateS3ReconstructionAudio } from './s3-recording-reconstruction-contract';
import type { S3RecordingReconstructionV1, S3ReconstructionCoverage, S3ReconstructionTimeline } from './s3-recording-reconstruction-contract';

// Trusted server/diagnostic paths only. The shared audio is NOT associated
// with an artificial telemetry file. Reuse the existing WAV parser, decoder
// frame audit, hash implementation and sample-frame timeline.
// Run explicit admission in a worker or offline, never a transport tick.
export async function inspectS3ReconstructionAudio(file:string,decoderDirectory?:string,signal?:AbortSignal,
    progress?:S3ProgressSink):Promise<S3SyncAudioIdentity>{
    assert.ok(path.isAbsolute(file),'reconstruction_absolute_path_required');
    const kind=getS3AudioFormatHint(path.basename(file));
    assert.ok(kind==='wav'||kind==='flac','reconstruction_audio_format_unqualified');
    const stamp=reconstructionFileStamp(file);
    const verify=()=>{assert.ok(!signal?.aborted,'decode_cancelled');assert.equal(reconstructionFileStamp(file),stamp,'reconstruction_audio_changed');};
    verify();
    const max=kind==='wav'?0xffffffff+8:64*1024**3;
    const size=fs.lstatSync(file).size;
    assert.ok(Number.isSafeInteger(size)&&size>0&&size<=max,'reconstruction_audio_byte_limit');
    const content=hashFile(file,max);verify();assert.equal(content.bytes,size);
    if(kind==='wav'){
        const result=inspectS3WavFile(file,size);
        assert.ok(result.status==='available'&&result.format&&result.filename===content.filename,'reconstruction_wav_invalid');
        const f=result.format;assert.equal(f.fileBytes,content.bytes);
        const {channels,sampleRate,sampleFrames}=createS3AudioTimeline(f.channels,f.sampleRate,f.sampleFrames);
        verify();return validateS3ReconstructionAudio({...content,channels,sampleRate,sampleFrames,kind:'wav',timelinePolicy:'native_pcm_frames',extentEvidence:'native_pcm_extent',decoder:null});
    }
    assert.ok(decoderDirectory,'compressed_decoder_unavailable');
    const audit=await auditS3DecodedFrames(decoderDirectory,file,signal,undefined,progress),d=audit.decoded;
    verify();assert.ok(d.kind==='flac'&&d.fileBytes===content.bytes&&d.timelinePolicy==='ffmpeg_emitted_pcm_frames'&&audit.mp3===null&&audit.mp3TrimmedFrames===null,'reconstruction_flac_evidence_mismatch');
    const {channels,sampleRate,sampleFrames}=createS3AudioTimeline(d.timeline.channels,d.timeline.sampleRate,d.timeline.sampleFrames);
    assert.equal(d.timeline.durationSeconds,sampleFrames/sampleRate);
    assert.ok(Number.isSafeInteger(audit.frameRecords)&&audit.frameRecords>0&&audit.frameRecords<=8_000_000&&audit.frameRecords<=sampleFrames);
    assert.equal(audit.flacDeclaredFrames,d.declaredFlacFrames);assert.ok(d.decoderConfiguration.length>0);
    return validateS3ReconstructionAudio({...content,channels,sampleRate,sampleFrames,kind:'flac',timelinePolicy:d.timelinePolicy,extentEvidence:audit.extentEvidence,
        decoder:{version:d.decoderVersion,name:d.decoderName,configurationSha256:createHash('sha256').update(d.decoderConfiguration).digest('hex'),nativeSampleFormat:audit.nativeSampleFormat,flacDeclaredFrames:audit.flacDeclaredFrames,mp3TrimmedFrames:audit.mp3TrimmedFrames}});
}

type AdmittedSegment = Readonly<{coverage:S3ReconstructionCoverage;recording:string;engine:StageS3OfflineRecordingReplay;verify:()=>void}>;
export type S3CompositeReplaySnapshot = Readonly<{
    reconstructionId:string; elapsedNs:bigint; durationNs:bigint;
    telemetryStatus:'active'|'unavailable'|'ended';
    activeSegmentId:string|null; segmentEpoch:number;
    // Local time/snapshot belongs ONLY to the active segment. The outer
    // transport time remains canonical audio time, even inside a gap.
    localTelemetryNs:bigint|null; telemetry:S3OfflineReplaySnapshot|null;
}>;
export class StageS3CompositeRecordingReplay implements S3ReplayTransportTarget {
    private time=0n;
    private active:AdmittedSegment|null=null;
    private epoch=0;
    private invalid=false;
    private constructor(public readonly manifest:S3RecordingReconstructionV1,public readonly timeline:S3ReconstructionTimeline,
        public readonly audioFile:string,public readonly currentAudioIdentity:S3SyncAudioIdentity,private readonly segments:readonly AdmittedSegment[],private readonly guard:()=>void){}
    // No write, no external source reference, no companion requirement.
    // Strict telemetry identity and the actual index both bind the source.
    static async open(directory:string,decoderDirectory?:string,signal?:AbortSignal,progress?:S3ProgressSink):Promise<StageS3CompositeRecordingReplay>{
        assert.ok(path.isAbsolute(directory),'reconstruction_absolute_path_required');directory=path.resolve(directory);
        const loaded=readS3RecordingReconstruction(directory),m=loaded.manifest,timeline=deriveS3ReconstructionTimeline(m);
        const segmentRoot=path.join(directory,'Segments'),rootStamp=reconstructionDirectoryStamp(segmentRoot);
        const audioFile=path.join(directory,m.audio.filename),audioStamp=reconstructionFileStamp(audioFile);
        let compatibility:S3FlacCompatibilityAdmission|null=null;
        const guard=()=>{loaded.verify();assert.equal(reconstructionDirectoryStamp(segmentRoot),rootStamp,'reconstruction_segment_root_changed');assert.equal(reconstructionFileStamp(audioFile),audioStamp,'reconstruction_audio_changed');compatibility?.verify();};
        const cancelled=()=>assert.ok(!signal?.aborted,'decode_cancelled');
        cancelled();guard();
        const execution=m.audio.kind==='flac'&&decoderDirectory?S3DecoderExecution.capture(decoderDirectory):undefined;
        const currentAudio=await inspectS3ReconstructionAudio(audioFile,decoderDirectory,signal,progress);
        try{compatibility=await admitS3HistoricalAudio(m.audio,currentAudio,execution,signal);}
        catch(error){if(signal?.aborted)throw error;throw Error('reconstruction_audio_identity_mismatch: '+String(error));}
        guard();
        const segments:AdmittedSegment[]=[];
        for(const coverage of timeline.coverage){
            cancelled();guard();const s=coverage.segment;
            const recording=reconstructionSegmentPath(directory,s),folder=path.dirname(recording),scope=path.dirname(folder);
            const scopeStamp=reconstructionDirectoryStamp(scope),folderStamp=reconstructionDirectoryStamp(folder),fileStamp=reconstructionFileStamp(recording);
            const identity=readS3RecordingSessionIdentity(folder);
            const identityFile=path.join(folder,'session.json');
            const identityStamp=identity.status==='available'?reconstructionFileStamp(identityFile):null;
            if(s.sourceSessionId===null)assert.equal(identity.status,'missing','reconstruction_legacy_identity_mismatch');
            else{
                assert.ok(identity.status==='available','reconstruction_source_identity_unavailable');
                assert.equal(identity.identity.sessionId,s.sourceSessionId,'reconstruction_source_identity_mismatch');
                const {filename,bytes,sha256}=s.telemetry;
                assert.deepEqual(identity.identity.telemetry,{filename,bytes,sha256},'reconstruction_source_identity_mismatch');
            }
            const verify=()=>{
                assert.equal(reconstructionDirectoryStamp(scope),scopeStamp,'reconstruction_segment_scope_changed');
                assert.equal(reconstructionDirectoryStamp(folder),folderStamp,'reconstruction_segment_folder_changed');
                assert.equal(reconstructionFileStamp(recording),fileStamp,'reconstruction_telemetry_changed');
                if(identityStamp!==null)assert.equal(reconstructionFileStamp(identityFile),identityStamp,'reconstruction_source_identity_changed');
                else assert.equal(readS3RecordingSessionIdentity(folder).status,'missing','reconstruction_source_identity_changed');
            };
            verify();assert.deepEqual(telemetryIdentity(recording),s.telemetry,'reconstruction_telemetry_identity_mismatch');
            const engine=new StageS3OfflineRecordingReplay(recording,true,'indexed',undefined,s.sourceSessionId);
            engine.assertIndexedSourceBinding(s.telemetry);
            assert.equal(engine.durationNs,BigInt(s.telemetry.durationNs));assert.equal(engine.eventCount,s.telemetry.events);
            assert.equal(engine.hasFinalFinishMarker,s.telemetry.completion!=='interrupted');
            verify();assert.deepEqual(readS3RecordingSessionIdentity(folder),identity,'reconstruction_source_identity_changed');
            segments.push(Object.freeze({coverage,recording,engine,verify}));
        }
        cancelled();guard();for(const s of segments)s.verify();
        const replay=new StageS3CompositeRecordingReplay(m,timeline,audioFile,currentAudio,Object.freeze(segments),guard);
        replay.seekTo(0n);return replay;
    }
    get durationNs():bigint{return this.timeline.durationNs;}
    get virtualTimeNs():bigint{this.requireUsable();return this.time;}
    get indexBytes():number{return this.segments.reduce((n,s)=>n+s.engine.indexBytes,0);}
    get trackRecoveryReports(){this.requireUsable();return this.segments.map(s=>({segmentId:s.coverage.segment.segmentId,report:s.engine.trackRecovery}));}
    assertTrackRecoveryCurrent():void{this.requireUsable();for(const s of this.segments)s.engine.assertTrackRecoveryCurrent();}
    private requireUsable():void{assert.ok(!this.invalid,'reconstruction_replay_invalidated');}
    private find(time:bigint):AdmittedSegment|null{
        let lo=0,hi=this.segments.length;
        while(lo<hi){const mid=Math.floor((lo+hi)/2);if(this.segments[mid].coverage.startNs<=time)lo=mid+1;else hi=mid;}
        const s=this.segments[lo-1];return s&&time<s.coverage.endNs?s:null;
    }
    private move(time:bigint,seek:boolean):number{
        this.requireUsable();assert.ok(typeof time==='bigint'&&time>=0n&&time<=this.durationNs&&(seek||time>=this.time),'reconstruction_invalid_transport_position');
        try{
            this.guard();const next=this.find(time),changed=next!==this.active;
            let count=0;
            if(changed||seek){
                // Do not advance across skipped segments or gaps. Rebuild
                // ONLY the destination using its own indexed observations.
                this.epoch++;if(this.active&&changed)this.active.engine.reset();
            }
            if(next){
                next.verify();const local=audioToTelemetryNs(time,next.coverage.segment.calibration);
                assert.ok(local>=0n&&local<next.engine.durationNs,'reconstruction_coverage_mapping_mismatch');
                if(changed||seek){next.engine.seekTo(local);count=0;}else count=next.engine.advanceTo(local);
            }
            this.active=next;this.time=time;return count;
        }catch(error){this.invalid=true;this.active=null;throw error;}
    }
    // On discontinuities no backlog is returned as newly advanced events.
    // Transport currently ignores the numeric result; seek is reconstruction
    // of destination state rather than delivery of an event sequence.
    advanceTo(time:bigint):number{return this.move(time,false);}
    seekTo(time:bigint):number{return this.move(time,true);}
    // Explicit lifecycle/load verification. Only relevant evidence, never a
    // full-tree inventory or a second audio hash on each transport command.
    verify():void{
        this.requireUsable();try{this.guard();for(const s of this.segments)s.verify();}catch(error){this.invalid=true;this.active=null;throw error;}
    }
    snapshot():S3CompositeReplaySnapshot{
        this.requireUsable();
        // Detect ordinary manifest/audio/source changes even while paused.
        try{this.guard();this.active?.verify();}catch(error){this.invalid=true;this.active=null;throw error;}
        const s=this.active;
        return Object.freeze({reconstructionId:this.manifest.reconstructionId,elapsedNs:this.time,durationNs:this.durationNs,
            telemetryStatus:this.time===this.durationNs?'ended':s?'active':'unavailable',activeSegmentId:s?.coverage.segment.segmentId??null,
            segmentEpoch:this.epoch,localTelemetryNs:s?.engine.virtualTimeNs??null,telemetry:s?.engine.snapshot()??null});
    }
    // Server-only scoped lookup. A stale segment/seek epoch cannot retrieve
    // another source's metadata/artwork. Audio session identity is separate.
    activeRecording(segmentId:string,epoch:number):string|null{
        const s=this.snapshot();return s.activeSegmentId===segmentId&&s.segmentEpoch===epoch?this.active?.recording??null:null;
    }
}
