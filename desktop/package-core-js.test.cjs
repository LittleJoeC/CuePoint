'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {CORE_REL,planCoreJs}=require('./package-core-js.cjs');
const {execFileSync}=require('node:child_process');
function fixture(fn){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'cuepoint-core-js-'));
  const paths=['core-js','promise-duplex','promise-readable'].map(n=>path.join('node_modules',n));
  function write(rel,content){const file=path.join(root,rel);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,content);}
  function core(rel,content){write(path.join(CORE_REL,rel),content);}
  try{
    write('package.json','{}');
    core('package.json',JSON.stringify({name:'core-js',version:'3.47.0'}));
    core('LICENSE','fixture license');
    core('modules/es.symbol.async-iterator.js',"require('../internals/a');");
    core('internals/a.js',"module.exports=require('./b');");
    core('internals/b.js','module.exports=42;');
    core('internals/unused.js','throw Error("unused");');
    for(const name of ['promise-duplex','promise-readable']){
      write(path.join('node_modules',name,'package.json'),JSON.stringify({name,version:'6.0.0',dependencies:{'core-js':'^3.6.5'}}));
      write(path.join('node_modules',name,'index.js'),"require('core-js/modules/es.symbol.async-iterator');module.exports=42;");
    }
    return fn({root,paths,write,core});
  }finally{fs.rmSync(root,{recursive:true,force:true});}
}
test('retains the actual recursive closure and license, not unused files',()=>fixture(({root,paths})=>{
  const plan=planCoreJs(root,paths);
  assert.equal(plan.modules,3);
  assert.deepEqual(plan.files,['LICENSE','internals/a.js','internals/b.js','modules/es.symbol.async-iterator.js','package.json'].map(p=>path.normalize(p)).sort());
  // Stage in a separate dependency root with no development ancestor fallback.
  const isolated=fs.mkdtempSync(path.join(os.tmpdir(),'cuepoint-core-js-isolated-'));
  try{
    for(const rel of plan.files){const target=path.join(isolated,CORE_REL,rel);fs.mkdirSync(path.dirname(target),{recursive:true});fs.copyFileSync(path.join(root,CORE_REL,rel),target);}
    for(const rel of paths.filter(p=>p!==CORE_REL))fs.cpSync(path.join(root,rel),path.join(isolated,rel),{recursive:true});
    const value=execFileSync(process.execPath,['-e',"process.stdout.write(String(require('promise-duplex')+require('promise-readable')))"],{cwd:isolated,encoding:'utf8',env:{...process.env,NODE_PATH:'',NODE_OPTIONS:''}});
    assert.equal(value,'84');
  }finally{fs.rmSync(isolated,{recursive:true,force:true});}
}));
test('refuses new imports, computed dependencies and changed versions',()=>fixture(({root,paths,write,core})=>{
  const consumer=path.join('node_modules','promise-duplex','index.js');
  write(consumer,"require('core-js/full');");assert.throws(()=>planCoreJs(root,paths),/Unqualified core-js reference/);
  write(consumer,"require('core-js/modules/es.symbol.async-iterator');");
  core('internals/a.js',"const target='./b';require(target);");assert.throws(()=>planCoreJs(root,paths),/Computed or external/);
  core('internals/a.js',"require('./b');");
  core('package.json',JSON.stringify({name:'core-js',version:'3.48.0'}));assert.throws(()=>planCoreJs(root,paths),/Unqualified core-js version/);
}));
test('refuses unexpected compiled backend references',()=>fixture(({root,paths,write})=>{
  write('dist/main.js',"require('core-js');");assert.throws(()=>planCoreJs(root,paths,['dist/main.js']),/Unqualified core-js reference/);
}));
