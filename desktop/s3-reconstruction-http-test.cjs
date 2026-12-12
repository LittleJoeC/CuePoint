'use strict';
// R8C actual Windows offline dashboard integration, disposable fixture only.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID,createHash}=require('node:crypto'),{spawn,execFileSync}=require('node:child_process');
const {Script}=require('node:vm');
const backend=path.resolve(__dirname,'..'),dist=path.join(backend,'dist','research','s3');
const load=n=>require(path.join(dist,n+'.js'));
const {telemetryIdentity}=load('s3-recording-sync-contract');
const {saveS3MultiLibraryRecordingArtwork}=load('s3-multi-library-recording-artwork-store');
const {artworkTestImages}=load('s3-library-artwork-image');
const {resolveS3DecoderPaths}=load('s3-audio-decoder-runtime');
const BASE='http://127.0.0.1:3768',MARKER='F9C5A2 offline dashboard: '+BASE;
const UTC='2026-12-03T12:00:00.000Z',B=1_000_000_000n,DEVICE='12345678-1234-4123-8123-123456789abc';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const digest=b=>createHash('sha256').update(b).digest('hex');
function fixture(root,n,sourceName,image,mimeType){
    const stem=`StageS3-2026-12-03T12-00-0${n}-000Z-12345${n}`,filename=stem+'.jsonl',dir=path.join(root,stem),file=path.join(dir,filename);
    fs.mkdirSync(dir);
    const revision=randomUUID(),librarySessionId=randomUUID(),informationUuid=randomUUID(),networkPath=`net://${DEVICE}/${sourceName}/Engine Library/Music/Same.flac`;
    const track={sdTrackId:54,networkPath,title:'Same',artist:'Fixture',album:null,performanceStatus:'unique',timingStatus:'available',timingReason:null,
        timing:{sampleRate:44100,sampleCount:441000,durationSeconds:10},cues:{status:'available',reason:null,markers:[]},loops:{status:'available',reason:null,markers:[]}};
    const companion={format:'StageS3-recording-metadata',version:2,provenance:'SD_IMAGE_DISPLAY_ONLY',timingAuthorized:false,recordingFilename:filename,
        sourceSessionToken:2,deviceToken:DEVICE,librarySessionId,libraries:[{sourceName,revision,informationUuid,imageSha256:'a'.repeat(64),imageBytes:4096,tracks:[track]}]};
    const metadataName=stem+'.metadata.json',bytes=Buffer.from(JSON.stringify(companion)+'\n'),sha256=digest(bytes);
    fs.writeFileSync(path.join(dir,metadataName),bytes);
    const receipt={version:2,status:'saved',filename:metadataName,sha256,bytes:bytes.length,reason:null,librarySessionId};
    const event=(kind,t,fields={})=>JSON.stringify({kind,generation:1,localElapsedNs:String(t),...fields});
    const rows=[event('recordingStarted',0,{sourceSessionToken:2,format:'StageS1-compatible-telemetry'}),
        event('connected',100,{deviceToken:DEVICE,bootstrapSnapshot:true}),
        event('bootstrapSnapshot',200,{sourceSessionToken:2,sourceDeviceToken:DEVICE,bootstrapSnapshot:true,schema:'StageS3-F9C4A3-bootstrap-v1',recordingMetadata:receipt}),
        event('trackLoaded',300,{deck:'1A',networkPath,title:track.title,artist:track.artist,bootstrapSnapshot:true}),
        event('stateMap',400,{deviceToken:DEVICE,path:'/Mixer/CrossfaderPosition',raw:{value:n===1?0:1.27}}),
        event('beatInfo',100000000,{deviceToken:DEVICE,deck:'A',beat:1,bpm:120,samplesRaw:44100,verifiedLive:true})];
    if(n===1)rows.push(event('beatInfo',2e9,{deviceToken:DEVICE,deck:'A',beat:4,bpm:120,samplesRaw:88200,verifiedLive:true}));
    else rows.push(event('finished',2e9,{recordsBeforeFinish:rows.length}));
    const original=Buffer.from(rows.join('\n')+'\n');fs.writeFileSync(file,original);
    saveS3MultiLibraryRecordingArtwork(dir,{recordingFilename:filename,sourceSessionToken:2,deviceToken:DEVICE,librarySessionId,metadataSha256:sha256},
        [{networkPath,sourceName,revision,sdTrackId:54,status:'ready',artworkId:1,mimeType,origin:mimeType==='image/jpeg'?'external-remote':'embedded',bytes:image}]);
    return {file,dir,filename,original,image,mimeType,sourceName,segment:{segmentId:randomUUID(),sourceSessionId:null,telemetry:telemetryIdentity(file),
        calibration:{method:'manual_offset',offsetNs:n===1?'0':String(-4n*B),rateCorrectionPpb:0},alignmentAcceptedUtc:UTC,trimStartAudioNs:null,trimEndAudioNs:null}};
}
async function main(){
    const [flag,directory]=process.argv.slice(2);assert.ok(process.platform==='win32'&&flag==='--probe'&&path.isAbsolute(directory));
    const pair=resolveS3DecoderPaths(directory),base=fs.mkdtempSync(path.join(os.tmpdir(),'s3-r8c-http-')),root=path.join(base,'recordings');fs.mkdirSync(root);
    const env={...process.env};for(const key of Object.keys(env))if(['FFREPORT','S3_DESKTOP_RECORDING_ROOT','S3_DESKTOP_LIBRARY_SETTINGS','S3_DESKTOP_REPLAY_RUNTIME'].includes(key.toUpperCase()))delete env[key];
    env.S3_DESKTOP_RECORDING_ROOT=root;env.S3_DESKTOP_REPLAY_RUNTIME=JSON.stringify({platform:'win32',electron:'45.5.0',chrome:'156.0.8078.109'});
    let child,exited,log='',ready=false,partial='';
    const deadline=(promise,label,ms=180000)=>{let timer;return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label+' timeout')),ms);})]).finally(()=>clearTimeout(timer));};
    try{
        const images=artworkTestImages(),a=fixture(root,1,'Library A (SD)',images.jpegA,'image/jpeg'),b=fixture(root,2,'Library B (SD)',images.png,'image/png');
        assert.equal(a.segment.telemetry.completion,'interrupted');
        const frames=44100*8,pcm=Buffer.alloc(44+frames*4),wav=path.join(base,'Mix.wav'),flac=path.join(base,'Mix.flac');
        pcm.write('RIFF',0);pcm.writeUInt32LE(pcm.length-8,4);pcm.write('WAVEfmt ',8);pcm.writeUInt32LE(16,16);pcm.writeUInt16LE(1,20);pcm.writeUInt16LE(2,22);
        pcm.writeUInt32LE(44100,24);pcm.writeUInt32LE(176400,28);pcm.writeUInt16LE(4,32);pcm.writeUInt16LE(16,34);pcm.write('data',36);pcm.writeUInt32LE(frames*4,40);
        for(let i=0;i<frames;i++){pcm.writeInt16LE(Math.round(1000*Math.sin(i*.13)),44+i*4);pcm.writeInt16LE(Math.round(1500*Math.sin(i*.17)),46+i*4);}
        fs.writeFileSync(wav,pcm);execFileSync(pair.ffmpeg,['-hide_banner','-nostdin','-v','error','-n','-i',wav,'-c:a','flac',flac],{env,windowsHide:true,timeout:30000});
        const manifests=[];
        // Exercise the actual local diagnostic and ownership gate, before
        // launching the server. Synthetic explicit alignments only.
        const diagnostic=path.join(dist,'s3-reconstruction-diagnostic.js');
        const run=(...args)=>execFileSync(process.execPath,[diagnostic,...args],{cwd:backend,env,encoding:'utf8',windowsHide:true,timeout:180000,maxBuffer:1024*1024});
        for(const audioFile of [wav,flac]){
            const kind=path.extname(audioFile).slice(1),destinationName='Reconstruction '+kind;
            const planFile=path.join(base,kind+'-plan.json'),manifestFile=path.join(base,kind+'-manifest.json');
            const segments=[a,b].map(x=>({filename:x.filename,calibration:x.segment.calibration,trimStartAudioNs:null,trimEndAudioNs:null}));
            fs.writeFileSync(planFile,JSON.stringify({root,sourceRoot:root,destinationName,audioFile,segments}));
            assert.match(run('--prepare',planFile,manifestFile,'--probe',directory),/R8C PREVIEW COMPLETE/);
            const manifest=JSON.parse(fs.readFileSync(manifestFile,'utf8'));
            assert.match(run('--publish',planFile,manifestFile,'--probe',directory),/R8C PUBLICATION COMPLETE/);
            const inspection=JSON.parse(run('--inspect',root));assert.equal(inspection.managementLock,false);assert.equal(inspection.managementJournal,false);assert.deepEqual(inspection.stages,[]);
            manifests.push({manifest,original:fs.readFileSync(audioFile),directory:path.join(root,destinationName)});
        }
        child=spawn(process.execPath,[path.join(dist,'s3-dashboard-offline-replay-server.js'),'--desktop','--replay-decoder-probe',directory],{cwd:backend,env,stdio:['pipe','pipe','pipe'],shell:false,windowsHide:true});
        child.stdin.on('error',()=>{});let error;child.on('error',e=>{error=e;});exited=new Promise(resolve=>child.once('close',(code,signal)=>resolve({code,signal,error})));
        child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');child.stdout.on('data',chunk=>{log=(log+chunk).slice(-64000);const lines=(partial+chunk).split(/\r?\n/);partial=lines.pop().slice(-4096);if(lines.some(line=>line.trim()===MARKER))ready=true;});child.stderr.on('data',chunk=>{log=(log+chunk).slice(-64000);});
        await deadline(Promise.race([(async()=>{while(!ready){if(child.exitCode!==null||child.signalCode!==null||error)throw Error('offline server exited before readiness');await sleep(50);}})(),exited.then(()=>{throw Error('offline server exited before readiness');})]),'owned server startup');
        const get=async(route,expected=200,headers={})=>{const r=await fetch(BASE+route,{headers,signal:AbortSignal.timeout(30000)});assert.equal(r.status,expected,route);return r;};
        const post=async(route,body,expected=200)=>{const r=await fetch(BASE+'/api/replay/'+route,{method:'POST',headers:{'Content-Type':'application/json',Origin:BASE,'X-S3-Replay-Control':'1'},body:JSON.stringify(body),signal:AbortSignal.timeout(180000)});
            const text=await r.text();assert.equal(r.status,expected,route+': '+text.slice(0,2000));return expected===200?JSON.parse(text):text;};
        const js=await (await get('/s3-dashboard-offline-replay.js')).text();new Script(js);assert.ok(js.includes('Accepted reconstruction alignments')&&js.includes('telemetry unavailable (audio continues)'));
        const list=await (await get('/api/replay/recordings')).json();assert.equal(list.recordings.length,2);assert.equal(list.reconstructions.length,2);
        for(const {manifest,original,directory:published} of manifests){
            let s=await post('load',{reconstructionId:manifest.reconstructionId});const token=s.sessionToken,url=s.versionedAudio.audio.url;
            assert.ok(s.loaded&&s.reconstruction&&s.recordingEnd===null);assert.equal(s.reconstruction.durationNs,String(8n*B));assert.equal(s.versionedAudio.plans.saved.targetSeconds,0);
            const control=(route,body={},status=200)=>post(route,{sessionToken:token,...body},status);
            const seek=seconds=>control('seek',{seconds});
            const bytes=async(u,expected,mime)=>{const r=await get(u);assert.equal(r.headers.get('content-type'),mime);assert.deepEqual(Buffer.from(await r.arrayBuffer()),expected);};
            s=await seek(.5);assert.equal(s.reconstruction.activeSegmentId,manifest.segments[0].segmentId);assert.equal(s.reconstruction.completion,'interrupted');assert.equal(s.dashboard.decks[0].recordedMetadata.sourceName,a.sourceName);
            const oldArt=s.dashboard.decks[0].recordedMetadata.artworkUrl;await bytes(oldArt,a.image,a.mimeType);
            s=await seek(3);assert.equal(s.loaded,true);assert.equal(s.snapshot,null);assert.equal(s.reconstruction.telemetryStatus,'unavailable');assert.equal(s.dashboard.crossfaderPosition,null);
            assert.ok(s.dashboard.decks.every(d=>d.trackKey===null&&d.recordedMetadata===null&&d.padBanks===null));assert.equal(s.versionedAudio.audio.url,url);assert.equal(s.audioPlan.targetSeconds,3);
            await get(oldArt,404);s=await control('play');assert.equal(s.audioPlan.shouldPlay,true);await sleep(80);s=await control('pause');assert.equal(s.audioPlan.shouldPlay,false);assert.ok(Number(s.reconstruction.elapsedNs)>=3e9);
            s=await seek(4.5);assert.equal(s.dashboard.decks[0].recordedMetadata.sourceName,b.sourceName);const art=s.dashboard.decks[0].recordedMetadata.artworkUrl;assert.notEqual(art,oldArt);await bytes(art,b.image,b.mimeType);await get(oldArt,404);
            s=await seek(.5);const restored=s.dashboard.decks[0].recordedMetadata.artworkUrl;assert.notEqual(restored,oldArt);await get(oldArt,404);await get(art,404);await bytes(restored,a.image,a.mimeType);
            for(const speed of [.25,.5,1,2,4]){s=await control('speed',{speed});assert.equal(s.audioPlan.playbackRate,speed);assert.equal(s.versionedAudio.audio.url,url);}
            s=await seek(3);assert.equal(s.audioPlan.targetSeconds,3);const range=await get(url,206,{Range:'bytes=0-19'});assert.deepEqual(Buffer.from(await range.arrayBuffer()),original.subarray(0,20));await get(url+'?unexpected=1',404);
            await control('versioned/begin',{offsetSeconds:'0'},400);await control('versioned/visual/open',{},400);await control('manual/begin',{offsetSeconds:'0'},400);await control('calibration/validate',{},400);
            s=await seek(8);assert.equal(s.playbackState,'ended');assert.equal(s.reconstruction.telemetryStatus,'ended');assert.equal(s.snapshot,null);assert.equal(s.audioPlan.shouldPlay,false);
            s=await control('restart');assert.equal(s.audioPlan.targetSeconds,0);assert.equal(s.versionedAudio.audio.url,url);
            s=await control('unload');assert.equal(s.loaded,false);assert.equal(s.reconstruction,null);await get(url,404);
            s=await post('load',{reconstructionId:manifest.reconstructionId});assert.notEqual(s.sessionToken,token);await get(url,404);assert.deepEqual(fs.readFileSync(path.join(published,manifest.audio.filename)),original);
            console.log('R8C HTTP '+manifest.audio.kind+': gap, both segment catalogs, stale artwork and seek epochs, five speeds, range delivery, writer refusal, unload/reload: PASS');
        }
        const single=await post('load',{filename:a.filename});assert.equal(single.reconstruction,null);assert.ok(single.loaded);assert.equal(single.recordingEnd,'finish_marker_missing');
        assert.deepEqual(fs.readFileSync(a.file),a.original);assert.deepEqual(fs.readFileSync(b.file),b.original);
        console.log('R8C HTTP single-recording compatibility and original source preservation: PASS (hardware NONE)');
        child.stdin.end('quit\n');const result=await deadline(exited,'dashboard shutdown',60000);assert.equal(result.code,0,log);child=null;
    }catch(error){console.error(log);throw error;}
    finally{if(child){child.stdin.end('quit\n');try{await deadline(exited,'shutdown',60000);}catch{child.kill();await exited;}}fs.rmSync(base,{recursive:true,force:true});}
}
main().catch(e=>{console.error('R8C reconstruction HTTP FAILED:',e);process.exitCode=1;});
