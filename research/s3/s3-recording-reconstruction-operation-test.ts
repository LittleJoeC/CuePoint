import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { acquireS3RecordingManagementLease,S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY } from './s3-recording-management-journal';
import { s3RecoveryDirectoryStamp as directory } from './s3-recording-management-recovery-inspection';
import { encodeS3V4Record as encode,hashS3V4Record as hash,parseS3V4Evidence,parseS3V4Intent,s3V4Header,s3V4StageName,
    s3V4AttemptName,S3_V4_TERMINAL } from './s3-recording-reconstruction-operation-contract';
import type { S3V4Intent,S3V4RecordingBinding } from './s3-recording-reconstruction-operation-contract';
import { prepareS3V4Journal,recordS3V4Stage,markS3V4Attempt,settleS3V4Move,settleS3V4Journal,
    classifyS3V4Move,readS3V4Journal,cleanupS3V4JournalAfterRelease } from './s3-recording-reconstruction-operation-journal';

// Low-level journal fixtures. Higher-level composite/recording admission is
// deliberately not simulated as successful production admission here.
function fixture(root:string,stem:string):S3V4RecordingBinding & {folderName:string}{
    const folder=path.join(root,stem);fs.mkdirSync(folder);const telemetryFilename=stem+'.jsonl',bytes=Buffer.from(stem+' fixture\n');
    fs.writeFileSync(path.join(folder,telemetryFilename),bytes);fs.writeFileSync(path.join(folder,'original-companion.txt'),'keep intact');
    return {folderName:stem,directoryIdentity:directory(folder),telemetryFilename,telemetryBytes:bytes.length,telemetrySha256:hash(bytes),sessionId:null};
}
function verifyRecording(root:string,s:S3V4RecordingBinding & {folderName:string}):void{
    const folder=path.join(root,s.folderName);assert.equal(directory(folder),s.directoryIdentity);
    const bytes=fs.readFileSync(path.join(folder,s.telemetryFilename));assert.equal(bytes.length,s.telemetryBytes);assert.equal(hash(bytes),s.telemetrySha256);
    assert.equal(fs.readFileSync(path.join(folder,'original-companion.txt'),'utf8'),'keep intact');
}
function withRoot(run:(root:string)=>void):void{
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'s3-v4-journal-')));
    try{run(root);}finally{fs.rmSync(root,{recursive:true,force:true});}
}
function publication(root:string,archiveOriginals:boolean):void{
    const a=fixture(root,'StageS3-2001-01-01T01-00-00-000Z-aa0001'),b=fixture(root,'StageS3-2001-01-01T02-00-00-000Z-aa0002');
    const audio=Buffer.from('fixture audio'),manifest=Buffer.from('fixture reconstruction manifest\n');
    fs.writeFileSync(path.join(root,a.folderName,'Mix.wav'),audio);
    const exclusive=()=>{},lease=acquireS3RecordingManagementLease(root,exclusive),id=lease.operationId;
    const stageName=s3V4StageName(id),stage=path.join(root,stageName),dest=path.join(root,'Composite'),archive=path.join(root,'Archive');
    const intent:S3V4Intent={...s3V4Header(id,'reconstruction_publication'),kind:'reconstruction_publication',phase:'intent',rootIdentity:directory(root),
        destinationName:'Composite',reconstructionId:randomUUID(),manifestSha256:hash(manifest),archiveOriginals,sources:[a,b],
        audio:{folderName:a.folderName,filename:'Mix.wav',bytes:audio.length,sha256:hash(audio)}};
    assert.throws(()=>parseS3V4Intent(encode({...intent,destinationName:'aRcHiVe'}),id),/v4_invalid_folder/);
    assert.throws(()=>parseS3V4Intent(encode({...intent,sources:[a,a]}),id),/v4_duplicate/);
    assert.throws(()=>parseS3V4Intent(encode({...intent,sources:[{...a,folderName:'../outside'},b]}),id),/v4_invalid_folder/);
    let j=prepareS3V4Journal(root,lease,intent);assert.ok(!fs.existsSync(stage));assert.equal(j.evidence.attempts.size,0);
    assert.throws(()=>prepareS3V4Journal(root,lease,intent),/v4_unresolved_journal/);
    assert.throws(()=>markS3V4Attempt(root,lease,j.revision,0,exclusive),/v4_missing_source_identity/);
    fs.mkdirSync(stage);j=recordS3V4Stage(root,lease,j.revision);fs.writeFileSync(path.join(stage,'reconstruction.json'),manifest);
    if(archiveOriginals){
        fs.mkdirSync(archive);assert.throws(()=>markS3V4Attempt(root,lease,j.revision,1,exclusive),/v4_archive_before_publication/);
    }
    const previous=j.revision;j=markS3V4Attempt(root,lease,j.revision,0,exclusive);
    assert.throws(()=>markS3V4Attempt(root,lease,previous,0,exclusive),/v4_journal_revision_changed/);
    assert.equal(classifyS3V4Move(root,j.evidence,j.evidence.steps[0]),'not_moved');
    assert.throws(()=>settleS3V4Move(root,lease,j.revision,0,'completed',exclusive),/v4_move_outcome_unverified/);
    assert.throws(()=>settleS3V4Journal(root,lease,j.revision,exclusive),/v4_unresolved_attempt/);
    fs.renameSync(stage,dest);
    const verifyComposite=()=>assert.equal(hash(fs.readFileSync(path.join(dest,'reconstruction.json'))),intent.manifestSha256);
    assert.equal(classifyS3V4Move(root,j.evidence,j.evidence.steps[0]),'completed');
    assert.throws(()=>settleS3V4Move(root,lease,j.revision,0,'completed',()=>{throw Error('fixture validation refused');}),/fixture validation refused/);
    j=settleS3V4Move(root,lease,j.revision,0,'completed',verifyComposite);
    if(archiveOriginals){
        j=markS3V4Attempt(root,lease,j.revision,1,()=>verifyRecording(root,a));
        fs.renameSync(path.join(root,a.folderName),path.join(archive,a.folderName));
        j=settleS3V4Move(root,lease,j.revision,1,'completed',()=>verifyRecording(archive,a));
        j=markS3V4Attempt(root,lease,j.revision,2,()=>verifyRecording(root,b));
        // Simulate a settled failed second move. The published output and
        // the first successfully archived original must remain untouched.
        assert.equal(classifyS3V4Move(root,j.evidence,j.evidence.steps[2]),'not_moved');
        fs.mkdirSync(path.join(archive,b.folderName));
        assert.equal(classifyS3V4Move(root,j.evidence,j.evidence.steps[2]),'ambiguous');
        assert.throws(()=>settleS3V4Move(root,lease,j.revision,2,'not_moved',exclusive),/v4_move_outcome_unverified/);
        fs.rmdirSync(path.join(archive,b.folderName));
        j=settleS3V4Move(root,lease,j.revision,2,'not_moved',()=>verifyRecording(root,b));
    }else assert.equal(j.evidence.steps.length,1);
    const verifyAll=()=>{verifyComposite();verifyRecording(archiveOriginals?archive:root,a);verifyRecording(root,b);};
    j=settleS3V4Journal(root,lease,j.revision,verifyAll);
    assert.deepEqual(j.evidence.terminal?.outcomes,archiveOriginals?['completed','completed','not_moved']:['completed']);
    assert.throws(()=>cleanupS3V4JournalAfterRelease(root,id,j.revision,exclusive,verifyAll),/v4_lease_still_present/);
    const d=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY,id),terminal=fs.readFileSync(path.join(d,S3_V4_TERMINAL));
    const changed=new Map(j.evidence.records);changed.set(S3_V4_TERMINAL,terminal);changed.set('intent.json',Buffer.from('{}\n'));
    assert.throws(()=>parseS3V4Evidence(id,changed),/v4_terminal_subset_conflict/);
    // Normal terminal record persisted BEFORE lease release. Then simulate
    // interrupted cleanup after the removal of an individual earlier record.
    lease.release(verifyAll);assert.ok(!fs.existsSync(path.join(root,S3_MANAGEMENT_LOCK_FILENAME)));
    fs.unlinkSync(path.join(d,s3V4AttemptName(0)));
    const remaining=readS3V4Journal(root,id);assert.ok(remaining.status==='available');
    assert.equal(remaining.evidence.contentSha256,j.evidence.contentSha256);assert.notEqual(remaining.revision,j.revision);
    assert.throws(()=>cleanupS3V4JournalAfterRelease(root,id,j.revision,exclusive,verifyAll),/v4_terminal_evidence_required/);
    assert.throws(()=>cleanupS3V4JournalAfterRelease(root,id,remaining.revision,exclusive,()=>{throw Error('operator refused');}),/operator refused/);
    assert.ok(fs.existsSync(path.join(d,S3_V4_TERMINAL)));
    cleanupS3V4JournalAfterRelease(root,id,remaining.revision,exclusive,verifyAll);
    assert.ok(!fs.existsSync(path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY)));verifyAll();
    assert.equal(readS3V4Journal(root,id).status,'missing');
}
function restoration(root:string):void{
    const archive=path.join(root,'Archive');fs.mkdirSync(archive);const source=fixture(archive,'StageS3-2001-01-01T01-00-00-000Z-aa0001');
    const exclusive=()=>{},lease=acquireS3RecordingManagementLease(root,exclusive),id=lease.operationId;
    const intent:S3V4Intent={...s3V4Header(id,'archived_recording_restoration'),kind:'archived_recording_restoration',phase:'intent',rootIdentity:directory(root),source};
    let j=prepareS3V4Journal(root,lease,intent);const dest=path.join(root,source.folderName);
    fs.mkdirSync(dest);assert.throws(()=>markS3V4Attempt(root,lease,j.revision,0,exclusive),/v4_destination_exists/);fs.rmdirSync(dest);
    j=markS3V4Attempt(root,lease,j.revision,0,()=>verifyRecording(archive,source));
    fs.renameSync(path.join(archive,source.folderName),dest);
    const interrupted=readS3V4Journal(root,id);assert.ok(interrupted.status==='available');
    assert.equal(classifyS3V4Move(root,interrupted.evidence,interrupted.evidence.steps[0]),'completed');
    assert.equal(interrupted.evidence.terminal,null);
    const verify=()=>verifyRecording(root,source);
    j=settleS3V4Move(root,lease,interrupted.revision,0,'completed',verify);j=settleS3V4Journal(root,lease,j.revision,verify);
    lease.release(verify);cleanupS3V4JournalAfterRelease(root,id,j.revision,exclusive,verify);verify();
}
function unpublished(root:string):void{
    const a=fixture(root,'StageS3-2001-01-01T01-00-00-000Z-aa0001'),b=fixture(root,'StageS3-2001-01-01T02-00-00-000Z-aa0002');
    const lease=acquireS3RecordingManagementLease(root,()=>{}),id=lease.operationId;
    const intent:S3V4Intent={...s3V4Header(id,'reconstruction_publication'),kind:'reconstruction_publication',phase:'intent',rootIdentity:directory(root),
        destinationName:'Composite',reconstructionId:randomUUID(),manifestSha256:hash('fixture'),archiveOriginals:true,sources:[a,b],
        audio:{folderName:a.folderName,filename:'Mix.wav',bytes:1,sha256:hash('a')}};
    let j=prepareS3V4Journal(root,lease,intent);const stage=path.join(root,s3V4StageName(id));fs.mkdirSync(stage);j=recordS3V4Stage(root,lease,j.revision);
    assert.throws(()=>settleS3V4Journal(root,lease,j.revision,()=>{}),/v4_unpublished_stage_retained/);
    // Explicit fixture discard (higher-level protected discard is not
    // implemented in this test); no automatic stage removal by journal.
    assert.equal(directory(stage),j.evidence.stage?.directoryIdentity);fs.rmdirSync(stage);
    const verify=()=>{verifyRecording(root,a);verifyRecording(root,b);};
    j=settleS3V4Journal(root,lease,j.revision,verify);assert.deepEqual(j.evidence.terminal?.outcomes,['not_attempted','not_attempted','not_attempted']);
    lease.release(verify);cleanupS3V4JournalAfterRelease(root,id,j.revision,()=>{},verify);verify();
}
withRoot(root=>publication(root,false));console.log('R9C V4 publication without archiving evidence: PASS');
withRoot(root=>publication(root,true));console.log('R9C V4 publication, partial archive and terminal cleanup evidence: PASS');
withRoot(restoration);console.log('R9C V4 restoration interruption evidence: PASS');
withRoot(unpublished);console.log('R9C V4 unpublished staging evidence: PASS');
console.log('R9C V4 operation journal tests: PASS');
