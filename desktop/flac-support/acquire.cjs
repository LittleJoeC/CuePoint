'use strict';
// Optional local acquisition, never a packaging input or a background updater.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const https=require('node:https'),{createHash}=require('node:crypto'),{execFileSync}=require('node:child_process');
const RELEASE='https://github.com/Xiragi/FFmpeg-Audio-Builds/releases/tag/autobuild-2026-11-01-14-17';
const BASE='ffmpeg-N-128274-g83572f1315-win64-lgpl-audio';
const PIN=Object.freeze({url:'https://github.com/Xiragi/FFmpeg-Audio-Builds/releases/download/autobuild-2026-11-01-14-17/'+BASE+'.zip',
  bytes:9996231,sha256:'eefb57ee5a08d8c1744883467a6c26b2e810a6f81b786ded4a61c957f9551e6d',
  files:Object.freeze({'ffmpeg.exe':'838e351efcf53daf22a054fa5c75305d0337a3f602ecff0c9afc5e5314271115','ffprobe.exe':'16a4f492cdc7c6138de06c286fdfe12458181a7f04b49658d72559d24e807152'})});
const MEMBERS=Object.freeze({'ffmpeg.exe':BASE+'/bin/ffmpeg.exe','ffprobe.exe':BASE+'/bin/ffprobe.exe','LICENSE.txt':BASE+'/LICENSE.txt'});
const LOCK='.flac-acquisition',MAX_FILE=64*1024*1024;
const sha=b=>createHash('sha256').update(b).digest('hex');
const key=p=>process.platform==='win32'?p.toLowerCase():p;
function state(file){try{return fs.lstatSync(file);}catch(e){if(e.code==='ENOENT')return null;throw e;}}
function directory(dir){const s=fs.lstatSync(dir);assert.ok(s.isDirectory()&&!s.isSymbolicLink()&&key(fs.realpathSync.native(dir))===key(path.resolve(dir)),'Unsafe or redirected directory: '+dir);}
function regularState(file,limit=MAX_FILE){const s=fs.lstatSync(file,{bigint:true});assert.ok(s.isFile()&&!s.isSymbolicLink()&&s.size>0n&&s.size<=BigInt(limit)&&key(fs.realpathSync.native(file))===key(path.resolve(file)),'Invalid regular file: '+file);return s;}
function regular(file,limit=MAX_FILE){const before=regularState(file,limit),bytes=fs.readFileSync(file),after=regularState(file,limit);for(const k of ['dev','ino','size','mtimeNs','ctimeNs'])assert.equal(after[k],before[k],'File changed during verification');assert.equal(BigInt(bytes.length),before.size);return bytes;}
function layout(root){
  root=path.resolve(root);directory(root);regularState(path.join(root,'CuePoint.exe'),512*1024*1024);
  const resources=path.join(root,'resources'),backend=path.join(resources,'backend'),runtime=path.join(backend,'runtime');
  for(const dir of [resources,backend,runtime])directory(dir);
  return {root,runtime,target:path.join(runtime,'audio-decoder'),lock:path.join(runtime,LOCK)};
}
function exactPair(target,pin=PIN){
  if(!state(target))return false;
  directory(target);
  try{return Object.entries(pin.files).every(([name,hash])=>sha(regular(path.join(target,name)))===hash);}catch{return false;}
}
function absent(target){assert.ok(!state(target),'Existing decoder directory preserved. Close CuePoint and follow the manual replacement instructions in README.txt.');}
function verifyArchive(bytes,pin=PIN){assert.ok(Buffer.isBuffer(bytes)&&bytes.length===pin.bytes&&sha(bytes)===pin.sha256,'Downloaded archive size or SHA-256 mismatch');}
function allowedUrl(raw){const u=new URL(raw);assert.ok(u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&['github.com','release-assets.githubusercontent.com','objects.githubusercontent.com'].includes(u.hostname),'Unapproved download redirect');return u;}
async function downloadPinned(pin=PIN){
  const signal=AbortSignal.timeout(120000);
  async function get(raw,depth){
    assert.ok(depth<=5,'Too many download redirects');const url=allowedUrl(raw);
    return new Promise((resolve,reject)=>{
      const req=https.get(url,{signal,rejectUnauthorized:true,headers:{'User-Agent':'CuePoint FLAC support','Accept':'application/octet-stream'}},res=>{
        res.on('error',reject);
        if([301,302,303,307,308].includes(res.statusCode)){
          res.destroy();try{assert.ok(res.headers.location,'Missing redirect location');resolve(get(new URL(res.headers.location,url),depth+1));}catch(e){reject(e);}return;
        }
        if(res.statusCode!==200){res.destroy();reject(Error('Upstream HTTP '+res.statusCode));return;}
        const len=res.headers['content-length'];if(len!==undefined&&Number(len)!==pin.bytes){res.destroy();reject(Error('Unexpected archive size'));return;}
        let count=0;const chunks=[];
        res.on('data',b=>{count+=b.length;if(count>pin.bytes){res.destroy(Error('Download exceeds pinned archive size'));return;}chunks.push(b);});
        res.on('aborted',()=>reject(Error('Download interrupted')));
        res.on('end',()=>resolve(Buffer.concat(chunks,count)));
      });req.on('error',reject);
    });
  }
  return get(pin.url,0);
}
function validateListing(listing){
  const seen=new Set();
  for(const raw of listing.split(/\r?\n/).filter(Boolean)){
    const name=raw.replace(/\/$/,'');
    assert.ok((name===BASE||name.startsWith(BASE+'/'))&&name.split('/').every(part=>/^[a-z0-9_-][a-z0-9_.-]*$/i.test(part)&&!part.endsWith('.')),'Unsafe archive member');
    const lower=name.toLowerCase();assert.ok(!seen.has(lower),'Conflicting archive members');seen.add(lower);
  }
  for(const name of Object.values(MEMBERS))assert.ok(seen.has(name.toLowerCase()),'Missing expected archive member: '+name);
}
function systemTool(name){assert.equal(process.platform,'win32','FLAC acquisition requires Windows');const root=process.env.SystemRoot;assert.ok(root&&path.isAbsolute(root),'Windows system directory unavailable');return path.join(root,'System32',name);}
function extractMembers(zip){
  const tar=systemTool('tar.exe'),options={cwd:path.dirname(zip),windowsHide:true,timeout:30000,maxBuffer:MAX_FILE};
  validateListing(execFileSync(tar,['-tf',zip],{...options,encoding:'utf8'}));
  // Stream ONLY fixed member contents to stdout. tar never writes an archive path.
  return Object.fromEntries(Object.entries(MEMBERS).map(([name,member])=>[name,execFileSync(tar,['-xOf',zip,member],options)]));
}
function idle(root){
  // Same WMI admission policy as Setup, excluding only this acquisition process.
  try{execFileSync(systemTool('cscript.exe'),['//Nologo','//E:JScript',path.join(__dirname,'idle-check.js'),root,String(process.pid)],{cwd:__dirname,windowsHide:true,timeout:15000,maxBuffer:65536});}
  catch{throw Error('Close all CuePoint editions and backend/decoder processes. If process admission cannot be verified, use manual installation after closing CuePoint.');}
}
async function install(root,{download=downloadPinned,extract=extractMembers,checkIdle=idle,pin=PIN}={}){
  const p=layout(root);checkIdle(p.root);
  if(exactPair(p.target,pin))return 'already_installed';
  absent(p.target);
  try{fs.mkdirSync(p.lock);}catch(e){if(e.code==='EEXIST')throw Error('Another acquisition is active or was interrupted. See README.txt; no decoder was replaced.');throw e;}
  const owned=fs.lstatSync(p.lock,{bigint:true});
  const checkLock=()=>{directory(p.lock);const current=fs.lstatSync(p.lock,{bigint:true});assert.equal(current.dev,owned.dev,'Acquisition staging changed');assert.equal(current.ino,owned.ino,'Acquisition staging changed');};
  try{
    checkLock();checkIdle(p.root);absent(p.target);
    const archive=await download(pin);verifyArchive(archive,pin);checkLock();
    const zip=path.join(p.lock,'download.zip');fs.writeFileSync(zip,archive,{flag:'wx'});
    // Verify the actual staged archive before invoking the extractor.
    verifyArchive(regular(zip,pin.bytes),pin);
    const contents=extract(zip);checkLock();
    assert.deepEqual(Object.keys(contents).sort(),Object.keys(MEMBERS).sort(),'Unexpected extracted member inventory');
    for(const [name,hash] of Object.entries(pin.files))assert.ok(Buffer.isBuffer(contents[name])&&contents[name].length>0&&contents[name].length<=MAX_FILE&&sha(contents[name])===hash,'Executable SHA-256 mismatch: '+name);
    assert.ok(Buffer.isBuffer(contents['LICENSE.txt'])&&contents['LICENSE.txt'].length>0&&contents['LICENSE.txt'].length<=1024*1024,'Missing original decoder license');
    const pair=path.join(p.lock,'pair');fs.mkdirSync(pair);directory(pair);
    for(const [name,bytes] of Object.entries(contents))fs.writeFileSync(path.join(pair,name),bytes,{flag:'wx'});
    fs.writeFileSync(path.join(pair,'UPSTREAM-SOURCE.txt'),`Optional decoder acquired directly from upstream.\r\n${RELEASE}\r\n${PIN.url}\r\nArchive SHA-256: ${PIN.sha256}\r\nFFmpeg source: https://github.com/FFmpeg/FFmpeg/tree/83572f1315b97a6b1f1a77dfb224a54bc80ccf1b\r\nBuild project: https://github.com/Xiragi/FFmpeg-Audio-Builds/tree/8af875620b8aa273a471dc59a7981d6affd0a92f\r\nSee original LICENSE.txt and CuePoint licenses/SOURCE-EVIDENCE.json for further source and notice information.\r\n`,{flag:'wx'});
    assert.ok(exactPair(pair,pin),'Staged decoder verification failed');
    layout(p.root);checkLock();directory(pair);checkIdle(p.root);absent(p.target);
    // Same-volume directory publication. No individual executable is published first.
    fs.renameSync(pair,p.target);
    return 'installed';
  }finally{
    // Never remove the target or any previous decoder, even on failure.
    try{checkLock();fs.rmSync(p.lock,{recursive:true,force:false});}catch(e){console.error('Acquisition staging cleanup needs attention: '+e.message);}
  }
}
module.exports={PIN,MEMBERS,LOCK,sha,verifyArchive,validateListing,allowedUrl,install};
if(require.main===module){
  (async()=>{
    assert.deepEqual(process.argv.slice(2),['--acquire'],'Use Install FLAC Support.bat to request optional acquisition');
    assert.equal(process.platform,'win32');
    const result=await install(path.resolve(__dirname,'../../..'));
    console.log(result==='already_installed'?'FLAC support is already installed (qualified pair).':'FLAC support installed (qualified pair).');
    if(result==='already_installed')process.exitCode=10;
  })().catch(e=>{console.error('FLAC support not installed: '+e.message);process.exitCode=1;});
}
