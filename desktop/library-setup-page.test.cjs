'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const html=fs.readFileSync(path.join(__dirname,'index.html'),'utf8');
const source=fs.readFileSync(path.join(__dirname,'renderer.js'),'utf8');
class Element {
  constructor(tag='div'){this.tag=tag;this.children=[];this.dataset={};this.events={};this.hidden=false;this.disabled=false;this.value='';this.textContent='';this.inert=false;this.classList={add(){},remove(){}};this.style={setProperty(){}};}
  addEventListener(name,fn){this.events[name]=fn;}
  append(...children){this.children.push(...children);}
  before(){}
  scrollIntoView(){}
  getBoundingClientRect(){return {left:0,width:500};}
  replaceChildren(...children){this.children=children;}
  setAttribute(){}
  removeAttribute(name){delete this[name];}
  focus(){this.focused=true;}
  showModal(){assert.equal(this.tag,'dialog');this.open=true;}
  close(){this.open=false;}
  querySelectorAll(){return this.children.flatMap(child=>[...(child.tag==='button'||child.tag==='select'?[child]:[]),...child.querySelectorAll()]);}
  click(){if(!this.disabled)return this.events.click?.();}
}
const local={configurationId:'local-a',selectedFolder:'Backup A',status:'ready',informationUuid:'local-uuid',databasePath:'/Backup A/Engine Library/Database2/m.db',artworkFolder:null};
const remote=(status='associated')=>({sourceName:'A (SD)',status:'ready',deviceToken:'device',informationUuid:'remote-uuid',association:{status,localConfigurationId:status==='associated'?'local-a':null,reason:null}});
const view=(rows=[],phase='ready')=>({remotePhase:phase,localLibraries:[local],remoteLibraries:rows,savedAssociations:[],timingAuthorized:false});
async function start(remoteView,{fail=false,methods={}}={}){
  const elements=new Map([...html.matchAll(/<([\w-]+)\b[^>]*\bid="([^"]+)"[^>]*>/g)].map(m=>{const el=new Element(m[1]);el.hidden=/\bhidden\b/.test(m[0]);return [m[2],el];}));
  // Attach setup containers so controls() sees dynamically rendered buttons.
  elements.get('library-setup').append(...['remote-libraries','local-libraries','saved-associations','library-done','choose-library','discover-libraries','retry-discovery','refresh-local-libraries','library-backup-dialog','library-operation-dialog'].map(id=>elements.get(id)));
  elements.get('library-backup-dialog').append(elements.get('library-backup-content'));
  elements.get('library-operation-dialog').append(elements.get('library-operation-close'));
  elements.get('launcher-page').append(...['guide-equipment','guide-libraries','guide-modes','guide-recordings','managed'].map(id=>elements.get(id)));
  let discover=0;let current=view([],'offline');
  const ok={ok:true,detail:'Fixture'};
  const context=vm.createContext({document:{addEventListener(){},getElementById:id=>{assert.ok(elements.has(id),'Missing element '+id);return elements.get(id);},createElement:tag=>new Element(tag)},window:{addEventListener(){},scrollTo(){},studio:{onboarding:async()=>({preference:null,fresh:false}),saveOnboarding:async p=>p,settings:async()=>({recordings:'Recordings'}),check:async()=>({files:ok,runtime:ok,recordings:ok}),libraries:async()=>current,discoverLibraries:async()=>{discover++;if(fail)throw Error('No controller');current=remoteView;return current;},refreshLocalLibraries:async()=>current,...methods}},setInterval(){}});
  // Observe the original startup promise; no production logic is replaced.
  assert.match(source,/void check\(\);\s*$/);
  vm.runInContext(fs.readFileSync(path.join(__dirname,'onboarding.js'),'utf8'),context);
  vm.runInContext(source.replace(/void check\(\);\s*$/,'globalThis.startup = check();'),context);
  await context.startup;
  return {get:id=>elements.get(id),discover:()=>discover,context};
}
test('fresh guide defers auto discovery, advances only after compatibility, permits optional deferral and suppresses discovery for this session',async()=>{
  const saved=[];let ready=false;const a=await start(view([]),{methods:{onboarding:async()=>({preference:null,fresh:true}),saveOnboarding:async p=>{saved.push(JSON.parse(JSON.stringify(p)));return p;},settings:async()=>({recordings:ready?'Fixture':null}),check:async()=>({files:{ok:true,detail:'Fixture'},runtime:{ok:true,detail:'Fixture'},recordings:{ok:ready,detail:'Fixture'}}),chooseRecordings:async()=>({recordings:null})}});
  assert.equal(a.get('guide-step').textContent,'Step 1 of 4');assert.equal(a.discover(),0);assert.equal(a.get('launch-offline').disabled,true);
  assert.equal(a.get('guide-modes').inert,true);assert.equal(a.get('guide-recordings').inert,false);assert.equal(a.get('choose-recordings').disabled,false);
  await vm.runInContext('changeFolder(false)',a.context);assert.equal(a.get('guide-step').textContent,'Step 1 of 4');
  ready=true;await vm.runInContext('check()',a.context);assert.equal(a.get('guide-step').textContent,'Step 2 of 4');assert.equal(a.discover(),0);
  await a.get('guide-later').click();assert.equal(a.get('guide-step').textContent,'Step 3 of 4');
  await a.get('open-library-setup').click();assert.equal(a.get('guide-card').hidden,true);await a.get('library-done').click();assert.equal(a.get('guide-step').textContent,'Step 4 of 4');
  await a.get('guide-finish').click();assert.equal(a.get('guide-card').hidden,true);assert.equal(saved.at(-1).status,'completed');await vm.runInContext('check()',a.context);assert.equal(a.discover(),0);
  await a.get('open-guide').click();assert.equal(a.get('guide-step').textContent,'Step 2 of 4');await a.get('guide-skip').click();assert.equal(saved.at(-1).status,'dismissed');assert.equal(a.get('guide-card').hidden,true);
});
test('all associated opens compact launcher; manual setup and Done navigate',async()=>{
  const a=await start(view([remote()]));
  assert.equal(a.discover(),1);assert.equal(a.get('library-setup').hidden,true);assert.equal(a.get('launcher-page').hidden,false);
  assert.match(a.get('library-summary').textContent,/1 of 1/);assert.equal(a.get('launch-live').disabled,false);
  await a.get('open-library-setup').click();assert.equal(a.get('library-setup').hidden,false);assert.equal(a.get('launcher-page').hidden,true);
  await a.get('library-done').click();assert.equal(a.get('launcher-page').hidden,false);
  await vm.runInContext('check()',a.context);assert.equal(a.discover(),1);
});
test('unassociated, review-required, unavailable and refused remote sources open setup',async()=>{
  for(const row of [remote('unassociated'),remote('review-required'),remote('local-unavailable'),{sourceName:'refused',status:'refused',reason:'Invalid database'}]){
    const a=await start(view([row]));assert.equal(a.get('library-setup').hidden,false);assert.equal(a.get('launcher-page').hidden,true);
    // Backups are optional; Done is not gated on all associations being ready.
    await a.get('library-done').click();assert.equal(a.get('launcher-page').hidden,false);assert.equal(a.get('launch-live').disabled,false);
  }
});
test('no sources or failed discovery leaves offline launcher accessible',async()=>{
  for(const fail of [false,true]){
    const a=await start(view([]),{fail});assert.equal(a.get('launcher-page').hidden,false);assert.equal(a.get('library-setup').hidden,true);assert.equal(a.get('launch-offline').disabled,false);assert.equal(a.discover(),1);
    if(fail)assert.match(a.get('library-summary').textContent,/needs attention/);
  }
});

const binding={deviceToken:'device',sourceName:'A (SD)',remoteInformationUuid:'remote-uuid',localConfigurationId:'local-a',localInformationUuid:'local-uuid',localDatabasePath:local.databasePath};
const associated=()=>({...view([remote()]),savedAssociations:[binding]});
const findButton=(root,label)=>root.querySelectorAll().find(e=>e.tag==='button'&&e.textContent===label);
const backup={name:'a.bak',timestamp:'20261125T123456789Z',bytes:1048576,sha256:'a'.repeat(64)};
const updateButton=a=>findButton(a.get('local-libraries'),'Update Local with StageLinQ');
const downloadButton=a=>findButton(a.get('remote-libraries'),'Download Database…');
const restoreButton=a=>findButton(a.get('local-libraries'),'Restore database…');

test('local maintenance controls use approved classes; update requires exact association',async()=>{
  const a=await start(associated());const root=a.get('local-libraries');
  for(const [label,kind] of [['Change folder…','change'],['Remove library…','remove'],['Restore database…','restore'],['Update Local with StageLinQ','update']]){
    const el=findButton(root,label);assert.equal(el.className,'library-maintenance-button library-'+kind);assert.equal(el.disabled,false);
  }
  assert.equal(downloadButton(a),undefined);
  for(const invalid of [view([remote()]),{...associated(),remotePhase:'offline'},{...associated(),savedAssociations:[{...binding,localInformationUuid:'changed'}]},{...associated(),remoteLibraries:[remote(),remote()]},{...associated(),remoteLibraries:[remote('review-required')]}]){
    const b=await start(invalid);assert.equal(updateButton(b).disabled,true);assert.equal(restoreButton(b).disabled,false);
  }
  const css=fs.readFileSync(path.join(__dirname,'library-setup.css'),'utf8');
  for(const [kind,bg,border] of [['change','#423a23','#a48d48'],['remove','#48292e','#ad5656'],['restore','#234333','#4e9b69'],['update','#253b59','#527db8']])assert.ok(css.includes(`.library-actions .library-${kind}{background:${bg};border-color:${border}}`));
});
test('download is limited to unassociated ready sources; only identity fields forwarded',async()=>{
  const calls=[];const v=view([remote('unassociated')]);
  const a=await start(v,{methods:{downloadLibrary:async expected=>{calls.push(JSON.stringify(expected));return {...v,download:{kind:'cancelled'}};}}});
  assert.equal(downloadButton(a).disabled,false);await downloadButton(a).click();
  assert.deepEqual(JSON.parse(calls[0]),{deviceToken:'device',sourceName:'A (SD)',remoteUuid:'remote-uuid'});
  assert.match(a.get('library-status').textContent,/not executed/);
  for(const invalid of [view([remote('review-required')]),view([remote('local-unavailable')]),{...v,savedAssociations:[binding]},{...v,remotePhase:'offline'},{...v,remoteLibraries:[remote('unassociated'),{...remote('unassociated'),sourceName:'a (SD)'}]}])assert.equal(downloadButton(await start(invalid)),undefined);
});
test('update sends only configuration identity, blocks competing controls and reports partial completion',async()=>{
  const v=associated();let finish;const calls=[];
  const a=await start(v,{methods:{updateLibrary:id=>{calls.push(id);return new Promise(resolve=>{finish=resolve;});}}});
  const run=updateButton(a).click();assert.equal(updateButton(a).disabled,true);assert.equal(restoreButton(a).disabled,true);assert.equal(a.get('library-done').disabled,true);assert.equal(a.get('launch-live').disabled,true);
  finish({...v,maintenance:{kind:'executed',recoveryBackupName:'recovery.bak',artwork:{status:'partial',reason:'Some missing'}}});await run;
  assert.deepEqual(calls,['local-a']);assert.equal(updateButton(a).disabled,false);assert.match(a.get('library-status').textContent,/Partially completed/);assert.ok(a.get('library-operation-result').children.some(c=>c.textContent==='recovery.bak'));assert.equal(a.get('library-operation-dialog').open,true);await a.get('library-operation-close').click();
});
test('offline restore uses a library-scoped backup list and explicit selection',async()=>{
  const second={...local,configurationId:'local-b',selectedFolder:'Backup B'};
  const v={...view([],'offline'),localLibraries:[local,second]};const calls=[];
  const a=await start(v,{methods:{listLibraryBackups:async id=>{calls.push(['list',id]);return {...v,maintenance:{kind:'backups',backups:id==='local-a'?[backup]:[]}};},restoreLibrary:async(id,name)=>{calls.push(['restore',id,name]);return {...v,maintenance:{kind:'executed',recoveryBackupName:'undo.bak',artwork:{status:'database-only',reason:'No checkpoint'}}};}}});
  const root=a.get('local-libraries');await a.get('open-library-setup').click();await findButton(root.children[0],'Restore database…').click();
  const dialog=a.get('library-backup-dialog');assert.equal(dialog.open,true);assert.equal(a.get('library-backup-folder').textContent,'Backup A');
  let restore=findButton(dialog,'Restore selected backup…');assert.equal(restore.disabled,true);assert.equal(findButton(root,'Restore selected backup…'),undefined);
  const select=dialog.querySelectorAll().find(e=>e.tag==='select');assert.match(select.children[1].textContent,/2026-11-25 12:34:56.789 UTC/);select.value=backup.name;select.events.change();assert.equal(restore.disabled,false);
  await restore.click();assert.deepEqual(calls,[['list','local-a'],['restore','local-a','a.bak']]);assert.match(a.get('library-status').textContent,/artwork retained/);assert.equal(dialog.open,false);assert.equal(findButton(dialog,'Restore selected backup…'),undefined);
  await a.get('library-operation-close').click();await findButton(root.children[1],'Restore database…').click();assert.equal(dialog.open,true);assert.equal(a.get('library-backup-folder').textContent,'Backup B');assert.equal(findButton(dialog,'Restore selected backup…'),undefined);assert.ok(a.get('library-backup-content').children.some(c=>c.textContent==='No database backups found for this library.'));
});
test('backup selection is cleared on refresh and Done; no automatic restore',async()=>{
  const v=associated();let restores=0;const a=await start(v,{methods:{listLibraryBackups:async()=>({...v,maintenance:{kind:'backups',backups:[backup]}}),restoreLibrary:async()=>{restores++;return v;}}});
  await a.get('open-library-setup').click();await restoreButton(a).click();assert.equal(a.get('library-backup-dialog').open,true);
  await vm.runInContext("libraryAction('Refreshing',()=>window.studio.refreshLocalLibraries())",a.context);assert.equal(a.get('library-backup-dialog').open,false);assert.equal(findButton(a.get('library-backup-dialog'),'Restore selected backup…'),undefined);
  await restoreButton(a).click();await a.get('library-done').click();assert.equal(a.get('library-backup-dialog').open,false);assert.equal(findButton(a.get('library-backup-dialog'),'Restore selected backup…'),undefined);assert.equal(restores,0);
});

test('backup dialog closes without mutation by Close or Escape, restoring focus and clearing selection',async()=>{
  const v=associated();let restores=0;const a=await start(v,{methods:{listLibraryBackups:async()=>({...v,maintenance:{kind:'backups',backups:[backup]}}),restoreLibrary:async()=>{restores++;return v;}}});
  await a.get('open-library-setup').click();
  const dialog=a.get('library-backup-dialog');
  await restoreButton(a).click();assert.equal(dialog.open,true);
  const select=dialog.querySelectorAll().find(e=>e.tag==='select');select.value=backup.name;select.events.change();
  await findButton(dialog,'Close backup list').click();assert.equal(dialog.open,false);assert.equal(restoreButton(a).focused,true);
  await restoreButton(a).click();assert.equal(dialog.open,true);assert.equal(findButton(dialog,'Restore selected backup…').disabled,true);
  let prevented=false;dialog.events.cancel({preventDefault(){prevented=true;}});assert.equal(prevented,true);assert.equal(dialog.open,false);assert.equal(restoreButton(a).focused,true);assert.equal(restores,0);
});

const operationStatus=(kind,artworkProgress)=>({phase:'idle',log:'',message:'Ready to launch.',librarySetupOpen:true,libraryOperation:kind?{kind,artworkProgress}:null});
const reportText=a=>a.get('library-operation-result').children.map(c=>c.textContent).join('\n');
const artwork=(status='complete',extra={})=>({status,installed:2,replaced:3,unchanged:4,unavailable:0,retained:0,countsComplete:true,reason:null,...extra});
const maintenanceReply=(v,extra={})=>({...v,maintenance:{kind:'executed',recoveryBackupName:'undo.bak',outgoingCheckpoint:'verified',result:{status:'replaced',databasePath:'K:\\Fixture Media\\Engine Library\\Database2\\m.db'},artwork:artwork(),...extra}});

test('operation modal locks dismissal; scoped retrieval counts never imply completion; final report is authoritative',async()=>{
  const v=associated();let finish;let next=operationStatus('update',null);
  const a=await start(v,{methods:{updateLibrary:()=>new Promise(resolve=>{finish=resolve;}),status:async()=>next}});
  await a.get('open-library-setup').click();const run=updateButton(a).click();
  const dialog=a.get('library-operation-dialog'),bar=a.get('library-operation-progress'),close=a.get('library-operation-close');
  assert.equal(dialog.open,true);assert.equal(close.disabled,true);assert.equal(bar.value,undefined);assert.equal(a.get('library-operation-target').textContent,'Backup A');
  let prevented=false;dialog.events.cancel({preventDefault(){prevented=true;}});assert.ok(prevented);assert.equal(dialog.open,true);
  next=operationStatus('download',{total:10,processed:5,retrieved:5,unavailable:0,bytes:100});await vm.runInContext('poll()',a.context);assert.equal(bar.value,undefined);
  next=operationStatus('update',{total:352,processed:218,retrieved:217,unavailable:1,bytes:1048576});await vm.runInContext('poll()',a.context);
  assert.equal(bar.max,352);assert.equal(bar.value,218);assert.match(a.get('library-operation-counts').textContent,/218 \/ 352 processed · 217 retrieved · 1 unavailable · 1.00 MiB/);
  next=operationStatus('update',{total:352,processed:352,retrieved:351,unavailable:1,bytes:2097152});await vm.runInContext('poll()',a.context);assert.match(a.get('library-operation-state').textContent,/Finalizing/);assert.equal(close.disabled,true);
  finish(maintenanceReply(v,{artwork:artwork('partial',{unavailable:1,reason:'Missing image'})}));await run;
  assert.equal(bar.hidden,true);assert.equal(close.disabled,false);assert.equal(dialog.open,true);assert.match(a.get('library-operation-state').textContent,/Partially completed/);assert.match(reportText(a),/K:\\Fixture Media\\Engine Library\\Database2\\undo\.bak/);assert.match(reportText(a),/Installed: 2 · Replaced: 3/);assert.match(reportText(a),/Missing image/);
  await vm.runInContext('poll()',a.context);assert.equal(bar.hidden,true);await close.click();assert.equal(dialog.open,false);
});
test('zero-file download waits for final outcome; unavailable initial checkpoint and incomplete counts remain visible',async()=>{
  const v=view([remote('unassociated')]);let finish;const a=await start(v,{methods:{downloadLibrary:()=>new Promise(resolve=>{finish=resolve;}),status:async()=>operationStatus('download',{total:0,processed:0,retrieved:0,unavailable:0,bytes:0})}});
  const run=downloadButton(a).click();await vm.runInContext('poll()',a.context);assert.match(a.get('library-operation-detail').textContent,/No external artwork files/);assert.equal(a.get('library-operation-close').disabled,true);
  finish({...v,download:{kind:'executed',installation:{databasePath:'/new/Engine Library/Database2/m.db',backupName:'initial.bak'},initialCheckpoint:'unavailable',artwork:artwork('partial',{countsComplete:false,reason:'Checkpoint failed'})}});await run;
  assert.match(reportText(a),/Initial artwork checkpoint\nUnavailable/);assert.match(reportText(a),/Artwork counts \(incomplete\)/);assert.match(reportText(a),/\/new\/Engine Library\/Database2\/initial\.bak/);assert.match(a.get('library-operation-state').textContent,/Partially completed/);
});
test('restore stays indeterminate; database-only and unreadable outgoing database are distinguished',async()=>{
  const v=associated();let finish;const a=await start(v,{methods:{listLibraryBackups:async()=>({...v,maintenance:{kind:'backups',backups:[backup]}}),restoreLibrary:()=>new Promise(resolve=>{finish=resolve;}),status:async()=>operationStatus('restore',null)}});
  await a.get('open-library-setup').click();await restoreButton(a).click();const d=a.get('library-backup-dialog'),select=d.querySelectorAll().find(e=>e.tag==='select');select.value=backup.name;select.events.change();const run=findButton(d,'Restore selected backup…').click();await vm.runInContext('poll()',a.context);
  assert.equal(d.open,false);assert.equal(a.get('library-operation-progress').value,undefined);finish(maintenanceReply(v,{outgoingCheckpoint:'database-unreadable',artwork:artwork('database-only',{reason:'No checkpoint'})}));await run;
  assert.match(a.get('library-operation-state').textContent,/artwork retained/);assert.match(reportText(a),/Outgoing database unreadable/);assert.match(reportText(a),/Database only; existing artwork retained/);
});
test('stale status from earlier same-kind operation cannot overwrite current progress',async()=>{
  const v=associated();let finish,pollFinish;const a=await start(v,{methods:{updateLibrary:()=>new Promise(resolve=>{finish=resolve;}),status:()=>new Promise(resolve=>{pollFinish=resolve;})}});
  await a.get('open-library-setup').click();const first=updateButton(a).click();const pending=vm.runInContext('poll()',a.context);finish(maintenanceReply(v));await first;assert.equal(a.get('library-operation-state').textContent,'Completed.');await a.get('library-operation-close').click();
  const second=updateButton(a).click();pollFinish(operationStatus('update',{total:100,processed:99,retrieved:99,unavailable:0,bytes:1024}));await pending;
  assert.equal(a.get('library-operation-progress').value,undefined);assert.equal(a.get('library-operation-state').textContent,'Preparing operation…');finish(v);await second;assert.equal(a.get('library-operation-state').textContent,'Operation not executed.');
});
test('failed mutation has unknown outcome, reloads inventory and permits dismissal without retry',async()=>{
  const v=associated();let calls=0;const a=await start(v,{methods:{updateLibrary:async()=>{calls++;throw Error('Worker exited');}}});await a.get('open-library-setup').click();await updateButton(a).click();
  assert.equal(calls,1);assert.match(a.get('library-operation-state').textContent,/did not return a confirmed result/);assert.match(a.get('library-operation-detail').textContent,/may already have changed/);assert.match(reportText(a),/Worker exited/);assert.equal(a.get('library-operation-close').disabled,false);
  a.get('library-operation-dialog').events.cancel({preventDefault(){}});assert.equal(a.get('library-operation-dialog').open,false);
});
