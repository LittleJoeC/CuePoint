'use strict';
const {test}=require('node:test');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {hash,inventory,checkPayload,expectedPortable,findCompiler,releaseOptions,VERSION}=require('./package-release.cjs');
const {MARKER,MARKER_TEXT,PROFILE_DIR}=require('./profile-mode.cjs');
const {createHash}=require('node:crypto');
function fixture(fn){const root=fs.mkdtempSync(path.join(os.tmpdir(),'cuepoint-release-test-'));try{return fn(root);}finally{fs.rmSync(root,{recursive:true,force:true});}}
function put(root,rel,data='fixture'){const file=path.join(root,rel);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,data);return file;}
function fakePayload(root,withDecoder=true){
  const payload=path.join(root,'payload'),baseline=path.join(root,'baseline');
  for(const name of ['CuePoint.exe','resources/app/profile-mode.cjs','resources/app/assets/cuepoint.ico','README.txt'])put(payload,name);
  for(const [rel,source] of Object.entries({'Install FLAC Support.bat':'Install FLAC Support.bat','resources/app/flac-support/acquire.cjs':'acquire.cjs','resources/app/flac-support/idle-check.js':'idle-check.js'}))put(payload,rel,fs.readFileSync(path.join(__dirname,'flac-support',source)));
  for(const name of ['onboarding.js','onboarding.css','onboarding-preference.cjs'])put(payload,'resources/app/'+name,fs.readFileSync(path.join(__dirname,name)));
  put(payload,'resources/app/package.json',JSON.stringify({name:'stagelinq-research-studio-desktop',version:VERSION}));
  const configuration='fixture configuration',configSha=createHash('sha256').update(configuration).digest('hex');
  put(payload,'build-info.json',JSON.stringify({format:1,electron:'45.5.0',node:'v26.13.1',abi:'147',platform:'win32',arch:'x64',packages:32,audioDecoder:withDecoder?{mode:'local_pair_private_use',version:'N-128274-g83572f1315-20261101',configuration}:{mode:'not_bundled'}}));
  const binaries={};for(const name of ['ffmpeg.dll','resources/backend/runtime/node.exe','resources/backend/runtime/audio-decoder/ffmpeg.exe','resources/backend/runtime/audio-decoder/ffprobe.exe','resources/backend/node_modules/better-sqlite3-multiple-ciphers/build/Release/better_sqlite3.node']){const f=put(baseline,name,name);if(withDecoder||!name.includes('/audio-decoder/'))put(payload,name,name);binaries[name]=hash(f);}
  return {payload,baseline,qualification:{binaries,configSha}};
}
test('qualified payload preserves package identity and all baseline runtime hashes',()=>fixture(root=>{const {payload,baseline,qualification}=fakePayload(root);assert.deepEqual(checkPayload(payload,baseline,true,qualification),inventory(payload));assert.equal(Object.keys(inventory(payload)).length,17);const file=path.join(payload,'resources/backend/runtime/node.exe');fs.appendFileSync(file,'changed');assert.throws(()=>checkPayload(payload,baseline,true,qualification),/Unqualified binary/);}));
test('changed baseline or unqualified runtime metadata refused',()=>fixture(root=>{const {payload,baseline,qualification}=fakePayload(root);fs.appendFileSync(path.join(baseline,'resources/backend/runtime/node.exe'),'changed');assert.throws(()=>checkPayload(payload,baseline,true,qualification),/baseline binary differs/);put(payload,'resources/app/package.json',JSON.stringify({name:'different',version:VERSION}));assert.throws(()=>checkPayload(payload,baseline,true,qualification));}));
test('private data, portable marker and empty portable profile refused in common payload',()=>fixture(root=>{const {payload,baseline,qualification}=fakePayload(root);for(const name of [MARKER,'resources/backend/studio-settings.json','resources/backend/studio-legacy-compatibility.json','resources/backend/copy-studio-legacy-compatibility.json.bak','resources/app/studio-onboarding.json','resources/app/studio-onboarding.json.synthetic.tmp','resources/app/copy-studio-onboarding.json.bak','music.wav','Recordings/a.json']){const f=put(payload,name);assert.throws(()=>checkPayload(payload,baseline,true,qualification),/data in package|database in package/);fs.unlinkSync(f);}fs.mkdirSync(path.join(payload,PROFILE_DIR));assert.throws(()=>checkPayload(payload,baseline,true,qualification),/Portable state/);}));
test('portable copy adds only the exact accepted marker, no profile',()=>fixture(root=>{const {payload}=fakePayload(root),files=inventory(payload),dest=path.join(root,'portable','CuePoint');fs.mkdirSync(path.dirname(dest));fs.cpSync(payload,dest,{recursive:true,force:false,errorOnExist:true});put(dest,MARKER,MARKER_TEXT);assert.deepEqual(inventory(dest),expectedPortable(files));assert.deepEqual(inventory(payload),files);assert.ok(!fs.existsSync(path.join(dest,PROFILE_DIR)));}));
test('inventory refuses redirected files and detects byte changes',()=>fixture(root=>{const f=put(root,'a');const before=inventory(root);fs.appendFileSync(f,'changed');assert.notDeepEqual(inventory(root),before);try{fs.symlinkSync(f,path.join(root,'linked'),'file');}catch(e){if(e.code==='EPERM'||e.code==='EACCES')return;throw e;}assert.throws(()=>inventory(root),/Linked path refused/);}));
test('compiler discovery uses explicit path or conventional install locations',()=>fixture(root=>{const f=put(root,'Inno Setup 7/ISCC.exe');assert.equal(findCompiler(undefined,{ProgramFiles:root}),f);assert.equal(findCompiler(f,{}),f);assert.throws(()=>findCompiler(path.join(root,'missing'),{}),/ISCC.exe not found/);}));
test('installer recipe preserves user data, uses per-user scope and refuses forced shutdown',()=>{const s=fs.readFileSync(path.join(__dirname,'installer','CuePoint.iss'),'utf8');for(const line of ['PrivilegesRequired=lowest','DefaultDirName={localappdata}\\Programs\\CuePoint','CloseApplications=no','RestartApplications=no','Flags: unchecked','function PrepareToInstall','function InitializeUninstall','CuePoint.portable','CuePoint-data'])assert.ok(s.includes(line),line);assert.doesNotMatch(s,/^\[(?:InstallDelete|UninstallDelete|Run|UninstallRun)\]/mi);});

test('release defaults to decoder-free, with explicit private bundled opt-in and strict arguments',()=>{
  assert.deepEqual(releaseOptions(['base']),{baseline:'base',compiler:undefined,withDecoder:false});
  assert.deepEqual(releaseOptions(['base','ISCC.exe','--with-decoder']),{baseline:'base',compiler:'ISCC.exe',withDecoder:true});
  assert.deepEqual(releaseOptions(['base','--with-decoder']),{baseline:'base',compiler:undefined,withDecoder:true});
  for(const args of [[],['--with-decoder'],['base','--bad'],['base','--with-decoder','--with-decoder'],['base','compiler','extra']])assert.throws(()=>releaseOptions(args),/Usage/);
});
test('decoder-free payload permits bundled baseline but retains Electron DLL and other protected runtime checks',()=>fixture(root=>{
  const {payload,baseline,qualification}=fakePayload(root,false);
  assert.deepEqual(checkPayload(payload,baseline,false,qualification),inventory(payload));
  assert.equal(Object.keys(inventory(payload)).length,15);
  const dll=path.join(payload,'ffmpeg.dll');fs.appendFileSync(dll,'changed');
  assert.throws(()=>checkPayload(payload,baseline,false,qualification),/Unqualified binary/);
  fs.unlinkSync(dll);assert.throws(()=>checkPayload(payload,baseline,false,qualification),/Missing runtime/);
}));
test('decoder-free payload rejects hidden or partial standalone decoders and unexpected metadata',()=>fixture(root=>{
  const {payload,baseline,qualification}=fakePayload(root,false);
  for(const name of ['resources/backend/runtime/audio-decoder/ffmpeg.exe','resources/backend/runtime/audio-decoder/other.dll','elsewhere/FFPROBE.EXE']){
    const file=put(payload,name);assert.throws(()=>checkPayload(payload,baseline,false,qualification),/Standalone decoder/);fs.unlinkSync(file);
  }
  fs.rmdirSync(path.join(payload,'resources/backend/runtime/audio-decoder'));
  const infoFile=path.join(payload,'build-info.json'),info=JSON.parse(fs.readFileSync(infoFile));
  put(payload,'build-info.json',JSON.stringify({...info,audioDecoder:{mode:'not_bundled',version:'unexpected'}}));
  assert.throws(()=>checkPayload(payload,baseline,false,qualification));
  put(payload,'build-info.json',JSON.stringify(info));
  assert.throws(()=>checkPayload(payload,baseline,true,qualification));
}));
test('setup guide package files must match reviewed source',()=>fixture(root=>{const {payload,baseline,qualification}=fakePayload(root,false);fs.appendFileSync(path.join(payload,'resources/app/onboarding.js'),'changed');assert.throws(()=>checkPayload(payload,baseline,false,qualification),/Setup guide source differs/);}));
test('acquisition files must match source and acquisition staging cannot ship',()=>fixture(root=>{
  const {payload,baseline,qualification}=fakePayload(root,false);
  const launcher=path.join(payload,'Install FLAC Support.bat');fs.appendFileSync(launcher,'changed');assert.throws(()=>checkPayload(payload,baseline,false,qualification),/Acquisition source differs/);
  put(payload,'Install FLAC Support.bat',fs.readFileSync(path.join(__dirname,'flac-support','Install FLAC Support.bat')));
  const staged=put(payload,'resources/backend/runtime/.flac-acquisition/download.zip');assert.throws(()=>checkPayload(payload,baseline,false,qualification),/Acquired decoder staging/);fs.unlinkSync(staged);assert.throws(()=>checkPayload(payload,baseline,false,qualification),/Acquired decoder staging/);
}));
test('installer optional acquisition is default selected interactively, explicit in silent mode, and post-install only',()=>{
  const s=fs.readFileSync(path.join(__dirname,'installer','CuePoint.iss'),'utf8');
  for(const text of ['Enable FLAC support (recommended)','FLACPage.Values[0] := True','if CurStep <> ssPostInstall then Exit','{param:FLACSUPPORT|0}','else if not FLACPage.Values[0] then Exit','ewWaitUntilTerminated','MB_RETRYCANCEL'])assert.ok(s.includes(text),text);
  assert.match(s,/if WizardSilent then Exit;/);
  assert.doesNotMatch(s,/^\[(?:InstallDelete|UninstallDelete|Run|UninstallRun)\]/mi);
});
test('private bundled mode retains exact decoder fingerprints and configuration',()=>fixture(root=>{
  const {payload,baseline,qualification}=fakePayload(root);
  assert.throws(()=>checkPayload(payload,baseline,false,qualification),/Standalone decoder/);
  const infoFile=path.join(payload,'build-info.json'),info=JSON.parse(fs.readFileSync(infoFile));
  put(payload,'build-info.json',JSON.stringify({...info,audioDecoder:{...info.audioDecoder,configuration:'changed'}}));
  assert.throws(()=>checkPayload(payload,baseline,true,qualification));
  put(payload,'build-info.json',JSON.stringify(info));
  fs.appendFileSync(path.join(payload,'resources/backend/runtime/audio-decoder/ffprobe.exe'),'changed');
  assert.throws(()=>checkPayload(payload,baseline,true,qualification),/Unqualified binary/);
}));
