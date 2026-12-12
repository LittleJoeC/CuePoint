'use strict';
// F9C9D: assemble a portable Windows release from the already installed,
// tested runtimes. No npm install, native rebuild, hardware or recording I/O.
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const {randomUUID}=require('node:crypto');
const {checkFiles,checkRuntime,REQUIRED}=require('./preflight.cjs');
const {decoderOption,stageDecoder,decoderReadme}=require('./package-decoder.cjs');
const {installWindowsIcon}=require('./windows-icon-resource.cjs');
const {runtimeFiles,auditRuntimeDistribution}=require('./package-runtime-files.cjs');
const {CORE_REL,planCoreJs}=require('./package-core-js.cjs');
const {SQLITE_REL,planSqlite,planLocales}=require('./package-footprint.cjs');
const {cleanupStagedDependencies}=require('./package-dependency-cleanup.cjs');
const {stageLicenseNotices}=require('./package-license-notices.cjs');
const APP='CuePoint';
const UI = ['assets/cuepoint.ico','main.cjs', 'profile-mode.cjs', 'preload.cjs', 'index.html', 'studio.css', 'renderer.js', 'settings.cjs', 'device-selection.cjs', 'preflight.cjs', 'dashboard-process.cjs', 'dashboard-management-channel.cjs', 'library-setup.css', 'library-setup-process.cjs', 'library-setup-controller.cjs',
  'recording-management/controller.cjs','recording-management/preload.cjs','recording-management/index.html',
  'recording-management/page.js','recording-management/reconstruction-timeline.js','recording-management/style.css','recording-management/playback-history.cjs',
  'flac-support/acquire.cjs','flac-support/idle-check.js', 'onboarding.js','onboarding.css','onboarding-preference.cjs'];
function readJson(file){return JSON.parse(fs.readFileSync(file,'utf8'));}
function inside(root,file){const rel=path.relative(root,file);return rel!==''&&rel!=='..'&&!rel.startsWith('..'+path.sep)&&!path.isAbsolute(rel);}
function regular(file){const s=fs.lstatSync(file);assert.ok(s.isFile()&&!s.isSymbolicLink(),'Not a regular file: '+file);}
function copyFile(source,dest){regular(source);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.copyFileSync(source,dest,fs.constants.COPYFILE_EXCL);}
function copyTree(source,dest,filter=()=>true){
  const s=fs.lstatSync(source);assert.ok(!s.isSymbolicLink(),'Linked path refused: '+source);
  if(s.isDirectory()){
    fs.mkdirSync(dest,{recursive:true});
    for(const name of fs.readdirSync(source))if(filter(name,path.join(source,name)))copyTree(path.join(source,name),path.join(dest,name),filter);
  }else copyFile(source,dest);
}
function productionPaths(root,stdout){
  const result=new Set();
  for(const line of stdout.split(/\r?\n/)){
    if(!line.trim())continue;
    const p=path.resolve(line.trim());
    if(path.relative(root,p)==='')continue;
    assert.ok(inside(path.join(root,'node_modules'),p),'Dependency outside node_modules: '+p);
    const rel=path.relative(root,p);
    assert.ok(fs.lstatSync(p).isDirectory(),'Invalid package path: '+p);
    regular(path.join(p,'package.json'));
    result.add(rel);
  }
  assert.ok(result.size>0,'No runtime dependencies found.');
  // Copy a package before its nested dependency directories.
  return [...result].sort((a,b)=>a.split(path.sep).length-b.split(path.sep).length||a.localeCompare(b));
}
function copyProduction(root,backend,paths,modules=[]){
  let corePlan;
  if(paths.includes(CORE_REL)){
    try{corePlan=planCoreJs(root,paths,modules);}
    catch(error){console.log('Core-js optimization skipped; retaining full package: '+error.message);}
  }
  for(const rel of paths){
    const from=path.resolve(root,rel),to=path.resolve(backend,rel);
    assert.ok(inside(path.join(root,'node_modules'),from)&&inside(path.join(backend,'node_modules'),to),'Unsafe package path');
    // Never blindly copy nested modules; npm enumerates the installed runtime
    // tree individually. This excludes unrelated development dependencies.
    if(corePlan&&rel===corePlan.rel){
      for(const file of corePlan.files)copyFile(path.join(from,file),path.join(to,file));
      console.log('Core-js retained '+corePlan.files.length+' files ('+corePlan.modules+' runtime modules); original upstream code and license preserved.');
    }else if(rel===SQLITE_REL){
      let plan;
      try{plan=planSqlite(from);}
      catch(error){console.log('SQLite footprint optimization skipped; retaining full package: '+error.message);}
      copyTree(from,to,(name,file)=>name!=='node_modules'&&(!plan||!plan.excluded.has(file)));
      if(plan)console.log('SQLite build files omitted: '+plan.excluded.size+' files, '+(plan.bytes/1048576).toFixed(2)+' MiB; native binary, bindings and license retained.');
    }else copyTree(from,to,name=>name!=='node_modules');
  }
}
function run(executable,args,cwd){
  return execFileSync(executable,args,{cwd,windowsHide:true,encoding:'utf8',timeout:180000,maxBuffer:16*1024*1024,env:{...process.env,NODE_PATH:'',NODE_OPTIONS:'',FORCE_COLOR:'0',npm_config_color:'false'}});
}
// Smoke-test-only resolver guard. Staging is under the development tree, so
// Node might otherwise satisfy missing packages from an ancestor node_modules.
// Never ship or enable this hook during ordinary application execution.
const GUARD_SOURCE=String.raw`'use strict';
const fs=require('node:fs'),path=require('node:path'),{fileURLToPath}=require('node:url'),{registerHooks}=require('node:module');
const root=fs.realpathSync.native(__dirname);
function confined(url){
  if(url.startsWith('node:'))return;
  if(!url.startsWith('file:'))throw Error('Package smoke test resolved outside bundled backend: '+url);
  const file=fs.realpathSync.native(fileURLToPath(url)),rel=path.relative(root,file);
  if(!rel||rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel))throw Error('Package smoke test resolved outside bundled backend: '+url);
}
registerHooks({
  resolve(specifier,context,nextResolve){const result=nextResolve(specifier,context);confined(result.url);return result;},
  load(url,context,nextLoad){confined(url);return nextLoad(url,context);}
});
`;
async function main(args=process.argv.slice(2)){
  const withDecoder=decoderOption(args);
  assert.equal(process.platform,'win32','Build on the tested Windows computer.');
  assert.equal(process.arch,'x64','This release recipe targets Windows x64.');
  const desktop=__dirname,root=path.dirname(desktop),pkg=readJson(path.join(desktop,'package.json'));
  assert.ok(!checkFiles(root).length,'Run npm run build from the project root first.');
  const node=process.execPath;regular(node);
  const npm=process.env.npm_execpath;assert.ok(npm&&path.isAbsolute(npm),'Run npm --prefix desktop run package:windows.');regular(npm);
  const electron=require('electron');assert.ok(typeof electron==='string'&&path.isAbsolute(electron),'Electron runtime is missing.');regular(electron);
  assert.equal(path.basename(electron).toLowerCase(),'electron.exe');
  const installed=readJson(path.join(desktop,'node_modules','electron','package.json')).version;
  assert.equal(installed,pkg.devDependencies.electron,'Installed Electron does not match the pinned version.');
  const electronDist=path.dirname(electron);
  const original=await checkRuntime(node,root);assert.ok(original.ok,original.detail);
  console.log('Existing Node / SQLite: '+original.detail);
  const deps=productionPaths(root,run(node,[npm,'ls','--prefix',root,'--all','--omit=dev','--parseable','--color=false'],root));
  const manifest=readJson(path.join(root,'package.json'));
  for(const name of Object.keys(manifest.dependencies??{}))assert.ok(deps.includes(path.join('node_modules',name)),'Missing direct runtime dependency: '+name);
  console.log('Runtime packages: '+deps.length);
  const out=path.join(desktop,'out');fs.mkdirSync(out,{recursive:true});
  const id=new Date().toISOString().replace(/[:.]/g,'-')+'-'+randomUUID().slice(0,8);
  const staging=path.join(out,'.building-'+id),final=path.join(out,APP+'-'+id);
  fs.mkdirSync(staging);
  try{
    const locales=planLocales(electronDist);
    console.log('Copying Electron runtime…');copyTree(electronDist,staging,(_name,file)=>!locales.excluded.has(file));
    console.log('Electron locale packs retained: '+locales.retained.join(', ')+'; omitted '+locales.excluded.size+' packs, '+(locales.bytes/1048576).toFixed(2)+' MiB.');
    fs.renameSync(path.join(staging,'electron.exe'),path.join(staging,APP+'.exe'));
    console.log(installWindowsIcon(path.join(staging,APP+'.exe'),path.join(desktop,'assets','cuepoint.ico')));
    const resources=path.join(staging,'resources'),app=path.join(resources,'app'),backend=path.join(resources,'backend');
    fs.mkdirSync(app);fs.mkdirSync(backend);
    for(const name of UI)copyFile(path.join(desktop,name),path.join(app,name));
    copyFile(path.join(desktop,'flac-support','Install FLAC Support.bat'),path.join(staging,'Install FLAC Support.bat'));
    // Keep the existing package name so the settings profile stays compatible.
    fs.writeFileSync(path.join(app,'package.json'),JSON.stringify({name:pkg.name,version:pkg.version,private:true,description:pkg.description,main:'main.cjs'},null,2)+'\n',{flag:'wx'});
    console.log('Copying compiled servers and browser assets…');
    const modules=runtimeFiles(root);
    console.log('R11C distribution audit: '+JSON.stringify(auditRuntimeDistribution(root,modules,UI)));
    for(const rel of modules)copyFile(path.join(root,rel),path.join(backend,rel));
    console.log('Compiled runtime modules: '+modules.length);
    for(const rel of REQUIRED.filter(p=>p.startsWith('research/')))copyFile(path.join(root,rel),path.join(backend,rel));
    // Preserve upstream library identity and production dependency metadata,
    // but omit development scripts, historical recording examples and tooling.
    const {name,version,description,license,author,main:entry,dependencies}=manifest;
    fs.writeFileSync(path.join(backend,'package.json'),JSON.stringify({name,version,description,license,author,main:entry,dependencies},null,2)+'\n',{flag:'wx'});
    for(const name of ['LICENSE','LICENSE.md','LICENSE.txt'])if(fs.existsSync(path.join(root,name)))copyFile(path.join(root,name),path.join(backend,name));
    console.log('Copying Node and installed runtime dependencies…');
    const bundledNode=path.join(backend,'runtime','node.exe');copyFile(node,bundledNode);
    for(const name of ['LICENSE','LICENSE.md','LICENSE.txt'])if(fs.existsSync(path.join(path.dirname(node),name)))copyFile(path.join(path.dirname(node),name),path.join(backend,'runtime',name));
    copyProduction(root,backend,deps,modules);
    const cleanup=cleanupStagedDependencies(backend,modules);
    if(cleanup.applied)console.log('Audited dependency cleanup: '+JSON.stringify(cleanup));
    else console.log('Audited dependency cleanup skipped; retaining full staged dependencies: '+cleanup.reason);
    const audioDecoder=await stageDecoder(withDecoder,root,backend,node,bundledNode);
    console.log(withDecoder?`Local decoder staging, hash parity and capability probe: PASS (${audioDecoder.version})`:'Decoder not bundled; optional local installation supported.');
    assert.deepEqual(checkFiles(backend),[]);
    const probe=await checkRuntime(bundledNode,backend);assert.ok(probe.ok,probe.detail);assert.equal(probe.detail,original.detail,'Bundled runtime differs.');
    console.log('Bundled Node / SQLite: '+probe.detail);
    const guard=path.join(backend,'.package-smoke-guard.cjs');
    fs.writeFileSync(guard,GUARD_SOURCE,{flag:'wx'});
    const outside=path.join(resources,'.package-smoke-outside.cjs');
    fs.writeFileSync(outside,'module.exports=1;',{flag:'wx'});
    console.log(run(bundledNode,['--require',guard,'-e',"const a=require('node:assert/strict');(async()=>{a.throws(()=>require('../.package-smoke-outside.cjs'),/resolved outside bundled backend/);await a.rejects(import('../.package-smoke-outside.cjs'),/resolved outside bundled backend/);console.log('Isolated CJS and ESM negative controls: PASS');})().catch(e=>{console.error(e);process.exitCode=1;});"],backend).trim());
    fs.unlinkSync(outside);
    console.log(run(bundledNode,['--require',guard,'-e',"const DB=require('better-sqlite3-multiple-ciphers');const db=new DB(':memory:');try{if(db.prepare('SELECT 42 AS n').get().n!==42)throw Error('SQLite failure');console.log('Isolated SQLite probe: PASS');}finally{db.close();}"],backend).trim());
    console.log(run(bundledNode,['--require',guard,'-e',"const {PromiseSocket}=require('promise-socket');if(typeof PromiseSocket!=='function'||typeof Symbol.asyncIterator!=='symbol')throw Error('Promise Socket runtime failure');console.log('Isolated Promise Socket probe: PASS');"],backend).trim());
    console.log(run(bundledNode,['--require',guard,'-e',"for(const name of ['console-stamp','metadata-connect','minimist'])require(name);console.log('Isolated metadata dependency imports: PASS');"],backend).trim());
    console.log(run(bundledNode,['--require',guard,'-e',"const a=require('node:assert/strict'),{detectArtworkExtension}=require('./dist/utils/artworkExtension.js');(async()=>{a.equal(await detectArtworkExtension(Buffer.from('47494638396101000100800000000000ffffff21f90401000000002c00000000010001000002024401003b','hex')),'gif');a.equal(await detectArtworkExtension(Buffer.alloc(0)),undefined);console.log('Isolated artwork detector: PASS');})().catch(e=>{console.error(e);process.exitCode=1;});"],backend).trim());
    console.log(run(bundledNode,['--require',guard,'-e',"const a=require('node:assert/strict'),fs=require('node:fs'),p=require('node:path'),{fileTypeFromFile}=require('file-type');const file=p.join(process.cwd(),'.package-smoke.gif');fs.writeFileSync(file,Buffer.from('47494638396101000100800000000000ffffff21f90401000000002c00000000010001000002024401003b','hex'),{flag:'wx'});(async()=>{try{a.equal((await fileTypeFromFile(file)).ext,'gif');console.log('Isolated artwork dynamic ESM import: PASS');}finally{fs.unlinkSync(file);}})().catch(e=>{console.error(e);process.exitCode=1;});"],backend).trim());
    console.log(run(bundledNode,['--require',guard,'-e',"const a=require('node:assert/strict'),{ipv4Broadcast}=require('./dist/utils/ipv4Broadcast.js');a.equal(ipv4Broadcast('192.0.2.17','255.255.255.0'),'192.0.2.255');a.equal(ipv4Broadcast('192.0.2.17','255.0.255.0'),null);console.log('Isolated IPv4 broadcast helper: PASS');"],backend).trim());
    for(const script of ['s3-dashboard-live-artwork-server.js','s3-dashboard-offline-replay-server.js']){
      console.log('Packaged offline controls: '+script);
      const output=run(bundledNode,['--require',guard,path.join(backend,'dist','research','s3',script),'--offline-only'],backend);
      console.log(output.trim());
    }
    fs.unlinkSync(guard);
    console.log('Verified third-party license notices: '+JSON.stringify(stageLicenseNotices(staging,root)));
    fs.writeFileSync(path.join(staging,'README.txt'),`${APP}\r\n\r\nLaunch ${APP}.exe. Keep this entire directory together.\r\nNode and SQLite are bundled; Visual Studio and npm are not needed to run it.\r\nRecordings and Engine DJ metadata remain in their existing external locations.\r\nLAN is opt-in. Windows may request private-network firewall permission.\r\n${audioDecoder.mode==='local_pair_private_use'?'This is an unsigned private-use decoder-containing build. Do not redistribute.':'CuePoint is unsigned. Verify release checksums before running.'}\r\nThird-party licenses and source availability instructions are in the licenses directory.\r\n\r\n${decoderReadme(audioDecoder)}`,{flag:'wx'});
    fs.writeFileSync(path.join(staging,'build-info.json'),JSON.stringify({format:1,electron:installed,node:process.version,abi:process.versions.modules,platform:process.platform,arch:process.arch,packages:deps.length-(cleanup.applied?cleanup.installationPackages:0),audioDecoder,createdAt:new Date().toISOString()},null,2)+'\n',{flag:'wx'});
    await finalizePackage(staging,final);
    console.log('\nPACKAGE BUILD PASSED\n'+path.join(final,APP+'.exe'));
    return final;
  }catch(error){console.error('Package failed. Partial staging folder retained for inspection (do not run it): '+staging);throw error;}
}
// Finalization is the only operation retried. Never rerun or bypass staging
// checks, replace a completed package, or expose a partially built package.
async function finalizePackage(staging,final,{rename=fs.promises.rename,wait=ms=>new Promise(resolve=>setTimeout(resolve,ms)),log=console.log}={}){
  const delays=[250,500,1000,2000,4000,8000];
  assert.notEqual(path.resolve(staging),path.resolve(final),'Package finalization paths must differ');
  assert.equal(path.dirname(path.resolve(staging)),path.dirname(path.resolve(final)),'Package finalization must stay in the same directory');
  for(let attempt=0;;attempt++){
    const state=fs.lstatSync(staging);
    assert.ok(state.isDirectory()&&!state.isSymbolicLink(),'Invalid package staging directory');
    try{fs.lstatSync(final);assert.fail('Package finalization destination already exists: '+final);}
    catch(error){if(error.code!=='ENOENT')throw error;}
    try{await rename(staging,final);return;}
    catch(error){
      if(!['EPERM','EACCES','EBUSY'].includes(error.code)||attempt>=delays.length)throw error;
      log(`Package finalization temporarily refused (${error.code}); retry ${attempt+1}/${delays.length} in ${delays[attempt]} ms.`);
      await wait(delays[attempt]);
    }
  }
}
module.exports={productionPaths,copyProduction,copyTree,inside,GUARD_SOURCE,buildWindowsPackage:main,finalizePackage};
if(require.main===module)void main().catch(error=>{console.error('PACKAGE BUILD FAILED:',error);process.exitCode=1;});
