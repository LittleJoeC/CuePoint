'use strict';
// Release-only, exact-snapshot optimization. The 63 package instances were
// audited from the accepted Windows distribution (Node 26.13.1 / ABI 147).
// The SQLite prebuild-install edge was the only route to the 31 omitted
// instances. The native addon, bindings, shared dependencies, retained
// package metadata, documentation and license notices are NOT rewritten.
// If the staged snapshot or runtime imports differ, retain the full tree.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {isBuiltin}=require('node:module');
const {execFileSync}=require('node:child_process');
const {pathToFileURL,fileURLToPath}=require('node:url');
const QUALIFIED=require('./package-dependency-cleanup-qualified.json');
const NOTICE_FILE='THIRD-PARTY-REMOVED-INSTALLATION-NOTICES.txt';
const sha=b=>createHash('sha256').update(b).digest('hex');
const slash=s=>s.split(path.sep).join('/');
function inside(root,file){const rel=path.relative(root,file);return !!rel&&rel!=='..'&&!rel.startsWith('..'+path.sep)&&!path.isAbsolute(rel);}
function inventory(backend){
  const root=path.join(backend,'node_modules'),files=new Map();
  function walk(dir){
    const stat=fs.lstatSync(dir);assert.ok(stat.isDirectory()&&!stat.isSymbolicLink(),'Unsafe staged dependency directory: '+dir);
    for(const name of fs.readdirSync(dir)){
      const file=path.join(dir,name),s=fs.lstatSync(file);
      assert.ok(!s.isSymbolicLink(),'Linked staged dependency: '+file);
      if(s.isDirectory())walk(file);
      else{
        assert.ok(s.isFile(),'Non-regular staged dependency: '+file);
        const rel=slash(path.relative(backend,file));
        assert.ok(!/[\x00-\x1f\x7f]/.test(rel),'Invalid staged dependency name');
        files.set(rel,{file,bytes:s.size,sha256:sha(fs.readFileSync(file))});
      }
    }
  }
  walk(root);
  const hash=createHash('sha256');
  for(const rel of [...files.keys()].sort())hash.update(rel+'\0'+files.get(rel).sha256+'\n');
  return {files,sha256:hash.digest('hex')};
}
// Resolve in a fresh process on each pass: require() and ESM have different
// export conditions, and cached pre-cleanup resolutions must not hide changes.
const RESOLVE_SOURCE=String.raw`import fs from 'node:fs';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
const requests=JSON.parse(fs.readFileSync(0,'utf8'));
process.stdout.write(JSON.stringify(requests.map(({mode,request,parent})=>{
  try{return {url:mode==='import'?import.meta.resolve(request,parent):pathToFileURL(createRequire(parent).resolve(request)).href};}
  catch(error){return {error:error.code??error.message};}
})));
`;
function auditImports(backend,files,excluded,ts,dynamic){
  const requests=[],results=[];let dynamicCount=0;
  const realBackend=fs.realpathSync.native(backend);
  for(const rel of [...new Set(files)].sort()){
    if(!/\.(?:js|cjs|mjs)$/i.test(rel))continue;
    const file=path.resolve(backend,rel);assert.ok(inside(backend,file),'Runtime path outside staged backend');
    const bytes=fs.readFileSync(file),tree=ts.createSourceFile(file,bytes.toString('utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
    function check(n,arg,mode){
      let request,expected;
      if(arg&&ts.isStringLiteralLike(arg))request=arg.text;
      else{
        // The only qualified computed import is the reviewed upstream helper
        // in file-type 22.3.0. Its sole caller passes the literal 'strtok3'.
        const line=tree.getLineAndCharacterOfPosition(n.getStart(tree)).line+1;
        assert.ok(dynamic&&rel===dynamic.file&&mode===dynamic.mode&&line===dynamic.line&&n.getText(tree)===dynamic.expression&&sha(bytes)===dynamic.sourceSha256,'Computed dependency requires release review: '+rel);
        dynamicCount++;request=dynamic.literalTarget;expected=dynamic.resolved;
      }
      if(isBuiltin(request)){results.push({rel,mode,request,resolved:'node:'+request.replace(/^node:/,'')});return;}
      requests.push({rel,mode,request,parent:pathToFileURL(file).href,expected});
    }
    function visit(n){
      if((ts.isImportDeclaration(n)||ts.isExportDeclaration(n))&&n.moduleSpecifier)check(n,n.moduleSpecifier,'import');
      if(ts.isCallExpression(n)){
        const e=n.expression;
        const mode=e.kind===ts.SyntaxKind.ImportKeyword?'import':ts.isIdentifier(e)&&e.text==='require'?'require':ts.isPropertyAccessExpression(e)?(ts.isIdentifier(e.expression)&&((e.expression.text==='require'&&e.name.text==='resolve')||(e.expression.text==='module'&&e.name.text==='require'))?'require':e.expression.kind===ts.SyntaxKind.MetaProperty&&e.name.text==='resolve'?'import':null):null;
        if(mode){assert.equal(n.arguments.length,1,'Unqualified dependency invocation: '+rel);check(n,n.arguments[0],mode);}
      }
      ts.forEachChild(n,visit);
    }
    visit(tree);
  }
  assert.equal(dynamicCount,dynamic?1:0,'Missing or duplicate qualified computed import');
  if(requests.length){
    const resolutions=JSON.parse(execFileSync(process.execPath,['--experimental-import-meta-resolve','--input-type=module','-e',RESOLVE_SOURCE],{cwd:backend,input:JSON.stringify(requests),encoding:'utf8',timeout:60000,maxBuffer:16*1024*1024,windowsHide:true,env:{...process.env,NODE_OPTIONS:'',NODE_PATH:''}}));
    assert.equal(resolutions.length,requests.length,'Incomplete dependency resolution');
    for(let i=0;i<requests.length;i++){
      const {rel,mode,request,expected}=requests[i],result=resolutions[i];
      assert.ok(!result.error,'Unresolved runtime dependency: '+rel+' -> '+request+' ('+result.error+')');
      assert.ok(result.url?.startsWith('file:'),'Unqualified resolved dependency URL: '+rel+' -> '+request);
      const file=fileURLToPath(result.url);assert.ok(inside(backend,file),'Runtime dependency resolves outside staged backend: '+rel+' -> '+request);
      const real=fs.realpathSync.native(file);assert.ok(inside(realBackend,real)&&fs.statSync(real).isFile(),'Redirected or non-file dependency: '+rel+' -> '+request);
      const resolved=slash(path.relative(realBackend,real));
      assert.ok(!excluded.has(resolved),'Runtime references proposed exclusion: '+rel+' -> '+request);
      if(expected!==undefined)assert.equal(resolved,expected,'Qualified computed import target changed');
      results.push({rel,mode,request,resolved});
    }
  }
  return results;
}
function planDependencyCleanup(backend,modules,qualification=QUALIFIED,ts=require('typescript')){
  backend=path.resolve(backend);
  const manifest=JSON.parse(fs.readFileSync(path.join(backend,'package.json'),'utf8'));
  assert.deepEqual(manifest.dependencies,qualification.directDependencies,'Unqualified direct runtime dependencies');
  const snapshot=inventory(backend);
  assert.ok(snapshot.files.size===qualification.files&&snapshot.sha256===qualification.sha256,'Unqualified staged dependency snapshot (file count or SHA-256 changed)');
  const excluded=new Set();
  for(const pkg of qualification.installationPackages){
    assert.ok(snapshot.files.has(pkg+'/package.json'),'Missing audited installation package: '+pkg);
    for(const rel of snapshot.files.keys())if(rel.startsWith(pkg+'/'))excluded.add(rel);
  }
  for(const rel of qualification.developmentFiles){
    assert.ok(snapshot.files.has(rel),'Missing audited development file: '+rel);
    excluded.add(rel);
  }
  // Scan all retained JS, including alternate upstream entry points, plus
  // the actual compiled application closure. Resolve against the staging
  // tree before removing anything. Never use development ancestor modules.
  const imports=auditImports(backend,[...modules.map(slash),...[...snapshot.files.keys()].filter(rel=>!excluded.has(rel))],excluded,ts,qualification.dynamicImport);
  const notices=[];let bytes=0;
  for(const rel of [...excluded].sort()){
    const entry=snapshot.files.get(rel);bytes+=entry.bytes;
    if(/license|licence|copying|copyright|notice|authors/i.test(path.basename(rel))){
      // Preserve original notice bytes, even though the associated code is
      // not distributed. Keep a single path-labelled inventory for review.
      notices.push(Buffer.from('\n===== '+rel+' =====\n'),fs.readFileSync(entry.file),Buffer.from('\n'));
    }
  }
  const notice=notices.length?Buffer.concat([Buffer.from('CuePoint: original notices from omitted native installation dependencies.\nRetained runtime packages keep their original license files and documentation.\n'),...notices]):null;
  if(qualification.retained){
    const hash=createHash('sha256');let count=0,retainedBytes=0;
    for(const rel of [...snapshot.files.keys()].sort())if(!excluded.has(rel)){
      const entry=snapshot.files.get(rel);hash.update(rel+'\0'+entry.sha256+'\n');count++;retainedBytes+=entry.bytes;
    }
    assert.deepEqual({files:count,sha256:hash.digest('hex'),bytes:retainedBytes},qualification.retained,'Unqualified retained inventory');
  }
  if(qualification.notices)assert.deepEqual({count:notices.length/3,bytes:notice?.length??0,sha256:notice?sha(notice):null},qualification.notices,'Unqualified removed notices');
  return {excluded,snapshot,bytes,notice,notices:notices.length/3,imports};
}
function cleanupStagedDependencies(backend,modules,qualification=QUALIFIED,ts){
  backend=path.resolve(backend);let plan;
  // Only the non-mutating planning phase may fall back. An I/O failure after
  // pruning begins must fail the package, never publish a partial release.
  try{plan=planDependencyCleanup(backend,modules,qualification,ts);}
  catch(error){return {applied:false,reason:error.message};}
  if(plan.notice)fs.writeFileSync(path.join(backend,NOTICE_FILE),plan.notice,{flag:'wx'});
  const dirs=new Set(),root=path.join(backend,'node_modules');
  for(const rel of plan.excluded){
    const file=plan.snapshot.files.get(rel).file;fs.unlinkSync(file);
    for(let dir=path.dirname(file);inside(root,dir);dir=path.dirname(dir))dirs.add(dir);
  }
  for(const dir of [...dirs].sort((a,b)=>b.length-a.length))if(fs.readdirSync(dir).length===0)fs.rmdirSync(dir);
  const remaining=inventory(backend);
  assert.equal(remaining.files.size,plan.snapshot.files.size-plan.excluded.size,'Incorrect staged dependency count after cleanup');
  for(const [rel,entry] of plan.snapshot.files){
    if(plan.excluded.has(rel))assert.ok(!remaining.files.has(rel),'Excluded file survived: '+rel);
    else assert.equal(remaining.files.get(rel)?.sha256,entry.sha256,'Retained file changed: '+rel);
  }
  // A second isolated resolution audit detects newly missing or changed
  // entry points; any failure aborts staging before publication.
  assert.deepEqual(auditImports(backend,[...modules.map(slash),...remaining.files.keys()],new Set(),ts??require('typescript'),qualification.dynamicImport),plan.imports,'Retained dependency resolutions changed');
  if(qualification.retained)assert.equal(remaining.sha256,qualification.retained.sha256,'Retained inventory fingerprint differs');
  if(plan.notice)assert.deepEqual(fs.readFileSync(path.join(backend,NOTICE_FILE)),plan.notice,'Removed notices changed');
  return {applied:true,files:plan.excluded.size,bytes:plan.bytes,notices:plan.notices,noticeBytes:plan.notice?.length??0,installationPackages:qualification.installationPackages.length,remainingFiles:remaining.files.size};
}
module.exports={inventory,planDependencyCleanup,cleanupStagedDependencies,NOTICE_FILE};
