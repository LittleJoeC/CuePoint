'use strict';
const {test}=require('node:test'), assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {checkFiles,checkRuntime,REQUIRED}=require('./preflight.cjs');
test('missing and complete dashboard layout',()=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'studio-'));try{assert.deepEqual(checkFiles(root),REQUIRED);for(const f of REQUIRED){const file=path.join(root,f);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'fixture');}assert.deepEqual(checkFiles(root),[]);fs.unlinkSync(path.join(root,REQUIRED[0]));assert.deepEqual(checkFiles(root),[REQUIRED[0]]);}finally{fs.rmSync(root,{recursive:true,force:true});}});
test('missing runtime fails closed',async()=>{assert.equal((await checkRuntime('',process.cwd())).ok,false);});
test('runtime probe requires actual native dependency',async()=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'studio-'));try{assert.equal((await checkRuntime(process.execPath,root)).ok,false);}finally{fs.rmSync(root,{recursive:true,force:true});}});
