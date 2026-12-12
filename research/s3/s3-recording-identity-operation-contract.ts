import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { parseS3RecordingSessionIdentity,S3_SESSION_IDENTITY_MAX_BYTES } from './s3-recording-session-identity';
import type { S3RecordingSessionIdentity } from './s3-recording-session-identity';

// R7E3A1: V3 identity establishment evidence only. The proposed identity is
// NOT an established recording identity. No filesystem writes, recovery
// classification, archive admission or authorization are provided here.
// V1 rename and V2 artwork serialization and digests remain unchanged.
const FORMAT='StageS3-recording-management-journal' as const;
const KIND='identity_establishment' as const;
export const S3_IDENTITY_OPERATION_RECORD_MAX_BYTES=16384;
export const S3_IDENTITY_OPERATION_FILES=['intent.json','attempt.json','settlement.json'] as const;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const HASH=/^[a-f0-9]{64}$/;
const UTC=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DIRECTORY_ID=/^(?:0|[1-9]\d{0,39}):(?:0|-?[1-9]\d{0,39}):(?:0|[1-9]\d{0,39})$/;
type Header=Readonly<{format:typeof FORMAT;version:3;operationId:string;recordedUtc:string;kind:typeof KIND}>;
export type S3IdentityEstablishmentIntent=Header & Readonly<{
    phase:'intent';folderName:string;directoryIdentity:string;
    proposedIdentity:S3RecordingSessionIdentity;
    inventorySha256:string;inventoryRevision:string;assessmentRevision:string;
    // Preserve the exact expected V1 manifest bytes in the durable intent.
    // The nested proposal and hash/length must independently agree with it.
    manifestUtf8:string;manifestBytes:number;manifestSha256:string;
}>;
export type S3IdentityEstablishmentAttempt=Header & Readonly<{phase:'attempt';intentSha256:string}>;
export type S3IdentityEstablishmentOutcome='not_attempted'|'not_created'|'completed';
export type S3IdentityEstablishmentSettlement=Header & Readonly<{
    phase:'settlement';intentSha256:string;attemptSha256:string|null;
    outcome:S3IdentityEstablishmentOutcome;establishedSessionId:string|null;
}>;
export type S3IdentityOperationEvidence=Readonly<{
    status:'prepared'|'attempted'|'settled';intent:S3IdentityEstablishmentIntent;
    attempt:S3IdentityEstablishmentAttempt|null;settlement:S3IdentityEstablishmentSettlement|null;
    contentSha256:string;
}>;
export function encodeS3IdentityOperationRecord(value:unknown):Buffer{return Buffer.from(JSON.stringify(value,null,2)+'\n','utf8');}
export function hashS3IdentityOperationRecord(value:Buffer|string):string{return createHash('sha256').update(value).digest('hex');}
export function isS3IdentityOperationId(value:unknown):value is string{return typeof value==='string'&&value.length===36&&UUID.test(value);}
function object(value:unknown):Record<string,unknown>{
    assert.ok(value!==null&&typeof value==='object'&&!Array.isArray(value),'identity_operation_object_required');return value as Record<string,unknown>;
}
function sha(value:unknown):string{
    assert.ok(typeof value==='string'&&value.length===64&&HASH.test(value),'identity_operation_invalid_hash');return value;
}
function header(o:Record<string,unknown>,id:string):Header{
    assert.ok(isS3IdentityOperationId(id)&&o.operationId===id&&o.format===FORMAT&&o.version===3&&o.kind===KIND,'identity_operation_invalid_header');
    const date=o.recordedUtc;
    assert.ok(typeof date==='string'&&date.length===24&&UTC.test(date)&&new Date(date).toISOString()===date,'identity_operation_invalid_date');
    return {format:FORMAT,version:3,operationId:id,recordedUtc:date,kind:KIND};
}
function canonical<T>(bytes:Buffer,parse:(value:unknown)=>T):T{
    assert.ok(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=S3_IDENTITY_OPERATION_RECORD_MAX_BYTES,'identity_operation_record_limit');
    const record=parse(JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)) as unknown);
    assert.ok(encodeS3IdentityOperationRecord(record).equals(bytes),'identity_operation_noncanonical');return record;
}
// This is the exact V1 byte representation already produced by the existing
// identity establishment primitive. Do not change the V1 parser or format.
export function encodeS3ProposedIdentityManifest(identity:S3RecordingSessionIdentity):Buffer{
    const admitted=parseS3RecordingSessionIdentity(encodeS3IdentityOperationRecord(identity));
    return encodeS3IdentityOperationRecord(admitted);
}
export function parseS3IdentityEstablishmentIntent(bytes:Buffer,id:string):S3IdentityEstablishmentIntent{
    return canonical(bytes,value=>{
        const o=object(value),h=header(o,id);assert.equal(o.phase,'intent','identity_operation_invalid_phase');
        const proposedIdentity=parseS3RecordingSessionIdentity(encodeS3IdentityOperationRecord(o.proposedIdentity));
        assert.notEqual(proposedIdentity.sessionId,id,'identity_operation_proposal_is_operation_id');
        // The existing V1 primitive admits generated legacy grouped sessions
        // only. The filename parser already refuses arbitrary path components.
        assert.equal(o.folderName,proposedIdentity.telemetry.filename.slice(0,-6),'identity_operation_legacy_folder_binding_changed');
        const directoryIdentity=o.directoryIdentity;
        assert.ok(typeof directoryIdentity==='string'&&DIRECTORY_ID.test(directoryIdentity)&&!/[\r\n]/.test(directoryIdentity),'identity_operation_invalid_directory_identity');
        assert.ok(typeof o.manifestUtf8==='string'&&o.manifestUtf8.length<=S3_SESSION_IDENTITY_MAX_BYTES,'identity_operation_invalid_manifest');
        const manifest=Buffer.from(o.manifestUtf8,'utf8');
        const expected=encodeS3ProposedIdentityManifest(proposedIdentity);
        assert.ok(manifest.equals(expected)&&o.manifestUtf8===expected.toString('utf8'),'identity_operation_manifest_binding_changed');
        assert.equal(o.manifestBytes,manifest.length,'identity_operation_manifest_length_changed');
        const manifestSha256=sha(o.manifestSha256);
        assert.equal(manifestSha256,hashS3IdentityOperationRecord(manifest),'identity_operation_manifest_hash_changed');
        return Object.freeze({...h,phase:'intent' as const,folderName:proposedIdentity.telemetry.filename.slice(0,-6),directoryIdentity,proposedIdentity,
            inventorySha256:sha(o.inventorySha256),inventoryRevision:sha(o.inventoryRevision),assessmentRevision:sha(o.assessmentRevision),
            manifestUtf8:o.manifestUtf8,manifestBytes:manifest.length,manifestSha256});
    });
}
export function parseS3IdentityOperationEvidence(id:string,files:ReadonlyMap<string,Buffer>):S3IdentityOperationEvidence{
    assert.ok(isS3IdentityOperationId(id)&&files.size>=1&&files.size<=S3_IDENTITY_OPERATION_FILES.length,'identity_operation_invalid_record_set');
    assert.ok([...files.keys()].every(n=>(S3_IDENTITY_OPERATION_FILES as readonly string[]).includes(n)),'identity_operation_unknown_record');
    const ib=files.get('intent.json');assert.ok(ib,'identity_operation_intent_required');
    const intent=parseS3IdentityEstablishmentIntent(ib,id),ih=hashS3IdentityOperationRecord(ib);
    const ab=files.get('attempt.json'),ah=ab?hashS3IdentityOperationRecord(ab):null;
    const attempt=ab?canonical(ab,value=>{
        const o=object(value),h=header(o,id);assert.equal(o.phase,'attempt','identity_operation_invalid_phase');
        assert.equal(o.intentSha256,ih,'identity_operation_attempt_binding_changed');
        return Object.freeze({...h,phase:'attempt' as const,intentSha256:ih});
    }):null;
    const sb=files.get('settlement.json');
    const settlement=sb?canonical(sb,value=>{
        const o=object(value),h=header(o,id);assert.equal(o.phase,'settlement','identity_operation_invalid_phase');
        assert.equal(o.intentSha256,ih,'identity_operation_settlement_intent_changed');
        assert.equal(o.attemptSha256,ah,'identity_operation_settlement_attempt_changed');
        assert.ok(attempt?(o.outcome==='completed'||o.outcome==='not_created'):o.outcome==='not_attempted','identity_operation_invalid_outcome');
        const outcome=o.outcome as S3IdentityEstablishmentOutcome;
        const establishedSessionId=outcome==='completed'?intent.proposedIdentity.sessionId:null;
        assert.equal(o.establishedSessionId,establishedSessionId,'identity_operation_established_identity_changed');
        return Object.freeze({...h,phase:'settlement' as const,intentSha256:ih,attemptSha256:ah,outcome,establishedSessionId});
    }):null;
    const contentSha256=hashS3IdentityOperationRecord(JSON.stringify([FORMAT,3,KIND,ih,ah,sb?hashS3IdentityOperationRecord(sb):null]));
    return Object.freeze({status:settlement?'settled':attempt?'attempted':'prepared',intent,attempt,settlement,contentSha256});
}
