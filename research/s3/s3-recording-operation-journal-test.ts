import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseS3ArtworkOperationEvidence,parseS3ArtworkPublicationPlan,encodeS3ArtworkOperationRecord as encode,
    hashS3ArtworkOperationRecord as digest,s3ArtworkPublicationNames,S3_ARTWORK_OPERATION_PLAN_MAX_BYTES } from './s3-recording-artwork-operation-contract';
import { readS3VersionedManagementJournal,readS3VersionedArchivedManagementJournal } from './s3-recording-operation-journal';
import { readS3ManagementJournal,readS3ArchivedManagementJournal,prepareS3RenameJournal,settleS3RenameJournal,
    archiveS3SettledManagementJournal,cleanupS3ArchivedManagementJournal,S3_MANAGEMENT_JOURNAL_DIRECTORY,S3_MANAGEMENT_HISTORY_DIRECTORY } from './s3-recording-management-journal';
import { acquireS3RecordingManagementLease } from './s3-recording-management-lease';
import type { S3RecordingSessionIdentity } from './s3-recording-session-identity';

function test():void{
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7e2b1-')));
    const folderName='StageS3-2001-02-03T04-05-06-007Z-ab0001',folder=path.join(root,folderName);
    const telemetry=Buffer.from('synthetic journal binding only\n'),identity:S3RecordingSessionIdentity={format:'StageS3-recording-session',version:1,
        sessionId:randomUUID(),createdUtc:'2026-12-01T15:00:00.000Z',telemetry:{filename:folderName+'.jsonl',bytes:telemetry.length,sha256:digest(telemetry)}};
    const hash='a'.repeat(64),manifestSha256='b'.repeat(64),imageSha='c'.repeat(64),id=randomUUID(),image='recovered-'+randomUUID()+'-1-'+imageSha+'.jpg';
    const header={format:'StageS3-recording-management-journal',version:2,operationId:id,recordedUtc:'2026-12-01T15:00:01.000Z',kind:'artwork_publication'};
    const plan={format:'StageS3-artwork-publication-plan',version:1,operationId:id,observedTracks:5,capturedPreserved:2,candidateTracks:2,unavailableTracks:1,manifestObservedTracks:3,
        entries:[{name:'manifest.json',bytes:500,sha256:manifestSha256},{name:image,bytes:200,sha256:imageSha}]};
    const pb=encode(plan);
    const intent={...header,phase:'intent',folderName,directoryIdentity:'1:2:3',identity,inventorySha256:hash,inventoryRevision:hash,assessmentRevision:hash,previewRevision:hash,
        metadataSha256:hash,telemetrySha256:identity.telemetry.sha256,settingsRevision:hash,manifestSha256,planSha256:digest(pb),planBytes:pb.length};
    const ib=encode(intent),ih=digest(ib),staged={...header,phase:'staged',intentSha256:ih,planSha256:digest(pb),stageDirectoryIdentity:'1:4:3'},sb=encode(staged);
    const attempt={...header,phase:'attempt',intentSha256:ih,stagedSha256:digest(sb)},ab=encode(attempt);
    const settlement={...header,phase:'settlement',intentSha256:ih,stagedSha256:digest(sb),attemptSha256:digest(ab),outcome:'completed'};
    const prepared=new Map<string,Buffer>([['plan.json',pb],['intent.json',ib]]),stage=new Map(prepared).set('staged.json',sb),attempted=new Map(stage).set('attempt.json',ab),settled=new Map(attempted).set('settlement.json',encode(settlement));
    const parse=(r:ReadonlyMap<string,Buffer>)=>parseS3ArtworkOperationEvidence(id,r);
    const replace=(r:ReadonlyMap<string,Buffer>,name:string,value:unknown)=>new Map(r).set(name,encode(value));
    const write=(dir:string,records:ReadonlyMap<string,Buffer>)=>{fs.mkdirSync(dir,{recursive:true});for(const [n,b] of records)fs.writeFileSync(path.join(dir,n),b,{flag:'wx'});};
    try{
        fs.mkdirSync(folder);fs.writeFileSync(path.join(folder,'session.json'),encode(identity));fs.writeFileSync(path.join(folder,identity.telemetry.filename),telemetry);
        assert.equal(parse(prepared).status,'prepared');assert.equal(parse(stage).status,'staged');assert.equal(parse(attempted).status,'attempted');
        const done=parse(settled);assert.equal(done.status,'settled');assert.equal(done.settlement?.outcome,'completed');
        assert.equal(done.plan.manifestObservedTracks,3);assert.equal(done.plan.capturedPreserved,2);
        assert.deepEqual(s3ArtworkPublicationNames(done.intent),{stage:'.s3-artwork-stage-'+id,destination:folderName+'.recovered-artwork'});
        assert.equal(parse(replace(attempted,'settlement.json',{...settlement,outcome:'not_published'})).settlement?.outcome,'not_published');
        assert.equal(parse(replace(prepared,'settlement.json',{...settlement,stagedSha256:null,attemptSha256:null,outcome:'not_attempted'})).settlement?.outcome,'not_attempted');
        assert.equal(parse(replace(stage,'settlement.json',{...settlement,attemptSha256:null,outcome:'not_attempted'})).status,'settled');
        for(const bad of [new Map(prepared).set('attempt.json',ab),new Map(settled).set('extra.json',ib),new Map(settled).set('plan.json',Buffer.alloc(S3_ARTWORK_OPERATION_PLAN_MAX_BYTES+1)),
            new Map(settled).set('intent.json',Buffer.concat([ib,Buffer.from('\n')])),new Map(settled).set('intent.json',Buffer.from(ib.toString().replace('"version": 2,','"version": 2,\n  "version": 2,'))),
            replace(settled,'intent.json',{...intent,version:1}),replace(settled,'intent.json',{...intent,kind:'rename'}),replace(settled,'intent.json',{...intent,folderName:'../escape'}),
            replace(settled,'intent.json',{...intent,telemetrySha256:hash}),replace(settled,'intent.json',{...intent,planBytes:pb.length+1}),
            replace(settled,'staged.json',{...staged,planSha256:hash}),replace(settled,'attempt.json',{...attempt,stagedSha256:hash}),
            replace(settled,'settlement.json',{...settlement,outcome:'not_attempted'}),replace(prepared,'settlement.json',{...settlement,stagedSha256:null,attemptSha256:null})])assert.throws(()=>parse(bad));
        const noPlan=new Map(settled);noPlan.delete('plan.json');assert.throws(()=>parse(noPlan));
        for(const bad of [{...plan,manifestObservedTracks:5},{...plan,candidateTracks:0},{...plan,entries:[plan.entries[1],plan.entries[0]]},
            {...plan,entries:[plan.entries[0],{...plan.entries[1],name:'../'+image}]},{...plan,entries:[plan.entries[0],{...plan.entries[1],sha256:hash}]},
            {...plan,entries:[plan.entries[0],{...plan.entries[1],bytes:2097153}]},{...plan,entries:[plan.entries[0],plan.entries[1],plan.entries[1]]}])assert.throws(()=>parseS3ArtworkPublicationPlan(encode(bad),id));
        console.log('R7E2B1 V2 canonical records, exact output and coverage budgets, phase ordering and hash-link refusal: PASS');

        // Use real existing V1 writers/readers. The V2 facade must preserve the
        // exact original byte chain and V1 digest, including portable history.
        const lease=acquireS3RecordingManagementLease(root,()=>{}),v1id=lease.operationId;
        const oldPrepared=prepareS3RenameJournal(root,lease,folderName,'Unused destination',identity,hash);
        const old=settleS3RenameJournal(root,lease,oldPrepared.revision,'not_attempted',()=>{});
        const oldDir=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY,v1id);
        const oldBytes=['intent.json','settlement.json'].map(n=>fs.readFileSync(path.join(oldDir,n)));
        assert.equal(old.contentSha256,digest(JSON.stringify([digest(oldBytes[0]),null,digest(oldBytes[1])])));
        const dispatched=readS3VersionedManagementJournal(root,v1id);assert.ok(dispatched.status==='available'&&dispatched.version===1);assert.deepEqual(dispatched.journal,readS3ManagementJournal(root,v1id));
        archiveS3SettledManagementJournal(root,lease,old.revision,()=>{});
        const archived=readS3VersionedArchivedManagementJournal(folder,v1id);assert.ok(archived.status==='available'&&archived.version===1);assert.deepEqual(archived.journal,readS3ArchivedManagementJournal(folder,v1id));
        assert.equal(archived.journal.evidence.contentSha256,old.contentSha256);
        assert.deepEqual(['intent.json','settlement.json'].map(n=>fs.readFileSync(path.join(folder,S3_MANAGEMENT_HISTORY_DIRECTORY,v1id,n))),oldBytes);
        cleanupS3ArchivedManagementJournal(root,lease,folderName,old.contentSha256,()=>{});lease.release(()=>{});
        console.log('R7E2B1 exact V1 rename serialization, digest, archive, dispatcher and cleanup compatibility: PASS');

        // Simulated journal files only. This tests parsing, NOT a real staged
        // artwork tree or successful publication/settlement proof.
        const opDir=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY,id);write(opDir,prepared);
        assert.equal(readS3ManagementJournal(root,id).status,'refused');
        let v2=readS3VersionedManagementJournal(root,id);assert.ok(v2.status==='available'&&v2.version===2);assert.equal(v2.journal.status,'prepared');
        fs.writeFileSync(path.join(opDir,'staged.json'),sb);fs.writeFileSync(path.join(opDir,'attempt.json'),ab);fs.writeFileSync(path.join(opDir,'settlement.json'),encode(settlement));
        v2=readS3VersionedManagementJournal(root,id);assert.ok(v2.status==='available'&&v2.version===2);assert.equal(v2.journal.contentSha256,done.contentSha256);
        const originalRevision=v2.revision;
        const archiveDir=path.join(folder,S3_MANAGEMENT_HISTORY_DIRECTORY,id);write(archiveDir,settled);
        const a=readS3VersionedArchivedManagementJournal(folder,id);assert.ok(a.status==='available'&&a.version===2);assert.equal(a.journal.contentSha256,done.contentSha256);
        const copied=path.join(root,'Portable copy');fs.cpSync(folder,copied,{recursive:true});
        const b=readS3VersionedArchivedManagementJournal(copied,id);assert.ok(b.status==='available'&&b.version===2);assert.equal(b.journal.contentSha256,a.journal.contentSha256);assert.notEqual(b.revision,a.revision);
        const other=path.join(copied,'session.json');fs.writeFileSync(other,encode({...identity,sessionId:randomUUID()}));assert.equal(readS3VersionedArchivedManagementJournal(copied,id).status,'refused');
        const outputPlan=path.join(opDir,'plan.json');fs.writeFileSync(outputPlan,encode({...plan,observedTracks:6}));assert.equal(readS3VersionedManagementJournal(root,id).status,'refused');fs.writeFileSync(outputPlan,pb);
        v2=readS3VersionedManagementJournal(root,id);assert.ok(v2.status==='available'&&v2.version===2);assert.equal(v2.journal.contentSha256,done.contentSha256);assert.equal(v2.revision,originalRevision); // Same object and exact restored canonical bytes.
        fs.writeFileSync(path.join(opDir,'unknown.txt'),'preserve');assert.equal(readS3VersionedManagementJournal(root,id).status,'refused');fs.unlinkSync(path.join(opDir,'unknown.txt'));
        const linked=randomUUID();fs.symlinkSync(opDir,path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY,linked),'junction');try{assert.equal(readS3VersionedManagementJournal(root,linked).status,'refused');}finally{fs.unlinkSync(path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY,linked));}
        assert.equal(readS3VersionedManagementJournal(root,'../escape').status,'refused');assert.equal(readS3VersionedManagementJournal(root,randomUUID()).status,'missing');
        fs.unlinkSync(path.join(archiveDir,'settlement.json'));assert.equal(readS3VersionedArchivedManagementJournal(folder,id).status,'refused');
        for(const [n,bytes] of settled)assert.deepEqual(fs.readFileSync(path.join(opDir,n)),bytes);
        assert.deepEqual(fs.readFileSync(path.join(folder,identity.telemetry.filename)),telemetry);assert.deepEqual(fs.readFileSync(path.join(folder,'session.json')),encode(identity));
        console.log('R7E2B1 V2 root/portable archive read-only dispatch, identity, revision, unknown and incomplete evidence refusal: PASS');
        console.log('Stage S3-R7E2B1 versioned operation journal contracts: PASS (hardware NONE)');
    }finally{fs.rmSync(root,{recursive:true,force:true});}
}
if(require.main===module){try{test();}catch(error){console.error('Stage S3-R7E2B1 FAILED:',error);process.exitCode=1;}}
