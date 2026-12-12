import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { captureS3RecordingManagementInventory as capture, assertS3RecordingManagementInventoryCurrent,
    S3_MANAGEMENT_INVENTORY_MAX_DEPTH } from './s3-recording-management-inventory';

const captureS3RecordingManagementInventory=(root:string,folder:string,signal?:AbortSignal)=>capture(root,folder,signal,'full');
function test():void {
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7d3b1-inventory-')),root=fs.realpathSync(temp);
    const source=path.join(root,'Original Set'),destination=path.join(root,'Renamed Set');
    const name='StageS3-2001-02-03T04-05-06-007Z-ab0001.jsonl';
    try {
        fs.mkdirSync(source);fs.mkdirSync(path.join(source,'Repair History','old-operation'),{recursive:true});
        fs.mkdirSync(path.join(source,'Artwork','Empty folder'),{recursive:true});
        const content=new Map<string,Buffer>([[name,Buffer.from('telemetry\n')],['session.json',Buffer.from('identity')],
            ['Mix – 東京.flac',Buffer.alloc(1024*1024+17,0x79)],['sync.json',Buffer.from('calibration')],
            ['sync.backup-old.json',Buffer.from('backup')],['Artwork/cover.jpg',Buffer.from([1,2,3])],
            ['Repair History/old-operation/intent.json',Buffer.from('old history')],['unknown.txt',Buffer.alloc(0)]]);
        for(const [relative,bytes] of content)fs.writeFileSync(path.join(source,relative),bytes);
        const first=captureS3RecordingManagementInventory(root,source);
        assert.equal(first.entries.length,content.size+4);
        assert.equal(first.totalBytes,[...content.values()].reduce((sum,b)=>sum+b.length,0));
        for(const [relative,bytes] of content){
            const entry=first.entries.find(e=>e.path===relative);
            assert.deepEqual(entry,{path:relative,kind:'file',bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});
        }
        assert.ok(first.entries.some(e=>e.kind==='directory'&&e.path==='Artwork/Empty folder'));
        assert.ok(Object.isFrozen(first)&&Object.isFrozen(first.entries)&&first.entries.every(Object.isFrozen));
        assert.equal(captureS3RecordingManagementInventory(root,source).contentSha256,first.contentSha256);
        assertS3RecordingManagementInventoryCurrent(root,source,first);
        fs.writeFileSync(path.join(root,'.s3-management.lock'),'outside inventory');
        assertS3RecordingManagementInventoryCurrent(root,source,first);
        console.log('R7D3B1 exact tree inventory, multi-chunk and empty file hashing, old history and root isolation: PASS');

        fs.renameSync(source,destination); // disposable fixture only; not a management operation
        const moved=captureS3RecordingManagementInventory(root,destination);
        assert.equal(moved.contentSha256,first.contentSha256);assert.equal(moved.directoryIdentity,first.directoryIdentity);
        assert.notEqual(moved.revision,first.revision);
        assert.throws(()=>assertS3RecordingManagementInventoryCurrent(root,destination,first),/inventory_revision_changed/);
        const otherRoot=path.join(root,'Other Root'),copy=path.join(otherRoot,'Portable Copy');fs.mkdirSync(otherRoot);
        fs.cpSync(destination,copy,{recursive:true,force:false,errorOnExist:true});
        const portable=captureS3RecordingManagementInventory(otherRoot,copy);
        assert.equal(portable.contentSha256,moved.contentSha256);assert.deepEqual(portable.entries,moved.entries);
        assert.notEqual(portable.revision,moved.revision);
        console.log('R7D3B1 portable digest after outer rename and independent copy, location-specific revision: PASS');

        const file=path.join(destination,name),before=fs.statSync(file);
        fs.writeFileSync(file,Buffer.from('TELEMETRY\n'));
        // Make the revision control deterministic even on coarse-timestamp
        // filesystems. Separately restore the old mtime for the hash control.
        fs.utimesSync(file,before.atime,new Date(before.mtimeMs+2000));
        assert.throws(()=>assertS3RecordingManagementInventoryCurrent(root,destination,moved),/inventory_revision_changed/);
        fs.utimesSync(file,before.atime,before.mtime);
        assert.notEqual(captureS3RecordingManagementInventory(root,destination).contentSha256,moved.contentSha256);
        fs.writeFileSync(file,content.get(name)!);
        const original=captureS3RecordingManagementInventory(root,destination);
        assert.equal(original.contentSha256,moved.contentSha256);
        fs.mkdirSync(path.join(destination,'New empty directory'));
        assert.notEqual(captureS3RecordingManagementInventory(root,destination).contentSha256,original.contentSha256);
        assert.throws(()=>assertS3RecordingManagementInventoryCurrent(root,destination,original),/inventory_revision_changed/);
        fs.rmdirSync(path.join(destination,'New empty directory'));
        fs.renameSync(path.join(destination,'unknown.txt'),path.join(destination,'changed-name.txt'));
        assert.notEqual(captureS3RecordingManagementInventory(root,destination).contentSha256,original.contentSha256);
        fs.renameSync(path.join(destination,'changed-name.txt'),path.join(destination,'unknown.txt'));
        assert.equal(captureS3RecordingManagementInventory(root,destination).contentSha256,original.contentSha256);
        console.log('R7D3B1 same-size edit, added empty directory and exact relative-name changes detected: PASS');

        const junction=path.join(destination,'Outside junction');fs.symlinkSync(otherRoot,junction,'junction');
        try {assert.throws(()=>captureS3RecordingManagementInventory(root,destination),/inventory_unsafe_entry/);}finally{fs.unlinkSync(junction);}
        const link=path.join(root,'Linked Session');fs.symlinkSync(destination,link,'junction');
        try {assert.throws(()=>captureS3RecordingManagementInventory(root,link),/inventory_unsafe_directory/);}finally{fs.unlinkSync(link);}
        assert.throws(()=>captureS3RecordingManagementInventory(root,copy),/inventory_not_direct_child/);
        assert.throws(()=>captureS3RecordingManagementInventory('relative',destination),/inventory_absolute_paths_required/);
        const controller=new AbortController();controller.abort();
        assert.throws(()=>captureS3RecordingManagementInventory(root,destination,controller.signal),/inventory_cancelled/);
        const hard=path.join(destination,'hardlink.txt');let linked=false;
        try {fs.linkSync(file,hard);linked=true;}catch(e){if(!['EPERM','EACCES','ENOTSUP','ENOSYS','EXDEV'].includes((e as NodeJS.ErrnoException).code??''))throw e;}
        if(linked){try{assert.throws(()=>captureS3RecordingManagementInventory(root,destination),/inventory_hardlinked_file/);}finally{fs.unlinkSync(hard);}}
        else console.log('R7D3B1 hardlink fixture skipped: filesystem unsupported');
        const collision=path.join(destination,'UNKNOWN.TXT');let distinct=false;
        try{fs.writeFileSync(collision,'different',{flag:'wx'});distinct=true;}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}
        if(distinct){try{assert.throws(()=>captureS3RecordingManagementInventory(root,destination),/inventory_name_collision/);}finally{fs.unlinkSync(collision);}}
        else console.log('R7D3B1 case collision fixture skipped: case-insensitive filesystem');
        let deep=destination;
        for(let i=0;i<=S3_MANAGEMENT_INVENTORY_MAX_DEPTH;i++){deep=path.join(deep,'d');fs.mkdirSync(deep);}
        try{assert.throws(()=>captureS3RecordingManagementInventory(root,destination),/inventory_depth_limit/);}finally{fs.rmSync(path.join(destination,'d'),{recursive:true,force:true});}
        for(const [relative,bytes] of content)assert.deepEqual(fs.readFileSync(path.join(destination,relative)),bytes);
        assert.equal(captureS3RecordingManagementInventory(root,destination).contentSha256,moved.contentSha256);
        // Management projection must not read large unrelated audio or notes.
        const scoped=capture(root,destination);const audio=path.join(destination,'Mix – 東京.flac');
        const originalAudio=fs.readFileSync(audio);fs.writeFileSync(audio,Buffer.from('unrelated edit'));
        try{assert.equal(capture(root,destination).contentSha256,scoped.contentSha256);
            assertS3RecordingManagementInventoryCurrent(root,destination,scoped);}
        finally{fs.writeFileSync(audio,originalAudio);}
        console.log('R7F2 management projection ignores unrelated audio and notes: PASS');
        console.log('R7D3B1 unsafe paths, junctions, hardlink and collision controls, bounded depth, cancellation and original preservation: PASS');
        console.log('Stage S3-R7D3B1 management inventory: PASS (hardware NONE)');
    } finally {fs.rmSync(temp,{recursive:true,force:true});}
}
if(require.main===module){try{test();}catch(error){console.error('Stage S3-R7D3B1 FAILED:',error);process.exitCode=1;}}
