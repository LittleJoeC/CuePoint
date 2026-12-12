import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY } from './s3-recording-management-journal';
import { S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import type { S3RecordingManagementLease } from './s3-recording-management-lease';
import { s3RecoveryDirectoryStamp as directory,s3RecoveryNames as names,s3RecoveryExactName as exact,
    readS3RecoveryEvidenceFile as read } from './s3-recording-management-recovery-inspection';
import { verifyS3ManagementFreshFile } from './s3-fresh-file-verification';
import { encodeS3V4Record as encode,hashS3V4Record as hash,isS3V4Id,parseS3V4Evidence,parseS3V4Intent,
    s3V4Header,s3V4StageName,s3V4AttemptName,s3V4SettlementName,s3V4TerminalRecord,S3_V4_TERMINAL,
    S3_V4_MAX_RECORDS,S3_V4_RECORD_MAX_BYTES } from './s3-recording-reconstruction-operation-contract';
import type { S3V4Evidence,S3V4Intent,S3V4Step,S3V4Outcome } from './s3-recording-reconstruction-operation-contract';

const ROOT_LIMIT=32768;
type Available=Readonly<{status:'available';evidence:S3V4Evidence;revision:string;present:readonly string[]}>;
export type S3V4JournalRead=Available|Readonly<{status:'missing'|'refused';reason:string}>;
const missing=(reason:string):S3V4JournalRead=>({status:'missing',reason});
const refused=(reason:string):S3V4JournalRead=>({status:'refused',reason});
const parent=(root:string)=>path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY);
const operation=(root:string,id:string)=>path.join(parent(root),id);
function owner(root:string,lease:S3RecordingManagementLease):void{
    assert.ok(path.isAbsolute(root)&&path.resolve(root)===lease.root&&isS3V4Id(lease.operationId),'v4_lease_binding');lease.verify();
}
function assertRoot(root:string,e:S3V4Evidence):void{assert.equal(directory(root),e.intent.rootIdentity,'v4_root_changed');}
function exists(parent:string,name:string):boolean{return exact(names(parent,ROOT_LIMIT),name);}

// Read-only V4-specific reader. No fallback to old schemas. Terminal evidence
// remains readable after the lock is removed and during record-by-record cleanup.
export function readS3V4Journal(root:string,id:string):S3V4JournalRead{
    if(!path.isAbsolute(root)||!isS3V4Id(id))return refused('v4_invalid_selector');root=path.resolve(root);
    try{
        const ri=directory(root);if(!exists(root,S3_MANAGEMENT_JOURNAL_DIRECTORY))return missing('v4_namespace_missing');
        const p=parent(root),pi=directory(p);if(!exists(p,id))return missing('v4_operation_missing');
        const d=operation(root,id),di=directory(d),present=names(d,S3_V4_MAX_RECORDS),files=new Map<string,Buffer>(),stamps=new Map<string,string>();
        for(const n of present){assert.ok(n==='intent.json'||n==='stage.json'||n===S3_V4_TERMINAL||/^(attempt|settlement)-\d{2}\.json$/.test(n),'v4_unknown_record');
            const row=read(path.join(d,n),S3_V4_RECORD_MAX_BYTES);files.set(n,row.bytes);stamps.set(n,row.revision);}
        const evidence=parseS3V4Evidence(id,files);assert.equal(evidence.intent.rootIdentity,ri,'v4_root_changed');
        // The terminal record embeds the complete chain, but only surviving
        // files are included in the physical revision used for confirmation.
        for(const [n,b] of files){const row=read(path.join(d,n),S3_V4_RECORD_MAX_BYTES);assert.ok(row.revision===stamps.get(n)&&row.bytes.equals(b),'v4_record_changed');}
        assert.deepEqual(names(d,S3_V4_MAX_RECORDS),present,'v4_membership_changed');
        assert.equal(directory(d),di);assert.equal(directory(p),pi);assert.equal(directory(root),ri);
        const revision=hash(JSON.stringify([ri,pi,di,evidence.contentSha256,[...stamps]]));
        return Object.freeze({status:'available',evidence,revision,present:Object.freeze(present)});
    }catch{return refused('v4_invalid_or_unreadable');}
}
function current(root:string,lease:S3RecordingManagementLease,revision?:string):Available{
    owner(root,lease);const row=readS3V4Journal(root,lease.operationId);
    assert.ok(row.status==='available'&&(revision===undefined||row.revision===revision),'v4_journal_revision_changed');lease.verify();return row;
}
function writeNew(root:string,lease:S3RecordingManagementLease,file:string,bytes:Buffer):void{
    owner(root,lease);assert.ok(bytes.length>0&&bytes.length<=S3_V4_RECORD_MAX_BYTES,'v4_record_limit');
    const dir=path.dirname(file),before=directory(dir),fd=fs.openSync(file,'wx',0o600);let owned:fs.BigIntStats;
    try{owned=fs.fstatSync(fd,{bigint:true});fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    const fresh=verifyS3ManagementFreshFile(file,bytes,S3_V4_RECORD_MAX_BYTES);
    assert.ok(fresh.dev===owned.dev&&fresh.ino===owned.ino&&fresh.mode===owned.mode,'v4_write_ownership_changed');
    assert.equal(directory(dir),before,'v4_journal_directory_changed');lease.verify();
}
export function prepareS3V4Journal(root:string,lease:S3RecordingManagementLease,intent:S3V4Intent):Available{
    owner(root,lease);root=path.resolve(root);const bytes=encode(intent),validated=parseS3V4Intent(bytes,lease.operationId);
    assert.equal(directory(root),validated.rootIdentity,'v4_root_changed');
    assert.ok(!exists(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),'v4_unresolved_journal');
    assert.ok(!exists(root,s3V4StageName(lease.operationId)),'v4_stage_exists');
    lease.verify();fs.mkdirSync(parent(root));directory(parent(root));fs.mkdirSync(operation(root,lease.operationId));
    writeNew(root,lease,path.join(operation(root,lease.operationId),'intent.json'),bytes);
    const row=current(root,lease);assert.deepEqual(row.evidence.intent,validated);return row;
}
function append(root:string,lease:S3RecordingManagementLease,row:Available,name:string,value:unknown,assertProof:()=>void):Available{
    assert.ok(!row.evidence.terminal&&!row.evidence.records.has(name),'v4_record_already_exists');
    const bytes=encode(value),predicted=new Map(row.evidence.records);predicted.set(name,bytes);
    const checked=parseS3V4Evidence(lease.operationId,predicted);
    assertProof();current(root,lease,row.revision);writeNew(root,lease,path.join(operation(root,lease.operationId),name),bytes);
    const after=current(root,lease);assert.equal(after.evidence.contentSha256,checked.contentSha256,'v4_write_unverified');return after;
}
export function recordS3V4Stage(root:string,lease:S3RecordingManagementLease,revision:string):Available{
    const row=current(root,lease,revision),e=row.evidence;assert.equal(e.intent.kind,'reconstruction_publication');
    const stageName=s3V4StageName(lease.operationId);assert.ok(exists(root,stageName),'v4_stage_missing');
    const stage=path.join(root,stageName),identity=directory(stage);
    return append(root,lease,row,'stage.json',{...s3V4Header(lease.operationId,e.intent.kind),phase:'stage',
        intentSha256:hash(e.records.get('intent.json')!),directoryIdentity:identity},()=>{assertRoot(root,e);assert.equal(directory(stage),identity,'v4_stage_changed');});
}
function relativeLocation(root:string,relative:string):{parent:string;name:string}{
    // Only derived step locations enter this function, never caller paths.
    const parts=relative.split('/');assert.ok(parts.length===1||parts.length===2&&parts[0]==='Archive','v4_invalid_relative_location');
    return {parent:parts.length===1?root:path.join(root,'Archive'),name:parts[parts.length-1]};
}
function observe(root:string,relative:string):string|null{
    const p=relativeLocation(root,relative);if(p.parent!==root&&!exists(root,'Archive'))return null;
    directory(p.parent);return exists(p.parent,p.name)?directory(path.join(p.parent,p.name)):null;
}
export type S3V4MoveObservation=S3V4Outcome|'ambiguous';
// Directory identity alone classifies the physical move, not content validity.
// A caller must independently verify the corresponding recording or composite
// before treating a completed location as safe or writing settlement evidence.
export function classifyS3V4Move(root:string,e:S3V4Evidence,step:S3V4Step):S3V4MoveObservation{
    try{
        assertRoot(root,e);assert.ok(e.steps.includes(step),'v4_unknown_step');
        if(!e.attempts.has(step.index))return 'not_attempted';
        const source=observe(root,step.source),destination=observe(root,step.destination);
        if(source===null&&destination===step.directoryIdentity&&destination!==null)return 'completed';
        if(destination===null&&source===step.directoryIdentity&&source!==null)return 'not_moved';
        return 'ambiguous';
    }catch{return 'ambiguous';}
}
function stepAt(e:S3V4Evidence,index:number):S3V4Step{const step=e.steps.find(s=>s.index===index);assert.ok(step,'v4_unknown_step');return step;}
export function markS3V4Attempt(root:string,lease:S3RecordingManagementLease,revision:string,index:number,assertAdmission:()=>void):Available{
    const row=current(root,lease,revision),e=row.evidence,step=stepAt(e,index);assert.ok(step.directoryIdentity!==null,'v4_missing_source_identity');
    assert.ok([...e.attempts.keys()].every(previous=>previous<index),'v4_attempt_order_or_retry');
    // The higher-level operation checks actual catalog collisions, source
    // hashes and Archive admission. Repeat the cheap physical location check.
    const guard=()=>{assertAdmission();assertRoot(root,e);assert.equal(observe(root,step.source),step.directoryIdentity,'v4_source_changed');
        const target=relativeLocation(root,step.destination);if(target.parent!==root)assert.ok(exists(root,'Archive'),'v4_archive_missing');
        directory(target.parent);assert.equal(observe(root,step.destination),null,'v4_destination_exists');};
    return append(root,lease,row,s3V4AttemptName(index),{...s3V4Header(lease.operationId,e.intent.kind),phase:'attempt',
        intentSha256:hash(e.records.get('intent.json')!),step:index,directoryIdentity:step.directoryIdentity},guard);
}
export function settleS3V4Move(root:string,lease:S3RecordingManagementLease,revision:string,index:number,outcome:'completed'|'not_moved',assertOutcome:()=>void):Available{
    const row=current(root,lease,revision),e=row.evidence,step=stepAt(e,index),attempt=e.records.get(s3V4AttemptName(index));
    assert.ok(attempt,'v4_attempt_missing');
    // The publication settlement is the gate for every archive attempt. Its
    // proof must include independent composite admission at the final location.
    const guard=()=>{assertOutcome();assert.equal(classifyS3V4Move(root,e,step),outcome,'v4_move_outcome_unverified');};
    return append(root,lease,row,s3V4SettlementName(index),{...s3V4Header(lease.operationId,e.intent.kind),phase:'move_settlement',
        intentSha256:hash(e.records.get('intent.json')!),step:index,attemptSha256:hash(attempt),outcome},guard);
}
function assertTerminalLocation(root:string,e:S3V4Evidence):void{
    assertRoot(root,e);assert.ok(!exists(root,s3V4StageName(e.intent.operationId)),'v4_unpublished_stage_retained');
    for(const step of e.steps){const settlement=e.settlements.get(step.index);if(!settlement)continue;
        // A verified failed publication can discard its own stage before
        // terminal settlement. Other moves still require exact locations.
        if(step.kind==='publish'&&settlement.outcome==='not_moved'){
            assert.equal(observe(root,step.destination),null,'v4_publication_destination_changed');continue;
        }
        assert.equal(classifyS3V4Move(root,e,step),settlement.outcome,'v4_terminal_location_changed');
    }
}
export function settleS3V4Journal(root:string,lease:S3RecordingManagementLease,revision:string,assertOutcome:()=>void):Available{
    const row=current(root,lease,revision),e=row.evidence;
    return append(root,lease,row,S3_V4_TERMINAL,s3V4TerminalRecord(e),()=>{assertOutcome();assertTerminalLocation(root,e);});
}
// Normal and explicit cleanup-only recovery use the same primitive. Lease
// release must already have succeeded, and the caller must still own/drain
// the application. An absent lease is NEVER a substitute for terminal evidence.
export function cleanupS3V4JournalAfterRelease(root:string,id:string,revision:string,assertExclusive:()=>void,assertOutcome:()=>void):void{
    assert.ok(path.isAbsolute(root)&&isS3V4Id(id),'v4_invalid_cleanup_selector');root=path.resolve(root);
    const row=readS3V4Journal(root,id);assert.ok(row.status==='available'&&row.revision===revision&&row.evidence.terminal,'v4_terminal_evidence_required');
    const e=row.evidence,p=parent(root),d=operation(root,id),pi=directory(p),di=directory(d),terminal=encode(e.terminal);
    const guard=()=>{assertExclusive();assertRoot(root,e);assert.ok(!exists(root,S3_MANAGEMENT_LOCK_FILENAME),'v4_lease_still_present');
        assert.equal(directory(p),pi);assert.equal(directory(d),di);assert.deepEqual(names(p,ROOT_LIMIT),[id],'v4_other_journal_evidence');};
    guard();assertOutcome();assertTerminalLocation(root,e);guard();
    // Check exact bytes of every survivor before deleting any. Preserve the
    // terminal file until all nonterminal evidence has been removed.
    const remaining=new Set(row.present);
    for(const n of row.present){const expected=n===S3_V4_TERMINAL?terminal:e.records.get(n);assert.ok(expected&&read(path.join(d,n),S3_V4_RECORD_MAX_BYTES).bytes.equals(expected),'v4_cleanup_record_changed');}
    for(const n of row.present.filter(n=>n!==S3_V4_TERMINAL)){
        guard();assert.deepEqual(names(d,S3_V4_MAX_RECORDS),[...remaining].sort(),'v4_cleanup_membership_changed');
        const file=path.join(d,n),expected=e.records.get(n)!;assert.ok(read(file,S3_V4_RECORD_MAX_BYTES).bytes.equals(expected),'v4_cleanup_record_changed');
        fs.unlinkSync(file);remaining.delete(n);
    }
    guard();assert.deepEqual(names(d,S3_V4_MAX_RECORDS),[S3_V4_TERMINAL]);
    assert.ok(read(path.join(d,S3_V4_TERMINAL),S3_V4_RECORD_MAX_BYTES).bytes.equals(terminal),'v4_terminal_changed');
    assertTerminalLocation(root,e);guard();fs.unlinkSync(path.join(d,S3_V4_TERMINAL));
    // If interrupted in this last empty-directory removal window, there is
    // no longer identified terminal evidence: leave it unresolved rather
    // than guessing that an unidentified empty journal is safe to delete.
    assert.equal(names(d,S3_V4_MAX_RECORDS).length,0);fs.rmdirSync(d);assert.equal(names(p,ROOT_LIMIT).length,0);fs.rmdirSync(p);
    assert.ok(!exists(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),'v4_cleanup_uncertain');assertExclusive();
}
