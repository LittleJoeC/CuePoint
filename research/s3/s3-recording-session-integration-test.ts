import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { establishS3RecordingSessionIdentity } from './s3-recording-session-identity';
import { discoverS3RecordingAudio } from './s3-recording-audio-discovery';
import { discoverS3RecordingWav } from './s3-recording-wav-discovery';
import { inspectS3RecordingHealth } from './s3-recording-health-inspection';
import { resolveS3RecordingSession } from './s3-recording-session-resolver';

const NAME = 'StageS3-2001-02-03T04-05-06-007Z-ab0001';
const FILENAME = NAME + '.jsonl';
const DATA = Buffer.from([
    {kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
    {kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'2000000000'}
].map(e=>JSON.stringify(e)).join('\n')+'\n');
function test(): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7c2b1-integration-'));
    try {
        const dir=path.join(root,NAME);fs.mkdirSync(dir);
        const original=path.join(dir,FILENAME);fs.writeFileSync(original,DATA);
        fs.writeFileSync(path.join(dir,'Mix.wav'),'audio candidate');
        const identity=establishS3RecordingSessionIdentity(root,original,()=>{});
        const manifest=fs.readFileSync(path.join(dir,'session.json'));
        const renamed=path.join(root,'Saturday Night Mix');fs.renameSync(dir,renamed);
        const recording=path.join(renamed,FILENAME);
        const audio=()=>discoverS3RecordingAudio(root,recording);
        const wav=()=>discoverS3RecordingWav(root,recording);
        const health=()=>inspectS3RecordingHealth(root,recording);
        assert.equal(audio().selectedPath,path.join(renamed,'Mix.wav'));
        assert.equal(wav().selectedPath,path.join(renamed,'Mix.wav'));
        const report=health();
        if(report.status!=='inspected')throw Error(report.reason);
        assert.equal(report.strictTelemetry.completion,'completed');
        assert.equal(report.telemetry.sha256,identity.telemetry.sha256);
        assert.equal(report.audioDiscovery.selected?.filename,'Mix.wav');
        assert.equal(discoverS3RecordingAudio(root,original).status,'refused');
        assert.equal(inspectS3RecordingHealth(root,original).status,'refused');
        console.log('R7C2B1 renamed session, exact audio paths, health and stale path refusal: PASS');

        const duplicate=path.join(root,'Duplicate');fs.mkdirSync(duplicate);
        fs.writeFileSync(path.join(duplicate,'session.json'),manifest);
        assert.equal(audio().status,'refused');assert.equal(wav().status,'refused');assert.equal(health().status,'refused');
        fs.rmSync(duplicate,{recursive:true});
        const flat=path.join(root,FILENAME);fs.writeFileSync(flat,DATA);
        assert.equal(audio().status,'refused');assert.equal(wav().status,'refused');assert.equal(health().status,'refused');
        fs.unlinkSync(flat);
        fs.writeFileSync(path.join(renamed,'session.json'),'{invalid');
        assert.equal(audio().status,'refused');assert.equal(wav().status,'refused');assert.equal(health().status,'refused');
        fs.writeFileSync(path.join(renamed,'session.json'),manifest);
        console.log('R7C2B1 duplicate UUID, legacy basename conflict and malformed identity refusal: PASS');

        const changed=Buffer.from(DATA.toString('utf8').replace('2000000000','3000000000'));
        assert.equal(changed.length,DATA.length);fs.writeFileSync(recording,changed);
        assert.equal(resolveS3RecordingSession(root,{sessionId:identity.sessionId}).status,'available');
        assert.equal(health().status,'refused');
        fs.writeFileSync(recording,DATA);
        assert.equal(health().status,'inspected');
        assert.deepEqual(fs.readFileSync(recording),DATA);
        assert.deepEqual(fs.readFileSync(path.join(renamed,'session.json')),manifest);
        assert.equal(fs.readFileSync(path.join(renamed,'Mix.wav'),'utf8'),'audio candidate');
        assert.deepEqual(fs.readdirSync(renamed).sort(),[FILENAME,'Mix.wav','session.json'].sort());
        console.log('R7C2B1 full health binding detects same-size changes, original files preserved: PASS');
        console.log('Stage S3-R7C2B1 session audio and health integration: PASS (hardware NONE)');
    } finally {fs.rmSync(root,{recursive:true,force:true});}
}
if(require.main===module){try{test();}catch(error){console.error('Stage S3-R7C2B1 FAILED:',error);process.exitCode=1;}}
