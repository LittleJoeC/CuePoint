import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { scanS3TrackRecovery } from './s3-track-recovery-detector';

// Anonymized synthetic recording exercising the real validated reader.
// No private paths or historical recording contents are committed.
const token = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const net = (name: string, library = 'Library A') => `net://${token}/${library}/Engine Library/Music/${name}.flac`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuepoint-track-recovery-'));
const file = path.join(dir, 'recording.jsonl');
let rows: Record<string, unknown>[] = [];
const add = (kind: string, fields: Record<string, unknown> = {}, generation = 1) => rows.push({kind, generation, localElapsedNs: String(Math.floor(rows.length/3)*1000000), ...fields});
const state = (deck: number, field: string, raw: unknown, deviceToken = token, generation = 1) => add('stateMap', {deviceToken,path:`/Engine/Deck${deck}/Track/${field}`,raw},generation);
const start = () => {rows=[];add('recordingStarted',{sourceSessionToken:7});add('connected',{deviceToken:token});};
const load = (deck: number, networkPath: string, title: string, artist = 'Fixture Artist') => {
    state(deck,'TrackNetworkPath',{string:networkPath});state(deck,'TrackName',{string:`/media/fixture/Engine Library/${networkPath.split('/Engine Library/')[1]}`});
    state(deck,'SongLoaded',{state:false});state(deck,'SongName',{string:title});state(deck,'ArtistName',{string:artist});state(deck,'SampleRate',{value:44100});state(deck,'SongLoaded',{state:true});
};
const callback = (deck: string, networkPath: string, title: string, artist: string) => add('trackLoaded',{deck:`1${deck}`,networkPath,title,artist,trackPath:networkPath.split('/Engine Library/')[1],dbSourceName:networkPath.split('/Engine Library/')[0]});
const scan = () => {
    const data=Buffer.from(rows.map(x=>JSON.stringify(x)).join('\r\n')+'\r\n');fs.writeFileSync(file,data);
    const result=scanS3TrackRecovery(file);
    assert.equal(result.telemetry.sha256,createHash('sha256').update(data).digest('hex'));
    assert.deepEqual(fs.readFileSync(file),data);
    for(const f of result.findings)for(const r of f.evidence){
        assert.equal(r.line,r.order+1);let v:unknown=JSON.parse(data.subarray(r.startByte,r.endByte).toString());
        assert.deepEqual(v,rows[r.order]);assert.equal(r.recordedElapsedNs,rows[r.order].localElapsedNs);
        if(r.nested)for(const key of r.nested.split('/').slice(1)){assert.ok(v!==null&&typeof v==='object'&&key in v);v=(v as Record<string,unknown>)[key];}
    }
    return result;
};
try {
    start();const a=net('same'), b=net('same','Library B');
    load(1,a,'Track A');load(2,b,'Track B');callback('B',b,'','');
    state(1,'TrackNetworkPath',-1);state(1,'TrackNetworkPath',{string:a});
    state(1,'TrackNetworkPath',{string:net('foreign')},other);state(1,'SongLoaded',{state:false},token,0);
    // Complete premature callback is diagnostic only.
    const c=net('complete');state(3,'TrackNetworkPath',{string:c});state(3,'SongLoaded',{state:false});callback('C',c,'Complete','Fixture Artist');state(3,'SongLoaded',{state:true});
    // A real unload does not add a missing transition.
    state(3,'SongLoaded',{state:false});state(3,'TrackNetworkPath',{string:''});
    add('finished');const r=scan();assert.equal(r.qualified,2);assert.equal(r.findings.length,2);assert.equal(r.prematureComplete,1);
    assert.deepEqual(r.findings.map(f=>[f.deck,f.type,f.networkPath]),[['A','missing_transition',a],['B','metadata_completion',b]]);
    assert.equal(r.findings[1].effective?.order,rows.findIndex(x=>x.kind==='trackLoaded'&&x.deck==='1B'));
    assert.deepEqual(scan(),r);const copy=path.join(dir,'renamed.jsonl');fs.copyFileSync(file,copy);assert.deepEqual(scanS3TrackRecovery(copy),r);
    console.log('Missing/incomplete transitions, independent libraries, complete callbacks, intervals, original bytes and portable stable IDs: PASS');

    start();load(1,a,'Track A');state(1,'SongName',{string:'Conflicting title'});
    state(2,'TrackNetworkPath',{string:b});state(2,'SongLoaded',{state:false});state(2,'SongLoaded',{state:true});
    load(3,c,'Track C');state(3,'TrackUri',{string:'streaming://unsupported'});
    const bad=scan();assert.equal(bad.qualified,0);assert.equal(bad.ambiguous,2);assert.equal(bad.insufficient,1);assert.ok(bad.findings.every(f=>f.effective===null&&!f.timingAuthorized));
    console.log('Conflicting metadata, incomplete identity and unsupported URI refusal: PASS');

    // Historical nowPlaying payloads can omit networkPath even though the
    // pinned StateMap observations already establish the loaded identity.
    start();load(1,a,'Track A');load(2,b,'Track B');callback('B',b,'','');
    const pathlessA=rows.length;add('nowPlaying',{deck:'1A',title:'Track A',artist:'Fixture Artist'});
    const pathlessB=rows.length;add('nowPlaying',{deck:'1B',title:'Track B',artist:'Fixture Artist'});
    const pathless=scan();assert.equal(pathless.qualified,2);assert.equal(pathless.ambiguous,0);
    assert.deepEqual(pathless.findings.map(f=>f.type),['missing_transition','metadata_completion']);
    // Neither pathless event is positive identity evidence or an anchor.
    assert.ok(pathless.findings.every(f=>f.evidence.every(e=>e.order!==pathlessA&&e.order!==pathlessB)));
    for(const payload of [
        {networkPath:b,title:'Track A',artist:'Fixture Artist'},
        {networkPath:'',title:'Track A',artist:'Fixture Artist'},
        {networkPath:null,title:'Track A',artist:'Fixture Artist'},
        {title:'Different title',artist:'Fixture Artist'},
        {title:'Track A',artist:'Different artist'},
        {title:'Track A'}
    ]) {
        start();load(1,a,'Track A');add('nowPlaying',{deck:'1A',...payload});
        const refused=scan();assert.equal(refused.qualified,0);assert.equal(refused.ambiguous,1);
    }
    start();load(1,a,'Track A');rows.pop(); // omit the positive SongLoaded
    add('nowPlaying',{deck:'1A',title:'Track A',artist:'Fixture Artist'});
    assert.equal(scan().qualified,0);
    start();load(1,a,'Track A');add('trackLoaded',{deck:'1A',title:'Track A',artist:'Fixture Artist'});
    assert.equal(scan().qualified,0); // Missing-path trackLoaded is not exempt.
    console.log('Pathless playback notification tolerance and real identity conflict refusal: PASS');

    start();load(1,a,'Track A');callback('A',a,'Track A','Fixture Artist');
    state(1,'SongLoaded',{state:false});state(1,'TrackName',{string:'/media/fixture/Engine Library/Music/same.flac'});
    state(1,'SongName',{string:'Track A'});state(1,'ArtistName',{string:'Fixture Artist'});state(1,'SampleRate',{value:48000});state(1,'SongLoaded',{state:true});
    assert.equal(scan().qualified,1);state(1,'SongLoaded',{state:false});state(1,'TrackNetworkPath',{string:''});assert.equal(scan().findings.length,1);
    console.log('Same-path reload and terminal unload separation: PASS');

    const initial=net('startup');
    const bootstrap=()=>add('bootstrapSnapshot',{schema:'StageS3-F9C4A3-bootstrap-v1',hostHrtimeNs:'104',sourceDeviceToken:token,sourceSessionToken:7,
        deckContexts:[{deck:'A',trackKey:null,seededTrackLoaded:false}],startupEvidence:[{deck:'A',count:4,omitted:0,admissionPhase:'confirmed',pinnedPath:true,observations:[
        {field:'TrackNetworkPath',observedHostHrtimeNs:'100',value:initial},
        {field:'SongLoaded',observedHostHrtimeNs:'101',value:true},
        {field:'trackLoaded',observedHostHrtimeNs:'102',value:initial,trackPathPresent:true},
        {field:'TrackNetworkPath',observedHostHrtimeNs:'103',value:null,ignoredInterval:-1}]}]});
    const playing=()=>add('nowPlaying',{deck:'1A',networkPath:initial,title:'Startup',artist:'Fixture Artist'});
    start();bootstrap();playing();load(1,a,'Track A');callback('A',a,'Track A','Fixture Artist');
    const good=scan();assert.equal(good.qualified,1);assert.equal(good.findings[0].type,'startup_identity');assert.equal(good.findings[0].effective?.order,2);assert.ok(good.findings[0].evidence.some(e=>e.nested));
    start();bootstrap();state(1,'SongLoaded',{state:false});playing();assert.equal(scan().qualified,0);
    start();bootstrap();add('nowPlaying',{deck:'1A',networkPath:a,title:'Different',artist:'Fixture Artist'});playing();assert.equal(scan().ambiguous,1);
    start();bootstrap();assert.equal(scan().insufficient,1);
    start();bootstrap();add('nowPlaying',{deck:'1A',title:'Startup',artist:'Fixture Artist'});assert.equal(scan().qualified,0);
    start();bootstrap();state(1,'SongName',{string:'Conflicting startup title'});playing();assert.equal(scan().ambiguous,1);
    start();bootstrap();rows[2].hostHrtimeNs='101';playing();assert.equal(scan().qualified,0);
    console.log('Startup nested evidence, delayed corroboration, contradictions and unload refusal: PASS');
    start();load(1,a,'Track A');add('connected',{deviceToken:other});callback('A',a,'Track A','Fixture Artist');assert.equal(scan().qualified,1);
    // Resource exhaustion must not present a partial list as a complete scan.
    start();for(let i=0;i<1025;i++){state(1,'TrackNetworkPath',{string:net(`missing-${i}`)});state(1,'SongLoaded',{state:true});}
    const limit=scan();assert.equal(limit.status,'limit_exceeded');assert.equal(limit.findings.length,0);
    console.log('Source boundary, bounded candidate inventory and fail-closed limit: PASS');
    console.log('R10 PRODUCTION DETECTOR TESTS PASSED');
} finally {fs.rmSync(dir,{recursive:true,force:true});}
