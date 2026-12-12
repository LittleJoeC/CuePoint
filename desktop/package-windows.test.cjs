'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {productionPaths,copyProduction,copyTree,inside}=require('./package-windows.cjs');
function fixture(fn){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'studio-package-'));try{return fn(dir);}finally{fs.rmSync(dir,{recursive:true,force:true});}}
function pkg(dir,name){fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({name,version:'1.0.0'}));fs.writeFileSync(path.join(dir,'index.js'),'module.exports=42;');}
test('production list preserves nested and scoped package layout, excludes unlisted packages',()=>fixture(dir=>{
  const root=path.join(dir,'project with spaces'),backend=path.join(dir,'backend');
  const a=path.join(root,'node_modules','a'),b=path.join(a,'node_modules','@scope','b'),dev=path.join(root,'node_modules','dev'),nestedDev=path.join(a,'node_modules','other');
  pkg(a,'a');pkg(b,'@scope/b');pkg(dev,'dev');pkg(nestedDev,'other');
  const paths=productionPaths(root,[root,b,a,a].join('\r\n'));
  assert.deepEqual(paths,[path.relative(root,a),path.relative(root,b)]);
  copyProduction(root,backend,paths);
  assert.equal(require(path.join(backend,path.relative(root,a),'index.js')),42);
  assert.equal(require(path.join(backend,path.relative(root,b),'index.js')),42);
  assert.equal(fs.existsSync(path.join(backend,path.relative(root,dev))),false);
  assert.equal(fs.existsSync(path.join(backend,path.relative(root,nestedDev))),false);
}));
test('refuses dependency paths outside the root or missing package metadata',()=>fixture(dir=>{
  const root=path.join(dir,'root'),outside=path.join(dir,'elsewhere'),bad=path.join(root,'node_modules','bad');
  pkg(outside,'elsewhere');fs.mkdirSync(bad,{recursive:true});
  assert.throws(()=>productionPaths(root,[root,outside].join('\n')),/outside node_modules/);
  assert.throws(()=>productionPaths(root,[root,bad].join('\n')));
  assert.throws(()=>productionPaths(root,root),/No runtime dependencies/);
  assert.equal(inside(root,root),false);assert.equal(inside(root,outside),false);
}));
test('exclusive copy preserves previous output and refuses symbolic links',()=>fixture(dir=>{
  const from=path.join(dir,'src'),dest=path.join(dir,'dst');pkg(from,'a');copyTree(from,dest);
  assert.throws(()=>copyTree(from,dest),/EEXIST/);
  assert.equal(fs.readFileSync(path.join(dest,'index.js'),'utf8'),'module.exports=42;');
  // Windows may disallow symlink creation without developer mode; the other
  // assertions remain valid even when this optional fixture cannot be created.
  const link=path.join(dir,'link');try{fs.symlinkSync(from,link,'junction');}catch(e){if(e.code==='EPERM'||e.code==='EACCES')return;throw e;}
  assert.throws(()=>copyTree(link,path.join(dir,'bad')),/Linked path refused/);
}));
test('smoke guard rejects dependencies borrowed from development ancestors',()=>fixture(dir=>{
  const {execFileSync}=require('node:child_process');
  const {GUARD_SOURCE}=require('./package-windows.cjs');
  const backend=path.join(dir,'out','backend'),ancestor=path.join(dir,'node_modules','borrowed');
  pkg(ancestor,'borrowed');fs.mkdirSync(backend,{recursive:true});
  const guard=path.join(backend,'guard.cjs');fs.writeFileSync(guard,GUARD_SOURCE);
  const run = () => execFileSync(process.execPath, ['--require', guard, '-e', "process.stdout.write(String(require('borrowed')))"], { cwd: backend, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.throws(run,/resolved outside bundled backend/);
  pkg(path.join(backend,'node_modules','borrowed'),'borrowed');
  assert.equal(run().trim(),'42');
}));

test('CuePoint master icon has Windows taskbar and Explorer sizes',()=>{
  const {readIcon}=require('./windows-icon-resource.cjs');
  const icon=fs.readFileSync(path.join(__dirname,'assets','cuepoint.ico'));
  assert.deepEqual(readIcon(icon),[16,20,24,32,40,48,64,96,128,256]);
  assert.throws(()=>readIcon(icon.subarray(0,20)));
});

test('runtime closure excludes unrelated diagnostics, data and source maps',()=>fixture(dir=>{
  const {runtimeFiles}=require('./package-runtime-files.cjs');
  const dist=path.join(dir,'dist');fs.mkdirSync(dist);
  for(const [name,text] of Object.entries({'main.js':"require('./worker'); require('node:fs');",'worker.js':"require('./data.json');",'data.json':'{}','unused-test.js':'throw Error()','main.js.map':'{}'}))fs.writeFileSync(path.join(dist,name),text);
  assert.deepEqual(runtimeFiles(dir,['dist/main.js']),['data.json','main.js','worker.js'].map(n=>path.join('dist',n)));
  fs.writeFileSync(path.join(dist,'worker.js'),"require('./missing')");assert.throws(()=>runtimeFiles(dir,['dist/main.js']));
  fs.writeFileSync(path.join(dist,'worker.js'),"const target='./data.json'; require(target)");assert.throws(()=>runtimeFiles(dir,['dist/main.js']),/Computed require/);
}));

test('distribution audit checks actual closure, refuses unknown identity literals and personal defaults',()=>fixture(dir=>{
  const {auditRuntimeDistribution}=require('./package-runtime-files.cjs');
  const {REQUIRED}=require('./preflight.cjs');
  const write=(rel,source)=>{const file=path.join(dir,rel);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,source);};
  for(const rel of REQUIRED.filter(p=>p.startsWith('research/')))write(rel,'fixture');
  write('dist/main.js',"const device='fedcba98-7654-4321-8765-abcdef123456'");
  assert.throws(()=>auditRuntimeDistribution(dir,['dist/main.js']),/Unreviewed identity literal/);
  write('dist/research/s3/s3-legacy-compatibility-fixture.js',"const fixture='12345678-1234-4567-89ab-123456789abc'");
  assert.deepEqual(auditRuntimeDistribution(dir,['dist/research/s3/s3-legacy-compatibility-fixture.js']).reviewedFixtureFiles,['dist/research/s3/s3-legacy-compatibility-fixture.js']);
  write('dist/main.js',String.raw`const old="R:\Private\Music\Database2\m.db"`);
  assert.throws(()=>auditRuntimeDistribution(dir,['dist/main.js']),/Developer filesystem default/);
  write('dist/main.js',String.raw`const old="\\fixture-host\private\file"`);
  assert.throws(()=>auditRuntimeDistribution(dir,['dist/main.js']),/Developer filesystem default/);
  assert.throws(()=>auditRuntimeDistribution(dir,['dist/s3-offline-metadata-preflight.js']),/Obsolete personal runtime dependency/);
  assert.throws(()=>auditRuntimeDistribution(dir,['dist/studio-device.json']),/Private data/);
  assert.throws(()=>auditRuntimeDistribution(dir,['dist/studio-legacy-compatibility.json']),/Private data/);
  assert.throws(()=>auditRuntimeDistribution(dir,['dist/copy-studio-legacy-compatibility.json.bak']),/Private data/);
  for(const name of ['studio-onboarding.json','studio-onboarding.json.fixture.tmp','copy-studio-onboarding.json.bak'])assert.throws(()=>auditRuntimeDistribution(dir,['dist/'+name]),/Private data/);
}));

test('smoke guard refuses external ESM resolutions and allows local ESM',()=>fixture(dir=>{
  const {execFileSync}=require('node:child_process'),{GUARD_SOURCE}=require('./package-windows.cjs');
  const backend=path.join(dir,'backend');fs.mkdirSync(backend);
  const guard=path.join(backend,'guard.cjs');fs.writeFileSync(guard,GUARD_SOURCE);
  fs.writeFileSync(path.join(dir,'outside.mjs'),'export default 41;');
  fs.writeFileSync(path.join(backend,'inside.mjs'),'export default 42;');
  const run=source=>execFileSync(process.execPath,['--require',guard,'--input-type=module','-e',source],{cwd:backend,encoding:'utf8',stdio:['ignore','pipe','pipe'],env:{...process.env,NODE_PATH:'',NODE_OPTIONS:''}});
  assert.throws(()=>run("await import('../outside.mjs')"),/resolved outside bundled backend/);
  assert.equal(run("process.stdout.write(String((await import('./inside.mjs')).default))"),'42');
}));

async function finalizationFixture(fn){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'cuepoint-finalize-'));
  const staging=path.join(root,'.building-fixture'),final=path.join(root,'CuePoint-fixture');
  fs.mkdirSync(staging);fs.writeFileSync(path.join(staging,'proof.txt'),'qualified bytes');
  const {finalizePackage}=require('./package-windows.cjs');
  try{await fn({staging,final,finalizePackage});}finally{fs.rmSync(root,{recursive:true,force:true});}
}
function renameError(code){return Object.assign(new Error('Synthetic rename refusal'),{code});}
test('package finalization retries transient refusals and preserves staged bytes',()=>finalizationFixture(async ({staging,final,finalizePackage})=>{
  let calls=0;const waits=[];
  await finalizePackage(staging,final,{rename:async (from,to)=>{calls++;if(calls<=2)throw renameError('EPERM');await fs.promises.rename(from,to);},wait:async ms=>{waits.push(ms);},log:()=>{}});
  assert.equal(calls,3);assert.deepEqual(waits,[250,500]);
  assert.equal(fs.existsSync(staging),false);assert.equal(fs.readFileSync(path.join(final,'proof.txt'),'utf8'),'qualified bytes');
}));
test('package finalization bounds retries and leaves staging intact on exhaustion',()=>finalizationFixture(async ({staging,final,finalizePackage})=>{
  let calls=0;const waits=[];
  await assert.rejects(finalizePackage(staging,final,{rename:async()=>{calls++;throw renameError('EBUSY');},wait:async ms=>{waits.push(ms);},log:()=>{}}),{code:'EBUSY'});
  assert.equal(calls,7);assert.deepEqual(waits,[250,500,1000,2000,4000,8000]);
  assert.equal(fs.existsSync(final),false);assert.equal(fs.readFileSync(path.join(staging,'proof.txt'),'utf8'),'qualified bytes');
}));
test('package finalization refuses permanent errors and existing destinations without retries',()=>finalizationFixture(async ({staging,final,finalizePackage})=>{
  let calls=0;const options={rename:async()=>{calls++;throw renameError('EXDEV');},wait:async()=>assert.fail('Unexpected retry'),log:()=>{}};
  await assert.rejects(finalizePackage(staging,final,options),{code:'EXDEV'});assert.equal(calls,1);
  fs.mkdirSync(final);fs.writeFileSync(path.join(final,'proof.txt'),'existing package');
  await assert.rejects(finalizePackage(staging,final,options),/destination already exists/);assert.equal(calls,1);
  assert.equal(fs.readFileSync(path.join(staging,'proof.txt'),'utf8'),'qualified bytes');assert.equal(fs.readFileSync(path.join(final,'proof.txt'),'utf8'),'existing package');
}));
