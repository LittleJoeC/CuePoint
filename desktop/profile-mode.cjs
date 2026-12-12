'use strict';
// Explicit portable packaging marker, never an implicit fallback or migration.
const fs=require('node:fs'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const MARKER='CuePoint.portable',MARKER_TEXT='CuePoint portable profile v1\n',PROFILE_DIR='CuePoint-data';
function configureProfile(app,executable=process.execPath){
  // Capture the legacy name-derived path before changing the visible name.
  const existing=app.getPath('userData');
  let profile=existing,portable=false;
  if(app.isPackaged){
    if(!path.isAbsolute(executable))throw Error('Portable executable path must be absolute.');
    const dir=fs.realpathSync.native(path.dirname(executable));
    const marker=path.join(dir,MARKER);
    let st;
    try{st=fs.lstatSync(marker);}catch(error){if(error.code!=='ENOENT')throw error;}
    if(st){
      if(!st.isFile()||st.isSymbolicLink()||st.size!==Buffer.byteLength(MARKER_TEXT)||fs.readFileSync(marker,'utf8')!==MARKER_TEXT)throw Error('Invalid CuePoint portable marker.');
      portable=true;profile=path.join(dir,PROFILE_DIR);
      fs.mkdirSync(profile,{recursive:true});
      const actual=fs.lstatSync(profile),key=p=>process.platform==='win32'?p.toLowerCase():p;
      if(!actual.isDirectory()||actual.isSymbolicLink()||key(fs.realpathSync.native(profile))!==key(profile))throw Error('Portable profile must be a local directory beside CuePoint.exe, not a redirected path.');
      // Refuse a read-only profile before admitting the app or creating a session.
      const probe=path.join(profile,'.write-check-'+randomUUID());
      fs.writeFileSync(probe,'',{flag:'wx'});fs.unlinkSync(probe);
    }
  }
  app.setName('CuePoint');
  app.setPath('userData',profile);
  // Explicitly select Chromium session storage before app readiness.
  if(portable)app.setPath('sessionData',profile);
  return {portable,profile};
}
module.exports={configureProfile,MARKER,MARKER_TEXT,PROFILE_DIR};
