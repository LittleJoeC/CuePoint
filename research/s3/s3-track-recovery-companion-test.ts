import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { admitS3TrackRecoveryCompanion, createS3TrackRecoveryValidationContext,
    prepareS3TrackRecoveryRevision, scanS3TrackRecoveryValidation, s3TrackRecoveryCompanionFilename,
    S3_TRACK_RECOVERY_MAX_BYTES } from './s3-track-recovery-companion';
import type { S3TrackRecoveryChange } from './s3-track-recovery-companion';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'cuepoint-recovery-companion-'));
const file=path.join(root,'StageS3-2026-01-01T00-00-00-000Z-abcdef.jsonl');
const token='11111111-1111-4111-8111-111111111111',sessionId='22222222-2222-4222-8222-222222222222';
const time='2026-01-01T00:00:00.000Z';
const rows:Record<string,unknown>[]=[];
const add=(kind:string,extra:Record<string,unknown>={})=>rows.push({kind,generation:1,localElapsedNs:String(Math.floor(rows.length/3)*1_000_000),...extra});
const state=(deck:number,field:string,raw:unknown)=>add('stateMap',{deviceToken:token,path:`/Engine/Deck${deck}/Track/${field}`,raw});
const load=(deck:number,title:string,library:string,qualified=true)=>{
    const trackPath=`Music/${title}.flac`,networkPath=`net://${token}/${library}/Engine Library/${trackPath}`;
    state(deck,'TrackNetworkPath',{string:networkPath});state(deck,'TrackName',{string:`/media/fixture/Engine Library/${trackPath}`});
    state(deck,'SongLoaded',{state:false});state(deck,'SongName',{string:title});state(deck,'ArtistName',{string:'Fixture Artist'});
    state(deck,'SampleRate',{value:44100});state(deck,'SongLoaded',{state:true});
    if(!qualified)state(deck,'SongName',{string:'Contradiction'});
};
function sha(bytes:Buffer){return createHash('sha256').update(bytes).digest('hex');}
try {
    add('recordingStarted',{sourceSessionToken:7});add('connected',{deviceToken:token});
    load(1,'Alpha','Library A');load(2,'Beta','Library B');load(3,'Gamma','Library A',false);add('finished');
    const original=Buffer.from(rows.map(r=>JSON.stringify(r)).join('\r\n')+'\r\n');fs.writeFileSync(file,original);
    const c=scanS3TrackRecoveryValidation(file,sessionId),q=c.scan.findings.filter(f=>f.status==='qualified');
    assert.equal(q.length,2);const [a,b]=q.map(f=>f.id);const bad=c.scan.findings.find(f=>f.status==='ambiguous')!.id;
    assert.equal(c.recordingIdentity.sha256,sha(original));
    assert.equal(s3TrackRecoveryCompanionFilename(path.basename(file)),path.basename(file).replace('.jsonl','.track-recovery.json'));
    for(const filename of ['../StageS3-test.jsonl','StageS3-test.jsonl\n','C:\\StageS3-test.jsonl','StageS3-'+'x'.repeat(250)+'.jsonl'])assert.throws(()=>s3TrackRecoveryCompanionFilename(filename));
    const initial: {revision:number;sha256:string|null}={revision:0,sha256:null};
    const build=(current:Buffer|null,change:S3TrackRecoveryChange,id=randomUUID())=>{
        const prior=current?admitS3TrackRecoveryCompanion(current,c):null;
        return prepareS3TrackRecoveryRevision(c,current,{revision:prior?.companion.revision??0,sha256:prior?.sha256??null},change,id,time);
    };
    const id1=randomUUID();const first=build(null,{action:'apply',correctionIds:[b,a]},id1);
    const one=admitS3TrackRecoveryCompanion(first,c);assert.equal(one.companion.revision,1);assert.equal(one.sha256,sha(first));
    assert.deepEqual(one.companion.history[0].correctionIds,[a,b].sort());
    assert.ok(one.companion.corrections.every(f=>f.active&&f.accepted&&!f.timingAuthorized));
    assert.ok(Object.isFrozen(one.companion.corrections[0].evidence));
    const second=build(first,{action:'reverse',correctionIds:[a]});const two=admitS3TrackRecoveryCompanion(second,c);
    assert.equal(two.companion.revision,2);assert.deepEqual(two.companion.history[0],one.companion.history[0]);
    assert.equal(two.companion.history[1].previousHistorySha256,one.companion.history[0].historySha256);
    assert.equal(two.companion.corrections.find(f=>f.id===a)?.active,false);
    const third=build(second,{action:'apply',correctionIds:[a]});const fourth=build(third,{action:'restore_uncorrected'});
    const four=admitS3TrackRecoveryCompanion(fourth,c);assert.equal(four.companion.revision,4);
    assert.ok(four.companion.corrections.every(f=>!f.active&&f.accepted));assert.equal(four.companion.history.length,4);
    assert.deepEqual(four.companion.history.slice(0,2),two.companion.history);
    assert.deepEqual(admitS3TrackRecoveryCompanion(first,c),one); // old accepted bytes unchanged
    console.log('R10 V1 selected application, reversal, reapplication, restore uncorrected and retained history: PASS');

    assert.throws(()=>prepareS3TrackRecoveryRevision(c,first,initial,{action:'reverse',correctionIds:[a]},randomUUID(),time),/stale_revision/);
    assert.throws(()=>prepareS3TrackRecoveryRevision(c,first,{revision:1,sha256:'a'.repeat(64)},{action:'reverse',correctionIds:[a]},randomUUID(),time),/stale_revision/);
    assert.throws(()=>build(first,{action:'apply',correctionIds:[a]}),/already_active/);
    assert.throws(()=>build(second,{action:'reverse',correctionIds:[a]}),/not_active/);
    assert.throws(()=>build(fourth,{action:'restore_uncorrected'}),/selection_invalid/);
    assert.throws(()=>build(null,{action:'apply',correctionIds:[bad]}),/candidate_not_qualified/);
    assert.throws(()=>build(null,{action:'apply',correctionIds:[a,a]}),/duplicate_selection/);
    assert.throws(()=>build(first,{action:'reverse',correctionIds:[a]},id1),/duplicate_operation/);
    assert.throws(()=>build(null,{action:'reverse',correctionIds:[a]}),/not_active/);
    console.log('R10 V1 stale revision, ambiguity, duplicate operation and no-op refusal: PASS');

    // Preserve canonical ordering in malicious substitutions so they cannot
    // pass merely by repairing the JSON formatting.
    const mutate=(change:(o:any)=>void)=>{const o=JSON.parse(first.toString());change(o);return Buffer.from(JSON.stringify(o,null,2)+'\n');};
    for(const alteration of [
        (o:any)=>o.corrections[0].evidence[0].startByte++,
        (o:any)=>o.corrections[0].effective.order++,
        (o:any)=>o.corrections[0].title='Forged title',
        (o:any)=>o.corrections[0].active=false,
        (o:any)=>o.corrections[0].timingAuthorized=true,
        (o:any)=>o.corrections[0].accepted=false,
        (o:any)=>o.corrections[0].id='a'.repeat(64),
        (o:any)=>o.corrections.push(o.corrections[0]),
        (o:any)=>o.history[0].historySha256='a'.repeat(64),
        (o:any)=>o.history[0].action='reverse',
        (o:any)=>o.revision=99,
        (o:any)=>o.detectorVersion='unsupported',
        (o:any)=>o.schemaVersion=2,
        (o:any)=>o.recordingIdentity.filename='StageS3-other.jsonl',
        (o:any):void=>{o.recordingIdentity.sessionId=null;},
        (o:any)=>o.recordingIdentity.bytes++,
        (o:any)=>o.recordingIdentity.sha256='a'.repeat(64),
        (o:any)=>o.extra='unexpected'
    ]) assert.throws(()=>admitS3TrackRecoveryCompanion(mutate(alteration),c));
    const duplicate=Buffer.from(first.toString().replace('"schemaVersion": 1','"schemaVersion": 1, "schemaVersion": 1'));
    assert.throws(()=>admitS3TrackRecoveryCompanion(duplicate,c));
    assert.throws(()=>admitS3TrackRecoveryCompanion(Buffer.from(JSON.stringify(JSON.parse(first.toString()))),c));
    assert.throws(()=>admitS3TrackRecoveryCompanion(Buffer.alloc(S3_TRACK_RECOVERY_MAX_BYTES+1),c),/size_limit/);
    assert.throws(()=>admitS3TrackRecoveryCompanion(first,structuredClone(c)),/context_required/);
    assert.throws(()=>createS3TrackRecoveryValidationContext(path.basename(file),sessionId,{...c.scan,status:'limit_exceeded'}));
    console.log('R10 V1 canonical bytes, forged locators, state, timing, schema, history and limits: PASS');

    // Actual bytes are rescanned: matching copied telemetry with the same
    // basename/session ID admits after relocation; changed original refuses.
    const relocated=path.join(root,'Renamed recording');fs.mkdirSync(relocated);
    const copy=path.join(relocated,path.basename(file));fs.copyFileSync(file,copy);
    assert.deepEqual(admitS3TrackRecoveryCompanion(first,scanS3TrackRecoveryValidation(copy,sessionId)),one);
    assert.throws(()=>admitS3TrackRecoveryCompanion(first,scanS3TrackRecoveryValidation(copy,randomUUID())),/recording_changed/);
    fs.appendFileSync(copy,'\r\n');assert.throws(()=>admitS3TrackRecoveryCompanion(first,scanS3TrackRecoveryValidation(copy,sessionId)),/recording_changed/);
    const legacy=scanS3TrackRecoveryValidation(file,null);const legacyBytes=prepareS3TrackRecoveryRevision(legacy,null,initial,{action:'apply',correctionIds:[a]},randomUUID(),time);
    assert.equal(admitS3TrackRecoveryCompanion(legacyBytes,legacy).companion.recordingIdentity.sessionId,null);
    assert.throws(()=>admitS3TrackRecoveryCompanion(legacyBytes,c),/recording_changed/);
    assert.deepEqual(fs.readFileSync(file),original);
    assert.deepEqual(fs.readdirSync(root).sort(),['Renamed recording',path.basename(file)].sort());
    console.log('R10 V1 original bytes, verified identity, relocation and legacy binding: PASS');
    console.log('R10 TRACK RECOVERY COMPANION TESTS PASSED (no production writes)');
} finally {fs.rmSync(root,{recursive:true,force:true});}
