'use strict';
// Private qualification artifacts only. No downloads, publication or license clearance.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {createHash,randomUUID}=require('node:crypto');
const {execFileSync}=require('node:child_process');
const {MARKER,MARKER_TEXT,PROFILE_DIR}=require('./profile-mode.cjs');
const VERSION='1.0.0',APP_NAME='stagelinq-research-studio-desktop';
const BACKEND='resources/backend/',DECODER_DIR=BACKEND+'runtime/audio-decoder/';
const ACQUISITION_FILES={'Install FLAC Support.bat':'flac-support/Install FLAC Support.bat','resources/app/flac-support/acquire.cjs':'flac-support/acquire.cjs','resources/app/flac-support/idle-check.js':'flac-support/idle-check.js'};
const ONBOARDING_FILES=['onboarding.js','onboarding.css','onboarding-preference.cjs'];
// Requalified cleanup: 63 production instances less 31 installation-only instances.
const QUALIFIED_PACKAGES=32;
const BINARIES={
  'ffmpeg.dll':null, // Electron's separate shared library stays in both modes.
  [BACKEND+'runtime/node.exe']:null,
  [BACKEND+'node_modules/better-sqlite3-multiple-ciphers/build/Release/better_sqlite3.node']:'c8ecb92c529f4c39a611621efc19e3755abe915b3c2eb30a0e39ca35a52b15aa',
  [BACKEND+'runtime/audio-decoder/ffmpeg.exe']:'838e351efcf53daf22a054fa5c75305d0337a3f602ecff0c9afc5e5314271115',
  [BACKEND+'runtime/audio-decoder/ffprobe.exe']:'16a4f492cdc7c6138de06c286fdfe12458181a7f04b49658d72559d24e807152'
};
function hash(file){
  const before=fs.lstatSync(file,{bigint:true});assert.ok(before.isFile()&&!before.isSymbolicLink(),'Not a regular file: '+file);
  const h=createHash('sha256'),fd=fs.openSync(file,'r'),buf=Buffer.allocUnsafe(1024*1024);
  try{let n;while((n=fs.readSync(fd,buf,0,buf.length,null))>0)h.update(buf.subarray(0,n));}finally{fs.closeSync(fd);}
  const after=fs.lstatSync(file,{bigint:true});for(const k of ['dev','ino','size','mtimeNs','ctimeNs'])assert.equal(after[k],before[k],'File changed while hashing: '+file);
  return h.digest('hex');
}
function inventory(root){
  root=path.resolve(root);const files={},seen=new Set();
  function walk(dir){const st=fs.lstatSync(dir);assert.ok(st.isDirectory()&&!st.isSymbolicLink(),'Unsafe directory: '+dir);
    for(const name of fs.readdirSync(dir).sort()){
      const file=path.join(dir,name),rel=path.relative(root,file).split(path.sep).join('/'),s=fs.lstatSync(file);
      assert.ok(!s.isSymbolicLink(),'Linked path refused: '+file);const key=rel.toLowerCase();assert.ok(!seen.has(key),'Case collision: '+rel);seen.add(key);
      if(s.isDirectory())walk(file);else{assert.ok(s.isFile(),'Not a regular file: '+file);files[rel]={bytes:s.size,sha256:hash(file)};}
    }
  }walk(root);return files;
}
function json(root,file){return JSON.parse(fs.readFileSync(path.join(root,file),'utf8'));}
const QUALIFIED_CONFIG='3a9589b0a3735be4de10406c92eb4d46781b176dad2718480a6d51266879912b';
function checkPayload(root,baseline,withDecoder=false,qualification={binaries:BINARIES,configSha:QUALIFIED_CONFIG}){
  const files=inventory(root);
  for(const rel of Object.keys(files)){
    assert.ok(!rel.split('/').some(n=>[MARKER.toLowerCase(),PROFILE_DIR.toLowerCase(),'recordings','replaydata','archive'].includes(n.toLowerCase())||/studio-(?:legacy-compatibility|onboarding)/i.test(n)||/^studio-(settings|device|libraries|playback-history)\.json$/i.test(n)),'Profile or recording data in package: '+rel);
    assert.ok(!/\.(jsonl|wav|flac|mp3|sqlite|db)$/i.test(rel),'Recording or database in package: '+rel);
    assert.ok(!rel.split('/').some(n=>n.toLowerCase()==='.flac-acquisition'||n.toLowerCase()==='ffmpeg-n-128274-g83572f1315-win64-lgpl-audio.zip'),'Acquired decoder staging in payload: '+rel);
    if(!withDecoder)assert.ok(!rel.toLowerCase().startsWith(DECODER_DIR)&&!/(^|\/)(ffmpeg|ffprobe)\.exe$/i.test(rel),'Standalone decoder in decoder-free payload: '+rel);
  }
  // Reject an empty profile directory as well as profile files.
  for(const name of [MARKER,PROFILE_DIR])assert.ok(!fs.existsSync(path.join(root,name)),'Portable state in installed payload: '+name);
  for(const name of ['CuePoint.exe','resources/app/profile-mode.cjs','resources/app/assets/cuepoint.ico','resources/app/package.json','README.txt','build-info.json'])assert.ok(files[name]?.bytes>0,'Missing payload file: '+name);
  assert.ok(!fs.existsSync(path.join(root,BACKEND,'runtime','.flac-acquisition')),'Acquired decoder staging in payload');
  for(const [rel,source] of Object.entries(ACQUISITION_FILES)){
    assert.ok(files[rel]?.bytes>0,'Missing acquisition file: '+rel);
    assert.equal(files[rel].sha256,hash(path.join(__dirname,source)),'Acquisition source differs: '+rel);
  }
  for(const name of ONBOARDING_FILES){const rel='resources/app/'+name;assert.ok(files[rel]?.bytes>0,'Missing setup guide file: '+rel);assert.equal(files[rel].sha256,hash(path.join(__dirname,name)),'Setup guide source differs: '+rel);}
  const info=json(root,'build-info.json'),app=json(root,'resources/app/package.json');
  assert.equal(app.name,APP_NAME);assert.equal(app.version,VERSION);
  assert.deepEqual([info.format,info.electron,info.node,info.abi,info.platform,info.arch,info.packages],[1,'45.5.0','v26.13.1','147','win32','x64',QUALIFIED_PACKAGES]);
  if(withDecoder){
    assert.equal(info.audioDecoder?.mode,'local_pair_private_use');assert.equal(info.audioDecoder.version,'N-128274-g83572f1315-20261101');
    assert.equal(createHash('sha256').update(info.audioDecoder.configuration).digest('hex'),qualification.configSha);
  }else{
    assert.deepEqual(info.audioDecoder,{mode:'not_bundled'});
    assert.ok(!fs.existsSync(path.join(root,DECODER_DIR)),'Standalone decoder directory in decoder-free payload');
  }
  for(const [rel,expected] of Object.entries(qualification.binaries)){
    if(!withDecoder&&rel.startsWith(DECODER_DIR))continue;
    assert.ok(files[rel]?.bytes>0,'Missing runtime: '+rel);if(expected)assert.equal(files[rel].sha256,expected,'Unqualified binary: '+rel);
    assert.equal(files[rel].sha256,hash(path.join(baseline,rel)),'Qualified baseline binary differs: '+rel);
  }
  return files;
}
function expectedPortable(files){return {...files,[MARKER]:{bytes:Buffer.byteLength(MARKER_TEXT),sha256:createHash('sha256').update(MARKER_TEXT).digest('hex')}};}
function findCompiler(explicit,env=process.env){
  const candidates=explicit?[path.resolve(explicit)]:[env.ProgramW6432,env.ProgramFiles,env['ProgramFiles(x86)'],env.LOCALAPPDATA&&path.join(env.LOCALAPPDATA,'Programs')].filter(Boolean).flatMap(p=>['Inno Setup 7','Inno Setup 6'].map(n=>path.join(p,n,'ISCC.exe')));
  for(const file of candidates)if(fs.existsSync(file)&&fs.statSync(file).isFile())return file;
  throw Error('ISCC.exe not found. Pass its full path after the baseline folder.');
}
function releaseOptions(args){
  const values=args.filter(arg=>arg!=='--with-decoder'),withDecoder=values.length!==args.length;
  assert.ok((values.length===1||values.length===2)&&args.length-values.length<=1&&values.every(arg=>arg.length>0&&!arg.startsWith('--')),'Usage: npm --prefix desktop run package:release -- <qualified-baseline-directory> [ISCC.exe] [--with-decoder (private only)]');
  return {baseline:values[0],compiler:values[1],withDecoder};
}
function run(exe,args){execFileSync(exe,args,{stdio:'inherit',windowsHide:true,timeout:600000});}
async function main(){
  assert.equal(process.platform,'win32');assert.equal(process.arch,'x64');
  const options=releaseOptions(process.argv.slice(2)),withDecoder=options.withDecoder;
  const baseline=path.resolve(options.baseline),iscc=findCompiler(options.compiler);
  const baselineInfo=json(baseline,'build-info.json');
  assert.deepEqual([baselineInfo.format,baselineInfo.electron,baselineInfo.node,baselineInfo.abi,baselineInfo.platform,baselineInfo.arch],[1,'45.5.0','v26.13.1','147','win32','x64'],'Incorrect baseline package');
  if(withDecoder)assert.equal(baselineInfo.audioDecoder?.version,'N-128274-g83572f1315-20261101','Incorrect bundled-decoder baseline package');
  console.log(withDecoder?'PRIVATE BUNDLED DECODER RELEASE — NOT FOR REDISTRIBUTION':'Decoder-free release qualification');
  const tar=path.join(process.env.SystemRoot||'C:\\Windows','System32','tar.exe');assert.ok(fs.existsSync(tar),'Windows tar.exe unavailable');
  console.log('Inno compiler: '+iscc);
  const {buildWindowsPackage}=require('./package-windows.cjs');
  const payload=await buildWindowsPackage(withDecoder?['--with-decoder']:[]);
  const files=checkPayload(payload,baseline,withDecoder);
  const out=path.join(__dirname,'out'),id=new Date().toISOString().replace(/[:.]/g,'-')+'-'+randomUUID().slice(0,8),work=path.join(out,'.release-building-'+id),final=path.join(out,(withDecoder?'Private-Bundled-Qualification-':'Release-Qualification-')+id);
  fs.mkdirSync(work);const artifacts=path.join(work,'artifacts'),portableRoot=path.join(work,'portable'),extract=path.join(work,'extracted');
  fs.mkdirSync(artifacts);fs.mkdirSync(portableRoot);fs.mkdirSync(extract);
  const base='CuePoint-'+VERSION+'-win-x64',setup=base+'-Setup.exe',zip=base+'-Portable.zip',portable=path.join(portableRoot,'CuePoint');
  try{
    // Build an installer from the unmodified, marker-free payload.
    run(iscc,['/DPayloadDir='+payload,'/DReleaseVersion='+VERSION,'/DArtifactDir='+artifacts,path.join(__dirname,'installer','CuePoint.iss')]);
    assert.ok(fs.statSync(path.join(artifacts,setup)).size>0,'Empty installer');
    assert.deepEqual(inventory(payload),files,'Installer compilation altered payload');
    // Copy to a nonexistent subdirectory, never copy over an existing folder.
    fs.cpSync(payload,portable,{recursive:true,force:false,errorOnExist:true});fs.writeFileSync(path.join(portable,MARKER),MARKER_TEXT,{flag:'wx'});
    const expected=expectedPortable(files);assert.deepEqual(inventory(portable),expected);
    run(tar,['-a','-cf',path.join(artifacts,zip),'-C',portableRoot,'CuePoint']);
    run(tar,['-xf',path.join(artifacts,zip),'-C',extract]);
    assert.deepEqual(fs.readdirSync(extract),['CuePoint']);assert.deepEqual(inventory(path.join(extract,'CuePoint')),expected,'Extracted ZIP differs from qualified payload');
    assert.deepEqual(inventory(payload),files,'Original payload changed');
    fs.writeFileSync(path.join(artifacts,'PAYLOAD-SHA256.json'),JSON.stringify({version:VERSION,files},null,2)+'\n',{flag:'wx'});
    const sums=[setup,zip,'PAYLOAD-SHA256.json'].map(n=>hash(path.join(artifacts,n))+'  '+n).join('\n')+'\n';fs.writeFileSync(path.join(artifacts,'SHA256SUMS.txt'),sums,{flag:'wx'});
    fs.writeFileSync(path.join(artifacts,'PRIVATE-QUALIFICATION.txt'),'PRIVATE QUALIFICATION ONLY. Not approved for redistribution. '+(withDecoder?'Standalone decoder bundled for private use only. ':'Standalone decoder not bundled. ')+'Third-party licensing and corresponding-source obligations remain open. Unsigned installer. Do not publish.\n',{flag:'wx'});
    fs.renameSync(artifacts,final);fs.rmSync(work,{recursive:true,force:true});
    console.log('RELEASE ARTIFACT BUILD PASSED');console.log(JSON.stringify({payload,release:final,audioDecoder:withDecoder?'local_pair_private_use':'not_bundled',installerBytes:fs.statSync(path.join(final,setup)).size,portableBytes:fs.statSync(path.join(final,zip)).size,payloadFiles:Object.keys(files).length,portableFiles:Object.keys(expected).length},null,2));
  }catch(error){console.error('Release artifact generation failed. Private staging retained: '+work);throw error;}
}
module.exports={hash,inventory,checkPayload,expectedPortable,findCompiler,releaseOptions,VERSION};
if(require.main===module)void main().catch(error=>{console.error('RELEASE BUILD FAILED:',error);process.exitCode=1;});
