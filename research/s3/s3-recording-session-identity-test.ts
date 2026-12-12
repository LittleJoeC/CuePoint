import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { S3_SESSION_IDENTITY_FILENAME, S3_SESSION_IDENTITY_MAX_BYTES, parseS3RecordingSessionIdentity,
    readS3RecordingSessionIdentity, verifyS3RecordingSessionIdentity, establishS3RecordingSessionIdentity }
    from './s3-recording-session-identity';

const NAME='StageS3-2001-02-03T04-05-06-007Z-ab0001';
const START={kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0'};
const CONNECT={kind:'connected',generation:1,deviceToken:'device',localElapsedNs:'0'};
const BEAT={kind:'beatInfo',generation:1,deviceToken:'device',localElapsedNs:'1000000000'};
const FINISH={kind:'finished',generation:1,recordsBeforeFinish:3,localElapsedNs:'2000000000'};
function rows(items:readonly object[]):Buffer{return Buffer.from(items.map(x=>JSON.stringify(x)).join('\n')+'\n');}
function test():void{
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7c1-')));
    try{
        const dir=path.join(root,NAME),recording=path.join(dir,NAME+'.jsonl'),manifest=path.join(dir,S3_SESSION_IDENTITY_FILENAME);
        fs.mkdirSync(dir);const original=rows([START,CONNECT,BEAT,FINISH]);fs.writeFileSync(recording,original);
        fs.writeFileSync(path.join(dir,'Mix.wav'),'unchanged');fs.writeFileSync(path.join(dir,'sync.json'),'unchanged sync');
        assert.equal(readS3RecordingSessionIdentity(dir).status,'missing');
        assert.equal(verifyS3RecordingSessionIdentity(root,dir).status,'missing');
        assert.ok(!fs.existsSync(manifest));
        let checks=0;const guard=()=>{checks++;};
        assert.throws(()=>establishS3RecordingSessionIdentity(root,recording,()=>{throw Error('active operation');}),/active operation/);
        assert.ok(!fs.existsSync(manifest));
        const id=establishS3RecordingSessionIdentity(root,recording,guard),saved=fs.readFileSync(manifest);
        assert.ok(checks>=3);assert.equal(id.telemetry.filename,NAME+'.jsonl');assert.equal(id.telemetry.bytes,original.length);
        assert.equal(id.telemetry.sha256,createHash('sha256').update(original).digest('hex'));
        assert.ok(Object.isFrozen(id)&&Object.isFrozen(id.telemetry));
        assert.deepEqual(parseS3RecordingSessionIdentity(saved),id);
        assert.deepEqual(readS3RecordingSessionIdentity(dir).identity,id);
        assert.deepEqual(verifyS3RecordingSessionIdentity(root,dir).identity,id);
        assert.throws(()=>establishS3RecordingSessionIdentity(root,recording,guard));
        assert.deepEqual(fs.readFileSync(manifest),saved);assert.deepEqual(fs.readFileSync(recording),original);
        console.log('R7C1 explicit identity establishment, immutable fields, no discovery migration and exclusive refusal: PASS');
        const json=JSON.stringify(id);
        for(const invalid of [Buffer.from('{'),Buffer.from(JSON.stringify({...id,version:2})),
            Buffer.from(JSON.stringify({...id,sessionId:'not-a-uuid'})),Buffer.from(JSON.stringify({...id,createdUtc:'2026-02-30T00:00:00.000Z'})),
            Buffer.from(JSON.stringify({...id,extra:true})),Buffer.from(JSON.stringify({...id,telemetry:{...id.telemetry,filename:'../escape.jsonl'}})),
            Buffer.from(JSON.stringify({...id,telemetry:{...id.telemetry,bytes:0}})),Buffer.from(JSON.stringify({...id,telemetry:{...id.telemetry,sha256:'bad'}})),
            Buffer.from(json.replace('"version":1','"version":2,"version":1')),
            Buffer.from(json.replace('"bytes":','"b\\u0079tes":1,"bytes":')),
            Buffer.from(json.replace('"sessionId":','"sessionId":"bad","sessionId":')),
            Buffer.from([0xff]),Buffer.alloc(S3_SESSION_IDENTITY_MAX_BYTES+1,32)]){
            fs.writeFileSync(manifest,invalid);
            assert.equal(readS3RecordingSessionIdentity(dir).status,'refused');
            assert.equal(verifyS3RecordingSessionIdentity(root,dir).status,'refused');
            assert.throws(()=>establishS3RecordingSessionIdentity(root,recording,guard));
            assert.deepEqual(fs.readFileSync(manifest),invalid);
        }
        fs.writeFileSync(manifest,saved);
        // Same-size altered telemetry is still discoverable as an identity
        // claim, but full verification must refuse the binding.
        const altered=Buffer.from(original.toString().replace('1000000000','1000000001'));
        assert.equal(altered.length,original.length);fs.writeFileSync(recording,altered);
        assert.equal(readS3RecordingSessionIdentity(dir).status,'available');
        assert.equal(verifyS3RecordingSessionIdentity(root,dir).status,'refused');
        assert.throws(()=>establishS3RecordingSessionIdentity(root,recording,guard));
        fs.unlinkSync(recording);assert.equal(readS3RecordingSessionIdentity(dir).status,'available');
        assert.equal(verifyS3RecordingSessionIdentity(root,dir).status,'refused');
        fs.writeFileSync(recording,original);
        console.log('R7C1 malformed, duplicate field, stale and missing telemetry refusal without identity replacement: PASS');
        // Test only: simulate an external rename, not a management operation.
        const renamed=path.join(root,'Saturday Night DJ Set');fs.renameSync(dir,renamed);
        assert.deepEqual(verifyS3RecordingSessionIdentity(root,renamed).identity,id);
        assert.deepEqual(fs.readFileSync(path.join(renamed,S3_SESSION_IDENTITY_FILENAME)),saved);
        assert.deepEqual(fs.readFileSync(path.join(renamed,NAME+'.jsonl')),original);
        assert.equal(fs.readFileSync(path.join(renamed,'Mix.wav'),'utf8'),'unchanged');
        assert.equal(fs.readFileSync(path.join(renamed,'sync.json'),'utf8'),'unchanged sync');
        assert.throws(()=>establishS3RecordingSessionIdentity(root,path.join(renamed,NAME+'.jsonl'),guard));
        const junction=path.join(root,'junction');fs.symlinkSync(renamed,junction,'junction');
        try{assert.equal(readS3RecordingSessionIdentity(junction).status,'refused');assert.equal(verifyS3RecordingSessionIdentity(root,junction).status,'refused');}
        finally{fs.unlinkSync(junction);}
        assert.equal(verifyS3RecordingSessionIdentity(renamed,renamed).status,'refused');
        console.log('R7C1 outer-folder independence, original companions preserved and junction/root refusal: PASS');
        const other=NAME.replace('ab0001','abcdef'),second=path.join(root,other),file=path.join(second,other+'.jsonl');fs.mkdirSync(second);
        fs.writeFileSync(file,rows([START,CONNECT,BEAT]).subarray(0,-1));
        assert.throws(()=>establishS3RecordingSessionIdentity(root,file,guard));assert.ok(!fs.existsSync(path.join(second,S3_SESSION_IDENTITY_FILENAME)));
        fs.writeFileSync(file,Buffer.concat([rows([START,CONNECT,BEAT]),Buffer.from([255,10])]));
        assert.throws(()=>establishS3RecordingSessionIdentity(root,file,guard));assert.ok(!fs.existsSync(path.join(second,S3_SESSION_IDENTITY_FILENAME)));
        fs.writeFileSync(file,rows([START,CONNECT,BEAT]));
        const interrupted=establishS3RecordingSessionIdentity(root,file,guard);
        assert.notEqual(interrupted.sessionId,id.sessionId);assert.deepEqual(verifyS3RecordingSessionIdentity(root,second).identity,interrupted);
        console.log('R7C1 interrupted prefix acceptance, malformed-tail refusal and independent UUID: PASS');
        const thirdName=NAME.replace('ab0001','123abc'),third=path.join(root,thirdName),thirdFile=path.join(third,thirdName+'.jsonl');
        fs.mkdirSync(third);fs.writeFileSync(thirdFile,original);
        let calls=0;
        assert.throws(()=>establishS3RecordingSessionIdentity(root,thirdFile,()=>{
            if(++calls===3)throw Error('owner lost after write');
        }),/owner lost after write/);
        const uncertain=path.join(third,S3_SESSION_IDENTITY_FILENAME),evidence=fs.readFileSync(uncertain);
        assert.throws(()=>establishS3RecordingSessionIdentity(root,thirdFile,guard));
        assert.deepEqual(fs.readFileSync(uncertain),evidence);assert.deepEqual(fs.readFileSync(thirdFile),original);
        console.log('R7C1 uncertain post-write outcome preserved; no retry or replacement: PASS');
        console.log('Stage S3-R7C1 persistent session identity: PASS (hardware NONE)');
    }finally{fs.rmSync(root,{recursive:true,force:true});}
}
if(require.main===module){try{test();}catch(error){console.error('Stage S3-R7C1 FAILED:',error);process.exitCode=1;}}
