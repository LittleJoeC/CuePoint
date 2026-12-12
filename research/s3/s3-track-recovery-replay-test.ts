import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { StageS3OfflineRecordingReplay } from './s3-offline-recording-replay';
import { S3_RECOVERED_TRACK_PROVENANCE, copyS3AdmittedTrackRecoveryCompanion } from './s3-track-recovery-replay';
import { scanS3TrackRecoveryValidation, prepareS3TrackRecoveryRevision, admitS3TrackRecoveryCompanion,
    s3TrackRecoveryCompanionFilename } from './s3-track-recovery-companion';

// Actual indexed reducer and scanner. Writes only disposable synthetic inputs;
// production mutation APIs remain inaccessible to the test/benchmark CLI.
function test():void {
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cuepoint-recovered-replay-')));
    const file=path.join(root,'StageS3-2026-01-01T00-00-00-000Z-abcdef.jsonl');
    const companion=path.join(root,s3TrackRecoveryCompanionFilename(path.basename(file)));
    const token='11111111-1111-4111-8111-111111111111',other='22222222-2222-4222-8222-222222222222';
    const rows:Record<string,unknown>[]=[];
    const add=(kind:string,fields:Record<string,unknown>={})=>{
        const time=String(Math.floor(rows.length/3)*1_000_000);
        rows.push({kind,generation:1,localElapsedNs:time,...fields});return BigInt(time);
    };
    const net=(name:string,library='Library A')=>`net://${token}/${library}/Engine Library/Music/${name}.flac`;
    const state=(deck:number,field:string,raw:unknown,deviceToken=token,generation=1)=>add('stateMap',{deviceToken,path:`/Engine/Deck${deck}/Track/${field}`,raw,generation});
    const load=(deck:number,key:string,title:string,callback=false)=>{
        state(deck,'TrackNetworkPath',{string:key});state(deck,'TrackName',{string:`/media/fixture/Engine Library/${key.split('/Engine Library/')[1]}`});
        state(deck,'SongLoaded',{state:false});
        if(callback)add('trackLoaded',{deck:`1${'ABCD'[deck-1]}`,networkPath:key,trackPath:key.split('/Engine Library/')[1],dbSourceName:key.split('/Engine Library/')[0],title:'',artist:''});
        state(deck,'SongName',{string:title});state(deck,'ArtistName',{string:'Artist'});state(deck,'SampleRate',{value:44100});
        return state(deck,'SongLoaded',{state:true});
    };
    const start=net('Startup'),alpha=net('Alpha'),beta=net('Beta','Library B');
    const read=(enabled=true,source=file)=>new StageS3OfflineRecordingReplay(source,true,'indexed',undefined,enabled?null:undefined);
    const snapshot=(replay:StageS3OfflineRecordingReplay,time:bigint)=>{replay.seekTo(time);return replay.snapshot();};
    try{
        add('recordingStarted',{sourceSessionToken:7});add('connected',{deviceToken:token});
        add('bootstrapSnapshot',{schema:'StageS3-F9C4A3-bootstrap-v1',sourceDeviceToken:token,sourceSessionToken:7,hostHrtimeNs:'104',
            deckContexts:[{deck:'C',trackKey:null,seededTrackLoaded:false}],startupEvidence:[{deck:'C',count:3,omitted:0,admissionPhase:'confirmed',pinnedPath:true,observations:[
                {field:'TrackNetworkPath',observedHostHrtimeNs:'100',value:start},
                {field:'SongLoaded',observedHostHrtimeNs:'101',value:true},
                {field:'trackLoaded',observedHostHrtimeNs:'102',value:start,trackPathPresent:true}]}]});
        add('nowPlaying',{deck:'1C',networkPath:start,title:'Startup',artist:'Artist'});
        add('stateMap',{deviceToken:token,path:'/Mixer/CH1faderPosition',raw:{value:0.635}});
        add('stateMap',{deviceToken:token,path:'/Mixer/CrossfaderPosition',raw:{value:1.27}});
        add('beatInfo',{deviceToken:token,deck:'A',beat:4,bpm:120,samplesRaw:44100,verifiedLive:true});
        const a=load(1,alpha,'Alpha');const b=load(2,beta,'Beta',true);
        add('nowPlaying',{deck:'1A',title:'Alpha',artist:'Artist'});
        add('beatInfo',{deviceToken:token,deck:'B',beat:8,bpm:128,samplesRaw:88200,verifiedLive:false});
        // Cross a retained checkpoint, including equal-timestamp event order.
        for(let i=0;i<1100;i++)add('fixture');
        const held=add('fixture');
        state(1,'SongLoaded',{state:false},other);state(1,'SongLoaded',{state:false},token,0);
        const foreign=add('fixture');
        const unload=state(1,'SongLoaded',{state:false});state(1,'TrackNetworkPath',{string:''});
        const replacement=net('Original next');state(2,'TrackNetworkPath',{string:replacement});
        state(2,'SongLoaded',{state:false});add('trackLoaded',{deck:'1B',networkPath:replacement,trackPath:'Music/Original next.flac',
            dbSourceName:replacement.split('/Engine Library/')[0],title:'Original next',artist:'Artist'});state(2,'SongLoaded',{state:true});
        const end=add('finished');
        const original=Buffer.from(rows.map(r=>JSON.stringify(r)).join('\r\n')+'\r\n');fs.writeFileSync(file,original);
        const c=scanS3TrackRecoveryValidation(file,null),q=c.scan.findings.filter(f=>f.status==='qualified');
        assert.equal(q.length,3);assert.equal(c.scan.prematureComplete,1);
        const baseline=read(false),uncorrected=read();assert.equal(uncorrected.trackRecovery?.scan?.qualified,3);
        assert.equal(uncorrected.trackRecovery?.accepted,null);
        for(const t of [0n,a,b,held,end])assert.deepEqual(snapshot(uncorrected,t),snapshot(baseline,t));
        const next=prepareS3TrackRecoveryRevision(c,null,{revision:0,sha256:null},{action:'apply',correctionIds:q.map(x=>x.id)},randomUUID(),'2026-01-01T00:00:00.000Z');
        fs.writeFileSync(companion,next,{flag:'wx'});assert.throws(()=>uncorrected.assertTrackRecoveryCurrent(),/revision_changed/);
        const fixed=read();assert.equal(fixed.trackRecovery?.accepted?.companion.corrections.length,3);
        assert.equal(fixed.trackRecovery?.status,'ready');assert.equal(fixed.eventCount,rows.length);
        assert.equal(snapshot(fixed,0n).decks[2].title,'Startup');
        assert.equal(snapshot(fixed,a-1n).decks[0].title,null);
        const after=snapshot(fixed,held);assert.equal(after.decks[0].title,'Alpha');assert.equal(after.decks[1].title,'Beta');assert.equal(after.decks[2].title,'Startup');
        assert.ok(after.decks.slice(0,3).every(d=>d.trackProvenance===S3_RECOVERED_TRACK_PROVENANCE&&d.positionSeconds===null));
        const raw=snapshot(baseline,held);
        for(const [i,d] of after.decks.entries()){
            for(const key of ['beat','bpm','samplesRaw','beatAgeMs','beatStatus','faderPosition'] as const)assert.equal(d[key],raw.decks[i][key]);
        }
        assert.equal(after.crossfaderPosition,raw.crossfaderPosition);assert.equal(after.processedEvents,raw.processedEvents);
        assert.equal(snapshot(fixed,foreign).decks[0].trackKey,alpha);
        assert.equal(snapshot(fixed,unload).decks[0].trackKey,null);
        assert.equal(snapshot(fixed,end).decks[1].trackKey,replacement);
        assert.equal(fixed.snapshot().recordingComplete,true);assert.equal(fixed.snapshot().totalEvents,rows.length);
        for(const t of [0n,a,b,held,foreign,unload,end]){
            const forward=read();forward.advanceTo(t);assert.deepEqual(snapshot(fixed,t),forward.snapshot());
        }
        console.log('R10 indexed detection, all correction types, original timing/mixer/event preservation and forward/backward checkpoint parity: PASS');
        // Copy exactly the admitted revision into a self-contained independent
        // segment folder. Admission uses the copied bytes, not original paths.
        const segment=path.join(root,'segment');fs.mkdirSync(segment);
        const target=path.join(segment,path.basename(file));fs.copyFileSync(file,target);
        const copied=copyS3AdmittedTrackRecoveryCompanion(file,target,c.recordingIdentity);
        assert.equal(copied.sha256,admitS3TrackRecoveryCompanion(next,c).sha256);assert.equal(copied.warning,null);
        const independent=read(true,target);assert.deepEqual(snapshot(independent,held),after);
        const restored=prepareS3TrackRecoveryRevision(c,next,{revision:1,sha256:copied.sha256},{action:'restore_uncorrected'},randomUUID(),'2026-01-01T00:00:01.000Z');
        fs.writeFileSync(companion,restored);assert.throws(()=>fixed.assertTrackRecoveryCurrent());assert.throws(()=>fixed.snapshot(),/invalidated/);
        const reversed=read();assert.equal(reversed.trackRecovery?.accepted?.companion.revision,2);
        assert.deepEqual(snapshot(reversed,held),raw);assert.deepEqual(snapshot(independent,held),after);
        fs.writeFileSync(companion,'invalid');const invalid=read();assert.equal(invalid.trackRecovery?.status,'unavailable');
        assert.deepEqual(snapshot(invalid,held),raw);
        assert.equal(copyS3AdmittedTrackRecoveryCompanion(file,target,c.recordingIdentity).sha256,null);
        assert.deepEqual(fs.readFileSync(file),original);assert.deepEqual(fs.readFileSync(target),original);
        console.log('R10 independent copied companion, reversal, stale revision refusal and invalid companion fallback: PASS');
    }finally{fs.rmSync(root,{recursive:true,force:true});}
}
// Exercise the real reducer with original lifecycle and timing observations.
// In particular, fresh means packet freshness, not identity association.
function recoveredTimingTest():void {
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cuepoint-recovered-timing-')));
    const file=path.join(root,'StageS3-2026-01-02T00-00-00-000Z-abcdef.jsonl');
    const companion=path.join(root,s3TrackRecoveryCompanionFilename(path.basename(file)));
    const token='11111111-1111-4111-8111-111111111111',foreign='22222222-2222-4222-8222-222222222222';
    const rows:Record<string,unknown>[]=[];
    let time=0n;
    const add=(kind:string,fields:Record<string,unknown>={},delta=1_000_000n)=>{
        time+=delta;rows.push({kind,generation:1,localElapsedNs:String(time),...fields});return time-1_000_000n;
    };
    const net=(name:string)=>`net://${token}/Library/Engine Library/Music/${name}.flac`;
    const state=(deck:number,field:string,raw:unknown)=>add('stateMap',{deviceToken:token,path:`/Engine/Deck${deck}/Track/${field}`,raw});
    const beat=(deck:string,samplesRaw:number,extra:Record<string,unknown>={},delta=1_000_000n)=>
        add('beatInfo',{deviceToken:token,deck,beat:8,bpm:120,samplesRaw,verifiedLive:true,...extra},delta);
    const announce=(deck:number,name:string)=>{
        state(deck,'TrackNetworkPath',{string:net(name)});
        state(deck,'TrackName',{string:`/media/fixture/Engine Library/Music/${name}.flac`});
        state(deck,'SongLoaded',{state:false});
    };
    const loadMetadata=(deck:number,title:string)=>{
        state(deck,'SongName',{string:title});state(deck,'ArtistName',{string:'Artist'});state(deck,'SampleRate',{value:44100});
    };
    const read=(source=file)=>new StageS3OfflineRecordingReplay(source,true,'indexed',undefined,null);
    try{
        add('recordingStarted',{sourceSessionToken:7});add('connected',{deviceToken:token});
        beat('C',300000);
        const startup=add('bootstrapSnapshot',{schema:'StageS3-F9C4A3-bootstrap-v1',sourceDeviceToken:token,sourceSessionToken:7,hostHrtimeNs:'104',
            deckContexts:[{deck:'C',trackKey:null,seededTrackLoaded:false}],startupEvidence:[{deck:'C',count:3,omitted:0,admissionPhase:'confirmed',pinnedPath:true,observations:[
                {field:'TrackNetworkPath',observedHostHrtimeNs:'100',value:net('Startup')},
                {field:'SongLoaded',observedHostHrtimeNs:'101',value:true},
                {field:'trackLoaded',observedHostHrtimeNs:'102',value:net('Startup'),trackPathPresent:true}]}]});
        add('nowPlaying',{deck:'1C',networkPath:net('Startup'),title:'Startup',artist:'Artist'});
        const startupPacket=beat('C',44100);
        announce(1,'Alpha');loadMetadata(1,'Alpha');
        beat('A',999999); // before the original positive load, still fresh
        const missing=add('stateMap',{deviceToken:token,path:'/Engine/Deck1/Track/SongLoaded',raw:{state:true}},0n);
        const valid=beat('A',88200);
        const foreignPacket=beat('A',999999,{deviceToken:foreign});
        const wrongGeneration=beat('A',999999,{generation:0});
        const invalid=beat('A',-1);
        const unverified=beat('A',90000,{verifiedLive:false});
        const unscoped=beat('A',91000,{generation:null});
        const validAgain=beat('A',92000);
        const stale=add('fixture',{},600_000_000n);
        const freshAgain=beat('A',93000);
        // Metadata completion can be later than the original callback AND
        // positive load. A packet between positive load and final metadata
        // must survive completion without a synthetic load/reset.
        announce(2,'Beta');
        add('trackLoaded',{deck:'1B',networkPath:net('Beta'),trackPath:'Music/Beta.flac',dbSourceName:`net://${token}/Library`,title:'',artist:''});
        state(2,'SongName',{string:'Beta'});state(2,'SampleRate',{value:44100});
        state(2,'SongLoaded',{state:true});
        const beforeCompletion=beat('B',132300);
        const completion=state(2,'ArtistName',{string:'Artist'});
        // Keep timing fresh while crossing retained checkpoints.
        for(let i=0;i<1100;i++)add('fixture',{},100n);
        const checkpoint=add('fixture');
        const unload=state(1,'SongLoaded',{state:false});
        state(1,'TrackNetworkPath',{string:''});
        const replacement=state(2,'TrackNetworkPath',{string:net('Ordinary')});
        state(2,'SongLoaded',{state:false});
        add('trackLoaded',{deck:'1B',networkPath:net('Ordinary'),trackPath:'Music/Ordinary.flac',dbSourceName:`net://${token}/Library`,title:'Ordinary',artist:'Artist'});
        state(2,'SongLoaded',{state:true});const ordinary=beat('B',176400);
        const newScope=add('recordingStarted',{generation:2,sourceSessionToken:8});add('connected',{generation:2,deviceToken:token});
        beat('C',40000,{generation:2});const end=add('finished',{generation:2});
        const original=Buffer.from(rows.map(r=>JSON.stringify(r)).join('\n')+'\n');fs.writeFileSync(file,original);
        const c=scanS3TrackRecoveryValidation(file,null),q=c.scan.findings.filter(f=>f.status==='qualified');
        assert.equal(q.length,3);assert.deepEqual(new Set(q.map(f=>f.type)),new Set(['startup_identity','missing_transition','metadata_completion']));
        const next=prepareS3TrackRecoveryRevision(c,null,{revision:0,sha256:null},{action:'apply',correctionIds:q.map(f=>f.id)},randomUUID(),'2026-01-02T00:00:00.000Z');
        fs.writeFileSync(companion,next,{flag:'wx'});
        const fixed=read();assert.equal(fixed.trackRecovery?.status,'ready');
        const at=(t:bigint,deck:number)=>{fixed.seekTo(t);return fixed.snapshot().decks[deck];};
        assert.equal(at(startup,2).beatStatus,'fresh_verified');assert.equal(at(startup,2).recoveredTimingAssociated,false);
        assert.equal(at(startupPacket,2).recoveredTimingAssociated,true);
        assert.equal(at(missing,0).samplesRaw,999999);assert.equal(at(missing,0).beatStatus,'fresh_verified');assert.equal(at(missing,0).recoveredTimingAssociated,false);
        for(const t of [valid,foreignPacket,wrongGeneration]){assert.equal(at(t,0).recoveredTimingAssociated,true);assert.equal(at(t,0).samplesRaw,88200);}
        for(const t of [invalid,unverified,unscoped,stale])assert.equal(at(t,0).recoveredTimingAssociated,false);
        for(const t of [validAgain,freshAgain])assert.equal(at(t,0).recoveredTimingAssociated,true);
        assert.equal(at(beforeCompletion,1).trackProvenance,'live_event_session_inferred');
        assert.equal(at(completion,1).trackProvenance,S3_RECOVERED_TRACK_PROVENANCE);
        assert.equal(at(completion,1).samplesRaw,132300);assert.equal(at(completion,1).recoveredTimingAssociated,true);
        assert.equal(at(checkpoint,1).recoveredTimingAssociated,true);assert.ok(fixed.seekDiagnostics.checkpoints>0);
        assert.equal(at(unload,0).trackKey,null);assert.equal(at(replacement,1).trackKey,null);
        assert.equal(at(ordinary,1).trackProvenance,'live_event_session_inferred');assert.equal(at(ordinary,1).recoveredTimingAssociated,undefined);
        assert.equal(at(newScope,2).trackKey,null);assert.equal(at(end,2).recoveredTimingAssociated,undefined);
        const times=[startup,startupPacket,missing,valid,foreignPacket,wrongGeneration,invalid,unverified,unscoped,validAgain,stale,freshAgain,beforeCompletion,completion,checkpoint,unload,replacement,ordinary,newScope,end];
        const forward=read(),baseline=new StageS3OfflineRecordingReplay(file,true,'indexed');
        for(const t of times){
            forward.advanceTo(t);fixed.seekTo(t);baseline.seekTo(t);
            assert.deepEqual(fixed.snapshot(),forward.snapshot());assert.deepEqual(fixed.snapshot(),fixed.snapshot()); // pause
            for(const [i,d] of fixed.snapshot().decks.entries())for(const key of ['beat','bpm','samplesRaw','beatAgeMs','beatStatus','faderPosition','positionSeconds'] as const)
                assert.equal(d[key],baseline.snapshot().decks[i][key]);
        }
        for(const t of [...times].reverse()){fixed.seekTo(t);const independent=read();independent.advanceTo(t);assert.deepEqual(fixed.snapshot(),independent.snapshot());}
        const segment=path.join(root,'segment');fs.mkdirSync(segment);const target=path.join(segment,path.basename(file));fs.copyFileSync(file,target);
        const copy=copyS3AdmittedTrackRecoveryCompanion(file,target,c.recordingIdentity);assert.ok(copy.sha256);
        const copied=read(target);copied.seekTo(checkpoint);assert.equal(copied.snapshot().decks[1].recoveredTimingAssociated,true);
        copied.reset();copied.seekTo(missing);assert.equal(copied.snapshot().decks[0].recoveredTimingAssociated,false);
        const restored=prepareS3TrackRecoveryRevision(c,next,{revision:1,sha256:copy.sha256},{action:'restore_uncorrected'},randomUUID(),'2026-01-02T00:00:01.000Z');
        fs.writeFileSync(companion,restored);const reversed=read();reversed.seekTo(completion);baseline.seekTo(completion);assert.deepEqual(reversed.snapshot(),baseline.snapshot());
        copied.seekTo(completion);assert.equal(copied.snapshot().decks[1].recoveredTimingAssociated,true);
        assert.deepEqual(fs.readFileSync(file),original);assert.deepEqual(fs.readFileSync(target),original);
        console.log('R10 recovered timing: original load scope, prior/stale/unverified packets, metadata completion, checkpoints, copied segment and reversal: PASS');
    }finally{fs.rmSync(root,{recursive:true,force:true});}
}
// Explicit opt-in baseline versus one-pass production detection on real
// recordings with no companion. No sidecar creation or source mutation.
// Do not use as a polling operation. Filesystem cache/order may affect results.
function benchmark(file:string):void {
    const absolute=path.resolve(file);
    assert.ok(!fs.existsSync(path.join(path.dirname(absolute),s3TrackRecoveryCompanionFilename(path.basename(absolute)))),'Benchmark requires a recording without a recovery companion.');
    const start=performance.now(),baseline=new StageS3OfflineRecordingReplay(absolute,true,'indexed');
    const baselineMs=performance.now()-start,detectStart=performance.now();
    const detected=new StageS3OfflineRecordingReplay(absolute,true,'indexed',undefined,null);
    const detectionMs=performance.now()-detectStart;
    assert.equal(detected.eventCount,baseline.eventCount);assert.equal(detected.durationNs,baseline.durationNs);
    assert.equal(detected.hasFinalFinishMarker,baseline.hasFinalFinishMarker);
    const report=detected.trackRecovery;
    console.log(JSON.stringify({events:detected.eventCount,baselineMs,detectionMs,overheadMs:detectionMs-baselineMs,
        indexBytes:detected.indexBytes,detectorVersion:report?.scan?.detectorVersion??null,qualified:report?.scan?.qualified??null,
        ambiguous:report?.scan?.ambiguous??null,insufficient:report?.scan?.insufficient??null,status:report?.status??null,
        reason:report?.reason??null,telemetry:report?.scan?.telemetry??null},null,2));
    assert.equal(report?.status,'ready','Benchmark detection not admitted.');
}
if(process.argv.length===2){test();recoveredTimingTest();}
else {assert.equal(process.argv.length,4);assert.equal(process.argv[2],'--benchmark');benchmark(process.argv[3]);}
