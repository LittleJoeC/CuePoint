import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { isS3ManagementFolderName } from './s3-recording-management-lease';

// V4 is temporary operational evidence only. It does not authorize mutations,
// attest filesystem outcomes or alter the V1 reconstruction/identity formats.
const FORMAT='StageS3-recording-management-journal' as const;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const HASH=/^[a-f0-9]{64}$/;
const SIGNED_ID=/^(?:0|[1-9]\d{0,39}):(?:0|-?[1-9]\d{0,39}):(?:0|[1-9]\d{0,39})$/;
const TELEMETRY=/^StageS3-[A-Za-z0-9._-]+\.jsonl$/;
export const S3_V4_RECORD_MAX_BYTES=256*1024;
export const S3_V4_MAX_SOURCES=32;
export const S3_V4_MAX_RECORDS=2*(S3_V4_MAX_SOURCES+1)+3;
export const S3_V4_TERMINAL='terminal.json';
export const S3_V4_STAGE_PREFIX='.s3-reconstruction-stage-';
type Kind='reconstruction_publication'|'archived_recording_restoration';
type Header=Readonly<{format:typeof FORMAT;version:4;operationId:string;recordedUtc:string;kind:Kind}>;
export type S3V4RecordingBinding=Readonly<{folderName:string|null;directoryIdentity:string;telemetryFilename:string;
    telemetryBytes:number;telemetrySha256:string;sessionId:string|null}>;
export type S3V4AudioBinding=Readonly<{folderName:string;filename:string;bytes:number;sha256:string}>;
export type S3V4Intent=Header & Readonly<{phase:'intent';rootIdentity:string}> & (
    Readonly<{kind:'reconstruction_publication';destinationName:string;reconstructionId:string;manifestSha256:string;
        archiveOriginals:boolean;sources:readonly S3V4RecordingBinding[];audio:S3V4AudioBinding}>|
    Readonly<{kind:'archived_recording_restoration';source:S3V4RecordingBinding & {folderName:string}}>);
export type S3V4Stage=Header & Readonly<{phase:'stage';intentSha256:string;directoryIdentity:string}>;
export type S3V4Attempt=Header & Readonly<{phase:'attempt';intentSha256:string;step:number;directoryIdentity:string}>;
export type S3V4Outcome='not_attempted'|'completed'|'not_moved';
export type S3V4MoveSettlement=Header & Readonly<{phase:'move_settlement';intentSha256:string;step:number;attemptSha256:string;outcome:'completed'|'not_moved'}>;
export type S3V4Terminal=Header & Readonly<{phase:'terminal';records:Readonly<Record<string,string>>;outcomes:readonly S3V4Outcome[]}>;
export type S3V4Step=Readonly<{index:number;kind:'publish'|'archive'|'restore';source:string;destination:string;directoryIdentity:string|null}>;
export type S3V4Evidence=Readonly<{intent:S3V4Intent;stage:S3V4Stage|null;steps:readonly S3V4Step[];
    attempts:ReadonlyMap<number,S3V4Attempt>;settlements:ReadonlyMap<number,S3V4MoveSettlement>;
    terminal:S3V4Terminal|null;records:ReadonlyMap<string,Buffer>;contentSha256:string}>;
export const encodeS3V4Record=(value:unknown):Buffer=>Buffer.from(JSON.stringify(value,null,2)+'\n','utf8');
export const hashS3V4Record=(bytes:Buffer|string):string=>createHash('sha256').update(bytes).digest('hex');
export const isS3V4Id=(v:unknown):v is string=>typeof v==='string'&&v.length===36&&UUID.test(v);
export const s3V4StageName=(id:string):string=>{assert.ok(isS3V4Id(id));return S3_V4_STAGE_PREFIX+id;};
export const s3V4AttemptName=(step:number):string=>stepName('attempt',step);
export const s3V4SettlementName=(step:number):string=>stepName('settlement',step);
function stepName(prefix:string,step:number):string{assert.ok(Number.isInteger(step)&&step>=0&&step<=S3_V4_MAX_SOURCES);return prefix+'-'+String(step).padStart(2,'0')+'.json';}
const key=(s:string)=>s.normalize('NFC').toLowerCase();
function object(v:unknown):Record<string,unknown>{assert.ok(v!==null&&typeof v==='object'&&!Array.isArray(v),'v4_invalid_object');return v as Record<string,unknown>;}
function uuid(v:unknown):string{assert.ok(isS3V4Id(v),'v4_invalid_uuid');return v;}
function sha(v:unknown):string{assert.ok(typeof v==='string'&&v.length===64&&HASH.test(v),'v4_invalid_digest');return v;}
function identity(v:unknown):string{assert.ok(typeof v==='string'&&SIGNED_ID.test(v)&&!/[\r\n]/.test(v),'v4_invalid_directory_identity');return v;}
function folder(v:unknown):string{assert.ok(isS3ManagementFolderName(v)&&key(v)!=='archive','v4_invalid_folder');return v;}
function filename(v:unknown,pattern:RegExp):string{assert.ok(typeof v==='string'&&v.length<=255&&pattern.test(v)&&!/[<>:"/\\|?*\x00-\x1f\x7f]/.test(v),'v4_invalid_filename');return v;}
function positive(v:unknown):number{assert.ok(typeof v==='number'&&Number.isSafeInteger(v)&&v>0,'v4_invalid_bytes');return v;}
function binding(v:unknown):S3V4RecordingBinding{
    const o=object(v),folderName=o.folderName===null?null:folder(o.folderName),sessionId=o.sessionId===null?null:uuid(o.sessionId);
    const telemetryFilename=filename(o.telemetryFilename,TELEMETRY);
    if(folderName===null)assert.equal(sessionId,null,'v4_flat_identity');
    else if(sessionId===null)assert.equal(folderName,telemetryFilename.slice(0,-6),'v4_legacy_grouped_binding');
    return Object.freeze({folderName,directoryIdentity:identity(o.directoryIdentity),telemetryFilename,
        telemetryBytes:positive(o.telemetryBytes),telemetrySha256:sha(o.telemetrySha256),sessionId});
}
function audio(v:unknown):S3V4AudioBinding{const o=object(v);return Object.freeze({folderName:folder(o.folderName),filename:filename(o.filename,/^.+\.(wav|flac)$/i),bytes:positive(o.bytes),sha256:sha(o.sha256)});}
function header(o:Record<string,unknown>,id:string,kind?:Kind):Header{
    assert.ok(isS3V4Id(id)&&o.format===FORMAT&&o.version===4&&o.operationId===id&&
        (o.kind==='reconstruction_publication'||o.kind==='archived_recording_restoration')&&(!kind||kind===o.kind),'v4_invalid_header');
    const date=o.recordedUtc;assert.ok(typeof date==='string'&&date.length===24&&new Date(date).toISOString()===date,'v4_invalid_timestamp');
    return {format:FORMAT,version:4,operationId:id,recordedUtc:date,kind:o.kind};
}
export function s3V4Header(id:string,kind:Kind):Header{return header({format:FORMAT,version:4,operationId:id,recordedUtc:new Date().toISOString(),kind},id);}
function canonical<T>(bytes:Buffer,parse:(v:unknown)=>T):T{
    assert.ok(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=S3_V4_RECORD_MAX_BYTES,'v4_record_limit');
    const result=parse(JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)) as unknown);
    assert.ok(encodeS3V4Record(result).equals(bytes),'v4_noncanonical_record');return result;
}
export function parseS3V4Intent(bytes:Buffer,id:string):S3V4Intent{return canonical(bytes,v=>{
    const o=object(v),h=header(o,id);assert.equal(o.phase,'intent');const rootIdentity=identity(o.rootIdentity);
    if(h.kind==='archived_recording_restoration'){
        const source=binding(o.source);assert.ok(source.folderName!==null,'v4_restore_grouped_required');
        return Object.freeze({...h,kind:h.kind,phase:'intent' as const,rootIdentity,source:Object.freeze({...source,folderName:source.folderName})});
    }
    const destinationName=folder(o.destinationName);assert.ok(!/^StageS3-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{6}$/i.test(destinationName),'v4_reserved_destination');
    assert.ok(typeof o.archiveOriginals==='boolean'&&Array.isArray(o.sources)&&o.sources.length>=2&&o.sources.length<=S3_V4_MAX_SOURCES,'v4_invalid_selection');
    const sources=o.sources.map(binding),names=new Set<string>(),folders=new Set<string>(),ids=new Set<string>();
    const reconstructionId=uuid(o.reconstructionId);assert.notEqual(reconstructionId,id,'v4_duplicate_identity');ids.add(reconstructionId);
    for(const s of sources){assert.ok(!names.has(key(s.telemetryFilename)),'v4_duplicate_telemetry');names.add(key(s.telemetryFilename));
        if(s.folderName!==null){const k=key(s.folderName);assert.ok(k!==key(destinationName)&&!folders.has(k),'v4_duplicate_folder');folders.add(k);}
        else assert.equal(s.directoryIdentity,rootIdentity,'v4_flat_root_mismatch');
        if(s.sessionId!==null){assert.ok(!ids.has(s.sessionId),'v4_duplicate_identity');ids.add(s.sessionId);}}
    const boundAudio=audio(o.audio);assert.notEqual(key(boundAudio.folderName),key(destinationName),'v4_audio_destination_conflict');
    return Object.freeze({...h,kind:h.kind,phase:'intent' as const,rootIdentity,destinationName,reconstructionId,
        manifestSha256:sha(o.manifestSha256),archiveOriginals:o.archiveOriginals,sources:Object.freeze(sources),audio:boundAudio});
});}
export function deriveS3V4Steps(intent:S3V4Intent,stage:S3V4Stage|null):readonly S3V4Step[]{
    if(intent.kind==='archived_recording_restoration')return Object.freeze([Object.freeze({index:0,kind:'restore' as const,source:'Archive/'+intent.source.folderName,destination:intent.source.folderName,directoryIdentity:intent.source.directoryIdentity})]);
    const steps:S3V4Step[]=[{index:0,kind:'publish',source:s3V4StageName(intent.operationId),destination:intent.destinationName,directoryIdentity:stage?.directoryIdentity??null}];
    if(intent.archiveOriginals)for(const [i,s] of intent.sources.entries())if(s.folderName!==null)steps.push({index:i+1,kind:'archive',source:s.folderName,destination:'Archive/'+s.folderName,directoryIdentity:s.directoryIdentity});
    return Object.freeze(steps.map(s=>Object.freeze(s)));
}
function orderedRecords(files:ReadonlyMap<string,Buffer>):Map<string,Buffer>{return new Map([...files].sort(([a],[b])=>a<b?-1:a>b?1:0));}
function parseCore(id:string,files:ReadonlyMap<string,Buffer>):Omit<S3V4Evidence,'terminal'|'contentSha256'|'records'>{
    assert.ok(files.size>=1&&files.size<S3_V4_MAX_RECORDS,'v4_record_set_limit');
    const ib=files.get('intent.json');assert.ok(ib,'v4_intent_required');const intent=parseS3V4Intent(ib,id),ih=hashS3V4Record(ib);
    const sb=files.get('stage.json');const stage=sb?canonical(sb,v=>{
        const o=object(v),h=header(o,id,intent.kind);assert.ok(intent.kind==='reconstruction_publication'&&o.phase==='stage'&&o.intentSha256===ih,'v4_invalid_stage');
        return Object.freeze({...h,phase:'stage' as const,intentSha256:ih,directoryIdentity:identity(o.directoryIdentity)});
    }):null;
    const steps=deriveS3V4Steps(intent,stage),allowed=new Set(['intent.json',...(stage?['stage.json']:[])]);
    const attempts=new Map<number,S3V4Attempt>(),settlements=new Map<number,S3V4MoveSettlement>();let unresolved=false;
    for(const step of steps){
        const an=s3V4AttemptName(step.index),sn=s3V4SettlementName(step.index);allowed.add(an);allowed.add(sn);
        const ab=files.get(an),mb=files.get(sn);assert.ok(ab||!mb,'v4_settlement_without_attempt');if(!ab)continue;
        assert.ok(!unresolved&&step.directoryIdentity!==null,'v4_attempt_not_admitted');
        if(step.kind==='archive')assert.equal(settlements.get(0)?.outcome,'completed','v4_archive_before_publication');
        attempts.set(step.index,canonical(ab,v=>{
            const o=object(v),h=header(o,id,intent.kind);assert.ok(o.phase==='attempt'&&o.intentSha256===ih&&o.step===step.index&&o.directoryIdentity===step.directoryIdentity,'v4_attempt_binding_changed');
            return Object.freeze({...h,phase:'attempt' as const,intentSha256:ih,step:step.index,directoryIdentity:step.directoryIdentity!});
        }));
        if(!mb){unresolved=true;continue;}
        const ah=hashS3V4Record(ab);
        settlements.set(step.index,canonical(mb,v=>{
            const o=object(v),h=header(o,id,intent.kind);assert.ok(o.phase==='move_settlement'&&o.intentSha256===ih&&o.step===step.index&&o.attemptSha256===ah&&
                (o.outcome==='completed'||o.outcome==='not_moved'),'v4_settlement_binding_changed');
            return Object.freeze({...h,phase:'move_settlement' as const,intentSha256:ih,step:step.index,attemptSha256:ah,outcome:o.outcome});
        }));
    }
    assert.ok([...files.keys()].every(n=>allowed.has(n)),'v4_unknown_record');return {intent,stage,steps,attempts,settlements};
}
export function s3V4TerminalRecord(e:S3V4Evidence):S3V4Terminal{
    assert.ok(!e.terminal&&e.attempts.size===e.settlements.size,'v4_unresolved_attempt');
    const records=Object.fromEntries([...orderedRecords(e.records)].map(([n,b])=>[n,b.toString('utf8')]));
    return Object.freeze({...s3V4Header(e.intent.operationId,e.intent.kind),phase:'terminal',records:Object.freeze(records),
        outcomes:Object.freeze(e.steps.map(s=>e.settlements.get(s.index)?.outcome??'not_attempted'))});
}
// A terminal record embeds the complete canonical intent and attempt chain.
// Surviving individual records must match it byte-for-byte. This allows
// interrupted cleanup to be read without reconstructing missing evidence.
export function parseS3V4Evidence(id:string,files:ReadonlyMap<string,Buffer>):S3V4Evidence{
    assert.ok(isS3V4Id(id)&&files.size>=1&&files.size<=S3_V4_MAX_RECORDS,'v4_record_set_limit');
    const terminalBytes=files.get(S3_V4_TERMINAL);let terminal:S3V4Terminal|null=null,records=orderedRecords(files);
    if(terminalBytes){terminal=canonical(terminalBytes,v=>{
        const o=object(v),h=header(o,id);assert.equal(o.phase,'terminal');const embedded=object(o.records),decoded=new Map<string,Buffer>();
        assert.ok(Object.keys(embedded).length<S3_V4_MAX_RECORDS,'v4_record_set_limit');
        for(const [name,value] of Object.entries(embedded)){assert.ok(name!==S3_V4_TERMINAL&&typeof value==='string','v4_invalid_embedded_record');decoded.set(name,Buffer.from(value,'utf8'));}
        records=orderedRecords(decoded);const e=parseCore(id,records);assert.equal(h.kind,e.intent.kind);assert.equal(e.attempts.size,e.settlements.size,'v4_unresolved_attempt');
        const outcomes=e.steps.map(s=>e.settlements.get(s.index)?.outcome??'not_attempted');assert.deepEqual(o.outcomes,outcomes,'v4_terminal_outcomes_changed');
        for(const [n,b] of files)if(n!==S3_V4_TERMINAL)assert.ok(records.get(n)?.equals(b),'v4_terminal_subset_conflict');
        return Object.freeze({...h,phase:'terminal' as const,records:Object.freeze(Object.fromEntries([...records].map(([n,b])=>[n,b.toString('utf8')]))),outcomes:Object.freeze(outcomes)});
    });}
    const e=parseCore(id,records);const contentSha256=hashS3V4Record(JSON.stringify([...records].map(([n,b])=>[n,hashS3V4Record(b)]).concat(terminalBytes?[[S3_V4_TERMINAL,hashS3V4Record(terminalBytes)]]:[])));
    return Object.freeze({...e,terminal,records,contentSha256});
}
