'use strict';
const fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto'),{isIP}=require('node:net'),{execFile}=require('node:child_process');
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const token=v=>typeof v==='string'&&UUID.test(v)&&v!=='00000000-0000-0000-0000-000000000000'?v.toLowerCase():null;
const fields=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&v.length<=256&&!/[\x00-\x1f\x7f]/.test(v);
function loadPreference(file){
  try{
    const st=fs.lstatSync(file);if(!st.isFile()||st.isSymbolicLink()||st.size>4096)throw Error('Invalid preference file');
    const v=JSON.parse(fs.readFileSync(file,'utf8'));
    if(!fields(v,['version','deviceToken'])||v.version!==1||!token(v.deviceToken))throw Error('Invalid preference');
    return {status:'saved',deviceToken:token(v.deviceToken)};
  }catch(e){return {status:e.code==='ENOENT'?'missing':'refused',deviceToken:null};}
}
function savePreference(file,id){
  if(token(id)!==id)throw Error('Invalid controller preference');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const temp=file+'.'+randomUUID()+'.tmp';
  try{fs.writeFileSync(temp,JSON.stringify({version:1,deviceToken:id},null,2)+'\n',{flag:'wx'});fs.renameSync(temp,file);}
  finally{try{fs.unlinkSync(temp);}catch(e){if(e.code!=='ENOENT')throw e;}}
}
function validateDiscovery(v,preference){
  if(!v||!Array.isArray(v.devices)||v.devices.length>16||!v.devices.every(d=>fields(d,['profileId','deviceToken','address','port','source','firmware'])&&d.profileId==='sc_live_4'&&token(d.deviceToken)===d.deviceToken&&isIP(d.address)===4&&Number.isInteger(d.port)&&d.port>0&&d.port<=65535&&label(d.source)&&label(d.firmware)))throw Error('Invalid controller discovery response');
  if(v.status==='refused'){
    if(!fields(v,['status','devices']))throw Error('Invalid refused discovery response');
    return v;
  }
  if(new Set(v.devices.map(d=>d.deviceToken)).size!==v.devices.length)throw Error('Ambiguous controller identities');
  const selected=preference===null?(v.devices.length===1?v.devices[0]:null):v.devices.find(d=>d.deviceToken===preference)??null;
  const expected=selected?'selected':preference==='invalid'?'invalid_preference':preference!==null?'saved_unavailable':v.devices.length?'choice_required':'none';
  if(v.status!==expected)throw Error('Inconsistent controller discovery response');
  if(selected){
    if(!fields(v,['status','devices','device','selection'])||!fields(v.selection,['profileId','deviceToken'])||v.selection.profileId!=='sc_live_4'||v.selection.deviceToken!==selected.deviceToken||!fields(v.device,Object.keys(selected))||Object.keys(selected).some(k=>v.device[k]!==selected[k]))throw Error('Invalid selected controller response');
  }else if(!fields(v,['status','devices']))throw Error('Invalid discovery response fields');
  return v;
}
function discoverControllers(root,executable,preference){
  return new Promise((resolve,reject)=>{
    if(typeof executable!=='string'||!path.isAbsolute(executable))return reject(Error('Node executable unavailable'));
    execFile(executable,[path.join(root,'dist','research','s3','s3-device-discovery.js'),...(preference===null?[]:[preference])],{cwd:root,windowsHide:true,timeout:30000,maxBuffer:65536},(err,stdout,stderr)=>{
      if(err)return reject(Error('Controller discovery failed: '+String(stderr||err.message).slice(0,2000)));
      try{resolve(validateDiscovery(JSON.parse(stdout),preference));}catch(e){reject(e);}
    });
  });
}
class ControllerSelection{
  constructor(file,root,executable,dialogs,parent,{discover=discoverControllers,canContinue=()=>true}={}){
    Object.assign(this,{file,root,executable,dialogs,parent,discover,canContinue});
    const p=loadPreference(file);this.view={message:p.status==='saved'?'Saved controller '+p.deviceToken+' · not yet verified':p.status==='refused'?'Controller preference needs attention. Choose controller explicitly.':'No controller selected.',deviceToken:p.deviceToken};
  }
  snapshot(){return {...this.view};}
  guard(){if(!this.canContinue())throw Error('Launcher closing; controller selection cancelled.');}
  async select(force=false){
    this.guard();const p=loadPreference(this.file);
    const preference=force?null:p.status==='refused'?'invalid':p.deviceToken;
    this.view={message:'Discovering compatible DJ equipment…',deviceToken:null};
    try{
      const v=validateDiscovery(await this.discover(this.root,this.executable,preference),preference);this.guard();
      if(v.status==='refused'){this.view={message:'Controller discovery is ambiguous or exceeds the supported inventory limit. Retry with unique controllers.',deviceToken:null};return null;}
      if(!v.devices.length){this.view={message:p.status==='saved'?'Saved controller unavailable. Connect it or choose another controller when available.':p.status==='refused'?'Controller preference needs attention. Connect compatible equipment and choose explicitly.':'No compatible SC Live 4 discovered. Offline Replay and local library setup remain available.',deviceToken:null};return null;}
      let chosen=!force&&v.status==='selected'?v.device:null;
      if(!chosen){
        const detail=v.devices.map((d,i)=>`${i+1}. ${d.source||'SC Live 4'} · ${d.address}:${d.port} · ${d.firmware}\n${d.deviceToken}`).join('\n\n');
        const message=p.status==='refused'?'Saved controller preference is invalid. Explicitly choose a controller to replace it.':p.status==='saved'&&!v.devices.some(d=>d.deviceToken===p.deviceToken)?'Saved controller unavailable. Choose a replacement explicitly.':'Choose your DJ controller.';
        const answer=await this.dialogs.showMessageBox(this.parent(),{type:'question',title:'DJ equipment',message,detail,buttons:['Cancel',...v.devices.map((d,i)=>`${i+1}. SC Live 4 · ${d.address}`)],defaultId:0,cancelId:0,noLink:true});
        this.guard();if(!Number.isInteger(answer.response)||answer.response<1||answer.response>v.devices.length){this.view={message:'Controller selection cancelled; saved preference unchanged.',deviceToken:null};return null;}
        chosen=v.devices[answer.response-1];
      }
      this.guard();if(p.status!=='saved'||p.deviceToken!==chosen.deviceToken)savePreference(this.file,chosen.deviceToken);
      this.view={message:`Denon DJ SC Live 4 · ${chosen.address} · last discovered ${chosen.source||'controller'}`,deviceToken:chosen.deviceToken};return chosen.deviceToken;
    }catch(e){this.view={message:String(e.message||e),deviceToken:null};throw e;}
  }
}
module.exports={ControllerSelection,loadPreference,savePreference,validateDiscovery,discoverControllers,token};
