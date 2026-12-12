'use strict';
const {test}=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {NAME,validatePreference,readOnboarding,saveOnboarding}=require('./onboarding-preference.cjs');
const {CuePointGuide}=require('./onboarding.js');
const {configureProfile,MARKER,MARKER_TEXT}=require('./profile-mode.cjs');
const pref=(status='active',step=1)=>({version:1,status,step});
async function fixture(fn){const root=fs.mkdtempSync(path.join(os.tmpdir(),'cuepoint-guide-'));try{await fn(root);}finally{fs.rmSync(root,{recursive:true,force:true});}}
function flow(profile,overrides={}){return new CuePointGuide({onboarding:async()=>readOnboarding(profile),saveOnboarding:async p=>saveOnboarding(profile,p),...overrides},()=>{});}
test('fresh profile begins tour, Electron cache does not imply established configuration',()=>fixture(async root=>{
  fs.mkdirSync(path.join(root,'Cache'));const g=flow(root);await g.init();a.equal(g.active,true);a.equal(g.suppressed,true);a.deepEqual(readOnboarding(root),{preference:pref(),fresh:false});
}));
test('existing configuration, reset settings and legacy evidence do not auto-start onboarding',()=>fixture(async root=>{
  for(const name of ['studio-settings.json','studio-device.json','studio-libraries.json','studio-playback-history.json','studio-legacy-compatibility.json','studio-settings.json.fixture.tmp']){
    const profile=path.join(root,name+'.profile');fs.mkdirSync(profile);fs.writeFileSync(path.join(profile,name),'fixture');const g=flow(profile);await g.init();a.equal(g.active,false);a.equal(g.suppressed,false);a.equal(fs.existsSync(path.join(profile,NAME)),false);
  }
}));
test('resume instructional progress, mandatory preflight failure revisits recordings step',()=>fixture(async root=>{
  saveOnboarding(root,pref('active',3));const g=flow(root);await g.init();a.equal(g.step,3);a.equal(g.suppressed,true);await g.afterCheck(false);a.equal(g.step,1);await g.afterCheck(false);a.equal(g.step,1);await g.afterCheck(true);a.equal(g.step,2);
}));
test('equipment cancellation does not advance; success or explicit deferral advances; library optional',()=>fixture(async root=>{
  const g=flow(root);await g.init();await g.afterCheck(true);await g.equipment(false);a.equal(g.step,2);await g.equipment(true);a.equal(g.step,3);await g.later();a.equal(g.step,4);await g.finish();a.deepEqual(readOnboarding(root).preference,pref('completed',4));a.equal(g.suppressed,true);const normal=flow(root);await normal.init();a.equal(normal.active,false);a.equal(normal.suppressed,false);
}));
test('dismissal persists, manual reopening leaves application settings untouched',()=>fixture(async root=>{
  const file=path.join(root,'studio-settings.json');fs.writeFileSync(file,'unchanged');const g=flow(root);await g.init();await g.reopen(false);await g.skip();a.deepEqual(readOnboarding(root).preference,pref('dismissed',1));const normal=flow(root);await normal.init();a.equal(normal.active,false);a.equal(normal.suppressed,false);await normal.reopen(true);a.equal(normal.step,2);await normal.later();await normal.libraryDone();await normal.finish();a.equal(fs.readFileSync(file,'utf8'),'unchanged');
}));
test('strict bounded preference validation, malformed state is nonblocking; ordinary malformed file can be replaced explicitly',()=>fixture(async root=>{
  for(const v of [null,[],{},pref('active',0),pref('completed',3),pref('active',5),{...pref(),recordings:'private'},{...pref(),version:2}])a.throws(()=>validatePreference(v));
  const file=path.join(root,NAME);fs.writeFileSync(file,'bad json');const g=flow(root);await g.init();a.equal(g.active,false);await g.reopen(false);a.deepEqual(readOnboarding(root).preference,pref());
  fs.writeFileSync(file,'x'.repeat(1025));a.deepEqual(readOnboarding(root),{preference:null,fresh:false});a.throws(()=>saveOnboarding(root,pref()));
  a.equal(fs.readFileSync(file,'utf8').length,1025);
}));
test('linked preference is not read or replaced',()=>fixture(async root=>{
  const outside=path.join(root,'outside');fs.writeFileSync(outside,'keep');try{fs.symlinkSync(outside,path.join(root,NAME),'file');}catch(e){if(['EPERM','EACCES','ENOSYS'].includes(e.code))return;throw e;}
  a.deepEqual(readOnboarding(root),{preference:null,fresh:false});a.throws(()=>saveOnboarding(root,pref()));a.equal(fs.readFileSync(outside,'utf8'),'keep');
}));
test('write failure does not block use, and saving cannot race another guide transition',()=>fixture(async root=>{
  let reject;const g=flow(root,{saveOnboarding:()=>new Promise((_,r)=>{reject=r;})});const pending=g.init();await Promise.resolve();a.equal(g.saving,true);a.equal(await g.skip(),false);reject(Error('fixture'));await pending;a.equal(g.active,true);a.match(g.error,/could not be saved/);a.equal(g.saving,false);a.equal(fs.existsSync(path.join(root,NAME)),false);
}));
test('installed and portable use distinct active profile preferences',()=>fixture(async root=>{
  const installed=path.join(root,'installed'),exe=path.join(root,'CuePoint.exe');fs.mkdirSync(installed);fs.writeFileSync(exe,'fixture');
  const app={isPackaged:true,getPath:()=>installed,setName(){},setPath(){}};
  const normal=configureProfile(app,exe);saveOnboarding(normal.profile,pref('completed',4));fs.writeFileSync(path.join(root,MARKER),MARKER_TEXT);
  const portable=configureProfile(app,exe);a.equal(portable.portable,true);a.equal(readOnboarding(portable.profile).fresh,true);saveOnboarding(portable.profile,pref('dismissed',2));a.deepEqual(readOnboarding(normal.profile).preference,pref('completed',4));a.deepEqual(readOnboarding(portable.profile).preference,pref('dismissed',2));
}));
