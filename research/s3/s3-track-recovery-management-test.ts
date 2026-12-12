import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { S3DashboardManagementLifecycle } from './s3-dashboard-management-lifecycle';
import { S3ReplayLifecycleAdmission } from './s3-replay-lifecycle-admission';
import type { S3ExclusiveAccessEvidence } from './s3-dashboard-management-authorization';
import type { S3TrackRecoveryManagementRequest, S3TrackRecoveryReview } from './s3-track-recovery-management';
import { parseS3TrackRecoveryManagementRequest, summarizeS3TrackRecovery } from './s3-track-recovery-management';
import { previewS3TrackRecoveryPersistence, replaceS3TrackRecoveryUnderDashboardLease } from './s3-track-recovery-persistence';
import { s3TrackRecoveryCompanionFilename } from './s3-track-recovery-companion';
import { prepareS3DashboardReplay } from './s3-dashboard-recording-admission';
import { telemetryIdentity } from './s3-recording-sync-contract';
import { inspectS3ReconstructionAudio, StageS3CompositeRecordingReplay } from './s3-composite-recording-replay';
import { reconstructionSegmentPath } from './s3-recording-reconstruction-contract';
import type { S3RecordingReconstructionV1, S3ReconstructionSegmentV1 } from './s3-recording-reconstruction-contract';
import { publishS3Reconstruction } from './s3-reconstruction-publication';

const UTC='2026-01-01T00:00:00.000Z';
function source(root:string,n:number){
    const filename=`StageS3-2026-01-01T00-00-0${n}-000Z-abcdef.jsonl`,dir=path.join(root,filename.slice(0,-6)),file=path.join(dir,filename);
    fs.mkdirSync(dir);const token=randomUUID(),title='Fixture Track '+n,relative=`Music/${title}.flac`,networkPath=`net://${token}/Library/Engine Library/${relative}`;
    const rows:Record<string,unknown>[]=[];
    const add=(kind:string,fields:Record<string,unknown>={})=>rows.push({kind,generation:1,localElapsedNs:String(rows.length*10000000),...fields});
    const state=(field:string,raw:unknown)=>add('stateMap',{deviceToken:token,path:'/Engine/Deck1/Track/'+field,raw});
    add('recordingStarted',{format:'StageS1-compatible-telemetry',sourceSessionToken:1});add('connected',{deviceToken:token});
    state('TrackNetworkPath',{string:networkPath});state('TrackName',{string:'/media/fixture/Engine Library/'+relative});state('SongLoaded',{state:false});
    state('SongName',{string:title});state('ArtistName',{string:'Fixture Artist'});state('SampleRate',{value:44100});state('SongLoaded',{state:true});
    add('finished',{recordsBeforeFinish:rows.length,localElapsedNs:'2000000000'});
    const bytes=Buffer.from(rows.map(r=>JSON.stringify(r)).join('\n')+'\n');fs.writeFileSync(file,bytes);
    const segment:S3ReconstructionSegmentV1={segmentId:randomUUID(),sourceSessionId:null,telemetry:telemetryIdentity(file),calibration:{method:'manual_offset',offsetNs:n===1?'0':'-4000000000',rateCorrectionPpb:0},alignmentAcceptedUtc:UTC,trimStartAudioNs:n===1?'500000000':null,trimEndAudioNs:null};
    return {file,dir,filename,bytes,title,segment,companion:path.join(dir,s3TrackRecoveryCompanionFilename(filename))};
}
function wav():Buffer{
    const frames=8000*8,bytes=frames*2,b=Buffer.alloc(44+bytes);
    b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);
    b.writeUInt32LE(8000,24);b.writeUInt32LE(16000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(bytes,40);return b;
}
async function test(){
    const base=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cuepoint-track-management-'))),root=path.join(base,'Recordings');fs.mkdirSync(root);
    let manager:S3DashboardManagementLifecycle|null=null;
    const guard=()=>{};
    const make=()=>new S3DashboardManagementLifecycle(root,{verify:guard},new S3ReplayLifecycleAdmission(),guard,guard);
    const evidence=(request:S3TrackRecoveryManagementRequest):S3ExclusiveAccessEvidence=>({root,conditionsId:randomUUID(),method:'single_user_authorized',recovery:null,trackRecoveryOperation:{confirmationId:randomUUID(),request}});
    const execute=(request:S3TrackRecoveryManagementRequest)=>{const e=evidence(request);return manager!.execute(request,()=>e,async()=>{});};
    const review=async (filename:string,scope?:NonNullable<S3TrackRecoveryReview['selection']['scope']>)=>{
        const p=await manager!.previewTrackRecovery({filename,...(scope?{scope}:{})});assert.ok(p.status==='ready',JSON.stringify(p));return p;
    };
    const change=(p:S3TrackRecoveryReview,action:'apply'|'reverse'|'restore_uncorrected'):S3TrackRecoveryManagementRequest=>({kind:'change_track_recovery',identity:p.identity,expected:p.revision,change:action==='restore_uncorrected'?{action}:{action,correctionIds:[p.findings[0].id]},...(p.selection.scope?{scope:p.selection.scope}:{})});
    const clean=()=>assert.ok(!fs.readdirSync(root).some(n=>n.startsWith('.s3-')),'unexpected pending root evidence');
    try{
        const a=source(root,1),b=source(root,2),audioFile=path.join(base,'Mix.wav'),audioBytes=wav();fs.writeFileSync(audioFile,audioBytes);
        manager=make();assert.equal((await manager.inspect()).status,'idle');
        const p=await review(a.filename);assert.equal(p.findings.length,1);assert.equal(p.findings[0].status,'qualified');assert.equal(p.timingAuthorized,false);
        const req=change(p,'apply');assert.deepEqual(parseS3TrackRecoveryManagementRequest(req),req);
        assert.throws(()=>parseS3TrackRecoveryManagementRequest({...req,root:'forged'}));
        await assert.rejects(manager.execute(req,()=>({root,conditionsId:randomUUID(),method:'single_user_authorized',recovery:null}),async()=>{}),/confirmation_required/);clean();
        await assert.rejects(execute(req),/fresh_review_required/);clean();
        const fresh=await review(a.filename),applied=await execute(change(fresh,'apply'));assert.ok(applied.kind==='change_track_recovery'&&applied.result.status==='completed');assert.equal(applied.result.revision,1);clean();
        const originalCompanion=fs.readFileSync(a.companion),original=prepareS3DashboardReplay(root,a.filename).replay;original.seekTo(1_000_000_000n);assert.equal(original.snapshot().decks[0].title,a.title);
        assert.deepEqual(summarizeS3TrackRecovery([original.trackRecovery]),{qualified:1,ambiguous:0,insufficient:0,active:1,unavailable:0});
        const old=await review(a.filename);assert.equal(old.history.length,1);await assert.rejects(execute({...change(old,'reverse'),expected:{revision:0,sha256:null}} as S3TrackRecoveryManagementRequest),/review_revision_changed/);clean();
        console.log('R10 private lifecycle review, missing confirmation, consumed review, apply and stale revision refusal: PASS');
        const audio=await inspectS3ReconstructionAudio(audioFile);
        const manifest:S3RecordingReconstructionV1={format:'StageS3-recording-reconstruction',version:1,reconstructionId:randomUUID(),createdUtc:UTC,audio,segments:[a.segment,b.segment]};
        const published=await publishS3Reconstruction({root,sourceRoot:root,destinationName:'Reconstructed Fixture',audioFile,manifest},guard);clean();
        const list=await manager.trackRecoverySegments(manifest.reconstructionId);assert.ok(list.status==='available');assert.equal(list.entries.length,2);
        const first=list.entries[0],second=list.entries[1];assert.ok(first.scope&&second.scope);assert.notEqual(first.scope.segmentId,second.scope.segmentId);
        const composite=await StageS3CompositeRecordingReplay.open(published.directory);composite.seekTo(500_000_000n);assert.equal(composite.snapshot().telemetry?.decks[0].title,a.title);
        const copied=await review(first.filename,first.scope);assert.equal(copied.findings[0].active,true);
        const reversed=await execute(change(copied,'reverse'));assert.ok(reversed.kind==='change_track_recovery'&&reversed.result.status==='completed');assert.equal(reversed.result.active,0);clean();
        assert.deepEqual(fs.readFileSync(a.companion),originalCompanion);
        const secondReview=await review(second.filename,second.scope);assert.equal(secondReview.findings[0].active,false);
        const bApplied=await execute(change(secondReview,'apply'));assert.ok(bApplied.kind==='change_track_recovery'&&bApplied.result.status==='completed');clean();assert.ok(!fs.existsSync(b.companion));
        const reopened=await StageS3CompositeRecordingReplay.open(published.directory);reopened.seekTo(1_000_000_000n);assert.equal(reopened.snapshot().telemetry?.decks[0].title,null);reopened.seekTo(3_000_000_000n);assert.equal(reopened.snapshot().telemetry,null);reopened.seekTo(5_000_000_000n);assert.equal(reopened.snapshot().telemetry?.decks[0].title,b.title);
        const bRestore=await review(second.filename,second.scope);const restored=await execute(change(bRestore,'restore_uncorrected'));assert.ok(restored.kind==='change_track_recovery'&&restored.result.status==='completed'&&restored.result.active===0);clean();
        assert.deepEqual(fs.readFileSync(a.file),a.bytes);assert.deepEqual(fs.readFileSync(b.file),b.bytes);assert.deepEqual(fs.readFileSync(audioFile),audioBytes);
        for(const s of [a,b])assert.deepEqual(fs.readFileSync(reconstructionSegmentPath(published.directory,s.segment)),s.bytes);
        assert.deepEqual(fs.readFileSync(path.join(published.directory,'Mix.wav')),audioBytes);
        console.log('R10 reconstruction scope, trimmed startup state, independent apply/reverse/restore, gap and audio preservation: PASS');
        await manager.beginShutdown();manager=null;
        // Crash-equivalent interruption on a copied segment; the actual root
        // lease and verified replacement intent, not synthetic inspection data,
        // must route to Track Recovery instead of an older journal reader.
        const c=previewS3TrackRecoveryPersistence(root,second.filename,second.scope),target=reconstructionSegmentPath(published.directory,b.segment),targetDir=path.dirname(target);
        assert.throws(()=>replaceS3TrackRecoveryUnderDashboardLease(root,c.context.recordingIdentity,c.revision,{action:'apply',correctionIds:[c.context.scan.findings[0].id]},()=>{if(fs.readdirSync(targetDir).some(n=>n.startsWith('.s3-track-recovery-')))throw Error('fixture interruption');},second.scope),/fixture interruption/);
        manager=make();assert.equal(manager.replayAllowed,false);const inspection=await manager.inspect();assert.ok(inspection.status==='classified'&&'version' in inspection&&inspection.version==='track_recovery_v1');assert.equal(inspection.outcome,'previous_valid');assert.deepEqual(inspection.scope,second.scope);
        const settled=await execute({kind:'recover_track_recovery',inspection});assert.ok(settled.kind==='recover_track_recovery'&&settled.result.outcome==='previous_valid');assert.ok(manager.replayAllowed);clean();
        assert.equal((await review(second.filename,second.scope)).findings[0].active,false);
        console.log('R10 interrupted segment replacement routes through protected cleanup-only recovery: PASS');
    }finally{if(manager)await manager.beginShutdown();fs.rmSync(base,{recursive:true,force:true});}
}
void test().catch(error=>{console.error('R10 TRACK RECOVERY MANAGEMENT FAILED:',error);process.exitCode=1;});
