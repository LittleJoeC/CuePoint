import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { S3DashboardManagementLifecycle } from './s3-dashboard-management-lifecycle';
import { S3ReplayLifecycleAdmission } from './s3-replay-lifecycle-admission';
import { S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';

// Use the actual lifecycle admission constructor and filesystem, altering
// only returned stat observations or disposable fixture contents.
const native=require('node:fs') as {lstatSync:typeof fs.lstatSync};
const original=native.lstatSync;
type Change=(file:string,n:number,s:fs.BigIntStats)=>void;
function admission(root:string,change:Change=()=>{}){
    const reads=new Map<string,number>();
    native.lstatSync=((file:fs.PathLike,options?:fs.StatOptions)=>{
        const s=original(file,options);
        if(typeof file==='string'&&s&&typeof s.ino==='bigint'){
            const n=(reads.get(file)??0)+1;reads.set(file,n);change(file,n,s as fs.BigIntStats);
        }
        return s;
    }) as typeof fs.lstatSync;
    try{
        const owner={verify(){}};
        const lifecycle=new S3DashboardManagementLifecycle(root,owner,new S3ReplayLifecycleAdmission(),()=>{},()=>{});
        return {allowed:lifecycle.replayAllowed,reads};
    }finally{native.lstatSync=original;}
}
function bump(s:fs.BigIntStats,n=1n){s.mtimeNs+=n*35000000n;s.ctimeNs+=n*35000000n;}
function test(){
    const base=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7f2-management-admission-')));
    const fixture=(name:string)=>{
        const root=path.join(base,name),folder=path.join(root,'Session');
        fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(path.join(folder,'fixture.jsonl'),'{}\n');
        return {root,folder};
    };
    try{
        const a=fixture('stable');assert.ok(admission(a.root).allowed);
        for(const which of ['root','folder','both']){
            const f=fixture('transient-'+which);
            const r=admission(f.root,(file,n,s)=>{if(n>=2&&(which==='both'?(file===f.root||file===f.folder):file===f[which as 'root'|'folder']))bump(s);});
            assert.ok(r.allowed,which);assert.equal(r.reads.get(f.root),2);assert.equal(r.reads.get(f.folder),2);
        }
        console.log('R7F2 root/session timestamp differences do not block management admission: PASS');
        const b=fixture('unstable');
        for(const target of [b.root,b.folder]){
            const r=admission(b.root,(file,n,s)=>{if(file===target)bump(s,BigInt(n));});
            assert.equal(r.allowed,true);assert.equal(r.reads.get(b.root),2);assert.equal(r.reads.get(b.folder),2);
        }
        for(const target of [b.root,b.folder]){
            const r=admission(b.root,(file,n,s)=>{if(file===target)s.ino=-(2n**60n)+(n===2?1n:0n);});
            assert.equal(r.allowed,false);assert.equal(r.reads.get(target),2);
        }
        const mode=admission(b.root,(file,n,s)=>{if(file===b.root){if(n>=2)bump(s);if(n>=2)s.mode^=1n;}});
        assert.equal(mode.allowed,false);assert.equal(mode.reads.get(b.root),2);
        const gone=fixture('disappeared');
        const removed=admission(gone.root,(file,n,s)=>{if(file===gone.root&&n===2){fs.rmSync(gone.folder,{recursive:true});bump(s);}});
        assert.equal(removed.allowed,false);
        console.log('R7F2 management admission persistent timestamp variation, exact object identity and disappearance refusal: PASS');
        const c=fixture('new-lock'),lock=path.join(c.root,S3_MANAGEMENT_LOCK_FILENAME);
        const added=admission(c.root,(file,n,s)=>{if(file===c.root&&n===2){fs.writeFileSync(lock,'pending');bump(s);}});
        assert.equal(added.allowed,false);assert.equal(added.reads.get(c.root),4);assert.ok(fs.existsSync(lock));
        const d=fixture('vanished-lock'),oldLock=path.join(d.root,S3_MANAGEMENT_LOCK_FILENAME);
        fs.writeFileSync(oldLock,'pending');
        const vanished=admission(d.root,(file,n,s)=>{if(file===d.root&&n===2){fs.unlinkSync(oldLock);bump(s);}});
        assert.equal(vanished.allowed,false);assert.equal(vanished.reads.get(d.root),4);
        const e=fixture('orphan-stage'),stage=path.join(e.folder,'.s3-artwork-stage-fixture');
        fs.mkdirSync(stage);assert.equal(admission(e.root).allowed,false);
        const disappearingStage=admission(e.root,(file,n,s)=>{if(file===e.folder&&n===2){fs.rmdirSync(stage);bump(s);}});
        assert.equal(disappearingStage.allowed,false);assert.equal(disappearingStage.reads.get(e.folder),4);
        console.log('R7F2 management admission new, retained and vanished pending evidence refusal: PASS');
        console.log('Stage S3-R7F2 management NAS admission: PASS (simulated metadata; hardware NONE)');
    }finally{native.lstatSync=original;fs.rmSync(base,{recursive:true,force:true});}
}
if(require.main===module){try{test();}catch(error){console.error('Stage S3-R7F2 management NAS admission FAILED:',error);process.exitCode=1;}}
