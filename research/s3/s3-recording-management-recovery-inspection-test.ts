import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { acquireS3RecordingManagementLease,S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import { establishS3RecordingSessionIdentity } from './s3-recording-session-identity';
import { captureS3RecordingManagementInventory } from './s3-recording-management-inventory';
import { prepareS3RenameJournal,markS3RenameAttempt,settleS3RenameJournal,archiveS3SettledManagementJournal,
    cleanupS3ArchivedManagementJournal,S3_MANAGEMENT_JOURNAL_DIRECTORY,S3_MANAGEMENT_HISTORY_DIRECTORY } from './s3-recording-management-journal';
import { inspectS3InterruptedManagementOperation } from './s3-recording-management-recovery-inspection';
const NAME='StageS3-2001-02-03T04-05-06-007Z-ab0001',DEST='Saturday Night Mix';
const DATA=Buffer.from([{kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
    {kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'2000000000'}].map(e=>JSON.stringify(e)).join('\n')+'\n');
function test():void{
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7d3c1-')),root=fs.realpathSync(temp);
    function fixture(label:string){
        const r=path.join(root,label);fs.mkdirSync(r);const s=path.join(r,NAME),d=path.join(r,DEST);fs.mkdirSync(s);
        const file=path.join(s,NAME+'.jsonl');fs.writeFileSync(file,DATA);fs.writeFileSync(path.join(s,'Mix.flac'),'audio evidence');
        const identity=establishS3RecordingSessionIdentity(r,file,()=>{}),inventory=captureS3RecordingManagementInventory(r,s,undefined,'identity');
        assert.equal(inspectS3InterruptedManagementOperation(r).status,'idle');
        const lease=acquireS3RecordingManagementLease(r,()=>{}),inspect=()=>inspectS3InterruptedManagementOperation(r);
        const lock=path.join(r,S3_MANAGEMENT_LOCK_FILENAME),journal=path.join(r,S3_MANAGEMENT_JOURNAL_DIRECTORY,lease.operationId);
        const prepare=()=>prepareS3RenameJournal(r,lease,NAME,DEST,identity,inventory.contentSha256);
        const attempt=()=>markS3RenameAttempt(r,lease,prepare().revision);
        const expect=(phase:string,outcome:string)=>{const v=inspect();if(v.status!=='classified')throw Error(v.reason??'not classified');
            assert.equal(v.phase,phase);assert.equal(v.outcome,outcome);assert.equal(v.inventorySha256,inventory.contentSha256);assert.equal(v.operationId,lease.operationId);return v;};
        return {r,s,d,lease,lock,journal,inspect,prepare,attempt,expect};
    }
    try{
        const p=fixture('prepared');assert.equal(p.inspect().status,'unresolved');p.prepare();p.expect('prepared','not_attempted');
        const before=fixture('before');before.attempt();before.expect('attempted','not_moved');
        const after=fixture('after');const a=after.attempt();fs.renameSync(after.s,after.d);const result=after.expect('attempted','completed');
        assert.deepEqual(after.expect('attempted','completed'),result);assert.ok(fs.existsSync(after.lock));assert.ok(!fs.existsSync(path.join(after.journal,'settlement.json')));
        console.log('R7D3C1 prepared, attempted before/after physical move and repeatable read-only classification: PASS');
        const both=fixture('both');both.attempt();fs.mkdirSync(both.d);assert.equal(both.inspect().status,'unresolved');
        const neither=fixture('neither');neither.attempt();fs.renameSync(neither.s,path.join(neither.r,'elsewhere'));assert.equal(neither.inspect().status,'unresolved');
        const copied=fixture('copied');copied.attempt();fs.cpSync(copied.s,copied.d,{recursive:true});fs.renameSync(copied.s,path.join(temp,'original-copy-control'));assert.equal(copied.inspect().status,'unresolved');
        const changed=fixture('changed');changed.attempt();fs.renameSync(changed.s,changed.d);fs.writeFileSync(path.join(changed.d,'Mix.flac'),'other evidence');changed.expect('attempted','completed');
        const duplicate=fixture('duplicate');duplicate.attempt();fs.cpSync(duplicate.s,path.join(duplicate.r,'Duplicate'),{recursive:true});assert.equal(duplicate.inspect().status,'unresolved');
        const noAttempt=fixture('no-attempt');noAttempt.prepare();fs.renameSync(noAttempt.s,noAttempt.d);assert.equal(noAttempt.inspect().status,'unresolved');
        const badLock=fixture('bad-lock');badLock.prepare();fs.writeFileSync(badLock.lock,'{}');assert.equal(badLock.inspect().status,'unresolved');
        const orphan=fixture('orphan');orphan.prepare();fs.unlinkSync(orphan.lock);assert.equal(orphan.inspect().status,'unresolved');
        console.log('R7D3C1 ambiguous locations, replaced directory, changed contents, duplicate identity, missing attempt and lock refusal: PASS');
        const proof=()=>{assert.ok(!fs.existsSync(after.s));assert.deepEqual(fs.readFileSync(path.join(after.d,NAME+'.jsonl')),DATA);};
        const settlement=settleS3RenameJournal(after.r,after.lease,a.revision,'completed',proof);after.expect('settled','completed');
        const history=path.join(after.d,S3_MANAGEMENT_HISTORY_DIRECTORY),op=path.join(history,after.lease.operationId);
        fs.mkdirSync(history);after.expect('settled','completed');fs.mkdirSync(op);fs.copyFileSync(path.join(after.journal,'intent.json'),path.join(op,'intent.json'));
        after.expect('settled','completed');fs.writeFileSync(path.join(op,'attempt.json'),'foreign');assert.equal(after.inspect().status,'unresolved');fs.unlinkSync(path.join(op,'attempt.json'));
        const archived=archiveS3SettledManagementJournal(after.r,after.lease,settlement.revision,proof);after.expect('archived','completed');
        const duplicateArchive=path.join(after.r,'Unrelated folder',S3_MANAGEMENT_HISTORY_DIRECTORY,after.lease.operationId);
        fs.mkdirSync(path.dirname(duplicateArchive),{recursive:true});fs.cpSync(op,duplicateArchive,{recursive:true});
        assert.equal(after.inspect().status,'unresolved');fs.rmSync(path.join(after.r,'Unrelated folder'),{recursive:true});
        const oldHistory=path.join(history,'Earlier');fs.mkdirSync(oldHistory);fs.writeFileSync(path.join(oldHistory,'intent.json'),'unexpected history');
        after.expect('archived','completed');fs.rmSync(oldHistory,{recursive:true});after.expect('archived','completed');
        const original=fs.readFileSync(path.join(after.journal,'attempt.json'));fs.unlinkSync(path.join(after.journal,'settlement.json'));after.expect('archived','completed');
        fs.writeFileSync(path.join(after.journal,'attempt.json'),'conflict');assert.equal(after.inspect().status,'unresolved');fs.writeFileSync(path.join(after.journal,'attempt.json'),original);
        fs.unlinkSync(path.join(after.journal,'intent.json'));after.expect('archived','completed');
        cleanupS3ArchivedManagementJournal(after.r,after.lease,DEST,archived.contentSha256,proof);after.expect('archived','completed');
        after.lease.release(proof);assert.equal(after.inspect().status,'idle');assert.deepEqual(fs.readFileSync(path.join(after.d,NAME+'.jsonl')),DATA);
        console.log('R7D3C1 settled and partial archives, exact cleanup subsets, conflicting history, archive-only recovery and final idle: PASS');
        const cancelled=fixture('cancelled');const prep=cancelled.prepare();
        settleS3RenameJournal(cancelled.r,cancelled.lease,prep.revision,'not_attempted',()=>{});cancelled.expect('settled','not_attempted');
        const aborted=new AbortController();aborted.abort();assert.equal(inspectS3InterruptedManagementOperation(p.r,aborted.signal).status,'unresolved');
        console.log('Stage S3-R7D3C1 interrupted management operation inspection: PASS (hardware NONE)');
    }finally{fs.rmSync(temp,{recursive:true,force:true});}
}
if(require.main===module){try{assert.equal(process.argv.length,2);test();}catch(e){console.error('Stage S3-R7D3C1 FAILED:',e);process.exitCode=1;}}
