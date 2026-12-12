import * as assert from 'node:assert/strict';
import { reportS3Indeterminate } from './s3-processing-progress';
import type { S3ProgressSink } from './s3-processing-progress';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { sourceGuard } from './s3-recording-sync-persistence';
import { buildS3RecordingAnalysisWaveform } from './s3-recording-waveform';
import type { S3AnalysisWaveform } from './s3-recording-waveform';
import { createS3AudioTimeline } from './s3-recording-audio-validator';
import type { S3AudioTimeline } from './s3-recording-audio-validator';
import type { S3AudioCandidate, S3AudioFileKind } from './s3-recording-audio-discovery';
import { buildS3CompressedSyncEvidence } from './s3-compressed-sync-evidence';
import { estimateS3RecordingOffset } from './s3-recording-offset-estimator';
import type { S3OffsetEstimate } from './s3-recording-offset-estimator';
import { extractS3RecordingActionTimeline } from './s3-recording-action-timeline';
import { evaluateS3MasterActivity } from './s3-recording-master-activity-audit';
import { evaluateS3TransportEvidence, evaluateS3FaderEvidence } from './s3-recording-sync-evidence-audit';
import { selectS3AutoSyncProposal, evaluateS3AutoSync } from './s3-recording-auto-sync-proposal';
import type { S3AutoSyncProposal, S3AutoSyncEvidence } from './s3-recording-auto-sync-proposal';
import { resolveS3DecoderPaths } from './s3-audio-decoder-runtime';
import { S3VersionedManualCalibration } from './s3-versioned-manual-calibration';

// R6D2B2: read-only generalized automatic offset proposal, worker-side.
// Reuse all established evidence policies; do not read a saved calibration,
// create a manual draft, publish clock authority, or write sync.json here.
export type S3VersionedAutoSyncEvaluation = Readonly<{
    recording: string; audio: string; kind: S3AudioFileKind;
    candidates: readonly S3AudioCandidate[];
    telemetryStamp: string; audioStamp: string;
    telemetrySeconds: number; timeline: S3AudioTimeline;
    extentEvidence: 'native_pcm_extent' | 'declared_extent_matches' |
        'declared_flac_samples_match' | 'original_extent_unverified';
    proposal: S3AutoSyncProposal;
}>;
function stamp(file: string): string {
    const s = fs.lstatSync(file, {bigint:true});
    assert.ok(s.isFile() && !s.isSymbolicLink() && s.size > 0n, 'auto_sync_invalid_input');
    return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':');
}
function compact(e: S3AutoSyncEvidence): S3AutoSyncEvidence {
    return Object.freeze({status:e.status,reason:e.reason,offsetSeconds:e.offsetSeconds});
}
export async function evaluateS3VersionedAutoSync(root:string, recording:string, choice?:string,
    directory?:string, signal?:AbortSignal, progress?: S3ProgressSink): Promise<S3VersionedAutoSyncEvaluation> {
    assert.ok(!signal?.aborted, 'decode_cancelled');
    root=path.resolve(root); recording=path.resolve(recording);
    const {found,guard}=sourceGuard(root,recording,choice,signal);
    assert.ok(guard && found.selectedPath, found.reason ?? 'auto_sync_audio_unavailable');
    const file=found.selectedPath, selected=guard.selected;
    const telemetryStamp=stamp(recording), audioStamp=stamp(file);
    guard.verify();
    const t=extractS3RecordingActionTimeline(recording,'compact',progress);
    guard.verify();
    let wave:S3AnalysisWaveform, faderEstimate:S3OffsetEstimate;
    let extentEvidence:S3VersionedAutoSyncEvaluation['extentEvidence'];
    if(selected.formatHint==='wav') {
        reportS3Indeterminate(progress,'analyse_evidence');
        const native=buildS3RecordingAnalysisWaveform(root,recording,selected.filename);
        assert.equal(native.format.fileBytes,selected.bytes,'auto_sync_size_mismatch');
        wave=native;
        faderEstimate=estimateS3RecordingOffset(root,recording,selected.filename);
        extentEvidence='native_pcm_extent';
    } else {
        assert.ok(directory,'compressed_decoder_unavailable');
        const e=await buildS3CompressedSyncEvidence(root,recording,selected.filename,directory,signal,progress);
        assert.equal(e.audit.decoded.kind,selected.formatHint,'auto_sync_format_mismatch');
        assert.equal(e.audit.decoded.fileBytes,selected.bytes,'auto_sync_size_mismatch');
        wave={filename:e.filename,format:e.audit.decoded.timeline,levels:[e.analysis]};
        faderEstimate=e.fader;
        extentEvidence=e.audit.extentEvidence;
    }
    guard.verify();
    assert.equal(wave.filename,selected.filename,'auto_sync_selection_mismatch');
    const timeline=createS3AudioTimeline(wave.format.channels,wave.format.sampleRate,wave.format.sampleFrames);
    assert.equal(timeline.durationSeconds,wave.format.durationSeconds,'auto_sync_duration_mismatch');
    const master=evaluateS3MasterActivity(t,wave);
    const transport=evaluateS3TransportEvidence(t,wave).transport;
    const fader=evaluateS3FaderEvidence(faderEstimate);
    const telemetrySeconds=Number(t.durationNs)/1e9;
    const evidence=Object.freeze({transport:compact(transport),fader:compact(fader),
        master_start:compact(master.start),master_stop:compact(master.stop)});
    const proposal=Object.freeze(selectS3AutoSyncProposal(evidence,telemetrySeconds,timeline.durationSeconds));
    // An interrupted prefix must never become an automatic offset proposal.
    // Existing fader evidence already refuses unfinished recordings.
    assert.ok(t.completion!=='interrupted'||proposal.status!=='proposed','auto_sync_interrupted_proposal');
    guard.verify();
    assert.equal(stamp(recording),telemetryStamp,'auto_sync_source_changed');
    assert.equal(stamp(file),audioStamp,'auto_sync_source_changed');
    return Object.freeze({recording:path.basename(recording),audio:selected.filename,kind:selected.formatHint,
        candidates:found.candidates,telemetryStamp,audioStamp,telemetrySeconds,timeline,extentEvidence,proposal});
}

async function test(directory?:string):Promise<void> {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'s3-versioned-auto-sync-'));
    const name='StageS3-2000-01-01T00-00-00-000Z-a00001',dir=path.join(root,name);
    const recording=path.join(dir,name+'.jsonl'),wav=path.join(dir,'Mix.wav'),sidecar=path.join(dir,'sync.json');
    const rate=44100,frames=rate*45+17,transitions=[2,5,9,13,18,24,30,36];
    const rows:Record<string,unknown>[]=[];
    const row=(seconds:number,kind:string,fields:Record<string,unknown>={})=>rows.push({generation:1,kind,localElapsedNs:String(Math.round(seconds*1e9)),...fields});
    row(0,'recordingStarted',{format:'StageS1-compatible-telemetry'});
    row(0,'connected',{bootstrapSnapshot:true,deviceToken:'test'});
    row(0,'bootstrapSnapshot',{sourceDeviceToken:'test',mixerMapping:'default_sc_live4'});
    for(let i=1;i<=4;i++)row(0,'stateMap',{path:`/Mixer/CH${i}faderPosition`,raw:{value:0},deviceToken:'test',bootstrapSnapshot:true});
    transitions.forEach((seconds,i)=>row(seconds+2.77,'stateMap',{path:'/Mixer/CH1faderPosition',raw:{value:i%2===0?1.27:0},deviceToken:'test'}));
    row(45,'finished',{recordsBeforeFinish:rows.length});
    const encode=(items:readonly Record<string,unknown>[])=>items.map(x=>JSON.stringify(x)).join('\n')+'\n';
    const telemetry=encode(rows), run=(choice?:string,signal?:AbortSignal)=>evaluateS3VersionedAutoSync(root,recording,choice,directory,signal);
    const service=new S3VersionedManualCalibration();
    const begin=(choice?:string)=>service.beginAutomatic(root,recording,17,choice,directory);
    const exerciseHandoff=async(expected:S3VersionedAutoSyncEvaluation,choice?:string)=>{
        const result=await begin(choice),p=result.preview;
        assert.deepEqual(result.evaluation.proposal,expected.proposal);
        assert.ok(p && p.sync.version===2 && p.mode==='create');
        assert.equal(p.draft.status,'preview_only');
        assert.equal(p.draft.calibration.offsetNs,expected.proposal.offsetNs);
        assert.equal(p.sync.audio.filename,expected.audio);
        assert.equal(p.sync.audio.extentEvidence,expected.extentEvidence);
        assert.equal(p.sync.audio.sampleFrames,expected.timeline.sampleFrames);
        assert.equal(service.get(18),null);assert.ok(!fs.existsSync(sidecar));
        const edited=service.nudge(17,p.revision,10);
        assert.equal(edited.draft.calibration.offsetNs,(BigInt(p.draft.calibration.offsetNs)+10000000n).toString());
        await assert.rejects(service.save(17,p.revision),/stale/);
        assert.ok(!fs.existsSync(sidecar));
        const saved=await service.save(17,edited.revision);
        assert.equal(saved.mode,'create');assert.deepEqual(saved.sync,edited.sync);
        assert.deepEqual(JSON.parse(fs.readFileSync(sidecar,'utf8')),edited.sync);
        assert.equal(service.get(17),null);fs.unlinkSync(sidecar);
    };
    try {
        fs.mkdirSync(dir);fs.writeFileSync(recording,telemetry);
        const pcm=Buffer.alloc(44+frames*4);
        pcm.write('RIFF',0);pcm.writeUInt32LE(pcm.length-8,4);pcm.write('WAVEfmt ',8);pcm.writeUInt32LE(16,16);
        pcm.writeUInt16LE(1,20);pcm.writeUInt16LE(2,22);pcm.writeUInt32LE(rate,24);pcm.writeUInt32LE(rate*4,28);
        pcm.writeUInt16LE(4,32);pcm.writeUInt16LE(16,34);pcm.write('data',36);pcm.writeUInt32LE(frames*4,40);
        let j=0;
        for(let i=0;i<frames;i++) {
            if(j<transitions.length&&i>=transitions[j]*rate)j++;
            if(j%2){pcm.writeInt16LE(Math.round(10000*Math.sin(i*.123)),44+i*4);pcm.writeInt16LE(Math.round(8000*Math.cos(i*.071)),46+i*4);}
        }
        fs.writeFileSync(wav,pcm);
        const legacy=evaluateS3AutoSync(root,recording),native=await run();
        assert.deepEqual(native.proposal,legacy.proposal);assert.equal(native.proposal.status,'proposed');
        assert.equal(native.proposal.method,'fader');assert.equal(native.proposal.offsetNs,'2770000000');
        assert.equal(native.proposal.requiresVisualAcceptance,true);assert.equal(native.timeline.sampleFrames,frames);
        assert.equal(native.extentEvidence,'native_pcm_extent');assert.ok(!fs.existsSync(sidecar));
        await exerciseHandoff(native);
        const opening=begin(), cancelled=assert.rejects(opening,/decode_cancelled/);
        const concurrent=assert.rejects(begin(),/operation_in_progress/);service.clear();await concurrent;await cancelled;
        assert.equal(service.get(17),null);assert.ok(!fs.existsSync(sidecar));
        const stale=begin(),staleRefusal=assert.rejects(stale,/source_changed/);
        fs.appendFileSync(recording,'\n');await staleRefusal;fs.writeFileSync(recording,telemetry);
        assert.equal(service.get(17),null);assert.ok(!fs.existsSync(sidecar));
        const racing=begin(),raceRefusal=assert.rejects(racing,/existing_calibration/);
        fs.writeFileSync(sidecar,'external calibration');await raceRefusal;
        assert.equal(fs.readFileSync(sidecar,'utf8'),'external calibration');fs.unlinkSync(sidecar);
        const draft=await begin();assert.ok(draft.preview);
        fs.appendFileSync(recording,'\n');assert.equal(service.get(17),null);
        await assert.rejects(service.save(17,draft.preview.revision),/stale/);fs.writeFileSync(recording,telemetry);
        assert.ok(!fs.existsSync(sidecar));
        console.log('R6D2C automatic WAV handoff, exact nudge, explicit save, cancellation, source and sidecar races: PASS');
        // More than one WAV must be explicitly selected by the new workflow.
        const other=path.join(dir,'Other.wav');fs.copyFileSync(wav,other);
        await assert.rejects(run(),/multiple_audio_candidates/);
        assert.deepEqual((await run('Mix.wav')).proposal,native.proposal);fs.unlinkSync(other);
        await assert.rejects(run('../Mix.wav'),/invalid_audio_selection/);
        const abort=new AbortController();abort.abort();await assert.rejects(run('Mix.wav',abort.signal),/decode_cancelled/);
        const saved=Buffer.from('existing calibration must not influence the estimator\n');fs.writeFileSync(sidecar,saved);
        assert.deepEqual((await run()).proposal,native.proposal);assert.deepEqual(fs.readFileSync(sidecar),saved);
        await assert.rejects(begin(),/existing_calibration/);assert.equal(service.get(17),null);
        assert.deepEqual(fs.readFileSync(sidecar),saved);
        fs.writeFileSync(recording,encode(rows.slice(0,-1)));
        assert.equal((await run()).proposal.status,'refused');
        fs.unlinkSync(sidecar);const incomplete=await begin();
        assert.equal(incomplete.preview,null);assert.equal(incomplete.evaluation.proposal.status,'refused');
        assert.equal(service.get(17),null);assert.ok(!fs.existsSync(sidecar));
        fs.writeFileSync(recording,telemetry);fs.writeFileSync(sidecar,saved);
        console.log('R6D2B2 native proposal parity, explicit selection, interrupted refusal and no calibration writes: PASS');
        if(!directory)return;
        const pair=resolveS3DecoderPaths(directory),env={...process.env};
        for(const k of Object.keys(env))if(k.toUpperCase()==='FFREPORT')delete env[k];
        const ff=(args:string[])=>execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n',...args],
            {env,cwd:path.dirname(pair.ffmpeg),windowsHide:true,timeout:30000,maxBuffer:1024*1024});
        for(const [filename,args] of [['Mix.flac',['-c:a','flac']],['CBR.mp3',['-c:a','libmp3lame','-b:a','320k']],
            ['VBR.mp3',['-c:a','libmp3lame','-q:a','2']],['Tagless.mp3',['-c:a','libmp3lame','-b:a','192k','-write_xing','0']]] as const) {
            const file=path.join(dir,filename);ff(['-i',wav,...args,file]);const original=fs.readFileSync(file);
            const got=await run(filename);assert.equal(got.audio,filename);assert.equal(got.proposal.requiresVisualAcceptance,true);
            assert.equal(got.proposal.status,'proposed',JSON.stringify(got.proposal));assert.equal(got.proposal.method,'fader');
            assert.ok(Math.abs(Number(got.proposal.offsetNs)-2770000000)<=100000000);
            if(filename==='Mix.flac')assert.deepEqual(got.proposal,native.proposal);
            if(filename==='Tagless.mp3')assert.equal(got.extentEvidence,'original_extent_unverified');
            else assert.equal(got.timeline.sampleFrames,frames);
            assert.deepEqual(fs.readFileSync(file),original);assert.deepEqual(fs.readFileSync(sidecar),saved);
            fs.unlinkSync(sidecar);await exerciseHandoff(got,filename);fs.writeFileSync(sidecar,saved);
            console.log(`${filename}: ${got.proposal.method}, offset=${got.proposal.offsetNs} ns, extent=${got.extentEvidence}; automatic handoff and save PASS`);
        }
        await assert.rejects(run(),/multiple_audio_candidates/);
        assert.deepEqual((await run('Mix.wav')).proposal,native.proposal);
        const pending=run('Mix.flac'), rejected=assert.rejects(pending);
        fs.appendFileSync(recording,'\n');await rejected;fs.writeFileSync(recording,telemetry);
        const broken=path.join(dir,'Broken.flac');fs.writeFileSync(broken,fs.readFileSync(path.join(dir,'Mix.flac')).subarray(0,-1));
        await assert.rejects(run('Broken.flac'));
        const silent=path.join(dir,'Silent.flac');ff(['-f','lavfi','-i','anullsrc=r=44100:cl=stereo','-t','2','-c:a','flac',silent]);
        const quiet=await run('Silent.flac');assert.equal(quiet.proposal.status,'insufficient');assert.equal(quiet.proposal.offsetNs,null);
        fs.unlinkSync(sidecar);const noDraft=await begin('Silent.flac');
        assert.equal(noDraft.preview,null);assert.equal(noDraft.evaluation.proposal.status,'insufficient');
        assert.equal(service.get(17),null);assert.ok(!fs.existsSync(sidecar));fs.writeFileSync(sidecar,saved);
        assert.deepEqual(fs.readFileSync(sidecar),saved);assert.deepEqual(fs.readFileSync(wav),pcm);
        assert.equal(fs.readFileSync(recording,'utf8'),telemetry);
        console.log('R6D2B2 FLAC/CBR/VBR/tagless combined proposals, silence and stale-source refusal: PASS (hardware NONE)');
    } finally {service.clear();fs.rmSync(root,{recursive:true,force:true});}
}
async function main():Promise<void>{
    const args=process.argv.slice(2);
    assert.ok(args.length===0||(args.length===2&&args[0]==='--probe'),'Usage: s3-versioned-auto-sync.js [--probe <absolute decoder directory>]');
    await test(args[1]);
}
if(require.main===module)void main().catch(error=>{console.error('R6D2B2 versioned automatic synchronization FAILED:',error);process.exitCode=1;});
