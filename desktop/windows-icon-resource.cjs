'use strict';
// Build-time only: Windows' resource API, no downloaded executable editor.
// The staged Electron executable is the only target; the installed runtime is untouched.
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
function readIcon(bytes){
  assert.ok(Buffer.isBuffer(bytes)&&bytes.length>=6&&bytes.length<=4*1024*1024,'Invalid ICO length');
  assert.equal(bytes.readUInt16LE(0),0);assert.equal(bytes.readUInt16LE(2),1);
  const n=bytes.readUInt16LE(4);assert.ok(n>0&&n<=32&&6+n*16<=bytes.length,'Invalid ICO count');
  const sizes=new Set();
  for(let i=0;i<n;i++){
    const p=6+i*16,w=bytes[p]||256,h=bytes[p+1]||256,len=bytes.readUInt32LE(p+8),offset=bytes.readUInt32LE(p+12);
    assert.ok(w===h&&!sizes.has(w)&&len>0&&offset>=6+n*16&&offset+len<=bytes.length,'Invalid ICO image');sizes.add(w);
  }
  for(const size of [16,32,48,256])assert.ok(sizes.has(size),'Missing Windows icon size: '+size);
  return [...sizes].sort((a,b)=>a-b);
}
function installWindowsIcon(executable,icon){
  assert.equal(process.platform,'win32');assert.ok(path.isAbsolute(executable)&&path.isAbsolute(icon));
  readIcon(fs.readFileSync(icon));
  const source=fs.readFileSync(path.join(__dirname,'windows-icon-resource.cs'),'utf8');
  const quote=s=>"'"+s.replace(/'/g,"''")+"'";
  const script="$ErrorActionPreference='Stop'; Add-Type -TypeDefinition "+quote(source)+"; [CuePointIconResource]::Install("+quote(executable)+", "+quote(icon)+"); Write-Output 'Windows executable icon verified'";
  const system=process.env.SystemRoot;assert.ok(system&&path.isAbsolute(system),'Windows system root missing');
  const powershell=path.join(system,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const out=execFileSync(powershell,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{windowsHide:true,encoding:'utf8',timeout:120000});
  assert.ok(out.includes('Windows executable icon verified'),'Icon verification not reported');return out.trim();
}
module.exports={readIcon,installWindowsIcon};
