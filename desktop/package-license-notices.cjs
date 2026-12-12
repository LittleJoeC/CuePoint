'use strict';
// Private qualification notice staging. This is not a public release gate.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
function digest(bytes){return {bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};}
function readRegular(file){const s=fs.lstatSync(file);assert.ok(s.isFile()&&!s.isSymbolicLink(),'Not a regular notice file: '+file);return fs.readFileSync(file);}
function readNoticeBundle(dir){
  const actual={},contents=new Map();
  function walk(current){
    const s=fs.lstatSync(current);assert.ok(s.isDirectory()&&!s.isSymbolicLink(),'Unsafe notice directory: '+current);
    for(const name of fs.readdirSync(current).sort()){
      const file=path.join(current,name),rel=path.relative(dir,file).split(path.sep).join('/'),entry=fs.lstatSync(file);
      assert.ok(!entry.isSymbolicLink(),'Linked notice refused: '+rel);
      if(entry.isDirectory())walk(file);else{const bytes=readRegular(file);contents.set(rel,bytes);if(rel!=='MANIFEST.json')actual[rel]=digest(bytes);}
    }
  }
  walk(dir);
  const manifest=JSON.parse(contents.get('MANIFEST.json').toString('utf8'));
  assert.equal(manifest.format,1);assert.deepEqual(actual,manifest.files,'License notice inventory mismatch');
  for(const rel of ['README.txt','SOURCE-EVIDENCE.json','SQLite-embedded-comment-extract.txt','original-notices/Node-26.13.1-LICENSE/Node-26.13.1-LICENSE.txt','original-notices/Node-24.22.3-LICENSE/Node-24.22.3-LICENSE.txt','original-notices/FFmpeg-20261101/COPYING.LGPLv3','original-notices/FFmpeg-20261101/COPYING.GPLv3','original-notices/Chromium-FFmpeg/COPYING.LGPLv2.1','original-notices/SQLite3MultipleCiphers-2.3.5/LICENSE'])assert.ok(contents.get(rel)?.length>0,'Missing required notice: '+rel);
  return contents;
}
function stageLicenseNotices(payload,root,source=path.join(__dirname,'license-notices')){
  const contents=readNoticeBundle(source),license=readRegular(path.join(root,'LICENSE'));
  const text=license.toString('utf8');assert.ok(text.includes('Copyright (c) 2026 Chris Le')&&text.includes('Copyright (c) 2026 Joe C.')&&text.startsWith('MIT License'),'Application MIT attribution missing');
  // The existing Electron and backend licenses must remain intact and separate.
  for(const rel of ['LICENSE','LICENSES.chromium.html','resources/backend/LICENSE'])assert.ok(readRegular(path.join(payload,rel)).length>0,'Missing existing license: '+rel);
  assert.deepEqual(readRegular(path.join(payload,'resources/backend/LICENSE')),license,'Backend MIT license differs');
  const dest=path.join(payload,'licenses');fs.mkdirSync(dest); // exclusive; no merge or overwrite
  contents.set('CuePoint-MIT.txt',license);
  for(const [rel,bytes] of contents){const file=path.join(dest,rel);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,bytes,{flag:'wx'});assert.deepEqual(readRegular(file),bytes,'Staged notice differs: '+rel);}
  return {files:contents.size,bytes:[...contents.values()].reduce((n,b)=>n+b.length,0)};
}
module.exports={readNoticeBundle,stageLicenseNotices};
