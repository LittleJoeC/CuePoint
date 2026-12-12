import * as assert from 'node:assert/strict';
import type { S3ManagementProgressSink } from './s3-management-progress';
import { managementStage } from './s3-management-progress';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { collectS3ArtworkRecoveryCandidates } from './s3-recording-artwork-recovery-candidates';
import type { S3ArtworkRecoveryCandidates, S3RecoveredArtworkCandidate } from './s3-recording-artwork-recovery-candidates';
import { readS3MultiLibraryRecordingArtwork, saveS3MultiLibraryRecordingArtwork, s3RecordingPngCandidateAccepted } from './s3-multi-library-recording-artwork-store';
import type { S3MultiLibraryArtworkReadResult, S3MultiLibraryArtworkInput } from './s3-multi-library-recording-artwork-store';
import { readS3RecoveredArtwork, serializeS3RecoveredArtworkOutput } from './s3-recording-recovered-artwork-store';
import { readS3MultiLibraryRecordingMetadata } from './s3-multi-library-recording-metadata-store';
import { loadS3LibrarySettings } from './s3-library-settings';
import { resolveS3RecordingSession } from './s3-recording-session-resolver';
import { captureS3RecordingManagementInventory, assertS3RecordingManagementInventoryCurrent } from './s3-recording-management-inventory';
import { telemetryIdentity } from './s3-recording-sync-contract';
import { inspectS3RecordingRepair } from './s3-recording-repair-assessment';
import { serializeS3MultiLibraryRecordingMetadata } from './s3-multi-library-recording-metadata';
import type { S3MultiLibraryRecordingBinding, S3RecordingLibraryInput, S3MultiLibraryRecordingMetadata } from './s3-multi-library-recording-metadata';
import { artworkTestImages, jpegCandidateAccepted } from './s3-library-artwork-image';
import type { S3RecordingRepairAssessment } from './s3-recording-repair-assessment';

import { encodeS3ArtworkOperationRecord, parseS3ArtworkPublicationPlan, isS3ArtworkOperationId } from './s3-recording-artwork-operation-contract';
import type { S3ArtworkPublicationPlan } from './s3-recording-artwork-operation-contract';
import type { S3ManagementInventory } from './s3-recording-management-inventory';
import { establishS3RecordingSessionIdentity } from './s3-recording-session-identity';
import type { S3RecordingSessionIdentity } from './s3-recording-session-identity';
import { acquireS3RecordingManagementLease,S3_MANAGEMENT_LOCK_FILENAME } from './s3-recording-management-lease';
import { stageS3PreparedArtworkOutput,publishS3StagedArtwork,assertS3ArtworkPublicationTree } from './s3-recording-artwork-publication-stage';
import { readS3VersionedManagementJournal,readS3VersionedArchivedManagementJournal } from './s3-recording-operation-journal';
import { finalizeS3PublishedArtwork,recoverS3InterruptedArtworkPublication } from './s3-recording-artwork-publication-archive';
import { inspectS3InterruptedArtworkPublication,captureS3InterruptedArtworkPublication } from './s3-recording-artwork-publication-recovery-inspection';
import { S3_MANAGEMENT_JOURNAL_DIRECTORY,S3_MANAGEMENT_HISTORY_DIRECTORY } from './s3-recording-management-journal';

// R7E2A: explicit, read-only worker-side preview. No mutation authority,
// image bytes, local filesystem paths, reusable grants or journal writes.
// A subsequent protected writer must reacquire candidates and compare the
// exact preview revision under the management lease; this is not that writer.
type Assessment=Extract<S3RecordingRepairAssessment,{status:'assessed'}>;
type OriginalStatus='missing'|'refused';
export type S3ArtworkRepairCandidateSummary=Readonly<{
    networkPath:string;sourceName:string;recordedRevision:string;recordedTrackId:number;
    localTrackId:number;localArtworkId:number;localDatabaseSha256:string;recordedDatabaseSha256:string;
    matchBasis:S3RecoveredArtworkCandidate['matchBasis'];timingMatched:boolean;
    origin:S3RecoveredArtworkCandidate['origin'];mimeType:S3RecoveredArtworkCandidate['mimeType'];
    imageSha256:string;imageBytes:number;originalStatus:OriginalStatus;
}>;
export type S3ArtworkRepairPreview=Readonly<{status:'refused';reason:string}>|Readonly<{
    status:'previewed';format:'StageS3-artwork-repair-preview';version:1;
    provenance:'RECOVERED_LOCAL_BACKUP_CANDIDATES_ONLY';mutationAuthorized:false;timingAuthorized:false;
    recordingFilename:string;folderName:string;sessionId:string|null;
    assessmentRevision:string;inventorySha256:string;inventoryRevision:string;
    metadataSha256:string;telemetrySha256:string;settingsRevision:string;
    observedTracks:number;capturedPreserved:number;candidateTracks:number;unavailableTracks:number;
    candidates:readonly S3ArtworkRepairCandidateSummary[];
    unavailable:readonly Readonly<{networkPath:string;reason:'no_admitted_local_candidate'}>[];
    libraries:readonly Readonly<{sourceName:string;status:'ready'|'refused'}>[];
    previewRevision:string;
}>;
const sha=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex');
const order=(a:string,b:string)=>a<b?-1:a>b?1:0;
const isHash=(s:string)=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const refuse=(reason:string):S3ArtworkRepairPreview=>Object.freeze({status:'refused',reason});
function cancelled(signal?:AbortSignal):void{assert.ok(!signal?.aborted,'artwork_preview_cancelled');}

// Reuse the captured artwork reader's exact path lookup. A validated captured
// image always wins, even when the local backup has a different candidate.
// The reader may return an available manifest with individual refused images;
// those are distinguished from missing images, never altered by this preview.
function summarize(result:S3ArtworkRecoveryCandidates,art:S3MultiLibraryArtworkReadResult){
    assert.ok(result.provenance==='RECOVERED_LOCAL_BACKUP_CANDIDATES_ONLY'&&!result.timingAuthorized&&
        isHash(result.metadataSha256)&&isHash(result.telemetrySha256)&&isHash(result.settingsRevision),'artwork_preview_invalid_acquisition');
    assert.ok(art.status==='available'||art.status==='missing','artwork_preview_original_refused');
    if(art.status==='available')assert.equal(art.metadataSha256,result.metadataSha256,'artwork_preview_metadata_binding_changed');
    assert.ok(Number.isSafeInteger(result.observedTracks)&&result.observedTracks>=0&&result.observedTracks<=512&&
        result.candidates.length+result.unavailable.length===result.observedTracks,'artwork_preview_observed_count_invalid');
    const seen=new Set<string>(),allCandidates:S3RecoveredArtworkCandidate[]=[];
    const candidates:S3ArtworkRepairCandidateSummary[]=[],unavailable:{networkPath:string;reason:'no_admitted_local_candidate'}[]=[];
    let capturedPreserved=0;
    const mark=(key:string)=>{assert.ok(typeof key==='string'&&key.length>0&&key.length<=8192&&!seen.has(key),'artwork_preview_duplicate_or_invalid_track');seen.add(key);};
    for(const c of result.candidates){
        mark(c.networkPath);
        assert.ok(Buffer.isBuffer(c.bytes)&&c.bytes.length>0&&isHash(c.sha256)&&sha(c.bytes)===c.sha256&&
            ((c.origin==='embedded'&&c.mimeType==='image/png'&&s3RecordingPngCandidateAccepted(c.bytes))||
            (c.origin==='external-local'&&c.mimeType==='image/jpeg'&&jpegCandidateAccepted(c.bytes))),'artwork_preview_image_changed');
        allCandidates.push(c);
        const original=art.status==='available'?art.lookup(c.networkPath):null;
        if(original){
            assert.ok(original.sourceName===c.sourceName&&original.revision===c.recordedRevision&&original.sdTrackId===c.recordedTrackId,'artwork_preview_track_binding_changed');
        }
        if(original?.status==='saved'){capturedPreserved++;continue;}
        candidates.push(Object.freeze({networkPath:c.networkPath,sourceName:c.sourceName,recordedRevision:c.recordedRevision,recordedTrackId:c.recordedTrackId,
            localTrackId:c.localTrackId,localArtworkId:c.localArtworkId,localDatabaseSha256:c.localDatabaseSha256,recordedDatabaseSha256:c.recordedDatabaseSha256,
            matchBasis:c.matchBasis,timingMatched:c.timingMatched,origin:c.origin,mimeType:c.mimeType,imageSha256:c.sha256,imageBytes:c.bytes.length,
            originalStatus:original?.status==='refused'?'refused':'missing'}));
    }
    for(const u of result.unavailable){
        mark(u.networkPath);
        if(art.status==='available'&&art.lookup(u.networkPath)?.status==='saved'){capturedPreserved++;continue;}
        // Raw acquisition errors can contain local paths. Keep those out of
        // the serialized preview; exact underlying reasons still enter its hash.
        unavailable.push(Object.freeze({networkPath:u.networkPath,reason:'no_admitted_local_candidate'}));
    }
    candidates.sort((a,b)=>order(a.networkPath,b.networkPath));unavailable.sort((a,b)=>order(a.networkPath,b.networkPath));
    const libraries=result.libraries.map(l=>Object.freeze({sourceName:l.sourceName,status:l.status})).sort((a,b)=>order(a.sourceName,b.sourceName));
    assert.equal(new Set(libraries.map(l=>l.sourceName)).size,libraries.length,'artwork_preview_library_conflict');
    assert.equal(capturedPreserved+candidates.length+unavailable.length,result.observedTracks);
    // Include the complete original association and database evidence in the
    // private digest, including candidates skipped because captured art wins.
    // Hash image bytes independently above; never serialize binary into IPC.
    const acquisitionSha256=sha(JSON.stringify([
        result.recordingFilename,result.metadataSha256,result.telemetrySha256,result.settingsRevision,result.observedTracks,
        allCandidates.sort((a,b)=>order(a.networkPath,b.networkPath)).map(({bytes,...c})=>({...c,imageBytes:bytes.length})),
        [...result.unavailable].sort((a,b)=>order(a.networkPath,b.networkPath)),
        [...result.libraries].sort((a,b)=>order(a.sourceName,b.sourceName))
    ]));
    return {capturedPreserved,candidates:Object.freeze(candidates),unavailable:Object.freeze(unavailable),libraries:Object.freeze(libraries),acquisitionSha256};
}

// Trusted internal caller passes a previously accepted assessment and the
// configured settings file. Revalidate actual recording/metadata and exact
// folder revision, not just the assessment's self-consistent checksum.
export function previewS3RecordingArtworkRepair(root:string,assessment:S3RecordingRepairAssessment,
    settingsFile:string,signal?:AbortSignal,progress?:S3ManagementProgressSink):S3ArtworkRepairPreview{
    return preview(root,assessment,settingsFile,collectS3ArtworkRecoveryCandidates,signal,undefined,progress);
}
// Only the private synthetic self-test substitutes the collector.
function preview(root:string,assessment:S3RecordingRepairAssessment,settingsFile:string,
    collect:typeof collectS3ArtworkRecoveryCandidates,signal?:AbortSignal,
    accept?:(preview:Previewed, acquired:S3ArtworkRecoveryCandidates, metadata:S3MultiLibraryRecordingMetadata,
        inventory:S3ManagementInventory, identity:S3RecordingSessionIdentity|null)=>void,progress?:S3ManagementProgressSink):S3ArtworkRepairPreview{
    if(signal?.aborted)return refuse('artwork_preview_cancelled');
    managementStage(progress,'verify_recording');
    try{
        assert.ok(path.isAbsolute(root)&&path.isAbsolute(settingsFile),'artwork_preview_absolute_paths_required');root=path.resolve(root);
        assert.ok(assessment.status==='assessed','artwork_preview_assessment_required');
        const a:Assessment=assessment;
        const {assessmentRevision,...report}=a;
        // Return a stable refusal without relying on Node's assertion message
        // formatting (which can append an actual/expected diff).
        if(sha(JSON.stringify([root,report]))!==assessmentRevision)return refuse('artwork_preview_assessment_revision_invalid');
        assert.ok(a.inventory&&a.folderName!==null&&a.scope!=='legacy_flat_unbound'&&a.findings.artwork==='review_local_candidates'&&
            !a.unresolvedCalibrationOperation,'artwork_preview_assessment_ineligible');
        const selector=a.sessionId===null?{name:a.recordingFilename}:{sessionId:a.sessionId};
        const admitted=resolveS3RecordingSession(root,selector);
        assert.ok(admitted.status==='available'&&admitted.session.name===a.recordingFilename&&admitted.session.folderName===a.folderName&&
            (admitted.session.identity?.sessionId??null)===a.sessionId,'artwork_preview_recording_changed');
        const file=admitted.session.fullPath,folder=path.join(root,a.folderName);
        const inv=captureS3RecordingManagementInventory(root,folder,signal);
        assert.deepEqual({contentSha256:inv.contentSha256,revision:inv.revision,totalBytes:inv.totalBytes,entryCount:inv.entries.length},a.inventory,'artwork_preview_inventory_changed');
        assert.ok(!inv.entries.some(e=>/^sync\.(?:replace\.lock|pending-.*\.tmp)$/i.test(e.path)),'artwork_preview_calibration_unresolved');
        const telemetry=telemetryIdentity(file);
        assert.deepEqual(telemetry,a.health.base.strictTelemetry.identity,'artwork_preview_telemetry_changed');
        const teleEntry=inv.entries.find(e=>e.path===a.recordingFilename);
        assert.ok(teleEntry?.kind==='file'&&teleEntry.sha256===telemetry.sha256&&teleEntry.bytes===telemetry.bytes,'artwork_preview_telemetry_inventory_changed');
        if(admitted.session.identity)assert.deepEqual(admitted.session.identity.telemetry,{filename:telemetry.filename,bytes:telemetry.bytes,sha256:telemetry.sha256});
        const meta=readS3MultiLibraryRecordingMetadata(file);
        assert.ok(meta.status==='available','artwork_preview_metadata_unavailable');
        const metaEntry=inv.entries.find(e=>e.path===a.recordingFilename.replace(/\.jsonl$/,'.metadata.json'));
        assert.ok(metaEntry?.kind==='file'&&metaEntry.sha256===meta.metadataSha256,'artwork_preview_metadata_inventory_changed');
        const recoveredName=a.recordingFilename.replace(/\.jsonl$/,'.recovered-artwork');
        assert.ok(!inv.entries.some(e=>e.path.split('/')[0].normalize('NFC').toLowerCase()===recoveredName.toLowerCase()),'artwork_preview_existing_recovery');
        assert.equal(readS3RecoveredArtwork(file).status,'missing','artwork_preview_existing_recovery');
        const original=readS3MultiLibraryRecordingArtwork(file);
        const coverage=a.findings.artworkCoverage;
        assert.ok(coverage&&coverage.recovered===0&&coverage.uncovered>0&&coverage.captured===original.savedTracks&&
            coverage.metadataTracks===meta.companion.libraries.reduce((n,l)=>n+l.tracks.length,0),'artwork_preview_coverage_changed');
        if(original.status==='available'){
            const entry=inv.entries.find(e=>e.path===a.recordingFilename.replace(/\.jsonl$/,'.artwork')+'/manifest.json');
            assert.ok(entry?.kind==='file'&&entry.sha256===original.manifestSha256,'artwork_preview_original_manifest_changed');
        }
        cancelled(signal);
        const acquired=collect(file,settingsFile,progress);
        managementStage(progress,'verify_artwork_candidates');
        assert.equal(acquired.recordingFilename,a.recordingFilename);assert.equal(acquired.metadataSha256,meta.metadataSha256);assert.equal(acquired.telemetrySha256,telemetry.sha256);
        const recorded=new Map(meta.companion.libraries.flatMap(l=>l.tracks.map(t=>[t.networkPath,{library:l,track:t}] as const)));
        for(const c of acquired.candidates){
            const row=recorded.get(c.networkPath);
            assert.ok(row&&row.library.sourceName===c.sourceName&&row.library.revision===c.recordedRevision&&
                row.library.imageSha256===c.recordedDatabaseSha256&&row.track.sdTrackId===c.recordedTrackId,
                'artwork_preview_recorded_track_binding_changed');
        }
        const plan=summarize(acquired,original);
        assert.ok(plan.candidates.length<=coverage.uncovered,'artwork_preview_coverage_inconsistent');
        const settings=loadS3LibrarySettings(settingsFile);
        assert.ok(settings.status==='ready'&&settings.revision===acquired.settingsRevision,'artwork_preview_settings_changed');
        assert.deepEqual(resolveS3RecordingSession(root,selector),admitted,'artwork_preview_recording_changed');
        assertS3RecordingManagementInventoryCurrent(root,folder,inv,signal);cancelled(signal);
        const output=Object.freeze({status:'previewed' as const,format:'StageS3-artwork-repair-preview' as const,version:1 as const,
            provenance:'RECOVERED_LOCAL_BACKUP_CANDIDATES_ONLY' as const,mutationAuthorized:false as const,timingAuthorized:false as const,
            recordingFilename:a.recordingFilename,folderName:a.folderName,sessionId:a.sessionId,assessmentRevision,inventorySha256:inv.contentSha256,inventoryRevision:inv.revision,
            metadataSha256:acquired.metadataSha256,telemetrySha256:acquired.telemetrySha256,settingsRevision:acquired.settingsRevision,
            observedTracks:acquired.observedTracks,capturedPreserved:plan.capturedPreserved,candidateTracks:plan.candidates.length,unavailableTracks:plan.unavailable.length,
            candidates:plan.candidates,unavailable:plan.unavailable,libraries:plan.libraries});
        const completed=Object.freeze({...output,previewRevision:sha(JSON.stringify([root,path.resolve(settingsFile),output,plan.acquisitionSha256]))});
        if(accept){
            accept(completed,acquired,meta.companion,inv,admitted.session.identity);
            assertS3RecordingManagementInventoryCurrent(root,folder,inv,signal);cancelled(signal);
            const current=loadS3LibrarySettings(settingsFile);
            assert.ok(current.status==='ready'&&current.revision===acquired.settingsRevision,'artwork_preview_settings_changed');
            assert.deepEqual(resolveS3RecordingSession(root,selector),admitted,'artwork_preview_recording_changed');
        }
        return completed;
    }catch(error){
        return refuse(signal?.aborted?'artwork_preview_cancelled':error instanceof Error&&/^artwork_preview_[a-z_]+$/.test(error.message)?error.message:'artwork_preview_evidence_unverified');
    }
}

// Private worker-side output: buffers never enter the browser preview or a
// reusable authorization. The future staging owner must rehash every file
// and independently verify originals and the journal before writing.
type Previewed=Extract<S3ArtworkRepairPreview,{status:'previewed'}>;
export type S3PreparedArtworkOutput=Readonly<{
    preview:Previewed; identity:S3RecordingSessionIdentity; inventory:S3ManagementInventory;
    plan:S3ArtworkPublicationPlan; planBytes:Buffer; files:ReadonlyMap<string,Buffer>;
}>;
export function prepareS3ArtworkPublicationOutput(root:string,assessment:S3RecordingRepairAssessment,
    accepted:Previewed,settingsFile:string,operationId:string,signal?:AbortSignal,progress?:S3ManagementProgressSink):S3PreparedArtworkOutput{
    return prepareOutput(root,assessment,accepted,settingsFile,operationId,collectS3ArtworkRecoveryCandidates,signal,progress);
}
function prepareOutput(root:string,assessment:S3RecordingRepairAssessment,accepted:Previewed,settingsFile:string,
    operationId:string,collect:typeof collectS3ArtworkRecoveryCandidates,signal?:AbortSignal,progress?:S3ManagementProgressSink):S3PreparedArtworkOutput{
    assert.ok(isS3ArtworkOperationId(operationId),'artwork_output_operation_id_invalid');
    assert.ok(assessment.status==='assessed'&&assessment.scope==='managed_inventory'&&assessment.sessionId!==null&&
        accepted?.status==='previewed'&&accepted.sessionId===assessment.sessionId&&accepted.candidateTracks>0,
        'artwork_output_managed_identity_and_candidates_required');
    const expected=structuredClone(accepted);
    const built:S3PreparedArtworkOutput[]=[];
    const report=preview(root,assessment,settingsFile,collect,signal,(fresh,acquired,metadata,inventory,identity)=>{
        assert.deepEqual(fresh,expected,'artwork_output_preview_changed');
        assert.ok(identity&&identity.sessionId===fresh.sessionId,'artwork_output_identity_changed');
        // Exclude captured-preserved rows from BOTH recovered manifest counts
        // and payload. Do not encode them as unavailable recovery attempts.
        const wanted=new Set(fresh.candidates.map(c=>c.networkPath));
        const missing=new Set(fresh.unavailable.map(c=>c.networkPath));
        const candidates=acquired.candidates.filter(c=>wanted.has(c.networkPath)).sort((a,b)=>order(a.networkPath,b.networkPath));
        const unavailable=acquired.unavailable.filter(c=>missing.has(c.networkPath)).sort((a,b)=>order(a.networkPath,b.networkPath));
        assert.equal(candidates.length,fresh.candidateTracks);assert.equal(unavailable.length,fresh.unavailableTracks);
        const manifestObservedTracks=candidates.length+unavailable.length;
        const output=serializeS3RecoveredArtworkOutput({...acquired,candidates,unavailable,observedTracks:manifestObservedTracks},metadata);
        const files=new Map<string,Buffer>([['manifest.json',Buffer.from(output.data)],
            ...[...output.images].sort(([a],[b])=>order(a,b)).map(([name,bytes]):[string,Buffer]=>[name,Buffer.from(bytes)])]);
        const value={format:'StageS3-artwork-publication-plan' as const,version:1 as const,operationId,
            observedTracks:fresh.observedTracks,capturedPreserved:fresh.capturedPreserved,candidateTracks:fresh.candidateTracks,
            unavailableTracks:fresh.unavailableTracks,manifestObservedTracks,
            entries:[...files].map(([name,bytes])=>({name,bytes:bytes.length,sha256:sha(bytes)}))};
        const planBytes=encodeS3ArtworkOperationRecord(value),plan=parseS3ArtworkPublicationPlan(planBytes,operationId);
        built.push(Object.freeze({preview:fresh,identity,inventory,plan,planBytes,files}));
    },progress);
    // preview() catches failures, including serializer or final-source checks.
    // Never return any partially prepared output after a refused report.
    assert.ok(report.status==='previewed'&&built.length===1,report.status==='refused'?report.reason:'artwork_output_unverified');
    return built[0];
}

async function selfTest():Promise<void>{
    const temporary=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'s3-r7e2a-'))),root=path.join(temporary,'Recordings');
    fs.mkdirSync(root);
    const filename='StageS3-2000-01-01T00-00-00-000Z-a00003.jsonl';
    const folder=path.join(root,filename.slice(0,-6)),recording=path.join(folder,filename),settingsFile=path.join(temporary,'studio-libraries.json');
    const base:S3MultiLibraryRecordingBinding={recordingFilename:filename,sourceSessionToken:17,deviceToken:randomUUID(),librarySessionId:randomUUID()};
    const inputs:S3RecordingLibraryInput[]=['A (SD)','B (SD)'].map(sourceName=>({
        handle:{scope:{kind:'remote',sourceName,deviceToken:base.deviceToken,sessionId:base.librarySessionId},
            revision:randomUUID(),informationUuid:randomUUID(),sha256:'a'.repeat(64),imageBytes:4096,timingAuthorized:false},
        entries:['One','Two'].map((title,i)=>({metadata:{sdTrackId:i+1,networkPath:`net://${base.deviceToken}/${sourceName}/Engine Library/Music/${title}.flac`,
            title,artist:'Fixture',album:null as null,performanceStatus:'missing' as const,hasTrackData:false,hasQuickCues:false,hasLoops:false,provenance:'SD_IMAGE_DISPLAY_ONLY' as const},pads:null as null}))
    }));
    const metadata=Buffer.from(serializeS3MultiLibraryRecordingMetadata(base,inputs)),metadataSha256=sha(metadata),metaName=filename.replace(/\.jsonl$/,'.metadata.json');
    const telemetry=Buffer.from([
        {kind:'recordingStarted',generation:1,sourceSessionToken:base.sourceSessionToken,format:'StageS1-compatible-telemetry',localElapsedNs:'0'},
        {kind:'connected',generation:1,deviceToken:base.deviceToken,bootstrapSnapshot:true,localElapsedNs:'0'},
        {kind:'bootstrapSnapshot',generation:1,sourceSessionToken:base.sourceSessionToken,sourceDeviceToken:base.deviceToken,bootstrapSnapshot:true,
            schema:'StageS3-F9C4A3-bootstrap-v1',localElapsedNs:'0',recordingMetadata:{version:2,status:'saved',filename:metaName,sha256:metadataSha256,
                bytes:metadata.length,reason:null,librarySessionId:base.librarySessionId}},
        {kind:'finished',generation:1,recordsBeforeFinish:3,localElapsedNs:'2000000000'}
    ].map(e=>JSON.stringify(e)).join('\n')+'\n');
    const image=artworkTestImages().jpegA;
    const candidate=(library:number,track:number):S3RecoveredArtworkCandidate=>{
        const {handle,entries}=inputs[library],m=entries[track].metadata;
        const sourceName=library===0?'A (SD)':'B (SD)';
        return {networkPath:m.networkPath,sourceName,recordedRevision:handle.revision,recordedTrackId:m.sdTrackId,matchBasis:'exact_recorded_path',
            localTrackId:m.sdTrackId,localArtworkId:1,association:{deviceToken:base.deviceToken,sourceName,remoteInformationUuid:handle.informationUuid!,
                localConfigurationId:randomUUID(),localInformationUuid:handle.informationUuid!,localDatabasePath:path.join(root,sourceName,'Engine Library','Database2','m.db')},
            localDatabaseSha256:handle.sha256,recordedDatabaseSha256:handle.sha256,timingMatched:false,origin:'external-local',mimeType:'image/jpeg',sha256:sha(image),bytes:Buffer.from(image)};
    };
    const a=candidate(0,0),b={...candidate(0,1),association:a.association},c=candidate(1,0),d=candidate(1,1);
    const original=(row:S3RecoveredArtworkCandidate):Pick<S3MultiLibraryArtworkInput,'networkPath'|'sourceName'|'revision'|'sdTrackId'>=>
        ({networkPath:row.networkPath,sourceName:row.sourceName,revision:row.recordedRevision,sdTrackId:row.recordedTrackId});
    try{
        fs.mkdirSync(folder);fs.writeFileSync(recording,telemetry);fs.writeFileSync(path.join(folder,metaName),metadata);
        fs.writeFileSync(settingsFile,JSON.stringify({version:1,localLibraries:[],associations:[]}));
        const settings=loadS3LibrarySettings(settingsFile);assert.ok(settings.status==='ready');
        const captured:S3MultiLibraryArtworkInput[]=[{...original(a),status:'ready',artworkId:1,mimeType:'image/jpeg',origin:'external-remote',bytes:image},
            {...original(b),status:'missing',reason:'fixture_missing'}, {...original(c),status:'refused',reason:'fixture_refused'}, {...original(d),status:'missing',reason:'fixture_missing'}];
        saveS3MultiLibraryRecordingArtwork(folder,{...base,metadataSha256},captured);
        const assessment=await inspectS3RecordingRepair(root,{name:filename});
        assert.ok(assessment.status==='assessed',assessment.status==='refused'?assessment.reason:undefined);
        assert.equal(assessment.findings.artwork,'review_local_candidates');
        const result:S3ArtworkRecoveryCandidates={provenance:'RECOVERED_LOCAL_BACKUP_CANDIDATES_ONLY',timingAuthorized:false,recordingFilename:filename,
            metadataSha256,telemetrySha256:sha(telemetry),settingsRevision:settings.revision,observedTracks:4,candidates:[a,b,c],
            unavailable:[{networkPath:d.networkPath,reason:'fixture unavailable '+settingsFile}],libraries:[{sourceName:'A (SD)',status:'ready',reason:null},{sourceName:'B (SD)',status:'ready',reason:null}]};
        const before=captureS3RecordingManagementInventory(root,folder);
        // Simulated acquisition only; all actual recording/metadata/artwork
        // reads and inventory binding are exercised by this fixture on Windows.
        const invalidRevision=(assessment.assessmentRevision[0]==='a'?'b':'a')+assessment.assessmentRevision.slice(1);
        let invalidAcquisitions=0;
        assert.deepEqual(preview(root,{...assessment,assessmentRevision:invalidRevision},settingsFile,()=>{
            invalidAcquisitions++;return result;
        }),{status:'refused',reason:'artwork_preview_assessment_revision_invalid'});
        assert.equal(invalidAcquisitions,0);
        assert.deepEqual(captureS3RecordingManagementInventory(root,folder),before);
        const check=(r=result)=>preview(root,assessment,settingsFile,()=>r);
        const first=check();assert.ok(first.status==='previewed',first.status==='refused'?first.reason:undefined);
        assert.equal(first.capturedPreserved,1);assert.equal(first.candidateTracks,2);assert.equal(first.unavailableTracks,1);
        assert.equal(first.candidates.find(x=>x.networkPath===b.networkPath)?.originalStatus,'missing');
        assert.equal(first.candidates.find(x=>x.networkPath===c.networkPath)?.originalStatus,'refused');
        assert.ok(!first.candidates.some(x=>x.networkPath===a.networkPath));
        assert.equal(first.mutationAuthorized,false);assert.equal(first.timingAuthorized,false);
        assert.ok(!JSON.stringify(first).includes(root)&&!JSON.stringify(first).includes('localDatabasePath'));
        assert.equal(check().status,'previewed');assert.deepEqual(check(),first);
        const reordered=check({...result,candidates:[c,b,a],libraries:[...result.libraries].reverse()});assert.deepEqual(reordered,first);
        const changedAssociation=check({...result,candidates:[a,{...b,association:{...b.association,localDatabasePath:b.association.localDatabasePath+'.changed'}},c]});
        assert.ok(changedAssociation.status==='previewed');assert.notEqual(changedAssociation.previewRevision,first.previewRevision);
        const wrongLibrary=check({...result,candidates:[a,b,{...c,recordedRevision:b.recordedRevision}]});assert.equal(wrongLibrary.status,'refused');
        const badBytes=check({...result,candidates:[a,b,{...c,bytes:Buffer.alloc(c.bytes.length)}]});assert.equal(badBytes.status,'refused');
        assert.equal(check({...result,candidates:[a,b,b]}).status,'refused');
        assert.equal(check({...result,settingsRevision:'f'.repeat(64)}).status,'refused');
        const zero=check({...result,candidates:[],unavailable:[a,b,c,d].map(x=>({networkPath:x.networkPath,reason:'not found'}))});
        assert.ok(zero.status==='previewed');assert.equal(zero.capturedPreserved,1);assert.equal(zero.candidateTracks,0);assert.equal(zero.unavailableTracks,3);
        assert.deepEqual(captureS3RecordingManagementInventory(root,folder),before);
        console.log('R7E2A exact scoped candidates, captured priority, unavailable counts, image hashes and stable private provenance binding: PASS');
        const abort=new AbortController();abort.abort();assert.equal(preview(root,assessment,settingsFile,()=>result,abort.signal).status,'refused');
        const note=path.join(folder,'fixture-note.txt');
        const changed=preview(root,assessment,settingsFile,()=>{fs.writeFileSync(note,'changed');return result;});assert.equal(changed.status,'previewed');
        assert.equal(check().status,'previewed');assert.equal(fs.readFileSync(note,'utf8'),'changed');
        assert.deepEqual(fs.readFileSync(recording),telemetry);assert.deepEqual(fs.readFileSync(path.join(folder,metaName)),metadata);
        assert.throws(()=>prepareOutput(root,assessment,first,settingsFile,randomUUID(),()=>result),/managed_identity/);
        fs.unlinkSync(note);
        const identity=establishS3RecordingSessionIdentity(root,recording,()=>{});
        const managed=await inspectS3RecordingRepair(root,{sessionId:identity.sessionId});
        assert.ok(managed.status==='assessed');
        const accepted=preview(root,managed,settingsFile,()=>result);assert.ok(accepted.status==='previewed');
        const id=randomUUID(),originalInventory=captureS3RecordingManagementInventory(root,folder);
        const plan=prepareOutput(root,managed,accepted,settingsFile,id,()=>result);
        assert.equal(plan.plan.observedTracks,4);assert.equal(plan.plan.capturedPreserved,1);
        assert.equal(plan.plan.manifestObservedTracks,3);assert.equal(plan.plan.candidateTracks,2);
        assert.equal(plan.plan.unavailableTracks,1);assert.equal(plan.files.size,3);
        const manifest=JSON.parse(plan.files.get('manifest.json')!.toString());
        assert.equal(manifest.version,1);assert.equal(manifest.timingAuthorized,false);assert.equal(manifest.observedTracks,3);
        assert.deepEqual(manifest.tracks.map((t:{networkPath:string})=>t.networkPath),[b.networkPath,c.networkPath].sort(order));
        assert.deepEqual(manifest.unavailable.map((t:{networkPath:string})=>t.networkPath),[d.networkPath]);
        for(const e of plan.plan.entries){const bytes=plan.files.get(e.name)!;assert.equal(bytes.length,e.bytes);assert.equal(sha(bytes),e.sha256);}
        const again=prepareOutput(root,managed,accepted,settingsFile,id,()=>({...result,candidates:[c,b,a]}));
        assert.deepEqual(again.planBytes,plan.planBytes);assert.deepEqual(again.files,plan.files);
        assert.throws(()=>prepareOutput(root,managed,accepted,settingsFile,id,()=>({...result,candidates:[a,b,{...c,bytes:Buffer.alloc(c.bytes.length)}]})));
        assert.throws(()=>prepareOutput(root,managed,{...accepted,previewRevision:'f'.repeat(64)},settingsFile,id,()=>result));
        assert.throws(()=>prepareOutput(root,managed,accepted,settingsFile,'../unsafe',()=>result));
        assert.deepEqual(captureS3RecordingManagementInventory(root,folder),originalInventory);
        console.log('R7E2B2A exact output bytes, V1 manifest coverage, managed identity, deterministic plan and stale evidence refusal: PASS');
        const recoveredFolder=recording.replace(/\.jsonl$/,'.recovered-artwork');
        assert.ok(!fs.existsSync(recoveredFolder));
        // Even an incomplete existing recovery must remain untouched.
        fs.mkdirSync(recoveredFolder);fs.writeFileSync(path.join(recoveredFolder,'pending.bin'),'previous recovery evidence');
        const existing=await inspectS3RecordingRepair(root,{name:filename});
        assert.equal(preview(root,existing,settingsFile,()=>{throw Error('collector must not run');}).status,'refused');
        assert.equal(fs.readFileSync(path.join(recoveredFolder,'pending.bin'),'utf8'),'previous recovery evidence');
        console.log('R7E2A changed inventory, stale assessment, cancellation and original/partial recovery evidence preservation: PASS');
        // Fixture-only reset of the deliberately incomplete prior recovery.
        fs.rmSync(recoveredFolder,{recursive:true});
        assert.equal(inspectS3InterruptedArtworkPublication(root).status,'idle');
        const priorHistory=path.join(folder,S3_MANAGEMENT_HISTORY_DIRECTORY,randomUUID());
        fs.mkdirSync(priorHistory,{recursive:true});fs.writeFileSync(path.join(priorHistory,'fixture.txt'),'prior history evidence');
        const exerciseStage=async(interrupt:boolean,publication?:'success'|'collision'|'revoked'|'changed'|'archive_revoked'|'cleanup_revoked'|'archive_changed'|'foreign_journal'|'archive_collision'|'archive_corruption')=>{
            const fresh=await inspectS3RecordingRepair(root,{sessionId:identity.sessionId});assert.ok(fresh.status==='assessed');
            const selected=preview(root,fresh,settingsFile,()=>result);assert.ok(selected.status==='previewed');
            let stagePath='',archivePath='',tempPath='',corruptedArchive=false,reconciled=false,previousOwnerExcluded=false;
            const rootBefore=fs.readdirSync(root).sort();
            const lease=acquireS3RecordingManagementLease(root,()=>{
                assert.ok(!previousOwnerExcluded,'fixture_previous_owner_excluded');
                if(interrupt&&stagePath&&fs.existsSync(stagePath)&&fs.readdirSync(stagePath).length>0)throw Error('fixture_authorization_revoked');
                if(publication==='revoked'&&fs.existsSync(recoveredFolder))throw Error('fixture_publication_revoked');
                if(publication==='archive_revoked'&&archivePath&&fs.existsSync(path.join(archivePath,'plan.json')))throw Error('fixture_archive_revoked');
                if(publication==='cleanup_revoked'&&archivePath&&fs.existsSync(path.join(archivePath,'settlement.json'))&&tempPath&&!fs.existsSync(path.join(tempPath,'settlement.json')))throw Error('fixture_cleanup_revoked');
                if(publication==='archive_corruption'&&archivePath&&!corruptedArchive&&fs.existsSync(path.join(archivePath,'settlement.json'))){
                    corruptedArchive=true;fs.writeFileSync(path.join(archivePath,'plan.json'),'foreign evidence');
                }
            });
            stagePath=path.join(folder,'.s3-artwork-stage-'+lease.operationId);
            archivePath=path.join(folder,S3_MANAGEMENT_HISTORY_DIRECTORY,lease.operationId);
            tempPath=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY,lease.operationId);
            const output=prepareOutput(root,fresh,selected,settingsFile,lease.operationId,()=>result);
            const corrupt=new Map(output.files);corrupt.set('manifest.json',Buffer.alloc(output.files.get('manifest.json')!.length));
            assert.throws(()=>stageS3PreparedArtworkOutput(root,lease,{...output,files:corrupt},settingsFile),/output_bytes_changed/);
            assert.ok(!fs.existsSync(stagePath)&&!fs.existsSync(path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY)));
            const journal=()=>readS3VersionedManagementJournal(root,lease.operationId);
            const inspect=()=>inspectS3InterruptedArtworkPublication(root);
            const classified=(outcome:'not_attempted'|'not_published'|'completed',phase:'prepared'|'staged'|'attempted'|'settled'|'archived',location:'absent'|'stage'|'destination')=>{
                const before=captureS3RecordingManagementInventory(root,folder);
                const report=inspect();assert.ok(report.status==='classified',report.status==='unresolved'?report.reason:report.status);
                assert.equal(report.operationId,lease.operationId);assert.equal(report.sessionId,identity.sessionId);
                assert.equal(report.outcome,outcome);assert.equal(report.phase,phase);assert.equal(report.outputLocation,location);
                const captured=captureS3InterruptedArtworkPublication(root);assert.deepEqual(captured.inspection,report);assert.deepEqual(captured.inventory,before);
                assert.deepEqual(captureS3RecordingManagementInventory(root,folder),before);
                return report;
            };
            // Disposable synthetic ownership transition only: the original
            // synchronous fixture call has returned and will never be resumed.
            // Production recovery must use the independently approved gate.
            const reconcile=(outcome:'completed'|'not_attempted',phase:'prepared'|'attempted'|'settled'|'archived')=>{
                const location=outcome==='completed'?'destination':'absent';
                const accepted=classified(outcome,phase,location);
                const original=captureS3RecordingManagementInventory(root,folder);
                assert.throws(()=>recoverS3InterruptedArtworkPublication(root,accepted,()=>{throw Error('fixture_recovery_not_authorized');}),/fixture_recovery_not_authorized/);
                assert.throws(()=>recoverS3InterruptedArtworkPublication(root,{...accepted,inspectionRevision:'f'.repeat(64)},()=>{}),/inspection_changed/);
                assert.deepEqual(captureS3RecordingManagementInventory(root,folder),original);
                assert.deepEqual(inspect(),accepted);
                previousOwnerExcluded=true;
                const guard=()=>assert.ok(previousOwnerExcluded,'fixture_previous_owner_not_excluded');
                // The already-published operation can be recovered even if
                // the original configured library settings are unavailable.
                const offline=settingsFile+'.recovery-offline';fs.renameSync(settingsFile,offline);
                try{
                    let current=accepted;
                    if(phase==='attempted'){
                        assert.throws(()=>recoverS3InterruptedArtworkPublication(root,current,()=>{
                            guard();if(fs.existsSync(path.join(archivePath,'plan.json')))throw Error('fixture_recovery_revoked');
                        }),/fixture_recovery_revoked/);
                        assert.ok(fs.existsSync(path.join(root,S3_MANAGEMENT_LOCK_FILENAME)));
                        current=classified(outcome,'settled',location);
                    }
                    const done=recoverS3InterruptedArtworkPublication(root,current,guard);
                    assert.equal(done.outcome,outcome);assert.equal(done.sessionId,identity.sessionId);
                    const archived=readS3VersionedArchivedManagementJournal(folder,lease.operationId);
                    assert.ok(archived.status==='available'&&archived.version===2);assert.equal(archived.journal.contentSha256,done.historySha256);
                    assert.equal(archived.journal.settlement?.outcome,outcome);
                    assert.deepEqual(fs.readdirSync(root).sort(),rootBefore);
                    assert.equal(inspect().status,'idle');assert.ok(!fs.existsSync(stagePath));
                    assert.equal(fs.existsSync(recoveredFolder),outcome==='completed');
                    assert.throws(()=>recoverS3InterruptedArtworkPublication(root,current,guard));
                    assert.equal(fs.readFileSync(path.join(priorHistory,'fixture.txt'),'utf8'),'prior history evidence');
                    reconciled=true;
                }finally{fs.renameSync(offline,settingsFile);}
            };
            assert.equal(inspect().status,'unresolved'); // lock without durable intent

            if(interrupt){
                assert.throws(()=>stageS3PreparedArtworkOutput(root,lease,output,settingsFile),/fixture_authorization_revoked/);
                const retained=journal();assert.ok(retained.status==='available'&&retained.version===2&&retained.journal.status==='prepared');
                assert.ok(fs.existsSync(stagePath)&&fs.readdirSync(stagePath).length>0);
                assert.ok(!fs.existsSync(path.join(stagePath,'manifest.json')));
                assert.equal(inspect().status,'unresolved'); // partial stage, no cleanup
            }else{
                const staged=stageS3PreparedArtworkOutput(root,lease,output,settingsFile);
                assert.equal(staged.journal.status,'staged');assert.equal(staged.journal.attempt,null);assert.equal(staged.journal.settlement,null);
                const reopened=journal();assert.ok(reopened.status==='available'&&reopened.version===2);assert.equal(reopened.revision,staged.revision);
                for(const [name,bytes] of output.files)assert.deepEqual(fs.readFileSync(path.join(stagePath,name)),bytes);
                assert.deepEqual(captureS3RecordingManagementInventory(root,folder),staged.stagedInventory);
                assert.throws(()=>stageS3PreparedArtworkOutput(root,lease,output,settingsFile));
                assertS3ArtworkPublicationTree(staged.stagedInventory,staged.journal,'stage');
                const stagedReport=classified('not_attempted','staged','stage');
                assert.throws(()=>recoverS3InterruptedArtworkPublication(root,stagedReport,()=>{}),/stage_disposition_required/);
                assert.deepEqual(inspect(),stagedReport);
                // Test-only phase reconstruction. Production never removes a
                // staged marker or stage to infer an earlier phase.
                if(!publication){
                    const marker=path.join(tempPath,'staged.json');
                    fs.unlinkSync(marker);classified('not_attempted','prepared','stage');
                    fs.rmSync(stagePath,{recursive:true});classified('not_attempted','prepared','absent');
                    reconcile('not_attempted','prepared');
                }

                if(publication==='collision'){
                    fs.mkdirSync(recoveredFolder);fs.writeFileSync(path.join(recoveredFolder,'foreign.txt'),'must survive');
                    assert.throws(()=>publishS3StagedArtwork(root,lease,staged,settingsFile),/destination_exists/);
                    assert.equal(fs.readFileSync(path.join(recoveredFolder,'foreign.txt'),'utf8'),'must survive');
                }else if(publication==='changed'){
                    fs.writeFileSync(path.join(stagePath,'unexpected.txt'),'must survive');
                    assert.throws(()=>publishS3StagedArtwork(root,lease,staged,settingsFile),/staged_inventory_changed/);
                    assert.equal(fs.readFileSync(path.join(stagePath,'unexpected.txt'),'utf8'),'must survive');
                }else if(publication==='revoked'){
                    assert.throws(()=>publishS3StagedArtwork(root,lease,staged,settingsFile),/fixture_publication_revoked/);
                    const retained=journal();assert.ok(retained.status==='available'&&retained.version===2&&retained.journal.status==='attempted');
                    assert.ok(!fs.existsSync(stagePath));assert.ok(fs.existsSync(recoveredFolder));
                    assert.throws(()=>publishS3StagedArtwork(root,lease,staged,settingsFile));
                    const before=classified('completed','attempted','destination');
                    // No library settings or backup acquisition is needed to
                    // classify an already-published, exact output.
                    const offlineSettings=settingsFile+'.offline';fs.renameSync(settingsFile,offlineSettings);
                    try{assert.deepEqual(classified('completed','attempted','destination'),before);}
                    finally{fs.renameSync(offlineSettings,settingsFile);}
                    const originalHistory=path.join(priorHistory,'fixture.txt');fs.writeFileSync(originalHistory,'changed');
                    classified('completed','attempted','destination');fs.writeFileSync(originalHistory,'prior history evidence');
                    fs.mkdirSync(stagePath);assert.equal(inspect().status,'unresolved');fs.rmdirSync(stagePath);

                    // Disposable fixture moves the same directory back to
                    // model a failed publication without replaying a real operation.
                    fs.renameSync(recoveredFolder,stagePath);const unmoved=classified('not_published','attempted','stage');
                    assert.notEqual(before.inspectionRevision,unmoved.inspectionRevision);
                    fs.renameSync(stagePath,recoveredFolder);classified('completed','attempted','destination');
                    reconcile('completed','attempted');
                }else if(publication==='success'||publication==='archive_revoked'||publication==='cleanup_revoked'||publication==='archive_changed'||publication==='foreign_journal'||publication==='archive_collision'||publication==='archive_corruption'){
                    const published=publishS3StagedArtwork(root,lease,staged,settingsFile);
                    assert.equal(published.journal.status,'settled');assert.equal(published.journal.settlement?.outcome,'completed');
                    assert.ok(!fs.existsSync(stagePath));assert.ok(fs.existsSync(recoveredFolder));
                    const verified=journal();assert.ok(verified.status==='available'&&verified.version===2);assert.equal(verified.revision,published.revision);
                    assert.deepEqual(captureS3RecordingManagementInventory(root,folder),published.publishedInventory);
                    for(const [name,bytes] of output.files)assert.deepEqual(fs.readFileSync(path.join(recoveredFolder,name)),bytes);
                    const read=readS3RecoveredArtwork(recording);assert.equal(read.status,'available');assert.equal(read.savedTracks,2);
                    assert.equal(read.observedTracks,3);assert.equal(read.lookup(a.networkPath),null);assert.equal(read.timingAuthorized,false);
                    classified('completed','settled','destination');
                    assert.throws(()=>publishS3StagedArtwork(root,lease,staged,settingsFile));
                    if(publication==='archive_revoked'){
                        assert.throws(()=>finalizeS3PublishedArtwork(root,lease,published),/fixture_archive_revoked/);
                        assert.ok(fs.existsSync(path.join(archivePath,'plan.json')));
                        assert.equal(readS3VersionedArchivedManagementJournal(folder,lease.operationId).status,'refused');
                        assert.equal(fs.readdirSync(tempPath).length,5);
                        classified('completed','settled','destination');
                        reconcile('completed','settled');
                    }else if(publication==='cleanup_revoked'){
                        assert.throws(()=>finalizeS3PublishedArtwork(root,lease,published),/fixture_cleanup_revoked/);
                        const archived=readS3VersionedArchivedManagementJournal(folder,lease.operationId);
                        assert.ok(archived.status==='available'&&archived.version===2);assert.deepEqual(archived.journal,published.journal);
                        assert.ok(fs.existsSync(path.join(tempPath,'intent.json'))&&!fs.existsSync(path.join(tempPath,'settlement.json')));
                        classified('completed','archived','destination');
                        // Test-only cleanup interruption after all root journal
                        // records are gone; the lock is deliberately retained.
                        fs.rmSync(path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),{recursive:true});
                        classified('completed','archived','destination');
                        fs.mkdirSync(path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY)); // empty-parent interruption fixture
                        reconcile('completed','archived');

                    }else if(publication==='archive_changed'){
                        const unknown=path.join(recoveredFolder,'unexpected.txt');fs.writeFileSync(unknown,'preserve');
                        assert.throws(()=>finalizeS3PublishedArtwork(root,lease,published),/published_inventory_changed/);
                        assert.equal(fs.readFileSync(unknown,'utf8'),'preserve');assert.ok(!fs.existsSync(archivePath));
                        assert.equal(fs.readdirSync(tempPath).length,5);
                    }else if(publication==='foreign_journal'){
                        const foreign=path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY,randomUUID());fs.mkdirSync(foreign);fs.writeFileSync(path.join(foreign,'foreign.txt'),'preserve');
                        assert.throws(()=>finalizeS3PublishedArtwork(root,lease,published),/other_operation_present/);
                        assert.equal(fs.readFileSync(path.join(foreign,'foreign.txt'),'utf8'),'preserve');assert.equal(fs.readdirSync(tempPath).length,5);
                    }else if(publication==='archive_collision'){
                        fs.mkdirSync(archivePath);fs.writeFileSync(path.join(archivePath,'foreign.txt'),'preserve');
                        assert.throws(()=>finalizeS3PublishedArtwork(root,lease,published),/published_inventory_changed/);
                        assert.equal(fs.readFileSync(path.join(archivePath,'foreign.txt'),'utf8'),'preserve');assert.equal(fs.readdirSync(tempPath).length,5);
                    }else if(publication==='archive_corruption'){
                        assert.throws(()=>finalizeS3PublishedArtwork(root,lease,published));assert.ok(corruptedArchive);
                        assert.equal(fs.readFileSync(path.join(archivePath,'plan.json'),'utf8'),'foreign evidence');
                        assert.equal(readS3VersionedArchivedManagementJournal(folder,lease.operationId).status,'refused');assert.equal(fs.readdirSync(tempPath).length,5);
                    }else{
                        const temporaryRecords=new Map(fs.readdirSync(tempPath).map(n=>[n,fs.readFileSync(path.join(tempPath,n))]));
                        const done=finalizeS3PublishedArtwork(root,lease,published);
                        assert.equal(done.historySha256,published.journal.contentSha256);assert.equal(done.sessionId,identity.sessionId);
                        assert.equal(fs.readFileSync(path.join(priorHistory,'fixture.txt'),'utf8'),'prior history evidence');
                        assert.equal(done.candidateTracks,2);assert.equal(done.manifestSha256,published.journal.intent.manifestSha256);
                        const archived=readS3VersionedArchivedManagementJournal(folder,lease.operationId);
                        assert.ok(archived.status==='available'&&archived.version===2);assert.deepEqual(archived.journal,published.journal);
                        for(const [name,bytes] of temporaryRecords)assert.deepEqual(fs.readFileSync(path.join(archivePath,name)),bytes);
                        assert.deepEqual(fs.readdirSync(root).sort(),rootBefore);assert.deepEqual(rootBefore,[path.basename(folder)]);
                        assert.ok(!fs.existsSync(stagePath));assert.equal(readS3RecoveredArtwork(recording).status,'available');
                        const portable=path.join(temporary,'Portable copy');fs.cpSync(folder,portable,{recursive:true});
                        const portableHistory=readS3VersionedArchivedManagementJournal(portable,lease.operationId);
                        assert.ok(portableHistory.status==='available'&&portableHistory.version===2);assert.equal(portableHistory.journal.contentSha256,done.historySha256);
                        assert.equal(readS3RecoveredArtwork(path.join(portable,filename)).status,'available');
                        assert.throws(()=>finalizeS3PublishedArtwork(root,lease,published),/lease_inactive/);
                        assert.equal(inspect().status,'idle');
                        fs.mkdirSync(stagePath);assert.equal(inspect().status,'unresolved');fs.rmdirSync(stagePath);
                        assert.equal(inspect().status,'idle');
                    }
                }else if(process.platform!=='win32'&&!reconciled){
                    assert.throws(()=>publishS3StagedArtwork(root,lease,staged,settingsFile),/requires_windows/);
                }
                if(publication==='collision'||publication==='changed'){
                    const retained=journal();assert.ok(retained.status==='available'&&retained.version===2&&retained.journal.status==='staged');
                    assert.ok(fs.existsSync(stagePath));
                }
            }
            if(publication==='collision'||publication==='changed'||publication==='archive_changed'||publication==='foreign_journal'||publication==='archive_collision'||publication==='archive_corruption')assert.equal(inspect().status,'unresolved');
            const cancelled=new AbortController();cancelled.abort();assert.equal(inspectS3InterruptedArtworkPublication(root,cancelled.signal).status,'unresolved');
            assert.equal(fs.existsSync(path.join(root,S3_MANAGEMENT_LOCK_FILENAME)),publication!=='success'&&!reconciled);
            if(!publication)assert.ok(!fs.existsSync(recoveredFolder));
            assert.deepEqual(fs.readFileSync(recording),telemetry);assert.deepEqual(fs.readFileSync(path.join(folder,metaName)),metadata);
            // Disposable test fixture only. The production staging function
            // deliberately cannot release or clean an unsettled operation.
            fs.rmSync(stagePath,{recursive:true,force:true});
            if(publication!=='success')fs.rmSync(recoveredFolder,{recursive:true,force:true});
            if(publication!=='success'&&!reconciled){fs.rmSync(path.join(root,S3_MANAGEMENT_JOURNAL_DIRECTORY),{recursive:true});fs.unlinkSync(path.join(root,S3_MANAGEMENT_LOCK_FILENAME));}
            // Preserve successful portable history until the overall fixture cleanup.
            if(publication!=='success')fs.rmSync(archivePath,{recursive:true,force:true});
        };
        await exerciseStage(false);await exerciseStage(true);
        console.log('R7E2B2B verified durable intent, exact staged output, refusal before writes, authorization-loss evidence retention and no publication: PASS');
        if(process.platform==='win32'){
            for(const mode of ['collision','changed','revoked','archive_revoked','cleanup_revoked','archive_changed','foreign_journal','archive_collision','archive_corruption','success'] as const)await exerciseStage(false,mode);
            console.log('R7E2B3A native create-only publication, collision, changed stage, interrupted attempt, exact settlement and retained root evidence: PASS (hardware NONE)');
            console.log('R7E2B3B portable history, archive/cleanup interruption, foreign evidence refusal, changed publication refusal and clean recording root: PASS (hardware NONE)');
        }else console.log('R7E2B3A native Windows publication: NOT RUN (unsupported platform)');
        console.log('R7E2B4B1 authorized no-output and completed recovery, stale/denied refusal, retained evidence and clean root: PASS (hardware NONE; Windows publication cases when supported)');
        console.log('R7E2B4A read-only operation classification, phase/output binding, ambiguous and partial evidence refusal: PASS (hardware NONE)');
        console.log('Stage S3-R7E2A artwork repair preview: PASS (hardware NONE; simulated local candidate acquisition)');
    }finally{fs.rmSync(temporary,{recursive:true,force:true});}
}
if(require.main===module){
    if(process.argv.length!==2){console.error('Artwork repair preview requires a trusted dashboard assessment; no standalone recording arguments.');process.exitCode=1;}
    else void selfTest().catch(error=>{console.error('Stage S3-R7E2A FAILED:',error);process.exitCode=1;});
}
