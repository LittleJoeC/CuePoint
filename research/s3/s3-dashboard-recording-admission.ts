import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { StageS3OfflineRecordingReplay } from './s3-offline-recording-replay';
import { resolveS3RecordingSession, scanS3RecordingSessions } from './s3-recording-session-resolver';
import type { S3ResolvedRecordingSession } from './s3-recording-session-resolver';
import { establishS3RecordingSessionIdentity, verifyS3RecordingSessionIdentity } from './s3-recording-session-identity';

// R9B: optional display-only folder label. Keep the original filename as the
// replay selector and preserve existing callers' filename/byte shape.
export function listS3DashboardRecordings(root: string, includeFolder=false): Readonly<{name:string;bytes:number;folderName?:string|null}>[] {
    const found=scanS3RecordingSessions(root);
    if(found.status==='missing')return [];
    assert.equal(found.status,'available',found.reason??'recording_catalog_unavailable');
    return found.entries.slice(0,200).map(({name,bytes,folderName})=>includeFolder?{name,bytes,folderName}:{name,bytes});
}
export function resolveS3DashboardRecording(root:string,name:unknown):S3ResolvedRecordingSession {
    assert.ok(typeof name==='string','Invalid recording filename.');
    const found=resolveS3RecordingSession(root,{name});
    if(found.status!=='available')throw new Error('Recording not found or not admissible: '+found.reason);
    return found.session;
}

// Explicit replay load only. The identity verifier checks the strict session
// contract and manifest binding; the actual index must independently match
// the same hash. Reuse the indexed scan's SHA-256, not another hash pass.
// No new persistent index, calibration, or recording files are written.
export function prepareS3DashboardReplay(root:string,name:unknown):Readonly<{
    session:S3ResolvedRecordingSession;replay:StageS3OfflineRecordingReplay;verify:()=>void;
}> {
    const session=resolveS3DashboardRecording(root,name);
    if(session.identity){
        const checked=verifyS3RecordingSessionIdentity(root,path.dirname(session.fullPath));
        assert.ok(checked.status==='available','Managed recording identity verification failed.');
        assert.deepEqual(checked.identity,session.identity,'Managed recording identity changed.');
    }
    const replay=new StageS3OfflineRecordingReplay(session.fullPath,true,'indexed',undefined,session.identity?.sessionId??null);
    const verify=()=>{
        const current=resolveS3DashboardRecording(root,session.name);
        assert.deepEqual(current,session,'Recording admission changed during load.');
        replay.assertIndexedSourceBinding(session.identity?.telemetry??null);
    };
    verify();
    return Object.freeze({session,replay,verify});
}

function test():void {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7c2b2-admission-'));
    const name='StageS3-2001-02-03T04-05-06-007Z-ab0001',filename=name+'.jsonl';
    const dir=path.join(root,name),original=path.join(dir,filename);
    const data=[{kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
        {kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'2000000000'}].map(r=>JSON.stringify(r)).join('\n')+'\n';
    try{
        assert.deepEqual(listS3DashboardRecordings(path.join(root,'missing')),[]);
        fs.mkdirSync(dir);fs.writeFileSync(original,data);
        const flat='StageS3-legacy.jsonl';fs.writeFileSync(path.join(root,flat),data);
        assert.equal(prepareS3DashboardReplay(root,flat).replay.eventCount,2);
        assert.equal(prepareS3DashboardReplay(root,filename).session.layout,'legacy_grouped');
        assert.throws(()=>resolveS3DashboardRecording(root,'../'+filename));
        const identity=establishS3RecordingSessionIdentity(root,original,()=>{});
        const saved=fs.readFileSync(path.join(dir,'session.json'));
        const renamed=path.join(root,'Renamed recording');fs.renameSync(dir,renamed);
        const file=path.join(renamed,filename);
        const prepared=prepareS3DashboardReplay(root,filename);
        assert.equal(prepared.session.fullPath,file);assert.equal(prepared.session.identity?.sessionId,identity.sessionId);
        assert.equal(prepared.replay.durationNs,2000000000n);prepared.verify();
        assert.ok(listS3DashboardRecordings(root).some(e=>e.name===filename&&e.bytes===Buffer.byteLength(data)));
        assert.deepEqual(listS3DashboardRecordings(root,true).find(e=>e.name===filename),{name:filename,bytes:Buffer.byteLength(data),folderName:'Renamed recording'});
        assert.equal(listS3DashboardRecordings(root,true).find(e=>e.name===flat)?.folderName,null);
        // The index comparison is mandatory even if the caller supplies a
        // different expected hash with the same size. No eager replay bypass.
        assert.throws(()=>prepared.replay.assertIndexedSourceBinding({bytes:Buffer.byteLength(data),sha256:'0'.repeat(64)}),/binding/i);
        assert.throws(()=>new StageS3OfflineRecordingReplay(file).assertIndexedSourceBinding(identity.telemetry),/indexed/i);
        console.log('R7C2B2 legacy admission, renamed managed session and indexed hash gate: PASS');

        for(let i=0;i<205;i++)fs.writeFileSync(path.join(root,'StageS3-zz'+String(i).padStart(3,'0')+'.jsonl'),data);
        assert.equal(listS3DashboardRecordings(root).length,200);
        assert.equal(listS3DashboardRecordings(root).some(e=>e.name===filename),false);
        assert.equal(prepareS3DashboardReplay(root,filename).session.identity?.sessionId,identity.sessionId);
        const duplicate=path.join(root,'Conflicting claim');fs.mkdirSync(duplicate);
        fs.writeFileSync(path.join(duplicate,'session.json'),saved);
        assert.throws(()=>prepared.verify());assert.throws(()=>prepareS3DashboardReplay(root,filename));
        fs.rmSync(duplicate,{recursive:true});
        // Same-size valid JSON changes are invisible to the lightweight
        // inventory but must fail explicit replay admission.
        const changed=data.replace('2000000000','3000000000');assert.equal(changed.length,data.length);
        fs.writeFileSync(file,changed);
        assert.equal(resolveS3DashboardRecording(root,filename).identity?.sessionId,identity.sessionId);
        assert.throws(()=>prepareS3DashboardReplay(root,filename),/identity verification/i);
        fs.writeFileSync(file,data);
        const fresh=prepareS3DashboardReplay(root,filename);
        fs.appendFileSync(file,'\n');assert.throws(()=>fresh.verify());fs.writeFileSync(file,data);
        assert.equal(prepareS3DashboardReplay(root,filename).replay.eventCount,2);
        assert.deepEqual(fs.readFileSync(path.join(renamed,'session.json')),saved);
        assert.equal(fs.readFileSync(file,'utf8'),data);
        assert.deepEqual(fs.readdirSync(renamed).sort(),[filename,'session.json'].sort());
        console.log('R7C2B2 conflict before display limit, stale admission and same-size mutation refusal: PASS');
        console.log('Stage S3-R7C2B2 dashboard recording admission: PASS (hardware NONE)');
    }finally{fs.rmSync(root,{recursive:true,force:true});}
}
if(require.main===module){try{test();}catch(e){console.error('Stage S3-R7C2B2 FAILED:',e);process.exitCode=1;}}
