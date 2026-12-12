import * as fs from 'node:fs';
import * as path from 'node:path';
import { isS3TelemetrySizeSupported } from './s3-recording-capacity';
import { isS3GroupedTelemetryFilename, readS3RecordingSessionIdentity, S3_SESSION_IDENTITY_FILENAME } from './s3-recording-session-identity';
import type { S3RecordingSessionIdentity } from './s3-recording-session-identity';

// R7C2A: lightweight root-wide admission. No telemetry hashing, migration,
// filesystem writes or playback authority. Explicit use of a managed recording
// must still fully verify its content binding. Runtime integration is separate.
const LEGACY = /^StageS3-[A-Za-z0-9._-]+\.jsonl$/;
const ROOT_LIMIT = 32768;
const SESSION_LIMIT = 4096;
const MAX_DISCOVERY_ATTEMPTS = 3;
export type S3ResolvedRecordingSession = Readonly<{
    name: string; bytes: number; fullPath: string; folderName: string | null;
    layout: 'legacy_flat' | 'legacy_grouped' | 'managed';
    identity: S3RecordingSessionIdentity | null;
}>;
export type S3RecordingSessionRefusal = Readonly<{
    folderName: string | null; names: readonly string[]; sessionId: string | null;
    reasons: readonly string[];
}>;
export type S3RecordingSessionCatalog = Readonly<{
    status: 'available' | 'missing' | 'refused'; reason: string | null;
    entries: readonly S3ResolvedRecordingSession[]; refusals: readonly S3RecordingSessionRefusal[];
}>;
export type S3RecordingSessionSelector = Readonly<{name: string}> | Readonly<{sessionId: string}>;
export type S3RecordingSessionResolution = Readonly<{
    status: 'available'; reason: null; session: S3ResolvedRecordingSession;
}> | Readonly<{status: 'missing' | 'refused'; reason: string; session: null}>;
type Claim = {folderName: string | null; names: Set<string>; sessionId: string | null;
    reasons: Set<string>; entry: S3ResolvedRecordingSession | null};
function key(name: string): string {return name.normalize('NFC').toLowerCase();}
function legacy(name: string): boolean {return LEGACY.test(name) && !/[\r\n]/.test(name);}
function legacyClaim(name:string):boolean {return /^stages3-[a-z0-9._-]+\.jsonl$/i.test(name)&&!/[\r\n]/.test(name);}
function groupedClaim(name:string):boolean {return /^stages3-\d{4}-\d{2}-\d{2}t\d{2}-\d{2}-\d{2}-\d{3}z-[a-f0-9]{6}\.jsonl$/i.test(name)&&!/[\r\n]/.test(name);}
function missing(e: unknown): boolean {return (e as NodeJS.ErrnoException)?.code === 'ENOENT';}
function stat(file: string): fs.BigIntStats | null {
    try {return fs.lstatSync(file,{bigint:true});} catch(e) {if(missing(e))return null;throw e;}
}
function directoryStamp(s: fs.BigIntStats | null): string {
    if(!s || !s.isDirectory() || s.isSymbolicLink())throw new Error('unsafe_directory');
    return [s.dev,s.ino,s.mode].join(':');
}
// Only a change in actual directory membership requests a new full scan.
// Retain exact object identities and already observed recording evidence
// across attempts. Never reuse partial claims or round Windows file IDs.
function boundedNames(file:string,reason:string):string[] {
    const names:string[]=[],d=fs.opendirSync(file),limit=reason==='recording_root_changed'?ROOT_LIMIT:SESSION_LIMIT;
    try{for(let e=d.readSync();e!==null;e=d.readSync()){
        if(names.length>=limit)throw Error(reason==='recording_root_changed'?'root_entry_limit':'session_entry_limit');
        names.push(e.name);
    }}finally{d.closeSync();}
    return names.sort();
}
class RetryDirectoryChange extends Error {}
class ScanEvidence {
    private readonly prior = new Map<string, {value:string;reason:string}>();
    private readonly seen = new Set<string>();
    private retryReason:string|null=null;
    begin(): void {this.seen.clear();this.retryReason=null;}
    observe(key:string,value:string,reason:string):void {
        const previous=this.prior.get(key);
        if(previous && previous.value!==value)throw new Error(reason);
        if(!previous)this.prior.set(key,{value,reason});
        this.seen.add(key);
    }
    complete():void {
        for(const [key,previous] of this.prior)
            if(!this.seen.has(key))throw new Error(previous.reason);
        if(this.retryReason!==null)throw new RetryDirectoryChange(this.retryReason);
    }
    directory(file:string,s:fs.BigIntStats|null,reason:string):string {
        if(!s || !s.isDirectory() || s.isSymbolicLink())
            throw new Error(this.prior.has('directory:'+file)?reason:'unsafe_directory');
        this.observe('directory:'+file,[s.dev,s.ino,s.mode].join(':'),reason);
        return directoryStamp(s);
    }
    finishDirectory(file:string,before:string,reason:string,listed?:string[]):void {
        const after=this.directory(file,stat(file),reason);
        if(after!==before)throw Error(reason);
        if(listed&&JSON.stringify(boundedNames(file,reason))!==JSON.stringify(listed.sort()))this.retryReason??=reason;
    }
}
function claim(folderName: string | null): Claim {
    return {folderName,names:new Set<string>(),sessionId:null,reasons:new Set<string>(),entry:null};
}
function regularBytes(file: string,evidence:ScanEvidence,reason:string): number | null {
    const s=stat(file);
    evidence.observe('telemetry:'+file,s?[s.dev,s.ino,s.mode,s.size].join(':'):'missing',reason);
    return s && s.isFile() && !s.isSymbolicLink() && isS3TelemetrySizeSupported(s.size) ? Number(s.size) : null;
}
function entry(c: Claim, name: string, file: string, bytes: number, identity: S3RecordingSessionIdentity | null): void {
    c.entry=Object.freeze({name,bytes,fullPath:file,folderName:c.folderName,
        layout:identity?'managed':c.folderName===null?'legacy_flat':'legacy_grouped',identity});
}
function grouped(root: string, folderName: string,evidence:ScanEvidence): Claim | null {
    const dir=path.join(root,folderName), expected=folderName+'.jsonl', generated=isS3GroupedTelemetryFilename(expected);
    const c=claim(folderName);
    const reason='session_directory_changed';
    const before=evidence.directory(dir,stat(dir),reason);
    const manifest=readS3RecordingSessionIdentity(dir);
    evidence.observe('manifest:'+dir,JSON.stringify(manifest),reason);
    // The manifest's bound basename remains reserved even if its file is
    // absent, invalid or different-sized. Never hide a duplicate by filtering
    // invalid entries first. A malformed manifest cannot fall back to legacy.
    if(manifest.status==='available') {
        c.names.add(manifest.identity.telemetry.filename);c.sessionId=manifest.identity.sessionId;
    } else if(groupedClaim(expected)) c.names.add(expected);
    // Inspect candidate folders only. Ordinary unrelated directories without
    // a manifest are ignored, not recursively searched for recordings.
    if(!groupedClaim(expected) && manifest.status==='missing') {
        evidence.finishDirectory(dir,before,reason);
        return null;
    }
    if(!generated && groupedClaim(expected) && manifest.status==='missing')c.reasons.add('invalid_session_name');
    if(manifest.status==='refused')c.reasons.add('identity_manifest_invalid_or_unreadable');
    const actual: string[]=[];const manifestNames: string[]=[];const listed:string[]=[];
    const d=fs.opendirSync(dir);
    try {
        let count=0;
        for(let e=d.readSync();e!==null;e=d.readSync()) {
            if(++count>SESSION_LIMIT)throw new Error('session_entry_limit');
            listed.push(e.name);
            if(key(e.name)===key(S3_SESSION_IDENTITY_FILENAME)) {
                manifestNames.push(e.name);
                evidence.observe('name:'+path.join(dir,e.name),'present',reason);
            }
            if(legacyClaim(e.name)){
                actual.push(e.name);c.names.add(e.name);
                evidence.observe('name:'+path.join(dir,e.name),'present',reason);
            }
        }
    }finally{d.closeSync();}
    if(manifestNames.length>1 || manifestNames.some(n=>n!==S3_SESSION_IDENTITY_FILENAME) ||
        (manifest.status==='missing' && manifestNames.length!==0) ||
        (manifest.status==='available' && manifestNames.length!==1))c.reasons.add('identity_manifest_name_or_state_conflict');
    const identity=manifest.status==='available'?manifest.identity:null;
    const name=identity?identity.telemetry.filename:expected;
    if(actual.length!==1 || actual[0]!==name)c.reasons.add('session_telemetry_missing_or_ambiguous');
    if(identity || generated) {
        const file=path.join(dir,name),bytes=regularBytes(file,evidence,reason);
        if(bytes===null)c.reasons.add('invalid_or_missing_telemetry');
        else if(identity && bytes!==identity.telemetry.bytes)c.reasons.add('identity_telemetry_size_changed');
        else entry(c,name,file,bytes,identity);
    }
    evidence.finishDirectory(dir,before,reason,listed);
    return c;
}
function catalog(status: S3RecordingSessionCatalog['status'],reason: string|null,
    entries: S3ResolvedRecordingSession[]=[],refusals: S3RecordingSessionRefusal[]=[]): S3RecordingSessionCatalog {
    return Object.freeze({status,reason,entries:Object.freeze(entries),refusals:Object.freeze(refusals)});
}
// This is an uncapped-by-display inventory. Safety budgets refuse the whole
// scan instead of returning a partial catalog that could hide a collision.
export function scanS3RecordingSessions(root: string): S3RecordingSessionCatalog {
    if(!path.isAbsolute(root))return catalog('refused','absolute_root_required');
    root=path.resolve(root);
    const evidence=new ScanEvidence();
    for(let attempt=0;attempt<MAX_DISCOVERY_ATTEMPTS;attempt++){
        evidence.begin();
        try {return scanOnce(root,evidence,attempt===0);}
        catch(e){
            if(e instanceof RetryDirectoryChange && attempt+1<MAX_DISCOVERY_ATTEMPTS)continue;
            const reason=e instanceof Error && ['root_entry_limit','session_entry_limit','session_directory_changed','recording_root_changed'].includes(e.message)?e.message:'recording_catalog_access_or_type_failed';
            return catalog('refused',reason);
        }
    }
    return catalog('refused','recording_root_changed');
}
function scanOnce(root:string,evidence:ScanEvidence,firstAttempt:boolean):S3RecordingSessionCatalog {
    const initial=stat(root);
    if(initial===null&&firstAttempt)return catalog('missing','recording_root_missing');
    const before=evidence.directory(root,initial,'recording_root_changed'),claims: Claim[]=[],listed:string[]=[];
    const d=fs.opendirSync(root);
    try {
        let count=0;
        for(let e=d.readSync();e!==null;e=d.readSync()) {
            if(++count>ROOT_LIMIT)throw new Error('root_entry_limit');
            listed.push(e.name);
            const full=path.join(root,e.name);
            if(legacyClaim(e.name)||groupedClaim(e.name+'.jsonl'))
                evidence.observe('name:'+full,e.isDirectory()?'directory':'other','recording_root_changed');
            if(e.isDirectory()) {
                const c=grouped(root,e.name,evidence);
                if(c)claims.push(c);
                else if(legacyClaim(e.name)){
                    const invalid=claim(null);invalid.names.add(e.name);invalid.reasons.add('invalid_or_missing_telemetry');claims.push(invalid);
                }
            }else if(legacyClaim(e.name)) {
                const c=claim(null);c.names.add(e.name);
                const bytes=regularBytes(full,evidence,'recording_root_changed');
                if(!legacy(e.name))c.reasons.add('invalid_recording_name');
                if(bytes===null)c.reasons.add('invalid_or_missing_telemetry');else entry(c,e.name,full,bytes,null);
                claims.push(c);
            }else if(groupedClaim(e.name+'.jsonl')) {
                // Do not follow symlinks/junctions or non-directory paths.
                const c=claim(e.name);c.names.add(e.name+'.jsonl');c.reasons.add('invalid_session_directory');claims.push(c);
            }
        }
    }finally{d.closeSync();}
    evidence.finishDirectory(root,before,'recording_root_changed',listed);
    evidence.complete();
    const names=new Map<string,Set<Claim>>(),ids=new Map<string,Set<Claim>>();
    const add=(map: Map<string,Set<Claim>>,k: string,c: Claim):void=>{
        const group=map.get(k)??new Set<Claim>();group.add(c);map.set(k,group);
    };
    for(const c of claims){
        for(const name of c.names)add(names,key(name),c);
        if(c.sessionId!==null)add(ids,c.sessionId,c);
    }
    for(const group of names.values())if(group.size>1)for(const c of group)c.reasons.add('duplicate_telemetry_basename');
    for(const group of ids.values())if(group.size>1)for(const c of group)c.reasons.add('duplicate_session_id');
    const entries: S3ResolvedRecordingSession[]=[],refusals: S3RecordingSessionRefusal[]=[];
    for(const c of claims){
        if(c.entry && c.reasons.size===0)entries.push(c.entry);
        else refusals.push(Object.freeze({folderName:c.folderName,names:Object.freeze([...c.names].sort()),sessionId:c.sessionId,
            reasons:Object.freeze([...c.reasons].sort())}));
    }
    entries.sort((a,b)=>b.name.localeCompare(a.name));
    return catalog('available',null,entries,refusals);
}
// Resolve an exact basename or persistent UUID from the full fresh inventory.
// No arbitrary stored or client-supplied paths and no display-limit dependency.
export function resolveS3RecordingSession(root: string, selector: S3RecordingSessionSelector): S3RecordingSessionResolution {
    const fail=(status:'missing'|'refused',reason:string):S3RecordingSessionResolution=>Object.freeze({status,reason,session:null});
    if(!selector || typeof selector!=='object' || Object.keys(selector).length!==1)return fail('refused','invalid_recording_selector');
    const byName='name' in selector;
    if(byName ? typeof selector.name!=='string'||!legacy(selector.name) :
        !('sessionId' in selector)||typeof selector.sessionId!=='string'||! /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(selector.sessionId)||selector.sessionId.length!==36)
        return fail('refused','invalid_recording_selector');
    const found=scanS3RecordingSessions(root);
    if(found.status!=='available')return fail(found.status,found.reason??'recording_catalog_unavailable');
    const rejected=found.refusals.some(c=>byName?c.names.some(n=>key(n)===key(selector.name)):c.sessionId===selector.sessionId);
    if(rejected)return fail('refused','recording_conflict_or_invalid');
    const session=found.entries.find(e=>byName?e.name===selector.name:e.identity?.sessionId===selector.sessionId);
    return session?Object.freeze({status:'available',reason:null,session}):fail('missing','recording_not_found');
}

// Candidate discovery only. Existing legacy callers already own admission of
// their selected recording; preserve their bounded one-folder scan and NAS
// retry behavior. Managed paths must resolve uniquely across the root. The
// returned token detects binding changes across the caller's discovery scan;
// it does not prove the telemetry hash or grant playback/repair authority.
export function readS3GroupedRecordingPathBinding(root: string, recording: string): string | null {
    if (!path.isAbsolute(root) || !path.isAbsolute(recording)) return null;
    root = path.resolve(root); recording = path.resolve(recording);
    const dir = path.dirname(recording), name = path.basename(recording);
    if (path.dirname(dir) !== root || !isS3GroupedTelemetryFilename(name)) return null;
    try {
        directoryStamp(stat(root));
        const identity = readS3RecordingSessionIdentity(dir);
        if (identity.status === 'missing')
            return name === path.basename(dir) + '.jsonl' ? 'legacy_grouped' : null;
        if (identity.status !== 'available' || identity.identity.telemetry.filename !== name) return null;
        const resolved = resolveS3RecordingSession(root, {name});
        if (resolved.status !== 'available' || resolved.session.fullPath !== recording ||
            resolved.session.layout !== 'managed' ||
            JSON.stringify(resolved.session.identity) !== JSON.stringify(identity.identity)) return null;
        return JSON.stringify(identity.identity);
    } catch { return null; }
}
