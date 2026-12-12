import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { scanS3TrackRecovery, S3_TRACK_RECOVERY_DETECTOR_VERSION } from './s3-track-recovery-detector';
import type { S3TrackRecoveryFinding, S3TrackRecoveryScan } from './s3-track-recovery-detector';

// R10 V1: pure canonical companion admission and revision construction.
// No filesystem mutation or management authority. The trusted worker must
// supply a fresh validated scan and verified session identity. Never accept
// either from a renderer, an exported diagnostic report or a stale preview.
export const S3_TRACK_RECOVERY_MAX_BYTES = 16 * 1024 * 1024;
const MAX_HISTORY = 512;
const MAX_SELECTIONS = 8192;
const MAX_CORRECTIONS = 1024;
const HASH = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const digest = (bytes: Buffer|string) => createHash('sha256').update(bytes).digest('hex');
function isHash(v: unknown): v is string { return typeof v === 'string' && v.length === 64 && HASH.test(v); }
function isUuid(v: unknown): v is string { return typeof v === 'string' && v.length === 36 && UUID.test(v); }
function isUtc(v: unknown): v is string {
    return typeof v === 'string' && v.length === 24 && UTC.test(v) && new Date(v).toISOString() === v;
}
function object(v: unknown): Record<string, unknown> {
    assert.ok(v !== null && typeof v === 'object' && !Array.isArray(v), 'track_recovery_object_required');
    return v as Record<string, unknown>;
}
function exact(v: unknown, keys: readonly string[]): Record<string, unknown> {
    const o = object(v);
    assert.ok(Object.keys(o).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(o,k)), 'track_recovery_fields_invalid');
    return o;
}
// Only serializes trusted, bounded objects constructed by this module or the
// detector. Never recurse through an arbitrary parsed companion object.
function encode(v: unknown): Buffer {
    const bytes = Buffer.from(JSON.stringify(v, (_key, value: unknown) => {
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
            const o = value as Record<string, unknown>;
            return Object.fromEntries(Object.keys(o).sort().map(k => [k,o[k]]));
        }
        return value;
    },2)+'\n','utf8');
    assert.ok(bytes.length <= S3_TRACK_RECOVERY_MAX_BYTES, 'track_recovery_size_limit');
    return bytes;
}
function freeze<T>(v: T): T {
    if (v !== null && typeof v === 'object' && !Object.isFrozen(v)) {
        for (const child of Object.values(v)) freeze(child);
        Object.freeze(v);
    }
    return v;
}
export function s3TrackRecoveryCompanionFilename(telemetryFilename: string): string {
    assert.ok(typeof telemetryFilename === 'string' && /^StageS3-[A-Za-z0-9._-]+\.jsonl$/.test(telemetryFilename) &&
        !/[\r\n]/.test(telemetryFilename), 'track_recovery_telemetry_filename_invalid');
    const filename = telemetryFilename.slice(0,-6)+'.track-recovery.json';
    assert.ok(filename.length <= 255, 'track_recovery_companion_filename_limit');
    return filename;
}
export type S3TrackRecoveryRecordingIdentity = Readonly<{filename:string;bytes:number;sha256:string;sessionId:string|null}>;
export type S3TrackRecoveryCorrection = S3TrackRecoveryFinding & Readonly<{accepted:true;active:boolean}>;
export type S3TrackRecoveryAction = 'apply'|'reverse'|'restore_uncorrected';
export type S3TrackRecoveryHistoryEntry = Readonly<{
    revision:number; operationId:string; recordedUtc:string; action:S3TrackRecoveryAction;
    correctionIds:readonly string[]; previousHistorySha256:string|null; historySha256:string;
}>;
export type S3TrackRecoveryCompanion = Readonly<{
    schemaVersion:1; detectorVersion:string; recordingIdentity:S3TrackRecoveryRecordingIdentity;
    revision:number; corrections:readonly S3TrackRecoveryCorrection[]; history:readonly S3TrackRecoveryHistoryEntry[];
}>;
export type S3TrackRecoveryAcceptedRevision = Readonly<{companion:S3TrackRecoveryCompanion;sha256:string}>;
export type S3TrackRecoveryExpectedRevision = Readonly<{revision:number;sha256:string|null}>;
export type S3TrackRecoveryChange = Readonly<{action:'apply'|'reverse';correctionIds:readonly string[]}> |
    Readonly<{action:'restore_uncorrected'}>;
export type S3TrackRecoveryValidationContext = Readonly<{
    recordingIdentity:S3TrackRecoveryRecordingIdentity; scan:S3TrackRecoveryScan;
}>;
// A context is an in-process validation result, not a serializable grant.
// Worker IPC must regenerate it, not deserialize an alleged context.
const contexts = new WeakSet<S3TrackRecoveryValidationContext>();
export function createS3TrackRecoveryValidationContext(filename:string, sessionId:string|null,
    scan:S3TrackRecoveryScan):S3TrackRecoveryValidationContext {
    s3TrackRecoveryCompanionFilename(filename);
    assert.ok(sessionId===null||isUuid(sessionId),'track_recovery_session_invalid');
    assert.ok(scan.status==='complete'&&scan.detectorVersion===S3_TRACK_RECOVERY_DETECTOR_VERSION&&
        scan.timingAuthorized===false&&isHash(scan.telemetry.sha256)&&
        Number.isSafeInteger(scan.telemetry.bytes)&&scan.telemetry.bytes>0&&scan.telemetry.bytes<=2*1024*1024*1024&&
        scan.findings.length<=MAX_CORRECTIONS,'track_recovery_scan_not_admitted');
    assert.equal(new Set(scan.findings.map(f=>f.id)).size,scan.findings.length,'track_recovery_duplicate_candidate');
    assert.equal(scan.qualified,scan.findings.filter(f=>f.status==='qualified').length,'track_recovery_scan_count_mismatch');
    for(const f of scan.findings) {
        assert.ok(isHash(f.id)&&f.timingAuthorized===false,'track_recovery_candidate_invalid');
        if(f.status==='qualified')assert.ok(f.effective&&f.trackPath&&f.title&&f.artist,'track_recovery_candidate_incomplete');
    }
    const context=freeze({recordingIdentity:{filename,bytes:scan.telemetry.bytes,sha256:scan.telemetry.sha256,sessionId},scan:structuredClone(scan)});
    contexts.add(context);return context;
}
// Session ID, when present, must come from the trusted, admitted session
// resolver (including verified telemetry binding), not the user's selection.
// For a reconstruction, use the independent copied segment's binding.
export function scanS3TrackRecoveryValidation(file:string,sessionId:string|null):S3TrackRecoveryValidationContext {
    assert.ok(path.isAbsolute(file),'track_recovery_absolute_source_required');
    return createS3TrackRecoveryValidationContext(path.basename(file),sessionId,scanS3TrackRecovery(file));
}
function requireContext(c:S3TrackRecoveryValidationContext):void {
    assert.ok(contexts.has(c),'track_recovery_validation_context_required');
}
function sortedSelection(v:unknown):string[] {
    assert.ok(Array.isArray(v)&&v.length>0&&v.length<=MAX_CORRECTIONS&&v.every(isHash),'track_recovery_selection_invalid');
    const result=[...v].sort();assert.equal(new Set(result).size,result.length,'track_recovery_duplicate_selection');return result;
}
function historyFields(v:unknown) {
    const o=exact(v,['revision','operationId','recordedUtc','action','correctionIds','previousHistorySha256','historySha256']);
    assert.ok(Number.isSafeInteger(o.revision)&&isUuid(o.operationId)&&isUtc(o.recordedUtc)&&
        (o.action==='apply'||o.action==='reverse'||o.action==='restore_uncorrected'),'track_recovery_history_invalid');
    const ids=sortedSelection(o.correctionIds);
    assert.deepEqual(o.correctionIds,ids,'track_recovery_history_selection_order');
    return {revision:o.revision as number,operationId:o.operationId,recordedUtc:o.recordedUtc,
        action:o.action as S3TrackRecoveryAction,correctionIds:ids};
}
function entry(c:S3TrackRecoveryValidationContext,fields:ReturnType<typeof historyFields>,previousHistorySha256:string|null):S3TrackRecoveryHistoryEntry {
    const payload={...fields,previousHistorySha256};
    return {...payload,historySha256:digest(encode({schemaVersion:1,detectorVersion:c.scan.detectorVersion,
        recordingIdentity:c.recordingIdentity,entry:payload}))};
}
// Rebuild the complete correction state from the exact qualified candidates
// and append-only operation chain. No stored identity/evidence is trusted.
function rebuild(c:S3TrackRecoveryValidationContext,rows:readonly unknown[]):S3TrackRecoveryCompanion {
    requireContext(c);
    assert.ok(rows.length>0&&rows.length<=MAX_HISTORY,'track_recovery_history_limit');
    const qualified=new Map(c.scan.findings.filter(f=>f.status==='qualified').map(f=>[f.id,f]));
    const states=new Map<string,boolean>(),operations=new Set<string>(),history:S3TrackRecoveryHistoryEntry[]=[];
    let selections=0,previous:string|null=null;
    for(const raw of rows) {
        const f=historyFields(raw);
        assert.equal(f.revision,history.length+1,'track_recovery_revision_sequence');
        assert.ok(!operations.has(f.operationId),'track_recovery_duplicate_operation');operations.add(f.operationId);
        selections+=f.correctionIds.length;assert.ok(selections<=MAX_SELECTIONS,'track_recovery_history_selection_limit');
        if(f.action==='restore_uncorrected')assert.deepEqual(f.correctionIds,[...states].filter(([,active])=>active).map(([id])=>id).sort(),'track_recovery_restore_selection_mismatch');
        for(const id of f.correctionIds) {
            assert.ok(qualified.has(id),'track_recovery_candidate_not_qualified');
            if(f.action==='apply')assert.ok(states.get(id)!==true,'track_recovery_already_active');
            else assert.equal(states.get(id),true,'track_recovery_not_active');
            states.set(id,f.action==='apply');
        }
        const accepted=entry(c,f,previous);
        assert.deepEqual(raw,accepted,'track_recovery_history_chain_mismatch');
        previous=accepted.historySha256;history.push(accepted);
    }
    const corrections=[...states].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([id,active])=>({...qualified.get(id)!,accepted:true as const,active}));
    return freeze({schemaVersion:1 as const,detectorVersion:c.scan.detectorVersion,recordingIdentity:c.recordingIdentity,
        revision:history.length,corrections,history});
}
export function admitS3TrackRecoveryCompanion(bytes:Buffer,c:S3TrackRecoveryValidationContext):S3TrackRecoveryAcceptedRevision {
    requireContext(c);
    assert.ok(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=S3_TRACK_RECOVERY_MAX_BYTES,'track_recovery_size_limit');
    const o=exact(JSON.parse(bytes.toString('utf8')),['schemaVersion','detectorVersion','recordingIdentity','revision','corrections','history']);
    assert.equal(o.schemaVersion,1,'track_recovery_schema_unsupported');
    assert.equal(o.detectorVersion,c.scan.detectorVersion,'track_recovery_detector_changed');
    assert.deepEqual(o.recordingIdentity,c.recordingIdentity,'track_recovery_recording_changed');
    assert.ok(Array.isArray(o.history)&&Array.isArray(o.corrections)&&o.corrections.length<=MAX_CORRECTIONS,'track_recovery_companion_shape');
    const canonical=rebuild(c,o.history);
    assert.equal(o.revision,canonical.revision,'track_recovery_revision_mismatch');
    // Byte equality refuses duplicate JSON keys, alternate encodings, extra
    // fields, forged evidence, changed IDs, state flags or history ordering.
    assert.ok(bytes.equals(encode(canonical)),'track_recovery_noncanonical_or_evidence_changed');
    return freeze({companion:canonical,sha256:digest(bytes)});
}
// Pure next revision. Publication MUST independently admit these exact bytes
// after staging and verify the expected previous revision under ownership.
export function prepareS3TrackRecoveryRevision(c:S3TrackRecoveryValidationContext,current:Buffer|null,
    expected:S3TrackRecoveryExpectedRevision,change:S3TrackRecoveryChange,operationId:string,recordedUtc:string):Buffer {
    requireContext(c);assert.ok(isUuid(operationId)&&isUtc(recordedUtc),'track_recovery_operation_invalid');
    const prior=current===null?null:admitS3TrackRecoveryCompanion(current,c);
    assert.deepEqual(expected,{revision:prior?.companion.revision??0,sha256:prior?.sha256??null},'track_recovery_stale_revision');
    const o=object(change);let ids:string[];let action:S3TrackRecoveryAction;
    if(o.action==='restore_uncorrected') {
        exact(o,['action']);action=o.action;ids=sortedSelection(prior?.companion.corrections.filter(f=>f.active).map(f=>f.id)??[]);
    } else {
        exact(o,['action','correctionIds']);assert.ok(o.action==='apply'||o.action==='reverse','track_recovery_action_invalid');
        action=o.action;ids=sortedSelection(o.correctionIds);
    }
    const history=prior?.companion.history??[];
    const next=entry(c,{revision:history.length+1,operationId,recordedUtc,action,correctionIds:ids},history[history.length-1]?.historySha256??null);
    const value=rebuild(c,[...history,next]);const bytes=encode(value);
    admitS3TrackRecoveryCompanion(bytes,c);
    return bytes;
}
