import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { assessS3RepairFindings, inspectS3RecordingRepair } from './s3-recording-repair-assessment';
import type { S3RecordingRepairAssessment } from './s3-recording-repair-assessment';
import type { S3RecordedDisplaySummary } from './s3-offline-recording-display-catalog';
import { establishS3RecordingSessionIdentity } from './s3-recording-session-identity';
import { captureS3RecordingManagementInventory } from './s3-recording-management-inventory';
import { saveS3RecordingSync } from './s3-recording-sync-contract';

function assessed(r:S3RecordingRepairAssessment):Extract<S3RecordingRepairAssessment,{status:'assessed'}>{
    if(r.status==='refused')throw Error(r.reason);return r;
}
function wav():Buffer{
    const frames=88200,b=Buffer.alloc(44+frames*4);
    b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);
    b.writeUInt16LE(1,20);b.writeUInt16LE(2,22);b.writeUInt32LE(44100,24);b.writeUInt32LE(176400,28);
    b.writeUInt16LE(4,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(frames*4,40);return b;
}
async function test():Promise<void>{
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7e1-')));
    const name='StageS3-2001-02-03T04-05-06-007Z-ab0001',filename=name+'.jsonl',dir=path.join(root,name),file=path.join(dir,filename);
    const start={kind:'recordingStarted',generation:1,sourceSessionToken:2,format:'StageS1-compatible-telemetry',localElapsedNs:'0'};
    const end={kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'2000000000'};
    const data=[start,end].map(x=>JSON.stringify(x)).join('\n')+'\n';
    const check=async(choice?:string)=>assessed(await inspectS3RecordingRepair(root,{name:filename},choice));
    try{
        fs.mkdirSync(dir);fs.writeFileSync(file,data);
        let r=await check();assert.equal(r.scope,'legacy_grouped_inventory');assert.equal(r.sessionId,null);
        assert.equal(r.findings.audio,'supply_supported_audio');assert.equal(r.findings.calibration,'uninspected');
        assert.equal(r.mutationAuthorized,false);assert.equal(r.timingAuthorized,false);
        assert.equal(r.inventory?.contentSha256,captureS3RecordingManagementInventory(root,dir).contentSha256);
        assert.equal((await check()).assessmentRevision,r.assessmentRevision);
        fs.writeFileSync(path.join(dir,'Mix.wav'),wav());r=await check();
        assert.equal(r.findings.audio,'validated');assert.equal(r.findings.calibration,'prepare_calibration_preview');
        assert.equal(r.findings.telemetry,'preserve_verified');
        // Policy controls use a synthetic catalog summary, not a claimed
        // physical library or acquired image. Counts are disjoint by contract.
        const summary:S3RecordedDisplaySummary={...r.health.base.companions.summary!,metadataStatus:'available',metadataReason:null,
            metadataVersion:2,libraries:2,tracks:5,artworkStatus:'available',artworkReason:null,savedArtworkTracks:2,
            recoveryStatus:'missing',recoveryReason:'recovery_folder_missing',recoveredArtworkTracks:0,uniqueImages:2,imageBytes:20};
        const classify=(s:S3RecordedDisplaySummary)=>assessS3RepairFindings({...r.health,base:{...r.health.base,companions:{status:'inspected',reason:null,summary:s}}});
        assert.equal(classify(summary).artwork,'review_local_candidates');assert.equal(classify(summary).artworkCoverage?.uncovered,3);
        assert.equal(classify({...summary,recoveryStatus:'available',recoveredArtworkTracks:1}).artwork,'preserve_existing_recovery');
        assert.equal(classify({...summary,recoveryStatus:'available',recoveredArtworkTracks:3}).artwork,'complete_for_metadata');
        assert.equal(classify({...summary,artworkStatus:'refused'}).artwork,'refused');
        assert.equal(classify({...summary,recoveryStatus:'refused'}).artwork,'refused');
        assert.equal(classify({...summary,metadataVersion:1,recoveryStatus:'not_applicable'}).artwork,'missing_or_incomplete');
        assert.throws(()=>classify({...summary,recoveredArtworkTracks:4}),/coverage_inconsistent/);
        fs.writeFileSync(path.join(dir,'Other.wav'),wav());assert.equal((await check()).findings.audio,'choose_audio');
        assert.equal((await check('Mix.wav')).findings.calibration,'prepare_calibration_preview');fs.unlinkSync(path.join(dir,'Other.wav'));
        saveS3RecordingSync(root,file,{method:'manual_offset',offsetNs:'0',rateCorrectionPpb:0});
        r=await check();assert.equal(r.findings.calibration,'preserve_valid');
        const original=fs.readFileSync(path.join(dir,'sync.json'));fs.writeFileSync(path.join(dir,'sync.json'),'{bad');
        assert.equal((await check()).findings.calibration,'refused_preserve');fs.writeFileSync(path.join(dir,'sync.json'),original);
        fs.writeFileSync(path.join(dir,'sync.replace.lock'),'pending');const pending=await check();assert.equal(pending.unresolvedCalibrationOperation,true);assert.equal(pending.findings.calibration,'blocked_pending_operation');
        fs.unlinkSync(path.join(dir,'sync.replace.lock'));
        const identity=establishS3RecordingSessionIdentity(root,file,()=>{});
        const before=captureS3RecordingManagementInventory(root,dir);r=assessed(await inspectS3RecordingRepair(root,{sessionId:identity.sessionId}));
        assert.equal(r.scope,'managed_inventory');assert.equal(r.sessionId,identity.sessionId);assert.equal(r.inventory?.revision,before.revision);
        assert.deepEqual(captureS3RecordingManagementInventory(root,dir),before);
        const note=path.join(dir,'fixture-note.txt');fs.writeFileSync(note,'unchanged');
        let altered=false;const changedDuring=await inspectS3RecordingRepair(root,{sessionId:identity.sessionId},undefined,undefined,undefined,()=>{
            if(!altered){altered=true;fs.writeFileSync(note,'changed during inspection');}
        });
        assert.ok(altered);assert.equal(changedDuring.status,'assessed');fs.unlinkSync(note);
        const changed=Buffer.from(wav());changed[44]=1;fs.writeFileSync(path.join(dir,'Mix.wav'),changed);
        const stale=await check();assert.notEqual(stale.assessmentRevision,r.assessmentRevision);assert.equal(stale.findings.calibration,'refused_preserve');
        console.log('R7E1 repair assessment, disjoint display provenance, calibration refusal and exact inventory binding: PASS');
        const partialName='StageS3-2001-02-03T05-05-06-007Z-ab0002',partialDir=path.join(root,partialName);
        fs.mkdirSync(partialDir);
        const device='12345678-1234-4123-8123-123456789abc';
        const partial=[start,{kind:'connected',generation:1,deviceToken:device,bootstrapSnapshot:true,localElapsedNs:'0'},
            {kind:'beatInfo',generation:1,deviceToken:device,localElapsedNs:'1000000000'}].map(x=>JSON.stringify(x)).join('\n')+'\n';
        const partialFile=path.join(partialDir,partialName+'.jsonl');fs.writeFileSync(partialFile,partial);
        const interrupted=assessed(await inspectS3RecordingRepair(root,{name:partialName+'.jsonl'}));
        assert.equal(interrupted.findings.telemetry,'preserve_interrupted');assert.equal(interrupted.health.base.telemetry.hasFinalFinishMarker,false);
        assert.equal(fs.readFileSync(partialFile,'utf8'),partial);
        const flat='StageS3-legacy.jsonl';fs.writeFileSync(path.join(root,flat),data);
        const f=assessed(await inspectS3RecordingRepair(root,{name:flat}));assert.equal(f.scope,'legacy_flat_unbound');assert.equal(f.inventory,null);assert.equal(f.unresolvedCalibrationOperation,null);
        assert.equal((await inspectS3RecordingRepair(root,{name:'../'+filename})).status,'refused');
        const abort=new AbortController();abort.abort();assert.equal((await inspectS3RecordingRepair(root,{name:filename},undefined,undefined,abort.signal)).status,'refused');
        assert.deepEqual(fs.readFileSync(file),Buffer.from(data));
        console.log('R7E1 legacy flat scope, unsafe selector and cancellation refusal; originals retained: PASS');
        console.log('Stage S3-R7E1 repair assessment: PASS (hardware NONE)');
    }finally{fs.rmSync(root,{recursive:true,force:true});}
}
if(require.main===module)void test().catch(error=>{console.error('Stage S3-R7E1 FAILED:',error);process.exitCode=1;});
