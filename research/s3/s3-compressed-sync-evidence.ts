import * as assert from 'node:assert/strict';
import { reportS3Indeterminate } from './s3-processing-progress';
import type { S3ProgressSink } from './s3-processing-progress';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { auditS3DecodedFrames } from './s3-decoded-frame-audit';
import type { S3DecodedFrameAudit } from './s3-decoded-frame-audit';
import { PeakAccumulator } from './s3-compressed-waveform';
import { createS3AudioTimeline } from './s3-recording-audio-validator';
import type { S3AudioTimeline } from './s3-recording-audio-validator';
import { S3RmsMarkerDetector, estimateS3OffsetFromAudioMarkers, estimateS3RecordingOffset } from './s3-recording-offset-estimator';
import type { S3OffsetMarker, S3OffsetEstimate } from './s3-recording-offset-estimator';
import { buildS3RecordingAnalysisWaveform } from './s3-recording-waveform';
import type { S3WaveformLevel } from './s3-recording-waveform';
import { sourceGuard } from './s3-recording-sync-persistence';
import { resolveS3DecoderPaths } from './s3-audio-decoder-runtime';

// R6D2B1: worker-side, read-only evidence extraction for a selected
// compressed recording. RMS and peaks share the audited PCM pass. The
// existing fader estimator's policy is unchanged. No proposal selection,
// reference calibration reads, writes, or playback authority.
export class S3StreamingRmsMarkers {
    private readonly detector: S3RmsMarkerDetector;
    private readonly totalBytes: number;
    private readonly windowSamples: number;
    private readonly carry = Buffer.alloc(4);
    private received = 0;
    private pending = 0;
    private samples = 0;
    private energy = 0;
    private finished = false;
    constructor(timeline: S3AudioTimeline) {
        const t = createS3AudioTimeline(timeline.channels, timeline.sampleRate, timeline.sampleFrames);
        this.detector = new S3RmsMarkerDetector(t.sampleRate, t.channels);
        this.windowSamples = this.detector.framesPerWindow * t.channels;
        this.totalBytes = t.sampleFrames * t.channels * 4;
    }
    private sample(value: number): void {
        assert.ok(Number.isFinite(value), 'rms_nonfinite_pcm');
        this.energy += value * value;
        if (++this.samples === this.windowSamples) {
            this.detector.addWindow(this.energy);
            this.samples = 0; this.energy = 0;
        }
    }
    add(chunk: Buffer): void {
        assert.ok(!this.finished, 'rms_already_finished');
        assert.ok(chunk.length <= this.totalBytes - this.received, 'rms_pcm_overrun');
        this.received += chunk.length;
        let offset = 0;
        if (this.pending) {
            const n = Math.min(4 - this.pending, chunk.length);
            chunk.copy(this.carry, this.pending, 0, n); this.pending += n; offset += n;
            if (this.pending === 4) { this.sample(this.carry.readFloatLE(0)); this.pending = 0; }
        }
        while (offset + 4 <= chunk.length) { this.sample(chunk.readFloatLE(offset)); offset += 4; }
        if (offset < chunk.length) { this.pending = chunk.length - offset; chunk.copy(this.carry, 0, offset); }
    }
    finish(): readonly S3OffsetMarker[] {
        assert.ok(!this.finished, 'rms_already_finished');
        assert.ok(this.received === this.totalBytes && this.pending === 0, 'rms_pcm_count_mismatch');
        this.finished = true;
        // As in native WAV, an incomplete final 10 ms window is ignored.
        return this.detector.finish();
    }
}
export type S3CompressedSyncEvidence = Readonly<{
    filename: string; audit: S3DecodedFrameAudit;
    analysis: S3WaveformLevel; fader: S3OffsetEstimate;
}>;
export async function buildS3CompressedSyncEvidence(root: string, recording: string,
    choice: string | undefined, directory: string, signal?: AbortSignal, progress?: S3ProgressSink): Promise<S3CompressedSyncEvidence> {
    assert.ok(!signal?.aborted, 'decode_cancelled');
    root = path.resolve(root); recording = path.resolve(recording);
    const {found, guard} = sourceGuard(root, recording, choice, signal);
    assert.ok(guard && found.selectedPath, found.reason ?? 'sync_audio_unavailable');
    const file = found.selectedPath, selected = guard.selected;
    assert.ok(selected.formatHint === 'flac' || selected.formatHint === 'mp3', 'sync_evidence_requires_compressed');
    let waveform: PeakAccumulator | undefined, rms: S3StreamingRmsMarkers | undefined;
    const audit = await auditS3DecodedFrames(directory, file, signal, decoded => {
        assert.equal(decoded.kind, selected.formatHint, 'sync_evidence_format_mismatch');
        assert.equal(decoded.fileBytes, selected.bytes, 'sync_evidence_size_mismatch');
        const w = new PeakAccumulator(decoded.timeline), r = new S3StreamingRmsMarkers(decoded.timeline);
        waveform = w; rms = r;
        return chunk => { w.add(chunk); r.add(chunk); };
    },progress);
    reportS3Indeterminate(progress,'analyse_evidence');
    guard.verify();
    assert.ok(waveform && rms, 'sync_evidence_consumer_missing');
    const analysis = waveform.finish().analysis;
    const fader = estimateS3OffsetFromAudioMarkers(recording, rms.finish(), audit.decoded.timeline.durationSeconds);
    guard.verify();
    return Object.freeze({filename: selected.filename, audit, analysis, fader});
}

function unit(): void {
    // Partial final window, short pulse which must not become a transition,
    // exact sustained transitions, and arbitrary stdout byte boundaries.
    for (const channels of [1, 2]) {
        const rate = 8000, frames = rate * 4 + 17;
        const t = createS3AudioTimeline(channels, rate, frames), raw = Buffer.alloc(frames * channels * 4);
        for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) {
            const on = (i >= rate && i < rate * 2) || (i >= rate * 3 && i < rate * 3 + 800);
            raw.writeFloatLE(on && c === 0 ? .125 : 0, (i * channels + c) * 4);
        }
        for (const chunkSize of [1, 7, 4093, 65536]) {
            const r = new S3StreamingRmsMarkers(t);
            for (let i = 0; i < raw.length; i += chunkSize) r.add(raw.subarray(i, i + chunkSize));
            assert.deepEqual(r.finish(), [{seconds:1,audible:true},{seconds:2,audible:false}]);
            assert.throws(() => r.add(Buffer.alloc(0)), /already_finished/);
        }
        const short = new S3StreamingRmsMarkers(t); short.add(raw.subarray(0, -1));
        assert.throws(() => short.finish(), /count_mismatch/);
        assert.throws(() => new S3StreamingRmsMarkers(t).add(Buffer.alloc(raw.length + 1)), /overrun/);
        const bad = Buffer.from(raw); bad.writeFloatLE(NaN, bad.length - 4);
        assert.throws(() => new S3StreamingRmsMarkers(t).add(bad), /nonfinite/);
    }
    const detector = new S3RmsMarkerDetector(8000, 1);
    assert.throws(() => detector.addWindow(Infinity), /invalid_rms_window/);
    assert.throws(() => { for (let i=0;i<258*100;i++) detector.addWindow(Math.floor(i/100)%2 ? 1 : 0); }, /marker_limit/);
    console.log('R6D2B1 native RMS hold, stereo energy, split bytes, tail, limits and nonfinite refusal: PASS');
}
async function actual(directory: string): Promise<void> {
    const pair = resolveS3DecoderPaths(directory), root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-compressed-sync-evidence-'));
    const name = 'StageS3-2000-01-01T00-00-00-000Z-a00001', dir = path.join(root, name);
    const recording = path.join(dir, name + '.jsonl'), wav = path.join(dir, 'Mix.wav');
    const rate = 44100, frames = rate * 45 + 17;
    const transitions = [2,5,9,13,18,24,30,36];
    const rows: Record<string,unknown>[] = [];
    const row = (seconds: number, kind: string, fields: Record<string,unknown> = {}) => rows.push({generation:1,kind,localElapsedNs:String(Math.round(seconds*1e9)),...fields});
    row(0,'recordingStarted',{format:'StageS1-compatible-telemetry'});
    row(0,'connected',{bootstrapSnapshot:true,deviceToken:'test'});
    row(0,'bootstrapSnapshot',{sourceDeviceToken:'test',mixerMapping:'default_sc_live4'});
    for(let i=1;i<=4;i++)row(0,'stateMap',{path:`/Mixer/CH${i}faderPosition`,raw:{value:0},deviceToken:'test',bootstrapSnapshot:true});
    transitions.forEach((seconds,i)=>row(seconds+2.77,'stateMap',{path:'/Mixer/CH1faderPosition',raw:{value:i%2===0?1.27:0},deviceToken:'test'}));
    row(45,'finished',{recordsBeforeFinish:rows.length});
    const encode = (items: readonly Record<string,unknown>[]) => items.map(x=>JSON.stringify(x)).join('\n')+'\n';
    const telemetry=encode(rows), env={...process.env};for(const k of Object.keys(env))if(k.toUpperCase()==='FFREPORT')delete env[k];
    const read=(choice?:string,signal?:AbortSignal)=>buildS3CompressedSyncEvidence(root,recording,choice,directory,signal);
    try {
        fs.mkdirSync(dir);fs.writeFileSync(recording,telemetry);
        const pcm=Buffer.alloc(44+frames*4);
        pcm.write('RIFF',0);pcm.writeUInt32LE(pcm.length-8,4);pcm.write('WAVEfmt ',8);pcm.writeUInt32LE(16,16);
        pcm.writeUInt16LE(1,20);pcm.writeUInt16LE(2,22);pcm.writeUInt32LE(rate,24);pcm.writeUInt32LE(rate*4,28);
        pcm.writeUInt16LE(4,32);pcm.writeUInt16LE(16,34);pcm.write('data',36);pcm.writeUInt32LE(frames*4,40);
        let i=0;
        for(let f=0;f<frames;f++){
            if(i<transitions.length&&f>=transitions[i]*rate)i++;
            if(i%2){pcm.writeInt16LE(Math.round(10000*Math.sin(f*.123)),44+f*4);pcm.writeInt16LE(Math.round(8000*Math.cos(f*.071)),46+f*4);}
        }
        fs.writeFileSync(wav,pcm);
        const legacy=estimateS3RecordingOffset(root,recording),wave=buildS3RecordingAnalysisWaveform(root,recording);
        assert.equal(legacy.calibration?.offsetNs,'2770000000');
        await assert.rejects(read(),/requires_compressed/);
        const fixtures=[['Mix.flac',['-c:a','flac']],['CBR.mp3',['-c:a','libmp3lame','-b:a','320k']],['VBR.mp3',['-c:a','libmp3lame','-q:a','2']],['Tagless.mp3',['-c:a','libmp3lame','-b:a','192k','-write_xing','0']]] as const;
        for(const [filename,args] of fixtures){
            const file=path.join(dir,filename);
            execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-i',wav,...args,file],
                {env,cwd:path.dirname(pair.ffmpeg),windowsHide:true,timeout:30000,maxBuffer:1024*1024});
            const original=fs.readFileSync(file), evidence=await read(filename);
            assert.equal(evidence.filename,filename);assert.ok(evidence.analysis.binCount>0);
            if(filename.endsWith('.flac')){
                assert.deepEqual(evidence.fader,legacy);assert.deepEqual(evidence.analysis,wave.levels[0]);
            }else{
                assert.equal(evidence.fader.status,'estimated',JSON.stringify(evidence.fader));
                assert.equal(evidence.fader.audioMarkers,8);
                assert.ok(Math.abs(Number(evidence.fader.calibration!.offsetNs)-2770000000)<=100000000,'mp3_fixture_offset_error');
                if(filename==='Tagless.mp3')assert.equal(evidence.audit.extentEvidence,'original_extent_unverified');
            }
            console.log(`${filename}: offset=${evidence.fader.calibration?.offsetNs} ns, markers=${evidence.fader.audioMarkers}, extent=${evidence.audit.extentEvidence}`);
            assert.deepEqual(fs.readFileSync(file),original);
        }
        await assert.rejects(read(),/multiple_audio_candidates/);
        await assert.rejects(read('../Mix.flac'),/invalid_audio_selection/);
        const flac=path.join(dir,'Mix.flac');
        const abort=new AbortController();abort.abort();await assert.rejects(read('Mix.flac',abort.signal),/decode_cancelled/);
        const pending=read('Mix.flac');const rejected=assert.rejects(pending);
        fs.appendFileSync(recording,'\n');await rejected;fs.writeFileSync(recording,telemetry);
        fs.writeFileSync(recording,encode(rows.slice(0,-1)));assert.equal((await read('Mix.flac')).fader.status,'refused');
        fs.writeFileSync(recording,telemetry);
        // An existing calibration is not an estimator input. The same
        // evidence must be returned even when the sidecar is deliberately invalid.
        const sidecar=path.join(dir,'sync.json'), old=Buffer.from('existing reference must not be consulted\n');
        fs.writeFileSync(sidecar,old);
        assert.deepEqual((await read('Mix.flac')).fader,legacy);
        assert.deepEqual(fs.readFileSync(sidecar),old);fs.unlinkSync(sidecar);
        const silent=path.join(dir,'Silent.flac');
        execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-f','lavfi','-i',
            'anullsrc=r=44100:cl=stereo','-t','2','-c:a','flac',silent],
            {env,cwd:path.dirname(pair.ffmpeg),windowsHide:true,timeout:30000,maxBuffer:1024*1024});
        const quiet=await read('Silent.flac');assert.equal(quiet.fader.status,'insufficient');
        assert.equal(quiet.fader.calibration,null);assert.ok(quiet.analysis.peaks.every(v=>v===0));
        const broken=path.join(dir,'Broken.flac');fs.writeFileSync(broken,fs.readFileSync(flac).subarray(0,-1));
        await assert.rejects(read('Broken.flac'));
        assert.deepEqual(fs.readFileSync(wav),pcm);assert.equal(fs.readFileSync(recording,'utf8'),telemetry);
        assert.ok(!fs.existsSync(path.join(dir,'sync.json')));
        console.log('R6D2B1 real FLAC/WAV exact fader and peak parity, CBR/VBR/tagless evidence, cancellation and refusal: PASS (hardware NONE)');
    }finally{fs.rmSync(root,{recursive:true,force:true});}
}
async function main():Promise<void>{
    unit();const args=process.argv.slice(2);
    assert.ok(args.length===0||(args.length===2&&args[0]==='--probe'),'Usage: s3-compressed-sync-evidence.js [--probe <absolute decoder directory>]');
    if(args.length)await actual(args[1]);
}
if(require.main===module)void main().catch(error=>{console.error('R6D2B1 compressed synchronization evidence FAILED:',error);process.exitCode=1;});
