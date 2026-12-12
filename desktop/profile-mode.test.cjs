'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {configureProfile,MARKER,MARKER_TEXT,PROFILE_DIR}=require('./profile-mode.cjs');
function fixture(fn){const root=fs.mkdtempSync(path.join(os.tmpdir(),'cuepoint-profile-'));try{
  const exe=path.join(root,'CuePoint.exe'),legacy=path.join(root,'legacy'),portable=path.join(root,PROFILE_DIR),marker=path.join(root,MARKER);
  fs.mkdirSync(legacy);fs.writeFileSync(exe,'fixture');fs.writeFileSync(path.join(legacy,'studio-settings.json'),'existing settings');
  const calls=[],app={isPackaged:true,getPath(name){assert.equal(name,'userData');calls.push(['getPath',name]);return legacy;},setName(name){calls.push(['setName',name]);},setPath(name,value){calls.push(['setPath',name,value]);}};
  return fn({root,exe,legacy,portable,marker,calls,app});
}finally{fs.rmSync(root,{recursive:true,force:true});}}
test('installed startup retains the exact pre-branding profile and creates no portable data',()=>fixture(f=>{
  assert.deepEqual(configureProfile(f.app,f.exe),{portable:false,profile:f.legacy});
  assert.deepEqual(f.calls,[['getPath','userData'],['setName','CuePoint'],['setPath','userData',f.legacy]]);
  assert.ok(!fs.existsSync(f.portable));assert.equal(fs.readFileSync(path.join(f.legacy,'studio-settings.json'),'utf8'),'existing settings');
}));
test('portable marker selects local settings and session storage without migrating legacy settings',()=>fixture(f=>{
  fs.writeFileSync(f.marker,MARKER_TEXT);const dir=path.join(fs.realpathSync.native(f.root),PROFILE_DIR);
  assert.deepEqual(configureProfile(f.app,f.exe),{portable:true,profile:dir});
  assert.deepEqual(f.calls,[['getPath','userData'],['setName','CuePoint'],['setPath','userData',dir],['setPath','sessionData',dir]]);
  assert.deepEqual(fs.readdirSync(dir),[]);
  for(const name of ['studio-settings.json','studio-device.json','studio-libraries.json','studio-playback-history.json'])fs.writeFileSync(path.join(dir,name),name);
  configureProfile(f.app,f.exe);assert.equal(fs.readdirSync(dir).length,4);
  for(const name of fs.readdirSync(dir))assert.equal(fs.readFileSync(path.join(dir,name),'utf8'),name);
  assert.equal(fs.readFileSync(path.join(f.legacy,'studio-settings.json'),'utf8'),'existing settings');
}));
test('development launch ignores adjacent marker',()=>fixture(f=>{
  f.app.isPackaged=false;fs.writeFileSync(f.marker,'invalid');assert.equal(configureProfile(f.app,f.exe).profile,f.legacy);assert.ok(!fs.existsSync(f.portable));
}));
test('invalid marker or obstructed portable directory fails without legacy fallback',()=>fixture(f=>{
  fs.writeFileSync(f.marker,'invalid');assert.throws(()=>configureProfile(f.app,f.exe),/Invalid CuePoint portable marker/);
  fs.writeFileSync(f.marker,MARKER_TEXT);fs.writeFileSync(f.portable,'not a directory');assert.throws(()=>configureProfile(f.app,f.exe));
  assert.ok(!f.calls.some(c=>c[0]==='setPath'));assert.equal(fs.readFileSync(path.join(f.legacy,'studio-settings.json'),'utf8'),'existing settings');
}));
test('redirected portable directory is refused without touching target',t=>fixture(f=>{
  fs.writeFileSync(f.marker,MARKER_TEXT);try{fs.symlinkSync(f.legacy,f.portable,'junction');}catch(e){if(['EPERM','EACCES'].includes(e.code)){t.skip('Platform does not permit junction creation');return;}throw e;}
  assert.throws(()=>configureProfile(f.app,f.exe),/redirected path/);assert.ok(!f.calls.some(c=>c[0]==='setPath'));assert.deepEqual(fs.readdirSync(f.legacy),['studio-settings.json']);
}));
