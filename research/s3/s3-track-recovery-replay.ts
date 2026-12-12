import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { StageS3TrackRecoveryDetector, scanS3TrackRecovery } from './s3-track-recovery-detector';
import type { S3TrackRecoveryScan } from './s3-track-recovery-detector';
import type { S3StreamingReplayObservation, S3StreamingReplaySummary } from './s3-streaming-replay-reader';
import { admitS3TrackRecoveryCompanion, createS3TrackRecoveryValidationContext,
    s3TrackRecoveryCompanionFilename, S3_TRACK_RECOVERY_MAX_BYTES } from './s3-track-recovery-companion';
import type { S3TrackRecoveryAcceptedRevision, S3TrackRecoveryCorrection, S3TrackRecoveryRecordingIdentity } from './s3-track-recovery-companion';
import { s3RecoveryNames, s3RecoveryExactName, readS3RecoveryEvidenceFile } from './s3-recording-management-recovery-inspection';

// Optional, read-only load-time admission. Never trust a persisted correction
// until the original bytes have been scanned and the complete revision admitted.
export const S3_RECOVERED_TRACK_PROVENANCE = 'track_recovery_display_only';
export type S3ReplayTrackRecovery = Readonly<{
    status:'ready'|'unavailable'; reason:string|null;
    scan:S3TrackRecoveryScan|null; accepted:S3TrackRecoveryAcceptedRevision|null;
}>;
export function unavailableS3ReplayTrackRecovery(reason:string,scan:S3TrackRecoveryScan|null=null):S3ReplayTrackRecovery {
    return Object.freeze({status:'unavailable',reason,scan,accepted:null});
}
function companionFile(file:string):string {
    return path.join(path.dirname(file),s3TrackRecoveryCompanionFilename(path.basename(file)));
}
function readCompanion(file:string){
    const dest=companionFile(file),dir=path.dirname(dest),name=path.basename(dest);
    return s3RecoveryExactName(s3RecoveryNames(dir,32768),name)?readS3RecoveryEvidenceFile(dest,S3_TRACK_RECOVERY_MAX_BYTES):null;
}
export class S3ReplayTrackRecoveryScan {
    private detector:StageS3TrackRecoveryDetector|null=new StageS3TrackRecoveryDetector();
    observe(row:S3StreamingReplayObservation):void {
        // Optional detection failures cannot poison ordinary index admission.
        try{this.detector?.observe(row);}catch{this.detector=null;}
    }
    finish(file:string,sessionId:string|null,summary:S3StreamingReplaySummary):S3ReplayTrackRecovery {
        let scan:S3TrackRecoveryScan|null=null;
        try{
            assert.ok(this.detector,'track_recovery_detection_failed');
            scan=this.detector.finish(summary);
            const c=createS3TrackRecoveryValidationContext(path.basename(file),sessionId,scan);
            const before=readCompanion(file);
            const accepted=before?admitS3TrackRecoveryCompanion(before.bytes,c):null;
            assert.deepEqual(readCompanion(file),before,'track_recovery_revision_changed');
            return Object.freeze({status:'ready',reason:null,scan:c.scan,accepted});
        }catch(error){return unavailableS3ReplayTrackRecovery(String(error),scan);}
        finally{this.detector=null;}
    }
}
// Explicit admission check, not a detector rescan or a dashboard polling task.
export function assertS3ReplayTrackRecoveryCurrent(file:string,report:S3ReplayTrackRecovery):void {
    if(report.status!=='ready')return;
    const current=readCompanion(file);
    if(!report.accepted){assert.equal(current,null,'track_recovery_revision_changed');return;}
    assert.ok(current,'track_recovery_revision_changed');
    assert.equal(createHash('sha256').update(current.bytes).digest('hex'),report.accepted.sha256,'track_recovery_revision_changed');
}
export function activeS3ReplayCorrections(report:S3ReplayTrackRecovery):Map<number,S3TrackRecoveryCorrection[]> {
    const map=new Map<number,S3TrackRecoveryCorrection[]>();
    for(const f of report.accepted?.companion.corrections??[]){
        if(!f.active)continue;
        assert.ok(f.effective,'track_recovery_anchor_missing');
        const list=map.get(f.effective.order)??[];
        assert.ok(!list.some(x=>x.deck===f.deck),'track_recovery_duplicate_anchor');
        list.push(f);map.set(f.effective.order,list);
    }
    return map;
}
// Publication allowlist: copy only admitted companion bytes, never an invalid
// sidecar, arbitrary path, staging file or dependency on the original folder.
// The destination's actual copied telemetry is independently indexed on open.
export function copyS3AdmittedTrackRecoveryCompanion(source:string,target:string,identity:S3TrackRecoveryRecordingIdentity):
    Readonly<{sha256:string|null;warning:string|null}> {
    let before:ReturnType<typeof readCompanion>;
    let admitted:S3TrackRecoveryAcceptedRevision;
    try{
        before=readCompanion(source);if(!before)return {sha256:null,warning:null};
        const c=createS3TrackRecoveryValidationContext(path.basename(source),identity.sessionId,scanS3TrackRecovery(source));
        assert.deepEqual(c.recordingIdentity,identity,'track_recovery_publication_source_changed');
        admitted=admitS3TrackRecoveryCompanion(before.bytes,c);
        assert.deepEqual(readCompanion(source),before,'track_recovery_publication_revision_changed');
    }catch(error){return {sha256:null,warning:String(error)};}
    assert.equal(path.basename(target),identity.filename,'track_recovery_publication_filename_changed');
    const destination=companionFile(target);
    fs.writeFileSync(destination,before.bytes,{flag:'wx',mode:0o600});
    const copied=readCompanion(target);
    assert.ok(copied&&copied.bytes.equals(before.bytes),'track_recovery_publication_copy_changed');
    assert.deepEqual(readCompanion(source),before,'track_recovery_publication_revision_changed');
    return {sha256:admitted.sha256,warning:null};
}
