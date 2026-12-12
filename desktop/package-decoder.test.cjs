'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createHash}=require('node:crypto');
const {decoderOption,stageDecoder,decoderReadme}=require('./package-decoder.cjs');
const caps={version:'fixture',configuration:'--enable-gpl',buildFlags:{gpl:true,nonfree:false,version3:false}};
async function fixture(fn){
  const base=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'s3-decoder-package-')));
  try{const root=path.join(base,'source'),backend=path.join(base,'target'),source=path.join(root,'runtime','audio-decoder'),target=path.join(backend,'runtime','audio-decoder');
    fs.mkdirSync(source,{recursive:true});fs.mkdirSync(path.dirname(target),{recursive:true});
    for(const name of ['ffmpeg.exe','ffprobe.exe','unrelated.dll'])fs.writeFileSync(path.join(source,name),name);
    await fn({root,backend,source,target});
  }finally{fs.rmSync(base,{recursive:true,force:true});}
}
test('decoder inclusion is explicit and omission does not inspect or execute anything',async()=>{
  assert.equal(decoderOption([]),false);assert.equal(decoderOption(['--with-decoder']),true);assert.throws(()=>decoderOption(['--bad']));assert.throws(()=>decoderOption(['--with-decoder','--with-decoder']));
  assert.deepEqual(await stageDecoder(false,null,null,null,null,()=>assert.fail('unexpected probe')),{mode:'not_bundled'});
  const readme=decoderReadme({mode:'not_bundled'});
  assert.match(readme,/FLAC needs/);assert.match(readme,/autobuild-2026-11-01-14-17/);
  assert.ok(readme.includes('resources\\backend\\runtime\\audio-decoder'));
  assert.match(readme,/eefb57ee5a08d8c1744883467a6c26b2e810a6f81b786ded4a61c957f9551e6d/);
  assert.match(readme,/do not automatically qualify for historical calibration compatibility/);
});
test('copies only exact pair, probes both roots, and records hashes',()=>fixture(async({root,backend,source,target})=>{
  const calls=[];const result=await stageDecoder(true,root,backend,'original-node','bundled-node',async(...args)=>{calls.push(args);return caps;});
  assert.deepEqual(calls,[[root,'original-node'],[backend,'bundled-node']]);assert.equal(result.mode,'local_pair_private_use');assert.equal(result.version,caps.version);
  assert.deepEqual(fs.readdirSync(target).sort(),['ffmpeg.exe','ffprobe.exe']);
  for(const name of ['ffmpeg.exe','ffprobe.exe']){const b=fs.readFileSync(path.join(source,name));assert.deepEqual(fs.readFileSync(path.join(target,name)),b);assert.equal(result.files[name].sha256,createHash('sha256').update(b).digest('hex'));assert.equal(result.files[name].bytes,b.length);}
  assert.match(decoderReadme(result),/private use/);assert.match(decoderReadme(result),/Do not redistribute/);
}));
test('missing or empty input fails before executing probe',()=>fixture(async({root,backend,source,target})=>{
  fs.unlinkSync(path.join(source,'ffprobe.exe'));await assert.rejects(stageDecoder(true,root,backend,'n','n',()=>assert.fail('unexpected probe')));
  fs.writeFileSync(path.join(source,'ffprobe.exe'),'');await assert.rejects(stageDecoder(true,root,backend,'n','n',()=>assert.fail('unexpected probe')),/invalid decoder/);assert.equal(fs.existsSync(target),false);
}));
test('source mutation, destination mutation and mismatched staged capability fail closed',async()=>{
  await fixture(async({root,backend,source,target})=>{await assert.rejects(stageDecoder(true,root,backend,'n','n',async()=>{fs.appendFileSync(path.join(source,'ffmpeg.exe'),'changed');return caps;}),/Source decoder changed/);assert.equal(fs.existsSync(target),false);});
  await fixture(async({root,backend})=>{await assert.rejects(stageDecoder(true,root,backend,'n','n',async r=>r===root?caps:{...caps,version:'other'}),/capability mismatch/);});
  await fixture(async({root,backend,target})=>{await assert.rejects(stageDecoder(true,root,backend,'n','n',async r=>{if(r===backend)fs.appendFileSync(path.join(target,'ffprobe.exe'),'changed');return caps;}),/Staged decoder changed/);});
});
test('does not overwrite a preexisting target',()=>fixture(async({root,backend,target})=>{
  fs.mkdirSync(target);fs.writeFileSync(path.join(target,'ffmpeg.exe'),'keep');await assert.rejects(stageDecoder(true,root,backend,'n','n',async()=>caps),/EEXIST/);assert.equal(fs.readFileSync(path.join(target,'ffmpeg.exe'),'utf8'),'keep');
}));
