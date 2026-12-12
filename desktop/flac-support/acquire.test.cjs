'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {PIN,MEMBERS,LOCK,sha,verifyArchive,validateListing,allowedUrl,install}=require('./acquire.cjs');
const archive=Buffer.from('synthetic archive'),contents={'ffmpeg.exe':Buffer.from('synthetic ffmpeg'),'ffprobe.exe':Buffer.from('synthetic ffprobe'),'LICENSE.txt':Buffer.from('synthetic notice')};
const pin={...PIN,bytes:archive.length,sha256:sha(archive),files:{'ffmpeg.exe':sha(contents['ffmpeg.exe']),'ffprobe.exe':sha(contents['ffprobe.exe'])}};
async function fixture(fn){const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'cuepoint-flac-test-'))),runtime=path.join(root,'resources','backend','runtime'),target=path.join(runtime,'audio-decoder'),lock=path.join(runtime,LOCK);fs.mkdirSync(runtime,{recursive:true});fs.writeFileSync(path.join(root,'CuePoint.exe'),'fixture');
  const options={pin,download:async()=>archive,extract:()=>contents,checkIdle:()=>{}};
  try{await fn({root,runtime,target,lock,options});}finally{fs.rmSync(root,{recursive:true,force:true});}}
function writePair(target,files){fs.mkdirSync(target);for(const [name,b] of Object.entries(files))fs.writeFileSync(path.join(target,name),b);}
test('exact approved download and fingerprint identity, bounded HTTPS hosts',()=>{
  assert.equal(PIN.bytes,9996231);assert.equal(PIN.sha256,'eefb57ee5a08d8c1744883467a6c26b2e810a6f81b786ded4a61c957f9551e6d');
  assert.equal(PIN.url,'https://github.com/Xiragi/FFmpeg-Audio-Builds/releases/download/autobuild-2026-11-01-14-17/ffmpeg-N-128274-g83572f1315-win64-lgpl-audio.zip');
  assert.equal(PIN.files['ffmpeg.exe'],'838e351efcf53daf22a054fa5c75305d0337a3f602ecff0c9afc5e5314271115');assert.equal(PIN.files['ffprobe.exe'],'16a4f492cdc7c6138de06c286fdfe12458181a7f04b49658d72559d24e807152');
  assert.equal(allowedUrl(PIN.url).hostname,'github.com');assert.equal(allowedUrl('https://release-assets.githubusercontent.com/example').hostname,'release-assets.githubusercontent.com');
  for(const url of ['http://github.com/a','https://github.com.example.invalid/a','https://example.invalid/a','https://user@github.com/a','https://github.com:8080/a'])assert.throws(()=>allowedUrl(url),/redirect/);
  verifyArchive(archive,pin);assert.throws(()=>verifyArchive(Buffer.alloc(archive.length),pin),/mismatch/);assert.throws(()=>verifyArchive(Buffer.alloc(1),pin),/mismatch/);
});
test('archive listing refuses unsafe paths, aliases, missing and conflicting members',()=>{
  const good=Object.values(MEMBERS).join('\n'),base=MEMBERS['LICENSE.txt'].split('/')[0];validateListing(good);validateListing(good+'\n'+base+'/');
  for(const bad of ['../outside',base+'/../outside',base+'/bin/ffmpeg.exe:stream',base+'/bin//a',base+'/bin/a.',base+'/BIN/FFMPEG.EXE','/absolute',base+'/a\\b'])assert.throws(()=>validateListing(good+'\n'+bad));
  assert.throws(()=>validateListing(MEMBERS['ffmpeg.exe']),/Missing expected/);
});
test('publishes both qualified files and original notice together, cleans staging and recognizes exact pair',()=>fixture(async({root,target,lock,options})=>{
  let checks=0;assert.equal(await install(root,{...options,checkIdle:()=>checks++}),'installed');assert.equal(checks,3);
  for(const [name,b] of Object.entries(contents))assert.deepEqual(fs.readFileSync(path.join(target,name)),b);
  assert.match(fs.readFileSync(path.join(target,'UPSTREAM-SOURCE.txt'),'utf8'),/83572f1315/);assert.equal(fs.existsSync(lock),false);
  assert.equal(await install(root,{...options,download:()=>assert.fail('Unexpected download')}),'already_installed');
}));
test('different, partial and empty existing decoder directories are not overwritten',async()=>{
  for(const files of [{'ffmpeg.exe':'custom','ffprobe.exe':'custom'}, {'ffmpeg.exe':'partial'},{}])await fixture(async({root,target,lock,options})=>{
    writePair(target,files);await assert.rejects(install(root,{...options,download:()=>assert.fail('Unexpected download')}),/preserved/);
    assert.deepEqual(fs.readdirSync(target).sort(),Object.keys(files).sort());for(const [name,b] of Object.entries(files))assert.equal(fs.readFileSync(path.join(target,name),'utf8'),b);assert.equal(fs.existsSync(lock),false);
  });
});
test('archive and executable mismatch, missing notice and unexpected members fail without publishing',async()=>{
  for(const override of [{download:async()=>Buffer.alloc(archive.length),extract:()=>assert.fail('Unverified archive extracted')},{extract:()=>({...contents,'ffprobe.exe':Buffer.from('bad')})},{extract:()=>({...contents,'LICENSE.txt':Buffer.alloc(0)})},{extract:()=>({...contents,'../outside':Buffer.from('bad')})}])await fixture(async({root,target,lock,options})=>{
    await assert.rejects(install(root,{...options,...override}));assert.equal(fs.existsSync(target),false);assert.equal(fs.existsSync(lock),false);
  });
});
test('interrupted download, active app, late destination and existing acquisition lock are safe',async()=>{
  await fixture(async({root,target,lock,options})=>{await assert.rejects(install(root,{...options,download:async()=>{throw Error('interrupted');}}),/interrupted/);assert.equal(fs.existsSync(target),false);assert.equal(fs.existsSync(lock),false);});
  await fixture(async({root,target,lock,options})=>{let checks=0;await assert.rejects(install(root,{...options,checkIdle:()=>{if(++checks===3)throw Error('active app');}}),/active app/);assert.equal(fs.existsSync(target),false);assert.equal(fs.existsSync(lock),false);});
  await fixture(async({root,target,lock,options})=>{await assert.rejects(install(root,{...options,checkIdle:()=>{throw Error('active app');},download:()=>assert.fail('Unexpected download')}),/active app/);assert.equal(fs.existsSync(target),false);assert.equal(fs.existsSync(lock),false);});
  await fixture(async({root,target,lock,options})=>{await assert.rejects(install(root,{...options,extract:()=>{writePair(target,{'ffmpeg.exe':'keep'});return contents;}}),/preserved/);assert.equal(fs.readFileSync(path.join(target,'ffmpeg.exe'),'utf8'),'keep');assert.equal(fs.existsSync(lock),false);});
  await fixture(async({root,target,lock,options})=>{fs.mkdirSync(lock);fs.writeFileSync(path.join(lock,'keep'),'interrupted');await assert.rejects(install(root,options),/Another acquisition/);assert.equal(fs.readFileSync(path.join(lock,'keep'),'utf8'),'interrupted');assert.equal(fs.existsSync(target),false);});
});
test('concurrent acquisition is refused and redirected destination is preserved',async()=>{
  await fixture(async({root,target,lock,options})=>{let release;const pending=install(root,{...options,download:()=>new Promise(r=>{release=r;})});await assert.rejects(install(root,options),/Another acquisition/);release(archive);assert.equal(await pending,'installed');assert.equal(fs.existsSync(lock),false);});
  await fixture(async({root,target,options})=>{const outside=path.join(root,'outside');fs.mkdirSync(outside);fs.writeFileSync(path.join(outside,'keep'),'keep');try{fs.symlinkSync(outside,target,'junction');}catch(e){if(['EPERM','EACCES','ENOSYS'].includes(e.code))return;throw e;}await assert.rejects(install(root,options),/Unsafe or redirected/);assert.equal(fs.readFileSync(path.join(outside,'keep'),'utf8'),'keep');});
});
test('portable launcher requests consent, resolves from its own directory and retains exit status',()=>{
  const s=fs.readFileSync(path.join(__dirname,'Install FLAC Support.bat'),'utf8');assert.match(s,/choice\.exe/);assert.match(s,/%~dp0resources\\backend\\runtime\\node\.exe/);assert.match(s,/%~dp0resources\\app\\flac-support\\acquire\.cjs/);assert.match(s,/NODE_OPTIONS=/);assert.match(s,/exit \/b %RESULT%/);
});
