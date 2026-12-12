'use strict';
const {test}=require('node:test');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const {inventory,planDependencyCleanup,cleanupStagedDependencies,NOTICE_FILE}=require('./package-dependency-cleanup.cjs');
function fixture(fn){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'cuepoint-staged-deps-'));
  function put(rel,text){const file=path.join(root,rel);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);return file;}
  try{
    const dependencies={runtime:'1.0.0'};put('package.json',JSON.stringify({dependencies}));
    for(const name of ['runtime','installer','shared']){
      put('node_modules/'+name+'/package.json',JSON.stringify({name,version:'1.0.0',main:'index.js'}));
      put('node_modules/'+name+'/LICENSE','Original license: '+name+'\n');
    }
    put('node_modules/runtime/index.js',"module.exports=require('shared')+1;");
    put('node_modules/runtime/index.js.map','{}');
    put('node_modules/runtime/test/test.js',"require('installer');");
    put('node_modules/runtime/README.md','Runtime attribution');
    put('node_modules/installer/index.js',"module.exports=require('shared');");
    put('node_modules/shared/index.js','module.exports=41;');
    put('dist/main.js',"module.exports=require('runtime');");
    const before=inventory(root);
    const qualified={files:before.files.size,sha256:before.sha256,directDependencies:dependencies,installationPackages:['node_modules/installer'],developmentFiles:['node_modules/runtime/index.js.map','node_modules/runtime/test/test.js']};
    return fn({root,put,before,qualified,modules:['dist/main.js']});
  }finally{fs.rmSync(root,{recursive:true,force:true});}
}
test('exact staged snapshot removes only audited installation instances and development files; preserves retained bytes and all notices',()=>fixture(({root,before,qualified,modules})=>{
  const plan=planDependencyCleanup(root,modules,qualified);
  assert.equal(plan.excluded.size,5);assert.equal(inventory(root).sha256,before.sha256,'planning must be read-only');
  const result=cleanupStagedDependencies(root,modules,qualified);
  assert.equal(result.applied,true);assert.equal(result.files,5);assert.equal(result.notices,1);assert.equal(result.installationPackages,1);
  assert.ok(!fs.existsSync(path.join(root,'node_modules/installer')));
  assert.ok(!fs.existsSync(path.join(root,'node_modules/runtime/test')));
  assert.ok(fs.readFileSync(path.join(root,NOTICE_FILE),'utf8').includes('Original license: installer\n'));
  const after=inventory(root);for(const [rel,entry] of after.files)assert.equal(entry.sha256,before.files.get(rel).sha256);
  assert.equal(after.files.size,before.files.size-5);
  assert.equal(execFileSync(process.execPath,['-e',"process.stdout.write(String(require('./dist/main.js')))"],{cwd:root,encoding:'utf8',env:{...process.env,NODE_PATH:'',NODE_OPTIONS:''}}),'42');
}));
test('changed bytes or added/missing files cause complete fallback with no deletions',()=>fixture(({root,put,qualified,modules})=>{
  const check=()=>{const before=inventory(root).sha256;const result=cleanupStagedDependencies(root,modules,qualified);assert.equal(result.applied,false);assert.match(result.reason,/Unqualified staged dependency snapshot/);assert.equal(inventory(root).sha256,before);assert.ok(!fs.existsSync(path.join(root,NOTICE_FILE)));};
  put('node_modules/shared/index.js','module.exports=40;');check();put('node_modules/shared/index.js','module.exports=41;');
  const extra=put('node_modules/installer/unknown.js','unexpected');check();fs.unlinkSync(extra);
  fs.unlinkSync(path.join(root,'node_modules/runtime/index.js.map'));check();
}));
test('new direct dependency or backend import of an excluded package/file refuses cleanup',()=>fixture(({root,put,qualified,modules,before})=>{
  const check=regex=>{const result=cleanupStagedDependencies(root,modules,qualified);assert.equal(result.applied,false);assert.match(result.reason,regex);assert.equal(inventory(root).sha256,before.sha256);};
  put('package.json',JSON.stringify({dependencies:{runtime:'1.0.0',installer:'1.0.0'}}));check(/Unqualified direct runtime dependencies/);
  put('package.json',JSON.stringify({dependencies:{runtime:'1.0.0'}}));
  for(const source of ["require('installer');","require('runtime/index.js.map');","import('installer');","export {x} from 'installer';"]){put('dist/main.js',source);check(/Runtime references proposed exclusion/);}
  put('dist/main.js',"const target='installer';require(target);");check(/Computed dependency/);
}));
test('retained upstream JavaScript importing a proposed exclusion is rejected even for an audited snapshot',()=>fixture(({root,put,qualified,modules})=>{
  put('node_modules/runtime/index.js',"module.exports=require('installer');");
  const current=inventory(root),changed={...qualified,sha256:current.sha256};
  const result=cleanupStagedDependencies(root,modules,changed);assert.equal(result.applied,false);assert.match(result.reason,/Runtime references proposed exclusion/);assert.equal(inventory(root).sha256,current.sha256);
}));
test('linked dependencies fail planning without following or mutating the link',()=>fixture(({root,qualified,modules})=>{
  const target=path.join(root,'node_modules/shared'),link=path.join(root,'node_modules/linked');
  try{fs.symlinkSync(target,link,'junction');}catch(e){if(e.code==='EPERM'||e.code==='EACCES')return;throw e;}
  const result=cleanupStagedDependencies(root,modules,qualified);assert.equal(result.applied,false);assert.match(result.reason,/Linked staged dependency/);assert.ok(fs.lstatSync(link).isSymbolicLink());
}));

test('conditional ESM exports resolve with import conditions, not require conditions',()=>fixture(({root,put,qualified,modules})=>{
  put('node_modules/shared/package.json',JSON.stringify({name:'shared',version:'1.0.0',exports:{import:'./esm.mjs',require:'./index.js'}}));
  put('node_modules/shared/esm.mjs','export default 42;');
  put('dist/main.js',"import('shared');");
  const snap=inventory(root),q={...qualified,files:snap.files.size,sha256:snap.sha256};
  const plan=planDependencyCleanup(root,modules,q);
  assert.ok(plan.imports.some(i=>i.rel==='dist/main.js'&&i.resolved==='node_modules/shared/esm.mjs'));
  assert.ok(plan.imports.some(i=>i.rel==='node_modules/runtime/index.js'&&i.resolved==='node_modules/shared/index.js'));
  const refused=cleanupStagedDependencies(root,modules,{...q,developmentFiles:[...q.developmentFiles,'node_modules/shared/esm.mjs']});
  assert.equal(refused.applied,false);assert.match(refused.reason,/Runtime references proposed exclusion/);assert.equal(inventory(root).sha256,snap.sha256);
  assert.equal(cleanupStagedDependencies(root,modules,q).applied,true);
}));
test('missing ESM file and unknown computed imports refuse before mutation',()=>fixture(({root,put,qualified,modules,before})=>{
  for(const source of ["import('./missing.mjs');","const name='shared'; import(name);","const name='shared'; module.require(name);"]){
    put('dist/main.js',source);const result=cleanupStagedDependencies(root,modules,qualified);
    assert.equal(result.applied,false);assert.equal(inventory(root).sha256,before.sha256);assert.ok(!fs.existsSync(path.join(root,NOTICE_FILE)));
  }
}));
test('qualified computed import binds exact source and destination; changed source refuses',()=>fixture(({root,put,qualified,modules})=>{
  const {createHash}=require('node:crypto');
  const file='node_modules/runtime/index.js',source="const name='shared'; import(name);";
  put(file,source);const snap=inventory(root);
  const dynamicImport={file,line:1,mode:'import',expression:'import(name)',sourceSha256:createHash('sha256').update(source).digest('hex'),literalTarget:'shared',resolved:'node_modules/shared/index.js'};
  const q={...qualified,sha256:snap.sha256,dynamicImport};
  assert.ok(planDependencyCleanup(root,modules,q).imports.some(i=>i.rel===file&&i.mode==='import'&&i.resolved===dynamicImport.resolved));
  put(file,source+'\n');const changed=inventory(root);
  const refused=cleanupStagedDependencies(root,modules,{...q,sha256:changed.sha256});
  assert.equal(refused.applied,false);assert.match(refused.reason,/Computed dependency/);assert.equal(inventory(root).sha256,changed.sha256);
}));
