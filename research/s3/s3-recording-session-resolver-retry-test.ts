import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { scanS3RecordingSessions } from './s3-recording-session-resolver';

// Deterministic reproduction of the R7F NAS timestamps using the real public
// resolver, real directory enumeration and only an injected stat observation.
const native = require('node:fs') as {lstatSync:typeof fs.lstatSync};
const original = native.lstatSync;
const NAME='StageS3-2001-02-03T04-05-06-007Z-ab0001';
const DATA='{}\n';
type Change=(file:string,read:number,s:fs.BigIntStats)=>void;
function simulated(root:string,change:Change){
    const reads=new Map<string,number>();
    native.lstatSync=((file:fs.PathLike,options?:fs.StatOptions)=>{
        const s=original(file,options);
        if(typeof file==='string'&&s&&typeof s.ino==='bigint'){
            const n=(reads.get(file)??0)+1;reads.set(file,n);
            change(file,n,s as fs.BigIntStats);
        }
        return s;
    }) as typeof fs.lstatSync;
    try{return {result:scanS3RecordingSessions(root),reads};}
    finally{native.lstatSync=original;}
}
function bump(s:fs.BigIntStats,n=1n):void{s.mtimeNs+=n*31000000n;s.ctimeNs+=n*31000000n;}
function test():void{
    const base=fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7f2-resolver-'));
    const fixture=(name:string)=>{
        const root=path.join(base,name);fs.mkdirSync(root);
        const dir=path.join(root,NAME);fs.mkdirSync(dir);
        const file=path.join(dir,NAME+'.jsonl');fs.writeFileSync(file,DATA);
        const flat=path.join(root,'StageS3-flat.jsonl');fs.writeFileSync(flat,DATA);
        return {root,dir,file,flat};
    };
    const refused=(r:ReturnType<typeof simulated>,reason:string)=>{
        assert.equal(r.result.status,'refused');assert.equal(r.result.reason,reason);
        assert.equal(r.result.entries.length,0);assert.equal(r.result.refusals.length,0);
    };
    try{
        const a=fixture('root');
        let r=simulated(a.root,(file,n,s)=>{if(file===a.root&&n>=2)bump(s);});
        assert.equal(r.result.status,'available');assert.equal(r.result.entries.length,2);
        assert.equal(r.reads.get(a.root),2);assert.equal(r.reads.get(a.flat),1);
        const b=fixture('grouped');
        r=simulated(b.root,(file,n,s)=>{if(file===b.dir&&n>=4)bump(s);});
        assert.equal(r.result.status,'available');assert.equal(r.result.entries.length,2);
        assert.equal(r.reads.get(b.dir),4);assert.equal(r.reads.get(b.root),2);
        const together=fixture('together');
        const second=path.join(together.root,'Unrelated folder');fs.mkdirSync(second);
        r=simulated(together.root,(file,n,s)=>{
            if((file===together.dir||file===second)&&n>=4)bump(s);
            if(file===together.root&&n>=2)bump(s);
        });
        assert.equal(r.result.status,'available');assert.equal(r.result.entries.length,2);
        assert.equal(r.reads.get(together.dir),4);assert.equal(r.reads.get(second),4);
        assert.equal(r.reads.get(together.root),2);
        console.log('R7F2 timestamp changes do not force a rescan: PASS');

        const c=fixture('unstable');
        r=simulated(c.root,(file,n,s)=>{if(file===c.root)bump(s,BigInt(n));});
        assert.equal(r.result.status,'available');assert.equal(r.reads.get(c.root),2);
        r=simulated(c.root,(file,n,s)=>{if(file===c.dir)bump(s,BigInt(n));});
        assert.equal(r.result.status,'available');assert.equal(r.reads.get(c.dir),4);
        // IDs are deliberately outside the safe integer range, as on Windows.
        for(const target of [c.root,c.dir]){
            r=simulated(c.root,(file,n,s)=>{if(file===target)s.ino=-(2n**60n)+(n===(target===c.root?2:4)?1n:0n);});
            refused(r,target===c.root?'recording_root_changed':'session_directory_changed');
            assert.equal(r.reads.get(target),target===c.root?2:4);
        }
        r=simulated(c.root,(file,n,s)=>{if(file===c.root){if(n>=2)bump(s);if(n>=2)s.mode^=1n;}});
        refused(r,'recording_root_changed');assert.equal(r.reads.get(c.root),2);
        console.log('R7F2 persistent timestamp variation, exact directory identity and mode change refusal: PASS');

        const d=fixture('telemetry');
        r=simulated(d.root,(file,n,s)=>{if(file===d.root&&n>=2)bump(s);if(file===d.file&&n>=2)bump(s);});
        assert.equal(r.result.status,'available');assert.equal(r.reads.get(d.file),1);
        const e=fixture('duplicate');
        r=simulated(e.root,(file,n,s)=>{
            if(file===e.root&&n===2){fs.writeFileSync(path.join(e.root,NAME+'.jsonl'),DATA);bump(s);}
        });
        assert.equal(r.result.status,'available');assert.equal(r.result.entries.length,1);
        assert.equal(r.result.refusals.filter(v=>v.reasons.includes('duplicate_telemetry_basename')).length,2);
        const f=fixture('removed');
        r=simulated(f.root,(file,n,s)=>{
            if(file===f.root&&n===2){fs.unlinkSync(f.flat);bump(s);}
        });
        refused(r,'recording_root_changed');
        const g=fixture('managed');
        const manifest={format:'StageS3-recording-session',version:1,sessionId:randomUUID(),
            createdUtc:'2026-12-02T00:00:00.000Z',telemetry:{filename:NAME+'.jsonl',bytes:Buffer.byteLength(DATA),
                sha256:createHash('sha256').update(DATA).digest('hex')}};
        const identityFile=path.join(g.dir,'session.json');
        fs.writeFileSync(identityFile,JSON.stringify(manifest));
        r=simulated(g.root,(file,n,s)=>{
            if(file===g.root&&n===2){
                const copy=path.join(g.root,'Duplicate identity');fs.mkdirSync(copy);
                fs.writeFileSync(path.join(copy,'session.json'),JSON.stringify(manifest));bump(s);
            }
        });
        assert.equal(r.result.status,'available');assert.equal(r.result.entries.length,1);
        assert.equal(r.result.refusals.filter(v=>v.reasons.includes('duplicate_session_id')).length,2);
        // A changed existing manifest must not become a different admitted
        // recording simply because the root requested a retry.
        r=simulated(g.root,(file,n,s)=>{
            if(file===g.root&&n===2){fs.writeFileSync(identityFile,JSON.stringify({...manifest,sessionId:randomUUID()}));fs.mkdirSync(path.join(g.root,'New folder'));bump(s);}
        });
        refused(r,'session_directory_changed');
        console.log('R7F2 changed or vanished observed evidence refusal, fresh basename and UUID duplicate detection: PASS');
        console.log('Stage S3-R7F2 session resolver NAS metadata retry: PASS (simulated metadata; hardware NONE)');
    }finally{native.lstatSync=original;fs.rmSync(base,{recursive:true,force:true});}
}
if(require.main===module){try{test();}catch(e){console.error('Stage S3-R7F2 FAILED:',e);process.exitCode=1;}}
