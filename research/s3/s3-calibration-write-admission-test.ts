import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { assertS3CalibrationWriteClear } from './s3-calibration-write-admission';
import { previewS3RecordingSync,saveS3RecordingSync,readS3RecordingSync } from './s3-recording-sync-contract';
import { previewS3RecordingSyncV2 } from './s3-recording-sync-v2';
import { saveS3RecordingSyncV2,readS3RecordingSyncVersioned,resolveS3VersionedSyncPath } from './s3-recording-sync-persistence';
import { captureS3VersionedCalibration,replaceS3VersionedCalibration } from './s3-recording-sync-replacement';
import { captureS3SavedCalibration,replaceS3ManualCalibration } from './s3-manual-calibration-replace';

async function test():Promise<void>{
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7e3b-')));
    const name='StageS3-2001-02-03T04-05-06-007Z-ab0001',dir=path.join(root,name),recording=path.join(dir,name+'.jsonl');
    const wav=path.join(dir,'Mix.wav'),sidecar=path.join(dir,'sync.json');
    const calibration=(offsetNs:string)=>({method:'manual_offset' as const,offsetNs,rateCorrectionPpb:0});
    const telemetry=[{kind:'recordingStarted',generation:1,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
        {kind:'finished',generation:1,recordsBeforeFinish:1,localElapsedNs:'4000000000'}].map(x=>JSON.stringify(x)).join('\n')+'\n';
    const pcm=Buffer.alloc(44+24000*2);
    pcm.write('RIFF');pcm.writeUInt32LE(pcm.length-8,4);pcm.write('WAVEfmt ',8);pcm.writeUInt32LE(16,16);
    pcm.writeUInt16LE(1,20);pcm.writeUInt16LE(1,22);pcm.writeUInt32LE(8000,24);pcm.writeUInt32LE(16000,28);
    pcm.writeUInt16LE(2,32);pcm.writeUInt16LE(16,34);pcm.write('data',36);pcm.writeUInt32LE(24000*2,40);
    const stamp=(file:string)=>{const s=fs.lstatSync(file,{bigint:true});return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':');};
    const inputs=()=>[recording,wav].map(file=>({file,stamp:stamp(file)}));
    const snapshot=()=>fs.readdirSync(dir).sort().map(file=>({file,bytes:fs.readFileSync(path.join(dir,file))}));
    const refused=/sync_unresolved_calibration_operation/;
    async function blocked(action:()=>Promise<void>):Promise<void>{
        for(const filename of ['sync.replace.lock','SYNC.REPLACE.LOCK','sync.pending-abandoned.tmp','SYNC.PENDING-ABANDONED.TMP']){
            const evidence=path.join(dir,filename);fs.writeFileSync(evidence,'unresolved original evidence',{flag:'wx'});
            const before=snapshot();await action();assert.deepEqual(snapshot(),before,'blocked write changed evidence');
            // Test fixture cleanup only. No production cleanup of uncertain evidence.
            fs.unlinkSync(evidence);
        }
    }
    try{
        fs.mkdirSync(dir);fs.writeFileSync(recording,telemetry);fs.writeFileSync(wav,pcm);
        const first=await previewS3RecordingSyncV2(root,recording,calibration('0'));
        await blocked(async()=>{
            assert.throws(()=>saveS3RecordingSync(root,recording,calibration('0')),refused);
            await assert.rejects(saveS3RecordingSyncV2(root,recording,first),refused);
            assert.ok(!fs.existsSync(sidecar));
        });
        console.log('R7E3B initial V1/V2 calibration saves refuse unresolved lock and pending evidence: PASS');
        const old=saveS3RecordingSync(root,recording,calibration('0'));
        const legacy=captureS3SavedCalibration(recording,old,stamp(sidecar));
        const revision=await captureS3VersionedCalibration(root,recording);
        const next=previewS3RecordingSync(root,recording,calibration('100000000'));
        await blocked(async()=>{
            assert.equal(readS3RecordingSync(root,recording).status,'available');
            await assert.rejects(replaceS3ManualCalibration(root,recording,legacy,next,inputs()),refused);
            await assert.rejects(replaceS3VersionedCalibration(root,recording,revision,next),refused);
        });
        const original=fs.readFileSync(sidecar),saved=await replaceS3ManualCalibration(root,recording,legacy,next,inputs());
        assert.deepEqual(fs.readFileSync(path.join(dir,saved.backupFilename)),original);
        assert.deepEqual(readS3RecordingSync(root,recording).sync,next);
        console.log('R7E3B legacy and version-aware replacement refuse unresolved evidence; normal legacy backup preserved: PASS');
        // A different audio file must retain its independent scoped sidecar.
        const second='Other.wav';fs.writeFileSync(path.join(dir,second),pcm);
        const alternate=await previewS3RecordingSyncV2(root,recording,calibration('0'),second);
        const scoped=resolveS3VersionedSyncPath(root,recording,second);assert.notEqual(scoped,sidecar);
        const primary=fs.readFileSync(sidecar);
        await blocked(async()=>{await assert.rejects(saveS3RecordingSyncV2(root,recording,alternate,second),refused);assert.ok(!fs.existsSync(scoped));});
        await saveS3RecordingSyncV2(root,recording,alternate,second);
        const r=await captureS3VersionedCalibration(root,recording,second),p=await previewS3RecordingSyncV2(root,recording,calibration('-100000000'),second);
        await blocked(async()=>{
            assert.equal((await readS3RecordingSyncVersioned(root,recording,second)).status,'available');
            await assert.rejects(replaceS3VersionedCalibration(root,recording,r,p,second),refused);
        });
        const previous=fs.readFileSync(scoped),replaced=await replaceS3VersionedCalibration(root,recording,r,p,second);
        assert.equal(replaced.lockCleanupPending,false);assert.deepEqual(fs.readFileSync(path.join(dir,replaced.backupFilename)),previous);
        assert.deepEqual((await readS3RecordingSyncVersioned(root,recording,second)).sync,p);assert.deepEqual(fs.readFileSync(sidecar),primary);
        assert.equal(fs.readFileSync(recording,'utf8'),telemetry);assert.deepEqual(fs.readFileSync(wav),pcm);
        assertS3CalibrationWriteClear(dir);
        console.log('R7E3B scoped V2 creation/replacement refusal, independent sidecars, backups and clean final state: PASS');
        console.log('Stage S3-R7E3B calibration write admission: PASS (hardware NONE)');
    }finally{fs.rmSync(root,{recursive:true,force:true});}
}
if(require.main===module)void test().catch(error=>{console.error('Stage S3-R7E3B FAILED:',error);process.exitCode=1;});
