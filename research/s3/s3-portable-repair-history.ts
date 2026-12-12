import * as path from 'node:path';
import * as assert from 'node:assert/strict';
import { S3_MANAGEMENT_HISTORY_DIRECTORY } from './s3-recording-management-journal';
import { readS3VersionedArchivedManagementJournal } from './s3-recording-operation-journal';
import { s3RecoveryDirectoryStamp as directory,s3RecoveryNames as names,s3RecoveryExactName as exact } from './s3-recording-management-recovery-inspection';
import { resolveS3RecordingSession } from './s3-recording-session-resolver';
import type { S3RecordingRepairAssessment } from './s3-recording-repair-assessment';

// Display only. The existing V1/V2/V3 archive readers are the only authority
// for canonical journal bytes, hash chains and portable identity binding.
// No recovery admission, new persistent records, or filesystem writes.
type Entry=Readonly<{status:'verified'|'unverified'|'retained';operationId:string;kind:string;outcome:string|null;recordedUtc:string|null;detail:string}>;
export type S3PortableRepairHistory=Readonly<{status:'available'|'partial'|'refused'|'not_applicable';reason:string|null;entries:readonly Entry[]}>;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const LIMIT=128;
function result(status:S3PortableRepairHistory['status'],reason:string|null,entries:readonly Entry[]=[]):S3PortableRepairHistory {
    return Object.freeze({status,reason,entries:Object.freeze(entries.map(row=>Object.freeze(row)))});
}
function unverified(operationId:string,detail:string):Entry {
    return {status:'unverified',operationId,kind:'operation',outcome:null,recordedUtc:null,detail};
}
// Only called for a trusted admitted recording directory, never a renderer path.
export function readS3PortableRepairHistory(folder:string):S3PortableRepairHistory {
    try{
        assert.ok(path.isAbsolute(folder),'history_absolute_directory_required');
        const before=directory(folder),children=names(folder,32768);
        if(!exact(children,S3_MANAGEMENT_HISTORY_DIRECTORY))return result('available',null);
        const history=path.join(folder,S3_MANAGEMENT_HISTORY_DIRECTORY),stamp=directory(history),all=names(history,LIMIT);
        const entries:Entry[]=[];let partial=false;
        for(const id of all){
            if(!UUID.test(id))continue;
            const r=readS3VersionedArchivedManagementJournal(folder,id);
            if(r.status!=='available'){
                entries.push(unverified(id,'Archive not admitted by the version-aware journal reader. Preserve the evidence.'));partial=true;continue;
            }
            if(r.version===1){
                const {intent,settlement}=r.journal.evidence;
                assert.ok(r.journal.status==='settled'&&settlement,'history_unsettled_archive');
                entries.push({status:'verified',operationId:id,kind:'rename',outcome:settlement.outcome,recordedUtc:settlement.recordedUtc,
                    detail:intent.sourceFolder+' → '+intent.destinationFolder});
            }else if(r.version===2){
                const {intent,settlement,plan}=r.journal;
                assert.ok(r.journal.status==='settled'&&settlement,'history_unsettled_archive');
                entries.push({status:'verified',operationId:id,kind:'artwork_publication',outcome:settlement.outcome,recordedUtc:settlement.recordedUtc,
                    detail:intent.folderName+' · '+plan.candidateTracks+' reviewed artwork candidates · '+plan.capturedPreserved+' captured preserved'});
            }else{
                const {intent,settlement}=r.journal;
                assert.ok(r.journal.status==='settled'&&settlement,'history_unsettled_archive');
                entries.push({status:'verified',operationId:id,kind:'identity_establishment',outcome:settlement.outcome,recordedUtc:settlement.recordedUtc,
                    detail:intent.folderName+' · '+(settlement.establishedSessionId?'Established '+settlement.establishedSessionId:'Proposed '+intent.proposedIdentity.sessionId+' (not established)')});
            }
        }
        // Retained unpublished artwork is separate evidence, not a second
        // completed operation and not a playable artwork publication.
        for(const name of all){
            if(UUID.test(name))continue;
            const suffix='-unpublished-artwork',id=name.endsWith(suffix)?name.slice(0,-suffix.length):'';
            if(UUID.test(id)){
                const row=entries.find(e=>e.operationId===id&&e.status==='verified'&&e.kind==='artwork_publication'&&e.outcome!=='completed');
                try{
                    assert.ok(row,'history_retained_operation_unverified');directory(path.join(history,name));
                    entries.push({status:'retained',operationId:id,kind:'unpublished_artwork',outcome:null,recordedUtc:row.recordedUtc,
                        detail:'Retained output directory present; its artwork contents are not verified by this history view.'});
                }catch{partial=true;entries.push(unverified(id,'Retained artwork evidence not admitted. Preserve it.'));}
            }else partial=true;
        }
        assert.equal(directory(folder),before,'history_recording_directory_changed');
        assert.equal(directory(history),stamp,'history_directory_changed');
        assert.deepEqual(names(history,LIMIT),all,'history_entries_changed');
        entries.sort((a,b)=>(b.recordedUtc??'').localeCompare(a.recordedUtc??'')||a.operationId.localeCompare(b.operationId)||a.status.localeCompare(b.status));
        return result(partial?'partial':'available',partial?'Some archive entries or retained evidence could not be verified.':null,entries);
    }catch{return result('refused','Repair History is unsafe, changed, unreadable or exceeds the inspection limit. Preserve existing evidence.');}
}
// This summary is deliberately outside the assessment revision. It is never
// supplied to a writer, and never replaces the accepted assessment evidence.
export function inspectS3PortableRepairHistory(root:string,report:S3RecordingRepairAssessment):S3PortableRepairHistory {
    if(report.status!=='assessed')return result('refused','Recording inspection not admitted.');
    if(report.folderName===null)return result('not_applicable',null);
    try{
        const selector={name:report.recordingFilename},before=resolveS3RecordingSession(root,selector);
        assert.ok(before.status==='available'&&before.session.folderName===report.folderName&&
            (before.session.identity?.sessionId??null)===report.sessionId,'history_selection_changed');
        const value=readS3PortableRepairHistory(path.dirname(before.session.fullPath));
        assert.deepEqual(resolveS3RecordingSession(root,selector),before,'history_selection_changed');
        return value;
    }catch{return result('refused','Selected recording changed; inspect again.');}
}
