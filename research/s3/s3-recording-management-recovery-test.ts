import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { spawnSync } from 'node:child_process';
import { acquireS3RecordingManagementLease,S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import { establishS3RecordingSessionIdentity } from './s3-recording-session-identity';
import { captureS3RecordingManagementInventory } from './s3-recording-management-inventory';
import { prepareS3RenameJournal,markS3RenameAttempt,settleS3RenameJournal,archiveS3SettledManagementJournal,
    readS3ArchivedManagementJournal,S3_MANAGEMENT_JOURNAL_DIRECTORY,S3_MANAGEMENT_HISTORY_DIRECTORY } from './s3-recording-management-journal';
import { inspectS3InterruptedManagementOperation } from './s3-recording-management-recovery-inspection';
import { recoverS3InterruptedManagementOperation } from './s3-recording-management-recovery';
const NAME='StageS3-2001-02-03T04-05-06-007Z-ab0001',DEST='Saturday Night Mix';
const DATA=Buffer.from([{kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
    {kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'2000000000'}].map(e=>JSON.stringify(e)).join('\n')+'\n');
// Child creates evidence and exits without releasing its lease. All paths are
// generated temporary fixtures; this CLI is a test entry point only.
function interrupted(root:string,phase:string):void{
    const source=path.join(root,NAME),dest=path.join(root,DEST);fs.mkdirSync(source);
    const file=path.join(source,NAME+'.jsonl');fs.writeFileSync(file,DATA);fs.writeFileSync(path.join(source,'Mix.flac'),'original audio');
    const identity=establishS3RecordingSessionIdentity(root,file,()=>{}),inv=captureS3RecordingManagementInventory(root,source,undefined,'identity');
    const lease=acquireS3RecordingManagementLease(root,()=>{});
    const p=prepareS3RenameJournal(root,lease,NAME,DEST,identity,inv.contentSha256);
    if(phase==='prepared')return;
    const a=markS3RenameAttempt(root,lease,p.revision);if(phase==='not_moved')return;
    fs.renameSync(source,dest);if(phase==='attempted')return;
    const e=settleS3RenameJournal(root,lease,a.revision,'completed',()=>{});
    const op=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY,lease.operationId);
    const history=path.join(dest,S3_MANAGEMENT_HISTORY_DIRECTORY,lease.operationId);
    if(phase==='partial'){
        fs.mkdirSync(history,{recursive:true});fs.copyFileSync(path.join(op,'intent.json'),path.join(history,'intent.json'));return;
    }
    archiveS3SettledManagementJournal(root,lease,e.revision,()=>{});
    if(phase==='cleanup')fs.unlinkSync(path.join(op,'settlement.json'));
    if(phase==='archive_only')fs.rmSync(path.dirname(op),{recursive:true}); // test-only simulated interrupted cleanup
}
function test():void{
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7d3c2-')),root=fs.realpathSync(temp);
    function fixture(label:string,phase:string){
        const r=path.join(root,label);fs.mkdirSync(r);
        const child=spawnSync(process.execPath,[__filename,'--fixture',r,phase],{encoding:'utf8',timeout:30000,windowsHide:true});
        assert.equal(child.status,0,child.stderr||String(child.error));
        const inspect=()=>{const report=inspectS3InterruptedManagementOperation(r);if(report.status!=='classified')throw Error(report.reason??'not classified');return report;};
        const report=inspect(),folder=path.join(r,report.folderName),lock=path.join(r,S3_MANAGEMENT_LOCK_FILENAME);
        const journal=path.join(r,S3_MANAGEMENT_JOURNAL_DIRECTORY,report.operationId);
        // Fixture child has exited; test owns the private root exclusively.
        const run=(guard:()=>void=()=>{})=>recoverS3InterruptedManagementOperation(r,report,guard);
        return {r,report,folder,lock,journal,inspect,run};
    }
    try{
        for(const phase of ['prepared','not_moved','attempted','partial','cleanup','archive_only']){
            const f=fixture(phase,phase),before=fs.readFileSync(f.lock);
            assert.throws(()=>f.run(()=>{throw Error('exclusive_owner_unavailable');}),/exclusive_owner_unavailable/);
            assert.deepEqual(fs.readFileSync(f.lock),before);assert.deepEqual(f.inspect(),f.report);
            const result=f.run();assert.equal(result.outcome,f.report.outcome);assert.equal(result.operationId,f.report.operationId);
            assert.equal(readS3ArchivedManagementJournal(f.folder,result.operationId).evidence?.contentSha256,result.historySha256);
            assert.ok(!fs.existsSync(f.lock)&&!fs.existsSync(path.dirname(f.journal)));
            assert.equal(inspectS3InterruptedManagementOperation(f.r).status,'idle');
            assert.deepEqual(fs.readFileSync(path.join(f.folder,NAME+'.jsonl')),DATA);
            assert.equal(fs.readFileSync(path.join(f.folder,'Mix.flac'),'utf8'),'original audio');
            assert.throws(()=>f.run(),/recovery_not_classified/);
        }
        console.log('R7D3C2 exited-owner fixtures: prepared, not moved, completed, partial archive, interrupted cleanup and archive-only recovery: PASS');
        const stale=fixture('stale','attempted');fs.writeFileSync(path.join(stale.folder,'Mix.flac'),'changed audio');
        stale.run();assert.ok(!fs.existsSync(stale.lock));assert.equal(fs.readFileSync(path.join(stale.folder,'Mix.flac'),'utf8'),'changed audio');
        const lost=fixture('lost','attempted');let count=0;
        assert.throws(()=>lost.run(()=>{if(++count>10)throw Error('exclusive_owner_lost');}),/exclusive_owner_lost/);
        assert.ok(fs.existsSync(lost.lock));const fresh=lost.inspect();recoverS3InterruptedManagementOperation(lost.r,fresh,()=>{});
        assert.equal(inspectS3InterruptedManagementOperation(lost.r).status,'idle');
        const interruptedArchive=fixture('interrupt-archive','attempted');
        const archivePath=path.join(interruptedArchive.folder,S3_MANAGEMENT_HISTORY_DIRECTORY,interruptedArchive.report.operationId,'intent.json');
        assert.throws(()=>interruptedArchive.run(()=>{if(fs.existsSync(archivePath))throw Error('exclusive_owner_lost_during_archive');}),/exclusive_owner_lost_during_archive/);
        assert.ok(fs.existsSync(interruptedArchive.lock)&&fs.existsSync(path.join(interruptedArchive.journal,'settlement.json')));
        recoverS3InterruptedManagementOperation(interruptedArchive.r,interruptedArchive.inspect(),()=>{});
        assert.equal(inspectS3InterruptedManagementOperation(interruptedArchive.r).status,'idle');
        const staleReport=fixture('stale-report','attempted');const forged={...staleReport.report,lockRevision:'0'.repeat(64)};
        assert.throws(()=>recoverS3InterruptedManagementOperation(staleReport.r,forged,()=>{}),/inspection_changed/);
        assert.ok(fs.existsSync(staleReport.lock)&&!fs.existsSync(path.join(staleReport.journal,'settlement.json')));
        console.log('R7D3C2 exclusive admission refusal, stale inspection, changed original and interrupted recovery preserve evidence: PASS');
        console.log('Stage S3-R7D3C2 protected recovery execution: PASS (hardware NONE)');
    }finally{fs.rmSync(temp,{recursive:true,force:true});}
}
if(require.main===module){try{
    if(process.argv[2]==='--fixture'){
        assert.equal(process.argv.length,5);const r=path.resolve(process.argv[3]);
        assert.ok(path.basename(path.dirname(r)).startsWith('s3-r7d3c2-')&&fs.readdirSync(r).length===0,'disposable fixture required');
        interrupted(r,process.argv[4]);
    }else{assert.equal(process.argv.length,2);test();}
}catch(error){console.error('Stage S3-R7D3C2 FAILED:',error);process.exitCode=1;}}
