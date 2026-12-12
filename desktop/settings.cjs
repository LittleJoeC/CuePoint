'use strict';
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const DEFAULT_RECORDINGS=null;
function validateRoot(value){
  // Drive-qualified Windows directories only, including mapped network drives.
  if(typeof value!=='string'||value.length>4096||/[\x00-\x1f]/.test(value)||! /^[A-Za-z]:[\\/]/.test(value))throw Error('Select an absolute Windows drive directory.');
  return path.win32.normalize(value);
}
function loadSettings(file){
  try{
    const st=fs.lstatSync(file);if(!st.isFile()||st.isSymbolicLink()||st.size>16384)throw Error('Invalid settings file');
    const data=JSON.parse(fs.readFileSync(file,'utf8'));
    if(data.version!==1)throw Error('Unsupported settings version');
    return {recordings:data.recordings===null?null:validateRoot(data.recordings),error:null};
  }catch(error){
    if(error.code==='ENOENT')return {recordings:DEFAULT_RECORDINGS,error:null};
    return {recordings:DEFAULT_RECORDINGS,error:'Settings could not be read. Choose a folder or reset explicitly before launching.'};
  }
}
function writeSettings(file,root){
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const temp=file+'.'+crypto.randomUUID()+'.tmp';
  try{fs.writeFileSync(temp,JSON.stringify({version:1,recordings:root},null,2)+'\n',{flag:'wx'});fs.renameSync(temp,file);}
  finally{try{fs.unlinkSync(temp);}catch(error){if(error.code!=='ENOENT')throw error;}}
  return {recordings:root,error:null};
}
function saveSettings(file,recordings,isDirectory=p=>fs.statSync(p).isDirectory()){
  const root=validateRoot(recordings);
  if(!isDirectory(root))throw Error('Recording directory is not available.');
  return writeSettings(file,root);
}
function resetSettings(file){return writeSettings(file,null);}
module.exports={DEFAULT_RECORDINGS,validateRoot,loadSettings,saveSettings,resetSettings};
