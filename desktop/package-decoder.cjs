'use strict';
// R6G4B: opt-in copy of an already trusted local FFmpeg pair for private use.
// No download, PATH discovery, or claim that redistributing this build is licensed.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {createHash}=require('node:crypto');
const {execFileSync}=require('node:child_process');
const NAMES=['ffmpeg.exe','ffprobe.exe'];
const relativeDir=path.join('runtime','audio-decoder');
const relativeModule=path.join('dist','research','s3','s3-audio-decoder-runtime.js');
function decoderOption(args){
  assert.ok(args.length===0||(args.length===1&&args[0]==='--with-decoder'),'Usage: npm --prefix desktop run package:windows [-- --with-decoder]');
  return args.length===1;
}
async function fingerprint(file){
  const before=fs.lstatSync(file,{bigint:true});
  assert.ok(before.isFile()&&!before.isSymbolicLink()&&before.size>0n,'Missing or invalid decoder file: '+file);
  const h=createHash('sha256');for await(const b of fs.createReadStream(file))h.update(b);
  const after=fs.lstatSync(file,{bigint:true});
  const stamp=s=>[s.dev,s.ino,s.size,s.mode,s.mtimeNs,s.ctimeNs];
  assert.deepEqual(stamp(after),stamp(before),'Decoder changed during hashing: '+file);
  assert.ok(before.size<=BigInt(Number.MAX_SAFE_INTEGER),'Decoder file too large');
  return {bytes:Number(before.size),sha256:h.digest('hex')};
}
function canonicalDirectory(dir){
  const st=fs.lstatSync(dir);assert.ok(st.isDirectory()&&!st.isSymbolicLink(),'Decoder directory is not a regular directory: '+dir);
  const key=p=>process.platform==='win32'?p.toLowerCase():p;
  assert.equal(key(fs.realpathSync.native(dir)),key(path.resolve(dir)),'Redirected decoder directory: '+dir);
}
async function fingerprints(dir){
  canonicalDirectory(dir);const files={};
  for(const name of NAMES)files[name]=await fingerprint(path.join(dir,name));
  return files;
}
function probeDecoder(root,node){
  // Use the compiled runtime's DEFAULT path, including in the staged backend.
  // Do not inherit a development NODE_PATH, FFREPORT or an FFmpeg PATH entry.
  const moduleFile=path.join(root,relativeModule),dir=path.join(root,relativeDir);
  const env={...process.env};for(const key of Object.keys(env))if(['PATH','NODE_PATH','NODE_OPTIONS','FFREPORT','ELECTRON_RUN_AS_NODE'].includes(key.toUpperCase()))delete env[key];
  env.PATH=process.platform==='win32'?path.join(process.env.SystemRoot||'C:\\Windows','System32'):'';
  const program=`const d=require(${JSON.stringify(moduleFile)});const assert=require('node:assert/strict');assert.equal(d.s3BundledDecoderDirectory(),${JSON.stringify(dir)});d.probeS3DecoderRuntime(d.s3BundledDecoderDirectory()).then(v=>process.stdout.write(JSON.stringify(v)),e=>{console.error(e);process.exitCode=1;});`;
  const output=execFileSync(node,['-e',program],{cwd:root,env,windowsHide:true,encoding:'utf8',timeout:180000,maxBuffer:1024*1024});
  return JSON.parse(output);
}
async function stageDecoder(enabled,root,backend,node,bundledNode,probe=probeDecoder){
  if(!enabled)return {mode:'not_bundled'};
  const source=path.join(root,relativeDir),target=path.join(backend,relativeDir);
  const before=await fingerprints(source);
  const capabilities=await probe(root,node);
  assert.deepEqual(await fingerprints(source),before,'Source decoder changed during probe');
  // Stage only the exact pair, not arbitrary files or DLLs. A build needing
  // other private DLLs must fail the staged probe rather than borrow PATH.
  fs.mkdirSync(target);canonicalDirectory(target);
  for(const name of NAMES)fs.copyFileSync(path.join(source,name),path.join(target,name),fs.constants.COPYFILE_EXCL);
  assert.deepEqual(await fingerprints(target),before,'Copied decoder differs from trusted local pair');
  const staged=await probe(backend,bundledNode);
  assert.deepEqual(staged,capabilities,'Staged decoder capability mismatch');
  assert.deepEqual(await fingerprints(source),before,'Source decoder changed during staging');
  assert.deepEqual(await fingerprints(target),before,'Staged decoder changed during probe');
  return {mode:'local_pair_private_use',version:capabilities.version,configuration:capabilities.configuration,buildFlags:capabilities.buildFlags,files:before};
}
function decoderReadme(info){
  const location='resources\\backend\\runtime\\audio-decoder';
  return (info.mode==='local_pair_private_use'?'A locally supplied FFmpeg/FFprobe pair is included for private use. See build-info.json for build details and SHA-256 hashes.\r\n':'FFmpeg/FFprobe are not bundled. WAV and telemetry replay remain available; FLAC needs a trusted matching decoder pair.\r\n')+
    'For optional FLAC setup, close CuePoint and double-click Install FLAC Support.bat beside CuePoint.exe. Setup also offers FLAC support as an optional installation choice. The helper downloads the exact qualified third-party archive directly from GitHub (approximately 10 MB, internet required), verifies it and installs only the matching pair and notices.\r\n'+
    'Existing different or partial decoder folders are preserved. To replace one manually, close CuePoint and move the existing audio-decoder folder to a safe location before using the launcher. Do not mix builds. If acquisition was interrupted and refuses a retry, close all CuePoint editions and acquisition windows; only then move the acquisition-owned .flac-acquisition folder out of resources/backend/runtime before retrying. Do not remove audio-decoder or profile data.\r\n'+
    'Silent Setup does not download FLAC support unless /FLACSUPPORT=1 is explicitly supplied. A failed optional download does not invalidate CuePoint installation. Acquired decoder files are not part of the public package. Public Setup does not delete separately acquired files on uninstall; move the leftover decoder folder and any other remaining files to a safe location before reinstalling into that same directory.\r\n'+
    `To install a decoder manually, close CuePoint, create ${location} beside CuePoint.exe if missing, and place ffmpeg.exe and ffprobe.exe from the same trusted self-contained Windows x64 build there. Restart the application. Do not use PATH as a substitute.\r\n`+
    'For the exact historically qualified November 1, 2026 build, obtain ffmpeg-N-128274-g83572f1315-win64-lgpl-audio.zip directly from its upstream distributor:\r\n'+
    'https://github.com/Xiragi/FFmpeg-Audio-Builds/releases/tag/autobuild-2026-11-01-14-17\r\n'+
    'Archive SHA-256: eefb57ee5a08d8c1744883467a6c26b2e810a6f81b786ded4a61c957f9551e6d\r\n'+
    'Verify the downloaded archive (certutil -hashfile <downloaded-zip> SHA256). Extract the two executables from the same archive; do not copy the enclosing archive folder. Keep its original notices separately. Other compatible pairs may work for current processing but do not automatically qualify for historical calibration compatibility.\r\n'+
    'Keep original license notices and source information for your decoder. This private packaging option does not establish redistribution rights or supply corresponding source. Do not redistribute the resulting decoder-containing package without satisfying the applicable license obligations.\r\n';
}
module.exports={decoderOption,stageDecoder,decoderReadme};
