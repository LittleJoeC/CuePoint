import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { acquireS3RecordingManagementLease,S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY,S3_MANAGEMENT_HISTORY_DIRECTORY,prepareS3RenameJournal } from './s3-recording-management-journal';
import { captureS3RecordingManagementInventory } from './s3-recording-management-inventory';
import { encodeS3IdentityOperationRecord as encode,hashS3IdentityOperationRecord as hash,encodeS3ProposedIdentityManifest } from './s3-recording-identity-operation-contract';
import type { S3IdentityEstablishmentOutcome } from './s3-recording-identity-operation-contract';
import type { S3RecordingSessionIdentity } from './s3-recording-session-identity';
import { inspectS3InterruptedIdentityEstablishment as inspect,captureS3InterruptedIdentityEstablishment } from './s3-recording-identity-recovery-inspection';

const NAME='StageS3-2001-02-03T04-05-06-007Z-ab0001',FILENAME=NAME+'.jsonl';
const start={kind:'recordingStarted',generation:1,sourceSessionToken:2,format:'StageS1-compatible-telemetry',localElapsedNs:'0'};
const data=Buffer.from([start,{kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'2000000000'}].map(e=>JSON.stringify(e)).join('\n')+'\n');
function test():void{
    const base=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7e3a4a-')));
    // Fixtures construct durable evidence at explicit crash boundaries. No
    // production writer or recovery settlement is being tested in this file.
    function fixture(label:string,attempt=false,created=false,settled?:S3IdentityEstablishmentOutcome,bytes=data,oldHistory=false){
        const root=path.join(base,label),folder=path.join(root,NAME),file=path.join(folder,FILENAME),manifest=path.join(folder,'session.json');
        fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(file,bytes);fs.writeFileSync(path.join(folder,'Mix.flac'),'audio bytes');
        fs.mkdirSync(path.join(folder,'Empty'));
        if(oldHistory){fs.mkdirSync(path.join(folder,S3_MANAGEMENT_HISTORY_DIRECTORY));fs.writeFileSync(path.join(folder,S3_MANAGEMENT_HISTORY_DIRECTORY,'old.txt'),'earlier evidence');}
        const original=captureS3RecordingManagementInventory(root,folder,undefined,'identity'),lease=acquireS3RecordingManagementLease(root,()=>{}),id=lease.operationId;
        const proposal:S3RecordingSessionIdentity={format:'StageS3-recording-session',version:1,sessionId:randomUUID(),createdUtc:'2026-12-01T15:00:00.000Z',
            telemetry:{filename:FILENAME,bytes:bytes.length,sha256:hash(bytes)}};
        const mb=encodeS3ProposedIdentityManifest(proposal),header={format:'StageS3-recording-management-journal',version:3,operationId:id,recordedUtc:'2026-12-01T15:00:01.000Z',kind:'identity_establishment'};
        const intent=encode({...header,phase:'intent',folderName:NAME,directoryIdentity:original.directoryIdentity,proposedIdentity:proposal,
            inventorySha256:original.contentSha256,inventoryRevision:original.revision,assessmentRevision:'a'.repeat(64),manifestUtf8:mb.toString('utf8'),manifestBytes:mb.length,manifestSha256:hash(mb)});
        const ab=encode({...header,phase:'attempt',intentSha256:hash(intent)});
        const sb=settled?encode({...header,phase:'settlement',intentSha256:hash(intent),attemptSha256:attempt?hash(ab):null,outcome:settled,establishedSessionId:settled==='completed'?proposal.sessionId:null}):null;
        const records=new Map<string,Buffer>([['intent.json',intent]]);if(attempt)records.set('attempt.json',ab);if(sb)records.set('settlement.json',sb);
        const parent=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),journal=path.join(parent,id),history=path.join(folder,S3_MANAGEMENT_HISTORY_DIRECTORY),archive=path.join(history,id);
        const write=(dir:string,rs=records)=>{fs.mkdirSync(dir,{recursive:true});for(const [n,b] of rs)fs.writeFileSync(path.join(dir,n),b,{flag:'wx'});};
        write(journal);if(created)fs.writeFileSync(manifest,mb,{flag:'wx'});
        const snapshot=()=>({root:fs.readdirSync(root).sort(),lock:fs.readFileSync(path.join(root,S3_MANAGEMENT_LOCK_FILENAME)),
            inventory:captureS3RecordingManagementInventory(root,folder,undefined,'identity'),temporary:fs.existsSync(journal)?fs.readdirSync(journal).sort().map(n=>[n,fs.readFileSync(path.join(journal,n))]):null});
        return {root,folder,file,manifest,mb,proposal,id,original,lease,records,parent,journal,history,archive,write,snapshot};
    }
    function classified(f:ReturnType<typeof fixture>,outcome:S3IdentityEstablishmentOutcome,phase:string){
        const before=f.snapshot(),r=inspect(f.root);assert.ok(r.status==='classified',JSON.stringify(r));
        assert.equal(r.version,3);assert.equal(r.kind,'identity_establishment');assert.equal(r.operationId,f.id);
        assert.equal(r.proposedSessionId,f.proposal.sessionId);assert.equal(r.establishedSessionId,outcome==='completed'?f.proposal.sessionId:null);
        assert.equal(r.recordingFilename,FILENAME);assert.equal(r.folderName,NAME);assert.equal(r.outcome,outcome);assert.equal(r.phase,phase);
        assert.equal(r.inventorySha256,f.original.contentSha256);assert.deepEqual(inspect(f.root),r);
        const captured=captureS3InterruptedIdentityEstablishment(f.root);assert.deepEqual(captured.inspection,r);assert.deepEqual(captured.inventory,before.inventory);
        assert.deepEqual(f.snapshot(),before);return r;
    }
    function unresolved(f:ReturnType<typeof fixture>){const before=f.snapshot(),r=inspect(f.root);assert.equal(r.status,'unresolved',JSON.stringify(r));
        assert.throws(()=>captureS3InterruptedIdentityEstablishment(f.root),/not_classified/);assert.deepEqual(f.snapshot(),before);}
    try{
        const clean=path.join(base,'clean');fs.mkdirSync(clean);assert.deepEqual(inspect(clean),{status:'idle',reason:null});
        fs.mkdirSync(path.join(clean,S3_MANAGEMENT_JOURNAL_DIRECTORY));assert.equal(inspect(clean).status,'unresolved');
        const prepared=fixture('prepared');classified(prepared,'not_attempted','prepared');
        const attempted=fixture('attempted',true);classified(attempted,'not_created','attempted');
        const completed=fixture('completed',true,true);classified(completed,'completed','attempted');
        const settled=fixture('settled',true,true,'completed');classified(settled,'completed','settled');
        const absent=fixture('absent-settled',true,false,'not_created');classified(absent,'not_created','settled');
        const interrupted=Buffer.from([start,{kind:'connected',generation:1,deviceToken:randomUUID(),bootstrapSnapshot:true,localElapsedNs:'0'},
            {kind:'beatInfo',generation:1,deviceToken:randomUUID(),localElapsedNs:'1000000000'}].map(e=>JSON.stringify(e)).join('\n')+'\n');
        // Same source identity across connected and beat events.
        const rows=interrupted.toString().trim().split('\n').map(s=>JSON.parse(s));rows[2].deviceToken=rows[1].deviceToken;
        classified(fixture('interrupted',true,false,undefined,Buffer.from(rows.map(e=>JSON.stringify(e)).join('\n')+'\n')),'not_created','attempted');
        console.log('R7E3A4A absent, attempted, exact manifest, settled and interrupted telemetry classification: PASS');

        for(const outcome of ['not_attempted','not_created','completed'] as const){
            const f=fixture('archive-'+outcome,outcome!=='not_attempted',outcome==='completed',outcome,data,true);
            f.write(f.archive,new Map([['intent.json',f.records.get('intent.json')!]]));classified(f,outcome,'settled');
            for(const [n,b] of f.records)if(n!=='intent.json')fs.writeFileSync(path.join(f.archive,n),b,{flag:'wx'});
            classified(f,outcome,'archived');fs.unlinkSync(path.join(f.journal,'intent.json'));classified(f,outcome,'archived');
            fs.rmSync(f.parent,{recursive:true});classified(f,outcome,'archived');
            assert.equal(fs.readFileSync(path.join(f.history,'old.txt'),'utf8'),'earlier evidence');
        }
        const empty=fixture('new-parent',true,false,'not_created');fs.mkdirSync(empty.history);classified(empty,'not_created','settled');
        const newHistory=fixture('new-archive',true,true,'completed');newHistory.write(newHistory.archive);classified(newHistory,'completed','archived');
        console.log('R7E3A4A exact partial archive, complete archive priority, interrupted cleanup and prior history preservation: PASS');

        const partial=fixture('partial',true);fs.writeFileSync(partial.manifest,'{"partial":');unresolved(partial);
        const conflict=fixture('conflict',true);fs.writeFileSync(conflict.manifest,encodeS3ProposedIdentityManifest({...conflict.proposal,sessionId:randomUUID()}));unresolved(conflict);
        unresolved(fixture('unattempted-manifest',false,true));unresolved(fixture('false-settlement',true,false,'completed'));
        const changed=fixture('changed',true);fs.appendFileSync(path.join(changed.folder,'Mix.flac'),'changed');classified(changed,'not_created','attempted');
        const tele=fixture('telemetry',true);fs.writeFileSync(tele.file,data.toString().replace('2000000000','3000000000'));unresolved(tele);
        const invalid=fixture('invalid-telemetry',true,false,undefined,Buffer.from('invalid\n'));unresolved(invalid);
        const unclean=fixture('pending',true);fs.writeFileSync(path.join(unclean.folder,'sync.replace.lock'),'pending');unresolved(unclean);
        const wrongArchive=fixture('wrong-archive',true,true,'completed');wrongArchive.write(wrongArchive.archive);fs.writeFileSync(path.join(wrongArchive.archive,'extra.json'),'foreign');unresolved(wrongArchive);
        const prior=fixture('prior-change',true,true,'completed',data,true);prior.write(prior.archive);fs.writeFileSync(path.join(prior.history,'old.txt'),'altered');classified(prior,'completed','archived');
        const unknown=fixture('unknown',true);fs.writeFileSync(path.join(unknown.journal,'unknown.json'),'foreign');unresolved(unknown);
        const noIntent=fixture('missing-intent',true);fs.unlinkSync(path.join(noIntent.journal,'intent.json'));unresolved(noIntent);
        const duplicate=fixture('duplicate',true);for(let i=0;i<205;i++)fs.writeFileSync(path.join(duplicate.root,'StageS3-extra-'+i+'.jsonl'),data);
        fs.writeFileSync(path.join(duplicate.root,FILENAME),data);unresolved(duplicate);
        const proposed=fixture('duplicate-proposal',true);const otherName='StageS3-2001-02-03T04-05-06-007Z-ab0002',other=path.join(proposed.root,otherName);
        fs.mkdirSync(other);fs.writeFileSync(path.join(other,otherName+'.jsonl'),data);fs.writeFileSync(path.join(other,'session.json'),encodeS3ProposedIdentityManifest({...proposed.proposal,telemetry:{...proposed.proposal.telemetry,filename:otherName+'.jsonl'}}));unresolved(proposed);
        const ambiguous=fixture('ambiguous',true,true,'completed');ambiguous.write(ambiguous.archive);
        ambiguous.write(path.join(ambiguous.root,'Foreign',S3_MANAGEMENT_HISTORY_DIRECTORY,ambiguous.id));unresolved(ambiguous);
        const orphan=fixture('orphan',true);fs.mkdirSync(path.join(orphan.folder,'.s3-artwork-stage-'+randomUUID()));unresolved(orphan);
        const cancelled=new AbortController();cancelled.abort();assert.equal(inspect(attempted.root,cancelled.signal).status,'unresolved');
        console.log('R7E3A4A partial/conflicting manifest, false settlement, original tree, strict telemetry, incomplete/foreign journal, uncapped duplicates and cancellation refusal: PASS');

        // V1 dispatch marker only; no V1 operation is classified as identity.
        const old=fixture('v1');fs.rmSync(old.parent,{recursive:true});fs.writeFileSync(old.manifest,old.mb,{flag:'wx'});
        prepareS3RenameJournal(old.root,old.lease,NAME,'Unused destination',old.proposal,captureS3RecordingManagementInventory(old.root,old.folder,undefined,'identity').contentSha256);
        const marker=inspect(old.root);assert.deepEqual(marker,{status:'unresolved',operationId:old.id,reason:'identity_recovery_not_identity_operation'});
        console.log('R7E3A4A V1 operation dispatch isolation: PASS');
        console.log('Stage S3-R7E3A4A interrupted identity recovery inspection: PASS (hardware NONE)');
    }finally{fs.rmSync(base,{recursive:true,force:true});}
}
if(require.main===module){try{test();}catch(error){console.error('Stage S3-R7E3A4A FAILED:',error);process.exitCode=1;}}
