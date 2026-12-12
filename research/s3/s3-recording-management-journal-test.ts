import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash,randomUUID } from 'node:crypto';
import { acquireS3RecordingManagementLease,S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import { readS3ManagementJournal,prepareS3RenameJournal,markS3RenameAttempt,settleS3RenameJournal,
    S3_MANAGEMENT_JOURNAL_DIRECTORY } from './s3-recording-management-journal';
import type { S3RecordingSessionIdentity } from './s3-recording-session-identity';

const digest=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const SOURCE='StageS3-2001-02-03T04-05-06-007Z-ab0001',DEST='Saturday Night – Mix';
const DATA=Buffer.from('original telemetry evidence\n');
function test():void{
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7d2-journal-')),root=fs.realpathSync(temp);
    const src=path.join(root,SOURCE),lock=path.join(root,S3_MANAGEMENT_LOCK_FILENAME),parent=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY);
    const identity:S3RecordingSessionIdentity={format:'StageS3-recording-session',version:1,sessionId:randomUUID(),createdUtc:'2026-11-30T20:00:00.000Z',
        telemetry:{filename:SOURCE+'.jsonl',bytes:DATA.length,sha256:digest(DATA)}};
    const manifest=Buffer.from(JSON.stringify(identity,null,2)+'\n');
    let quiet=true;const guard=()=>assert.ok(quiet,'owner_not_quiescent');
    const acquire=()=>acquireS3RecordingManagementLease(root,guard);
    const read=(id:string)=>readS3ManagementJournal(root,id);
    try{
        fs.mkdirSync(src);fs.writeFileSync(path.join(src,identity.telemetry.filename),DATA);fs.writeFileSync(path.join(src,'session.json'),manifest);
        assert.equal(read(randomUUID()).status,'missing');assert.ok(!fs.existsSync(parent));
        assert.equal(read('../escape').status,'refused');assert.equal(readS3ManagementJournal('relative',randomUUID()).status,'refused');
        const lease=acquire();assert.equal(lease.root,root);
        const other=path.join(root,'other');fs.mkdirSync(other);
        assert.throws(()=>prepareS3RenameJournal(other,lease,SOURCE,DEST,identity,digest(DATA)),/root_mismatch/);
        assert.throws(()=>prepareS3RenameJournal(root,lease,SOURCE,'../outside',identity,digest(DATA)),/invalid_rename_names/);
        assert.throws(()=>prepareS3RenameJournal(root,lease,SOURCE,'other',identity,digest(DATA)),/destination_exists/);
        assert.throws(()=>prepareS3RenameJournal(root,lease,SOURCE,DEST,{...identity,sessionId:randomUUID()},digest(DATA)));
        assert.ok(!fs.existsSync(parent));
        const prepared=prepareS3RenameJournal(root,lease,SOURCE,DEST,identity,digest(DATA)),id=lease.operationId;
        const dir=path.join(parent,id),intentPath=path.join(dir,'intent.json'),attemptPath=path.join(dir,'attempt.json'),settledPath=path.join(dir,'settlement.json');
        const original=fs.readFileSync(intentPath);
        assert.deepEqual(prepared.intent.identity,identity);assert.equal(prepared.intent.inventorySha256,digest(DATA));
        assert.equal(read(id).status,'prepared');assert.equal(prepared.attempt,null);assert.equal(prepared.settlement,null);
        assert.throws(()=>prepareS3RenameJournal(root,lease,SOURCE,DEST,identity,digest(DATA)),/already_exists/);
        assert.throws(()=>settleS3RenameJournal(root,lease,prepared.revision,'completed',()=>{}),/invalid_settlement_transition/);
        assert.throws(()=>markS3RenameAttempt(root,lease,'bad revision'),/revision_changed/);
        const attempted=markS3RenameAttempt(root,lease,prepared.revision);
        assert.equal(attempted.attempt?.intentSha256,digest(original));assert.equal(read(id).status,'attempted');
        const attemptBytes=fs.readFileSync(attemptPath);
        assert.throws(()=>markS3RenameAttempt(root,lease,attempted.revision),/invalid_attempt_transition/);
        assert.throws(()=>settleS3RenameJournal(root,lease,attempted.revision,'not_attempted',()=>{}),/invalid_settlement_transition/);
        assert.throws(()=>settleS3RenameJournal(root,lease,attempted.revision,'not_moved',()=>{throw Error('outcome_uncertain');}),/outcome_uncertain/);
        assert.equal(read(id).status,'attempted');assert.ok(!fs.existsSync(settledPath));assert.ok(fs.existsSync(lock));
        console.log('R7D2 explicit preparation, exclusive attempt marker, revision and uncertain-outcome refusal: PASS');
        // Simulated verified outcome. The journal cannot decide the
        // outcome, which belongs to the R7D3 owner.
        const settled=settleS3RenameJournal(root,lease,attempted.revision,'not_moved',()=>{
            assert.ok(fs.existsSync(src));assert.ok(!fs.existsSync(path.join(root,DEST)));assert.deepEqual(fs.readFileSync(path.join(src,identity.telemetry.filename)),DATA);
        });
        assert.equal(settled.settlement?.outcome,'not_moved');assert.equal(settled.settlement?.attemptSha256,digest(attemptBytes));
        assert.throws(()=>settleS3RenameJournal(root,lease,settled.revision,'not_moved',()=>{}),/already_settled/);
        const settlementBytes=fs.readFileSync(settledPath);lease.release(()=>assert.equal(read(id).status,'settled'));
        assert.equal(read(id).status,'settled');assert.deepEqual(fs.readFileSync(intentPath),original);assert.deepEqual(fs.readFileSync(attemptPath),attemptBytes);
        // Every malformed or changed link refuses; never rewrite the evidence.
        for(const bad of [Buffer.from('{'),Buffer.from(original.toString().replace('"version": 1,','"version": 1,\n  "version": 1,')),Buffer.concat([original,Buffer.from('\n')]),Buffer.alloc(16385,32)]){
            fs.writeFileSync(intentPath,bad);assert.equal(read(id).status,'refused');assert.deepEqual(fs.readFileSync(intentPath),bad);fs.writeFileSync(intentPath,original);
        }
        fs.writeFileSync(attemptPath,attemptBytes.toString().replace(digest(original),'0'.repeat(64)));assert.equal(read(id).status,'refused');fs.writeFileSync(attemptPath,attemptBytes);
        fs.unlinkSync(attemptPath);assert.equal(read(id).status,'refused');fs.writeFileSync(attemptPath,attemptBytes);
        fs.writeFileSync(settledPath,settlementBytes.toString().replace('not_moved','not_attempted'));assert.equal(read(id).status,'refused');fs.writeFileSync(settledPath,settlementBytes);
        fs.writeFileSync(path.join(dir,'extra.txt'),'unknown');assert.equal(read(id).status,'refused');fs.unlinkSync(path.join(dir,'extra.txt'));
        assert.equal(read(id).status,'settled');
        const empty=randomUUID();fs.mkdirSync(path.join(parent,empty));assert.equal(read(empty).status,'refused');
        const link=randomUUID();fs.symlinkSync(dir,path.join(parent,link),'junction');try{assert.equal(read(link).status,'refused');}finally{fs.unlinkSync(path.join(parent,link));}
        console.log('R7D2 immutable history, strict canonical bytes, hash-chain validation and incomplete journal refusal: PASS');
        const cancelled=acquire(),p=prepareS3RenameJournal(root,cancelled,SOURCE,DEST,identity,digest(DATA));
        const c=settleS3RenameJournal(root,cancelled,p.revision,'not_attempted',()=>{});
        assert.equal(c.settlement?.attemptSha256,null);assert.equal(read(cancelled.operationId).status,'settled');cancelled.release(()=>{});
        // Disposable test-only move: the journal stays outside the session.
        // R7D3 will implement actual guarded mutation and reconciliation.
        const moved=acquire(),m=prepareS3RenameJournal(root,moved,SOURCE,DEST,identity,digest(DATA));
        const a=markS3RenameAttempt(root,moved,m.revision),destination=path.join(root,DEST);
        fs.renameSync(src,destination);
        assert.equal(read(moved.operationId).status,'attempted');
        const complete=settleS3RenameJournal(root,moved,a.revision,'completed',()=>{
            assert.ok(!fs.existsSync(src));assert.deepEqual(fs.readFileSync(path.join(destination,'session.json')),manifest);
            assert.deepEqual(fs.readFileSync(path.join(destination,identity.telemetry.filename)),DATA);
        });
        assert.equal(complete.settlement?.outcome,'completed');moved.release(()=>assert.equal(read(moved.operationId).status,'settled'));
        fs.renameSync(destination,src); // fixture reset only
        console.log('R7D2 journal survives test-only outer-folder move and verified completion record: PASS');
        const lost=acquire(),l=prepareS3RenameJournal(root,lost,SOURCE,DEST,identity,digest(DATA));quiet=false;
        assert.throws(()=>markS3RenameAttempt(root,lost,l.revision),/owner_not_quiescent/);quiet=true;
        assert.equal(read(lost.operationId).status,'prepared');assert.ok(fs.existsSync(lock));
        assert.throws(acquire,/unresolved/);
        assert.deepEqual(fs.readFileSync(path.join(src,'session.json')),manifest);assert.deepEqual(fs.readFileSync(path.join(src,identity.telemetry.filename)),DATA);
        console.log('R7D2 no-attempt settlement, lost lifecycle ownership, original evidence and lock preservation: PASS');
        console.log('Stage S3-R7D2 recording management journal: PASS (hardware NONE)');
    }finally{fs.rmSync(temp,{recursive:true,force:true});}
}
if(require.main===module){try{test();}catch(error){console.error('Stage S3-R7D2 FAILED:',error);process.exitCode=1;}}
