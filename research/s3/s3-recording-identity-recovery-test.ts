import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { acquireS3RecordingManagementLease,S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY,S3_MANAGEMENT_HISTORY_DIRECTORY } from './s3-recording-management-journal';
import { captureS3RecordingManagementInventory } from './s3-recording-management-inventory';
import { encodeS3IdentityOperationRecord as encode,hashS3IdentityOperationRecord as hash,encodeS3ProposedIdentityManifest } from './s3-recording-identity-operation-contract';
import type { S3IdentityEstablishmentOutcome } from './s3-recording-identity-operation-contract';
import type { S3RecordingSessionIdentity } from './s3-recording-session-identity';
import { inspectS3InterruptedIdentityEstablishment as inspect } from './s3-recording-identity-recovery-inspection';
import { readS3VersionedArchivedManagementJournal } from './s3-recording-operation-journal';
import { inspectS3RecordingRepair } from './s3-recording-repair-assessment';
import { establishS3IdentityUnderManagementLease } from './s3-recording-identity-establishment';
import { readS3PortableRepairHistory } from './s3-portable-repair-history';
import { finalizeS3IdentityEstablishment as finalize,recoverS3InterruptedIdentityEstablishment as recover } from './s3-recording-identity-recovery';
import type { S3FinalizedIdentityOperation } from './s3-recording-identity-recovery';

const NAME='StageS3-2001-02-03T04-05-06-007Z-ab0001',FILENAME=NAME+'.jsonl';
const data=Buffer.from([{kind:'recordingStarted',generation:1,sourceSessionToken:2,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
    {kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'2000000000'}].map(e=>JSON.stringify(e)).join('\n')+'\n');
async function test():Promise<void>{
    const base=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7e3a4b-')));
    function session(label:string){
        const root=path.join(base,label),folder=path.join(root,NAME),file=path.join(folder,FILENAME),manifest=path.join(folder,'session.json');
        fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(file,data);fs.writeFileSync(path.join(folder,'notes.txt'),'original notes');fs.mkdirSync(path.join(folder,'Empty'));
        const original=captureS3RecordingManagementInventory(root,folder,undefined,'identity');
        const history=path.join(folder,S3_MANAGEMENT_HISTORY_DIRECTORY),parent=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),lock=path.join(root,S3_MANAGEMENT_LOCK_FILENAME);
        return {root,folder,file,manifest,original,history,parent,lock};
    }
    // Disposable fixtures emulate durable crash boundaries, with no live
    // previous owner. Recovery is exercised using the actual adoption code.
    function fixture(label:string,outcome:S3IdentityEstablishmentOutcome,settled=false){
        const f=session(label),lease=acquireS3RecordingManagementLease(f.root,()=>{}),id=lease.operationId;
        const proposed:S3RecordingSessionIdentity={format:'StageS3-recording-session',version:1,sessionId:randomUUID(),createdUtc:'2026-12-01T15:00:00.000Z',
            telemetry:{filename:FILENAME,bytes:data.length,sha256:hash(data)}};
        const mb=encodeS3ProposedIdentityManifest(proposed),header={format:'StageS3-recording-management-journal',version:3,operationId:id,recordedUtc:'2026-12-01T15:00:01.000Z',kind:'identity_establishment'};
        const ib=encode({...header,phase:'intent',folderName:NAME,directoryIdentity:f.original.directoryIdentity,proposedIdentity:proposed,
            inventorySha256:f.original.contentSha256,inventoryRevision:f.original.revision,assessmentRevision:'a'.repeat(64),manifestUtf8:mb.toString('utf8'),manifestBytes:mb.length,manifestSha256:hash(mb)});
        const ab=outcome==='not_attempted'?null:encode({...header,phase:'attempt',intentSha256:hash(ib)});
        const records=new Map<string,Buffer>([['intent.json',ib]]);if(ab)records.set('attempt.json',ab);
        if(settled)records.set('settlement.json',encode({...header,phase:'settlement',intentSha256:hash(ib),attemptSha256:ab?hash(ab):null,
            outcome,establishedSessionId:outcome==='completed'?proposed.sessionId:null}));
        const journal=path.join(f.parent,id),archive=path.join(f.history,id);fs.mkdirSync(journal,{recursive:true});
        for(const [n,b] of records)fs.writeFileSync(path.join(journal,n),b,{flag:'wx'});
        if(outcome==='completed')fs.writeFileSync(f.manifest,mb,{flag:'wx'});
        return {...f,id,proposed,mb,records,journal,archive};
    }
    function classified(f:{root:string}){const r=inspect(f.root);assert.ok(r.status==='classified',JSON.stringify(r));return r;}
    function verify(f:ReturnType<typeof session>,result:S3FinalizedIdentityOperation){
        assert.deepEqual(fs.readdirSync(f.root),[NAME]);assert.deepEqual(inspect(f.root),{status:'idle',reason:null});
        assert.ok(!fs.existsSync(f.lock)&&!fs.existsSync(f.parent));assert.deepEqual(fs.readFileSync(f.file),data);
        const archive=readS3VersionedArchivedManagementJournal(f.folder,result.operationId);
        assert.ok(archive.status==='available'&&archive.version===3,JSON.stringify(archive));
        assert.equal(archive.journal.contentSha256,result.historySha256);assert.equal(archive.journal.settlement?.outcome,result.outcome);
        assert.equal(archive.journal.settlement?.establishedSessionId,result.establishedSessionId);
        assert.equal(archive.journal.intent.proposedIdentity.sessionId,result.proposedSessionId);
        assert.equal(fs.existsSync(f.manifest),result.outcome==='completed');
        assert.deepEqual(captureS3RecordingManagementInventory(f.root,f.folder,undefined,'identity').entries.filter(e=>e.path!=='session.json'&&e.path!==S3_MANAGEMENT_HISTORY_DIRECTORY&&!e.path.startsWith(S3_MANAGEMENT_HISTORY_DIRECTORY+'/')),f.original.entries);
        return archive.journal;
    }
    try{
        for(const outcome of ['not_attempted','not_created','completed'] as const){
            const f=fixture(outcome,outcome),r=classified(f);assert.equal(r.outcome,outcome);let checks=0;
            const result=recover(f.root,r,()=>{checks++;});assert.ok(checks>5);assert.equal(result.outcome,outcome);assert.equal(result.proposedSessionId,f.proposed.sessionId);
            assert.equal(result.establishedSessionId,outcome==='completed'?f.proposed.sessionId:null);verify(f,result);
            if(outcome==='completed')assert.deepEqual(fs.readFileSync(f.manifest),f.mb);
            for(const [n,b] of f.records)assert.deepEqual(fs.readFileSync(path.join(f.archive,n)),b);
        }
        console.log('R7E3A4B explicit recovery settles all outcomes, preserves identity absence/exact bytes and cleans root: PASS');
        const failed=fixture('later-success','not_created'),failedResult=recover(failed.root,classified(failed),()=>{});
        const earlier=verify(failed,failedResult),earlierBytes=fs.readdirSync(failed.archive).map(n=>[n,fs.readFileSync(path.join(failed.archive,n))] as const);
        const assessment=await inspectS3RecordingRepair(failed.root,{name:FILENAME});assert.ok(assessment.status==='assessed',JSON.stringify(assessment));
        const lease=acquireS3RecordingManagementLease(failed.root,()=>{}),settled=establishS3IdentityUnderManagementLease(failed.root,lease,assessment);
        assert.throws(()=>finalize(failed.root,lease,{...settled,revision:'f'.repeat(64)}),/settlement_revision_changed/);
        assert.ok(fs.existsSync(failed.lock)&&fs.existsSync(failed.parent));
        const successful=finalize(failed.root,lease,settled);assert.equal(successful.outcome,'completed');assert.notEqual(successful.establishedSessionId,failed.proposed.sessionId);
        verify(failed,successful);for(const [n,b] of earlierBytes)assert.deepEqual(fs.readFileSync(path.join(failed.archive,n)),b);
        const prior=readS3VersionedArchivedManagementJournal(failed.folder,failed.id);assert.ok(prior.status==='available'&&prior.version===3);assert.deepEqual(prior.journal,earlier);
        const portable=path.join(base,'Portable session');fs.cpSync(failed.folder,portable,{recursive:true});
        for(const r of [failedResult,successful]){const history=readS3VersionedArchivedManagementJournal(portable,r.operationId);
            assert.ok(history.status==='available'&&history.version===3);assert.equal(history.journal.contentSha256,r.historySha256);}
        const historyView=readS3PortableRepairHistory(portable);assert.equal(historyView.status,'available');
        assert.equal(historyView.entries.length,2);
        for(const r of [failedResult,successful])assert.ok(historyView.entries.some(e=>e.status==='verified'&&e.kind==='identity_establishment'&&e.operationId===r.operationId&&e.outcome===r.outcome));
        console.log('R9B portable identity history includes successful and unsuccessful outcomes: PASS');
        assert.throws(()=>lease.verify(),/lease_inactive/);
        console.log('R7E3A4B normal establishment finalization, earlier unsuccessful history and portable archives: PASS');
        for(const point of ['settlement','archive','cleanup','release'] as const){
            const f=fixture('revoke-'+point,'completed'),r=classified(f);let revoked=false;
            assert.throws(()=>recover(f.root,r,()=>{
                const exists=(dir:string,name:string)=>fs.existsSync(path.join(dir,name));
                if(point==='settlement'&&exists(f.journal,'settlement.json')||point==='archive'&&exists(f.archive,'intent.json')||
                    point==='cleanup'&&exists(f.archive,'settlement.json')&&!exists(f.journal,'settlement.json')||
                    point==='release'&&!fs.existsSync(f.parent))revoked=true;
                if(revoked)throw Error('fixture_revoked');
            }),/fixture_revoked/);assert.ok(revoked&&fs.existsSync(f.lock));assert.deepEqual(fs.readFileSync(f.manifest),f.mb);
            const fresh=classified(f);assert.equal(fresh.outcome,'completed');
            if(point==='cleanup'||point==='release')assert.equal(fresh.phase,'archived');
            const result=recover(f.root,fresh,()=>{});verify(f,result);
        }
        console.log('R7E3A4B authorization revocation at settlement, archive, cleanup and release preserves evidence; fresh recovery: PASS');
        const absent=fixture('absent-cleanup','not_created'),ar=classified(absent);
        assert.throws(()=>recover(absent.root,ar,()=>{
            if(fs.existsSync(path.join(absent.archive,'settlement.json'))&&!fs.existsSync(path.join(absent.journal,'settlement.json')))throw Error('fixture_revoked');
        }),/fixture_revoked/);
        assert.ok(!fs.existsSync(absent.manifest)&&fs.existsSync(absent.lock));
        const archived=classified(absent);assert.equal(archived.phase,'archived');assert.equal(archived.establishedSessionId,null);
        verify(absent,recover(absent.root,archived,()=>{}));
        const stale=fixture('stale','not_created'),accepted=classified(stale);
        fs.mkdirSync(stale.history); // Changes inventory; even matching outcome cannot reuse stale report.
        assert.throws(()=>recover(stale.root,accepted,()=>{}),/not_classified|inspection_changed/);
        assert.ok(fs.existsSync(stale.lock)&&!fs.existsSync(stale.manifest)&&!fs.existsSync(path.join(stale.journal,'settlement.json')));
        const denied=fixture('denied','not_attempted'),dr=classified(denied);assert.throws(()=>recover(denied.root,dr,()=>{throw Error('fixture_denied');}),/fixture_denied/);assert.deepEqual(classified(denied),dr);
        const conflict=fixture('conflict','not_created',true);fs.mkdirSync(conflict.archive,{recursive:true});fs.writeFileSync(path.join(conflict.archive,'intent.json'),'conflict');
        assert.equal(inspect(conflict.root).status,'unresolved');assert.ok(fs.existsSync(conflict.lock));
        const partial=fixture('partial','not_created'),pr=classified(partial);fs.writeFileSync(partial.manifest,'{"partial":');
        assert.throws(()=>recover(partial.root,pr,()=>{}),/not_classified/);assert.equal(fs.readFileSync(partial.manifest,'utf8'),'{"partial":');
        const cancelled=fixture('cancelled','not_created'),cr=classified(cancelled),controller=new AbortController();controller.abort();
        assert.throws(()=>recover(cancelled.root,cr,()=>{},controller.signal),/cancelled/);assert.deepEqual(classified(cancelled),cr);
        console.log('R7E3A4B stale inspection, denied authorization, conflicting archive, partial identity and cancellation refusal: PASS');
        const nas=fixture('nas-timestamp-lag','completed'),native=require('node:fs') as {lstatSync:typeof fs.lstatSync},original=native.lstatSync;
        let observations=0;
        native.lstatSync=((file:fs.PathLike,options?:fs.StatOptions)=>{
            const stat=original(file,options);
            if(typeof file==='string'&&(file===nas.root||file.startsWith(nas.root+path.sep))&&stat&&typeof stat.ino==='bigint'){
                const s=stat as fs.BigIntStats;
                // Persistent path/handle disagreement and directory time jumps.
                const delta=BigInt(++observations)*7381000800n;s.mtimeNs-=delta;s.ctimeNs-=delta;
            }
            return stat;
        }) as typeof fs.lstatSync;
        try{const result=recover(nas.root,classified(nas),()=>{});assert.equal(result.outcome,'completed');verify(nas,result);}
        finally{native.lstatSync=original;}
        assert.ok(observations>20);console.log('R7F2 complete V3 recovery and portable history despite persistent NAS path/directory timestamp discrepancies: PASS');
        console.log('Stage S3-R7E3A4B protected identity archival and recovery: PASS (hardware NONE)');
    }finally{fs.rmSync(base,{recursive:true,force:true});}
}
if(require.main===module)void test().catch(error=>{console.error('Stage S3-R7E3A4B FAILED:',error);process.exitCode=1;});
