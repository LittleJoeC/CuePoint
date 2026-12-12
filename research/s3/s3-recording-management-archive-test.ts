import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash,randomUUID } from 'node:crypto';
import { acquireS3RecordingManagementLease,S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import { readS3ManagementJournal,prepareS3RenameJournal,markS3RenameAttempt,settleS3RenameJournal,
    readS3ArchivedManagementJournal,archiveS3SettledManagementJournal,cleanupS3ArchivedManagementJournal,
    S3_MANAGEMENT_JOURNAL_DIRECTORY,S3_MANAGEMENT_HISTORY_DIRECTORY } from './s3-recording-management-journal';
import type { S3RecordingSessionIdentity } from './s3-recording-session-identity';
import { readS3PortableRepairHistory } from './s3-portable-repair-history';
const digest=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const NAME='StageS3-2001-02-03T04-05-06-007Z-ab0001',DEST='Saturday Night Mix';
const DATA=Buffer.from('original telemetry evidence\n');
function test():void{
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7d3a-archive-')),root=fs.realpathSync(temp);
    const source=path.join(root,NAME),dest=path.join(root,DEST),lock=path.join(root,S3_MANAGEMENT_LOCK_FILENAME);
    const parent=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY);
    const identity:S3RecordingSessionIdentity={format:'StageS3-recording-session',version:1,sessionId:randomUUID(),createdUtc:'2026-11-30T20:00:00.000Z',
        telemetry:{filename:NAME+'.jsonl',bytes:DATA.length,sha256:digest(DATA)}};
    const manifest=Buffer.from(JSON.stringify(identity,null,2)+'\n');
    const assertOriginal=(folder:string)=>{
        assert.deepEqual(fs.readFileSync(path.join(folder,identity.telemetry.filename)),DATA);
        assert.deepEqual(fs.readFileSync(path.join(folder,'session.json')),manifest);
        assert.equal(fs.readFileSync(path.join(folder,'Mix.flac'),'utf8'),'audio evidence');
        assert.equal(fs.readFileSync(path.join(folder,'sync.json'),'utf8'),'calibration evidence');
    };
    let quiet=true;
    const acquire=()=>acquireS3RecordingManagementLease(root,()=>assert.ok(quiet,'owner_not_quiescent'));
    try{
        fs.mkdirSync(source);fs.writeFileSync(path.join(source,identity.telemetry.filename),DATA);
        fs.writeFileSync(path.join(source,'session.json'),manifest);fs.writeFileSync(path.join(source,'Mix.flac'),'audio evidence');
        fs.writeFileSync(path.join(source,'sync.json'),'calibration evidence');
        const lease=acquire(),id=lease.operationId;
        const p=prepareS3RenameJournal(root,lease,NAME,DEST,identity,digest(DATA));
        assert.throws(()=>archiveS3SettledManagementJournal(root,lease,p.revision,()=>{}),/journal_not_settled/);
        const a=markS3RenameAttempt(root,lease,p.revision);
        assert.throws(()=>archiveS3SettledManagementJournal(root,lease,a.revision,()=>{}),/journal_not_settled/);
        fs.renameSync(source,dest); // test-only; actual protected rename is R7D3B
        const proof=()=>{assert.ok(!fs.existsSync(source));assertOriginal(dest);};
        const settled=settleS3RenameJournal(root,lease,a.revision,'completed',proof);
        const op=path.join(parent,id),history=path.join(dest,S3_MANAGEMENT_HISTORY_DIRECTORY),archive=path.join(history,id);
        const files=fs.readdirSync(op).sort(),bytes=new Map(files.map(n=>[n,fs.readFileSync(path.join(op,n))]));
        const archiveNow=()=>archiveS3SettledManagementJournal(root,lease,settled.revision,proof);
        const cleanup=()=>cleanupS3ArchivedManagementJournal(root,lease,DEST,settled.contentSha256,proof);
        assert.throws(cleanup,/archive_not_verified/);
        assert.throws(()=>archiveS3SettledManagementJournal(root,lease,settled.revision,()=>{throw Error('proof_failed');}),/proof_failed/);
        assert.ok(!fs.existsSync(history));
        fs.writeFileSync(history,'unrelated file');assert.throws(archiveNow);assert.equal(fs.readFileSync(history,'utf8'),'unrelated file');
        fs.unlinkSync(history);fs.mkdirSync(history);fs.mkdirSync(archive);
        fs.writeFileSync(path.join(archive,'intent.json'),'conflict');assert.throws(archiveNow,/history_content_conflict|JSON|Unexpected token/);
        assert.equal(fs.readFileSync(path.join(archive,'intent.json'),'utf8'),'conflict');
        assert.equal(readS3ManagementJournal(root,id).status,'settled');assert.ok(fs.existsSync(lock));
        fs.unlinkSync(path.join(archive,'intent.json')); // synthetic fixture correction only
        fs.writeFileSync(path.join(archive,'intent.json'),bytes.get('intent.json')!);
        assert.equal(readS3ArchivedManagementJournal(dest,id).status,'refused');
        assert.throws(()=>archiveS3SettledManagementJournal(root,lease,settled.revision,()=>{
            proof();if(fs.existsSync(path.join(archive,'attempt.json')))throw Error('injected_archive_interruption');
        }),/injected_archive_interruption/);
        assert.ok(fs.existsSync(path.join(archive,'attempt.json')));assert.ok(!fs.existsSync(path.join(archive,'settlement.json')));
        assert.equal(readS3ManagementJournal(root,id).status,'settled');assert.ok(fs.existsSync(lock));
        for(const [n,b] of bytes)assert.deepEqual(fs.readFileSync(path.join(op,n)),b);
        const archived=archiveNow();assert.equal(archived.contentSha256,settled.contentSha256);
        assert.notEqual(archived.revision,settled.revision);assert.equal(archiveNow().revision,archived.revision);
        for(const [n,b] of bytes){assert.deepEqual(fs.readFileSync(path.join(archive,n)),b);assert.deepEqual(fs.readFileSync(path.join(op,n)),b);}
        console.log('R7D3A archive admission, failure preservation, conflicting and matching partial entries, exact-byte idempotence: PASS');

        // Interrupt the real cleanup primitive after its first verified removal.
        assert.throws(()=>cleanupS3ArchivedManagementJournal(root,lease,DEST,settled.contentSha256,()=>{
            proof();if(!fs.existsSync(path.join(op,'settlement.json')))throw Error('injected_cleanup_interruption');
        }),/injected_cleanup_interruption/);
        assert.ok(!fs.existsSync(path.join(op,'settlement.json')));assert.ok(fs.existsSync(lock));
        assert.equal(readS3ArchivedManagementJournal(dest,id).evidence?.contentSha256,settled.contentSha256);
        const foreign=path.join(op,'unknown.txt');fs.writeFileSync(foreign,'foreign');assert.throws(cleanup,/history_unknown_or_conflicting_entry/);
        assert.ok(fs.existsSync(path.join(op,'intent.json'))&&fs.existsSync(path.join(op,'attempt.json')));fs.unlinkSync(foreign);
        const attempt=path.join(op,'attempt.json');fs.writeFileSync(attempt,'{}\n');assert.throws(cleanup,/history_content_conflict/);
        assert.equal(fs.readFileSync(attempt,'utf8'),'{}\n');fs.writeFileSync(attempt,bytes.get('attempt.json')!);
        assert.throws(()=>cleanupS3ArchivedManagementJournal(root,lease,DEST,'0'.repeat(64),proof),/archive_not_verified/);
        const savedSettlement=path.join(archive,'settlement.json');fs.writeFileSync(savedSettlement,'{}\n');assert.throws(cleanup,/archive_not_verified/);
        assert.ok(fs.existsSync(path.join(op,'intent.json')));fs.writeFileSync(savedSettlement,bytes.get('settlement.json')!);
        cleanup();assert.ok(!fs.existsSync(parent));assert.ok(fs.existsSync(lock));cleanup(); // explicitly reverified idempotence
        lease.release(()=>{proof();assert.equal(readS3ArchivedManagementJournal(dest,id).evidence?.contentSha256,settled.contentSha256);assert.ok(!fs.existsSync(parent));});
        assert.ok(!fs.existsSync(lock));assertOriginal(dest);
        for(const [n,b] of bytes)assert.deepEqual(fs.readFileSync(path.join(archive,n)),b);
        console.log('R7D3A interrupted cleanup, foreign/corrupt temporary refusal, archive corruption refusal and verified cleanup: PASS');

        const portable=path.join(root,'Portable Copy');fs.cpSync(dest,portable,{recursive:true,errorOnExist:true,force:false});
        const copy=readS3ArchivedManagementJournal(portable,id);assert.equal(copy.status,'settled');
        assert.equal(copy.evidence?.contentSha256,settled.contentSha256);assert.notEqual(copy.evidence?.revision,archived.revision);
        assertOriginal(portable);for(const [n,b] of bytes)assert.deepEqual(fs.readFileSync(path.join(portable,S3_MANAGEMENT_HISTORY_DIRECTORY,id,n)),b);
        const historyView=readS3PortableRepairHistory(portable);
        assert.equal(historyView.status,'available');assert.equal(historyView.entries.length,1);
        assert.deepEqual(historyView.entries[0],{status:'verified',operationId:id,kind:'rename',outcome:'completed',recordedUtc:settled.settlement!.recordedUtc,detail:NAME+' → '+DEST});
        assert.deepEqual(readS3PortableRepairHistory(dest),historyView);
        const broken=path.join(portable,S3_MANAGEMENT_HISTORY_DIRECTORY,randomUUID());fs.mkdirSync(broken);
        fs.writeFileSync(path.join(broken,'intent.json'),'unverified');
        const partial=readS3PortableRepairHistory(portable);assert.equal(partial.status,'partial');
        assert.ok(partial.entries.some(r=>r.status==='unverified'));assert.equal(fs.readFileSync(path.join(broken,'intent.json'),'utf8'),'unverified');
        console.log('R9B read-only portable rename history, independent copy and partial evidence preservation: PASS');
        fs.writeFileSync(path.join(portable,'session.json'),JSON.stringify({...identity,sessionId:randomUUID()}));
        assert.equal(readS3ArchivedManagementJournal(portable,id).status,'refused');
        assert.ok(readS3PortableRepairHistory(portable).entries.every(r=>r.status!=='verified'));
        fs.rmSync(portable,{recursive:true}); // disposable fixture only
        console.log('R7D3A independent portable history, content digest vs filesystem revision and foreign session refusal: PASS');

        const next=acquire(),p2=prepareS3RenameJournal(root,next,DEST,'Cancelled Rename',identity,digest(DATA));
        const s2=settleS3RenameJournal(root,next,p2.revision,'not_attempted',()=>assertOriginal(dest));
        const a2=archiveS3SettledManagementJournal(root,next,s2.revision,()=>assertOriginal(dest));
        assert.equal(a2.attempt,null);assert.equal(a2.settlement?.outcome,'not_attempted');
        const unrelated=path.join(parent,randomUUID());fs.mkdirSync(unrelated);
        cleanupS3ArchivedManagementJournal(root,next,DEST,s2.contentSha256,()=>assertOriginal(dest));
        assert.ok(fs.existsSync(unrelated));assert.ok(!fs.existsSync(path.join(parent,next.operationId)));
        fs.rmdirSync(unrelated);cleanupS3ArchivedManagementJournal(root,next,DEST,s2.contentSha256,()=>assertOriginal(dest));
        next.release(()=>assert.ok(!fs.existsSync(parent)));
        assert.equal(readS3ArchivedManagementJournal(dest,id).evidence?.contentSha256,settled.contentSha256);
        assertOriginal(dest);
        console.log('R7D3A no-attempt settlement, multiple immutable histories and unrelated recovery evidence preservation: PASS');
        const lost=acquire(),p3=prepareS3RenameJournal(root,lost,DEST,'Later Rename',identity,digest(DATA));
        const s3=settleS3RenameJournal(root,lost,p3.revision,'not_attempted',()=>assertOriginal(dest));
        quiet=false;assert.throws(()=>archiveS3SettledManagementJournal(root,lost,s3.revision,()=>{}),/owner_not_quiescent/);quiet=true;
        assert.ok(fs.existsSync(lock));assert.equal(readS3ManagementJournal(root,lost.operationId).status,'settled');
        assert.throws(acquire,/unresolved/);assertOriginal(dest);
        console.log('R7D3A lost lifecycle ownership preserves evidence: PASS');
        console.log('Stage S3-R7D3A portable recording operation history: PASS (hardware NONE)');
    }finally{fs.rmSync(temp,{recursive:true,force:true});}
}
if(require.main===module){try{test();}catch(error){console.error('Stage S3-R7D3A FAILED:',error);process.exitCode=1;}}
