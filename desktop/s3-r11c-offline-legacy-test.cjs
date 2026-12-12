'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),zlib=require('node:zlib');
const {randomUUID}=require('node:crypto');
const DB=require('better-sqlite3-multiple-ciphers');
const {StageS3OfflineLocalMetadataCatalog}=require('../dist/research/s3/s3-offline-local-metadata-catalog.js');
const {StageS3OfflineRecordingReplay}=require('../dist/research/s3/s3-offline-recording-replay.js');
const {collectS3LegacyEvidence,matchS3LegacyTrack}=require('../dist/research/s3/s3-offline-legacy-evidence.js');
const {artworkTestImages}=require('../dist/research/s3/s3-library-artwork-image.js');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'cuepoint-legacy-'));
const device=randomUUID(),foreign=randomUUID(),images=artworkTestImages(),hash=Buffer.alloc(20,7);
const full=(source,token=device)=>`net://${token}/${source}/Engine Library/Music/Same.flac`;
const compressed=raw=>{const h=Buffer.alloc(4);h.writeUInt32BE(raw.length);return Buffer.concat([h,zlib.deflateSync(raw)]);};
function fields(rate){
  const samples=rate*100,timing=Buffer.alloc(16);timing.writeDoubleBE(rate,0);timing.writeBigUInt64BE(BigInt(samples),8);
  const grid=Buffer.alloc(33+2*(8+2*24));grid.writeDoubleBE(rate,0);grid.writeDoubleBE(samples,8);grid.writeUInt8(1,16);let p=17;
  for(const span of [16,32]){grid.writeBigInt64BE(2n,p);p+=8;for(const [beat,offset,count] of [[-4,-rate,span],[span-4,2*rate,0]]){grid.writeDoubleLE(offset,p);grid.writeBigInt64LE(BigInt(beat),p+8);grid.writeInt32LE(count,p+16);grid.writeInt32LE(0,p+20);p+=24;}}
  const cues=Buffer.alloc(8+8*13+17),loops=Buffer.alloc(8+8*23);cues.writeBigUInt64BE(8n);loops.writeBigUInt64LE(8n);
  for(let i=0;i<8;i++){const c=8+i*13+1,l=8+i*23+1;cues.writeDoubleBE(i===0?4*rate:-1,c);cues.set([255,170,102,255],c+8);loops.writeDoubleLE(i===5?8*rate:-1,l);loops.writeDoubleLE(i===5?12*rate:-1,l+8);loops.set([i===5?1:0,i===5?1:0,255,34,187,136],l+16);}
  return [compressed(timing),compressed(grid),compressed(cues),loops];
}
function library(source,album,rate,bytes,placeholder=false){
  const selectedFolder=path.join(root,album),engine=path.join(selectedFolder,'Engine Library'),databasePath=path.join(engine,'Database2','m.db'),artwork=path.join(engine,'Artwork');fs.mkdirSync(path.dirname(databasePath),{recursive:true});fs.mkdirSync(artwork);fs.writeFileSync(path.join(artwork,hash.toString('base64url')+'.jpg'),bytes);
  const configurationId=randomUUID(),uuid=randomUUID(),db=new DB(databasePath);
  try{
    db.exec(`CREATE TABLE Information(id INTEGER PRIMARY KEY,uuid TEXT); CREATE TABLE Track(id INTEGER PRIMARY KEY,path TEXT,filename TEXT,title TEXT,artist TEXT,album TEXT,albumArtId INTEGER,originDatabaseUuid TEXT,originTrackId INTEGER,length REAL,bpmAnalyzed REAL); CREATE TABLE PerformanceData(trackId INTEGER PRIMARY KEY,trackData BLOB,beatData BLOB,quickCues BLOB,loops BLOB); CREATE TABLE AlbumArt(id INTEGER PRIMARY KEY,hash BLOB,albumArt BLOB);`);
    db.prepare('INSERT INTO Information VALUES(1,?)').run(uuid);db.prepare('INSERT INTO AlbumArt VALUES(1,?,NULL)').run(hash);
    db.prepare('INSERT INTO Track VALUES(1,?,?,?,?,?,1,?,1,100,128)').run(placeholder?'../Same.flac':'Music/Same.flac','Same.flac','Same','Artist',album,uuid);
    db.prepare('INSERT INTO PerformanceData VALUES(1,?,?,?,?)').run(...fields(rate));
  }finally{db.close();}
  return {config:{configurationId,selectedFolder},binding:{deviceToken:device,sourceName:source,remoteInformationUuid:randomUUID(),localConfigurationId:configurationId,localInformationUuid:uuid,localDatabasePath:databasePath}};
}
const load=(source,deck='1A',extra={})=>({kind:'trackLoaded',deck,networkPath:full(source),trackPath:'Music/Same.flac',title:'Same',artist:'Artist',...extra});
const connected=(token=device)=>({kind:'connected',deviceToken:token});
const file=path.join(root,'StageS3-2026-01-01T00-00-00-000Z-abcdef.jsonl');
function write(events){fs.writeFileSync(file,[{kind:'recordingStarted'},...events,{kind:'finished'}].map((r,i)=>JSON.stringify({generation:1,localElapsedNs:String(i*100000000),...r})).join('\n')+'\n');}
function settings(libraries,bindings=libraries.map(l=>l.binding)){return {status:'ready',revision:'fixture',settings:{version:1,localLibraries:libraries.map(l=>l.config),associations:bindings}};}
const open=s=>new StageS3OfflineLocalMetadataCatalog(file,s,new StageS3OfflineRecordingReplay(file,true,'indexed'));
const ticket=d=>d.artworkUrl.split('/').pop();
try{
  const a=library('Arbitrary SD','Album A',48000,images.jpegA,true),b=library('Other USB','Album B',44100,images.jpegB);
  write([connected(),load('Arbitrary SD'),load('Other USB','1B'),load('Foreign','1C',{networkPath:full('Foreign',foreign)}),load('Wrong Origin','1D',{deviceToken:foreign})]);
  const original=fs.readFileSync(file),c=open(settings([a,b]));
  assert.equal(c.deviceToken,device);assert.equal(c.summary.associatedTracks,2);
  const aa=c.lookup(full('Arbitrary SD')),bb=c.lookup(full('Other USB'));
  assert.equal(aa.album,'Album A');assert.equal(bb.album,'Album B');assert.equal(aa.associationBasis,'unique_local_backup_identity');assert.equal(bb.associationBasis,'exact_recorded_path');
  assert.equal(aa.padBanks.cue[0].saved,true);assert.equal(bb.padBanks.loop[5].saved,true);
  assert.equal(c.previewSourcePosition(full('Arbitrary SD'),48000,'fresh_verified').estimatedSeconds,1);
  assert.equal(c.previewSourcePosition(full('Other USB'),44100,'fresh_verified').estimatedSeconds,1);
  assert.equal(c.previewSourcePosition(full('Other USB'),44100,'stale'),null);
  assert.notEqual(ticket(aa),ticket(bb));assert.deepEqual(c.artworkBytes(ticket(aa)),images.jpegA);assert.deepEqual(c.artworkBytes(ticket(bb)),images.jpegB);
  assert.equal(c.lookup(full('Wrong Origin')),null);assert.equal(c.lookup(full('Foreign',foreign)),null);
  assert.equal(open(settings([a,b])).artworkBytes(ticket(aa)),null);
  const wrong=open(settings([a,b],[{...a.binding,localInformationUuid:randomUUID()},b.binding]));assert.equal(wrong.lookup(full('Arbitrary SD')),null);assert.equal(wrong.lookup(full('Other USB')).album,'Album B');
  const absent=open(settings([a,b],[b.binding]));assert.equal(absent.lookup(full('Arbitrary SD')),null);assert.equal(absent.lookup(full('Other USB')).album,'Album B');
  assert.equal(open({status:'not-configured'}).summary.associatedTracks,0);assert.deepEqual(fs.readFileSync(file),original);
  console.log('R11C original controller, independent configured libraries, legacy placeholder, saved pads, local estimates and scoped artwork: PASS');
  const replay=new StageS3OfflineRecordingReplay(file,true,'indexed');write([connected(),load('Arbitrary SD'),connected(foreign),load('Other USB','1B')]);
  assert.throws(()=>new StageS3OfflineLocalMetadataCatalog(file,settings([a,b]),replay));
  assert.equal(collectS3LegacyEvidence(file).deviceToken,null);assert.equal(open(settings([a,b])).summary.associatedTracks,0);
  write([load('Arbitrary SD'),connected(),load('Other USB','1B',{generation:2})]);assert.equal(collectS3LegacyEvidence(file).tracks.length,0);
  write([connected(),load('Arbitrary SD'),load('Arbitrary SD','1B',{title:'Conflicting'})]);assert.equal(collectS3LegacyEvidence(file).tracks.length,0);
  const t={networkPath:full('Other USB'),sourceName:'Other USB',relativePath:'Music/Same.flac',title:'Same',artist:'Artist'};
  const row={id:1,path:'Music/Same.flac',filename:'Same.flac',title:'Same',artist:'Artist',album:null,artworkHash:null};
  assert.equal(matchS3LegacyTrack(t,[row,{...row,id:2,path:'Music/same.flac'}]),null);
  console.log('R11C exact indexed-source binding, missing/foreign/mixed identity and ambiguous track refusal: PASS (hardware NONE)');
}finally{fs.rmSync(root,{recursive:true,force:true});}
