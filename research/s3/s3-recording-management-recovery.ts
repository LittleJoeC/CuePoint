import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { adoptS3RecordingManagementLease } from './s3-recording-management-lease';
import { captureS3InterruptedManagementRecovery } from './s3-recording-management-recovery-inspection';
import type { S3ManagementRecoveryInspection } from './s3-recording-management-recovery-inspection';
import { createS3RecordingManagementRecoveryArchiveGuard } from './s3-recording-management-inventory';
import { readS3ManagementJournal, settleS3RenameJournal, archiveS3SettledManagementJournal,
    readS3ArchivedManagementJournal, cleanupS3ArchivedManagementJournal,
    S3_MANAGEMENT_JOURNAL_DIRECTORY } from './s3-recording-management-journal';
import { resolveS3RecordingSession } from './s3-recording-session-resolver';

type Classified=Extract<S3ManagementRecoveryInspection,{status:'classified'}>;
export type S3ManagementRecoveryResult=Readonly<{operationId:string;sessionId:string;folderName:string;
    outcome:Classified['outcome'];historySha256:string}>;
const key=(s:string)=>s.normalize('NFC').toLowerCase();
function names(dir:string):string[]{
    const st=fs.lstatSync(dir,{bigint:true});
    assert.ok(st.isDirectory()&&!st.isSymbolicLink()&&path.relative(dir,fs.realpathSync(dir))==='','recovery_unsafe_directory');
    const d=fs.opendirSync(dir),out:string[]=[];
    try{for(let e=d.readSync();e!==null;e=d.readSync()){assert.ok(out.length<32768,'recovery_entry_limit');out.push(e.name);}}
    finally{d.closeSync();}return out;
}
function exact(all:readonly string[],name:string):boolean{
    const matches=all.filter(n=>key(n)===key(name));
    assert.ok(matches.length===0||(matches.length===1&&matches[0]===name),'recovery_name_conflict');return matches.length===1;
}
const activeRoots=new Set<string>();
// Worker-side continuation only. The trusted caller must already hold an
// EXCLUSIVE cross-process lifecycle admission barrier, prove the previous
// owner and its workers are inactive, and exclude every competing recovery
// until this function returns. A callback checking an idle flag is NOT that
// proof. R7D4 must establish that barrier before exposing this operation.
// No rename, rollback, lock rewriting or automatic retry is performed here.
export function recoverS3InterruptedManagementOperation(root:string,accepted:Classified,
    assertExclusiveRecovery:()=>void,signal?:AbortSignal):S3ManagementRecoveryResult {
    assert.ok(path.isAbsolute(root)&&accepted?.status==='classified'&&typeof assertExclusiveRecovery==='function','recovery_owner_required');
    root=path.resolve(root);const rootKey=process.platform==='win32'?key(root):root;
    assert.ok(!activeRoots.has(rootKey),'recovery_already_active');activeRoots.add(rootKey);
    try {
        const guard=()=>{assertExclusiveRecovery();assert.ok(!signal?.aborted,'recovery_cancelled');};
        guard();const captured=captureS3InterruptedManagementRecovery(root,signal);
        assert.deepEqual(captured.inspection,accepted,'recovery_inspection_changed');guard();
        const {inspection:report,evidence,inventory}=captured;
        const lease=adoptS3RecordingManagementLease(root,report.operationId,report.lockRevision,guard);
        const folder=path.join(root,report.folderName),other=report.outcome==='completed'?evidence.intent.sourceFolder:evidence.intent.destinationFolder;
        const originalGuard=createS3RecordingManagementRecoveryArchiveGuard(root,folder,inventory,report.operationId,signal);
        const proof=()=>{
            lease.verify();const all=names(root);
            assert.ok(exact(all,report.folderName)&&!exact(all,other),'recovery_location_changed');
            if(exact(all,S3_MANAGEMENT_JOURNAL_DIRECTORY)){
                assert.ok(names(path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY)).every(n=>n===report.operationId),'recovery_other_journal_present');
            }
            const admitted=resolveS3RecordingSession(root,{sessionId:report.sessionId});
            assert.ok(admitted.status==='available'&&admitted.session.layout==='managed'&&admitted.session.folderName===report.folderName,'recovery_identity_conflict');
            assert.deepEqual(admitted.session.identity,evidence.intent.identity,'recovery_identity_changed');
            originalGuard();lease.verify();
        };
        proof();let archived;
        if(report.phase==='archived'){
            const current=readS3ArchivedManagementJournal(folder,report.operationId);
            assert.ok(current.status==='settled'&&current.evidence?.revision===evidence.revision,'recovery_archive_changed');
            archived=current.evidence;
        }else{
            const current=readS3ManagementJournal(root,report.operationId);
            assert.ok(current.evidence?.revision===evidence.revision,'recovery_journal_changed');
            const settled=report.phase==='settled'?current.evidence:
                settleS3RenameJournal(root,lease,evidence.revision,report.outcome,proof);
            assert.ok(settled&&settled.settlement?.outcome===report.outcome,'recovery_settlement_changed');
            archived=archiveS3SettledManagementJournal(root,lease,settled.revision,proof);
            assert.equal(archived.contentSha256,settled.contentSha256,'recovery_archive_changed');
        }
        assert.ok(archived&&archived.settlement?.outcome===report.outcome,'recovery_archive_changed');
        const historySha256=archived.contentSha256;
        cleanupS3ArchivedManagementJournal(root,lease,report.folderName,historySha256,proof);
        lease.release(()=>{
            proof();const reopened=readS3ArchivedManagementJournal(folder,report.operationId);
            assert.ok(reopened.status==='settled'&&reopened.evidence?.contentSha256===historySha256,'recovery_archive_changed');
            assert.ok(!exact(names(root),S3_MANAGEMENT_JOURNAL_DIRECTORY),'recovery_cleanup_unresolved');
        });
        return Object.freeze({operationId:report.operationId,sessionId:report.sessionId,folderName:report.folderName,outcome:report.outcome,historySha256});
    }finally{activeRoots.delete(rootKey);}
}
