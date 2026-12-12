import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { inspectS3RecordingRepair } from './s3-recording-repair-assessment';
import type { S3RecordingRepairAssessment } from './s3-recording-repair-assessment';
import { establishS3IdentityUnderManagementLease } from './s3-recording-identity-establishment';
import { establishS3RecordingSessionIdentity,verifyS3RecordingSessionIdentity } from './s3-recording-session-identity';
import type { S3RecordingSessionIdentity } from './s3-recording-session-identity';
import { acquireS3RecordingManagementLease,S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import { S3_MANAGEMENT_HISTORY_DIRECTORY,S3_MANAGEMENT_JOURNAL_DIRECTORY } from './s3-recording-management-journal';
import { captureS3RecordingManagementInventory } from './s3-recording-management-inventory';
import { readS3VersionedManagementJournal,readS3VersionedArchivedManagementJournal } from './s3-recording-operation-journal';
import { encodeS3IdentityOperationRecord as encode,hashS3IdentityOperationRecord as hash,encodeS3ProposedIdentityManifest } from './s3-recording-identity-operation-contract';
import { resolveS3RecordingSession } from './s3-recording-session-resolver';

const NAME='StageS3-2001-02-03T04-05-06-007Z-ab0001',FILENAME=NAME+'.jsonl';
const start={kind:'recordingStarted',generation:1,sourceSessionToken:2,format:'StageS1-compatible-telemetry',localElapsedNs:'0'};
const data=Buffer.from([start,{kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'2000000000'}].map(e=>JSON.stringify(e)).join('\n')+'\n');
function wav():Buffer{
    const frames=88200,b=Buffer.alloc(44+frames*4);
    b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);
    b.writeUInt16LE(1,20);b.writeUInt16LE(2,22);b.writeUInt32LE(44100,24);b.writeUInt32LE(176400,28);
    b.writeUInt16LE(4,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(frames*4,40);return b;
}
type Assessed=Extract<S3RecordingRepairAssessment,{status:'assessed'}>;
async function test():Promise<void>{
    const base=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7e3a3-')));
    function fixture(label:string,bytes=data){
        const root=path.join(base,label),folder=path.join(root,NAME),file=path.join(folder,FILENAME),manifest=path.join(folder,'session.json');
        fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(file,bytes);fs.writeFileSync(path.join(folder,'Mix.wav'),wav());
        fs.mkdirSync(path.join(folder,'Empty'));fs.writeFileSync(path.join(folder,'notes.txt'),'original note');
        const assess=async():Promise<Assessed>=>{const r=await inspectS3RecordingRepair(root,{name:FILENAME});assert.ok(r.status==='assessed',r.status==='refused'?r.reason:undefined);return r;};
        const lock=path.join(root,S3_MANAGEMENT_LOCK_FILENAME),parent=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY);
        return {root,folder,file,manifest,assess,lock,parent};
    }
    async function run(f:ReturnType<typeof fixture>,guard:()=>void=()=>{},assessment?:Assessed){
        const a=assessment??await f.assess(),lease=acquireS3RecordingManagementLease(f.root,guard);
        return establishS3IdentityUnderManagementLease(f.root,lease,a);
    }
    function evidence(f:ReturnType<typeof fixture>){
        const ids=fs.readdirSync(f.parent);assert.equal(ids.length,1);const id=ids[0];
        const r=readS3VersionedManagementJournal(f.root,id);assert.ok(r.status==='available'&&r.version===3,JSON.stringify(r));return r;
    }
    try{
        const ok=fixture('success');
        // Historical unsuccessful operation is a synthetic archive, not a
        // previous live writer. Preserve its exact bytes during establishment.
        const pastId=randomUUID(),proposed:S3RecordingSessionIdentity={format:'StageS3-recording-session',version:1,sessionId:randomUUID(),createdUtc:'2026-12-01T15:00:00.000Z',
            telemetry:{filename:FILENAME,bytes:data.length,sha256:hash(data)}};
        const oldInventory=captureS3RecordingManagementInventory(ok.root,ok.folder,undefined,'identity'),oldManifest=encodeS3ProposedIdentityManifest(proposed);
        const h={format:'StageS3-recording-management-journal',version:3,operationId:pastId,recordedUtc:'2026-12-01T15:00:01.000Z',kind:'identity_establishment'};
        const oldIntent=encode({...h,phase:'intent',folderName:NAME,directoryIdentity:oldInventory.directoryIdentity,proposedIdentity:proposed,
            inventorySha256:oldInventory.contentSha256,inventoryRevision:oldInventory.revision,assessmentRevision:'a'.repeat(64),
            manifestUtf8:oldManifest.toString('utf8'),manifestBytes:oldManifest.length,manifestSha256:hash(oldManifest)});
        const oldSettlement=encode({...h,phase:'settlement',intentSha256:hash(oldIntent),attemptSha256:null,outcome:'not_attempted',establishedSessionId:null});
        const oldPath=path.join(ok.folder,S3_MANAGEMENT_HISTORY_DIRECTORY,pastId);fs.mkdirSync(oldPath,{recursive:true});
        fs.writeFileSync(path.join(oldPath,'intent.json'),oldIntent);fs.writeFileSync(path.join(oldPath,'settlement.json'),oldSettlement);
        const beforeArchive=readS3VersionedArchivedManagementJournal(ok.folder,pastId);assert.ok(beforeArchive.status==='available'&&beforeArchive.version===3);
        const before=captureS3RecordingManagementInventory(ok.root,ok.folder,undefined,'identity');
        let sawAttemptBeforeManifest=false;
        const result=await run(ok,()=>{
            if(fs.existsSync(ok.parent)&&!fs.existsSync(ok.manifest)){
                const children=fs.readdirSync(ok.parent);
                if(children.length===1&&fs.existsSync(path.join(ok.parent,children[0],'attempt.json'))){
                    const read=readS3VersionedManagementJournal(ok.root,children[0]);
                    if(read.status==='available'&&read.version===3&&read.journal.status==='attempted')sawAttemptBeforeManifest=true;
                }
            }
        });
        assert.ok(sawAttemptBeforeManifest);assert.equal(result.journal.status,'settled');assert.equal(result.journal.settlement?.outcome,'completed');
        const manifest=fs.readFileSync(ok.manifest);assert.equal(manifest.toString('utf8'),result.journal.intent.manifestUtf8);
        assert.equal(hash(manifest),result.journal.intent.manifestSha256);assert.equal(result.journal.settlement?.establishedSessionId,result.journal.intent.proposedIdentity.sessionId);
        assert.notEqual(result.journal.intent.proposedIdentity.sessionId,proposed.sessionId);
        assert.deepEqual(verifyS3RecordingSessionIdentity(ok.root,ok.folder),{status:'available',reason:null,identity:result.journal.intent.proposedIdentity});
        assert.deepEqual(result.establishedInventory.entries.filter(e=>e.path!=='session.json'),before.entries);
        assert.deepEqual(evidence(ok).journal,result.journal);assert.ok(fs.existsSync(ok.lock));
        const afterArchive=readS3VersionedArchivedManagementJournal(ok.folder,pastId);assert.ok(afterArchive.status==='available'&&afterArchive.version===3);
        assert.equal(afterArchive.journal.contentSha256,beforeArchive.journal.contentSha256);
        assert.deepEqual(fs.readFileSync(path.join(oldPath,'intent.json')),oldIntent);assert.deepEqual(fs.readFileSync(path.join(oldPath,'settlement.json')),oldSettlement);
        assert.equal(resolveS3RecordingSession(ok.root,{sessionId:result.journal.intent.proposedIdentity.sessionId}).status,'available');
        console.log('R7E3A3 durable intent/attempt before create, exact V1 bytes, original tree, completed settlement and earlier failed history: PASS');

        const device='12345678-1234-4123-8123-123456789def';
        const interrupted=Buffer.from([start,{kind:'connected',generation:1,deviceToken:device,bootstrapSnapshot:true,localElapsedNs:'0'},
            {kind:'beatInfo',generation:1,deviceToken:device,localElapsedNs:'1000000000'}].map(e=>JSON.stringify(e)).join('\n')+'\n');
        const partial=fixture('interrupted',interrupted),pa=await partial.assess();assert.equal(pa.findings.telemetry,'preserve_interrupted');
        const partialResult=await run(partial,()=>{},pa);assert.equal(partialResult.journal.settlement?.outcome,'completed');assert.deepEqual(fs.readFileSync(partial.file),interrupted);
        console.log('R7E3A3 verified interrupted telemetry identity, no finish synthesis: PASS');

        const stale=fixture('stale'),sa=await stale.assess();fs.appendFileSync(path.join(stale.folder,'notes.txt'),'changed');
        const notes=await run(stale,()=>{},sa);assert.equal(notes.journal.settlement?.outcome,'completed');assert.equal(fs.readFileSync(path.join(stale.folder,'notes.txt'),'utf8'),'original notechanged');
        const forged=fixture('forged'),fa=await forged.assess();await assert.rejects(run(forged,()=>{},{...fa,assessmentRevision:'b'.repeat(64)}),/assessment_revision_invalid/);
        assert.ok(!fs.existsSync(forged.parent)&&!fs.existsSync(forged.manifest));
        const duplicate=fixture('duplicate'),da=await duplicate.assess();
        for(let i=0;i<205;i++)fs.writeFileSync(path.join(duplicate.root,'StageS3-extra-'+i+'.jsonl'),data);
        fs.writeFileSync(path.join(duplicate.root,FILENAME),data);
        await assert.rejects(run(duplicate,()=>{},da),/catalog_conflict/);assert.ok(!fs.existsSync(duplicate.parent)&&!fs.existsSync(duplicate.manifest));
        const pending=fixture('pending');fs.writeFileSync(path.join(pending.folder,'sync.replace.lock'),'unresolved');
        await assert.rejects(run(pending),/accepted_legacy_assessment_required/);assert.ok(!fs.existsSync(pending.parent)&&!fs.existsSync(pending.manifest));
        const existing=fixture('existing');const ea=await existing.assess();establishS3RecordingSessionIdentity(existing.root,existing.file,()=>{});
        const existingManifest=fs.readFileSync(existing.manifest);await assert.rejects(run(existing,()=>{},ea),/legacy_grouped_required/);
        assert.deepEqual(fs.readFileSync(existing.manifest),existingManifest);assert.ok(!fs.existsSync(existing.parent));
        const orphan=fixture('orphan'),oa=await orphan.assess();fs.mkdirSync(path.join(orphan.folder,'.s3-artwork-stage-'+randomUUID()));
        await assert.rejects(run(orphan,()=>{},oa),/orphan_stage/);assert.ok(!fs.existsSync(orphan.manifest)&&!fs.existsSync(orphan.parent));
        console.log('R7E3A3 stale/forged evidence, uncapped duplicate, existing identity, pending calibration and orphan-stage refusal: PASS');

        for(const boundary of ['intent.json','attempt.json','session.json','settlement.json']){
            const f=fixture('revoke-'+boundary),a=await f.assess();let revoked=false;
            const guard=()=>{
                const dirs=fs.existsSync(f.parent)?fs.readdirSync(f.parent):[];
                const target=boundary==='session.json'?f.manifest:dirs.length===1?path.join(f.parent,dirs[0],boundary):null;
                if(target&&fs.existsSync(target)){revoked=true;throw Error('fixture_authority_revoked');}
            };
            await assert.rejects(run(f,guard,a),/fixture_authority_revoked/);assert.ok(revoked&&fs.existsSync(f.lock));
            const read=evidence(f);assert.equal(read.journal.status,boundary==='intent.json'?'prepared':boundary==='settlement.json'?'settled':'attempted');
            assert.equal(fs.existsSync(f.manifest),boundary==='session.json'||boundary==='settlement.json');
            if(fs.existsSync(f.manifest))assert.equal(fs.readFileSync(f.manifest,'utf8'),read.journal.intent.manifestUtf8);
            assert.deepEqual(fs.readFileSync(f.file),data);assert.deepEqual(fs.readFileSync(path.join(f.folder,'Mix.wav')),wav());
            assert.equal(fs.readFileSync(path.join(f.folder,'notes.txt'),'utf8'),'original note');
        }
        const uncertain=fixture('partial-manifest'),ua=await uncertain.assess();
        await assert.rejects(run(uncertain,()=>{
            const ids=fs.existsSync(uncertain.parent)?fs.readdirSync(uncertain.parent):[];
            if(ids.length===1&&fs.existsSync(path.join(uncertain.parent,ids[0],'attempt.json'))){
                fs.writeFileSync(uncertain.manifest,'{"partial":',{flag:'wx'});throw Error('fixture_uncertain_identity_write');
            }
        },ua),/fixture_uncertain_identity_write/);
        assert.equal(evidence(uncertain).journal.status,'attempted');assert.equal(fs.readFileSync(uncertain.manifest,'utf8'),'{"partial":');assert.ok(fs.existsSync(uncertain.lock));
        console.log('R7E3A3 authority revocation at intent, attempt, identity and settlement; uncertain partial manifest preserved: PASS');
        console.log('Stage S3-R7E3A3 protected identity creation and settlement: PASS (hardware NONE)');
    }finally{fs.rmSync(base,{recursive:true,force:true});}
}
if(require.main===module)void test().catch(error=>{console.error('Stage S3-R7E3A3 FAILED:',error);process.exitCode=1;});
