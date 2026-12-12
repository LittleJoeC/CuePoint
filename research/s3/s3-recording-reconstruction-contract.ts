import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { TextDecoder } from 'node:util';
import { audioToTelemetryNs, validateCalibration } from './s3-recording-sync-contract';
import type { S3RecordingSync, S3SyncCalibration } from './s3-recording-sync-contract';
import type { S3SyncAudioIdentity } from './s3-recording-sync-v2';
import { createS3AudioTimeline } from './s3-recording-audio-validator';
import { getS3AudioFormatHint } from './s3-recording-audio-discovery';
import { S3_MAX_RECORDING_DURATION_NS, S3_MAX_TELEMETRY_BYTES, S3_MAX_TELEMETRY_EVENTS } from './s3-recording-capacity';

export const S3_RECONSTRUCTION_FILENAME = 'reconstruction.json';
export const S3_RECONSTRUCTION_MAX_BYTES = 1024 * 1024;
const BILLION = 1_000_000_000n;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
export type S3ReconstructionSegmentV1 = Readonly<{
    segmentId: string; sourceSessionId: string | null;
    telemetry: S3RecordingSync['telemetry']; calibration: S3SyncCalibration;
    alignmentAcceptedUtc: string; trimStartAudioNs: string | null; trimEndAudioNs: string | null;
}>;
export type S3RecordingReconstructionV1 = Readonly<{
    format: 'StageS3-recording-reconstruction'; version: 1;
    reconstructionId: string; createdUtc: string;
    audio: S3SyncAudioIdentity; segments: readonly S3ReconstructionSegmentV1[];
}>;
export type S3ReconstructionCoverage = Readonly<{
    segment: S3ReconstructionSegmentV1; startNs: bigint; endNs: bigint;
}>;
export type S3ReconstructionTimeline = Readonly<{
    durationNs: bigint; coverage: readonly S3ReconstructionCoverage[];
    gaps: readonly Readonly<{startNs: bigint; endNs: bigint}>[];
}>;
type Obj = Record<string, unknown>;
function object(value: unknown): Obj {
    assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value), 'reconstruction_invalid_object');
    return value as Obj;
}
function exact(value: unknown, keys: readonly string[]): Obj {
    const o = object(value);
    assert.ok(Object.keys(o).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(o, k)), 'reconstruction_invalid_fields');
    return o;
}
function uuid(v: unknown): string { assert.ok(typeof v === 'string' && UUID.test(v) && v.length === 36, 'reconstruction_invalid_uuid'); return v; }
function utc(v: unknown): string { assert.ok(typeof v === 'string' && UTC.test(v) && new Date(v).toISOString() === v, 'reconstruction_invalid_timestamp'); return v; }
function hash(v: unknown): string { assert.ok(typeof v === 'string' && v.length === 64 && HASH.test(v), 'reconstruction_invalid_hash'); return v; }
function integer(v: unknown, max: number): number { assert.ok(typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= max, 'reconstruction_invalid_integer'); return v; }
function ns(v: unknown): bigint {
    assert.ok(typeof v === 'string' && /^(0|[1-9]\d{0,17})$/.test(v) && !/[\r\n]/.test(v), 'reconstruction_invalid_ns');
    const n = BigInt(v); assert.ok(n <= S3_MAX_RECORDING_DURATION_NS, 'reconstruction_time_limit'); return n;
}
function trim(v: unknown): string | null { return v === null ? null : ns(v).toString(); }
// Fixed relative layout; no arbitrary path components from a manifest.
function basename(v: unknown): string {
    assert.ok(typeof v === 'string' && v.length > 0 && v.length <= 255 && !/[<>:"/\\|?*\x00-\x1f\x7f]/.test(v) && !/[. ]$/.test(v) && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(v), 'reconstruction_invalid_basename');
    return v;
}
export function validateS3ReconstructionAudio(value: unknown): S3SyncAudioIdentity {
    const a = exact(value, ['filename','bytes','sha256','channels','sampleRate','sampleFrames','kind','timelinePolicy','extentEvidence','decoder']);
    const filename = basename(a.filename);
    assert.ok(a.kind === 'wav' || a.kind === 'flac', 'reconstruction_audio_format_unqualified');
    assert.equal(getS3AudioFormatHint(filename), a.kind, 'reconstruction_audio_extension_mismatch');
    const bytes = integer(a.bytes, a.kind === 'wav' ? 0xffffffff + 8 : 64 * 1024 ** 3);
    const sha256 = hash(a.sha256);
    const timeline = createS3AudioTimeline(integer(a.channels,2), integer(a.sampleRate,192000), integer(a.sampleFrames,Number.MAX_SAFE_INTEGER));
    const {channels,sampleRate,sampleFrames} = timeline;
    const base = {filename,bytes,sha256,channels,sampleRate,sampleFrames};
    if (a.kind === 'wav') {
        assert.equal(a.timelinePolicy,'native_pcm_frames'); assert.equal(a.extentEvidence,'native_pcm_extent'); assert.equal(a.decoder,null);
        return Object.freeze({...base,kind:'wav',timelinePolicy:'native_pcm_frames',extentEvidence:'native_pcm_extent',decoder:null});
    }
    // Same qualified profile as planS3VersionedReplayAudio; actual decoder
    // and file evidence are independently validated at admission.
    assert.equal(a.timelinePolicy,'ffmpeg_emitted_pcm_frames'); assert.equal(a.extentEvidence,'declared_flac_samples_match');
    assert.ok(channels === 2 && [44100,48000,96000].includes(sampleRate), 'reconstruction_flac_profile_unqualified');
    const d = exact(a.decoder,['version','name','configurationSha256','nativeSampleFormat','flacDeclaredFrames','mp3TrimmedFrames']);
    assert.ok(typeof d.version === 'string' && /^[\x21-\x7e]{1,256}$/.test(d.version) && !/[\r\n]/.test(d.version));
    assert.equal(d.name,'flac'); assert.equal(d.nativeSampleFormat,'s16'); assert.equal(d.flacDeclaredFrames,sampleFrames); assert.equal(d.mp3TrimmedFrames,null);
    return Object.freeze({...base,kind:'flac',timelinePolicy:'ffmpeg_emitted_pcm_frames',extentEvidence:'declared_flac_samples_match',decoder:Object.freeze({version:d.version,name:'flac',configurationSha256:hash(d.configurationSha256),nativeSampleFormat:'s16',flacDeclaredFrames:sampleFrames,mp3TrimmedFrames:null})});
}
function segment(value: unknown): S3ReconstructionSegmentV1 {
    const s = exact(value,['segmentId','sourceSessionId','telemetry','calibration','alignmentAcceptedUtc','trimStartAudioNs','trimEndAudioNs']);
    const raw = object(s.telemetry);
    const interrupted = Object.prototype.hasOwnProperty.call(raw,'completion');
    const t = exact(raw, ['filename','bytes','sha256','durationNs','events',...(interrupted?['completion']:[])]);
    const filename = basename(t.filename);
    assert.ok(/^StageS3-[A-Za-z0-9._-]+\.jsonl$/.test(filename), 'reconstruction_invalid_telemetry_name');
    const duration = ns(t.durationNs); assert.ok(duration > 0n);
    const events = integer(t.events,S3_MAX_TELEMETRY_EVENTS); assert.ok(events >= 2);
    const telemetry = Object.freeze({filename,bytes:integer(t.bytes,S3_MAX_TELEMETRY_BYTES),sha256:hash(t.sha256),durationNs:duration.toString(),events,...(interrupted?{completion:'interrupted' as const}:{})});
    if(interrupted) assert.equal(t.completion,'interrupted');
    exact(s.calibration,['method','offsetNs','rateCorrectionPpb']);
    const calibration = validateCalibration(s.calibration);
    assert.ok(!interrupted || calibration.method === 'manual_offset','Interrupted recording requires a manual offset.');
    return Object.freeze({segmentId:uuid(s.segmentId),sourceSessionId:s.sourceSessionId===null?null:uuid(s.sourceSessionId),telemetry,calibration,alignmentAcceptedUtc:utc(s.alignmentAcceptedUtc),trimStartAudioNs:trim(s.trimStartAudioNs),trimEndAudioNs:trim(s.trimEndAudioNs)});
}
// First canonical integer audio instant whose rounded forward map reaches
// the threshold. The inverse rounding function is NOT an exact inverse.
function lowerBound(duration: bigint, c: S3SyncCalibration, threshold: bigint): bigint {
    let lo=0n, hi=duration;
    while(lo<hi){const mid=(lo+hi)/2n;if(audioToTelemetryNs(mid,c)<threshold)lo=mid+1n;else hi=mid;}
    return lo;
}
export function deriveS3ReconstructionTimeline(manifest: S3RecordingReconstructionV1): S3ReconstructionTimeline {
    const durationNs = BigInt(manifest.audio.sampleFrames)*BILLION/BigInt(manifest.audio.sampleRate);
    const coverage: S3ReconstructionCoverage[] = [], gaps: {startNs:bigint;endNs:bigint}[] = [];
    let cursor=0n;
    for(const s of manifest.segments){
        const first=lowerBound(durationNs,s.calibration,0n);
        const last=lowerBound(durationNs,s.calibration,BigInt(s.telemetry.durationNs));
        const startNs=s.trimStartAudioNs===null?first:ns(s.trimStartAudioNs);
        const endNs=s.trimEndAudioNs===null?last:ns(s.trimEndAudioNs);
        assert.ok(first<=startNs && startNs<endNs && endNs<=last,'reconstruction_invalid_coverage_or_trim');
        assert.ok(startNs>=cursor,'reconstruction_overlap_or_unordered_segments');
        if(cursor<startNs) gaps.push(Object.freeze({startNs:cursor,endNs:startNs}));
        coverage.push(Object.freeze({segment:s,startNs,endNs})); cursor=endNs;
    }
    if(cursor<durationNs)gaps.push(Object.freeze({startNs:cursor,endNs:durationNs}));
    return Object.freeze({durationNs,coverage:Object.freeze(coverage),gaps:Object.freeze(gaps)});
}
export function validateS3RecordingReconstruction(value: unknown): S3RecordingReconstructionV1 {
    const o=exact(value,['format','version','reconstructionId','createdUtc','audio','segments']);
    assert.equal(o.format,'StageS3-recording-reconstruction'); assert.equal(o.version,1);
    assert.ok(Array.isArray(o.segments)&&o.segments.length>=2,'reconstruction_requires_multiple_segments');
    const reconstructionId=uuid(o.reconstructionId), segments=o.segments.map(segment);
    const ids=new Set<string>([reconstructionId]), sources=new Set<string>(), contents=new Set<string>();
    for(const s of segments){
        assert.ok(!ids.has(s.segmentId),'reconstruction_duplicate_segment_id');ids.add(s.segmentId);
        if(s.sourceSessionId!==null){assert.ok(s.sourceSessionId!==reconstructionId&&!sources.has(s.sourceSessionId),'reconstruction_duplicate_source_id');sources.add(s.sourceSessionId);}
        assert.ok(!contents.has(s.telemetry.sha256),'reconstruction_duplicate_telemetry');contents.add(s.telemetry.sha256);
    }
    const m:S3RecordingReconstructionV1=Object.freeze({format:'StageS3-recording-reconstruction',version:1,reconstructionId,createdUtc:utc(o.createdUtc),audio:validateS3ReconstructionAudio(o.audio),segments:Object.freeze(segments)});
    assert.ok(Buffer.byteLength(JSON.stringify(m))<=S3_RECONSTRUCTION_MAX_BYTES,'reconstruction_manifest_size_limit');
    deriveS3ReconstructionTimeline(m);return m;
}
export function parseS3RecordingReconstruction(bytes:Buffer):S3RecordingReconstructionV1{
    assert.ok(bytes.length>0&&bytes.length<=S3_RECONSTRUCTION_MAX_BYTES,'reconstruction_manifest_size_limit');
    const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes), value:unknown=JSON.parse(text);
    // JSON.parse accepts duplicate keys. Reject duplicates within each object,
    // while allowing the same key in different segment/identity objects.
    const stack:(Set<string>|null)[]=[];
    for(const token of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]]/g)){
        const t=token[0];
        if(t==='{')stack.push(new Set());else if(t==='[')stack.push(null);
        else if(t==='}'||t===']')stack.pop();
        else if(/^\s*:/.test(text.slice(token.index!+t.length))){
            const keys=stack[stack.length-1];assert.ok(keys);const key=JSON.parse(t) as string;
            assert.ok(!keys.has(key),'reconstruction_duplicate_field');keys.add(key);
        }
    }
    return validateS3RecordingReconstruction(value);
}
export function reconstructionSegmentPath(directory:string,s:S3ReconstructionSegmentV1):string{
    return path.join(directory,'Segments',s.segmentId,s.telemetry.filename.slice(0,-6),s.telemetry.filename);
}
export function reconstructionFileStamp(file:string):string{
    const s=fs.lstatSync(file,{bigint:true});assert.ok(s.isFile()&&!s.isSymbolicLink()&&s.size>0n,'reconstruction_invalid_file');
    return [s.dev,s.ino,s.mode,s.size,s.mtimeNs,s.ctimeNs].join(':');
}
export function reconstructionDirectoryStamp(dir:string):string{
    const s=fs.lstatSync(dir,{bigint:true});assert.ok(s.isDirectory()&&!s.isSymbolicLink(),'reconstruction_invalid_directory');
    return [s.dev,s.ino,s.mode].join(':');
}
// NAS path timestamps can settle after the first open/close. Bind the
// manifest to signed file identity and bounded bytes instead of treating a
// changed path timestamp alone as evidence of changed content. Keep the
// cheap stat-only fast path during ordinary replay.
export function readS3RecordingReconstruction(directory:string):Readonly<{manifest:S3RecordingReconstructionV1;verify:()=>void}>{
    const file=path.join(directory,S3_RECONSTRUCTION_FILENAME),dirStamp=reconstructionDirectoryStamp(directory);
    const identity=(s:fs.BigIntStats):string=>{
        assert.ok(s.isFile()&&!s.isSymbolicLink()&&s.size>0n&&s.size<=BigInt(S3_RECONSTRUCTION_MAX_BYTES),'reconstruction_manifest_size_or_identity');
        return [s.dev,s.ino,s.mode,s.size].join(':');
    };
    const initial=fs.lstatSync(file,{bigint:true}),bound=identity(initial);
    const times=(s:fs.BigIntStats)=>[s.mtimeNs,s.ctimeNs].join(':');
    let observed=times(initial);
    const checkDirectory=()=>assert.equal(reconstructionDirectoryStamp(directory),dirStamp,'reconstruction_directory_changed');
    const checkIdentity=(s:fs.BigIntStats)=>assert.equal(identity(s),bound,'reconstruction_manifest_changed');
    const read=():Buffer=>{
        checkDirectory();const fd=fs.openSync(file,'r');let bytes:Buffer;
        try{
            const stat=fs.fstatSync(fd,{bigint:true});checkIdentity(stat);
            bytes=Buffer.alloc(Number(stat.size));for(let pos=0;pos<bytes.length;){const n=fs.readSync(fd,bytes,pos,bytes.length-pos,pos);assert.ok(n>0);pos+=n;}
            const after=fs.fstatSync(fd,{bigint:true});checkIdentity(after);
            assert.equal(times(after),times(stat),'reconstruction_manifest_changed');
        }finally{fs.closeSync(fd);}
        checkIdentity(fs.lstatSync(file,{bigint:true}));checkDirectory();return bytes;
    };
    const bytes=read();
    const verify=()=>{
        checkDirectory();const current=fs.lstatSync(file,{bigint:true});checkIdentity(current);
        const next=times(current);
        if(next!==observed){
            assert.ok(read().equals(bytes),'reconstruction_manifest_changed');
            observed=next;
        }
    };
    verify();const manifest=parseS3RecordingReconstruction(bytes);verify();return Object.freeze({manifest,verify});
}
