'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {planSqlite,planLocales}=require('./package-footprint.cjs');
function fixture(fn){const root=fs.mkdtempSync(path.join(os.tmpdir(),'cuepoint-footprint-'));try{return fn(root);}finally{fs.rmSync(root,{recursive:true,force:true});}}
function put(root,rel,data='fixture'){const f=path.join(root,rel);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,data);return f;}
function sqlite(root,version='12.11.1'){
  put(root,'package.json',JSON.stringify({name:'better-sqlite3-multiple-ciphers',version,main:'lib/index.js'}));
  for(const rel of ['LICENSE','lib/index.js','lib/database.js','build/Release/better_sqlite3.node','binding.gyp','index.d.ts','src/addon.cpp','src/objects/example.hpp','deps/sqlite3/sqlite3.c','deps/sqlite3/sqlite3.h','deps/copy.js','deps/sqlite3/LICENSE','src/NOTICE','deps/sqlite3/unknown.json','README.md'])put(root,rel);
}
test('SQLite plan excludes only qualified compilation inputs and preserves runtime, licenses and unknown files',()=>fixture(root=>{
  sqlite(root);const plan=planSqlite(root),rel=[...plan.excluded].map(f=>path.relative(root,f).split(path.sep).join('/')).sort();
  assert.deepEqual(rel,['binding.gyp','deps/copy.js','deps/sqlite3/sqlite3.c','deps/sqlite3/sqlite3.h','index.d.ts','src/addon.cpp','src/objects/example.hpp']);
  assert.equal(plan.bytes,7*Buffer.byteLength('fixture'));
  for(const file of plan.excluded)assert.ok(fs.existsSync(file),'plan must not mutate installed files');
}));
test('SQLite plan refuses unqualified versions and missing native addon',()=>fixture(root=>{
  sqlite(root,'12.12.0');assert.throws(()=>planSqlite(root),/Unqualified SQLite/);
  sqlite(root);fs.unlinkSync(path.join(root,'build/Release/better_sqlite3.node'));assert.throws(()=>planSqlite(root),/ENOENT|invalid qualified file/);
}));
test('locale plan keeps English variants and unknown resources; excludes only other locale packs',()=>fixture(root=>{
  for(const rel of ['locales/en-US.pak','locales/en-GB.pak','locales/de.pak','locales/zh-CN.pak','locales/es-419.pak','locales/NOTICE','locales/other-file.pak','resources.pak'])put(root,rel);
  const plan=planLocales(root);
  assert.deepEqual(plan.retained,['en-GB.pak','en-US.pak']);
  assert.deepEqual([...plan.excluded].map(f=>path.basename(f)).sort(),['de.pak','es-419.pak','zh-CN.pak']);
  assert.equal(plan.bytes,3*Buffer.byteLength('fixture'));
  for(const file of plan.excluded)assert.ok(fs.existsSync(file));
}));
test('locale plan refuses absent or empty English packs',()=>fixture(root=>{
  put(root,'locales/en-US.pak');put(root,'locales/de.pak');assert.throws(()=>planLocales(root),/ENOENT|invalid qualified file/);
  put(root,'locales/en-GB.pak','');assert.throws(()=>planLocales(root),/invalid qualified file/);
}));
