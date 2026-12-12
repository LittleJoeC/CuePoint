import * as fs from 'node:fs';
import * as path from 'node:path';
import { inspectS3RecordingHealth } from './s3-recording-health-inspection';
import type { S3RecordingHealthInspection } from './s3-recording-health-inspection';
import { selectS3SupportedRecordingAudio } from './s3-supported-recording-audio';
import type { S3SupportedAudioSelection } from './s3-supported-recording-audio';
import { inspectS3RecordingAudio } from './s3-recording-audio-inspection';
import type { S3AudioIntegrityEvidence } from './s3-recording-audio-inspection';
import type { S3AudioTimeline } from './s3-recording-audio-validator';
import { readS3RecordingSyncVersioned, sourceGuard } from './s3-recording-sync-persistence';
import type { S3VersionedSyncReadResult } from './s3-recording-sync-persistence';
import type { S3ProgressSink } from './s3-processing-progress';

// R7B2: explicit worker-side diagnostic, not playback admission or permission
// to repair. Keep the original R7B1 report intact; add separate evidence for
// supported selection, audio inspection and persisted calibration validation.
// Full inspection can hash/decode large inputs. Never invoke on catalog refresh.
type Base = Extract<S3RecordingHealthInspection, { status: 'inspected' }>;
type Refusal = Extract<S3RecordingHealthInspection, { status: 'refused' }>;
type AudioHealth = Readonly<{
    status: 'validated_wav' | 'decoded_flac' | 'missing' | 'ambiguous' | 'unsupported' | 'refused';
    reason: string | null; filename: string | null; timeline: S3AudioTimeline | null;
    integrity: S3AudioIntegrityEvidence | null;
}>;
type CalibrationHealth = S3VersionedSyncReadResult | Readonly<{
    status: 'not_inspected'; reason: string; sync: null;
}>;
export type S3RecordingHealthDetail = Refusal | Readonly<{
    status: 'inspected'; base: Base; audioSelection: S3SupportedAudioSelection;
    audioValidation: AudioHealth; calibration: CalibrationHealth;
}>;
function refuse(reason: string): Refusal { return Object.freeze({status:'refused',reason}); }
function audioUnavailable(status: AudioHealth['status'], reason: string | null, filename: string | null = null): AudioHealth {
    return Object.freeze({status,reason,filename,timeline:null,integrity:null});
}
function notInspected(reason: string): CalibrationHealth {
    return Object.freeze({status:'not_inspected',reason,sync:null});
}
function stamp(file: string, directory: boolean): string {
    const s=fs.lstatSync(file,{bigint:true});
    if(s.isSymbolicLink() || (directory ? !s.isDirectory() : !s.isFile() || s.size<=0n))
        throw new Error('invalid_source');
    return (directory ? [s.dev,s.ino,s.mode] : [s.dev,s.ino,s.mode,s.size,s.mtimeNs,s.ctimeNs]).join(':');
}
function sameSelection(a: S3SupportedAudioSelection,b: S3SupportedAudioSelection): boolean {
    return JSON.stringify(a)===JSON.stringify(b);
}

// root, recording and decoderDirectory are trusted local inputs. No stored
// path is followed; all downstream audio calls use the admitted exact basename.
export async function inspectS3RecordingHealthDetail(root: string, recording: string,
    choice?: string, decoderDirectory?: string, signal?: AbortSignal,
    progress?: S3ProgressSink): Promise<S3RecordingHealthDetail> {
    if(signal?.aborted)return refuse('inspection_cancelled');
    if(!path.isAbsolute(root)||!path.isAbsolute(recording))return refuse('absolute_paths_required');
    root=path.resolve(root);recording=path.resolve(recording);
    const dir=path.dirname(recording);
    // Limit even preliminary filesystem access to the current flat/grouped layout.
    if(dir!==root&&path.dirname(dir)!==root)return refuse('invalid_session_path');
    const capture=()=>[stamp(root,true),stamp(dir,true),stamp(recording,false)].join('|');
    let before: string;
    try {before=capture();} catch {return refuse('recording_access_or_type_failed');}
    try {
        const base=inspectS3RecordingHealth(root,recording,choice);
        if(base.status==='refused')return base;
        const verifyRecording=()=>{
            if(signal?.aborted)throw new Error('inspection_cancelled');
            if(capture()!==before)throw new Error('recording_changed_during_inspection');
        };
        verifyRecording();
        const selection=selectS3SupportedRecordingAudio(root,recording,choice);
        // R7B1 reports raw research candidates; the product policy filters MP3.
        // A refusal by either discovery must never be promoted to a selection.
        if(base.audioDiscovery.status==='refused'&&selection.status==='available')
            return refuse('audio_discovery_changed');
        const raw=[...selection.candidates,...selection.unsupportedCandidates].sort((a,b)=>a.filename<b.filename?-1:a.filename>b.filename?1:0);
        if(JSON.stringify(raw)!==JSON.stringify(base.audioDiscovery.candidates))return refuse('audio_discovery_changed');
        const verifySelection=()=>{
            verifyRecording();
            if(!sameSelection(selection,selectS3SupportedRecordingAudio(root,recording,choice)))
                throw new Error('audio_selection_changed');
        };
        const result=(audioValidation:AudioHealth,calibration:CalibrationHealth):S3RecordingHealthDetail=>{
            verifySelection();
            return Object.freeze({status:'inspected',base,audioSelection:selection,audioValidation,calibration});
        };
        if(selection.status!=='available'||!selection.selected){
            const status=selection.status==='available'?'refused':selection.status;
            return result(audioUnavailable(status,selection.reason??'audio_selection_inconsistent'),notInspected('no_supported_audio_selection'));
        }
        const selected=selection.selected, filename=selected.filename;
        const {guard}=sourceGuard(root,recording,filename,signal);
        if(!guard||JSON.stringify(guard.selected)!==JSON.stringify(selected))return refuse('audio_selection_changed');
        verifySelection();guard.verify();
        const audio=await inspectS3RecordingAudio(root,recording,filename,decoderDirectory,signal,progress);
        verifySelection();guard.verify();
        let validation:AudioHealth;
        if(audio.status==='available'&&selected.formatHint==='wav'&&audio.filename===filename&&audio.format.fileBytes===selected.bytes){
            validation=Object.freeze({status:'validated_wav',reason:null,filename,timeline:audio.format.timeline,integrity:null});
        }else if(audio.status==='decoded'&&selected.formatHint==='flac'&&audio.filename===filename&&audio.evidence.kind==='flac'&&audio.evidence.fileBytes===selected.bytes){
            // Do not expose raw decoder build configuration or promote decoded
            // evidence to browser timing authority.
            validation=Object.freeze({status:'decoded_flac',reason:null,filename,timeline:audio.evidence.timeline,integrity:audio.integrity});
        }else{
            return result(audioUnavailable('refused',audio.reason??'audio_inspection_inconsistent',filename),notInspected('audio_validation_unavailable'));
        }
        if(base.strictTelemetry.status!=='available')return result(validation,notInspected('strict_telemetry_unavailable'));
        const calibration=await readS3RecordingSyncVersioned(root,recording,filename,decoderDirectory,signal,progress);
        verifySelection();guard.verify();
        if(calibration.status==='available'){
            const sync=calibration.sync;
            const binding=sync.version===1?sync.wav:sync.audio;
            if(sync.telemetry.sha256!==base.telemetry.sha256||sync.telemetry.bytes!==base.telemetry.bytes||
                sync.telemetry.filename!==base.recordingFilename||binding.filename!==filename||binding.bytes!==selected.bytes||
                binding.sampleRate!==validation.timeline?.sampleRate||binding.sampleFrames!==validation.timeline?.sampleFrames||
                (sync.version===1?selected.formatHint!=='wav':sync.audio.kind!==selected.formatHint||sync.audio.channels!==validation.timeline?.channels))
                return refuse('calibration_evidence_changed');
        }
        return result(validation,calibration);
    }catch{
        // Do not disclose local paths or raw decoder errors. Never publish a
        // successful aggregate after a source guard or cancellation fails.
        return refuse(signal?.aborted?'inspection_cancelled':'inspection_source_or_validation_failed');
    }
}
