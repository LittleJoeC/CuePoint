'use strict';
// Release-only optimization for the audited, installed Promise Socket stack.
// Keep the actual upstream polyfill and its literal CommonJS dependency closure.
// Any unqualified layout/import/version causes the caller to retain the full package.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {createRequire}=require('node:module');
const CORE_REL=path.join('node_modules','core-js');
const ENTRY='core-js/modules/es.symbol.async-iterator';
const EXPECTED=new Map([['promise-duplex','6.0.0'],['promise-readable','6.0.0']]);
function inside(root,file){const rel=path.relative(root,file);return rel!==''&&rel!=='..'&&!rel.startsWith('..'+path.sep)&&!path.isAbsolute(rel);}
function readJson(file){return JSON.parse(fs.readFileSync(file,'utf8'));}
function planCoreJs(root,paths,modules=[],ts=require('typescript')){
  root=path.resolve(root);const core=path.join(root,CORE_REL);
  const packages=paths.map(rel=>({dir:path.resolve(root,rel),manifest:readJson(path.join(root,rel,'package.json'))}));
  const cores=packages.filter(p=>p.manifest.name==='core-js');
  assert.ok(cores.length===1&&cores[0].dir===core&&cores[0].manifest.version==='3.47.0','Unqualified core-js version or layout');
  const consumers=new Set(),seenImports=new Set(),entries=new Set();
  function declaresCore(m){return ['dependencies','optionalDependencies','peerDependencies'].some(k=>Object.hasOwn(m[k]??{},'core-js'));}
  assert.ok(!declaresCore(readJson(path.join(root,'package.json'))),'Unexpected direct core-js dependency');
  for(const p of packages){
    if(!declaresCore(p.manifest))continue;
    const name=p.manifest.name;
    assert.ok(EXPECTED.get(name)===p.manifest.version&&!consumers.has(name),'Unqualified core-js consumer: '+name);
    consumers.add(name);
  }
  assert.equal(consumers.size,EXPECTED.size,'Missing audited core-js consumer');
  function auditSource(file,consumer){
    const source=fs.readFileSync(file,'utf8');
    if(!source.includes('core-js'))return;
    const tree=ts.createSourceFile(file,source,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
    function visit(n){
      if(ts.isStringLiteralLike(n)&&(n.text==='core-js'||n.text.startsWith('core-js/'))){
        assert.ok(consumers.has(consumer)&&n.text===ENTRY,'Unqualified core-js reference: '+file+' -> '+n.text);
        const resolved=createRequire(file).resolve(n.text);
        assert.ok(inside(core,resolved),'Core-js import resolved outside qualified package: '+file);
        entries.add(resolved);seenImports.add(consumer);
      }
      ts.forEachChild(n,visit);
    }
    visit(tree);
  }
  function walk(dir,consumer){
    for(const name of fs.readdirSync(dir)){
      if(name==='node_modules')continue;
      const file=path.join(dir,name),st=fs.lstatSync(file);
      assert.ok(!st.isSymbolicLink(),'Linked dependency path: '+file);
      if(st.isDirectory())walk(file,consumer);
      else if(/\.(?:js|cjs|mjs)$/i.test(name))auditSource(file,consumer);
    }
  }
  for(const p of packages)if(p.dir!==core)walk(p.dir,p.manifest.name);
  for(const rel of modules)if(/\.(?:js|cjs|mjs)$/i.test(rel))auditSource(path.join(root,rel),'');
  assert.equal(seenImports.size,EXPECTED.size,'Missing audited polyfill import');
  assert.equal(entries.size,1,'Multiple polyfill entry points');
  const files=new Set(),visited=new Set(),todo=[...entries];
  function retain(file){
    assert.ok(inside(core,file),'Polyfill dependency outside package: '+file);
    const st=fs.lstatSync(file);assert.ok(st.isFile()&&!st.isSymbolicLink(),'Invalid polyfill file: '+file);
    const key=p=>process.platform==='win32'?p.toLowerCase():p;
    assert.equal(key(fs.realpathSync.native(file)),key(file),'Redirected polyfill file: '+file);
    files.add(path.relative(core,file));
  }
  retain(path.join(core,'package.json'));retain(path.join(core,'LICENSE'));
  for(const name of ['README.md','LICENSE.md','LICENSE.txt','NOTICE','NOTICE.md']){
    const file=path.join(core,name);if(fs.existsSync(file))retain(file);
  }
  while(todo.length){
    const file=todo.pop();if(visited.has(file))continue;visited.add(file);retain(file);
    for(let dir=path.dirname(file);dir!==core;dir=path.dirname(dir)){
      const manifest=path.join(dir,'package.json');if(fs.existsSync(manifest))retain(manifest);
    }
    if(file.endsWith('.json'))continue;
    assert.ok(/\.(?:js|cjs)$/i.test(file),'Unqualified polyfill module: '+file);
    const tree=ts.createSourceFile(file,fs.readFileSync(file,'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
    const resolve=createRequire(file).resolve;
    function visit(n){
      if(ts.isCallExpression(n)){
        const c=n.expression;
        if(ts.isIdentifier(c)&&c.text==='require'||ts.isPropertyAccessExpression(c)&&ts.isIdentifier(c.expression)&&((c.expression.text==='require'&&c.name.text==='resolve')||(c.expression.text==='module'&&c.name.text==='require'))){
          assert.ok(n.arguments.length===1&&ts.isStringLiteralLike(n.arguments[0])&&n.arguments[0].text.startsWith('.'),'Computed or external polyfill dependency: '+file);
          const resolved=resolve(n.arguments[0].text);assert.ok(inside(core,resolved),'Polyfill dependency outside package: '+resolved);todo.push(resolved);
        }
        assert.ok(c.kind!==ts.SyntaxKind.ImportKeyword,'Dynamic polyfill import: '+file);
      }
      ts.forEachChild(n,visit);
    }
    visit(tree);
  }
  return {rel:CORE_REL,files:[...files].sort(),modules:visited.size};
}
module.exports={CORE_REL,planCoreJs};
