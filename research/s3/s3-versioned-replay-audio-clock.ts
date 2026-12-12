import * as assert from 'node:assert/strict';
import { audioToTelemetryNs, telemetryToAudioNs, validateCalibration } from './s3-recording-sync-contract';
import type { S3RecordingSync } from './s3-recording-sync-contract';
import type { S3RecordingSyncV2, S3SyncAudioIdentity } from './s3-recording-sync-v2';
import type { S3VersionedRecordingSync } from './s3-recording-sync-persistence';
import type { S3VersionedReplayAudioStatus } from './s3-versioned-replay-audio-source';
import type { S3ReplayTransportSnapshot } from './s3-offline-replay-transport';
import type { S3ReplayAudioStatus } from './s3-offline-replay-audio-source';
import { createS3AudioTimeline } from './s3-recording-audio-validator';
import { S3_MAX_RECORDING_DURATION_NS } from './s3-recording-capacity';
import { matchesS3FlacAdmission } from './s3-flac-decoder-compatibility';
import type { S3FlacCompatibilityAdmission } from './s3-flac-decoder-compatibility';

// R6E2: pure clock projection. Only the telemetry transport advances time.
// The owner supplies a current, validated delivery source and either a
// validated saved binding or a current manual draft. No disk access here.
// Invalidate both on source/session changes; do not pass browser-supplied
// identities or treat a projection as a new calibration or timing proof.
const BILLION = 1_000_000_000n;
export type S3VersionedAudioBinding = Readonly<{
    sessionToken: number; mode: 'validated' | 'preview_only'; sync: S3VersionedRecordingSync; compatibility?:S3FlacCompatibilityAdmission;
}>;
type AudioState = 'before_audio' | 'within_audio' | 'after_audio';
export type S3VersionedAudioProjection = Readonly<{
    sessionToken: number; mode: 'projection_only'; state: AudioState | 'unavailable';
    reason: string | null; bindingMode: S3VersionedAudioBinding['mode'] | null;
    targetSeconds: number | null; durationSeconds: number | null;
    playbackRate: number | null; wouldPlay: boolean;
}>;
export type S3VersionedReplayAudioPlan = Readonly<{
    sessionToken: number; mode: S3VersionedAudioBinding['mode'] | null;
    state: AudioState | 'unavailable'; reason: string | null; url: string | null;
    targetSeconds: number | null; durationSeconds: number | null;
    playbackRate: number | null; shouldPlay: boolean;
}>;
function unavailable(token: number, reason: string): S3VersionedAudioProjection {
    return Object.freeze({sessionToken:token, mode:'projection_only', state:'unavailable', reason,
        bindingMode:null, targetSeconds:null, durationSeconds:null, playbackRate:null, wouldPlay:false});
}
export function projectS3VersionedReplayAudio(token: number, recordingFilename: string | null,
    transport: S3ReplayTransportSnapshot | null, audio: S3VersionedReplayAudioStatus | null,
    binding: S3VersionedAudioBinding | null): S3VersionedAudioProjection {
    if (!Number.isSafeInteger(token) || token < 1 || !transport || !recordingFilename)
        return unavailable(token,'no_active_transport');
    if (!audio || audio.status !== 'delivery_ready' || audio.url !== `/api/replay/audio/${token}`)
        return unavailable(token,'no_current_audio_source');
    if (!binding || binding.sessionToken !== token)
        return unavailable(token,'no_current_validated_calibration');
    try {
        const sync = binding.sync, id = audio.identity;
        assert.ok(binding.mode === 'validated' || binding.mode === 'preview_only');
        assert.equal(sync.format,'StageS3-recording-sync');
        assert.equal(sync.telemetry.filename,recordingFilename);
        assert.ok(typeof sync.telemetry.durationNs === 'string' && /^[1-9]\d{0,17}$/.test(sync.telemetry.durationNs));
        assert.ok(typeof transport.elapsedNs === 'bigint' && typeof transport.durationNs === 'bigint');
        assert.equal(BigInt(sync.telemetry.durationNs),transport.durationNs);
        assert.ok(transport.durationNs > 0n && transport.durationNs <= S3_MAX_RECORDING_DURATION_NS);
        assert.ok(transport.elapsedNs >= 0n && transport.elapsedNs <= transport.durationNs);
        assert.ok(['paused','playing','ended'].includes(transport.state));
        assert.ok([0.25,0.5,1,2,4].includes(transport.speed));
        assert.equal(id.filename,audio.filename);
        assert.ok(Number.isSafeInteger(id.bytes) && id.bytes > 0 && /^[a-f0-9]{64}$/.test(id.sha256));
        const timeline = createS3AudioTimeline(id.channels,id.sampleRate,id.sampleFrames);
        assert.deepEqual(audio.timeline,timeline);
        if (id.kind === 'wav') {
            assert.equal(audio.mimeType,'audio/wav'); assert.equal(id.timelinePolicy,'native_pcm_frames');
            assert.equal(id.extentEvidence,'native_pcm_extent'); assert.equal(id.decoder,null);
        } else {
            assert.ok(id.kind === 'flac' || id.kind === 'mp3');
            assert.equal(audio.mimeType,id.kind === 'flac' ? 'audio/flac' : 'audio/mpeg');
            assert.equal(id.timelinePolicy,'ffmpeg_emitted_pcm_frames'); assert.ok(id.decoder);
        }
        if (sync.version === 1) {
            assert.equal(id.kind,'wav');
            // Legacy schema has no channel count or decoder fields. Compare
            // every field that it DOES bind, including the original bytes' hash.
            const {filename,bytes,sha256,sampleRate,sampleFrames} = id;
            assert.deepEqual(sync.wav,{filename,bytes,sha256,sampleRate,sampleFrames});
        } else if (sync.version === 2) {
            // Includes decoder provenance and original extent evidence. A
            // matching name, duration or sample count alone is not enough.
            if(binding.mode!=='validated'||!matchesS3FlacAdmission(binding.compatibility,sync.audio,id))assert.deepEqual(sync.audio,id);
        } else throw new Error('unsupported_sync_version');
        const c = validateCalibration(sync.calibration);
        assert.ok(sync.telemetry.completion === undefined || sync.telemetry.completion === 'interrupted');
        assert.ok(sync.telemetry.completion !== 'interrupted' || c.method === 'manual_offset');
        assert.ok(binding.mode !== 'preview_only' || c.method === 'manual_offset');
        const audioEndNs = BigInt(timeline.sampleFrames) * BILLION / BigInt(timeline.sampleRate);
        const start = audioToTelemetryNs(0n,c), end = audioToTelemetryNs(audioEndNs,c);
        assert.ok(audioEndNs > 0n && end > start && end > 0n && start < transport.durationNs);
        const rate = transport.speed / (1 + c.rateCorrectionPpb / 1e9);
        assert.ok(Number.isFinite(rate) && rate > 0);
        let state: AudioState, targetSeconds: number;
        if (transport.elapsedNs < start) { state='before_audio'; targetSeconds=0; }
        else if (transport.elapsedNs >= end) { state='after_audio'; targetSeconds=timeline.durationSeconds; }
        else {
            state='within_audio';
            const ns=telemetryToAudioNs(transport.elapsedNs,c);
            targetSeconds=Math.min(timeline.durationSeconds,Math.max(0,Number(ns)/1e9));
        }
        return Object.freeze({sessionToken:token,mode:'projection_only',state,reason:null,bindingMode:binding.mode,
            targetSeconds,durationSeconds:timeline.durationSeconds,playbackRate:rate,
            wouldPlay:state==='within_audio' && transport.state==='playing' &&
                transport.elapsedNs<transport.durationNs && targetSeconds<timeline.durationSeconds});
    } catch { return unavailable(token,'audio_clock_binding_or_timing_invalid'); }
}

// R6F5: qualify only the native FLAC profile exercised by R6E3A/B2
// (Electron 45.5.0, stereo s16, 44.1/48/96 kHz). This is a format
// admission policy, not a claim of per-file browser timing verification.
// The dashboard owner must separately enforce the qualified runtime and
// current validated source/binding, and retain browser duration checks.
// Research-only MP3 projection stays available, never its playback URL.
function flacProfileQualified(id:S3SyncAudioIdentity):boolean {
    return id.kind==='flac' && id.channels===2 && [44100,48000,96000].includes(id.sampleRate) &&
        id.extentEvidence==='declared_flac_samples_match' && id.timelinePolicy==='ffmpeg_emitted_pcm_frames' &&
        id.decoder!==null && id.decoder.name==='flac' && id.decoder.nativeSampleFormat==='s16' &&
        id.decoder.flacDeclaredFrames===id.sampleFrames && id.decoder.mp3TrimmedFrames===null;
}

// No caller-supplied boolean or duration-only shortcut can bypass the gate.
export function planS3VersionedReplayAudio(token: number, recordingFilename: string | null,
    transport: S3ReplayTransportSnapshot | null, audio: S3VersionedReplayAudioStatus | null,
    binding: S3VersionedAudioBinding | null): S3VersionedReplayAudioPlan {
    const p=projectS3VersionedReplayAudio(token,recordingFilename,transport,audio,binding);
    const blocked=(reason:string):S3VersionedReplayAudioPlan=>Object.freeze({sessionToken:token,mode:null,state:'unavailable',reason,
        url:null,targetSeconds:null,durationSeconds:null,playbackRate:null,shouldPlay:false});
    if(p.state==='unavailable')return blocked(p.reason??'audio_clock_binding_or_timing_invalid');
    if(audio?.status!=='delivery_ready')return blocked('no_current_audio_source');
    if(audio.identity.kind==='mp3')return blocked('unsupported_recording_audio_format');
    if(audio.identity.kind!=='wav'&&!flacProfileQualified(audio.identity))return blocked('flac_playback_profile_unqualified');
    return Object.freeze({sessionToken:token,mode:p.bindingMode,state:p.state,reason:null,url:audio.url,
        targetSeconds:p.targetSeconds,durationSeconds:p.durationSeconds,playbackRate:p.playbackRate,shouldPlay:p.wouldPlay});
}

function test(legacyParity:boolean):void {
    const token=7,filename='StageS3-test.jsonl',duration=40n*BILLION;
    const telemetry={filename,bytes:500,sha256:'a'.repeat(64),durationNs:duration.toString(),events:12};
    const wav:S3SyncAudioIdentity={filename:'Mix.wav',bytes:5760044,sha256:'b'.repeat(64),channels:2,
        sampleRate:48000,sampleFrames:1440000,kind:'wav',timelinePolicy:'native_pcm_frames',extentEvidence:'native_pcm_extent',decoder:null};
    const flac:S3SyncAudioIdentity={...wav,filename:'Mix.flac',bytes:1000000,kind:'flac',timelinePolicy:'ffmpeg_emitted_pcm_frames',
        extentEvidence:'declared_flac_samples_match',decoder:{version:'test',name:'flac',configurationSha256:'c'.repeat(64),
            nativeSampleFormat:'s16',flacDeclaredFrames:1440000,mp3TrimmedFrames:null}};
    const mp3:S3SyncAudioIdentity={...flac,filename:'Mix.mp3',kind:'mp3',extentEvidence:'declared_extent_matches',
        decoder:{...flac.decoder,name:'mp3float',nativeSampleFormat:'fltp',flacDeclaredFrames:null,mp3TrimmedFrames:1300}};
    const tagless:S3SyncAudioIdentity={...mp3,sampleFrames:1441300,extentEvidence:'original_extent_unverified',
        decoder:{...mp3.decoder,mp3TrimmedFrames:0}};
    const source=(id:S3SyncAudioIdentity):Extract<S3VersionedReplayAudioStatus,{status:'delivery_ready'}>=>({
        status:'delivery_ready',reason:null,filename:id.filename,url:`/api/replay/audio/${token}`,candidates:[],identity:id,
        timeline:createS3AudioTimeline(id.channels,id.sampleRate,id.sampleFrames),mimeType:id.kind==='wav'?'audio/wav':id.kind==='flac'?'audio/flac':'audio/mpeg'});
    const calibration={method:'manual_offset' as const,offsetNs:'2756099350',rateCorrectionPpb:0};
    const sync=(id:S3SyncAudioIdentity):S3RecordingSyncV2=>({format:'StageS3-recording-sync',version:2,telemetry,audio:id,calibration});
    const v1:S3RecordingSync={format:'StageS3-recording-sync',version:1,telemetry,calibration,
        wav:{filename:wav.filename,bytes:wav.bytes,sha256:wav.sha256,sampleRate:wav.sampleRate,sampleFrames:wav.sampleFrames}};
    const bind=(s:S3VersionedRecordingSync,mode:S3VersionedAudioBinding['mode']='validated'):S3VersionedAudioBinding=>({sessionToken:token,sync:s,mode});
    const snap=(elapsedNs:bigint,state:S3ReplayTransportSnapshot['state']='playing',speed:S3ReplayTransportSnapshot['speed']=1):S3ReplayTransportSnapshot=>({elapsedNs,durationNs:duration,state,speed});
    const project=(id:S3SyncAudioIdentity,s:S3ReplayTransportSnapshot,b=bind(sync(id)))=>projectS3VersionedReplayAudio(token,filename,s,source(id),b);
    const plan=(id:S3SyncAudioIdentity,s:S3ReplayTransportSnapshot,b=bind(sync(id)))=>planS3VersionedReplayAudio(token,filename,s,source(id),b);
    const start=BigInt(calibration.offsetNs);
    for(const id of [wav,flac,mp3,tagless]) {
        const end=start+BigInt(id.sampleFrames)*BILLION/BigInt(id.sampleRate);
        assert.equal(project(id,snap(start-1n)).state,'before_audio');
        assert.equal(project(id,snap(start)).targetSeconds,0);assert.equal(project(id,snap(start)).wouldPlay,true);
        assert.equal(project(id,snap(end-1n)).state,'within_audio');
        assert.equal(project(id,snap(end)).state,'after_audio');assert.equal(project(id,snap(end)).wouldPlay,false);
        assert.equal(project(id,snap(end)).targetSeconds,id.sampleFrames/id.sampleRate);
        for(const speed of [0.25,0.5,1,2,4] as const) {
            const pos=start+5n*BILLION;
            assert.equal(project(id,snap(pos,'playing',speed)).targetSeconds,5);
            assert.equal(project(id,snap(pos,'playing',speed)).playbackRate,speed);
            assert.equal(project(id,snap(pos,'paused',speed)).wouldPlay,false);
            assert.equal(project(id,snap(pos-2n*BILLION,'playing',speed)).targetSeconds,3);
            for(const correction of [-100000,100000]) {
                const drift={...sync(id),calibration:{method:'manual_two_point' as const,offsetNs:'-500000000',rateCorrectionPpb:correction}};
                const mapped=audioToTelemetryNs(10n*BILLION,drift.calibration),p=project(id,snap(mapped,'playing',speed),bind(drift));
                assert.equal(p.targetSeconds,10);assert.equal(p.playbackRate,speed/(1+correction/1e9));
            }
        }
        const negative={...sync(id),calibration:{...calibration,offsetNs:'-2000000000'}};
        assert.equal(project(id,snap(0n),bind(negative)).targetSeconds,2);
        const longer={...sync(id),calibration:{...calibration,offsetNs:'20000000000'}};
        assert.equal(project(id,snap(duration,'ended'),bind(longer)).wouldPlay,false);
        const preview=plan(id,snap(start),bind(sync(id),'preview_only'));
        if(id.kind==='wav'||id.kind==='flac'){
            assert.equal(preview.mode,'preview_only');assert.equal(preview.shouldPlay,true);
            assert.equal(preview.url,source(id).url);
            const accepted=plan(id,snap(start));assert.equal(accepted.mode,'validated');assert.equal(accepted.shouldPlay,true);
        } else {assert.equal(preview.reason,'unsupported_recording_audio_format');assert.equal(preview.url,null);assert.equal(preview.shouldPlay,false);
            assert.equal(plan(id,snap(start)).reason,'unsupported_recording_audio_format');}
        const projection=project(id,snap(start));assert.ok(!('url' in projection)&&!('shouldPlay' in projection));
    }
    assert.equal(plan(wav,snap(start),bind(v1)).shouldPlay,true);
    // Exercise admitted FLAC profiles independently of the research projection.
    for(const sampleRate of [44100,48000,96000]) {
        const sampleFrames=sampleRate*30;
        const id:S3SyncAudioIdentity={...flac,sampleRate,sampleFrames,decoder:{...flac.decoder,flacDeclaredFrames:sampleFrames}};
        for(const speed of [0.25,0.5,1,2,4] as const)for(const state of ['playing','paused','ended'] as const) {
            for(const pos of [0n,start,start+5n*BILLION,start+3n*BILLION,start+30n*BILLION,duration]) {
                const t=snap(pos,state,speed),p=project(id,t),q=plan(id,t);
                assert.equal(q.mode,'validated');assert.equal(q.url,source(id).url);
                assert.equal(q.reason,null);assert.equal(q.state,p.state);assert.equal(q.targetSeconds,p.targetSeconds);
                assert.equal(q.durationSeconds,p.durationSeconds);assert.equal(q.playbackRate,speed);assert.equal(q.shouldPlay,p.wouldPlay);
                const previewPlan=plan(id,t,bind(sync(id),'preview_only'));
                assert.deepEqual(previewPlan,{...q,mode:'preview_only'});
            }
        }
        const p=plan(id,snap(start+5n*BILLION));assert.equal(p.targetSeconds,5);assert.equal(p.shouldPlay,true);
        const neg={...sync(id),calibration:{...calibration,offsetNs:'-2000000000'}};
        assert.equal(plan(id,snap(0n),bind(neg)).targetSeconds,2);
        const drift={...sync(id),calibration:{method:'manual_two_point' as const,offsetNs:'0',rateCorrectionPpb:100000}};
        const corrected=plan(id,snap(audioToTelemetryNs(10n*BILLION,drift.calibration),'playing',2),bind(drift));
        assert.equal(corrected.targetSeconds,10);assert.equal(corrected.playbackRate,2/(1+100000/1e9));
    }
    const unqualified: S3SyncAudioIdentity[]=[
        {...flac,channels:1}, {...flac,sampleRate:32000}, {...flac,sampleRate:192000},
        {...flac,extentEvidence:'original_extent_unverified',decoder:{...flac.decoder,flacDeclaredFrames:null}},
        {...flac,decoder:{...flac.decoder,flacDeclaredFrames:1}},
        {...flac,decoder:{...flac.decoder,nativeSampleFormat:'s32'}},
        {...flac,decoder:{...flac.decoder,name:'different'}},
        {...flac,decoder:{...flac.decoder,mp3TrimmedFrames:0}}
    ];
    for(const id of unqualified)for(const mode of ['validated','preview_only'] as const){
        const q=plan(id,snap(start),bind(sync(id),mode));
        assert.equal(q.reason,'flac_playback_profile_unqualified');assert.equal(q.url,null);
        assert.equal(q.mode,null);assert.equal(q.shouldPlay,false);assert.equal(q.targetSeconds,null);
    }
    const stale=planS3VersionedReplayAudio(token,filename,snap(start),source(flac),{...bind(sync(flac)),sessionToken:token-1});
    assert.equal(stale.url,null);assert.equal(stale.shouldPlay,false);
    const mismatched=plan(flac,snap(start),bind(sync({...flac,sha256:'d'.repeat(64)})));
    assert.equal(mismatched.url,null);assert.equal(mismatched.shouldPlay,false);
    assert.equal(plan(flac,snap(start),bind(v1)).url,null);
    console.log('R6F5 qualified FLAC profiles, all speeds, preview/saved plans, offset/drift projection and unqualified/MP3 refusal: PASS');
    const refuse=(p:S3VersionedAudioProjection)=>{assert.equal(p.state,'unavailable');assert.equal(p.wouldPlay,false);assert.equal(p.targetSeconds,null);};
    const s=snap(start),a=source(mp3),b=bind(sync(mp3));
    const run=(au:S3VersionedReplayAudioStatus|null=a,bi:S3VersionedAudioBinding|null=b,tr:S3ReplayTransportSnapshot|null=s,rec:string|null=filename)=>projectS3VersionedReplayAudio(token,rec,tr,au,bi);
    refuse(run(null));refuse(run(a,null));refuse(run(a,b,null));refuse(run(a,b,s,'Other.jsonl'));
    refuse(run({...a,url:'/api/replay/audio/6'}));refuse(run(a,{...b,sessionToken:6}));refuse(run(a,bind(v1)));
    refuse(run({...a,timeline:{...a.timeline,sampleFrames:1}}));refuse(run({...a,mimeType:'audio/wav'}));
    for(const change of [{filename:'Other.mp3'},{bytes:1},{sha256:'d'.repeat(64)},{channels:1},{sampleRate:44100},{sampleFrames:1},
        {extentEvidence:'original_extent_unverified'},{decoder:{...mp3.decoder,configurationSha256:'e'.repeat(64)}},
        {decoder:{...mp3.decoder,version:'different'}},{decoder:{...mp3.decoder,mp3TrimmedFrames:0}}])
        refuse(run(a,bind({...sync(mp3),audio:{...mp3,...change} as S3SyncAudioIdentity})));
    refuse(run(a,b,{...s,durationNs:duration-1n}));
    refuse(run(a,b,{...s,speed:3 as S3ReplayTransportSnapshot['speed']}));
    refuse(run(a,bind({...sync(mp3),calibration:{method:'manual_two_point',offsetNs:'0',rateCorrectionPpb:100}},'preview_only')));
    refuse(run(a,b,{...s,elapsedNs:-1n}));refuse(run(a,b,{...s,elapsedNs:duration+1n}));
    refuse(run(a,bind({...sync(mp3),calibration:{...calibration,offsetNs:duration.toString()}})));
    refuse(run(a,bind({...sync(mp3),calibration:{method:'manual_two_point',offsetNs:'0',rateCorrectionPpb:100},telemetry:{...telemetry,completion:'interrupted'}})));
    refuse(run(source(wav),bind({...v1,wav:{...v1.wav,sha256:'d'.repeat(64)}})));
    const interrupted={...sync(mp3),telemetry:{...telemetry,completion:'interrupted' as const}};
    assert.equal(run(a,bind(interrupted)).state,'within_audio');
    // A synthetic timing fixture, not a claim of a physically decoded six-hour file.
    const sixHours=21600n*BILLION,longId:S3SyncAudioIdentity={...flac,sampleRate:192000,sampleFrames:192000*21600,
        bytes:10000000000,decoder:{...flac.decoder,flacDeclaredFrames:192000*21600}};
    const longSync={...sync(longId),telemetry:{...telemetry,durationNs:sixHours.toString()},calibration:{...calibration,offsetNs:'0'}};
    const last=projectS3VersionedReplayAudio(token,filename,{state:'playing',speed:4,elapsedNs:sixHours-1n,durationNs:sixHours},source(longId),bind(longSync));
    assert.equal(last.state,'within_audio');assert.ok(last.targetSeconds!<21600);assert.equal(last.wouldPlay,true);
    console.log('R6E2 v1/v2 WAV, FLAC/MP3/tagless projection, signed offsets, all speeds, drift, six-hour limits and supported playback gate: PASS');
    console.log('R6E2 stale session, hash/decoder/timeline mismatches, interrupted drift and invalid overlap refusal: PASS');
    if(legacyParity) {
        // Compare the actual legacy implementation on the full repository.
        const {planS3ReplayAudio}=require('./s3-offline-replay-audio-clock') as typeof import('./s3-offline-replay-audio-clock');
        const oldAudio:S3ReplayAudioStatus={status:'available',reason:null,filename:wav.filename,url:source(wav).url,format:{encoding:'PCM_INTEGER',channels:2,
            sampleRate:48000,bitsPerSample:16,blockAlign:4,byteRate:192000,dataOffset:44,dataBytes:5760000,sampleFrames:1440000,durationSeconds:30,fileBytes:wav.bytes}};
        for(const speed of [0.25,0.5,1,2,4] as const)for(const state of ['paused','playing','ended'] as const)
            for(const offset of ['-2000000000','0','2756099350','20000000000'])for(const correction of [-100000,0,100000]) {
                const saved:S3RecordingSync={...v1,calibration:{method:'manual_two_point',offsetNs:offset,rateCorrectionPpb:correction}};
                for(const elapsed of [0n,start-1n,start,5n*BILLION,30n*BILLION,40n*BILLION]) {
                    const t=snap(elapsed,state,speed);
                    const reference=planS3ReplayAudio(token,filename,t,oldAudio,{sessionToken:token,sync:saved});
                    for(const current of [saved,{...sync(wav),calibration:saved.calibration}]) {
                        const {mode,...actual}=plan(wav,t,bind(current));
                        assert.equal(mode,'validated');assert.deepEqual(actual,reference);
                    }
                }
            }
        console.log('R6E2 2160 actual legacy clock parity comparisons (v1 and v2 WAV): PASS (hardware NONE)');
    }
}
if(require.main===module){try{assert.ok(process.argv.length===2||(process.argv.length===3&&process.argv[2]==='--legacy-parity'));
    test(process.argv[2]==='--legacy-parity');}catch(error){console.error('R6E2 versioned audio clock FAILED:',error);process.exitCode=1;}}
