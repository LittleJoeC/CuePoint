import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { parseS3RecordingSessionIdentity } from './s3-recording-session-identity';
import type { S3RecordingSessionIdentity } from './s3-recording-session-identity';
import { encodeS3IdentityOperationRecord as encode,hashS3IdentityOperationRecord as hash,encodeS3ProposedIdentityManifest,
    parseS3IdentityEstablishmentIntent,parseS3IdentityOperationEvidence,S3_IDENTITY_OPERATION_RECORD_MAX_BYTES } from './s3-recording-identity-operation-contract';
import { parseS3ArtworkOperationEvidence } from './s3-recording-artwork-operation-contract';

function test():void{
    const id=randomUUID(),folderName='StageS3-2001-02-03T04-05-06-007Z-ab0001',source=Buffer.from('synthetic telemetry binding only\n');
    const proposedIdentity:S3RecordingSessionIdentity={format:'StageS3-recording-session',version:1,sessionId:randomUUID(),createdUtc:'2026-12-02T14:00:00.000Z',
        telemetry:{filename:folderName+'.jsonl',bytes:source.length,sha256:hash(source)}};
    const manifest=encodeS3ProposedIdentityManifest(proposedIdentity);
    assert.ok(manifest.equals(Buffer.from(JSON.stringify(proposedIdentity,null,2)+'\n')));
    assert.deepEqual(parseS3RecordingSessionIdentity(manifest),proposedIdentity);
    const h={format:'StageS3-recording-management-journal',version:3,operationId:id,recordedUtc:'2026-12-02T14:00:01.000Z',kind:'identity_establishment'};
    const digest='a'.repeat(64),intent={...h,phase:'intent',folderName,directoryIdentity:'1:2:3',proposedIdentity,
        inventorySha256:digest,inventoryRevision:digest,assessmentRevision:digest,manifestUtf8:manifest.toString('utf8'),manifestBytes:manifest.length,manifestSha256:hash(manifest)};
    const ib=encode(intent),ih=hash(ib),attempt={...h,phase:'attempt',intentSha256:ih},ab=encode(attempt),ah=hash(ab);
    const settlement={...h,phase:'settlement',intentSha256:ih,attemptSha256:ah,outcome:'completed',establishedSessionId:proposedIdentity.sessionId};
    const sb=encode(settlement),prepared=new Map([['intent.json',ib]]),attempted=new Map(prepared).set('attempt.json',ab),settled=new Map(attempted).set('settlement.json',sb);
    const parse=(files:ReadonlyMap<string,Buffer>)=>parseS3IdentityOperationEvidence(id,files);
    const replace=(files:ReadonlyMap<string,Buffer>,name:string,value:unknown)=>new Map(files).set(name,encode(value));
    const a=parse(prepared),b=parse(attempted),c=parse(settled);
    assert.equal(a.status,'prepared');assert.equal(a.settlement,null);assert.equal(b.status,'attempted');assert.equal(c.status,'settled');
    assert.deepEqual(a.intent.proposedIdentity,proposedIdentity);assert.equal(c.settlement?.establishedSessionId,proposedIdentity.sessionId);
    assert.deepEqual(parseS3IdentityEstablishmentIntent(ib,id),a.intent);assert.ok(Buffer.from(c.intent.manifestUtf8,'utf8').equals(manifest));
    assert.equal(c.contentSha256,hash(JSON.stringify([h.format,3,h.kind,ih,ah,hash(sb)])));
    assert.notEqual(c.contentSha256,hash(JSON.stringify([ih,ah,hash(sb)])));
    assert.equal(parse(new Map([...settled].reverse())).contentSha256,c.contentSha256);
    assert.ok(Object.isFrozen(c)&&Object.isFrozen(c.intent)&&Object.isFrozen(c.intent.proposedIdentity)&&Object.isFrozen(c.intent.proposedIdentity.telemetry));
    const cancelled=replace(prepared,'settlement.json',{...settlement,attemptSha256:null,outcome:'not_attempted',establishedSessionId:null});
    const unsuccessful=replace(attempted,'settlement.json',{...settlement,outcome:'not_created',establishedSessionId:null});
    for(const r of [parse(cancelled),parse(unsuccessful)]){
        assert.equal(r.status,'settled');assert.equal(r.settlement?.establishedSessionId,null);assert.deepEqual(r.intent.proposedIdentity,proposedIdentity);
        assert.notEqual(r.contentSha256,c.contentSha256);
    }
    assert.equal(parse(cancelled).settlement?.outcome,'not_attempted');assert.equal(parse(unsuccessful).settlement?.outcome,'not_created');
    console.log('R7E3A1 V3 canonical proposal, exact V1 manifest, phase chain and unsuccessful/established identity distinction: PASS');

    const invalid=[
        new Map<string,Buffer>(),new Map([['attempt.json',ab]]),new Map(settled).set('extra.json',ib),
        new Map(prepared).set('intent.json',Buffer.alloc(S3_IDENTITY_OPERATION_RECORD_MAX_BYTES+1)),
        new Map(prepared).set('intent.json',Buffer.concat([ib,Buffer.from('\n')])),
        new Map(prepared).set('intent.json',Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),ib])),
        new Map(prepared).set('intent.json',Buffer.from([0xff,0xfe])),
        new Map(prepared).set('intent.json',Buffer.from(ib.toString().replace('"version": 3,','"version": 3,\n  "version": 3,'))),
        replace(prepared,'intent.json',{...intent,version:1}),replace(prepared,'intent.json',{...intent,version:2}),
        replace(prepared,'intent.json',{...intent,kind:'artwork_publication'}),replace(prepared,'intent.json',{...intent,operationId:randomUUID()}),
        replace(prepared,'intent.json',{...intent,recordedUtc:'2026-02-30T14:00:01.000Z'}),
        replace(prepared,'intent.json',{...intent,folderName:'../escape'}),replace(prepared,'intent.json',{...intent,folderName:'Other'}),
        replace(prepared,'intent.json',{...intent,directoryIdentity:'1:2:3\n'}),replace(prepared,'intent.json',{...intent,inventorySha256:'invalid'}),
        replace(prepared,'intent.json',{...intent,assessmentRevision:'invalid'}),replace(prepared,'intent.json',{...intent,inventoryRevision:'invalid'}),
        replace(prepared,'intent.json',{...intent,proposedIdentity:{...proposedIdentity,sessionId:id}}),
        replace(prepared,'intent.json',{...intent,proposedIdentity:{...proposedIdentity,sessionId:randomUUID()}}),
        replace(prepared,'intent.json',{...intent,manifestUtf8:manifest.toString()+'\n',manifestBytes:manifest.length+1,manifestSha256:hash(Buffer.concat([manifest,Buffer.from('\n')]))}),
        replace(prepared,'intent.json',{...intent,manifestBytes:manifest.length+1}),replace(prepared,'intent.json',{...intent,manifestSha256:digest}),
        replace(attempted,'attempt.json',{...attempt,intentSha256:digest}),replace(attempted,'attempt.json',{...attempt,phase:'settlement'}),
        replace(settled,'settlement.json',{...settlement,intentSha256:digest}),replace(settled,'settlement.json',{...settlement,attemptSha256:null}),
        replace(settled,'settlement.json',{...settlement,establishedSessionId:randomUUID()}),replace(settled,'settlement.json',{...settlement,establishedSessionId:null}),
        replace(attempted,'settlement.json',{...settlement,outcome:'not_created'}),
        replace(attempted,'settlement.json',{...settlement,outcome:'not_attempted',establishedSessionId:null}),
        replace(prepared,'settlement.json',{...settlement,attemptSha256:null}),
        replace(prepared,'settlement.json',{...settlement,attemptSha256:null,outcome:'not_created',establishedSessionId:null}),
        replace(prepared,'settlement.json',{...settlement,attemptSha256:null,outcome:'not_attempted'})
    ];
    for(const records of invalid)assert.throws(()=>parse(records));
    assert.throws(()=>parseS3IdentityOperationEvidence('../escape',prepared));assert.throws(()=>parseS3IdentityOperationEvidence(randomUUID(),prepared));
    assert.throws(()=>parseS3ArtworkOperationEvidence(id,settled));
    // Parsing never changes caller bytes. No physical identity was created.
    assert.ok(prepared.get('intent.json')!.equals(encode(intent)));assert.ok(settled.get('attempt.json')!.equals(encode(attempt)));
    assert.ok(settled.get('settlement.json')!.equals(encode(settlement)));
    console.log(`R7E3A1 ${invalid.length} malformed, conflicting, cross-version and invalid-phase record-set refusals: PASS`);
    console.log('Stage S3-R7E3A1 identity operation journal contract: PASS (hardware NONE; no filesystem mutation)');
}
if(require.main===module){try{test();}catch(error){console.error('Stage S3-R7E3A1 FAILED:',error);process.exitCode=1;}}
