import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveS3RecordingSession } from './s3-recording-session-resolver';
import { reconstructionFileStamp, reconstructionDirectoryStamp, validateS3RecordingReconstruction, validateS3ReconstructionAudio } from './s3-recording-reconstruction-contract';
import type { S3RecordingReconstructionV1, S3ReconstructionSegmentV1 } from './s3-recording-reconstruction-contract';
import type { S3SyncAudioIdentity } from './s3-recording-sync-v2';
import type { S3RecordingSync } from './s3-recording-sync-contract';
import type { S3ReconstructionPreview, S3ReconstructionPreviewRequest } from './s3-reconstruction-preview';
import { createS3ManualOffsetDraft } from './s3-manual-offset-draft';
import type { S3ReconstructionPublicationRequest } from './s3-reconstruction-publication';
import { isS3ManagementFolderName } from './s3-recording-management-lease';

type Available=Extract<S3ReconstructionPreview,{status:'available'}>;
type CalibrationSegment=Readonly<{name:string;sourceSessionId:string|null;telemetry:S3RecordingSync['telemetry'];offsetNs:string|null}>;
// Internal capability: never serialize this object or its paths to the renderer.
export type S3ReconstructionCalibrationReceipt=Readonly<{draftId:string;name:string;offsetNs:string}>;
export type S3ReconstructionCalibrationContext=Readonly<{
    draftId:string;name:string;root:string;recording:string;audioRecording:string;audioFile:string;
    telemetryIdentity:S3RecordingSync['telemetry'];audioIdentity:S3SyncAudioIdentity;initialOffsetNs:string;
    verify:()=>void;accept:(offsetNs:string)=>S3ReconstructionCalibrationReceipt;cancel:()=>void;
}>;
export type S3ReconstructionCalibrationApplication=Readonly<{status:'ready';draftId:string;positions:readonly Readonly<{name:string;startNs:string}>[]}>|
    Readonly<{status:'refused';draftId:string;reason:string}>;
export const isS3ReconstructionDraftId=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
// Backend-only, in-memory binding. No saved draft or source mutations.
// Capture exact selection and stamps BEFORE the preview worker's hash pass;
// verify after it exits and again before using its validated offsets.
export class S3ReconstructionCalibrationDraft {
    readonly id=randomUUID();
    private readonly offsets=new Map<string,string|null>();
    private editing:symbol|null=null;
    private invalidated=false;
    private constructor(private readonly audio:S3SyncAudioIdentity,private readonly segments:readonly CalibrationSegment[],
        private readonly verifySource:()=>void,private readonly root:string,private readonly audioRecording:string,
        private readonly audioFile:string,private readonly recordings:ReadonlyMap<string,string>,
        private readonly verifyCalibrationSource:(name:string)=>void){
        for(const s of segments)this.offsets.set(s.name,s.offsetNs);
    }
    private verify():void{assert.ok(!this.invalidated,'reconstruction_draft_stale');this.verifySource();}
    assertCurrent():void{this.verify();}
    invalidate():void{this.invalidated=true;this.editing=null;}
    openCalibration(name:string,startNs:string|null):S3ReconstructionCalibrationContext{
        this.verify();assert.equal(this.editing,null,'reconstruction_calibration_already_open');
        const segment=this.segments.find(s=>s.name===name),recording=this.recordings.get(name);
        assert.ok(segment&&recording,'reconstruction_segment_not_selected');
        assert.ok(startNs===null||typeof startNs==='string'&&/^(0|-?[1-9]\d{0,13})$/.test(startNs),'reconstruction_initial_start_invalid');
        const bounds={telemetryDurationNs:segment.telemetry.durationNs,sampleRate:this.audio.sampleRate,sampleFrames:this.audio.sampleFrames};
        const initialOffsetNs=this.offsets.get(name)??(startNs===null?'0':(-BigInt(startNs)).toString());
        createS3ManualOffsetDraft(bounds,BigInt(initialOffsetNs));
        const lease=Symbol('individual reconstruction calibration');this.editing=lease;
        const verify=()=>{assert.equal(this.editing,lease,'reconstruction_calibration_stale');
            assert.ok(!this.invalidated,'reconstruction_draft_stale');this.verifyCalibrationSource(name);};
        const cancel=()=>{if(this.editing===lease)this.editing=null;};
        return Object.freeze({draftId:this.id,name,root:this.root,recording,audioRecording:this.audioRecording,audioFile:this.audioFile,
            telemetryIdentity:segment.telemetry,audioIdentity:this.audio,initialOffsetNs,verify,cancel,
            accept:(offsetNs:string)=>{
                verify();assert.ok(typeof offsetNs==='string'&&/^(0|-?[1-9]\d{0,13})$/.test(offsetNs),'reconstruction_offset_invalid');
                const checked=createS3ManualOffsetDraft(bounds,BigInt(offsetNs)).calibration.offsetNs;
                verify();this.verify();this.offsets.set(name,checked);cancel();
                return Object.freeze({draftId:this.id,name,offsetNs:checked});
            }});
    }
    static capture(root:string,request:S3ReconstructionPreviewRequest){
        const rootStamp=reconstructionDirectoryStamp(root);
        const entries=new Map([...new Set([request.owner,...request.segments])].map(name=>{
            const resolved=resolveS3RecordingSession(root,{name});assert.ok(resolved.status==='available','reconstruction_source_unavailable');
            const session=resolved.session,folder=path.dirname(session.fullPath);
            return [name,{session,folder,stamp:reconstructionFileStamp(session.fullPath),directory:reconstructionDirectoryStamp(folder)}] as const;
        }));
        const owner=entries.get(request.owner)!;
        assert.ok(owner.session.folderName!==null&&path.basename(request.audio)===request.audio&&
            !/[\\/:\x00-\x1f\x7f]/.test(request.audio)&&/^.+\.(wav|flac)$/i.test(request.audio),'reconstruction_audio_owner_invalid');
        const audioFile=path.join(owner.folder,request.audio),audioStamp=reconstructionFileStamp(audioFile);
        const verifyRootAudio=()=>{
            assert.equal(reconstructionDirectoryStamp(root),rootStamp,'reconstruction_root_changed');
            assert.equal(reconstructionFileStamp(audioFile),audioStamp,'reconstruction_audio_changed');
        };
        const verifyEntry=(name:string)=>{
                const e=entries.get(name)!;
                const resolved=resolveS3RecordingSession(root,{name});assert.ok(resolved.status==='available','reconstruction_source_changed');
                assert.deepEqual(resolved.session,e.session,'reconstruction_source_changed');
                assert.equal(reconstructionFileStamp(e.session.fullPath),e.stamp,'reconstruction_telemetry_changed');
                assert.equal(reconstructionDirectoryStamp(e.folder),e.directory,'reconstruction_directory_changed');
        };
        const verify=()=>{verifyRootAudio();for(const name of entries.keys())verifyEntry(name);};
        verify();
        return (result:Available,verifyAudio:()=>void):S3ReconstructionCalibrationDraft=>{
            const verifySource=()=>{verify();verifyAudio();};verifySource();
            assert.equal(result.owner,request.owner);assert.equal(result.audio,request.audio);
            assert.deepEqual(result.segments.map(s=>s.name),request.segments);
            const audio=validateS3ReconstructionAudio(result.audioIdentity);
            assert.equal(audio.filename,request.audio);assert.equal(audio.sampleFrames,result.sampleFrames);assert.equal(audio.sampleRate,result.sampleRate);
            assert.equal(audio.channels,result.channels);assert.equal(audio.kind,result.kind);
            const segments=result.segments.map<CalibrationSegment>(s=>{
                const session=entries.get(s.name)!.session,telemetry=s.telemetryIdentity;
                assert.equal(telemetry.filename,s.name);assert.equal(telemetry.bytes,session.bytes);assert.equal(telemetry.durationNs,s.durationNs);
                assert.match(telemetry.sha256,/^[a-f0-9]{64}$/);
                assert.equal(telemetry.completion??'finished',s.completion);
                if(session.identity)assert.deepEqual(session.identity.telemetry,{filename:telemetry.filename,bytes:telemetry.bytes,sha256:telemetry.sha256});
                return Object.freeze({name:s.name,sourceSessionId:session.identity?.sessionId??null,telemetry:Object.freeze({...telemetry}),offsetNs:s.calibrationOffsetNs});
            });
            verifySource();return new S3ReconstructionCalibrationDraft(audio,Object.freeze(segments),verifySource,root,
                owner.session.fullPath,audioFile,new Map([...entries].map(([name,e])=>[name,e.session.fullPath])),
                name=>{verifyRootAudio();verifyEntry(name);if(name!==request.owner)verifyEntry(request.owner);verifyAudio();});
        };
    }
    // Backend-only publication request. The proposed starts are the only
    // alignment inputs; saved offsets must not silently override them.
    // This method neither admits a mutation nor creates any on-disk evidence.
    createPublicationRequest(destinationName:unknown,positions:unknown):S3ReconstructionPublicationRequest{
        this.verify();assert.equal(this.editing,null,'reconstruction_calibration_already_open');
        assert.ok(isS3ManagementFolderName(destinationName),'reconstruction_invalid_folder_name');
        assert.ok(!/^Archive$/i.test(destinationName)&&!/^StageS3-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{6}$/i.test(destinationName),
            'reconstruction_reserved_folder_name');
        assert.ok(Array.isArray(positions)&&positions.length===this.segments.length,'reconstruction_publication_incomplete_placement');
        const selected=new Set(this.segments.map(s=>s.name)),starts=new Map<string,bigint>();
        for(const value of positions as unknown[]){
            assert.ok(value!==null&&typeof value==='object'&&!Array.isArray(value),'reconstruction_publication_invalid_position');
            const p=value as Record<string,unknown>;
            assert.deepEqual(Object.keys(p).sort(),['name','startNs'],'reconstruction_publication_invalid_position');
            assert.ok(typeof p.name==='string'&&selected.has(p.name)&&!starts.has(p.name),'reconstruction_publication_invalid_selection');
            assert.ok(typeof p.startNs==='string'&&/^(0|-?[1-9]\d{0,13})$/.test(p.startNs)&&!/[\r\n]/.test(p.startNs),
                'reconstruction_publication_invalid_start');
            starts.set(p.name,BigInt(p.startNs));
        }
        const ordered=this.segments.map(s=>({s,start:starts.get(s.name)!})).sort((a,b)=>a.start<b.start?-1:a.start>b.start?1:0);
        const now=new Date().toISOString();
        const segments=ordered.map<S3ReconstructionSegmentV1>(({s,start})=>({segmentId:randomUUID(),sourceSessionId:s.sourceSessionId,
            telemetry:s.telemetry,calibration:{method:'manual_offset',offsetNs:(-start).toString(),rateCorrectionPpb:0},
            alignmentAcceptedUtc:now,trimStartAudioNs:null,trimEndAudioNs:null}));
        const manifest=validateS3RecordingReconstruction({format:'StageS3-recording-reconstruction',version:1,
            reconstructionId:randomUUID(),createdUtc:now,audio:this.audio,segments});
        this.verify();
        return Object.freeze({root:this.root,destinationName,sourceRoot:this.root,audioFile:this.audioFile,manifest});
    }
    apply():S3ReconstructionCalibrationApplication{
        this.verify();
        const refused=(reason:string):S3ReconstructionCalibrationApplication=>({status:'refused',draftId:this.id,reason});
        if(this.editing!==null)return refused('Finish or cancel the individual calibration first. Existing positions were retained.');
        if(this.segments.some(s=>this.offsets.get(s.name)==null))return refused('Every selected segment needs a validated calibration against this shared audio. Existing positions were retained.');
        // Use the actual R8 validator, including the exact canonical coverage
        // projection, not a floating-point approximation or neighbor shifts.
        // This ephemeral manifest is NEVER published or written to disk.
        const now=new Date().toISOString();
        const ordered=this.segments.map(s=>({s,start:-BigInt(this.offsets.get(s.name)!)})).sort((a,b)=>a.start<b.start?-1:a.start>b.start?1:0);
        const segments=ordered.map<S3ReconstructionSegmentV1>(({s})=>({segmentId:randomUUID(),sourceSessionId:s.sourceSessionId,
            telemetry:s.telemetry,calibration:{method:'manual_offset',offsetNs:this.offsets.get(s.name)!,rateCorrectionPpb:0},
            alignmentAcceptedUtc:now,trimStartAudioNs:null,trimEndAudioNs:null}));
        const manifest:S3RecordingReconstructionV1={format:'StageS3-recording-reconstruction',version:1,reconstructionId:randomUUID(),createdUtc:now,audio:this.audio,segments};
        try{validateS3RecordingReconstruction(manifest);}
        catch(error){
            const message=error instanceof Error?error.message:'';
            if(message.includes('reconstruction_overlap_or_unordered_segments'))return refused('Saved calibrations overlap. Existing positions and calibrations were retained.');
            if(message.includes('reconstruction_invalid_coverage_or_trim'))return refused('A saved calibration has no coverage inside the shared audio. Existing positions and calibrations were retained.');
            return refused('Combined saved calibration coverage or identity was refused. Existing positions and calibrations were retained.');
        }
        this.verify();
        return {status:'ready',draftId:this.id,positions:ordered.map(({s,start})=>({name:s.name,startNs:start.toString()}))};
    }
}
