import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { scanS3RecordingSessions, resolveS3RecordingSession } from './s3-recording-session-resolver';
import type { S3RecordingSessionIdentity } from './s3-recording-session-identity';
const A='StageS3-2001-02-03T04-05-06-007Z-ab0001';
const B='StageS3-2001-02-03T04-05-06-007Z-ab0002';
const DATA=Buffer.from('not parsed by the lightweight resolver\n');
function manifest(name: string,id: string=randomUUID()):S3RecordingSessionIdentity {
    return {format:'StageS3-recording-session',version:1,sessionId:id,createdUtc:'2026-11-30T20:00:00.000Z',
        telemetry:{filename:name+'.jsonl',bytes:DATA.length,sha256:createHash('sha256').update(DATA).digest('hex')}};
}
function test():void {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7c2a-resolver-'));
    const scan=()=>scanS3RecordingSessions(root);
    const byName=(name:string)=>resolveS3RecordingSession(root,{name});
    const byId=(sessionId:string)=>resolveS3RecordingSession(root,{sessionId});
    const write=(folder:string,name:string,identity?:S3RecordingSessionIdentity,withFile=true)=>{
        const dir=path.join(root,folder);fs.mkdirSync(dir);
        if(withFile)fs.writeFileSync(path.join(dir,name+'.jsonl'),DATA);
        if(identity)fs.writeFileSync(path.join(dir,'session.json'),JSON.stringify(identity));
        return dir;
    };
    try {
        assert.equal(scanS3RecordingSessions(path.join(root,'missing')).status,'missing');
        assert.equal(scanS3RecordingSessions('relative').status,'refused');
        const legacyDir=write(A,A),flat=path.join(root,'StageS3-legacy.jsonl');fs.writeFileSync(flat,DATA);
        const managed=manifest(B),managedDir=write('Saturday Night Set',B,managed);
        write('Unmanaged folder',B);
        let result=scan();assert.equal(result.status,'available');assert.equal(result.entries.length,3);
        assert.equal(result.entries.find(e=>e.name===A+'.jsonl')?.layout,'legacy_grouped');
        assert.equal(result.entries.find(e=>e.name===B+'.jsonl')?.layout,'managed');
        assert.equal(result.entries.find(e=>e.fullPath===flat)?.layout,'legacy_flat');
        const r=byId(managed.sessionId);assert.equal(r.status,'available');
        if(r.status!=='available')throw Error('expected managed resolution');
        assert.equal(r.session.fullPath,path.join(managedDir,B+'.jsonl'));
        assert.equal(byName(B+'.jsonl').status,'available');assert.equal(byName('../'+B+'.jsonl').status,'refused');
        assert.equal(fs.existsSync(path.join(legacyDir,'session.json')),false);
        const original=fs.readFileSync(path.join(managedDir,'session.json'));
        const renamed=path.join(root,'Renamed Set');fs.renameSync(managedDir,renamed);
        const moved=byId(managed.sessionId);if(moved.status!=='available')throw Error(moved.reason);
        assert.equal(moved.session.fullPath,path.join(renamed,B+'.jsonl'));
        assert.deepEqual(fs.readFileSync(path.join(renamed,'session.json')),original);
        console.log('R7C2A legacy layouts, managed rename, exact selection and no migration: PASS');

        // A valid manifest must reserve its UUID and basename even with missing telemetry.
        const duplicate=write('Duplicate',B,managed,false);
        result=scan();assert.equal(result.entries.some(e=>e.name===B+'.jsonl'),false);
        assert.equal(result.refusals.filter(c=>c.reasons.includes('duplicate_session_id')).length,2);
        assert.equal(byId(managed.sessionId).status,'refused');assert.equal(byName(B+'.jsonl').status,'refused');
        fs.rmSync(duplicate,{recursive:true});
        const different=write('Different name',A,manifest(A,managed.sessionId));
        result=scan();assert.equal(result.refusals.filter(c=>c.reasons.includes('duplicate_session_id')).length,2);
        assert.equal(result.refusals.filter(c=>c.reasons.includes('duplicate_telemetry_basename')).length,2);
        fs.rmSync(different,{recursive:true});
        // Legacy basename collision against a managed session is independent of UUID.
        fs.writeFileSync(path.join(root,B+'.jsonl'),DATA);
        assert.equal(byId(managed.sessionId).status,'refused');fs.unlinkSync(path.join(root,B+'.jsonl'));
        const caseCollision=path.join(root,(B+'.jsonl').toLowerCase());fs.writeFileSync(caseCollision,DATA);
        assert.equal(byId(managed.sessionId).status,'refused');fs.unlinkSync(caseCollision);
        const fileShapedFolder=write('StageS3-copy.jsonl',B,managed,false);
        assert.equal(byId(managed.sessionId).status,'refused');fs.rmSync(fileShapedFolder,{recursive:true});
        console.log('R7C2A duplicate UUID and basename detection, including missing telemetry and legacy conflicts: PASS');

        const invalid=path.join(legacyDir,'session.json');fs.writeFileSync(invalid,'{broken');
        assert.equal(byName(A+'.jsonl').status,'refused');assert.equal(fs.readFileSync(invalid,'utf8'),'{broken');
        fs.unlinkSync(invalid);
        const extra=path.join(renamed,A+'.jsonl');fs.writeFileSync(extra,DATA);
        assert.equal(byId(managed.sessionId).status,'refused');assert.equal(byName(A+'.jsonl').status,'refused');fs.unlinkSync(extra);
        const telemetry=path.join(renamed,B+'.jsonl');fs.appendFileSync(telemetry,'x');
        assert.equal(byId(managed.sessionId).status,'refused');fs.writeFileSync(telemetry,DATA);
        const changed=Buffer.from(DATA);changed[0]^=1;fs.writeFileSync(telemetry,changed);
        // Lightweight inventory is intentionally not content authority.
        assert.equal(byId(managed.sessionId).status,'available');fs.writeFileSync(telemetry,DATA);
        console.log('R7C2A malformed manifest, ambiguous inner files, size refusal and no telemetry hashing: PASS');

        for(let i=0;i<205;i++)fs.writeFileSync(path.join(root,'StageS3-zz'+String(i).padStart(3,'0')+'.jsonl'),DATA);
        result=scan();assert.ok(result.entries.length>200);assert.equal(byId(managed.sessionId).status,'available');
        const late=write('Beyond display limit',B,managed,false);
        assert.equal(byId(managed.sessionId).status,'refused');fs.rmSync(late,{recursive:true});
        assert.equal(byId(managed.sessionId).status,'available');
        const target=write('Junction target',A);
        const link=path.join(root,'StageS3-2001-02-03T04-05-06-007Z-abcdef');fs.symlinkSync(target,link,'junction');
        try{assert.equal(byName(path.basename(link)+'.jsonl').status,'refused');}finally{fs.unlinkSync(link);}
        assert.deepEqual(fs.readFileSync(path.join(renamed,'session.json')),original);
        assert.deepEqual(fs.readFileSync(telemetry),DATA);
        console.log('R7C2A conflict detection before display limit, full inventory selection, junction refusal and original preservation: PASS');
        console.log('Stage S3-R7C2A shared recording session resolver: PASS (hardware NONE)');
    }finally{fs.rmSync(root,{recursive:true,force:true});}
}
if(require.main===module){try{test();}catch(e){console.error('Stage S3-R7C2A FAILED:',e);process.exitCode=1;}}
