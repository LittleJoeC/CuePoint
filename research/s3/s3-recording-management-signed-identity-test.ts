import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { readS3ManagementJournal, S3_MANAGEMENT_JOURNAL_DIRECTORY } from './s3-recording-management-journal';
import { parseS3ArtworkOperationEvidence, parseS3ArtworkPublicationIntent } from './s3-recording-artwork-operation-contract';
import { parseS3IdentityEstablishmentIntent, encodeS3ProposedIdentityManifest } from './s3-recording-identity-operation-contract';
import type { S3RecordingSessionIdentity } from './s3-recording-session-identity';
import { verifyS3FreshFile } from './s3-fresh-file-verification';

// R7F2: journal grammar must preserve the exact signed inode strings exposed
// by Node/Windows on a mapped NAS. No conversion to Number, normalization,
// or changes to the journal versions, canonical bytes or digest algorithms.
function test():void {
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7f2-signed-id-')),root=fs.realpathSync(temp);
    const id=randomUUID(),folderName='StageS3-2001-02-03T04-05-06-007Z-ab0001';
    const encode=(value:unknown)=>Buffer.from(JSON.stringify(value,null,2)+'\n','utf8');
    const hash=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex');
    const digest='a'.repeat(64),recordedUtc='2026-12-02T14:00:01.000Z';
    const identity:S3RecordingSessionIdentity={format:'StageS3-recording-session',version:1,sessionId:randomUUID(),createdUtc:'2026-12-02T14:00:00.000Z',
        telemetry:{filename:folderName+'.jsonl',bytes:193,sha256:digest}};
    const h={format:'StageS3-recording-management-journal',operationId:id,recordedUtc};
    const manifest=encodeS3ProposedIdentityManifest(identity);
    const plan=encode({format:'StageS3-artwork-publication-plan',version:1,operationId:id,observedTracks:1,capturedPreserved:0,
        candidateTracks:1,unavailableTracks:0,manifestObservedTracks:1,entries:[{name:'manifest.json',bytes:1,sha256:digest},
            {name:`recovered-${identity.sessionId}-1-${digest}.jpg`,bytes:1,sha256:digest}]});
    // Preserve canonical property order independently of object spread order.
    const header=(version:number,kind?:string)=>({format:h.format,version,operationId:id,recordedUtc,...(kind===undefined?{}:{kind})});
    const rename=(s:string)=>encode({...header(1),phase:'intent',kind:'rename',sourceFolder:folderName,destinationFolder:'Renamed fixture',identity,
        sourceDirectoryIdentity:s,inventorySha256:digest});
    const artwork=(s:string)=>encode({...header(2,'artwork_publication'),phase:'intent',folderName,directoryIdentity:s,identity,
        inventorySha256:digest,inventoryRevision:digest,assessmentRevision:digest,previewRevision:digest,metadataSha256:digest,
        telemetrySha256:digest,settingsRevision:digest,manifestSha256:digest,planSha256:hash(plan),planBytes:plan.length});
    const establish=(s:string)=>encode({...header(3,'identity_establishment'),phase:'intent',folderName,directoryIdentity:s,proposedIdentity:identity,
        inventorySha256:digest,inventoryRevision:digest,assessmentRevision:digest,manifestUtf8:manifest.toString('utf8'),manifestBytes:manifest.length,manifestSha256:hash(manifest)});
    const dir=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY,id),file=path.join(dir,'intent.json');
    const readRename=(s:string)=>{
        const bytes=rename(s);fs.writeFileSync(file,bytes);verifyS3FreshFile(file,bytes,16384);
        const result=readS3ManagementJournal(root,id);assert.deepEqual(fs.readFileSync(file),bytes);return result;
    };
    const staged=(intent:string,stage:string)=>{
        const ib=artwork(intent),sb=encode({...header(2,'artwork_publication'),phase:'staged',intentSha256:hash(ib),planSha256:hash(plan),stageDirectoryIdentity:stage});
        return parseS3ArtworkOperationEvidence(id,new Map([['intent.json',ib],['plan.json',plan],['staged.json',sb]]));
    };
    try {
        fs.mkdirSync(dir,{recursive:true});
        for(const s of ['0:0:0','207560421:3318093862483438756:16822','207560421:-3318093862483438756:16822','1:-9223372036854775808:3','1:-9223372036854775807:3']){
            const r=readRename(s);assert.equal(r.status,'prepared');if(r.status!=='prepared')throw Error(r.reason??'rename refused');
            assert.equal(r.evidence.intent.sourceDirectoryIdentity,s);assert.deepEqual(encode(r.evidence.intent),rename(s));
            assert.equal(r.evidence.contentSha256,hash(JSON.stringify([hash(rename(s)),null,null])));
            const a=parseS3ArtworkPublicationIntent(artwork(s),id);assert.equal(a.directoryIdentity,s);assert.deepEqual(encode(a),artwork(s));
            const v=staged(s,s);assert.equal(v.status,'staged');assert.equal(v.staged?.stageDirectoryIdentity,s);
            const i=parseS3IdentityEstablishmentIntent(establish(s),id);assert.equal(i.directoryIdentity,s);assert.deepEqual(encode(i),establish(s));
        }
        assert.notEqual(staged('1:-9223372036854775808:3','1:2:3').contentSha256,staged('1:-9223372036854775807:3','1:2:3').contentSha256);
        console.log('R7F2 V1 rename, V2 artwork intent/stage and V3 identity: exact positive and signed inode strings, canonical bytes and hash distinction: PASS');
        for(const s of ['1:-0:3','1:-01:3','1:+2:3','1:02:3','-1:2:3','1:2:-3','1: 2:3','1:2:3\n','1:2:3:4','1:-'+ '9'.repeat(41)+':3']){
            assert.equal(readRename(s).status,'refused',s);
            assert.throws(()=>parseS3ArtworkPublicationIntent(artwork(s),id),/invalid_directory_identity/,s);
            assert.throws(()=>staged('1:2:3',s),/invalid_directory_identity/,s);
            assert.throws(()=>parseS3IdentityEstablishmentIntent(establish(s),id),/invalid_directory_identity/,s);
        }
        console.log('R7F2 malformed signs, noncanonical digits, invalid components and overlong inode refusal across all journal versions: PASS');
        console.log('Stage S3-R7F2 signed filesystem identity journal contract: PASS (hardware NONE)');
    }finally{fs.rmSync(temp,{recursive:true,force:true});}
}
if(require.main===module){try{test();}catch(error){console.error('Stage S3-R7F2 signed filesystem identity FAILED:',error);process.exitCode=1;}}
