'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {automatic,ordered,position,insert,parseSeconds,secondsText,mediaTimeNs,calibrationPositions,hasAllSavedCalibrations,mount}=require('./reconstruction-timeline.js');
const NS=1000000000n,n=s=>BigInt(s)*NS;
const segment=(name,duration,utc=null,offset=null)=>({name,durationNs:n(duration).toString(),startUtcNs:utc===null?null:n(utc).toString(),anchorOffsetNs:offset===null?null:n(offset).toString()});
test('any validated anchor, including the later segment, supplies exact UTC alignment and permits gaps',()=>{
  const a=segment('A',10,100),b=segment('B',5,120,-20),c=segment('C',2,130);
  const r=automatic([a,b,c],'B',n(40));assert.equal(r.ok,true);assert.deepEqual([...r.positions],[['A',0n],['B',n(20)],['C',n(30)]]);
  assert.deepEqual(ordered([a,b,c],r.positions,n(40)).map(x=>[x.start,x.end]),[[0n,n(10)],[n(20),n(25)],[n(30),n(32)]]);
  const precise=[{...a,startUtcNs:'1700000000000000001'},{...b,startUtcNs:'1700000020000000003',anchorOffsetNs:'-20000000002'}];
  assert.equal(automatic(precise,'B',n(40)).positions.get('A'),0n);
});
test('disagreeing anchors, automatic overlap and unsupported timestamps never create overlaps',()=>{
  const a=segment('A',10,100,0),b=segment('B',5,120,-19);
  const conflict=automatic([a,b],'A',n(40));assert.equal(conflict.ok,false);assert.equal(conflict.disagreements[0].differenceNs,n(1).toString());
  assert.equal(automatic([a,segment('B',5,108)],'A',n(40)).ok,false);
  const unknown=automatic([a,segment('B',5)],'A',n(40));assert.equal(unknown.ok,true);assert.deepEqual(unknown.missing,['B']);
  assert.equal(automatic([a,b],'unknown',n(40)).ok,false);
});
test('manual moves preserve half-open nonoverlap and exact subsecond values; invalid moves leave original untouched',()=>{
  const segments=[segment('A',10),segment('B',5)],original=new Map([['A',0n],['B',n(20)]]);
  assert.equal(position(segments,original,n(30),'B',n(9)),null);
  const adjacent=position(segments,original,n(30),'B',n(10));assert.equal(adjacent.get('B'),n(10));
  assert.equal(original.get('B'),n(20));assert.equal(position(segments,original,n(30),'B',n(30)),null);
  assert.equal(parseSeconds('-0.000000001'),-1n);assert.equal(secondsText(-1n),'-0.000000001');assert.equal(parseSeconds('1.234567890'),1234567890n);
  for(const invalid of ['','1e3','0.1234567891','--1','Infinity'])assert.equal(parseSeconds(invalid),null);
});
test('insertion before moves conflicting neighbors right; insertion after moves them left; no gap closure elsewhere',()=>{
  const segments=[segment('A',5),segment('B',6),segment('C',7),segment('D',3)],total=n(50);
  const p=new Map([['A',n(2)],['B',n(12)],['C',n(19)],['D',n(40)]]);
  const before=insert(segments,p,total,'A','B','before');assert.ok(before);assert.equal(before.get('A'),n(12));assert.equal(before.get('B'),n(17));assert.equal(before.get('C'),n(23));assert.equal(before.get('D'),n(40));
  const after=insert(segments,p,total,'D','C','after');assert.ok(after);assert.equal(after.get('D'),n(23));assert.equal(after.get('C'),n(16));assert.equal(after.get('B'),n(10));assert.equal(after.get('A'),n(2));
  assert.ok(ordered(segments,before,total));assert.ok(ordered(segments,after,total));assert.equal(p.get('B'),n(12));
});
test('insertion refuses if automatic shifts would discard existing covered telemetry',()=>{
  const segments=[segment('A',10),segment('B',5)],p=new Map([['A',0n],['B',n(15)]]);
  assert.equal(insert(segments,p,n(20),'B','A','after'),null);
  assert.equal(insert(segments,p,n(20),'A','B','before'),null);
});
test('media time is clamped to the fixed shared audio extent without modifying integer placement',()=>{
  assert.equal(mediaTimeNs(1.25,n(5)),1250000000n);assert.equal(mediaTimeNs(-1,n(5)),0n);
  assert.equal(mediaTimeNs(7,n(5)),n(5));assert.equal(mediaTimeNs(NaN,n(5)),null);
  assert.equal(mediaTimeNs(Infinity,n(5)),null);assert.equal(mediaTimeNs(1,-1n),null);
});

test('saved calibration receipt is all-or-nothing, exact, independent of UTC, and refuses overlap or stale generation',()=>{
  const a={...segment('A',10),calibrationOffsetNs:'1'},b={...segment('B',5),calibrationOffsetNs:'-10000000000'};
  const segments=[a,b],receipt={status:'ready',draftId:'current',positions:[{name:'A',startNs:'-1'},{name:'B',startNs:'10000000000'}]};
  assert.deepEqual([...calibrationPositions(segments,n(20),receipt,'current')],[['A',-1n],['B',n(10)]]);
  assert.equal(calibrationPositions(segments,n(20),receipt,'stale'),null);
  assert.equal(calibrationPositions(segments,n(20),{...receipt,positions:[receipt.positions[0]]},'current'),null);
  assert.equal(calibrationPositions(segments,n(20),{...receipt,positions:[receipt.positions[0],receipt.positions[0]]},'current'),null);
  assert.equal(calibrationPositions([a,{...b,calibrationOffsetNs:null}],n(20),receipt,'current'),null);
  assert.equal(calibrationPositions([a,{...b,calibrationOffsetNs:'-9000000000'}],n(20),{...receipt,positions:[receipt.positions[0],{name:'B',startNs:'9000000000'}]},'current'),null);
  assert.equal(calibrationPositions(segments,n(20),{...receipt,positions:[receipt.positions[0],{name:'B',startNs:'10000000001'}]},'current'),null);
});

// Minimal DOM fixture exercises the real editor handlers, including the
// initial disabled state during Prepare and the subsequent async receipt.
test('initial saved placement, explicit timestamp comparison, and saved offset restoration are distinct actions',async()=>{
  class Node {
    constructor(){this.children=[];this.handlers={};this.value='';this.paused=true;this.hidden=false;}
    addEventListener(k,fn){this.handlers[k]=fn;}
    fire(k){return this.handlers[k]?.();}
    append(...items){this.children.push(...items);}
    replaceChildren(...items){this.children=items;this.value=items[0]?.value??'';}
    add(item){this.children.push(item);}
    get options(){return this.children;}
    set selectedIndex(i){this.value=this.children[i]?.value??'';}
    setAttribute(){} removeAttribute(){} load(){} pause(){this.paused=true;}
    getContext(){return null;}
    closest(){return null;}
  }
  const savedGlobals=Object.fromEntries(['document','ResizeObserver','Option'].map(k=>[k,global[k]]));
  const nodes=new Map(),node=k=>{if(!nodes.has(k))nodes.set(k,new Node());return nodes.get(k);};
  const el=new Node();el.querySelector=q=>node(q.match(/"([^"]+)"/)[1]);el.querySelectorAll=()=>[];
  global.document={createElement:()=>new Node(),addEventListener(){}};
  global.ResizeObserver=class{observe(){}};
  global.Option=class{constructor(text,value){this.text=text;this.value=value;}};
  const a={...segment('A',10,100,0),calibrationOffsetNs:'0',calibrationReason:'validated',anchorReason:'validated_zero_drift',completion:'finished'};
  const b={...segment('B',5,120,-19),calibrationOffsetNs:'-19000000000',calibrationReason:'validated',anchorReason:'validated_zero_drift',completion:'finished'};
  const draft={draftId:'current',segments:[a,b],audio:'Mix.wav',kind:'wav',sampleRate:44100,framesPerBin:16384,durationNs:n(40).toString()};
  const ready={status:'ready',draftId:'current',positions:[{name:'A',startNs:'0'},{name:'B',startNs:n(19).toString()}]};
  let receipt=ready,calls=0;
  try{
    const editor=mount(el,async id=>{assert.equal(id,'current');calls++;return receipt;});
    assert.equal(hasAllSavedCalibrations(draft),true);
    assert.equal(hasAllSavedCalibrations({...draft,segments:[a,{...b,calibrationOffsetNs:null}]}),false);
    assert.equal(automatic(draft.segments,'A',n(40)).ok,false);
    editor.load(draft,ready);editor.setEnabled(true);
    assert.match(node('coverage').textContent,/2\/2 positioned/);
    assert.equal(editor.canPublish(),true);assert.deepEqual(editor.publicationPositions(),{draftId:'current',positions:ready.positions});
    assert.match(node('message').textContent,/UTC estimates disagree/);
    assert.equal(node('calibration-section').open,false);
    assert.equal(node('auto').disabled,false);
    assert.equal(node('undo').disabled,true);
    assert.equal(node('segments').children[1].children[1].value,'19');
    assert.equal(node('restore').textContent,'Restore saved placement');
    // The explicit UTC proposal must differ from the saved offsets and must
    // not call the saved-calibration IPC. Undo returns to the saved placement.
    await node('auto').fire('click');assert.equal(calls,0);
    assert.equal(node('segments').children[1].children[1].value,'20');
    assert.equal(editor.publicationPositions().positions[1].startNs,n(20).toString());
    assert.match(node('message').textContent,/Timestamp proposal applied for comparison/);
    assert.match(node('message').textContent,/offset difference/);
    assert.equal(node('calibration-section').open,true);
    assert.equal(node('restore').textContent,'Restore automatic');
    node('undo').fire('click');assert.equal(node('segments').children[1].children[1].value,'19');
    node('redo').fire('click');assert.equal(node('segments').children[1].children[1].value,'20');
    await node('apply-calibrations').fire('click');assert.equal(calls,1);
    assert.equal(node('segments').children[1].children[1].value,'19');
    // Changing the anchor changes the timestamp calculation, not the saved data.
    node('anchor').value='B';await node('auto').fire('click');assert.equal(calls,1);
    assert.equal(node('segments').children[0].children[1].value,'-1');
    assert.equal(node('segments').children[1].children[1].value,'19');
    receipt={status:'refused',draftId:'current',reason:'Saved calibrations overlap.'};
    await node('apply-calibrations').fire('click');assert.equal(calls,2);
    assert.equal(node('segments').children[0].children[1].value,'-1');
    assert.match(node('message').textContent,/overlap/);assert.equal(node('calibration-section').open,true);
    editor.load(draft,receipt);assert.equal(editor.canPublish(),false);assert.throws(()=>editor.publicationPositions(),/Position every/);assert.match(node('coverage').textContent,/0\/2 positioned/);assert.equal(node('calibration-section').open,true);
    // A conflicting timestamp proposal that overlaps must preserve valid saved coverage.
    editor.load({...draft,segments:[a,{...b,startUtcNs:n(108).toString()}]},ready);
    await node('auto').fire('click');assert.equal(calls,2);
    assert.match(node('message').textContent,/overlap/);
    assert.equal(node('segments').children[1].children[1].value,'19');
    // Missing UTC must not prevent saved placement or silently discard a clip.
    const noUtc={...draft,segments:[a,{...b,startUtcNs:null,anchorOffsetNs:null}]};
    editor.load(noUtc,ready);assert.equal(node('auto').disabled,false);assert.match(node('coverage').textContent,/2\/2 positioned/);
    await node('auto').fire('click');assert.equal(calls,2);
    assert.match(node('message').textContent,/cannot position every segment/);
    assert.equal(node('segments').children[1].children[1].value,'19');
    // Incomplete calibration retains strict timestamp estimation.
    editor.load({...draft,segments:[a,{...b,calibrationOffsetNs:null,anchorOffsetNs:null}]});
    assert.equal(node('segments').children[1].children[1].value,'20');
    await node('auto').fire('click');assert.equal(calls,2);
    // Resume the exact presentation state, not the initial placement algorithm.
    const withAudio={...draft,auditionUrl:'http://127.0.0.1:3768/api/reconstruction/audition/old'};
    let opened=null;const editor2=mount(el,async()=>{throw Error('Unexpected saved apply');},async(...args)=>{opened=args;});
    editor2.load(withAudio,ready);editor2.setEnabled(true);await node('auto').fire('click');
    await node('zoom-in').fire('click');node('undo').fire('click');node('anchor').value='B';
    const media=node('audition');media.currentSrc=withAudio.auditionUrl;media.duration=40;media.currentTime=0;media.fire('loadedmetadata');media.currentTime=7.25;media.fire('timeupdate');
    const snapshot=editor2.snapshot();assert.equal(snapshot.playhead,'7250000000');assert.equal(snapshot.redo.length,1);assert.equal(snapshot.viewSpan,20);assert.equal(snapshot.positions[1][1],n(19).toString());
    await node('calibration-list').children[1].children[1].fire('click');assert.deepEqual(opened,['current','B',n(19).toString()]);
    const updated={...withAudio,auditionUrl:'http://127.0.0.1:3768/api/reconstruction/audition/new',segments:[a,{...b,calibrationOffsetNs:'-21000000000',anchorOffsetNs:'-21000000000'}]};
    editor2.load(updated,null,snapshot);editor2.setEnabled(true);media.currentSrc=updated.auditionUrl;media.currentTime=0;media.fire('loadedmetadata');assert.equal(media.currentTime,7.25);assert.equal(media.paused,true);
    assert.deepEqual(editor2.snapshot(),snapshot);assert.match(node('calibration-list').children[1].children[0].children[1].textContent,/Offset: -21/);
    node('redo').fire('click');assert.equal(node('segments').children[1].children[1].value,'20');
    node('undo').fire('click');assert.equal(node('segments').children[1].children[1].value,'19');
    assert.throws(()=>editor2.load(updated,null,{...snapshot,positions:[['A','0'],['B','1000000000']]}),/overlap/);
  }finally{for(const [k,v] of Object.entries(savedGlobals)){if(v===undefined)delete global[k];else global[k]=v;}}
});
