import * as assert from 'node:assert/strict';
import { reportS3Indeterminate } from './s3-processing-progress';
import type { S3ProgressSink } from './s3-processing-progress';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { assertS3CalibrationWriteClear } from './s3-calibration-write-admission';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { sourceGuard, readSidecar, readS3RecordingSyncVersioned, readS3RecordingSyncAdmission, saveS3RecordingSyncV2, resolveS3VersionedSyncPath } from './s3-recording-sync-persistence';
import type { S3VersionedRecordingSync } from './s3-recording-sync-persistence';
import { previewS3RecordingSync, saveS3RecordingSync } from './s3-recording-sync-contract';
import { previewS3RecordingSyncV2, verifyS3RecordingSyncV2Preview } from './s3-recording-sync-v2';
import { resolveS3DecoderPaths } from './s3-audio-decoder-runtime';
import { verifyS3FreshFile } from './s3-fresh-file-verification';

// R6D1C: explicit offset-only replacement, same source and schema. Worker-side
// only. Cooperating writers share the legacy lock; external editors do not.
const MAX_SYNC = 16 * 1024;
export type S3VersionedCalibrationRevision = Readonly<{
    sync: S3VersionedRecordingSync; stamp: string; sha256: string;
}>;
export type S3VersionedCalibrationReplacement = Readonly<{
    sync: S3VersionedRecordingSync; backupFilename: string; lockCleanupPending: boolean;
}>;
function digest(b: Buffer): string { return createHash('sha256').update(b).digest('hex'); }
function clone<T>(v: T): T {
    const s = JSON.stringify(v);
    assert.ok(typeof s === 'string' && Buffer.byteLength(s) <= MAX_SYNC, 'sync_revision_size_limit');
    return JSON.parse(s) as T;
}
function cancelled(signal?: AbortSignal): void { assert.ok(!signal?.aborted, 'decode_cancelled'); }
function checkRevision(file: string, revision: S3VersionedCalibrationRevision): Buffer {
    const current = readSidecar(file);
    assert.ok(current && current.identity === revision.stamp && digest(current.bytes) === revision.sha256, 'sync_revision_changed');
    assert.deepEqual(JSON.parse(current.bytes.toString('utf8')), revision.sync, 'sync_revision_changed');
    return current.bytes;
}
function sameBinding(a: S3VersionedRecordingSync, b: S3VersionedRecordingSync,compareAudio=true): void {
    assert.equal(a.version, b.version, 'sync_replacement_version_change');
    assert.deepEqual(a.telemetry, b.telemetry, 'sync_replacement_telemetry_changed');
    if (a.version === 1 && b.version === 1) assert.deepEqual(a.wav, b.wav, 'sync_replacement_audio_changed');
    else if (a.version === 2 && b.version === 2) {
        // Only defer this early check for FLAC; admission and the independently
        // rebuilt current preview below still compare exact current identities.
        if(compareAudio||a.audio.kind!=='flac'||b.audio.kind!=='flac')assert.deepEqual(a.audio,b.audio,'sync_replacement_audio_changed');
    }
    else throw new Error('sync_replacement_version_change');
    assert.equal(a.calibration.rateCorrectionPpb, 0, 'sync_replacement_drift_not_supported');
    assert.ok(b.calibration.method === 'manual_offset' && b.calibration.rateCorrectionPpb === 0, 'sync_replacement_requires_manual_offset');
}
// Bind the exact sidecar revision before asynchronous validation.
export async function captureS3VersionedCalibration(root: string, recording: string, choice?: string,
    directory?: string, signal?: AbortSignal, progress?: S3ProgressSink): Promise<S3VersionedCalibrationRevision> {
    return (await captureS3VersionedCalibrationAdmission(root,recording,choice,directory,signal,progress)).revision;
}
// The old sidecar remains the revision authority. The editable draft uses
// independently inspected current evidence, never an old decoder tuple.
export async function captureS3VersionedCalibrationAdmission(root:string,recording:string,choice?:string,
    directory?:string,signal?:AbortSignal,progress?:S3ProgressSink){
    cancelled(signal); root = path.resolve(root); recording = path.resolve(recording);
    const {found, guard} = sourceGuard(root, recording, choice, signal);
    assert.ok(guard, found.reason ?? 'sync_audio_unavailable');
    const file = resolveS3VersionedSyncPath(root,recording,guard.selected.filename), before = readSidecar(file);
    assert.ok(before, 'sync_missing_revision');
    const admitted=await readS3RecordingSyncAdmission(root,recording,choice,directory,signal,progress),read=admitted.result;
    assert.ok(read.status==='available'&&admitted.current,read.reason??'sync_invalid_revision');
    const revision = Object.freeze({sync: read.sync, stamp: before.identity, sha256: digest(before.bytes)});
    guard.verify(); assert.equal(resolveS3VersionedSyncPath(root,recording,guard.selected.filename),file,'sync_sidecar_location_changed');
    checkRevision(file, revision);admitted.compatibility?.verify();
    return {revision,current:admitted.current,compatibility:admitted.compatibility};
}
type Owned = Readonly<{dev: bigint; ino: bigint}>;
function owned(file: string, id: Owned): boolean {
    try { const s = fs.lstatSync(file, {bigint: true}); return s.isFile() && !s.isSymbolicLink() && s.dev === id.dev && s.ino === id.ino; }
    catch { return false; }
}
function removeOwned(file: string, id: Owned): boolean {
    if (!owned(file, id)) return false;
    try { fs.unlinkSync(file); return true; } catch { return false; }
}
// The retry policy applies only to our own fresh files with known bytes.
// Existing calibration revision checks must continue to use readSidecar.
function verifyOwnedFresh(file: string, id: Owned, bytes: Buffer, reason: string): void {
    assert.ok(owned(file, id), reason);
    const verified = verifyS3FreshFile(file, bytes, MAX_SYNC);
    assert.ok(verified.dev === id.dev && verified.ino === id.ino && owned(file, id), reason);
}
function writeExclusive(file: string, bytes: Buffer): Owned {
    const fd = fs.openSync(file, 'wx', 0o600); let id: Owned | undefined, complete = false;
    try {
        const s = fs.fstatSync(fd, {bigint: true}); id = {dev: s.dev, ino: s.ino};
        fs.writeFileSync(fd, bytes); fs.fsyncSync(fd);
        verifyOwnedFresh(file, id, bytes, 'sync_stage_verification_failed');
        complete = true; return id;
    } finally { try { fs.closeSync(fd); } finally { if (!complete && id) removeOwned(file, id); } }
}
export async function replaceS3VersionedCalibration(root: string, recording: string,
    original: S3VersionedCalibrationRevision, accepted: S3VersionedRecordingSync, choice?: string,
    directory?: string, signal?: AbortSignal, progress?: S3ProgressSink): Promise<S3VersionedCalibrationReplacement> {
    cancelled(signal); root = path.resolve(root); recording = path.resolve(recording);
    const revision = clone(original), expected = clone(accepted);
    sameBinding(revision.sync, expected,false);
    const {found, guard} = sourceGuard(root, recording, choice, signal);
    assert.ok(guard, found.reason ?? 'sync_audio_unavailable');
    const dir = path.dirname(recording), destination = resolveS3VersionedSyncPath(root,recording,guard.selected.filename), lock = path.join(dir, 'sync.replace.lock');
    const verifyLocation=()=>assert.equal(resolveS3VersionedSyncPath(root,recording,guard.selected.filename),destination,'sync_sidecar_location_changed');
    checkRevision(destination, revision); guard.verify(); verifyLocation();
    const nonce = randomUUID(), backupFilename = `sync.backup-${nonce}.json`, backup = path.join(dir, backupFilename), temp = path.join(dir, `sync.pending-${nonce}.tmp`);
    assertS3CalibrationWriteClear(dir);
    const lockId = writeExclusive(lock, Buffer.from(nonce + '\n'));
    let tempId: Owned | undefined, committed: S3VersionedRecordingSync | undefined, lockCleanupPending = false;
    try {
        const oldBytes = checkRevision(destination, revision);
        const admitted=await readS3RecordingSyncAdmission(root,recording,choice,directory,signal,progress),old=admitted.result;
        assert.ok(old.status==='available'&&admitted.current,old.reason??'sync_invalid_revision');
        assert.deepEqual(old.sync, revision.sync, 'sync_revision_changed');
        guard.verify(); verifyLocation(); checkRevision(destination, revision);
        if(expected.version===1)reportS3Indeterminate(progress,'validate_legacy');
        const next = expected.version === 1 ?
            previewS3RecordingSync(root, recording, expected.calibration, guard.selected.filename) :
            await verifyS3RecordingSyncV2Preview(root, recording, expected, choice, directory, signal, progress);
        assert.deepEqual(next, expected, 'sync_accepted_preview_changed');
        // Old historical identity was admitted separately; never compare a
        // historical preview as if it were the newly accepted current one.
        sameBinding(admitted.current,next);admitted.compatibility?.verify();
        guard.verify(); verifyLocation(); checkRevision(destination, revision);
        const bytes = Buffer.from(JSON.stringify(next, null, 2) + '\n');
        assert.ok(bytes.length <= MAX_SYNC, 'sync_sidecar_size_limit');
        assertS3CalibrationWriteClear(dir, [path.basename(lock)]);
        tempId = writeExclusive(temp, bytes);
        const backupId = writeExclusive(backup, oldBytes);
        verifyOwnedFresh(backup, backupId, oldBytes, 'sync_backup_verification_failed');
        verifyOwnedFresh(temp, tempId, bytes, 'sync_stage_verification_failed');
        assert.ok(owned(lock, lockId), 'sync_lock_changed');
        guard.verify(); verifyLocation(); checkRevision(destination, revision); cancelled(signal);
        assertS3CalibrationWriteClear(dir, [path.basename(lock),path.basename(temp)]);
        admitted.compatibility?.verify();cancelled(signal);
        fs.renameSync(temp, destination); tempId = undefined; committed = next;
    } finally {
        if (tempId) removeOwned(temp, tempId);
        lockCleanupPending = !removeOwned(lock, lockId);
    }
    assert.ok(committed, 'sync_replacement_not_committed');
    return Object.freeze({sync: committed, backupFilename, lockCleanupPending});
}

async function test(directory?: string): Promise<void> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-sync-replacement-'));
    const name = 'StageS3-2000-01-01T00-00-00-000Z-a00001', dir = path.join(root, name), recording = path.join(dir, name + '.jsonl');
    const wav = path.join(dir, 'Mix.wav'), sidecar = path.join(dir, 'sync.json'), lock = path.join(dir, 'sync.replace.lock');
    const c = (offsetNs: string) => ({method: 'manual_offset' as const, offsetNs, rateCorrectionPpb: 0});
    const telemetry = [{kind:'recordingStarted', generation:1, format:'StageS1-compatible-telemetry', localElapsedNs:'0'},
        {kind:'finished', generation:1, recordsBeforeFinish:1, localElapsedNs:'4000000000'}].map(x => JSON.stringify(x)).join('\n') + '\n';
    const capture = (choice?: string) => captureS3VersionedCalibration(root, recording, choice, directory);
    const preview = (offset: string, choice?: string) => previewS3RecordingSyncV2(root, recording, c(offset), choice, directory);
    const replace = (r: S3VersionedCalibrationRevision, p: S3VersionedRecordingSync, choice?: string, signal?: AbortSignal) =>
        replaceS3VersionedCalibration(root, recording, r, p, choice, directory, signal);
    const backups = () => fs.readdirSync(dir).filter(f => f.startsWith('sync.backup-'));
    const check = async (r: S3VersionedCalibrationRevision, p: S3VersionedRecordingSync, choice?: string) => {
        const old = fs.readFileSync(sidecar), n = backups().length;
        const result = await replace(r, p, choice);
        assert.deepEqual(result.sync, p); assert.equal(result.lockCleanupPending, false);
        assert.deepEqual(fs.readFileSync(path.join(dir, result.backupFilename)), old);
        assert.equal(backups().length, n + 1); assert.ok(!fs.existsSync(lock));
        assert.ok(!fs.readdirSync(dir).some(f => f.startsWith('sync.pending-')));
        assert.deepEqual((await readS3RecordingSyncVersioned(root, recording, choice, directory)).sync, p);
        await assert.rejects(replace(r, p, choice), /sync_revision_changed/);
    };
    try {
        fs.mkdirSync(dir); fs.writeFileSync(recording, telemetry);
        const frames = 88217, pcm = Buffer.alloc(44 + frames * 4);
        pcm.write('RIFF',0); pcm.writeUInt32LE(pcm.length-8,4); pcm.write('WAVEfmt ',8); pcm.writeUInt32LE(16,16);
        pcm.writeUInt16LE(1,20); pcm.writeUInt16LE(2,22); pcm.writeUInt32LE(44100,24); pcm.writeUInt32LE(176400,28);
        pcm.writeUInt16LE(4,32); pcm.writeUInt16LE(16,34); pcm.write('data',36); pcm.writeUInt32LE(frames*4,40);
        for (let i=0;i<frames;i++) { pcm.writeInt16LE(Math.round(10000*Math.sin(i*.11)),44+i*4); pcm.writeInt16LE(Math.round(8000*Math.cos(i*.07)),46+i*4); }
        fs.writeFileSync(wav,pcm); saveS3RecordingSync(root,recording,c('0'));
        const legacy=await capture(), legacyNext=previewS3RecordingSync(root,recording,c('100000000'));
        await assert.rejects(replace(legacy,await preview('100000000')), /version_change/);
        await check(legacy,legacyNext); fs.unlinkSync(sidecar);
        const first=await preview('0'); await saveS3RecordingSyncV2(root,recording,first);
        const r=await capture(), next=await preview('-100000000'), original=fs.readFileSync(sidecar), n=backups().length;
        fs.writeFileSync(lock,'existing lock',{flag:'wx'}); await assert.rejects(replace(r,next));
        assert.equal(fs.readFileSync(lock,'utf8'),'existing lock'); fs.unlinkSync(lock);
        const changed=Buffer.from(pcm); changed[44]^=1; fs.writeFileSync(wav,changed);
        await assert.rejects(replace(r,next)); fs.writeFileSync(wav,pcm);
        fs.appendFileSync(recording,'\n'); await assert.rejects(replace(r,next)); fs.writeFileSync(recording,telemetry);
        fs.writeFileSync(path.join(dir,'Other.mp3'),'fixture'); await assert.rejects(replace(r,next),/multiple_audio_candidates/);
        fs.unlinkSync(path.join(dir,'Other.mp3'));
        const abort=new AbortController(); abort.abort(); await assert.rejects(replace(r,next,undefined,abort.signal),/decode_cancelled/);
        assert.deepEqual(fs.readFileSync(sidecar),original); assert.equal(backups().length,n);
        const results=await Promise.allSettled([replace(r,next),replace(r,next)]);
        assert.equal(results.filter(x=>x.status==='fulfilled').length,1); assert.equal(results.filter(x=>x.status==='rejected').length,1);
        const ok=results.find(x=>x.status==='fulfilled'); assert.ok(ok&&ok.status==='fulfilled');
        assert.deepEqual(fs.readFileSync(path.join(dir,ok.value.backupFilename)),original);
        assert.deepEqual((await readS3RecordingSyncVersioned(root,recording)).sync,next);
        await check(await capture(),await preview('200000000')); fs.unlinkSync(sidecar);
        const drift=await previewS3RecordingSyncV2(root,recording,{method:'manual_two_point',offsetNs:'0',rateCorrectionPpb:100});
        await saveS3RecordingSyncV2(root,recording,drift); await assert.rejects(replace(await capture(),await preview('0')), /drift_not_supported/);
        fs.unlinkSync(sidecar);
        console.log('R6D1C legacy/v2 replacement, exact backup, stale/lock/concurrent/source/drift refusal: PASS');
        if (!directory) return;
        const pair=resolveS3DecoderPaths(directory),env={...process.env}; for(const key of Object.keys(env))if(key.toUpperCase()==='FFREPORT')delete env[key];
        for (const [filename,args] of [['Mix.flac',['-c:a','flac']],['Mix.mp3',['-c:a','libmp3lame','-q:a','2']],['Tagless.mp3',['-c:a','libmp3lame','-b:a','192k','-write_xing','0']]] as const) {
            const file=path.join(dir,filename); execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-i',wav,...args,file],
                {env,cwd:path.dirname(pair.ffmpeg),windowsHide:true,timeout:30000,maxBuffer:1024*1024});
            const bytes=fs.readFileSync(file), p=await preview('0',filename); await saveS3RecordingSyncV2(root,recording,p,filename,directory);
            const rev=await capture(filename), q=await preview('100000000',filename);
            const old=fs.readFileSync(sidecar), pending=replace(rev,q,filename);
            const edited=Buffer.concat([old,Buffer.from('\n')]); fs.writeFileSync(sidecar,edited);
            await assert.rejects(pending); assert.deepEqual(fs.readFileSync(sidecar),edited);
            assert.ok(!fs.existsSync(lock)); fs.writeFileSync(sidecar,old);
            await check(await capture(filename),q,filename); assert.deepEqual(fs.readFileSync(file),bytes); fs.unlinkSync(sidecar);
        }
        assert.deepEqual(fs.readFileSync(wav),pcm); assert.equal(fs.readFileSync(recording,'utf8'),telemetry);
        console.log('R6D1C real FLAC/MP3/tagless replacement, sidecar race refusal and source preservation: PASS (hardware NONE)');
    } finally { fs.rmSync(root,{recursive:true,force:true}); }
}
async function main(): Promise<void> {
    const args=process.argv.slice(2); assert.ok(args.length===0||(args.length===2&&args[0]==='--probe'),'Usage: s3-recording-sync-replacement.js [--probe <absolute decoder directory>]');
    await test(args[1]);
}
if(require.main===module)void main().catch(error=>{console.error('R6D1C replacement FAILED:',error);process.exitCode=1;});
