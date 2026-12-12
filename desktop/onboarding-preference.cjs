'use strict';
// Instructional preference only; never an input to operational admission.
const fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');
const NAME='studio-onboarding.json',MAX_BYTES=1024;
function validatePreference(value){
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==3||
    !['version','status','step'].every(k=>Object.hasOwn(value,k))||value.version!==1||
    !['active','completed','dismissed'].includes(value.status)||!Number.isInteger(value.step)||value.step<1||value.step>4||
    (value.status==='completed'&&value.step!==4))throw Error('Invalid setup guide preference');
  return {version:1,status:value.status,step:value.step};
}
function existing(file){
  let st;try{st=fs.lstatSync(file);}catch(e){if(e.code==='ENOENT')return null;throw e;}
  if(!st.isFile()||st.isSymbolicLink()||st.size>MAX_BYTES)throw Error('Invalid setup guide preference file');
  return st;
}
function readOnboarding(profile){
  try{
    const file=path.join(profile,NAME);
    if(existing(file))return {preference:validatePreference(JSON.parse(fs.readFileSync(file,'utf8'))),fresh:false};
    let names;try{names=fs.readdirSync(profile);}catch(e){if(e.code!=='ENOENT')throw e;names=[];}
    // Electron may already have created its own session/cache files. Existing
    // application configuration (including invalid or reset settings) is not new.
    const configured=names.some(n=>/^studio-(?:settings|device|libraries|playback-history|legacy-compatibility|onboarding)(?:\.|$)/i.test(n));
    return {preference:null,fresh:!configured};
  }catch{return {preference:null,fresh:false};}
}
function saveOnboarding(profile,value){
  const next=validatePreference(value),file=path.join(profile,NAME);
  fs.mkdirSync(profile,{recursive:true});existing(file);
  const temp=file+'.'+randomUUID()+'.tmp';
  try{fs.writeFileSync(temp,JSON.stringify(next,null,2)+'\n',{flag:'wx'});existing(file);fs.renameSync(temp,file);}
  finally{try{fs.unlinkSync(temp);}catch(e){if(e.code!=='ENOENT')throw e;}}
  return next;
}
module.exports={NAME,validatePreference,readOnboarding,saveOnboarding};
