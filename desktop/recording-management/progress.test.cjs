'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {DashboardManagementChannel}=require('../dashboard-management-channel.cjs');
function fixture(){
  const child=new EventEmitter();child.connected=true;const sent=[];
  child.send=(message,cb)=>{sent.push(message);cb(null);};
  const channel=new DashboardManagementChannel(child,'K:\\Recordings');
  function deliver(kind,data={},id=sent[0].id){child.emit('message',{tag:'S3_MANAGEMENT_IPC_V1',kind,id,...data});}
  return {channel,child,sent,deliver};
}
const stage={phase:'write_artwork',unit:'files',completed:1,total:3,sampleRate:null};
test('progress is validated, correlated, copied and cleared on completion; it never settles the request',async()=>{
  const f=fixture(),promise=f.channel.inspect();let settled=false;promise.then(()=>settled=true);
  assert.equal(f.channel.progress(),null);
  f.deliver('progress',{progress:stage},'wrong-id');assert.equal(f.channel.progress(),null);
  f.deliver('progress',{progress:{...stage,completed:4}});assert.equal(f.channel.progress(),null);
  f.deliver('progress',{progress:{...stage,unit:'tracks'}});assert.equal(f.channel.progress(),null);
  f.deliver('progress',{progress:{...stage,untrusted:'x'}});assert.deepEqual(f.channel.progress(),stage);
  f.channel.progress().completed=99;assert.deepEqual(f.channel.progress(),stage);
  f.deliver('progress',{progress:{...stage,completed:3}});await Promise.resolve();assert.equal(settled,false);
  f.deliver('done',{result:{status:'idle'}});await promise;assert.equal(f.channel.progress(),null);
  const next=f.channel.inspect();f.deliver('progress',{progress:stage});assert.equal(f.channel.progress(),null);
  f.deliver('done',{result:{status:'idle'}},f.sent.at(-1).id);await next;
});
test('progress cannot grant or revoke an admitted guard and is hidden after revocation',async()=>{
  const f=fixture(),request={kind:'rename',sessionId:'11111111-1111-4111-8111-111111111111',destinationFolder:'Renamed'};
  const promise=f.channel.execute(request,()=>({root:'K:\\Recordings',conditionsId:'test'}));
  f.deliver('progress',{progress:stage});assert.equal(f.sent.length,1);
  f.deliver('guard',{sequence:1});assert.equal(f.sent.at(-1).ok,true);
  f.channel.revoke();assert.equal(f.channel.progress(),null);
  f.deliver('progress',{progress:stage});assert.equal(f.channel.progress(),null);
  f.deliver('guard',{sequence:2});assert.equal(f.sent.at(-1).ok,false);
  const rejected=assert.rejects(promise,/refused/i);f.deliver('done',{result:{kind:'rename'}});await rejected;
});
