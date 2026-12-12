import * as assert from 'node:assert/strict';
import { reportS3Indeterminate } from './s3-processing-progress';
import type { S3ProgressSink } from './s3-processing-progress';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { assertS3CalibrationWriteClear } from './s3-calibration-write-admission';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { discoverS3RecordingAudio } from './s3-recording-audio-discovery';
import { previewS3RecordingSync, validateCalibration, saveS3RecordingSync } from './s3-recording-sync-contract';
import type { S3RecordingSync, S3SyncCalibration } from './s3-recording-sync-contract';
import { previewS3RecordingSyncV2, verifyS3RecordingSyncV2Preview, verifyS3HistoricalSyncV2 } from './s3-recording-sync-v2';
import type { S3FlacCompatibilityAdmission } from './s3-flac-decoder-compatibility';
import type { S3RecordingSyncV2 } from './s3-recording-sync-v2';
import { resolveS3DecoderPaths } from './s3-audio-decoder-runtime';
import { verifyS3FreshFile } from './s3-fresh-file-verification';

// R6D1B: worker-side explicit creation and version-aware reading. No migration,
// replacement, repair, or playback authority. Stored paths are never followed.
const MAX_SYNC = 16 * 1024;
export type S3VersionedRecordingSync = S3RecordingSync | S3RecordingSyncV2;
export type S3VersionedSyncReadResult = Readonly<{
    status: 'available'; reason: null; sync: S3VersionedRecordingSync;
}> | Readonly<{
    status: 'missing' | 'ambiguous' | 'refused'; reason: string; sync: null;
}>;
function cancelled(signal?: AbortSignal): void { assert.ok(!signal?.aborted, 'decode_cancelled'); }
function statStamp(s: fs.BigIntStats, directory = false): string {
    assert.ok(!s.isSymbolicLink() && (directory ? s.isDirectory() : s.isFile() && s.size > 0n), 'sync_invalid_source');
    return (directory ? [s.dev,s.ino,s.mode] : [s.dev,s.ino,s.mode,s.size,s.mtimeNs,s.ctimeNs]).join(':');
}
function stamp(file: string, directory = false): string { return statStamp(fs.lstatSync(file,{bigint:true}),directory); }
function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === 'ENOENT'; }
function assertAbsent(file: string): void {
    try { fs.lstatSync(file); } catch (error) { if (missing(error)) return; throw error; }
    throw new Error('sync_already_exists');
}
function refuse(status: 'missing'|'ambiguous'|'refused', reason: string): S3VersionedSyncReadResult {
    return Object.freeze({status,reason,sync:null});
}
export function sourceGuard(root: string, recording: string, choice: string | undefined, signal?: AbortSignal) {
    const found = discoverS3RecordingAudio(root,recording,choice);
    if (found.status !== 'available' || !found.selected || !found.selectedPath)
        return {found,guard:null};
    const file = found.selectedPath, selected = found.selected;
    const capture = () => [stamp(path.dirname(recording),true),stamp(recording),stamp(file)];
    const before = capture();
    const verify = () => {
        cancelled(signal);
        const again = discoverS3RecordingAudio(root,recording,choice);
        assert.ok(again.status === 'available' && again.selectedPath === file &&
            again.selected?.filename === selected.filename && again.candidates.length === found.candidates.length &&
            again.candidates.every((c,i)=>c.filename===found.candidates[i].filename && c.bytes===found.candidates[i].bytes &&
                c.formatHint===found.candidates[i].formatHint) && capture().every((s,i)=>s===before[i]),'sync_source_changed');
    };
    assert.equal(fs.lstatSync(file,{bigint:true}).size,BigInt(selected.bytes),'sync_source_changed');
    verify();
    return {found,guard:{selected,verify}};
}
export function readSidecar(file: string): {bytes:Buffer; identity:string} | null {
    let before: fs.BigIntStats;
    try { before=fs.lstatSync(file,{bigint:true}); } catch(error) { if(missing(error))return null;throw error; }
    const identity=statStamp(before);
    assert.ok(before.size<=BigInt(MAX_SYNC),'sync_sidecar_size_limit');
    const fd=fs.openSync(file,'r');
    try {
        assert.equal(statStamp(fs.fstatSync(fd,{bigint:true})),identity,'sync_sidecar_changed');
        const bytes=Buffer.alloc(Number(before.size));
        for(let pos=0;pos<bytes.length;) {
            const n=fs.readSync(fd,bytes,pos,bytes.length-pos,pos);
            assert.ok(n>0,'sync_sidecar_incomplete');pos+=n;
        }
        assert.equal(statStamp(fs.fstatSync(fd,{bigint:true})),identity,'sync_sidecar_changed');
        assert.equal(stamp(file),identity,'sync_sidecar_changed');
        return {bytes,identity};
    } finally {fs.closeSync(fd);}
}

// R6F6D: keep the existing primary sidecar for its own source. Additional
// supported audio files receive an independent, deterministic sidecar. The
// hash is a bounded filename key, NOT audio identity or playback authority.
// A scoped file is authoritative for that exact name once present (even if
// corrupt); never fall back to a different calibration or follow stored paths.
// An unreadable or unrecognizable primary remains fail-closed, not a new slot.
export function resolveS3VersionedSyncPath(root:string,recording:string,choice?:string):string {
    const found=discoverS3RecordingAudio(root,recording,choice);
    const selected=found.selected;
    assert.ok(found.status==='available'&&selected,found.reason??'sync_audio_unavailable');
    const dir=path.dirname(path.resolve(recording)),primary=path.join(dir,'sync.json');
    if(selected.formatHint!=='wav'&&selected.formatHint!=='flac')return primary;
    const scoped=path.join(dir,'sync.audio-'+createHash('sha256').update(selected.filename,'utf8').digest('hex')+'.json');
    try {fs.lstatSync(scoped);return scoped;} catch(error){if(!missing(error))throw error;}
    // The first binding keeps the established sync.json contract. A primary
    // naming another currently admitted WAV/FLAC is preserved untouched.
    // Its contents are used only to route the new independent slot, never
    // to validate or inherit an offset. The selected binding is still fully
    // validated; the primary is neither modified nor promoted by this lookup.
    try {
        const old=readSidecar(primary);if(!old)return primary;
        const value=JSON.parse(old.bytes.toString('utf8'));
        if(value?.format!=='StageS3-recording-sync'||value.telemetry?.filename!==path.basename(recording))return primary;
        const audio=value.version===1?value.wav:value.version===2?value.audio:null;
        const other=found.candidates.find(c=>c.filename===audio?.filename&&c.filename!==selected.filename&&
            (c.formatHint==='wav'||c.formatHint==='flac')&&
            (value.version===1?c.formatHint==='wav':c.formatHint===audio.kind));
        if(other)return scoped;
    }catch{/* Preserve and refuse the invalid primary on normal read/save. */}
    return primary;
}

// The generalized reader requires an explicit choice for mixed candidates,
// including legacy bindings. The original v1-only reader remains unchanged.
export async function readS3RecordingSyncVersioned(root: string, recording: string, choice?: string,
    decoderDirectory?: string, signal?: AbortSignal, progress?: S3ProgressSink): Promise<S3VersionedSyncReadResult> {
    return (await readS3RecordingSyncAdmission(root,recording,choice,decoderDirectory,signal,progress)).result;
}
// Trusted backend-only result; never serialize current execution admission to
// renderer or persist it in a sidecar. Keep the public reader shape unchanged.
export async function readS3RecordingSyncAdmission(root:string,recording:string,choice?:string,
    decoderDirectory?:string,signal?:AbortSignal,progress?:S3ProgressSink):Promise<{
        result:S3VersionedSyncReadResult;current?:S3VersionedRecordingSync;compatibility?:S3FlacCompatibilityAdmission|null
    }>{
    try {
        cancelled(signal); root=path.resolve(root);recording=path.resolve(recording);
        const {found,guard}=sourceGuard(root,recording,choice,signal);
        if(!guard)return {result:refuse(found.status==='available'?'refused':found.status,found.reason??'sync_audio_unavailable')};
        const file=resolveS3VersionedSyncPath(root,recording,guard.selected.filename);
        const original=readSidecar(file);
        if(!original)return {result:refuse('missing','no_calibration')};
        const raw:unknown=JSON.parse(original.bytes.toString('utf8'));
        assert.ok(raw!==null && typeof raw==='object' && !Array.isArray(raw),'sync_invalid_object');
        const value=raw as Record<string,unknown>;
        assert.equal(value.format,'StageS3-recording-sync');
        let sync:S3VersionedRecordingSync,current:S3VersionedRecordingSync;
        let compatibility:S3FlacCompatibilityAdmission|null=null;
        if(value.version===1) {
            assert.equal(guard.selected.formatHint,'wav','sync_legacy_requires_wav');
            reportS3Indeterminate(progress,'validate_legacy');
            sync=previewS3RecordingSync(root,recording,validateCalibration(value.calibration),guard.selected.filename);
            assert.deepEqual(value,sync,'sync_binding_mismatch');current=sync;
        } else if(value.version===2) {
            const admitted=await verifyS3HistoricalSyncV2(root,recording,value,choice,decoderDirectory,signal,progress);
            sync=admitted.historical;current=admitted.current;compatibility=admitted.compatibility;
        } else throw new Error('sync_unsupported_version');
        guard.verify();
        assert.equal(resolveS3VersionedSyncPath(root,recording,guard.selected.filename),file,'sync_sidecar_location_changed');
        const again=readSidecar(file);
        assert.ok(again && again.identity===original.identity && again.bytes.equals(original.bytes),'sync_sidecar_changed');
        compatibility?.verify();cancelled(signal);
        return {result:Object.freeze({status:'available',reason:null,sync}),current,compatibility};
    } catch {return {result:refuse('refused',signal?.aborted?'decode_cancelled':'sync_binding_or_validation_failed')};}
}

// Accepted preview required, freshly rebuilt from the selected inputs. Use
// the established exclusive-create policy: never truncate an existing sidecar.
// A process/power failure during writing may leave a partial sidecar; the
// reader refuses it. No automatic overwrite or recovery is attempted.
export async function saveS3RecordingSyncV2(root:string,recording:string,expected:S3RecordingSyncV2,
    choice?:string,decoderDirectory?:string,signal?:AbortSignal,progress?:S3ProgressSink):Promise<S3RecordingSyncV2> {
    cancelled(signal);root=path.resolve(root);recording=path.resolve(recording);
    const {found,guard}=sourceGuard(root,recording,choice,signal);
    assert.ok(guard,found.reason??'sync_audio_unavailable');
    const destination=resolveS3VersionedSyncPath(root,recording,guard.selected.filename);
    const verifyLocation=()=>assert.equal(resolveS3VersionedSyncPath(root,recording,guard.selected.filename),destination,'sync_sidecar_location_changed');
    assertS3CalibrationWriteClear(path.dirname(destination));
    assertAbsent(destination);
    // Snapshot caller-owned preview before awaiting; do not accept mutations
    // to the preview object as a new approval during the asynchronous rebuild.
    const accepted=JSON.stringify(expected);
    assert.ok(typeof accepted==='string' && Buffer.byteLength(accepted)<=MAX_SYNC,'sync_preview_size_limit');
    const sync=await verifyS3RecordingSyncV2Preview(root,recording,JSON.parse(accepted),choice,decoderDirectory,signal,progress);
    guard.verify();verifyLocation();
    const bytes=Buffer.from(JSON.stringify(sync,null,2)+'\n');
    assert.ok(bytes.length<=MAX_SYNC,'sync_sidecar_size_limit');
    assertS3CalibrationWriteClear(path.dirname(destination));
    const fd=fs.openSync(destination,'wx',0o600);
    let complete=false;
    try {
        fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);
        guard.verify();verifyLocation();
        // Only this exclusively created file has known expected bytes.
        const saved=verifyS3FreshFile(destination,bytes,MAX_SYNC);
        assert.equal(statStamp(saved),statStamp(fs.fstatSync(fd,{bigint:true})),'sync_write_verification_failed');
        complete=true;
    } finally {
        // Only clean up our own incomplete file, never another writer's file.
        let owned=false;
        if(!complete)try {
            const a=fs.fstatSync(fd,{bigint:true}),b=fs.lstatSync(destination,{bigint:true});
            owned=b.isFile()&&!b.isSymbolicLink()&&a.dev===b.dev&&a.ino===b.ino;
        } catch {/* leave uncertain file for explicit recovery */}
        try {fs.closeSync(fd);} finally {if(owned)try{fs.unlinkSync(destination);}catch{/* preserve failure */}}
    }
    return sync;
}

async function test(directory?:string):Promise<void> {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'s3-sync-persistence-'));
    const name='StageS3-2000-01-01T00-00-00-000Z-a00001',dir=path.join(root,name),recording=path.join(dir,name+'.jsonl');
    const wav=path.join(dir,'Mix.wav'),sidecar=path.join(dir,'sync.json');
    const c:S3SyncCalibration={method:'manual_offset',offsetNs:'-100000000',rateCorrectionPpb:0};
    const telemetry=[{kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
        {kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'4000000000'}].map(x=>JSON.stringify(x)).join('\n')+'\n';
    const preview=(choice?:string)=>previewS3RecordingSyncV2(root,recording,c,choice,directory);
    const read=(choice?:string,signal?:AbortSignal)=>readS3RecordingSyncVersioned(root,recording,choice,directory,signal);
    const save=(p:S3RecordingSyncV2,choice?:string,signal?:AbortSignal)=>saveS3RecordingSyncV2(root,recording,p,choice,directory,signal);
    try {
        fs.mkdirSync(dir);fs.writeFileSync(recording,telemetry);
        const frames=88217,pcm=Buffer.alloc(44+frames*4);
        pcm.write('RIFF',0);pcm.writeUInt32LE(pcm.length-8,4);pcm.write('WAVEfmt ',8);
        pcm.writeUInt32LE(16,16);pcm.writeUInt16LE(1,20);pcm.writeUInt16LE(2,22);
        pcm.writeUInt32LE(44100,24);pcm.writeUInt32LE(176400,28);pcm.writeUInt16LE(4,32);
        pcm.writeUInt16LE(16,34);pcm.write('data',36);pcm.writeUInt32LE(frames*4,40);
        for(let i=0;i<frames;i++){pcm.writeInt16LE(Math.round(12000*Math.sin(i*.11)),44+i*4);pcm.writeInt16LE(Math.round(8000*Math.cos(i*.07)),46+i*4);}
        assert.equal((await read()).status,'missing');fs.writeFileSync(wav,pcm);
        assert.equal((await read()).reason,'no_calibration');
        const v1=saveS3RecordingSync(root,recording,c),old=fs.readFileSync(sidecar);
        assert.deepEqual((await read()).sync,v1);const v2=await preview();
        await assert.rejects(save(v2),/sync_already_exists/);assert.deepEqual(fs.readFileSync(sidecar),old);
        fs.writeFileSync(path.join(dir,'Other.mp3'),'fixture');assert.equal((await read()).status,'ambiguous');
        assert.deepEqual((await read('Mix.wav')).sync,v1);assert.equal((await read('Other.mp3')).status,'refused');
        fs.unlinkSync(path.join(dir,'Other.mp3'));fs.unlinkSync(sidecar);
        const altered=Buffer.from(pcm);altered[44]^=1;fs.writeFileSync(wav,altered);
        await assert.rejects(save(v2),/binding_mismatch/);assert.ok(!fs.existsSync(sidecar));fs.writeFileSync(wav,pcm);
        const abort=new AbortController();abort.abort();await assert.rejects(save(v2,undefined,abort.signal),/decode_cancelled/);
        assert.equal((await read(undefined,abort.signal)).reason,'decode_cancelled');
        const results=await Promise.allSettled([save(v2),save(v2)]);
        assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.filter(r=>r.status==='rejected').length,1);
        const bytes=fs.readFileSync(sidecar);assert.deepEqual((await read()).sync,v2);
        await assert.rejects(save(v2),/sync_already_exists/);assert.deepEqual(fs.readFileSync(sidecar),bytes);
        for(const invalid of ['{',JSON.stringify({...v2,version:3}),JSON.stringify({...v2,audio:{...v2.audio,filename:'../Mix.wav'}}),
            JSON.stringify({...v2,audio:{...v2.audio,sampleFrames:1}}),' '.repeat(MAX_SYNC+1)]) {
            fs.writeFileSync(sidecar,invalid);assert.equal((await read()).status,'refused');assert.equal(fs.readFileSync(sidecar,'utf8'),invalid);
        }
        fs.writeFileSync(sidecar,bytes);fs.appendFileSync(recording,'\n');assert.equal((await read()).status,'refused');fs.writeFileSync(recording,telemetry);
        fs.renameSync(wav,path.join(dir,'Renamed.wav'));assert.equal((await read()).status,'refused');fs.renameSync(path.join(dir,'Renamed.wav'),wav);
        assert.deepEqual((await read()).sync,v2);fs.unlinkSync(sidecar);
        let linked=false;
        try {fs.symlinkSync(wav,sidecar,'file');linked=true;}catch(error){if(!['EPERM','EACCES','ENOSYS','ENOTSUP'].includes((error as NodeJS.ErrnoException).code??''))throw error;}
        if(linked){assert.equal((await read()).status,'refused');await assert.rejects(save(v2),/sync_already_exists/);fs.unlinkSync(sidecar);}
        assert.deepEqual(fs.readFileSync(wav),pcm);
        console.log('R6D1B v1/v2 reading, exclusive creation, concurrent save, stale/invalid binding and source preservation: PASS');
        if(!directory)return;
        const pair=resolveS3DecoderPaths(directory),env={...process.env};for(const key of Object.keys(env))if(key.toUpperCase()==='FFREPORT')delete env[key];
        for(const [filename,args] of [['Mix.flac',['-c:a','flac']],['Mix.mp3',['-c:a','libmp3lame','-q:a','2']],['Tagless.mp3',['-c:a','libmp3lame','-b:a','192k','-write_xing','0']]] as const){
            const file=path.join(dir,filename);
            execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-i',wav,...args,file],
                {env,cwd:path.dirname(pair.ffmpeg),windowsHide:true,timeout:30000,maxBuffer:1024*1024});
            const original=fs.readFileSync(file),p=await preview(filename);
            assert.deepEqual(await save(p,filename),p);const saved=fs.readFileSync(sidecar);
            assert.equal((await read()).status,'ambiguous');assert.deepEqual((await read(filename)).sync,p);
            assert.equal((await read('Mix.wav')).status,filename.endsWith('.flac')?'missing':'refused');
            // Sidecar mutation while decoder revalidation is pending must not
            // publish a success for the old sidecar, even if inputs are unchanged.
            const pending=read(filename);fs.writeFileSync(sidecar,Buffer.concat([saved,Buffer.from('\n')]));
            assert.equal((await pending).status,'refused');fs.writeFileSync(sidecar,saved);
            fs.appendFileSync(file,'x');assert.equal((await read(filename)).status,'refused');fs.writeFileSync(file,original);
            assert.deepEqual(fs.readFileSync(sidecar),saved);fs.unlinkSync(sidecar);
            assert.deepEqual(fs.readFileSync(file),original);
        }
        assert.deepEqual(fs.readFileSync(wav),pcm);assert.equal(fs.readFileSync(recording,'utf8'),telemetry);
        console.log('R6D1B real FLAC/MP3/tagless persistence, explicit choice, stale sidecar and audio refusal: PASS (hardware NONE)');
    }finally{fs.rmSync(root,{recursive:true,force:true});}
}
async function main():Promise<void>{
    const args=process.argv.slice(2);assert.ok(args.length===0||(args.length===2&&args[0]==='--probe'),'Usage: s3-recording-sync-persistence.js [--probe <absolute decoder directory>]');
    await test(args[1]);
}
if(require.main===module)void main().catch(error=>{console.error('R6D1B synchronization persistence FAILED:',error);process.exitCode=1;});
