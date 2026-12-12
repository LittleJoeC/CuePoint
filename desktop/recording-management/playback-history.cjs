'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {createHash,randomUUID}=require('node:crypto');
const MAX_ENTRIES=2048,MAX_BYTES=8*1024*1024;
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
const basename=v=>typeof v==='string'&&v.length>0&&v.length<=255&&!/[\\/:\x00-\x1f\x7f]/.test(v)&&v!=='.'&&v!=='..';
const audio=v=>v===null||(basename(v)&&/\.(wav|flac)$/i.test(v));
function validSelector(v){return typeof v==='string'&&(v.startsWith('reconstruction:')?uuid(v.slice(15)):basename(v)&&/\.jsonl$/i.test(v));}
function rootKey(root){
  if(typeof root!=='string'||root.length>4096||!/^[A-Za-z]:[\\/]/.test(root)||/[\x00-\x1f]/.test(root))throw Error('Invalid playback history root.');
  return createHash('sha256').update(path.win32.resolve(root).toLowerCase()).digest('hex');
}
const key=(root,selector)=>root+'|'+selector;
function validPosition(s){return Number.isFinite(s.seconds)&&Number.isFinite(s.duration)&&s.duration>0&&s.seconds>=0&&s.seconds<=s.duration&&[.25,.5,1,2,4].includes(s.speed);}
function validEntry(e){return e&&typeof e==='object'&&/^[a-f0-9]{64}$/.test(e.rootKey)&&validSelector(e.selector)&&validPosition(e)&&e.seconds>0&&e.seconds<e.duration&&audio(e.audioChoice)&&(!e.selector.startsWith('reconstruction:')||e.audioChoice===null)&&uuid(e.revision)&&Number.isSafeInteger(e.savedAt)&&e.savedAt>0;}
class PlaybackHistory {
  #file;#entries=null;
  constructor(file){this.#file=file;}
  #read(){
    if(this.#entries!==null)return this.#entries;
    const entries=new Map();
    try{
      const st=fs.lstatSync(this.#file);
      if(!st.isFile()||st.isSymbolicLink()||st.size>MAX_BYTES)throw Error('Invalid playback history file.');
      const bytes=fs.readFileSync(this.#file);if(bytes.length>MAX_BYTES)throw Error('Playback history file too large.');
      const data=JSON.parse(bytes.toString('utf8'));
      if(data?.version!==1||!Array.isArray(data.entries)||data.entries.length>MAX_ENTRIES)throw Error('Invalid playback history format.');
      for(const e of data.entries){
        if(!validEntry(e)||entries.has(key(e.rootKey,e.selector)))throw Error('Invalid or duplicate playback history entry.');
        const {rootKey,selector,seconds,duration,speed,audioChoice,revision,savedAt}=e;
        entries.set(key(rootKey,selector),Object.freeze({rootKey,selector,seconds,duration,speed,audioChoice,revision,savedAt}));
      }
    }catch(error){if(error.code!=='ENOENT')throw error;}
    this.#entries=entries;return entries;
  }
  #write(entries){
    while(entries.size>MAX_ENTRIES){const oldest=[...entries.entries()].sort((a,b)=>a[1].savedAt-b[1].savedAt)[0];entries.delete(oldest[0]);}
    const bytes=JSON.stringify({version:1,entries:[...entries.values()]},null,2)+'\n';
    if(Buffer.byteLength(bytes)>MAX_BYTES)throw Error('Playback history exceeds its storage limit.');
    fs.mkdirSync(path.dirname(this.#file),{recursive:true});
    const temp=this.#file+'.'+randomUUID()+'.tmp';
    try{fs.writeFileSync(temp,bytes,{flag:'wx',mode:0o600});fs.renameSync(temp,this.#file);}
    finally{try{fs.unlinkSync(temp);}catch(error){if(error.code!=='ENOENT')throw error;}}
    this.#entries=entries;
  }
  get(root,selector){
    if(!validSelector(selector))return null;
    const entry=this.#read().get(key(rootKey(root),selector));
    if(!entry)return null;
    const {seconds,duration,speed,audioChoice,savedAt,revision}=entry;
    return {seconds,duration,speed,audioChoice,savedAt,revision};
  }
  // Only main-process snapshots of admitted replay call capture. No root
  // files, recording metadata, calibration or playback authority are stored.
  capture(root,saved){
    if(!saved||!validPosition(saved))return;
    const p=saved.payload??{},selector=p.reconstructionId?'reconstruction:'+p.reconstructionId:p.filename;
    const audioChoice=p.reconstructionId?null:p.audioChoice??null;
    if(!validSelector(selector)||!audio(audioChoice))return;
    const r=rootKey(root),k=key(r,selector),old=this.#read(),prior=old.get(k);
    if(saved.seconds===0||saved.seconds===saved.duration||saved.completed===true){
      if(prior){const next=new Map(old);next.delete(k);this.#write(next);}return;
    }
    if(prior&&prior.seconds===saved.seconds&&prior.duration===saved.duration&&prior.speed===saved.speed&&prior.audioChoice===audioChoice)return;
    const entry=Object.freeze({rootKey:r,selector,seconds:saved.seconds,duration:saved.duration,speed:saved.speed,audioChoice,revision:randomUUID(),savedAt:Date.now()});
    const next=new Map(old);next.set(k,entry);this.#write(next);
  }
}
module.exports={PlaybackHistory,validSelector};
