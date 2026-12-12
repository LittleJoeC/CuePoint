import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { encodeS3IdentityOperationRecord as encode,hashS3IdentityOperationRecord as hash,
    encodeS3ProposedIdentityManifest,parseS3IdentityOperationEvidence } from './s3-recording-identity-operation-contract';
import type { S3IdentityEstablishmentOutcome } from './s3-recording-identity-operation-contract';
import type { S3RecordingSessionIdentity } from './s3-recording-session-identity';
import { readS3VersionedManagementJournal,readS3VersionedArchivedManagementJournal } from './s3-recording-operation-journal';
import { readS3ManagementJournal,readS3ArchivedManagementJournal,S3_MANAGEMENT_JOURNAL_DIRECTORY,
    S3_MANAGEMENT_HISTORY_DIRECTORY } from './s3-recording-management-journal';

// Synthetic journal fixtures, not authorized establishment or proof of a
// physical settlement. All mutations below are confined to disposable data.
function test():void{
    const temporary=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7e3a2-')));
    const root=path.join(temporary,'Recordings'),name='StageS3-2001-02-03T04-05-06-007Z-ab0001',folder=path.join(root,name);
    const filename=name+'.jsonl',file=path.join(folder,filename),manifestFile=path.join(folder,'session.json');
    const data=Buffer.from([{kind:'recordingStarted',generation:1,sourceSessionToken:2,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
        {kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'2000000000'}].map(e=>JSON.stringify(e)).join('\n')+'\n');
    const binding={filename,bytes:data.length,sha256:hash(data)};
    function records(outcome:S3IdentityEstablishmentOutcome){
        const id=randomUUID(),proposal:S3RecordingSessionIdentity={format:'StageS3-recording-session',version:1,sessionId:randomUUID(),
            createdUtc:'2026-12-02T14:00:00.000Z',telemetry:binding};
        const manifest=encodeS3ProposedIdentityManifest(proposal),h={format:'StageS3-recording-management-journal',version:3,
            operationId:id,recordedUtc:'2026-12-02T14:00:01.000Z',kind:'identity_establishment'};
        const intent=encode({...h,phase:'intent',folderName:name,directoryIdentity:'1:2:3',proposedIdentity:proposal,
            inventorySha256:'a'.repeat(64),inventoryRevision:'b'.repeat(64),assessmentRevision:'c'.repeat(64),
            manifestUtf8:manifest.toString('utf8'),manifestBytes:manifest.length,manifestSha256:hash(manifest)});
        const prepared=new Map([['intent.json',intent]]),attempt=encode({...h,phase:'attempt',intentSha256:hash(intent)});
        const attempted=new Map(prepared).set('attempt.json',attempt),hasAttempt=outcome!=='not_attempted';
        const settled=new Map(hasAttempt?attempted:prepared).set('settlement.json',encode({...h,phase:'settlement',intentSha256:hash(intent),
            attemptSha256:hasAttempt?hash(attempt):null,outcome,establishedSessionId:outcome==='completed'?proposal.sessionId:null}));
        return {id,proposal,manifest,prepared,attempted,settled,evidence:parseS3IdentityOperationEvidence(id,settled)};
    }
    function write(dir:string,entries:ReadonlyMap<string,Buffer>):void{
        fs.mkdirSync(dir,{recursive:true});for(const [n,b] of entries)fs.writeFileSync(path.join(dir,n),b,{flag:'wx'});
    }
    const archived=(id:string,dir=folder)=>readS3VersionedArchivedManagementJournal(dir,id);
    const admitted=(id:string,dir=folder)=>{const r=archived(id,dir);assert.ok(r.status==='available'&&r.version===3,JSON.stringify(r));return r;};
    const history=(id:string)=>path.join(folder,S3_MANAGEMENT_HISTORY_DIRECTORY,id);
    try{
        fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(file,data);
        const failed=records('not_created'),cancelled=records('not_attempted'),success=records('completed');
        const temp=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY,failed.id);
        write(temp,failed.prepared);
        const read=()=>readS3VersionedManagementJournal(root,failed.id);
        let current=read();assert.ok(current.status==='available'&&current.version===3);assert.equal(current.journal.status,'prepared');
        assert.equal(readS3ManagementJournal(root,failed.id).status,'refused');
        fs.writeFileSync(path.join(temp,'attempt.json'),failed.attempted.get('attempt.json')!);
        current=read();assert.ok(current.status==='available'&&current.version===3);assert.equal(current.journal.status,'attempted');
        fs.writeFileSync(path.join(temp,'settlement.json'),failed.settled.get('settlement.json')!);
        current=read();assert.ok(current.status==='available'&&current.version===3);assert.deepEqual(current.journal,failed.evidence);
        const revision=current.revision;
        fs.writeFileSync(path.join(temp,'extra.json'),'foreign');assert.equal(read().status,'refused');fs.unlinkSync(path.join(temp,'extra.json'));
        fs.writeFileSync(path.join(temp,'intent.json'),Buffer.concat([failed.prepared.get('intent.json')!,Buffer.from('\n')]));
        assert.equal(read().status,'refused');fs.writeFileSync(path.join(temp,'intent.json'),failed.prepared.get('intent.json')!);
        current=read();assert.ok(current.status==='available'&&current.version===3);assert.equal(current.journal.contentSha256,failed.evidence.contentSha256);assert.equal(current.revision,revision); // Restoring exact bytes on the same object restores evidence.
        const alias=randomUUID();fs.symlinkSync(temp,path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY,alias),'junction');
        try{assert.equal(readS3VersionedManagementJournal(root,alias).status,'refused');}finally{fs.unlinkSync(path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY,alias));}
        assert.equal(readS3VersionedManagementJournal(root,'../escape').status,'refused');
        assert.equal(readS3VersionedManagementJournal(root,randomUUID()).status,'missing');
        console.log('R7E3A2 V3 root dispatch, phase progression, revision binding, unknown/noncanonical evidence and redirected path refusal: PASS');

        write(history(failed.id),failed.settled);write(history(cancelled.id),cancelled.settled);
        const first=admitted(failed.id);assert.equal(first.journal.settlement?.establishedSessionId,null);
        assert.equal(admitted(cancelled.id).journal.settlement?.outcome,'not_attempted');
        assert.equal(readS3ArchivedManagementJournal(folder,failed.id).status,'refused');
        write(history(success.id),success.prepared);assert.equal(archived(success.id).status,'refused');
        fs.writeFileSync(path.join(history(success.id),'attempt.json'),success.attempted.get('attempt.json')!);
        fs.writeFileSync(path.join(history(success.id),'settlement.json'),success.settled.get('settlement.json')!);
        assert.equal(archived(success.id).status,'refused');
        fs.writeFileSync(manifestFile,failed.manifest);assert.equal(archived(failed.id).status,'refused');
        assert.equal(archived(success.id).status,'refused');fs.writeFileSync(manifestFile,'{partial');assert.equal(archived(failed.id).status,'refused');
        fs.writeFileSync(manifestFile,success.manifest);
        const established=admitted(success.id);assert.equal(established.journal.settlement?.establishedSessionId,success.proposal.sessionId);
        assert.equal(admitted(failed.id).journal.contentSha256,first.journal.contentSha256);assert.notEqual(admitted(failed.id).revision,first.revision);
        assert.equal(admitted(cancelled.id).journal.contentSha256,cancelled.evidence.contentSha256);
        // Completed history is bound to exact original manifest bytes, not
        // merely a semantically equivalent or newly generated manifest.
        fs.writeFileSync(manifestFile,JSON.stringify(success.proposal));assert.equal(archived(success.id).status,'refused');
        fs.writeFileSync(manifestFile,success.manifest);
        fs.writeFileSync(manifestFile,encode({...success.proposal,telemetry:{...binding,sha256:'f'.repeat(64)}}));
        assert.equal(archived(failed.id).status,'refused');fs.writeFileSync(manifestFile,success.manifest);
        console.log('R7E3A2 unsuccessful history before/after later identity, partial or conflicting identity refusal, exact completed manifest: PASS');

        const portable=path.join(temporary,'Renamed portable session');fs.cpSync(folder,portable,{recursive:true});
        assert.equal(admitted(failed.id,portable).journal.contentSha256,first.journal.contentSha256);
        assert.equal(admitted(success.id,portable).journal.contentSha256,established.journal.contentSha256);
        assert.notEqual(admitted(success.id,portable).revision,established.revision);
        const copiedFile=path.join(portable,filename),wrong=Buffer.from(data);wrong[0]^=1;
        fs.writeFileSync(copiedFile,wrong);assert.equal(archived(failed.id,portable).status,'refused');assert.equal(archived(success.id,portable).status,'refused');
        fs.writeFileSync(copiedFile,data.subarray(0,-1));assert.equal(archived(failed.id,portable).status,'refused');
        fs.unlinkSync(copiedFile);assert.equal(archived(failed.id,portable).status,'refused');
        fs.linkSync(file,copiedFile);try{assert.equal(archived(failed.id,portable).status,'refused');}finally{fs.unlinkSync(copiedFile);}
        fs.writeFileSync(copiedFile,data);assert.equal(admitted(success.id,portable).journal.contentSha256,established.journal.contentSha256);
        const copiedArchive=path.join(portable,S3_MANAGEMENT_HISTORY_DIRECTORY,failed.id,'settlement.json');
        fs.unlinkSync(copiedArchive);assert.equal(archived(failed.id,portable).status,'refused');
        assert.deepEqual(fs.readFileSync(file),data);assert.deepEqual(fs.readFileSync(manifestFile),success.manifest);
        for(const op of [failed,cancelled,success])for(const [n,b] of op.settled)assert.deepEqual(fs.readFileSync(path.join(history(op.id),n)),b);
        console.log('R7E3A2 portable digest, original telemetry hash/length/path binding, incomplete archive refusal and original evidence preservation: PASS');
        console.log('Stage S3-R7E3A2 identity journal reader: PASS (hardware NONE)');
    }finally{fs.rmSync(temporary,{recursive:true,force:true});}
}
if(require.main===module){try{test();}catch(error){console.error('Stage S3-R7E3A2 FAILED:',error);process.exitCode=1;}}
