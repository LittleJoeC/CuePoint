'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const REQUIRED = [
  'dist/research/s3/s3-device-discovery.js',
  'dist/research/s3/s3-legacy-compatibility.js',
  'dist/research/s3/s3-library-setup-worker.js',
  'dist/research/s3/s3-dashboard-live-artwork-server.js',
  'dist/research/s3/s3-dashboard-offline-replay-server.js',
  'dist/research/s3/s3-dashboard-management-channel.js',
  'dist/research/s3/s3-dashboard-repair-evidence.js',
  'dist/research/s3/s3-dashboard-management-execution.js',
  'dist/research/s3/s3-dashboard-live-access.js',
  'research/s3/s3-dashboard.html', 'research/s3/s3-dashboard.js',
  'research/s3/s3-dashboard-artwork.js', 'research/s3/s3-dashboard-recording.js',
  'research/s3/s3-dashboard-offline-replay.js'
];
const {DEFAULT_RECORDINGS}=require('./settings.cjs');
function checkFiles(root) {
  return REQUIRED.filter(file => {
    try { return !fs.statSync(path.join(root,file)).isFile(); } catch { return true; }
  });
}
function checkRuntime(executable, root) {
  return new Promise(resolve => {
    if (!executable || !path.isAbsolute(executable)) {
      resolve({ok:false, detail:'Node executable not found. Start using npm --prefix desktop start.'}); return;
    }
    const program = `const Database = require('better-sqlite3-multiple-ciphers');
      const db = new Database(':memory:');
      try { if (db.prepare('SELECT 42 AS n').get().n !== 42) throw Error('SQLite probe failed');
        process.stdout.write(JSON.stringify({node: process.version, abi: process.versions.modules, sqlite: db.prepare('SELECT sqlite_version() AS v').get().v}));
      } finally { db.close(); }`;
    execFile(executable,['-e',program], {cwd:root, windowsHide:true, timeout:15000, maxBuffer:65536}, (err,stdout,stderr) => {
      if (err) { resolve({ok:false,detail:String(stderr || err.message).slice(0,3000)}); return; }
      try { const value=JSON.parse(stdout); resolve({ok:true,detail:`Node ${value.node} · ABI ${value.abi} · SQLite ${value.sqlite}`}); }
      catch { resolve({ok:false,detail:'Invalid runtime probe response.'}); }
    });
  });
}
async function preflight(root, executable, recordingsRoot=DEFAULT_RECORDINGS) {
  const missing=checkFiles(root);
  let recordings=false;
  try { recordings=typeof recordingsRoot==='string'&&fs.statSync(recordingsRoot).isDirectory(); } catch {}
  const runtime=await checkRuntime(executable,root);
  return {files:{ok:missing.length===0,detail:missing.length?missing.join('\n'):'Both compiled dashboards and browser assets found.'},runtime,recordings:{ok:recordings,detail:recordings?recordingsRoot:recordingsRoot===null?'Choose a recordings folder before launching.':'Recording directory not available: '+recordingsRoot}};
}
module.exports={checkFiles,checkRuntime,preflight,REQUIRED};
