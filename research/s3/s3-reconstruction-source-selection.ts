import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { scanS3RecordingSessions } from './s3-recording-session-resolver';
import { selectS3SupportedRecordingAudio } from './s3-supported-recording-audio';
import type { S3SupportedAudioSelection } from './s3-supported-recording-audio';

// Display-only discovery. The source selector is never a path, and candidate
// format hints are not decoder qualification, calibration or publication evidence.
export type S3ReconstructionSourceSelection = Readonly<{
    status:'available'; recordings:readonly Readonly<{name:string;folderName:string|null;bytes:number}>[];
    refusedCount:number; audio:Readonly<{owner:string;status:S3SupportedAudioSelection['status'];reason:string|null;
        candidates:readonly Readonly<{filename:string;bytes:number;formatHint:'wav'|'flac'}>[]}>|null;
}> | Readonly<{status:'refused';reason:string}>;

export function listS3ReconstructionSources(root:string,owner:string|null):S3ReconstructionSourceSelection {
    const catalog=scanS3RecordingSessions(root);
    if(catalog.status!=='available')return {status:'refused',reason:catalog.reason??'recording_catalog_unavailable'};
    const recordings=catalog.entries.map(({name,folderName,bytes})=>({name,folderName,bytes}));
    let audio:Extract<S3ReconstructionSourceSelection,{status:'available'}>['audio']=null;
    if(owner!==null){
        const session=catalog.entries.find(e=>e.name===owner);
        if(!session||session.folderName===null)audio={owner,status:'refused',reason:'audio_owner_unavailable',candidates:[]};
        else {
            const result=selectS3SupportedRecordingAudio(root,session.fullPath);
            audio={owner,status:result.status,reason:result.reason,candidates:result.status==='refused'?[]:
                result.candidates.map(({filename,bytes,formatHint})=>({filename,bytes,formatHint}))};
        }
    }
    return {status:'available',recordings,refusedCount:catalog.refusals.length,audio};
}

function test():void {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'s3-r9c-sources-'));
    const a='StageS3-2001-01-01T01-00-00-000Z-aa0001',b='StageS3-2001-01-01T02-00-00-000Z-aa0002';
    try {
        for(const stem of [a,b]){fs.mkdirSync(path.join(root,stem));fs.writeFileSync(path.join(root,stem,stem+'.jsonl'),'{}\n');}
        const flat='StageS3-legacy.jsonl';fs.writeFileSync(path.join(root,flat),'{}\n');
        const dir=path.join(root,a);
        for(const filename of ['Mix.wav','Mix.flac','Mix.mp3'])fs.writeFileSync(path.join(dir,filename),'candidate only');
        const r=listS3ReconstructionSources(root,a+'.jsonl');assert.equal(r.status,'available');
        if(r.status!=='available')throw Error('catalog refused');
        assert.deepEqual(r.recordings.map(x=>x.name).sort(),[a+'.jsonl',b+'.jsonl',flat].sort());
        assert.equal(r.audio?.status,'ambiguous');
        assert.deepEqual(r.audio?.candidates.map(x=>x.filename),['Mix.flac','Mix.wav']);
        assert.ok(!JSON.stringify(r).includes(root));
        const empty=listS3ReconstructionSources(root,b+'.jsonl');assert.ok(empty.status==='available'&&empty.audio?.status==='missing');
        for(const owner of [flat,'../Mix.wav','missing.jsonl']){
            const refused=listS3ReconstructionSources(root,owner);
            assert.ok(refused.status==='available'&&refused.audio?.status==='refused'&&refused.audio.candidates.length===0);
        }
        const listing=listS3ReconstructionSources(root,null);assert.ok(listing.status==='available'&&listing.audio===null);
        assert.equal(fs.readFileSync(path.join(dir,'Mix.wav'),'utf8'),'candidate only');
        assert.equal(fs.readFileSync(path.join(dir,a+'.jsonl'),'utf8'),'{}\n');
        console.log('R9C reconstruction source selection: PASS (read-only catalog, WAV/FLAC candidates, exact owner, no path exposure)');
    }finally{fs.rmSync(root,{recursive:true,force:true});}
}
if(require.main===module){try{test();}catch(error){console.error('R9C reconstruction source selection FAILED:',error);process.exitCode=1;}}
