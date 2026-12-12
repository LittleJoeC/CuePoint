import * as assert from 'node:assert/strict';
import { StageS3CompositeRecordingReplay } from './s3-composite-recording-replay';
import { resolveS3Reconstruction } from './s3-reconstruction-catalog';
import { reconstructionSegmentPath } from './s3-recording-reconstruction-contract';
import { StageS3OfflineRecordingDisplayCatalog } from './s3-offline-recording-display-catalog';
import { StageS3OfflineReplayTransport } from './s3-offline-replay-transport';
import type { S3ReplayTransportSnapshot } from './s3-offline-replay-transport';
import { S3VersionedReplayAudioSource } from './s3-versioned-replay-audio-source';
import type { S3VersionedReplayAudioStatus } from './s3-versioned-replay-audio-source';
import type { S3VersionedReplayAudioPlan } from './s3-versioned-replay-audio-clock';
import type { S3ReplayDesktopRuntime } from './s3-versioned-replay-audio-session';
import type * as http from 'node:http';

// No synthetic sync sidecar or telemetry clock. The admitted manifest's
// sample-frame extent owns the transport; local telemetry is only a projection.
export function planS3ReconstructionAudio(token:number,transport:S3ReplayTransportSnapshot|null,
    audio:S3VersionedReplayAudioStatus|null,runtime?:S3ReplayDesktopRuntime):S3VersionedReplayAudioPlan {
    const blocked=(reason:string):S3VersionedReplayAudioPlan=>Object.freeze({sessionToken:token,mode:null,state:'unavailable',reason,
        url:null,targetSeconds:null,durationSeconds:null,playbackRate:null,shouldPlay:false});
    if(!audio||audio.status!=='delivery_ready'||audio.url!==`/api/replay/audio/${token}`)return blocked('no_current_audio_source');
    const id=audio.identity;
    if(id.kind==='mp3')return blocked('unsupported_recording_audio_format');
    if(id.kind==='flac'&&!(runtime?.platform==='win32'&&runtime.electron==='45.5.0'&&runtime.chrome==='156.0.8078.109'))
        return blocked('flac_playback_runtime_unqualified');
    const durationNs=BigInt(id.sampleFrames)*1_000_000_000n/BigInt(id.sampleRate);
    if(!transport||transport.durationNs!==durationNs||transport.elapsedNs<0n||transport.elapsedNs>durationNs||
        ![.25,.5,1,2,4].includes(transport.speed)||!['paused','playing','ended'].includes(transport.state))return blocked('reconstruction_clock_invalid');
    const end=transport.elapsedNs===durationNs;
    return Object.freeze({sessionToken:token,mode:'validated',state:end?'after_audio':'within_audio',reason:null,url:audio.url,
        targetSeconds:end?audio.timeline.durationSeconds:Number(transport.elapsedNs)/1e9,durationSeconds:audio.timeline.durationSeconds,
        playbackRate:transport.speed,shouldPlay:!end&&transport.state==='playing'});
}

export async function prepareS3ReconstructionDashboardReplay(root:string,id:unknown,decoderDirectory?:string) {
    const selected=resolveS3Reconstruction(root,id);
    const replay=await StageS3CompositeRecordingReplay.open(selected.entry.directory,decoderDirectory);
    assert.deepEqual(replay.manifest,selected.manifest,'reconstruction_manifest_changed');
    const catalogs=new Map<string,StageS3OfflineRecordingDisplayCatalog>();
    for(const segment of replay.manifest.segments){
        try{catalogs.set(segment.segmentId,new StageS3OfflineRecordingDisplayCatalog(reconstructionSegmentPath(selected.entry.directory,segment),true));}
        catch(error){console.warn('R8C optional segment display unavailable:',segment.segmentId,String(error));}
    }
    const verify=()=>{selected.verify();replay.verify();};verify();
    return Object.freeze({name:selected.entry.name,replay,catalogs,verify});
}
type Prepared=Awaited<ReturnType<typeof prepareS3ReconstructionDashboardReplay>>;
export class S3ReconstructionDashboardReplay {
    readonly replay:StageS3CompositeRecordingReplay;
    readonly transport:StageS3OfflineReplayTransport;
    readonly name:string;
    private readonly source:S3VersionedReplayAudioSource;
    constructor(private readonly prepared:Prepared,public readonly token:number,private readonly runtime?:S3ReplayDesktopRuntime) {
        prepared.verify();this.name=prepared.name;this.replay=prepared.replay;
        this.transport=new StageS3OfflineReplayTransport(this.replay);
        this.source=S3VersionedReplayAudioSource.fromReconstruction(this.replay,token);
    }
    frame(){
        this.replay.verify();
        const s=this.replay.snapshot(),segment=this.replay.manifest.segments.find(x=>x.segmentId===s.activeSegmentId);
        const catalog=s.activeSegmentId===null?null:this.prepared.catalogs.get(s.activeSegmentId)??null;
        return {snapshot:s.telemetry,catalog,diagnostic:{reconstructionId:s.reconstructionId,
            elapsedNs:s.elapsedNs.toString(),durationNs:s.durationNs.toString(),telemetryStatus:s.telemetryStatus,
            activeSegmentId:s.activeSegmentId,segmentEpoch:s.segmentEpoch,localTelemetryNs:s.localTelemetryNs?.toString()??null,
            sourceSessionId:segment?.sourceSessionId??null,telemetryFilename:segment?.telemetry.filename??null,
            completion:segment?(segment.telemetry.completion==='interrupted'?'interrupted':'finished'):null}};
    }
    artworkPrefix(segmentId:string,epoch:number):string{return `/api/replay/artwork/${this.token}/${epoch}/${segmentId}`;}
    // The HTTP owner validates the existing artwork name grammar. The route
    // additionally needs the exact active segment and discontinuity epoch.
    artworkCatalog(segmentId:string,epoch:number):StageS3OfflineRecordingDisplayCatalog|null {
        return this.replay.activeRecording(segmentId,epoch)===null?null:this.prepared.catalogs.get(segmentId)??null;
    }
    audioState(transport:S3ReplayTransportSnapshot|null){
        const audio=this.source.isCurrent()?this.source.status:null;
        const saved=planS3ReconstructionAudio(this.token,transport,audio,this.runtime);
        return {sessionToken:this.token,phase:'ready',busy:false,audio,audioReason:audio?null:'audio_source_stale',processing:null as null,
            saved:{status:'missing',reason:'reconstruction_manifest_alignment',sync:null as null},preview:null as null,
            playbackRestriction:saved.reason==='flac_playback_runtime_unqualified'?saved.reason:null,
            plans:{saved,preview:null as null},visualProcessing:null as null};
    }
    serve(req:http.IncomingMessage,res:http.ServerResponse,pathname:string):void {
        const plan=this.audioState(this.transport.snapshot()).plans.saved;
        if(plan.url===null){res.writeHead(404,{'Cache-Control':'no-store','Content-Length':'0'});res.end();return;}
        this.source.serve(req,res,pathname);
    }
    close():Promise<void>{return this.source.disposeAndWait();}
}
