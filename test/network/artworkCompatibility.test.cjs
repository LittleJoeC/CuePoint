// Compiled CommonJS + real native database regression. Run after TypeScript build:
// node --test test/network/artworkCompatibility.test.cjs
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawnSync}=require('node:child_process');
const fixtures=require('../fixtures/cuepoint-artwork-types.json');
const project=path.resolve(__dirname,'..','..');

function pdf(markerOffset){
  const bytes=Buffer.alloc(markerOffset===null?1500:Math.max(1500,markerOffset+32),32);
  bytes.write('%PDF-1.4',0,'ascii');
  if(markerOffset!==null)bytes.write('AIPrivateData',markerOffset,'ascii');
  return bytes;
}
function malformedAsf(){
  // Synthetic zero-size object in an ASF header; exercise only the patched
  // parser in the time-limited child, never an old vulnerable release.
  const bytes=Buffer.alloc(64);
  Buffer.from('3026b2758e66cf11a6d900aa0062ce6c','hex').copy(bytes);
  bytes.writeBigUInt64LE(BigInt(bytes.length),16);
  bytes.writeUInt32LE(1,24);bytes[28]=1;bytes[29]=2;
  return bytes;
}
async function probe(root){
  const {detectArtworkExtension}=require('../../dist/utils/artworkExtension.js');
  const {NetworkDevice}=require('../../dist/network/NetworkDevice.js');
  const Database=require('better-sqlite3-multiple-ciphers');
  const {fileTypeFromBuffer}=require('file-type');
  const cases=fixtures.map(f=>({name:f.name,ext:f.ext,bytes:Buffer.from(f.base64,'base64')}));
  cases.push({name:'unknown',ext:undefined,bytes:Buffer.from('unrecognized binary fixture')},
    {name:'empty',ext:undefined,bytes:Buffer.alloc(0)},
    {name:'truncated JPEG',ext:undefined,bytes:Buffer.from([255,216])},
    {name:'truncated PNG',ext:undefined,bytes:Buffer.from([137,80,78,71,13,10,26,10])},
    {name:'malformed ASF',ext:undefined,bytes:malformedAsf()},
    {name:'ordinary PDF',ext:'pdf',bytes:pdf(null)},
    {name:'legacy Illustrator',ext:'ai',bytes:pdf(1400)},
    {name:'marker before legacy scan',ext:'pdf',bytes:pdf(100)},
    {name:'marker outside legacy scan',ext:'pdf',bytes:pdf(1350+10*1024*1024)},
    {name:'valid image after invalid records',ext:fixtures[0].ext,bytes:Buffer.from(fixtures[0].base64,'base64')});
  // Check the actual patched dependency's behavior, not only the adapter's catch.
  assert.equal(await fileTypeFromBuffer(malformedAsf()),undefined,'Malformed ASF should be refused by the patched parser');
  assert.equal(await detectArtworkExtension(null),undefined);
  assert.equal(await detectArtworkExtension('not a buffer'),undefined);
  for(const item of cases){
    const original=Buffer.from(item.bytes);
    assert.equal(await detectArtworkExtension(item.bytes),item.ext,item.name);
    assert.deepEqual(item.bytes,original,item.name+' bytes changed');
  }
  console.log('Representative image, unknown/malformed, ASF and Illustrator extension checks: PASS');
  function makeDb(name,rows){
    const dbPath=path.join(root,name+'.db'),db=new Database(dbPath);
    try{
      db.exec('CREATE TABLE AlbumArt (id INTEGER PRIMARY KEY, albumArt BLOB); CREATE TABLE Track (path TEXT, idAlbumArt INTEGER);');
      const artwork=db.prepare('INSERT INTO AlbumArt VALUES (?,?)'),track=db.prepare('INSERT INTO Track VALUES (?,?)');
      rows.forEach((item,i)=>{artwork.run(i+1,item.bytes);track.run('Fixture-'+(i+1)+'.flac',i+1);});
    }finally{db.close();}
    return dbPath;
  }
  const sourceA='Fixture A',sourceB='Fixture B',dirA=path.join(root,'a')+path.sep,dirB=path.join(root,'b')+path.sep;
  const device=new NetworkDevice({address:'192.0.2.17',port:32901});
  const second=cases.find(item=>item.ext==='png');assert.ok(second);
  function networkPath(source,i){return 'net://00000000000000000000000000000001/'+source+'/Engine Library/Music/Fixture-'+(i+1)+'.flac';}
  try{
    await device.addSource(sourceA,makeDb('a',cases),dirA);
    await device.addSource(sourceB,makeDb('b',[second]),dirB);
    for(let i=0;i<cases.length;i++){
      const ext=cases[i].ext;
      assert.equal(device.getAlbumArtPath(networkPath(sourceA,i)),ext?dirA+(i+1)+'.'+ext:null,cases[i].name);
    }
    assert.equal(device.getAlbumArtPath(networkPath(sourceB,0)),dirB+'1.png');
    await device.dumpAlbumArt(sourceA);await device.dumpAlbumArt(sourceB);
    for(let i=0;i<cases.length;i++){
      const {ext,bytes,name}=cases[i];
      assert.deepEqual(fs.readFileSync(path.join(dirA,String(i+1)+(ext?'.'+ext:''))),bytes,name+' export bytes');
    }
    assert.equal(fs.readdirSync(dirA).length,cases.length);
    assert.deepEqual(fs.readdirSync(dirB),['1.png']);
    assert.deepEqual(fs.readFileSync(path.join(dirB,'1.png')),second.bytes);
    assert.equal(device.getAlbumArtPath(networkPath(sourceA,0)),dirA+'1.'+cases[0].ext);
    console.log('Both NetworkDevice operations, extensionless exports, original bytes and source isolation: PASS');
  }finally{
    // The inherited NetworkDevice API has no public source-close method.
    // Release only these test-owned database handles before temp cleanup.
    for(const source of Object.values(device.connectedSources))source.db.close();
  }
}
if(process.argv[2]==='--probe'){
  probe(process.argv[3]).catch(error=>{console.error(error);process.exitCode=1;});
}else{
  require('node:test').test('qualified artwork detector and database-backed operations terminate and preserve behavior',()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'cuepoint-artwork-regression-'));
    try{
      const env={...process.env};delete env.NODE_PATH;delete env.NODE_OPTIONS;
      const result=spawnSync(process.execPath,['--max-old-space-size=256',__filename,'--probe',root],{
        cwd:project,env,encoding:'utf8',timeout:30000,maxBuffer:1024*1024,windowsHide:true
      });
      assert.ifError(result.error);assert.equal(result.status,0,result.stdout+'\n'+result.stderr);
      assert.match(result.stdout,/Both NetworkDevice operations.*PASS/);
      console.log(result.stdout.trim());
    }finally{fs.rmSync(root,{recursive:true,force:true});}
  });
}
