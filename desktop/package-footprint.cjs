'use strict';
// Release-only pruning of qualified build inputs and unused Chromium locales.
// Never change the installed runtime or remove unknown files / license notices.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const SQLITE_REL=path.join('node_modules','better-sqlite3-multiple-ciphers');
const ENGLISH=new Set(['en-US.pak','en-GB.pak']);
function regular(file){const s=fs.lstatSync(file);assert.ok(s.isFile()&&!s.isSymbolicLink()&&s.size>0,'Missing or invalid qualified file: '+file);return s;}
function directory(dir){const s=fs.lstatSync(dir);assert.ok(s.isDirectory()&&!s.isSymbolicLink(),'Invalid qualified directory: '+dir);}
function planSqlite(root){
  root=path.resolve(root);directory(root);
  const pkg=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
  assert.ok(pkg.name==='better-sqlite3-multiple-ciphers'&&pkg.version==='12.11.1'&&pkg.main==='lib/index.js','Unqualified SQLite package version or layout');
  for(const file of ['package.json','LICENSE','lib/index.js','lib/database.js','build/Release/better_sqlite3.node'])regular(path.join(root,file));
  const excluded=new Set();let bytes=0;
  function add(file){const s=fs.lstatSync(file);assert.ok(s.isFile()&&!s.isSymbolicLink(),'Invalid build-only file: '+file);excluded.add(file);bytes+=s.size;}
  function walk(dir,pattern){
    directory(dir);
    for(const name of fs.readdirSync(dir)){
      const file=path.join(dir,name),s=fs.lstatSync(file);
      assert.ok(!s.isSymbolicLink(),'Linked build path: '+file);
      if(s.isDirectory())walk(file,pattern);
      else if(s.isFile()&&pattern.test(name))add(file);
    }
  }
  // These specific files are native compilation inputs, not runtime bindings.
  for(const rel of ['binding.gyp','index.d.ts','deps/common.gypi','deps/copy.js','deps/defines.gypi','deps/sqlite3.gyp','deps/test_extension.c','deps/update-sqlite3mc.sh']){
    const file=path.join(root,rel);if(fs.existsSync(file))add(file);
  }
  walk(path.join(root,'src'),/\.(?:cpp|hpp)$/i);
  walk(path.join(root,'deps','sqlite3'),/\.(?:c|h)$/i);
  return {excluded,bytes};
}
function planLocales(electronDist){
  const dir=path.resolve(electronDist,'locales');directory(dir);
  for(const name of ENGLISH)regular(path.join(dir,name));
  const excluded=new Set();let bytes=0;
  for(const name of fs.readdirSync(dir)){
    if(ENGLISH.has(name)||!(/^[a-z]{2,3}(?:-[A-Za-z0-9]+)*\.pak$/.test(name)))continue;
    const file=path.join(dir,name),s=regular(file);excluded.add(file);bytes+=s.size;
  }
  return {excluded,bytes,retained:[...ENGLISH].sort()};
}
module.exports={SQLITE_REL,planSqlite,planLocales};
