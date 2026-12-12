import * as assert from 'node:assert/strict';
import type { S3ProgressSink } from './s3-processing-progress';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { sourceGuard, readSidecar, saveS3RecordingSyncV2, resolveS3VersionedSyncPath } from './s3-recording-sync-persistence';
import type { S3VersionedRecordingSync } from './s3-recording-sync-persistence';
import { captureS3VersionedCalibrationAdmission, replaceS3VersionedCalibration } from './s3-recording-sync-replacement';
import type { S3VersionedCalibrationRevision, S3VersionedCalibrationReplacement } from './s3-recording-sync-replacement';
import { previewS3RecordingSyncV2 } from './s3-recording-sync-v2';
import { createS3ManualOffsetDraft, parseS3ManualOffsetSeconds, nudgeS3ManualOffset } from './s3-manual-offset-draft';
import type { S3ManualOffsetDraft } from './s3-manual-offset-draft';
import { saveS3RecordingSync } from './s3-recording-sync-contract';
import { resolveS3DecoderPaths } from './s3-audio-decoder-runtime';
import type { S3VersionedAutoSyncEvaluation } from './s3-versioned-auto-sync';
import type { S3ReconstructionCalibrationContext, S3ReconstructionCalibrationReceipt } from './s3-reconstruction-calibration-draft';

// R6D2A: worker-owned manual draft lifecycle. Only trusted admitted session
// paths and server-selected decoder configuration. No browser or transport
// integration yet. A draft is never a persisted binding or playback authority.
export type S3VersionedManualPreview = Readonly<{
    sessionToken: number; revision: number; mode: 'create' | 'replace';
    draft: S3ManualOffsetDraft; sync: S3VersionedRecordingSync;
}>;
// An automatic evaluation is advisory, even when it initializes a draft.
export type S3AutomaticManualHandoff = Readonly<{
    evaluation: S3VersionedAutoSyncEvaluation;
    preview: S3VersionedManualPreview | null;
}>;
export type S3VersionedManualSave = Readonly<{
    mode: 'create'; sync: S3VersionedRecordingSync;
}> | (Readonly<{mode: 'replace'}> & S3VersionedCalibrationReplacement);
type Context = Readonly<{
    root: string; recording: string; choice: string | undefined; directory: string | undefined;
    verify: () => void; sidecar:string; original: S3VersionedCalibrationRevision | null;
}>;
function bounds(sync: S3VersionedRecordingSync) {
    const audio = sync.version === 1 ? sync.wav : sync.audio;
    return {telemetryDurationNs: sync.telemetry.durationNs, sampleRate: audio.sampleRate, sampleFrames: audio.sampleFrames};
}
function checkSidecar(file: string, original: S3VersionedCalibrationRevision | null): void {
    const saved = readSidecar(file);
    if (!original) assert.equal(saved, null, 'manual_existing_calibration');
    else {
        assert.ok(saved && saved.identity === original.stamp &&
            createHash('sha256').update(saved.bytes).digest('hex') === original.sha256, 'manual_saved_revision_changed');
        assert.deepEqual(JSON.parse(saved.bytes.toString('utf8')), original.sync, 'manual_saved_revision_changed');
    }
}
function withOffset(sync: S3VersionedRecordingSync, draft: S3ManualOffsetDraft): S3VersionedRecordingSync {
    // Both contracts return frozen identities. Keep the same schema and
    // exact identities; only the calibration is changed by a draft operation.
    return Object.freeze({...sync, calibration: draft.calibration});
}
export class S3VersionedManualCalibration {
    #context: Context | null = null;
    #preview: S3VersionedManualPreview | null = null;
    #revision = 0;
    #phase: 'idle' | 'opening' | 'saving' = 'idle';
    #opening: AbortController | null = null;
    // A reconstruction-only instance can never enter an ordinary sidecar
    // create, replace or automatic-save path, even after cancellation.
    constructor(private readonly reconstruction?:S3ReconstructionCalibrationContext){}
    private reset(): void { this.#context = null; this.#preview = null; }
    beginReconstruction(sessionToken:number):S3VersionedManualPreview{
        const c=this.reconstruction;
        assert.ok(c&&this.#phase==='idle'&&!this.#preview&&Number.isSafeInteger(sessionToken)&&sessionToken>0,'manual_reconstruction_begin_refused');
        c.verify();
        const draft=createS3ManualOffsetDraft({telemetryDurationNs:c.telemetryIdentity.durationNs,
            sampleRate:c.audioIdentity.sampleRate,sampleFrames:c.audioIdentity.sampleFrames},BigInt(c.initialOffsetNs));
        const sync:S3VersionedRecordingSync=Object.freeze({format:'StageS3-recording-sync',version:2,
            telemetry:c.telemetryIdentity,audio:c.audioIdentity,calibration:draft.calibration});
        c.verify();return this.#preview=Object.freeze({sessionToken,revision:this.nextRevision(),mode:'create',draft,sync});
    }
    acceptReconstruction(sessionToken:number,revision:number):S3ReconstructionCalibrationReceipt{
        const c=this.reconstruction;assert.ok(c,'manual_reconstruction_context_required');
        const p=this.requireCurrent(sessionToken,revision);
        assert.deepEqual(p.sync.telemetry,c.telemetryIdentity,'manual_reconstruction_telemetry_changed');
        assert.ok(p.sync.version===2);assert.deepEqual(p.sync.audio,c.audioIdentity,'manual_reconstruction_audio_changed');
        const accepted=c.accept(p.draft.calibration.offsetNs);this.reset();return accepted;
    }
    clear(): void {
        // Publication may already have happened. Do not present a save as
        // cancelled; callers must await it before changing sessions.
        assert.notEqual(this.#phase, 'saving', 'manual_save_in_progress');
        this.#opening?.abort(); this.reconstruction?.cancel(); this.reset();
    }
    private nextRevision(): number {
        assert.ok(this.#revision < Number.MAX_SAFE_INTEGER, 'manual_revision_limit');
        return ++this.#revision;
    }
    async begin(root: string, recording: string, sessionToken: number, offsetSeconds: string,
        choice?: string, directory?: string, progress?: S3ProgressSink): Promise<S3VersionedManualPreview> {
        assert.ok(!this.reconstruction,'manual_reconstruction_ordinary_begin_refused');
        return this.open(root, recording, sessionToken, choice, directory, parseS3ManualOffsetSeconds(offsetSeconds),progress);
    }
    // Generate the proposal inside the same guarded opening operation. No
    // caller-supplied proposal, offset, hash or saved calibration is trusted.
    // A non-proposal returns its diagnostics with no editable draft.
    async beginAutomatic(root: string, recording: string, sessionToken: number,
        choice?: string, directory?: string, progress?: S3ProgressSink): Promise<S3AutomaticManualHandoff> {
        assert.ok(!this.reconstruction,'manual_reconstruction_ordinary_auto_refused');
        assert.ok(Number.isSafeInteger(sessionToken) && sessionToken > 0, 'manual_invalid_session');
        assert.equal(this.#phase, 'idle', 'manual_operation_in_progress');
        this.reset(); this.#phase = 'opening';
        const controller = new AbortController(); this.#opening = controller;
        try {
            root = path.resolve(root); recording = path.resolve(recording);
            const {found, guard} = sourceGuard(root, recording, choice, controller.signal);
            assert.ok(guard && found.selectedPath, found.reason ?? 'manual_audio_unavailable');
            const sidecar=resolveS3VersionedSyncPath(root,recording,guard.selected.filename);
            checkSidecar(sidecar, null);
            // Hold the source guard across BOTH evaluation and preview. For
            // compressed input also hold decoder file identity across them.
            const selected = guard.selected;
            const decoderStamp = () => {
                if (selected.formatHint === 'wav') return [];
                assert.ok(directory, 'compressed_decoder_unavailable');
                const pair = resolveS3DecoderPaths(directory);
                return [pair.ffmpeg, pair.ffprobe].map(file => {
                    const st = fs.lstatSync(file, {bigint:true});
                    assert.ok(st.isFile() && !st.isSymbolicLink() && st.size > 0n, 'manual_decoder_invalid');
                    return [file,st.dev,st.ino,st.mode,st.size,st.mtimeNs,st.ctimeNs].join(':');
                });
            };
            const decoders = decoderStamp();
            const verify = () => {
                guard.verify(); assert.equal(resolveS3VersionedSyncPath(root,recording,selected.filename),sidecar,'sync_sidecar_location_changed');
                checkSidecar(sidecar, null);
                assert.deepEqual(decoderStamp(), decoders, 'manual_decoder_changed');
            };
            verify();
            const {evaluateS3VersionedAutoSync} = await import('./s3-versioned-auto-sync');
            verify();
            const evaluation = await evaluateS3VersionedAutoSync(root, recording, choice, directory, controller.signal, progress);
            verify();
            const proposal = evaluation.proposal;
            if (proposal.status !== 'proposed') return Object.freeze({evaluation, preview:null});
            assert.ok(proposal.requiresVisualAcceptance === true && proposal.offsetNs !== null &&
                /^(0|-?[1-9]\d{0,17})$/.test(proposal.offsetNs), 'manual_invalid_auto_proposal');
            const offset = BigInt(proposal.offsetNs);
            const sync = await previewS3RecordingSyncV2(root, recording,
                {method:'manual_offset', offsetNs:offset.toString(), rateCorrectionPpb:0}, choice, directory, controller.signal, progress);
            verify();
            assert.ok(sync.telemetry.completion !== 'interrupted', 'manual_auto_interrupted');
            assert.equal(evaluation.recording, sync.telemetry.filename, 'manual_auto_telemetry_mismatch');
            assert.equal(evaluation.telemetrySeconds, Number(sync.telemetry.durationNs)/1e9, 'manual_auto_telemetry_mismatch');
            assert.equal(evaluation.audio, sync.audio.filename, 'manual_auto_audio_mismatch');
            assert.equal(evaluation.kind, sync.audio.kind, 'manual_auto_audio_mismatch');
            assert.equal(evaluation.extentEvidence, sync.audio.extentEvidence, 'manual_auto_extent_mismatch');
            assert.equal(evaluation.timeline.channels, sync.audio.channels, 'manual_auto_timeline_mismatch');
            assert.equal(evaluation.timeline.sampleRate, sync.audio.sampleRate, 'manual_auto_timeline_mismatch');
            assert.equal(evaluation.timeline.sampleFrames, sync.audio.sampleFrames, 'manual_auto_timeline_mismatch');
            const draft = createS3ManualOffsetDraft(bounds(sync), offset);
            const revision = this.nextRevision();
            this.#context = Object.freeze({root, recording, choice, directory, sidecar, original:null, verify});
            this.#preview = Object.freeze({sessionToken, revision, mode:'create', draft, sync:withOffset(sync,draft)});
            return Object.freeze({evaluation, preview:this.#preview});
        } finally { this.#opening = null; this.#phase = 'idle'; }
    }
    async beginRecalibration(root: string, recording: string, sessionToken: number,
        choice?: string, directory?: string, progress?: S3ProgressSink): Promise<S3VersionedManualPreview> {
        assert.ok(!this.reconstruction,'manual_reconstruction_ordinary_replace_refused');
        return this.open(root, recording, sessionToken, choice, directory, null, progress);
    }
    private async open(root: string, recording: string, sessionToken: number, choice: string | undefined,
        directory: string | undefined, offset: bigint | null, progress?: S3ProgressSink): Promise<S3VersionedManualPreview> {
        assert.ok(Number.isSafeInteger(sessionToken) && sessionToken > 0, 'manual_invalid_session');
        assert.equal(this.#phase, 'idle', 'manual_operation_in_progress');
        this.reset(); this.#phase = 'opening';
        const controller = new AbortController(); this.#opening = controller;
        try {
            root = path.resolve(root); recording = path.resolve(recording);
            const {found, guard} = sourceGuard(root, recording, choice, controller.signal);
            assert.ok(guard, found.reason ?? 'manual_audio_unavailable');
            const sidecar=resolveS3VersionedSyncPath(root,recording,guard.selected.filename);
            let verifyDecoder=()=>{};
            const verify=()=>{guard.verify();assert.equal(resolveS3VersionedSyncPath(root,recording,guard.selected.filename),sidecar,'sync_sidecar_location_changed');verifyDecoder();};
            let original: S3VersionedCalibrationRevision | null = null;
            let sync: S3VersionedRecordingSync;
            if (offset === null) {
                const admitted=await captureS3VersionedCalibrationAdmission(root,recording,choice,directory,controller.signal,progress);
                original=admitted.revision;sync=admitted.current;
                if(admitted.compatibility)verifyDecoder=()=>admitted.compatibility!.verify();
                assert.equal(sync.calibration.rateCorrectionPpb, 0, 'manual_drift_not_supported');
                offset = BigInt(sync.calibration.offsetNs);
            } else {
                checkSidecar(sidecar, null);
                sync = await previewS3RecordingSyncV2(root, recording,
                    {method: 'manual_offset', offsetNs: offset.toString(), rateCorrectionPpb: 0}, choice, directory, controller.signal, progress);
            }
            verify(); checkSidecar(sidecar, original);
            const draft = createS3ManualOffsetDraft(bounds(sync), offset);
            const revision = this.nextRevision();
            this.#context = Object.freeze({root, recording, choice, directory, sidecar, original, verify});
            this.#preview = Object.freeze({sessionToken, revision, mode: original ? 'replace' : 'create', draft, sync: withOffset(sync, draft)});
            return this.#preview;
        } finally { this.#opening = null; this.#phase = 'idle'; }
    }
    get(sessionToken: number): S3VersionedManualPreview | null {
        const c = this.#context, p = this.#preview;
        if (this.#phase !== 'idle' || !p || (!c&&!this.reconstruction) || p.sessionToken !== sessionToken) return null;
        try {
            if(this.reconstruction)this.reconstruction.verify();
            else {c!.verify();checkSidecar(c!.sidecar,c!.original);}
            return p;
        }catch {this.reconstruction?.cancel();this.reset();return null;}
    }
    private requireCurrent(sessionToken: number, revision: number): S3VersionedManualPreview {
        const p = this.get(sessionToken);
        assert.ok(p && p.revision === revision, 'manual_stale_session_or_revision');
        return p;
    }
    private update(p: S3VersionedManualPreview, draft: S3ManualOffsetDraft): S3VersionedManualPreview {
        this.#preview = Object.freeze({...p, revision: this.nextRevision(), draft, sync: withOffset(p.sync, draft)});
        return this.#preview;
    }
    setOffset(sessionToken: number, revision: number, seconds: string): S3VersionedManualPreview {
        const p = this.requireCurrent(sessionToken, revision);
        return this.update(p, createS3ManualOffsetDraft(bounds(p.sync), parseS3ManualOffsetSeconds(seconds)));
    }
    nudge(sessionToken: number, revision: number, deltaMs: number): S3VersionedManualPreview {
        const p = this.requireCurrent(sessionToken, revision);
        return this.update(p, nudgeS3ManualOffset(bounds(p.sync), BigInt(p.draft.calibration.offsetNs), deltaMs));
    }
    async save(sessionToken: number, revision: number, progress?: S3ProgressSink): Promise<S3VersionedManualSave> {
        assert.ok(!this.reconstruction,'manual_reconstruction_sidecar_write_refused');
        const p = this.requireCurrent(sessionToken, revision), c = this.#context!;
        this.#phase = 'saving';
        try {
            if (c.original) {
                const result = await replaceS3VersionedCalibration(c.root, c.recording, c.original, p.sync, c.choice, c.directory, undefined, progress);
                return Object.freeze({mode: 'replace', ...result});
            }
            assert.equal(p.sync.version, 2, 'manual_new_binding_requires_v2');
            const sync = await saveS3RecordingSyncV2(c.root, c.recording, p.sync, c.choice, c.directory, undefined, progress);
            return Object.freeze({mode: 'create', sync});
        } finally { this.reset(); this.#phase = 'idle'; }
    }
}

async function test(directory?: string): Promise<void> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-versioned-manual-'));
    const name = 'StageS3-2000-01-01T00-00-00-000Z-a00001';
    const dir = path.join(root, name), recording = path.join(dir, name + '.jsonl');
    const wav = path.join(dir, 'Mix.wav'), sidecar = path.join(dir, 'sync.json');
    const service = new S3VersionedManualCalibration();
    const telemetry = [{kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
        {kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'4000000000'}].map(x=>JSON.stringify(x)).join('\n')+'\n';
    const begin = (token: number, choice?: string) => service.begin(root,recording,token,'-0.125000001',choice,directory);
    const edit = (token: number, choice?: string) => service.beginRecalibration(root,recording,token,choice,directory);
    const exercise = async (choice?: string) => {
        const p = await begin(7, choice);
        assert.equal(p.mode,'create'); assert.equal(p.sync.version,2); assert.equal(p.draft.calibration.offsetNs,'-125000001');
        assert.equal(p.draft.overlapStartNs,'0'); assert.equal(service.get(8),null);
        const q = service.nudge(7,p.revision,10);
        assert.equal(q.draft.calibration.offsetNs,'-115000001');
        assert.throws(()=>service.nudge(7,p.revision,1),/stale/);
        assert.throws(()=>service.setOffset(7,q.revision,'4'),/overlap/);
        assert.equal(service.get(7),q); assert.ok(!fs.existsSync(sidecar));
        const pending = service.save(7,q.revision);
        await assert.rejects(service.save(7,q.revision),/stale/);
        // The save is asynchronous even for WAV; do not allow session clear.
        assert.throws(()=>service.clear(),/save_in_progress/);
        const saved = await pending; assert.equal(saved.mode,'create'); assert.deepEqual(saved.sync,q.sync);
        assert.equal(service.get(7),null); const bytes = fs.readFileSync(sidecar);
        await assert.rejects(begin(7,choice),/existing_calibration/);
        const r = await edit(7,choice); assert.ok(r.revision>q.revision); assert.equal(r.mode,'replace');
        assert.equal(r.draft.calibration.offsetNs,q.draft.calibration.offsetNs);
        const n = service.setOffset(7,r.revision,'0.250000001');
        assert.deepEqual(fs.readFileSync(sidecar),bytes);
        const replaced = await service.save(7,n.revision); assert.equal(replaced.mode,'replace');
        if(replaced.mode!=='replace')throw new Error('replacement required');
        assert.deepEqual(replaced.sync,n.sync); assert.deepEqual(fs.readFileSync(path.join(dir,replaced.backupFilename)),bytes);
        assert.equal(replaced.lockCleanupPending,false); assert.equal(service.get(7),null);
        const stale = await edit(7,choice); fs.appendFileSync(sidecar,'\n');
        assert.equal(service.get(7),null); await assert.rejects(service.save(7,stale.revision),/stale/);
        fs.unlinkSync(sidecar);
    };
    try {
        fs.mkdirSync(dir);fs.writeFileSync(recording,telemetry);
        const frames=88217,pcm=Buffer.alloc(44+frames*4);
        pcm.write('RIFF',0);pcm.writeUInt32LE(pcm.length-8,4);pcm.write('WAVEfmt ',8);pcm.writeUInt32LE(16,16);
        pcm.writeUInt16LE(1,20);pcm.writeUInt16LE(2,22);pcm.writeUInt32LE(44100,24);pcm.writeUInt32LE(176400,28);
        pcm.writeUInt16LE(4,32);pcm.writeUInt16LE(16,34);pcm.write('data',36);pcm.writeUInt32LE(frames*4,40);
        for(let i=0;i<frames;i++){pcm.writeInt16LE(Math.round(10000*Math.sin(i*.11)),44+i*4);pcm.writeInt16LE(Math.round(8000*Math.cos(i*.07)),46+i*4);}
        fs.writeFileSync(wav,pcm); await exercise();
        const legacy=saveS3RecordingSync(root,recording,{method:'manual_offset',offsetNs:'0',rateCorrectionPpb:0});
        const r=await edit(7);assert.equal(r.sync.version,1);assert.deepEqual(r.sync,legacy);
        const q=service.nudge(7,r.revision,-10);const saved=await service.save(7,q.revision);
        assert.equal(saved.sync.version,1);fs.unlinkSync(sidecar);
        const p=await begin(9);service.clear();const next=await begin(9);assert.ok(next.revision>p.revision);
        await assert.rejects(service.save(9,p.revision),/stale/);
        fs.appendFileSync(recording,'\n');assert.equal(service.get(9),null);fs.writeFileSync(recording,telemetry);
        const drift=await previewS3RecordingSyncV2(root,recording,{method:'manual_two_point',offsetNs:'0',rateCorrectionPpb:100});
        await saveS3RecordingSyncV2(root,recording,drift);await assert.rejects(edit(9),/drift_not_supported/);fs.unlinkSync(sidecar);
        console.log('R6D2A WAV v1/v2 manual draft, exact signed edits, stale revision, save/replace and drift refusal: PASS');
        if(!directory)return;
        const pair=resolveS3DecoderPaths(directory),env:NodeJS.ProcessEnv={...process.env};for(const key of Object.keys(env))if(key.toUpperCase()==='FFREPORT')delete env[key];
        for(const [filename,args] of [['Mix.flac',['-c:a','flac']],['Mix.mp3',['-c:a','libmp3lame','-q:a','2']],['Tagless.mp3',['-c:a','libmp3lame','-b:a','192k','-write_xing','0']]] as const){
            const file=path.join(dir,filename);execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-i',wav,...args,file],
                {env,cwd:path.dirname(pair.ffmpeg),windowsHide:true,timeout:30000,maxBuffer:1024*1024});
            const original=fs.readFileSync(file);await assert.rejects(begin(7),/multiple_audio_candidates/);
            const opening=begin(7,filename);const refusal=assert.rejects(opening);service.clear();await refusal;assert.equal(service.get(7),null);
            assert.ok(!fs.existsSync(sidecar));await exercise(filename);
            const p=await begin(7,filename);fs.appendFileSync(file,'x');await assert.rejects(service.save(7,p.revision),/stale/);
            fs.writeFileSync(file,original);assert.deepEqual(fs.readFileSync(file),original);
            console.log(`${filename}: manual preview, nudges, save and replacement PASS`);
        }
        assert.deepEqual(fs.readFileSync(wav),pcm);assert.equal(fs.readFileSync(recording,'utf8'),telemetry);
        console.log('R6D2A real FLAC/MP3/tagless manual lifecycle, cancellation, explicit selection and stale source refusal: PASS (hardware NONE)');
    }finally{service.clear();fs.rmSync(root,{recursive:true,force:true});}
}
async function main():Promise<void>{
    const args=process.argv.slice(2);assert.ok(args.length===0||(args.length===2&&args[0]==='--probe'),'Usage: s3-versioned-manual-calibration.js [--probe <absolute decoder directory>]');
    await test(args[1]);
}
if(require.main===module)void main().catch(error=>{console.error('R6D2A manual calibration FAILED:',error);process.exitCode=1;});
