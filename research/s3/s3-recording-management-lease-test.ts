import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { acquireS3RecordingManagementLease, isS3ManagementFolderName,
    S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';

function test():void {
    for(const name of ['Saturday Night – Mix','東京 2026','Set 1.2','CONCERT','COM10'])
        assert.ok(isS3ManagementFolderName(name),name);
    for(const name of ['', '.', '..', ' a','a ','a.','a/b','a\\b','C:mix','a*','a?','a|','a"','a<','a>',
        'a\u0000','a\n','CON','con.txt','PRN','AUX','NUL','COM1','LPT9.txt','COM¹','LPT².log','CONIN$',
        'CONOUT$','CLOCK$','CON .txt','.S3-management.lock','StageS3-copy.JSONL','e\u0301','\uD800','a'.repeat(256),null])
        assert.equal(isS3ManagementFolderName(name),false,JSON.stringify(name));
    console.log('R7D1 Windows-safe folder names, Unicode and reserved namespace refusal: PASS');
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7d1-lease-'));
    const root=fs.realpathSync(temp),lock=path.join(root,S3_MANAGEMENT_LOCK_FILENAME);
    let quiet=true;
    const guard=()=>assert.ok(quiet,'owner_not_quiescent');
    const acquire=()=>acquireS3RecordingManagementLease(root,guard);
    try {
        const original=path.join(root,'StageS3-original.jsonl');fs.writeFileSync(original,'original evidence\n');
        quiet=false;assert.throws(acquire,/owner_not_quiescent/);assert.ok(!fs.existsSync(lock));quiet=true;
        assert.throws(()=>acquireS3RecordingManagementLease('relative',guard),/management_owner_required/);
        assert.throws(()=>acquireS3RecordingManagementLease(path.join(root,'missing'),guard));
        const lease=acquire();lease.verify();assert.ok(Object.isFrozen(lease));
        const bytes=fs.readFileSync(lock);assert.equal(JSON.parse(bytes.toString('utf8')).operationId,lease.operationId);
        assert.throws(acquire,/management_lock_exists_or_unresolved/);
        const competitor=spawnSync(process.execPath,[__filename,'--contender',root],{encoding:'utf8',timeout:30000,windowsHide:true});
        assert.equal(competitor.status,0,competitor.stderr||String(competitor.error));
        assert.deepEqual(fs.readFileSync(lock),bytes);
        lease.release(()=>{});assert.ok(!fs.existsSync(lock));assert.throws(lease.verify,/inactive/);
        assert.throws(()=>lease.release(()=>{}),/inactive/);
        const next=acquire();assert.notEqual(next.operationId,lease.operationId);next.release(()=>{});
        console.log('R7D1 cooperative owner guard, cross-process exclusion, exact ownership and explicit release: PASS');

        const unsettled=acquire();const pending=fs.readFileSync(lock);
        assert.throws(()=>unsettled.release(()=>{throw Error('operation_uncertain');}),/operation_uncertain/);
        assert.throws(unsettled.verify,/inactive/);assert.throws(acquire,/unresolved/);
        assert.deepEqual(fs.readFileSync(lock),pending);fs.unlinkSync(lock); // disposable fixture only
        const lost=acquire();const previous=fs.readFileSync(lock);quiet=false;
        assert.throws(lost.verify,/owner_not_quiescent/);quiet=true;
        assert.throws(()=>lost.release(()=>{}),/inactive/);assert.deepEqual(fs.readFileSync(lock),previous);
        fs.unlinkSync(lock);
        let calls=0;
        assert.throws(()=>acquireS3RecordingManagementLease(root,()=>{if(++calls===3)throw Error('owner_lost_after_create');}),/owner_lost_after_create/);
        assert.ok(fs.existsSync(lock));assert.throws(acquire,/unresolved/);fs.unlinkSync(lock);
        console.log('R7D1 uncertain settlement and lost lifecycle ownership preserve lock evidence: PASS');

        const changed=acquire();const edited=Buffer.from(fs.readFileSync(lock));edited[0]^=1;
        fs.writeFileSync(lock,edited);assert.throws(changed.verify);assert.throws(()=>changed.release(()=>{}),/inactive/);
        assert.deepEqual(fs.readFileSync(lock),edited);fs.unlinkSync(lock);
        const replaced=acquire();fs.renameSync(lock,lock+'.old');fs.writeFileSync(lock,'foreign lock');
        assert.throws(()=>replaced.release(()=>{}));assert.equal(fs.readFileSync(lock,'utf8'),'foreign lock');
        fs.unlinkSync(lock);fs.unlinkSync(lock+'.old');
        fs.writeFileSync(lock,'');assert.throws(acquire,/unresolved/);assert.equal(fs.statSync(lock).size,0);fs.unlinkSync(lock);
        fs.mkdirSync(lock);assert.throws(acquire,/unresolved/);fs.rmdirSync(lock);
        const alias=path.join(root,S3_MANAGEMENT_LOCK_FILENAME.toUpperCase());fs.writeFileSync(alias,'alias');
        assert.throws(acquire,/unresolved/);assert.equal(fs.readFileSync(alias,'utf8'),'alias');fs.unlinkSync(alias);
        const target=path.join(root,'target');fs.mkdirSync(target);
        const junction=path.join(root,'junction');fs.symlinkSync(target,junction,'junction');
        try{assert.throws(()=>acquireS3RecordingManagementLease(junction,guard),/management_root_unsafe/);}
        finally{fs.unlinkSync(junction);}
        assert.equal(fs.readFileSync(original,'utf8'),'original evidence\n');
        console.log('R7D1 modified, replaced, empty, directory and case-alias lock refusal; unsafe root refusal and original preservation: PASS');
        console.log('Stage S3-R7D1 recording management lease: PASS (hardware NONE)');
    }finally{fs.rmSync(temp,{recursive:true,force:true});}
}
if(require.main===module){
    try{
        if(process.argv[2]==='--contender'){
            assert.equal(process.argv.length,4);
            assert.throws(()=>acquireS3RecordingManagementLease(process.argv[3],()=>{}),/management_lock_exists_or_unresolved/);
        }else{assert.equal(process.argv.length,2);test();}
    }catch(error){console.error('Stage S3-R7D1 FAILED:',error);process.exitCode=1;}
}
