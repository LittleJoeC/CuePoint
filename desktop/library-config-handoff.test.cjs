'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const path=require('node:path');
const {DashboardProcess,MODES}=require('./dashboard-process.cjs');
const root=path.resolve(__dirname,'..');
const key='S3_DESKTOP_LIBRARY_SETTINGS';
test('both dashboard modes receive only the explicit library configuration path',async()=>{
  const file=path.join(root,'Studio profile with spaces','studio-libraries.json');
  const previous=process.env[key];process.env[key]=path.join(root,'stale.json');
  try{
    for(const [mode,config] of [['live',file],['offline',file],['offline',null]]){
      const d=new DashboardProcess(root,process.execPath,{spawnChild(exe,args,opts){
        assert.equal(args[0],path.join(root,'dist','research','s3',MODES[mode].file));
        assert.equal(opts.env[key],config??undefined);assert.equal(opts.env.S3_DESKTOP_RECORDING_ROOT,'D:\\Sessions');
        assert.equal(opts.shell,false);
        return spawn(exe,['-e',`process.stdout.write(JSON.stringify(process.env.${key}??null)+'\\n');process.stdout.write(${JSON.stringify(MODES[mode].marker+'\n')});`],opts);
      }});
      const ready=once(d,'ready'),stopped=once(d,'stopped');d.start(mode,false,'D:/Sessions',config);
      await ready;await stopped;assert.ok(d.snapshot().log.includes(JSON.stringify(config)+'\n'));
    }
  }finally{if(previous===undefined)delete process.env[key];else process.env[key]=previous;}
});
test('invalid settings path is refused before spawning',()=>{
  const d=new DashboardProcess(root,process.execPath,{spawnChild(){throw Error('must not spawn');}});
  for(const file of ['relative.json','',path.join(root,'bad')+'\0',42])assert.throws(()=>d.start('live',false,'D:/Sessions',file),/Invalid absolute library settings path/);
  assert.equal(d.child,null);assert.equal(d.snapshot().phase,'idle');
});
