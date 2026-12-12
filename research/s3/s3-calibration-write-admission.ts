import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';

// R7E3B: use the same unresolved-operation names as repair assessment and
// recording management. Do not follow, remove or infer the age of evidence.
// This is a write-boundary check, not a new lock or cross-process ownership
// protocol. The existing lifecycle and exclusive replacement lock still apply.
export function assertS3CalibrationWriteClear(directory:string,ownedNames:readonly string[]=[]):void{
    const stamp=()=>{
        const s=fs.lstatSync(directory,{bigint:true});
        assert.ok(s.isDirectory()&&!s.isSymbolicLink(),'sync_calibration_directory_unsafe');
        return [s.dev,s.ino,s.mode].join(':');
    };
    const before=stamp(),remaining=new Set(ownedNames);
    assert.equal(remaining.size,ownedNames.length,'sync_calibration_owned_names_invalid');
    const d=fs.opendirSync(directory);let count=0;
    try{
        for(let entry=d.readSync();entry!==null;entry=d.readSync()){
            assert.ok(++count<=32768,'sync_calibration_entry_limit');
            const key=entry.name.normalize('NFC').toLowerCase();
            if(!/^sync\.(?:replace\.lock|pending-.*\.tmp)$/.test(key))continue;
            // Only exact names belonging to the current replacement may be
            // exempted. A case variant or another pending file is a refusal.
            assert.ok(remaining.delete(entry.name),'sync_unresolved_calibration_operation');
        }
    }finally{d.closeSync();}
    assert.equal(remaining.size,0,'sync_calibration_owned_evidence_missing');
    assert.equal(stamp(),before,'sync_calibration_directory_changed');
}
