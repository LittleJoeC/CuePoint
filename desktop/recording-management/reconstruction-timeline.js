'use strict';
// Reconstruction draft only. The existing R8 backend remains the authority
// for accepted calibration, source identities, and publication. BigInt keeps
// proposed zero-drift offsets exact; floats are used only for drawing.
(function(root,factory){
  const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;else root.S3ReconstructionTimeline=api;
})(typeof window==='object'?window:null,()=>{
  const NS=1000000000n,MAX=21600n*NS;
  const min=(a,b)=>a<b?a:b,max=(a,b)=>a>b?a:b;
  const compare=(a,b)=>a<b?-1:a>b?1:0;
  const copy=positions=>new Map(positions);
  function range(segment,start,total){
    if(typeof start!=='bigint'||start< -MAX||start>MAX)return null;
    const end=start+BigInt(segment.durationNs),a=max(0n,start),b=min(total,end);
    return b>a?{start:a,end:b,rawStart:start,rawEnd:end}:null;
  }
  function ordered(segments,positions,total){
    const rows=[];
    for(const s of segments){if(!positions.has(s.name))continue;const r=range(s,positions.get(s.name),total);if(!r)return null;rows.push({...r,segment:s});}
    rows.sort((a,b)=>compare(a.start,b.start));
    return rows.some((r,i)=>i>0&&rows[i-1].end>r.start)?null:rows;
  }
  function automatic(segments,anchorName,total,compareSaved=false){
    const anchor=segments.find(s=>s.name===anchorName&&s.anchorOffsetNs!==null&&s.startUtcNs!==null);
    if(!anchor)return {ok:false,reason:'No validated zero-drift anchor with a recording-start timestamp.'};
    const base=BigInt(anchor.anchorOffsetNs)+BigInt(anchor.startUtcNs),positions=new Map(),missing=[],disagreements=[];
    for(const s of segments){
      if(s.startUtcNs===null){missing.push(s.name);continue;}
      const offset=base-BigInt(s.startUtcNs);
      if(s.anchorOffsetNs!==null&&BigInt(s.anchorOffsetNs)!==offset)disagreements.push({name:s.name,differenceNs:(BigInt(s.anchorOffsetNs)-offset).toString()});
      if(!range(s,-offset,total))missing.push(s.name);else positions.set(s.name,-offset);
    }
    // Strict estimation remains the default. Only an explicitly requested
    // comparison of fully calibrated segments may show a conflicting UTC
    // proposal. It is not a validated saved calibration or a write.
    if(disagreements.length&&!compareSaved)return {ok:false,reason:'Validated anchors disagree. No automatic positions applied.',disagreements};
    if(!ordered(segments,positions,total))return {ok:false,reason:'Timestamp alignment would overlap telemetry. No automatic positions applied.',disagreements};
    if(compareSaved&&missing.length)return {ok:false,reason:'Timestamp comparison cannot position every segment. No automatic positions applied.',disagreements};
    return {ok:true,positions,missing,disagreements};
  }
  function position(segments,positions,total,name,start){
    if(!segments.some(s=>s.name===name))return null;
    const next=copy(positions);next.set(name,start);return ordered(segments,next,total)?next:null;
  }
  // Insertion before a clip moves that clip (and only conflicting following
  // clips) right. Insertion after moves it and conflicting preceding clips
  // left. Preserve unaffected gaps and never silently shrink existing coverage.
  function insert(segments,positions,total,name,targetName,side){
    if(name===targetName||!['before','after'].includes(side))return null;
    const moving=segments.find(s=>s.name===name),target=segments.find(s=>s.name===targetName);
    if(!moving||!target||!positions.has(name)||!positions.has(targetName))return null;
    const next=copy(positions);next.delete(name);
    const rows=ordered(segments,next,total);if(!rows)return null;
    const i=rows.findIndex(r=>r.segment.name===targetName);if(i<0)return null;
    const duration=BigInt(moving.durationNs),at=rows[i];
    if(side==='before'){
      next.set(name,at.rawStart);let cursor=at.rawStart+duration;
      for(let j=i;j<rows.length;j++){const r=rows[j];if(r.rawStart>=cursor)break;next.set(r.segment.name,cursor);cursor+=BigInt(r.segment.durationNs);}
    }else{
      const start=at.rawEnd-duration;next.set(name,start);let cursor=start;
      for(let j=i;j>=0;j--){const r=rows[j];if(r.rawEnd<=cursor)break;const a=cursor-BigInt(r.segment.durationNs);next.set(r.segment.name,a);cursor=a;}
    }
    if(!ordered(segments,next,total))return null;
    for(const s of segments){
      if(!positions.has(s.name)||!next.has(s.name)||positions.get(s.name)===next.get(s.name))continue;
      const old=range(s,positions.get(s.name),total),now=range(s,next.get(s.name),total);
      if(!old||!now||now.end-now.start<old.end-old.start)return null;
    }
    return next;
  }
  function parseSeconds(value){
    if(typeof value!=='string'||! /^-?\d{1,5}(?:\.\d{1,9})?$/.test(value.trim()))return null;
    const v=value.trim(),negative=v.startsWith('-'),[whole,fraction='']=v.replace(/^-/,'').split('.');
    const n=BigInt(whole)*NS+BigInt(fraction.padEnd(9,'0'));return negative?-n:n;
  }
  function secondsText(ns){
    const n=ns<0n?-ns:ns,frac=(n%NS).toString().padStart(9,'0').replace(/0+$/,'');
    return (ns<0n?'-':'')+(n/NS).toString()+(frac?'.'+frac:'');
  }
  function clock(ns){const s=Number(max(0n,ns)/NS);return [Math.floor(s/3600),Math.floor(s/60)%60,s%60].map(n=>String(n).padStart(2,'0')).join(':');}
  // Only browser time is used for the draft audio playhead. The integer
  // alignment model and the fixed shared audio extent remain independent.
  function mediaTimeNs(seconds,total){
    if(!Number.isFinite(seconds)||typeof total!=='bigint'||total<0n)return null;
    return min(total,max(0n,BigInt(Math.round(Math.max(0,Math.min(Number(total)/1e9,seconds))*1e9))));
  }
  // The backend checks the real R8 manifest/coverage before returning these
  // positions. Recheck the narrow receipt before changing the renderer draft.
  function calibrationPositions(segments,total,receipt,draftId){
    if(receipt?.status!=='ready'||receipt.draftId!==draftId||!Array.isArray(receipt.positions)||receipt.positions.length!==segments.length)return null;
    const next=new Map();
    for(const p of receipt.positions){
      const s=segments.find(x=>x.name===p?.name);
      if(!s||next.has(s.name)||typeof s.calibrationOffsetNs!=='string'||!/^(0|-?[1-9]\d{0,13})$/.test(s.calibrationOffsetNs)||
          typeof p.startNs!=='string'||!/^(0|-?[1-9]\d{0,13})$/.test(p.startNs))return null;
      const start=BigInt(p.startNs);if(start!==-BigInt(s.calibrationOffsetNs)||!range(s,start,total))return null;
      next.set(s.name,start);
    }
    return ordered(segments,next,total)?next:null;
  }
  function hasAllSavedCalibrations(data){
    return Array.isArray(data?.segments)&&data.segments.length>=2&&data.segments.every(s=>typeof s.calibrationOffsetNs==='string');
  }
  function mount(el,applyCalibrations,openCalibration,onPlacementChange){
    const $=id=>el.querySelector('[data-role="'+id+'"]'),canvas=$('canvas'),ctx=canvas.getContext('2d');
    let data=null,total=0n,positions=new Map(),original=null,originalMode=null,enabled=false,undo=[],redo=[],viewStart=0,viewSpan=1,playhead=0n,drag=null,hover=null;
    const media=$('audition');let mediaReady=false,mediaGeneration=0,frame=0,lastDraw=0;
    const mediaStatus=message=>{$('audition-status').textContent=message;};
    const label=s=>s.folderName??s.name;
    const seg=name=>data?.segments.find(s=>s.name===name);
    const note=message=>{$('message').textContent=message;};
    const duration=()=>Number(total)/1e9;
    function view(a,span){const d=duration();if(!d)return;viewSpan=Math.max(Math.min(d,1),Math.min(d,span));viewStart=Math.max(0,Math.min(d-viewSpan,a));draw();}
    const visible=()=>!el.hidden&&!el.closest('[hidden]')&&data;
    function timeAt(x,w){return BigInt(Math.round(Math.max(0,Math.min(duration(),viewStart+x/w*viewSpan))*1e9));}
    const xAt=(t,w)=>(Number(t)/1e9-viewStart)/viewSpan*w;
    const hit=(x,w,rows)=>rows.find(r=>x>=xAt(r.start,w)&&x<=xAt(r.end,w));
    const currentMedia=()=>!!data?.auditionUrl&&media.currentSrc===data.auditionUrl;
    const usableMedia=()=>currentMedia()&&mediaReady;
    function mediaControls(){
      $('play').disabled=!enabled||!data||!usableMedia();$('play').textContent=media.paused?'Play':'Pause';
    }
    function stopFrame(){if(frame)cancelAnimationFrame(frame);frame=0;}
    function syncMediaClock(){
      if(!usableMedia()||drag?.kind==='seek')return;
      const at=mediaTimeNs(media.currentTime,total);if(at===null)return;
      playhead=at;updateSummary();draw();
    }
    function tick(now){
      frame=0;if(!usableMedia()||media.paused||!visible()||!enabled)return;
      if(now-lastDraw>=33){lastDraw=now;syncMediaClock();}
      frame=requestAnimationFrame(tick);
    }
    function seekMedia(at){
      if(!usableMedia())return false;
      try{media.currentTime=at===total?media.duration:Number(at)/1e9;return true;}
      catch{mediaStatus('Audio seek refused; prepare alignment again.');return false;}
    }
    async function playMedia(){
      if(!enabled||!visible()||!usableMedia())return;
      const epoch=mediaGeneration;
      try{
        if(playhead===total||media.ended){playhead=0n;if(!seekMedia(0n))return;}
        await media.play();if(epoch===mediaGeneration&&enabled&&visible()&&usableMedia()&&!media.paused)mediaStatus('Playing shared audio.');
      }catch(error){if(epoch===mediaGeneration&&usableMedia())mediaStatus('Audio playback unavailable: '+String(error?.message??error));}
      finally{if(epoch===mediaGeneration)mediaControls();}
    }
    function toggleMedia(){if(!usableMedia()||!enabled||!visible())return;if(media.paused)void playMedia();else media.pause();}
    media.addEventListener('loadedmetadata',()=>{
      if(!currentMedia())return;
      if(!Number.isFinite(media.duration)||Math.abs(media.duration-duration())>0.05){mediaReady=false;media.pause();mediaStatus('Audio duration does not match the measured waveform. Audition disabled.');mediaControls();return;}
      mediaReady=true;seekMedia(playhead);mediaStatus('Audio ready. Press Play or Space.');mediaControls();
    });
    media.addEventListener('play',()=>{if(!usableMedia()||!enabled||!visible()){media.pause();return;}stopFrame();frame=requestAnimationFrame(tick);mediaControls();});
    media.addEventListener('pause',()=>{stopFrame();if(usableMedia()){syncMediaClock();mediaStatus('Paused.');}mediaControls();});
    media.addEventListener('seeked',()=>{if(usableMedia())syncMediaClock();});
    media.addEventListener('timeupdate',()=>{if(media.paused)syncMediaClock();});
    media.addEventListener('ended',()=>{stopFrame();if(!usableMedia())return;playhead=total;updateSummary();draw();mediaStatus('End of shared audio.');mediaControls();});
    media.addEventListener('error',()=>{if(!currentMedia())return;mediaReady=false;media.pause();stopFrame();mediaStatus('Shared audio could not be played. Prepare alignment again.');mediaControls();});
    $('play').addEventListener('click',toggleMedia);
    document.addEventListener('keydown',e=>{
      if(e.code!=='Space'||e.repeat||!enabled||!visible()||!usableMedia()||el.closest('[hidden]')||e.target?.closest?.('input,textarea,select,button,[contenteditable]'))return;
      e.preventDefault();toggleMedia();
    });
    const canPublish=()=>!!data?.draftId&&!drag&&positions.size===data.segments.length&&!!ordered(data.segments,positions,total);
    function controls(){
      for(const node of el.querySelectorAll('button,select,input'))node.disabled=!enabled;
      $('auto').disabled=!enabled||!data;
      $('anchor').disabled=!enabled||!data||!data.segments.some(s=>s.anchorOffsetNs!==null&&s.startUtcNs!==null);
      $('undo').disabled=!enabled||!undo.length;$('redo').disabled=!enabled||!redo.length;$('restore').disabled=!enabled||!original;$('restore').textContent=originalMode==='saved'?'Restore saved placement':'Restore automatic';mediaControls();
      $('apply-calibrations').disabled=!enabled||!data?.draftId||!hasAllSavedCalibrations(data);
      for(const row of $('calibration-list').children)row.children[1].disabled=!enabled||!data?.draftId||!data?.auditionUrl||typeof openCalibration!=='function';
      onPlacementChange?.();
    }
    function renderCalibrations(){
      const list=$('calibration-list');list.replaceChildren();
      const count=data.segments.filter(s=>typeof s.calibrationOffsetNs==='string').length;
      $('calibration-summary').textContent='Segment calibration · '+count+'/'+data.segments.length+' calibrated';
      $('apply-calibrations').textContent='Apply Saved Calibrations ('+count+'/'+data.segments.length+')';
      for(const s of data.segments){
        const row=document.createElement('div'),left=document.createElement('div'),title=document.createElement('strong'),detail=document.createElement('p'),status=document.createElement('button');
        row.className='r9c-calibration-row';title.textContent=label(s);detail.className='muted small';
        const valid=typeof s.calibrationOffsetNs==='string';
        detail.textContent=valid?'Offset: '+secondsText(BigInt(s.calibrationOffsetNs))+' s'+(s.startUtcNs===null?' · UTC unavailable for automatic anchor':''):
          s.calibrationReason.replaceAll('_',' ');
        status.type='button';status.textContent=valid?'Calibrated':'Calibrate';status.className=valid?'good':'r9c-calibration-needed';
        status.addEventListener('click',()=>{if(enabled&&data?.draftId&&data.auditionUrl&&!drag)void openCalibration(data.draftId,s.name,positions.get(s.name)?.toString()??null);});
        left.append(title,detail);row.append(left,status);list.append(row);
      }
      $('calibration-message').textContent=data.draftId?'Open a segment to calibrate against the shared audio. Apply Saved Calibrations changes timeline placement separately.':'Draft binding unavailable; prepare alignment again.';
      controls();
    }
    function savedRefusal(reason){
      $('calibration-section').open=true;
      $('calibration-message').textContent=reason;
      note('Saved alignment not applied: '+reason+' Current positions retained.');
    }
    // Initial placement and Apply Saved Calibrations use the protected
    // receipt. Automatic alignment is a separate timestamp proposal.
    function acceptSaved(result,initial){
      if(result?.status==='refused'){savedRefusal(result.reason);return;}
      const next=calibrationPositions(data.segments,total,result,data.draftId);
      if(!next||(!initial&&!enabled)){savedRefusal('Combined calibration receipt unverified; prepare alignment again.');return;}
      const unchanged=positions.size===next.size&&[...next].every(([name,start])=>positions.get(name)===start);
      if(initial){original=copy(next);originalMode='saved';}
      const utc=automatic(data.segments,$('anchor').value,total);
      const context=utc.disagreements?.length?' Recording-start UTC estimates disagree; saved offsets retained. Automatic alignment can preview a separate timestamp proposal.':' Timestamp estimates are not needed.';
      const message=(unchanged?'All segments already match their validated saved offsets.':'All segments positioned using validated saved offsets.')+context;
      if(initial||unchanged){positions=copy(next);note(message);renderInputs();}
      else commit(next,message+' Undo restores the previous arrangement.');
      $('calibration-message').textContent='Applied all validated saved offsets. No source calibration files changed.';
    }
    async function applySaved(){
      if(!enabled||!data||!hasAllSavedCalibrations(data))return;
      if(!data.draftId){savedRefusal('Draft binding unavailable; prepare alignment again.');return;}
      const current=data;
      note('Verifying saved offsets against the shared audio and telemetry…');
      try{
        const result=await applyCalibrations(current.draftId);
        if(data===current)acceptSaved(result,false);
      }catch(error){if(data===current)savedRefusal(String(error.message??error));}
    }
    $('apply-calibrations').addEventListener('click',()=>applySaved());
    function updateSummary(){
      const rows=ordered(data.segments,positions,total)??[];
      const covered=rows.reduce((n,r)=>n+r.end-r.start,0n);
      const percent=total?Number(covered*10000n/total)/100:0;
      $('coverage').textContent=positions.size+'/'+data.segments.length+' positioned · '+percent.toFixed(2)+'% telemetry coverage · '+clock(total-covered)+' without telemetry';
      $('playhead').textContent=clock(playhead);
    }
    function renderInputs(){
      const list=$('segments');list.replaceChildren();
      for(const s of data.segments){
        const row=document.createElement('div');row.className='r9c-segment-editor';
        const title=document.createElement('div'),strong=document.createElement('strong'),detail=document.createElement('div');
        strong.textContent=label(s);detail.className='muted small';detail.textContent=[clock(BigInt(s.durationNs)),s.completion,s.anchorReason.replaceAll('_',' '),s.startUtc??'UTC unavailable'].join(' · ');title.append(strong,detail);
        const input=document.createElement('input');input.type='text';input.inputMode='decimal';input.placeholder='Not positioned';input.value=positions.has(s.name)?secondsText(positions.get(s.name)):'';input.setAttribute('aria-label','Timeline start in seconds for '+label(s));
        const apply=document.createElement('button');apply.type='button';apply.textContent='Set start';
        const unplace=document.createElement('button');unplace.type='button';unplace.textContent='Unplace';
        const act=()=>{const start=parseSeconds(input.value);const next=start===null?null:position(data.segments,positions,total,s.name,start);if(next)commit(next,'Manual alignment updated.');else note('Start refused: invalid, outside audio or overlapping another segment.');};
        apply.addEventListener('click',act);input.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();act();}});
        unplace.addEventListener('click',()=>{if(!positions.has(s.name))return;const next=copy(positions);next.delete(s.name);commit(next,'Segment unplaced.');});
        row.append(title,input,apply,unplace);list.append(row);
      }
      controls();updateSummary();draw();
    }
    function commit(next,message){
      if(!data||!enabled||!ordered(data.segments,next,total))return;
      undo.push(copy(positions));if(undo.length>32)undo.shift();redo=[];positions=copy(next);note(message);renderInputs();
    }
    function applyAuto(initial=false){
      if(!data||(!initial&&!enabled))return;
      const compareSaved=!initial&&hasAllSavedCalibrations(data);
      const result=automatic(data.segments,$('anchor').value,total,compareSaved);
      const differences=result.disagreements?.length?' '+result.disagreements.map(d=>label(seg(d.name))+': '+secondsText(BigInt(d.differenceNs))+' s offset difference').join(' · '):'';
      if(!result.ok){$('calibration-section').open=true;note(result.reason+differences+' Current positions retained.');return;}
      original=copy(result.positions);originalMode='timestamp';
      if(result.missing.length||differences)$('calibration-section').open=true;
      const message=differences?'Timestamp proposal applied for comparison. Saved calibrations disagree:'+differences+'. Saved offsets are unchanged; use Apply Saved Calibrations to restore them.':
        result.missing.length?'Automatic timestamp proposal applied; '+result.missing.length+' segment(s) require manual positioning.':'Automatic timestamp proposal applied. Review the waveform and alignment before acceptance.';
      if(initial){positions=copy(result.positions);note(message);renderInputs();}
      else if(positions.size===result.positions.size&&[...result.positions].every(([name,start])=>positions.get(name)===start)){note(message);renderInputs();}
      else commit(result.positions,message);
      if(compareSaved)$('calibration-message').textContent='Saved offsets remain available. Apply Saved Calibrations restores the independently validated positions.';
    }
    function draw(){
      if(!visible()||!ctx)return;
      const w=canvas.clientWidth,h=canvas.clientHeight;if(w<1||h<1)return;
      const dpr=window.devicePixelRatio||1;
      if(canvas.width!==Math.round(w*dpr)||canvas.height!==Math.round(h*dpr)){canvas.width=Math.round(w*dpr);canvas.height=Math.round(h*dpr);}
      ctx.setTransform(dpr,0,0,dpr,0,0);ctx.clearRect(0,0,w,h);ctx.fillStyle='#101722';ctx.fillRect(0,0,w,h);
      const waveformTop=27,waveformBottom=123,mid=(waveformTop+waveformBottom)/2,amp=(waveformBottom-waveformTop)/2-3;
      ctx.fillStyle='#1a2636';ctx.fillRect(0,waveformTop,w,waveformBottom-waveformTop);
      ctx.strokeStyle='#39516e';ctx.beginPath();ctx.moveTo(0,mid);ctx.lineTo(w,mid);ctx.stroke();
      const binSeconds=data.framesPerBin/data.sampleRate,first=Math.max(0,Math.floor(viewStart/binSeconds)),last=Math.min(data.peaks.length/2,Math.ceil((viewStart+viewSpan)/binSeconds));
      // Draw extrema in each visible pixel, not a fabricated signal. The
      // preview has bounded overview resolution; deep zoom shows those bins.
      ctx.strokeStyle='#70b6ef';ctx.beginPath();
      for(let i=first;i<last;i++){
        const x=(i*binSeconds-viewStart)/viewSpan*w,lo=data.peaks[i*2],hi=data.peaks[i*2+1];
        ctx.moveTo(x,mid-hi*amp);ctx.lineTo(x,mid-lo*amp);
      }ctx.stroke();
      ctx.font='11px system-ui';ctx.fillStyle='#b8cce7';ctx.strokeStyle='#34465d';
      const target=viewSpan/Math.max(2,Math.floor(w/100)),power=10**Math.floor(Math.log10(target)),step=[1,2,5,10].map(n=>n*power).find(n=>n>=target)||target;
      for(let t=Math.ceil(viewStart/step)*step;t<=viewStart+viewSpan+1e-8;t+=step){const x=(t-viewStart)/viewSpan*w;ctx.beginPath();ctx.moveTo(x,20);ctx.lineTo(x,h);ctx.stroke();ctx.fillText(step<1?t.toFixed(2)+'s':clock(BigInt(Math.round(t*1e9))),x+3,14);}
      ctx.fillStyle='#263242';ctx.fillRect(0,140,w,34);
      const active=drag?.preview??positions,rows=ordered(data.segments,active,total)??[];
      let cursor=0n;ctx.fillStyle='#653d39';
      for(const r of rows){if(cursor<r.start){const a=xAt(cursor,w),b=xAt(r.start,w);ctx.fillRect(a,140,b-a,34);}cursor=r.end;}
      if(cursor<total){const a=xAt(cursor,w);ctx.fillRect(a,140,xAt(total,w)-a,34);}
      for(const r of rows){const a=xAt(r.start,w),b=xAt(r.end,w),isAnchor=r.segment.name===$('anchor').value,manual=original&&!original.has(r.segment.name)||original?.get(r.segment.name)!==active.get(r.segment.name);
        ctx.fillStyle=manual?'#9b7133':isAnchor?'#276c54':'#285e98';ctx.fillRect(a,140,Math.max(1,b-a),34);ctx.strokeStyle='#a0c5ed';ctx.strokeRect(a,140,Math.max(1,b-a),34);
        ctx.save();ctx.beginPath();ctx.rect(Math.max(0,a+3),140,Math.max(0,Math.min(w,b)-Math.max(0,a+3)-3),34);ctx.clip();ctx.fillStyle='#f4f7ff';ctx.fillText(label(r.segment),Math.max(0,a)+6,160);ctx.restore();
      }
      const p=xAt(playhead,w);ctx.strokeStyle='#fff';ctx.lineWidth=1;ctx.beginPath();ctx.moveTo(p,20);ctx.lineTo(p,h);ctx.stroke();
      if(drag?.edge!==null&&drag?.edge!==undefined){ctx.strokeStyle='#f4c35c';ctx.lineWidth=2;ctx.beginPath();ctx.moveTo(drag.edge,130);ctx.lineTo(drag.edge,180);ctx.stroke();ctx.lineWidth=1;}
    }
    function showTracks(s){
      const tip=$('tooltip');if(!s){tip.hidden=true;hover=null;return;}if(hover===s.name&&!tip.hidden)return;hover=s.name;tip.hidden=false;tip.replaceChildren();
      const heading=document.createElement('strong');heading.textContent=label(s);tip.append(heading);
      for(const [title,tracks] of [['First observed track per deck',s.startTracks],['Last observed track per deck',s.endTracks]]){
        const p=document.createElement('p');p.className='muted small';p.textContent=title;tip.append(p);const grid=document.createElement('div');grid.className='r9c-deck-grid';
        for(const d of tracks){const item=document.createElement('div'),deck=document.createElement('span'),track=document.createElement('strong'),artist=document.createElement('span');deck.className='eyebrow';deck.textContent='Deck '+d.deck;
          track.textContent=d.title??(d.loaded?'Track title unavailable':'No track recorded');artist.className='muted small';artist.textContent=d.artist??(d.loaded?'Loaded track':'—');item.append(deck,track,artist);grid.append(item);}tip.append(grid);
      }
      const state=document.createElement('p');state.className='muted small';const start=positions.get(s.name);const r=start===undefined?null:range(s,start,total);state.textContent=clock(BigInt(s.durationNs))+' source duration · '+(r?clock(r.start)+' – '+clock(r.end):'Not positioned');tip.append(state);
    }
    function coords(e){const r=canvas.getBoundingClientRect();return {x:e.clientX-r.left,y:e.clientY-r.top,w:r.width};}
    canvas.addEventListener('wheel',e=>{if(!visible()||!enabled)return;e.preventDefault();const {x,w}=coords(e);const at=viewStart+x/w*viewSpan,next=Math.max(Math.min(duration(),1),Math.min(duration(),viewSpan*Math.exp(Math.max(-2,Math.min(2,e.deltaY/400)))));view(at-x/w*next,next);},{passive:false});
    canvas.addEventListener('pointerdown',e=>{
      if(!visible()||!enabled||![0,1].includes(e.button))return;const {x,y,w}=coords(e);if(e.button===1){e.preventDefault();drag={kind:'pan',x,start:viewStart};canvas.setPointerCapture(e.pointerId);return;}
      const rows=ordered(data.segments,positions,total)??[],r=y>=140&&y<=174?hit(x,w,rows):null;
      if(r){drag={kind:'clip',name:r.segment.name,delta:timeAt(x,w)-r.rawStart,preview:null,edge:null,moved:false,x};canvas.setPointerCapture(e.pointerId);showTracks(null);}
      else{const resume=usableMedia()&&!media.paused;drag={kind:'seek',resume,previous:playhead};if(resume)media.pause();playhead=timeAt(x,w);canvas.setPointerCapture(e.pointerId);updateSummary();draw();}
    });
    canvas.addEventListener('pointermove',e=>{
      if(!visible()||!enabled)return;const {x,y,w}=coords(e);
      if(drag?.kind==='pan'){view(drag.start-(x-drag.x)/w*viewSpan,viewSpan);return;}
      if(drag?.kind==='seek'){playhead=timeAt(x,w);updateSummary();draw();return;}
      if(drag?.kind==='clip'){
        if(!drag.moved&&Math.abs(x-drag.x)<3)return;drag.moved=true;
        const rows=ordered(data.segments,positions,total)??[];let closest=null;
        for(const r of rows){if(r.segment.name===drag.name)continue;for(const [side,t] of [['before',r.start],['after',r.end]]){const edge=xAt(t,w),distance=Math.abs(x-edge);if(distance<=18&&(!closest||distance<closest.distance))closest={side,name:r.segment.name,edge,distance};}}
        drag.preview=closest?insert(data.segments,positions,total,drag.name,closest.name,closest.side):position(data.segments,positions,total,drag.name,timeAt(x,w)-drag.delta);
        drag.edge=closest&&drag.preview?closest.edge:null;draw();return;
      }
      showTracks(y>=140&&y<=174?hit(x,w,ordered(data.segments,positions,total)??[])?.segment:null);
    });
    function finish(e,cancelled){
      if(!drag)return;const current=drag;drag=null;
      if(canvas.hasPointerCapture(e.pointerId))canvas.releasePointerCapture(e.pointerId);
      if(current.kind==='seek'){if(cancelled)playhead=current.previous;const sought=seekMedia(playhead);updateSummary();if(current.resume&&sought&&playhead<total)void playMedia();}
      if(!cancelled&&current.kind==='clip'&&current.moved){if(current.preview)commit(current.preview,'Manual segment alignment updated.');else note('Move refused: overlap, invalid placement or insertion would discard covered telemetry.');}
      draw();
    }
    canvas.addEventListener('pointerup',e=>finish(e,false));canvas.addEventListener('pointercancel',e=>finish(e,true));canvas.addEventListener('lostpointercapture',e=>finish(e,true));canvas.addEventListener('pointerleave',()=>{if(!drag)showTracks(null);});
    canvas.addEventListener('dblclick',e=>{if(!visible()||!enabled)return;const {x,y,w}=coords(e);const r=y>=140&&y<=174?hit(x,w,ordered(data.segments,positions,total)??[]):null;if(r)view(Number(r.start)/1e9,Number(r.end-r.start)/1e9);});
    $('fit').addEventListener('click',()=>view(0,duration()));$('zoom-in').addEventListener('click',()=>view(viewStart+viewSpan/4,viewSpan/2));$('zoom-out').addEventListener('click',()=>view(viewStart-viewSpan/2,viewSpan*2));
    $('auto').addEventListener('click',()=>applyAuto());$('anchor').addEventListener('change',draw);
    $('undo').addEventListener('click',()=>{if(!undo.length)return;redo.push(copy(positions));positions=undo.pop();note('Previous placement restored.');renderInputs();});
    $('redo').addEventListener('click',()=>{if(!redo.length)return;undo.push(copy(positions));positions=redo.pop();note('Placement reapplied.');renderInputs();});
    $('restore').addEventListener('click',()=>{if(original)commit(original,originalMode==='saved'?'Initial saved placement restored.':'Original automatic proposal restored.');});
    new ResizeObserver(draw).observe(canvas);
    function clear(){
      data=null;++mediaGeneration;mediaReady=false;stopFrame();media.pause();media.removeAttribute('src');media.load();
      positions=new Map();original=null;originalMode=null;undo=[];redo=[];drag=null;showTracks(null);el.hidden=true;mediaControls();mediaStatus('');onPlacementChange?.();
    }
    function load(result,initialReceipt,restored=null){
      clear();data=result;total=BigInt(result.durationNs);viewStart=0;viewSpan=duration();playhead=0n;el.hidden=false;
      $('audio-info').textContent=result.audio+' · '+result.kind.toUpperCase()+' · '+result.sampleRate+' Hz · '+clock(total)+' · measured overview ('+(result.framesPerBin/result.sampleRate).toFixed(3)+' s/bin)';
      const anchor=$('anchor');anchor.replaceChildren(new Option('No validated anchor',''));
      for(const s of data.segments)if(s.anchorOffsetNs!==null&&s.startUtcNs!==null)anchor.add(new Option(label(s),s.name));
      if(anchor.options.length>1)anchor.selectedIndex=1;
      note('Review source timing. No publication or calibration changes have been made.');
      $('calibration-section').open=false;renderCalibrations();
      renderInputs();
      if(restored){
        restoreSnapshot(restored);
      }else if(hasAllSavedCalibrations(data)){
        if(!data.draftId)savedRefusal('Draft binding unavailable; prepare alignment again.');
        else acceptSaved(initialReceipt,true);
      }else if(anchor.value)applyAuto(true);
      else{$('calibration-section').open=true;note('No validated anchor for this shared audio. Review segment calibration or enter timeline starts manually.');}
      if(result.auditionUrl){mediaStatus('Preparing audio for audition…');media.src=result.auditionUrl;media.load();}
      else mediaStatus(result.auditionReason??'Audio audition unavailable.');
    }
    function snapshot(){
      if(!data?.draftId||drag)throw Error('No current reconstruction workspace.');
      media.pause();stopFrame();syncMediaClock();
      const encode=m=>[...m].map(([name,start])=>[name,start.toString()]);
      return {draftId:data.draftId,positions:encode(positions),original:original?encode(original):null,originalMode,
        undo:undo.map(encode),redo:redo.map(encode),viewStart,viewSpan,playhead:playhead.toString(),anchor:$('anchor').value,
        calibrationOpen:$('calibration-section').open,message:$('message').textContent};
    }
    function restoreSnapshot(s){
      if(!s||typeof s.draftId!=='string'||data.draftId!==null&&s.draftId!==data.draftId)throw Error('Workspace draft changed.');
      const decode=entries=>{
        if(!Array.isArray(entries)||entries.length>data.segments.length)throw Error('Invalid workspace positions.');
        const map=new Map();for(const e of entries){if(!Array.isArray(e)||e.length!==2||!seg(e[0])||map.has(e[0])||typeof e[1]!=='string'||! /^(0|-?[1-9]\d{0,13})$/.test(e[1]))throw Error('Invalid workspace position.');map.set(e[0],BigInt(e[1]));}
        if(!ordered(data.segments,map,total))throw Error('Workspace overlap refused.');return map;
      };
      if(!Array.isArray(s.undo)||!Array.isArray(s.redo)||s.undo.length>32||s.redo.length>32||!Number.isFinite(s.viewStart)||!Number.isFinite(s.viewSpan)||
        typeof s.playhead!=='string'||! /^\d{1,14}$/.test(s.playhead)||BigInt(s.playhead)>total||![null,'timestamp','saved'].includes(s.originalMode))throw Error('Invalid workspace history.');
      positions=decode(s.positions);original=s.original===null?null:decode(s.original);originalMode=s.originalMode;undo=s.undo.map(decode);redo=s.redo.map(decode);
      playhead=BigInt(s.playhead);view(s.viewStart,s.viewSpan);
      if([...$('anchor').options].some(o=>o.value===s.anchor))$('anchor').value=s.anchor;
      $('calibration-section').open=!!s.calibrationOpen;note(typeof s.message==='string'?s.message:'Workspace restored.');renderInputs();
    }
    return {clear,load,snapshot,canPublish,publicationPositions(){
      if(!canPublish())throw Error('Position every segment without overlap before publication.');
      return {draftId:data.draftId,positions:[...positions].map(([name,start])=>({name,startNs:start.toString()}))};
    },setEnabled(value){enabled=!!value;if(!enabled){media.pause();stopFrame();}controls();},hasPreview(){return data!==null;}};
  }
  return {range,ordered,automatic,position,insert,parseSeconds,secondsText,mediaTimeNs,calibrationPositions,hasAllSavedCalibrations,mount};
});
