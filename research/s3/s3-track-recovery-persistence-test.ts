import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY } from './s3-recording-management-journal';
import { previewS3TrackRecoveryPersistence, replaceS3TrackRecoveryUnderDashboardLease,
    inspectS3TrackRecoveryReplacement, recoverS3TrackRecoveryReplacement, S3TrackRecoveryCleanRefusal,
    S3_TRACK_RECOVERY_REPLACEMENT_RECORD } from './s3-track-recovery-persistence';
import { s3TrackRecoveryCompanionFilename } from './s3-track-recovery-companion';
import type { S3TrackRecoveryChange } from './s3-track-recovery-companion';

// Actual file operations against disposable synthetic managed recordings.
// A test-only synchronous assertion models the already-held dashboard owner.
// Never run a mutation CLI against an operator recording.
const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cuepoint-track-replacement-')));
const token=randomUUID(),sessionId=randomUUID();
const filename='StageS3-2026-01-01T00-00-00-000Z-abcdef.jsonl',folder=path.join(root,filename.slice(0,-6));
const file=path.join(folder,filename),audio=path.join(folder,'Session.wav'),manifest=path.join(folder,'session.json');
const companion=path.join(folder,s3TrackRecoveryCompanionFilename(filename)),lock=path.join(root,S3_MANAGEMENT_LOCK_FILENAME);
const journal=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),marker=path.join(journal,S3_TRACK_RECOVERY_REPLACEMENT_RECORD);
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const rows:Record<string,unknown>[]=[];
const add=(kind:string,extra:Record<string,unknown>={})=>rows.push({kind,generation:1,localElapsedNs:String(rows.length*1_000_000),...extra});
const state=(deck:number,field:string,raw:unknown)=>add('stateMap',{deviceToken:token,path:`/Engine/Deck${deck}/Track/${field}`,raw});
function load(deck:number,title:string,library:string){
    const relative=`Music/${title}.flac`,networkPath=`net://${token}/${library}/Engine Library/${relative}`;
    state(deck,'TrackNetworkPath',{string:networkPath});state(deck,'TrackName',{string:`/media/fixture/Engine Library/${relative}`});
    state(deck,'SongLoaded',{state:false});state(deck,'SongName',{string:title});state(deck,'ArtistName',{string:'Fixture Artist'});
    state(deck,'SampleRate',{value:44100});state(deck,'SongLoaded',{state:true});
}
const guard=()=>{};
const preview=()=>previewS3TrackRecoveryPersistence(root,filename);
const replace=(p:ReturnType<typeof preview>,change:S3TrackRecoveryChange,owner:()=>void=guard)=>
    replaceS3TrackRecoveryUnderDashboardLease(root,p.context.recordingIdentity,p.revision,change,owner);
const stages=()=>fs.readdirSync(folder).filter(n=>n.startsWith('.s3-track-recovery-'));
const settled=()=>{assert.ok(!fs.existsSync(lock)&&!fs.existsSync(journal));assert.equal(stages().length,0);};
const inspect=()=>{const value=inspectS3TrackRecoveryReplacement(root);assert.ok(value.status==='classified',JSON.stringify(value));return value;};
const refuse=()=>{assert.equal(inspectS3TrackRecoveryReplacement(root).status,'unresolved');};
try{
    fs.mkdirSync(folder);add('recordingStarted',{sourceSessionToken:1});add('connected',{deviceToken:token});load(1,'Alpha','Library A');load(2,'Beta','Library B');add('finished');
    const original=Buffer.from(rows.map(r=>JSON.stringify(r)).join('\n')+'\n'),wav=Buffer.from('independent audio preservation sentinel');
    const id=Buffer.from(JSON.stringify({format:'StageS3-recording-session',version:1,sessionId,createdUtc:'2026-01-01T00:00:00.000Z',telemetry:{filename,bytes:original.length,sha256:sha(original)}},null,2)+'\n');
    fs.writeFileSync(file,original);fs.writeFileSync(audio,wav);fs.writeFileSync(manifest,id);
    const p=preview();assert.equal(p.context.recordingIdentity.sessionId,sessionId);assert.equal(p.context.scan.qualified,2);
    const [a,b]=p.context.scan.findings.map(f=>f.id);assert.deepEqual(p.revision,{revision:0,sha256:null});
    // The intent itself may be durable before any staging begins.
    assert.throws(()=>replace(p,{action:'apply',correctionIds:[a]},()=>{if(fs.existsSync(marker))throw Error('fixture owner lost after intent');}),/fixture owner lost/);
    const prepared=inspect();assert.equal(prepared.outcome,'initial_not_created');assert.equal(prepared.stagePresent,false);
    assert.equal(recoverS3TrackRecoveryReplacement(root,prepared,guard),'initial_not_created');settled();
    // Interruption before initial creation: valid staged bytes must not become
    // published, even if recovery has enough evidence to validate them.
    assert.throws(()=>replace(p,{action:'apply',correctionIds:[a]},()=>{if(stages().length)throw Error('fixture owner lost after staging');}),/fixture owner lost/);
    assert.ok(!fs.existsSync(companion)&&fs.existsSync(lock)&&fs.existsSync(marker));
    const initial=inspect();assert.equal(initial.outcome,'initial_not_created');assert.equal(initial.stagePresent,true);
    assert.throws(()=>recoverS3TrackRecoveryReplacement(root,{...initial,inspectionRevision:'0'.repeat(64)},guard),/inspection_changed/);
    assert.equal(recoverS3TrackRecoveryReplacement(root,initial,guard),'initial_not_created');settled();assert.ok(!fs.existsSync(companion));
    console.log('R10 interrupted initial creation, stale inspection and cleanup without promotion: PASS');

    const first=replace(preview(),{action:'apply',correctionIds:[a]});assert.equal(first.companion.revision,1);settled();
    const oldBytes=fs.readFileSync(companion);assert.equal(sha(oldBytes),first.sha256);
    assert.throws(()=>replace(p,{action:'apply',correctionIds:[b]}),S3TrackRecoveryCleanRefusal);settled();assert.deepEqual(fs.readFileSync(companion),oldBytes);
    assert.throws(()=>replace(preview(),{action:'apply',correctionIds:[b]},()=>{if(stages().length)throw Error('fixture owner lost after staging');}),/fixture owner lost/);
    const old=inspect();assert.equal(old.outcome,'previous_valid');assert.equal(old.stagePresent,true);assert.deepEqual(fs.readFileSync(companion),oldBytes);
    const stage=path.join(folder,stages()[0]),stageBytes=fs.readFileSync(stage);fs.appendFileSync(stage,'\n');refuse();
    assert.throws(()=>recoverS3TrackRecoveryReplacement(root,old,guard));assert.ok(fs.existsSync(lock));fs.writeFileSync(stage,stageBytes);
    assert.equal(recoverS3TrackRecoveryReplacement(root,inspect(),guard),'previous_valid');settled();assert.deepEqual(fs.readFileSync(companion),oldBytes);
    console.log('R10 protected initial application, stale revision, previous revision preservation and corrupt stage refusal: PASS');

    // Simulate loss of owner immediately after the native replacement.
    const before=preview();assert.throws(()=>replace(before,{action:'apply',correctionIds:[b]},()=>{
        if(fs.existsSync(companion)&&sha(fs.readFileSync(companion))!==before.revision.sha256)throw Error('fixture owner lost after replace');
    }),/fixture owner lost/);
    const installed=inspect();assert.equal(installed.outcome,'completed');assert.equal(installed.stagePresent,false);
    const committed=fs.readFileSync(companion);assert.notEqual(sha(committed),first.sha256);
    // Model crash after successful lock release but before journal removal.
    fs.unlinkSync(lock);const terminal=inspect();assert.equal(terminal.lockRevision,null);assert.equal(terminal.outcome,'completed');
    assert.throws(()=>recoverS3TrackRecoveryReplacement(root,installed,guard),/inspection_changed/);
    assert.equal(recoverS3TrackRecoveryReplacement(root,terminal,guard),'completed');settled();assert.deepEqual(fs.readFileSync(companion),committed);
    console.log('R10 completed replacement classification and post-release cleanup-only recovery: PASS');

    const reversePreview=preview();assert.throws(()=>replace(reversePreview,{action:'reverse',correctionIds:[a]},()=>{
        if(fs.existsSync(companion)&&sha(fs.readFileSync(companion))!==reversePreview.revision.sha256)throw Error('fixture owner lost after reverse');
    }),/fixture owner lost/);
    const reverseInstalled=inspect();assert.equal(reverseInstalled.outcome,'completed');assert.ok(reverseInstalled.lockRevision);
    assert.equal(recoverS3TrackRecoveryReplacement(root,reverseInstalled,guard),'completed');settled();
    const reverse=preview().accepted!;assert.equal(reverse.companion.revision,3);
    assert.equal(reverse.companion.corrections.find(c=>c.id===a)?.active,false);
    const restored=replace(preview(),{action:'restore_uncorrected'});assert.equal(restored.companion.revision,4);
    assert.ok(restored.companion.corrections.every(c=>!c.active));assert.equal(restored.companion.history.length,4);settled();
    const final=fs.readFileSync(companion);fs.appendFileSync(companion,'\n');assert.throws(preview);
    assert.throws(()=>replace(before,{action:'reverse',correctionIds:[a]}),S3TrackRecoveryCleanRefusal);settled();
    fs.writeFileSync(companion,final);const originalPreview=preview();fs.appendFileSync(file,'\n');
    assert.throws(()=>replace(originalPreview,{action:'apply',correctionIds:[a]}),S3TrackRecoveryCleanRefusal);settled();fs.writeFileSync(file,original);
    fs.mkdirSync(journal);assert.throws(preview);assert.throws(()=>replace(originalPreview,{action:'apply',correctionIds:[a]}));refuse();fs.rmdirSync(journal);
    fs.writeFileSync(lock,'unidentified lock',{flag:'wx'});assert.throws(()=>replace(originalPreview,{action:'apply',correctionIds:[a]}));refuse();fs.unlinkSync(lock);
    assert.deepEqual(fs.readFileSync(file),original);assert.deepEqual(fs.readFileSync(audio),wav);assert.deepEqual(fs.readFileSync(manifest),id);
    assert.deepEqual(fs.readdirSync(folder).sort(),[filename,path.basename(companion),'Session.wav','session.json'].sort());
    console.log('R10 reversal, restore, invalid companion, changed telemetry, unresolved management evidence and original content preservation: PASS');
    console.log('R10 TRACK RECOVERY PERSISTENCE TESTS PASSED (disposable fixtures only)');
}finally{fs.rmSync(root,{recursive:true,force:true});}
