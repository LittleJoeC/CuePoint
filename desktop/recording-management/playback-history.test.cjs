'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {PlaybackHistory,validSelector}=require('./playback-history.cjs');
const root='K:\\Fixture Media\\Recordings',name='StageS3-2001-01-01T01-00-00-000Z-aa0001.jsonl',other='Other.jsonl',id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
function fixture(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'s3-playback-history-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return path.join(dir,'history.json');}
function saved(extra={}){return {payload:{filename:name,audioChoice:'Mix.flac'},seconds:50,duration:100,speed:2,...extra};}
test('persistent independent histories survive reopening, exact recording key and case-insensitive normalized root',t=>{
  const file=fixture(t),h=new PlaybackHistory(file);assert.equal(h.get(root,name),null);h.capture(root,saved());
  h.capture(root,saved({payload:{filename:other,audioChoice:'Mix.wav'},seconds:17,speed:.5}));
  const entry=h.get(root,name);assert.equal(entry.seconds,50);assert.equal(entry.duration,100);assert.equal(entry.speed,2);assert.equal(entry.audioChoice,'Mix.flac');
  const reopened=new PlaybackHistory(file);assert.deepEqual(reopened.get(root.toLowerCase(),name),entry);assert.equal(reopened.get(root,other).seconds,17);
  assert.equal(reopened.get('K:\\Fixture Media\\Acceptance',name),null);assert.equal(reopened.get(root,'Renamed folder'),null);
  // Outer folder names never participate in the stable telemetry selector.
  assert.deepEqual(reopened.get(root,name),entry);
  h.capture(root,saved());assert.equal(h.get(root,name).revision,entry.revision);
});
test('reconstruction uses UUID and canonical position; start/end remove only that recording history',t=>{
  const file=fixture(t),h=new PlaybackHistory(file);h.capture(root,saved());
  const payload={reconstructionId:id};h.capture(root,saved({payload,seconds:80}));
  assert.equal(h.get(root,'reconstruction:'+id).seconds,80);assert.equal(h.get(root,'reconstruction:'+id).audioChoice,null);
  h.capture(root,saved({payload,seconds:100,completed:true}));assert.equal(h.get(root,'reconstruction:'+id),null);assert.equal(h.get(root,name).seconds,50);
  h.capture(root,saved({seconds:0}));assert.equal(new PlaybackHistory(file).get(root,name),null);
});
test('invalid snapshots and selectors do not write, corrupted file is preserved and refused',t=>{
  const file=fixture(t),h=new PlaybackHistory(file);
  for(const s of [null,saved({seconds:101}),saved({seconds:NaN}),saved({speed:3}),saved({payload:{filename:'../Other.jsonl'}})])h.capture(root,s);
  assert.equal(fs.existsSync(file),false);assert.equal(validSelector('../Other.jsonl'),false);assert.equal(validSelector('reconstruction:'+id),true);
  fs.writeFileSync(file,'{invalid');const reopened=new PlaybackHistory(file);assert.throws(()=>reopened.get(root,name));assert.throws(()=>reopened.capture(root,saved()));assert.equal(fs.readFileSync(file,'utf8'),'{invalid');
});
