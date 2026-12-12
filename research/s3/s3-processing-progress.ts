import * as assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

// R6G1B1: informational work counters, not admission, cancellation, or
// persistence authority. A completed stage is not a completed operation.
export type S3IndeterminatePhase = 'probe_audio' | 'validate_telemetry' | 'analyse_evidence' | 'finalize_calibration' | 'validate_legacy';
export type S3ProcessingProgress = Readonly<{
    phase: S3IndeterminatePhase | 'decode_audio' | 'hash_audio' | 'index_wav' | 'scan_telemetry';
    unit: 'frames' | 'bytes' | null;
    completed: number; total: number | null; sampleRate: number | null;
}>;
export type S3ProgressSink = (value: S3ProcessingProgress) => void;
export function isS3ProcessingProgress(value: unknown): value is S3ProcessingProgress {
    if (!value || typeof value !== 'object') return false;
    const v = value as S3ProcessingProgress;
    if (['probe_audio','validate_telemetry','analyse_evidence','finalize_calibration','validate_legacy'].includes(v.phase)) return v.unit === null && v.completed === 0 && v.total === null && v.sampleRate === null;
    if (!Number.isSafeInteger(v.completed) || v.completed < 0 || v.total === null || !Number.isSafeInteger(v.total) ||
        v.total <= 0 || v.completed > v.total) return false;
    return (v.phase === 'decode_audio' || v.phase === 'index_wav') ? v.unit === 'frames' && v.sampleRate !== null &&
        Number.isSafeInteger(v.sampleRate) && v.sampleRate > 0 :
        (v.phase === 'hash_audio' || v.phase === 'scan_telemetry') && v.unit === 'bytes' && v.sampleRate === null;
}
// Observation failures never alter validation or write outcomes.
export function reportS3Progress(sink: S3ProgressSink | undefined, value: S3ProcessingProgress): void {
    if (sink && isS3ProcessingProgress(value)) try { sink(Object.freeze({...value})); } catch { /* Observer only. */ }
}
export function reportS3Indeterminate(sink: S3ProgressSink | undefined, phase: S3IndeterminatePhase): void {
    reportS3Progress(sink, {phase,unit:null,completed:0,total:null,sampleRate:null});
}
export function reportS3AudioProbe(sink?: S3ProgressSink): void {
    reportS3Indeterminate(sink,'probe_audio');
}
export class S3ProgressCounter {
    private completed = 0;
    private lastReport = 0;
    private done = false;
    constructor(private readonly sink: S3ProgressSink | undefined, private readonly phase: Exclude<S3ProcessingProgress['phase'], S3IndeterminatePhase>,
        private readonly total: number, private readonly sampleRate: number | null = null,
        private readonly now: () => number = () => performance.now()) {
        if (sink) { this.lastReport = now(); this.emit(0); }
    }
    private emit(completed: number): void {
        reportS3Progress(this.sink,{phase:this.phase,unit:this.phase==='decode_audio'||this.phase==='index_wav'?'frames':'bytes',
            completed,total:this.total,sampleRate:this.sampleRate});
    }
    // Absolute units, not estimated percentages. Throttle messages, keep
    // full completion reserved for a successfully verified stage.
    update(completed: number): void {
        if (!this.sink || this.done || !Number.isSafeInteger(completed) || completed <= this.completed || completed > this.total) return;
        this.completed = completed;
        const at = this.now();
        if (completed < this.total && at - this.lastReport >= 250) { this.lastReport = at; this.emit(completed); }
    }
    finish(): void {
        if (!this.sink || this.done || this.completed !== this.total) return;
        this.done = true; this.emit(this.total);
    }
}
export type S3ProgressOperation = 'prepare_audio' | 'validate_saved' | 'open_flac_waveform' | 'index_visual' | 'calibrate_manual' | 'calibrate_auto' | 'calibrate_replace' | 'save_calibration';
export type S3ProgressSnapshot = Readonly<{
    sessionToken: number; operation: S3ProgressOperation;
    stage: S3ProcessingProgress | null; stageElapsedMs: number; stageEtaMs: number | null;
}>;
// Separate instance per operation/lane. A stage ETA is never an estimate of
// the whole multi-stage operation. No progress data grants playback authority.
export class S3ProgressTracker {
    private stage: S3ProcessingProgress | null = null;
    private started: number;
    private observed: number;
    constructor(private readonly sessionToken: number, private readonly operation: S3ProgressOperation,
        private readonly now: () => number = () => performance.now()) {
        this.started = this.observed = now();
    }
    readonly report: S3ProgressSink = value => {
        if (!isS3ProcessingProgress(value)) return;
        const old = this.stage, at = this.now();
        if (old?.phase === value.phase) {
            if (value.total !== old.total || value.unit !== old.unit || value.sampleRate !== old.sampleRate ||
                value.completed < old.completed) return;
        } else this.started = at;
        this.stage = Object.freeze({...value}); this.observed = at;
    };
    snapshot(): S3ProgressSnapshot {
        const stage = this.stage, elapsed = Math.max(0, this.observed - this.started);
        // Compute from the latest actual observation, not time spent waiting
        // for the next poll. Suppress noisy startup estimates.
        const eta = stage && stage.total !== null && stage.completed === stage.total ? 0 :
            stage && stage.total !== null && stage.completed > 0 && elapsed >= 1000 ?
                Math.ceil(elapsed * (stage.total - stage.completed) / stage.completed) : null;
        return Object.freeze({sessionToken:this.sessionToken,operation:this.operation,stage,
            stageElapsedMs:elapsed,stageEtaMs:eta});
    }
}
function test(): void {
    const rows: S3ProcessingProgress[] = []; let clock = 0;
    const counter = new S3ProgressCounter(v=>rows.push(v),'decode_audio',1000,48000,()=>clock);
    counter.update(100); clock=249; counter.update(200); assert.equal(rows.length,1);
    clock=250; counter.update(300); assert.equal(rows.length,2);
    clock=500; counter.update(299); counter.update(1001); counter.update(NaN); assert.equal(rows.length,2);
    counter.update(1000); assert.equal(rows.length,2); counter.finish(); counter.finish(); counter.update(999);
    assert.deepEqual(rows.map(r=>r.completed),[0,300,1000]); assert.ok(rows.every(r=>isS3ProcessingProgress(r)&&Object.isFrozen(r)));
    const unfinished=new S3ProgressCounter(v=>rows.push(v),'hash_audio',50);unfinished.update(49);unfinished.finish();
    assert.equal(rows[rows.length-1].completed,0);
    reportS3AudioProbe(v=>rows.push(v)); assert.equal(rows[rows.length-1].total,null);
    assert.equal(isS3ProcessingProgress({phase:'decode_audio',unit:'frames',completed:2,total:1,sampleRate:48000}),false);
    const throwing=new S3ProgressCounter(()=>{throw Error('observer');},'hash_audio',1);throwing.update(1);throwing.finish();
    let now = 0;
    const tracker = new S3ProgressTracker(7,'index_visual',()=>now);
    assert.equal(tracker.snapshot().stage,null);
    const row = (completed:number,total=100):S3ProcessingProgress =>
        ({phase:'index_wav',unit:'frames',completed,total,sampleRate:48000});
    tracker.report(row(0)); now=2000; tracker.report(row(50));
    assert.equal(tracker.snapshot().stageEtaMs,2000);
    now=4000; tracker.report(row(40)); tracker.report(row(60,120));
    assert.equal(tracker.snapshot().stage.completed,50);
    assert.equal(tracker.snapshot().stageEtaMs,2000);
    tracker.report(row(100)); assert.equal(tracker.snapshot().stageEtaMs,0);
    tracker.report({phase:'scan_telemetry',unit:'bytes',completed:0,total:200,sampleRate:null});
    assert.equal(tracker.snapshot().stageEtaMs,null);
    assert.equal(tracker.snapshot().sessionToken,7);
    assert.equal(tracker.snapshot().operation,'index_visual');
    reportS3Indeterminate(tracker.report,'finalize_calibration');
    assert.equal(tracker.snapshot().stage?.phase,'finalize_calibration');
    assert.equal(tracker.snapshot().stageEtaMs,null);
    tracker.report(row(0));
    assert.equal(tracker.snapshot().stage?.completed,0);
    console.log('R6G1B2B indeterminate stages and repeated validation reset: PASS');
    console.log('R6G1B2A stage ETA, invalid/regressive update refusal and stage reset: PASS');
    console.log('R6G1B1 real units, bounded reporting, monotonic progress, verified finish and observer isolation: PASS');
}
if(require.main===module){try{test();}catch(error){console.error('R6G1B1 processing progress FAILED:',error);process.exitCode=1;}}
