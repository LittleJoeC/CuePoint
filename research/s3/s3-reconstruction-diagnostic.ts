import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { acquireS3DashboardProcessOwnership } from './s3-dashboard-process-ownership';
import { resolveS3RecordingSession } from './s3-recording-session-resolver';
import { telemetryIdentity, validateCalibration } from './s3-recording-sync-contract';
import { inspectS3ReconstructionAudio } from './s3-composite-recording-replay';
import { deriveS3ReconstructionTimeline, parseS3RecordingReconstruction, validateS3RecordingReconstruction, readS3RecordingReconstruction } from './s3-recording-reconstruction-contract';
import type { S3RecordingReconstructionV1, S3ReconstructionSegmentV1 } from './s3-recording-reconstruction-contract';
import { publishS3Reconstruction } from './s3-reconstruction-publication';
import { isS3ManagementFolderName, S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY } from './s3-recording-management-journal';
import { s3BundledDecoderDirectory } from './s3-audio-decoder-runtime';

// R8C internal local diagnostic only. The operator explicitly supplies accepted
// alignment values. Preview writes only an exclusive local manifest draft;
// publication revalidates all copied content before exposing the destination.
// No HTTP path arguments, no inferred timing, no existing sync mutation.
type PlanSegment=Readonly<{filename:string;calibration:S3ReconstructionSegmentV1['calibration'];trimStartAudioNs:string|null;trimEndAudioNs:string|null}>;
type Plan=Readonly<{root:string;sourceRoot:string;destinationName:string;audioFile:string;segments:readonly PlanSegment[]}>;
function exact(v:unknown,keys:readonly string[]):Record<string,unknown>{
    assert.ok(v&&typeof v==='object'&&!Array.isArray(v),'diagnostic_invalid_object');const o=v as Record<string,unknown>;
    assert.ok(Object.keys(o).length===keys.length&&keys.every(k=>Object.prototype.hasOwnProperty.call(o,k)),'diagnostic_invalid_fields');return o;
}
function fileBytes(file:string):Buffer{
    assert.ok(path.isAbsolute(file),'diagnostic_absolute_path_required');const st=fs.lstatSync(file);
    assert.ok(st.isFile()&&!st.isSymbolicLink()&&st.size>0&&st.size<=1024*1024,'diagnostic_invalid_file');
    return fs.readFileSync(file);
}
function absolute(v:unknown):string{assert.ok(typeof v==='string'&&path.isAbsolute(v),'diagnostic_absolute_path_required');return path.resolve(v);}
function trim(v:unknown):string|null{assert.ok(v===null||typeof v==='string'&&/^(0|[1-9]\d{0,17})$/.test(v),'diagnostic_invalid_trim');return v as string|null;}
function readPlan(file:string):Plan{
    const o=exact(JSON.parse(fileBytes(file).toString('utf8')),['root','sourceRoot','destinationName','audioFile','segments']);
    assert.ok(typeof o.destinationName==='string'&&isS3ManagementFolderName(o.destinationName),'diagnostic_invalid_destination');
    assert.ok(Array.isArray(o.segments)&&o.segments.length>=2,'diagnostic_multiple_segments_required');
    const segments=o.segments.map(value=>{const s=exact(value,['filename','calibration','trimStartAudioNs','trimEndAudioNs']);
        assert.ok(typeof s.filename==='string');exact(s.calibration,['method','offsetNs','rateCorrectionPpb']);
        return {filename:s.filename,calibration:validateCalibration(s.calibration),trimStartAudioNs:trim(s.trimStartAudioNs),trimEndAudioNs:trim(s.trimEndAudioNs)};});
    return {root:absolute(o.root),sourceRoot:absolute(o.sourceRoot),destinationName:o.destinationName,audioFile:absolute(o.audioFile),segments};
}
function show(m:S3RecordingReconstructionV1):void{
    const timeline=deriveS3ReconstructionTimeline(m),seconds=(n:bigint)=>Number(n)/1e9;
    console.log(JSON.stringify({reconstructionId:m.reconstructionId,audio:m.audio.filename,durationSeconds:seconds(timeline.durationNs),
        segments:timeline.coverage.map(x=>({filename:x.segment.telemetry.filename,completion:x.segment.telemetry.completion??'finished',
            startSeconds:seconds(x.startNs),endSeconds:seconds(x.endNs),calibration:x.segment.calibration})),
        gaps:timeline.gaps.map(x=>({startSeconds:seconds(x.startNs),endSeconds:seconds(x.endNs)}))},null,2));
}
async function prepare(plan:Plan,directory:string):Promise<S3RecordingReconstructionV1>{
    const segments:S3ReconstructionSegmentV1[]=[],now=new Date().toISOString();
    const audio=await inspectS3ReconstructionAudio(plan.audioFile,directory);
    for(const s of plan.segments){
        const r=resolveS3RecordingSession(plan.sourceRoot,{name:s.filename});assert.ok(r.status==='available','diagnostic_source_unavailable: '+s.filename);
        const original=r.session,telemetry=telemetryIdentity(original.fullPath);assert.equal(telemetry.bytes,original.bytes);
        if(original.identity)assert.deepEqual(original.identity.telemetry,{filename:telemetry.filename,bytes:telemetry.bytes,sha256:telemetry.sha256});
        segments.push({segmentId:randomUUID(),sourceSessionId:original.identity?.sessionId??null,telemetry,calibration:s.calibration,
            alignmentAcceptedUtc:now,trimStartAudioNs:s.trimStartAudioNs,trimEndAudioNs:s.trimEndAudioNs});
    }
    return validateS3RecordingReconstruction({format:'StageS3-recording-reconstruction',version:1,reconstructionId:randomUUID(),createdUtc:now,audio,segments});
}
function checkPlan(plan:Plan,m:S3RecordingReconstructionV1):void{
    assert.equal(m.audio.filename,path.basename(plan.audioFile),'diagnostic_audio_plan_changed');
    assert.deepEqual(m.segments.map(s=>({filename:s.telemetry.filename,calibration:s.calibration,trimStartAudioNs:s.trimStartAudioNs,trimEndAudioNs:s.trimEndAudioNs})),plan.segments,'diagnostic_alignment_plan_changed');
}
function inspect(root:string):void{
    const entries=fs.readdirSync(root,{withFileTypes:true});
    const stages=entries.filter(x=>x.isDirectory()&&/^\.s3-reconstruction-stage-/i.test(x.name)).map(x=>{
        try{const r=readS3RecordingReconstruction(path.join(root,x.name));return {folder:x.name,reconstructionId:r.manifest.reconstructionId};}
        catch{return {folder:x.name,reconstructionId:null};}
    });
    const lock=entries.find(x=>x.name.toLowerCase()===S3_MANAGEMENT_LOCK_FILENAME);
    const journal=entries.some(x=>x.name.toLowerCase()===S3_MANAGEMENT_JOURNAL_DIRECTORY);
    console.log(JSON.stringify({root,stages,managementLock:!!lock,managementJournal:journal},null,2));
    if(lock||journal||stages.length)console.warn('Temporary or unresolved evidence retained. Do not delete or retry publication until the outcome has been reviewed.');
}
async function main():Promise<void>{
    const args=process.argv.slice(2),mode=args[0];
    assert.ok(process.platform==='win32','diagnostic_requires_windows');
    assert.ok(mode==='--inspect'?args.length===2:(mode==='--prepare'||mode==='--publish')&&(args.length===3||args.length===5&&args[3]==='--probe'),
        'Usage: --inspect <absolute root> | --prepare/--publish <absolute plan.json> <absolute manifest.json> [--probe <absolute decoder directory>]');
    const owner=await acquireS3DashboardProcessOwnership();
    try{
        owner.verify();if(mode==='--inspect'){inspect(absolute(args[1]));return;}
        const plan=readPlan(args[1]),manifestFile=absolute(args[2]),directory=args[4]?absolute(args[4]):s3BundledDecoderDirectory();
        if(mode==='--prepare'){
            const m=await prepare(plan,directory);owner.verify();checkPlan(plan,m);show(m);
            // Never overwrite a reviewed or existing manifest draft.
            const fd=fs.openSync(manifestFile,'wx');try{fs.writeFileSync(fd,JSON.stringify(m,null,2)+'\n');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
            console.log('R8C PREVIEW COMPLETE — review ranges and gaps before explicit --publish.');return;
        }
        const m=parseS3RecordingReconstruction(fileBytes(manifestFile));checkPlan(plan,m);show(m);
        const saved=await publishS3Reconstruction({...plan,manifest:m},owner.verify,directory);
        console.log(JSON.stringify(saved,null,2));console.log('R8C PUBLICATION COMPLETE');
    }finally{await owner.release(()=>{});}
}
if(require.main===module)void main().catch(error=>{console.error('R8C reconstruction diagnostic FAILED:',error);process.exitCode=1;});
