'use strict';
// Release packaging copies only compiled modules reachable from actual runtime
// entry points. Development test programs are not executable package entries.
// Resolve literal relative CommonJS imports with the same Node resolver used
// in the qualified runtime. A computed local module name must be reviewed and
// explicitly included before this recipe can be used.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {createRequire}=require('node:module');
const {REQUIRED}=require('./preflight.cjs');
const ENTRIES=Object.freeze([...REQUIRED.filter(p=>p.startsWith('dist/')),'dist/index.js','dist/research/s3/s3-audio-decoder-runtime.js']);
function runtimeFiles(root,entries=ENTRIES,ts=require('typescript')){
  root=path.resolve(root);const dist=path.join(root,'dist'),seen=new Set(),todo=entries.map(p=>path.resolve(root,p));
  function local(file){const rel=path.relative(dist,file);assert.ok(rel&&rel!=='..'&&!rel.startsWith('..'+path.sep)&&!path.isAbsolute(rel),'Runtime module outside dist: '+file);const st=fs.lstatSync(file);assert.ok(st.isFile()&&!st.isSymbolicLink(),'Unsafe runtime module: '+file);assert.ok(/\.(?:js|cjs|json)$/i.test(file),'Unqualified runtime module: '+file);return file;}
  while(todo.length){const file=local(todo.pop());if(seen.has(file))continue;seen.add(file);assert.ok(seen.size<=4096,'Runtime module limit');if(file.endsWith('.json'))continue;
    const source=ts.createSourceFile(file,fs.readFileSync(file,'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.JS),resolve=createRequire(file).resolve;
    function visit(node){if(ts.isCallExpression(node)){
      const callee=node.expression;
      if(ts.isIdentifier(callee)&&callee.text==='require'||ts.isPropertyAccessExpression(callee)&&ts.isIdentifier(callee.expression)&&callee.expression.text==='require'&&callee.name.text==='resolve'){
        assert.ok(node.arguments.length===1&&ts.isStringLiteralLike(node.arguments[0]),'Computed require needs explicit release review: '+path.relative(root,file));
        const request=node.arguments[0].text;
        if(request.startsWith('.'))todo.push(local(resolve(request)));
        else assert.ok(!path.isAbsolute(request)&&!path.win32.isAbsolute(request),'Absolute runtime dependency: '+request);
      }
    }ts.forEachChild(node,visit);}
    visit(source);
  }
  return [...seen].map(file=>path.relative(root,file)).sort();
}
// Audit the resolved compiled closure, not the research tree. UUID literals
// are limited to individually reviewed fictional fixtures and sentinel values.
// Absolute paths are limited to the existing negative/synthetic path tests.
// Actual user-specific matches are checked separately by the private export audit.
const FIXTURE_UUIDS = new Map([
    ['11111111-1111-4111-8111-111111111111',['s3-dashboard-live-artwork-server','s3-dashboard-offline-replay-server','s3-dashboard-sd-display-projection','s3-device-selection','s3-live-track-load-identity','s3-local-library-acquisition','s3-multi-library-manager','s3-remote-library-acquisition']],
    ['12345678-1234-1234-1234-123456789abc',['s3-dashboard-offline-replay-server','token','trackPath']],
    ['00000000-0000-0000-0000-000000000000',['s3-device-selection','s3-legacy-compatibility','s3-live-mixer-state','s3-offline-legacy-evidence','s3-recording-bootstrap-state','device-selection','dashboard-process','library-setup-process']],
    ['22222222-2222-4222-8222-222222222222',['s3-device-selection','s3-live-track-load-identity']],
    ['12345678-1234-4567-89ab-123456789abc',['s3-legacy-compatibility-fixture']],
    ['12345678-1234-4123-8123-123456789abc',['s3-live-mixer-state','s3-offline-recording-replay','s3-recording-bootstrap-state']],
    ['abcdefab-1234-4567-89ab-123456789abc',['s3-recording-metadata-reader']],
    ['00000000-0000-4000-8000-000000000001',['s3-versioned-replay-browser']]
]);
// Exact synthetic paths and the fixed lifecycle pipe, never a whole-file or drive exemption.
const FIXTURE_PATH_LINES = new Map([
  ['dist/research/s3/s3-dashboard-process-ownership.js',new Set([String.raw`const WINDOWS_PIPE = '\\\\.\\pipe\\StageLinQ-Research-Studio-Lifecycle-v1';`])],
  ['dist/research/s3/s3-recording-audio-discovery.js',new Set([String.raw`for (const invalid of ['../unrelated.mp3', '..\\unrelated.mp3', 'C:\\mix.wav', 'x.wav:stream',`])],
  ['dist/research/s3/s3-recording-location.js',new Set([
    String.raw`assert.equal(getS3RecordingRoot('win32', true, 'D:/DJ Sessions'), 'D:\\DJ Sessions');`,
    String.raw`assert.equal(getS3RecordingRoot('win32', false, 'D:/DJ Sessions'), 'D:\\DJ Sessions');`,
    String.raw`for (const invalid of ['', 'relative', 'D:relative', 'D:/bad\0'])`,
    `assert.throws(() => getS3RecordingRoot('linux', true, 'D:/DJ Sessions'));`,
    `assert.throws(() => getS3RecordingRoot('darwin', true, 'D:/DJ Sessions'));`
  ])]
]);
function auditRuntimeDistribution(root,modules=runtimeFiles(root),ui=[]){
  const forbidden=new Set(['s3-offline-metadata-preflight.js','s3-dashboard-live-sd-pad-runtime.js','s3-dashboard-live-sd-pad-catalog.js','s3-cached-track-readonly-bootstrap.js','s3-live-sd-cue-loop-association.js','s3-sd-display-metadata-catalog.js','s3-sd-display-pad-catalog.js']);
  const files=[...modules,...REQUIRED.filter(p=>p.startsWith('research/')),...ui.map(p=>path.join('desktop',p))];
  const reviewed=new Set(), failures=[];
  for(const rel of files){
    const normalized=rel.replace(/\\/g,'/'),base=path.posix.basename(normalized);
    if(forbidden.has(base)){failures.push('Obsolete personal runtime dependency: '+rel);continue;}
    if(/studio-(?:legacy-compatibility|onboarding)/i.test(normalized)||/(?:^|\/)(?:Recordings|ReplayData|Archive|studio-(?:settings|device|libraries|playback-history)\.json)(?:\/|$)/i.test(normalized)){failures.push('Private data in runtime closure: '+rel);continue;}
    if(!/\.(?:js|cjs|json|html|css)$/i.test(rel))continue;
    const source=fs.readFileSync(path.join(root,rel),'utf8');
    for(const match of source.matchAll(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi)){
      if(!FIXTURE_UUIDS.get(match[0].toLowerCase())?.some(name => normalized === (['token','trackPath'].includes(name) ? 'dist/utils/'+name+'.js' : name.startsWith('s3-') ? 'dist/research/s3/'+name+'.js' : 'desktop/'+name+'.cjs')))failures.push('Unreviewed identity literal: '+rel);
      else reviewed.add(normalized);
    }
    for(const line of source.split(/\r?\n/)){
      if(!/\b[a-z]:[\\/]+(?=[^\\/\x22\x27`\s])|(?:^|['"`])(?:\\){2,4}[a-z0-9._-]+(?:\\){1,2}[a-z0-9._-]+/i.test(line))continue;
      if(!FIXTURE_PATH_LINES.get(normalized)?.has(line.trim()))failures.push('Developer filesystem default requires review: '+rel);
      else reviewed.add(normalized);
    }
  }
  assert.ok(failures.length===0,'Distribution audit refused:\n'+[...new Set(failures)].join('\n'));
  return {modules:modules.length,files:files.length,reviewedFixtureFiles:[...reviewed].sort()};
}
module.exports={runtimeFiles,ENTRIES,auditRuntimeDistribution};
if(require.main===module){
  const root=path.resolve(__dirname,'..');
  const report=auditRuntimeDistribution(root);
  console.log('R11C actual compiled runtime closure: '+JSON.stringify(report,null,2));
  console.log('R11C obsolete dependency and developer filesystem checks: PASS');
}
