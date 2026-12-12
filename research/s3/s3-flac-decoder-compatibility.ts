import * as assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { S3DecoderExecution } from './s3-audio-decoder-runtime';
import type { S3DecoderFingerprint } from './s3-audio-decoder-runtime';
import type { S3SyncAudioIdentity } from './s3-recording-sync-v2';

// Master-approved, empirical Windows x64 FLAC transition only. These are
// executable fingerprints, not a general decoder allowlist or signature.
const qualified:readonly S3DecoderFingerprint[]=Object.freeze([
    Object.freeze({version:'N-112110-g5acc3c4cff-20230917',
        configurationSha256:'92d72b97f7e0871ce499d4e241105bef1f5b926346eb8c5fcf1fe6456b1903b5',
        ffmpegSha256:'d28eec987cf8a2f25f3ce303ff612c35bf7ca541c3a5090de718caf525fb9a62',
        ffprobeSha256:'9339c9e21b63911c5c1e7a4fd2a7ebcacb60479a59b7874b9968bad8d8bfa5fd'}),
    Object.freeze({version:'N-128274-g83572f1315-20261101',
        configurationSha256:'3a9589b0a3735be4de10406c92eb4d46781b176dad2718480a6d51266879912b',
        ffmpegSha256:'838e351efcf53daf22a054fa5c75305d0337a3f602ecff0c9afc5e5314271115',
        ffprobeSha256:'16a4f492cdc7c6138de06c286fdfe12458181a7f04b49658d72559d24e807152'})
]);
export type S3FlacCompatibilityAdmission=Readonly<{verify:()=>void;invalidate:()=>void}>;
type AdmissionRecord={historical:S3SyncAudioIdentity;current:S3SyncAudioIdentity;invalid:boolean;scope:'same_file'|'shared_audio'};
const admissions=new WeakMap<S3FlacCompatibilityAdmission,AdmissionRecord>();
function profile(id:S3SyncAudioIdentity):boolean{
    return id.kind==='flac'&&id.channels===2&&[44100,48000,96000].includes(id.sampleRate)&&
        Number.isSafeInteger(id.sampleFrames)&&id.sampleFrames>0&&
        id.timelinePolicy==='ffmpeg_emitted_pcm_frames'&&id.extentEvidence==='declared_flac_samples_match'&&
        id.decoder!=null&&id.decoder.name==='flac'&&id.decoder.nativeSampleFormat==='s16'&&
        id.decoder.flacDeclaredFrames===id.sampleFrames&&id.decoder.mp3TrimmedFrames===null;
}
function registryEntry(id:S3SyncAudioIdentity){
    return qualified.find(v=>v.version===id.decoder?.version&&v.configurationSha256===id.decoder?.configurationSha256);
}
// Only trusted backend call sites provide independently inspected current
// evidence and the execution capture held since BEFORE that inspection.
// No compatibility evidence is persisted, sent to the renderer or accepted
// from a document. The shared filename exception is reconstruction-anchor only.
export async function admitS3HistoricalAudio(historical:S3SyncAudioIdentity,current:S3SyncAudioIdentity,
    execution?:S3DecoderExecution,signal?:AbortSignal,scope:'same_file'|'shared_audio'='same_file'):Promise<S3FlacCompatibilityAdmission|null>{
    assert.ok(!signal?.aborted,'decode_cancelled');
    const comparable=scope==='shared_audio'?{...current,filename:historical?.filename}:current;
    if(isDeepStrictEqual(historical,comparable))return null;
    assert.ok(historical&&profile(historical)&&profile(current),'historical_audio_identity_mismatch');
    const old=registryEntry(historical),now=registryEntry(current);
    assert.ok(old&&now&&old!==now&&execution instanceof S3DecoderExecution&&process.platform==='win32'&&process.arch==='x64','historical_decoder_transition_unqualified');
    // Compare the entire object (including unexpected properties). Only the
    // two historical provenance fields may differ, plus the preexisting
    // shared-audio filename exception when explicitly used by reconstruction.
    assert.deepEqual(historical,{...comparable,decoder:{...current.decoder,
        version:old.version,configurationSha256:old.configurationSha256}},'historical_audio_identity_mismatch');
    assert.ok(Object.isFrozen(historical)&&Object.isFrozen(historical.decoder)&&Object.isFrozen(current)&&Object.isFrozen(current.decoder),'historical_audio_identity_not_immutable');
    assert.deepEqual(await execution.authenticate(now,signal),now,'historical_decoder_fingerprint_mismatch');
    execution.verify();assert.ok(!signal?.aborted,'decode_cancelled');
    const record:AdmissionRecord={historical,current,invalid:false,scope};
    const proof:S3FlacCompatibilityAdmission=Object.freeze({
        verify:()=>{assert.ok(!record.invalid,'historical_decoder_admission_stale');try{assert.ok(!signal?.aborted,'decode_cancelled');execution.verify();}
            catch(error){record.invalid=true;throw error;}},
        invalidate:()=>{record.invalid=true;}
    });
    admissions.set(proof,record);return proof;
}
// Release qualification uses the very same registry, not a second set of
// constants or a version-only probe. Never called by ordinary exact admission.
export async function verifyS3QualifiedDecoderExecution(directory:string,version:string,signal?:AbortSignal):Promise<S3DecoderFingerprint>{
    const expected=qualified.find(q=>q.version===version);
    assert.ok(process.platform==='win32'&&process.arch==='x64'&&expected,'historical_decoder_transition_unqualified');
    const execution=S3DecoderExecution.capture(directory),actual=await execution.authenticate(expected,signal);
    assert.deepEqual(actual,expected,'historical_decoder_fingerprint_mismatch');execution.verify();return actual;
}
// Pure projection gate. Owner MUST verify the proof (and its source/session
// guards) immediately before projection. No hashing, probing or I/O here.
// Reference identity prevents an admission for another object being reused.
export function matchesS3FlacAdmission(proof:S3FlacCompatibilityAdmission|undefined,
    historical:S3SyncAudioIdentity,current:S3SyncAudioIdentity):boolean{
    const record=proof&&admissions.get(proof);
    return !!record&&!record.invalid&&record.scope==='same_file'&&record.historical===historical&&record.current===current;
}
