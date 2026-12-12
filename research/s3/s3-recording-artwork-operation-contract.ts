import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { isS3ManagementFolderName } from './s3-recording-management-lease';
import { parseS3RecordingSessionIdentity } from './s3-recording-session-identity';
import type { S3RecordingSessionIdentity } from './s3-recording-session-identity';

// R7E2B1: V2 artwork operation evidence only. No publication, filesystem
// mutation, recovery classification or authority. V1 rename bytes and hashes
// are deliberately not re-encoded into this format.
export const S3_ARTWORK_OPERATION_RECORD_MAX_BYTES=16384;
export const S3_ARTWORK_OPERATION_PLAN_MAX_BYTES=1024*1024;
export const S3_ARTWORK_OPERATION_FILES=['plan.json','intent.json','staged.json','attempt.json','settlement.json'] as const;
const FORMAT='StageS3-recording-management-journal' as const;
const PLAN='StageS3-artwork-publication-plan' as const;
const KIND='artwork_publication' as const;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const HASH=/^[a-f0-9]{64}$/;
const UTC=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const IDENTITY=/^(?:0|[1-9]\d{0,39}):(?:0|-?[1-9]\d{0,39}):(?:0|[1-9]\d{0,39})$/;
const IMAGE=/^recovered-([a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12})-([1-9]\d{0,15})-([a-f0-9]{64})\.(?:jpg|png)$/;
const MAX_TRACKS=512,MAX_IMAGE=2*1024*1024,MAX_IMAGES=64*1024*1024,MAX_MANIFEST=8*1024*1024;
export type S3ArtworkPublicationPlan=Readonly<{
    format:typeof PLAN;version:1;operationId:string;
    // The legacy recovered manifest counts ONLY the uncovered observed tracks.
    // Preserved captured tracks are represented here, not invented unavailable
    // entries in the recovered manifest. Existing manifest format is unchanged.
    observedTracks:number;capturedPreserved:number;candidateTracks:number;unavailableTracks:number;manifestObservedTracks:number;
    entries:readonly Readonly<{name:string;bytes:number;sha256:string}>[];
}>;
type Header=Readonly<{format:typeof FORMAT;version:2;operationId:string;recordedUtc:string;kind:typeof KIND}>;
export type S3ArtworkPublicationIntent=Header & Readonly<{
    phase:'intent';folderName:string;directoryIdentity:string;identity:S3RecordingSessionIdentity;
    inventorySha256:string;inventoryRevision:string;assessmentRevision:string;previewRevision:string;
    metadataSha256:string;telemetrySha256:string;settingsRevision:string;
    // The exact expected manifest binds all per-track library associations,
    // source database hashes, candidate hashes and display-only provenance.
    manifestSha256:string;planSha256:string;planBytes:number;
}>;
export type S3ArtworkPublicationStaged=Header & Readonly<{
    phase:'staged';intentSha256:string;planSha256:string;stageDirectoryIdentity:string;
}>;
export type S3ArtworkPublicationAttempt=Header & Readonly<{
    phase:'attempt';intentSha256:string;stagedSha256:string;
}>;
export type S3ArtworkPublicationOutcome='not_attempted'|'not_published'|'completed';
export type S3ArtworkPublicationSettlement=Header & Readonly<{
    phase:'settlement';intentSha256:string;stagedSha256:string|null;attemptSha256:string|null;outcome:S3ArtworkPublicationOutcome;
}>;
export type S3ArtworkOperationEvidence=Readonly<{
    status:'prepared'|'staged'|'attempted'|'settled';intent:S3ArtworkPublicationIntent;plan:S3ArtworkPublicationPlan;
    staged:S3ArtworkPublicationStaged|null;attempt:S3ArtworkPublicationAttempt|null;settlement:S3ArtworkPublicationSettlement|null;
    contentSha256:string;
}>;
export function encodeS3ArtworkOperationRecord(value:unknown):Buffer{return Buffer.from(JSON.stringify(value,null,2)+'\n','utf8');}
export function hashS3ArtworkOperationRecord(value:Buffer|string):string{return createHash('sha256').update(value).digest('hex');}
export function isS3ArtworkOperationId(value:unknown):value is string{return typeof value==='string'&&value.length===36&&UUID.test(value);}
// Permanent evidence, not a playable artwork companion. Derive from the
// operation UUID; do not change the existing canonical journal bytes.
export function s3ArtworkRetainedOutputName(id:string):string{
    assert.ok(isS3ArtworkOperationId(id),'artwork_operation_invalid_id');return id+'-unpublished-artwork';
}
function obj(v:unknown):Record<string,unknown>{assert.ok(v!==null&&typeof v==='object'&&!Array.isArray(v),'artwork_operation_object_required');return v as Record<string,unknown>;}
function hash(v:unknown):string{assert.ok(typeof v==='string'&&v.length===64&&HASH.test(v),'artwork_operation_invalid_hash');return v;}
function integer(v:unknown,min:number,max:number):number{assert.ok(typeof v==='number'&&Number.isSafeInteger(v)&&v>=min&&v<=max,'artwork_operation_invalid_count');return v;}
function directoryIdentity(v:unknown):string{assert.ok(typeof v==='string'&&IDENTITY.test(v)&&!/[\r\n]/.test(v),'artwork_operation_invalid_directory_identity');return v;}
function header(v:Record<string,unknown>,id:string):Header{
    assert.ok(isS3ArtworkOperationId(id)&&v.operationId===id&&v.format===FORMAT&&v.version===2&&v.kind===KIND,'artwork_operation_invalid_header');
    const date=v.recordedUtc;assert.ok(typeof date==='string'&&date.length===24&&UTC.test(date)&&new Date(date).toISOString()===date,'artwork_operation_invalid_date');
    return {format:FORMAT,version:2,operationId:id,recordedUtc:date,kind:KIND};
}
function canonical<T>(bytes:Buffer,limit:number,parse:(value:unknown)=>T):T{
    assert.ok(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=limit,'artwork_operation_record_limit');
    const result=parse(JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)) as unknown);
    // The canonical serializer rejects unknown/duplicate fields, extra data,
    // alternate encodings and reordered fields. Old V1 uses its own serializer.
    assert.ok(encodeS3ArtworkOperationRecord(result).equals(bytes),'artwork_operation_noncanonical');return result;
}
export function parseS3ArtworkPublicationPlan(bytes:Buffer,id:string):S3ArtworkPublicationPlan{
    return canonical(bytes,S3_ARTWORK_OPERATION_PLAN_MAX_BYTES,value=>{
        const o=obj(value);assert.ok(isS3ArtworkOperationId(id)&&o.format===PLAN&&o.version===1&&o.operationId===id,'artwork_operation_invalid_plan');
        const observedTracks=integer(o.observedTracks,1,MAX_TRACKS),capturedPreserved=integer(o.capturedPreserved,0,MAX_TRACKS),
            candidateTracks=integer(o.candidateTracks,1,MAX_TRACKS),unavailableTracks=integer(o.unavailableTracks,0,MAX_TRACKS),
            manifestObservedTracks=integer(o.manifestObservedTracks,1,MAX_TRACKS);
        assert.ok(candidateTracks+unavailableTracks===manifestObservedTracks&&capturedPreserved+manifestObservedTracks===observedTracks,'artwork_operation_coverage_mismatch');
        assert.ok(Array.isArray(o.entries)&&o.entries.length>=2&&o.entries.length<=candidateTracks+1,'artwork_operation_invalid_output_count');
        let previous='',images=0,manifest=false,total=0;
        const names=new Set<string>();
        const entries=o.entries.map((raw:unknown)=>{
            const row=obj(raw),name=row.name;
            assert.ok(typeof name==='string'&&name.length<=255&&name>previous&&!names.has(name.toLowerCase()),'artwork_operation_output_name_conflict');
            previous=name;names.add(name.toLowerCase());const sha256=hash(row.sha256);let size:number;
            if(name==='manifest.json'){assert.ok(!manifest);manifest=true;size=integer(row.bytes,1,MAX_MANIFEST);}
            else{
                const m=IMAGE.exec(name);assert.ok(m&&m[0]===name&&Number.isSafeInteger(Number(m[2]))&&m[3]===sha256,'artwork_operation_invalid_image_name');
                size=integer(row.bytes,1,MAX_IMAGE);total+=size;images++;
            }
            return Object.freeze({name,bytes:size,sha256});
        });
        assert.ok(manifest&&images>0&&images<=candidateTracks&&total<=MAX_IMAGES,'artwork_operation_output_budget');
        return Object.freeze({format:PLAN,version:1 as const,operationId:id,observedTracks,capturedPreserved,candidateTracks,unavailableTracks,manifestObservedTracks,entries:Object.freeze(entries)});
    });
}
export function parseS3ArtworkPublicationIntent(bytes:Buffer,id:string):S3ArtworkPublicationIntent{
    return canonical(bytes,S3_ARTWORK_OPERATION_RECORD_MAX_BYTES,value=>{
        const o=obj(value),h=header(o,id);assert.equal(o.phase,'intent');
        assert.ok(isS3ManagementFolderName(o.folderName),'artwork_operation_invalid_folder');
        const identity=parseS3RecordingSessionIdentity(encodeS3ArtworkOperationRecord(o.identity));
        const telemetrySha256=hash(o.telemetrySha256);assert.equal(telemetrySha256,identity.telemetry.sha256,'artwork_operation_telemetry_mismatch');
        return Object.freeze({...h,phase:'intent' as const,folderName:o.folderName,directoryIdentity:directoryIdentity(o.directoryIdentity),identity,
            inventorySha256:hash(o.inventorySha256),inventoryRevision:hash(o.inventoryRevision),assessmentRevision:hash(o.assessmentRevision),previewRevision:hash(o.previewRevision),
            metadataSha256:hash(o.metadataSha256),telemetrySha256,settingsRevision:hash(o.settingsRevision),manifestSha256:hash(o.manifestSha256),
            planSha256:hash(o.planSha256),planBytes:integer(o.planBytes,1,S3_ARTWORK_OPERATION_PLAN_MAX_BYTES)});
    });
}
// Names are derived from validated identity/operation ID, never from journal
// supplied absolute paths. Stage is a sibling of the final artwork companion.
export function s3ArtworkPublicationNames(intent:S3ArtworkPublicationIntent):Readonly<{stage:string;destination:string}>{
    assert.ok(isS3ArtworkOperationId(intent.operationId));
    const checked=parseS3ArtworkPublicationIntent(encodeS3ArtworkOperationRecord(intent),intent.operationId);
    return Object.freeze({stage:'.s3-artwork-stage-'+checked.operationId,destination:checked.identity.telemetry.filename.replace(/\.jsonl$/,'.recovered-artwork')});
}
export function parseS3ArtworkOperationEvidence(id:string,files:ReadonlyMap<string,Buffer>):S3ArtworkOperationEvidence{
    assert.ok(isS3ArtworkOperationId(id)&&files.size<=S3_ARTWORK_OPERATION_FILES.length&&[...files.keys()].every(n=>(S3_ARTWORK_OPERATION_FILES as readonly string[]).includes(n)),'artwork_operation_unknown_file');
    for(const [name,bytes] of files)assert.ok(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=(name==='plan.json'?S3_ARTWORK_OPERATION_PLAN_MAX_BYTES:S3_ARTWORK_OPERATION_RECORD_MAX_BYTES),'artwork_operation_record_limit');
    const intentBytes=files.get('intent.json'),planBytes=files.get('plan.json');assert.ok(intentBytes&&planBytes,'artwork_operation_incomplete_intent');
    const intent=parseS3ArtworkPublicationIntent(intentBytes,id),plan=parseS3ArtworkPublicationPlan(planBytes,id);
    const ih=hashS3ArtworkOperationRecord(intentBytes),ph=hashS3ArtworkOperationRecord(planBytes);
    assert.ok(ph===intent.planSha256&&planBytes.length===intent.planBytes&&plan.entries.find(e=>e.name==='manifest.json')?.sha256===intent.manifestSha256,'artwork_operation_plan_binding_changed');
    const stageBytes=files.get('staged.json'),attemptBytes=files.get('attempt.json'),settlementBytes=files.get('settlement.json');
    const sh=stageBytes?hashS3ArtworkOperationRecord(stageBytes):null,ah=attemptBytes?hashS3ArtworkOperationRecord(attemptBytes):null;
    const staged:S3ArtworkPublicationStaged|null=stageBytes?canonical(stageBytes,S3_ARTWORK_OPERATION_RECORD_MAX_BYTES,value=>{
        const o=obj(value),h=header(o,id);assert.ok(o.phase==='staged'&&o.intentSha256===ih&&o.planSha256===ph,'artwork_operation_stage_binding_changed');
        return Object.freeze({...h,phase:'staged' as const,intentSha256:ih,planSha256:ph,stageDirectoryIdentity:directoryIdentity(o.stageDirectoryIdentity)});
    }):null;
    const attempt:S3ArtworkPublicationAttempt|null=attemptBytes?canonical(attemptBytes,S3_ARTWORK_OPERATION_RECORD_MAX_BYTES,value=>{
        const o=obj(value),h=header(o,id);assert.ok(staged&&sh&&o.phase==='attempt'&&o.intentSha256===ih&&o.stagedSha256===sh,'artwork_operation_attempt_binding_changed');
        return Object.freeze({...h,phase:'attempt' as const,intentSha256:ih,stagedSha256:sh});
    }):null;
    const settlement:S3ArtworkPublicationSettlement|null=settlementBytes?canonical(settlementBytes,S3_ARTWORK_OPERATION_RECORD_MAX_BYTES,value=>{
        const o=obj(value),h=header(o,id);assert.ok(o.phase==='settlement'&&o.intentSha256===ih&&o.stagedSha256===sh&&o.attemptSha256===ah,'artwork_operation_settlement_binding_changed');
        assert.ok(attempt?(o.outcome==='completed'||o.outcome==='not_published'):o.outcome==='not_attempted','artwork_operation_invalid_settlement');
        return Object.freeze({...h,phase:'settlement' as const,intentSha256:ih,stagedSha256:sh,attemptSha256:ah,outcome:o.outcome as S3ArtworkPublicationOutcome});
    }):null;
    // V2 portable digest is explicitly domain-separated. V1 digest formula is unchanged.
    const contentSha256=hashS3ArtworkOperationRecord(JSON.stringify([FORMAT,2,KIND,ih,ph,sh,ah,settlementBytes?hashS3ArtworkOperationRecord(settlementBytes):null]));
    return Object.freeze({status:settlement?'settled':attempt?'attempted':staged?'staged':'prepared',intent,plan,staged,attempt,settlement,contentSha256});
}
