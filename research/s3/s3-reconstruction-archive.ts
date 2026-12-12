import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isS3ManagementFolderName } from './s3-recording-management-lease';
import { scanS3RecordingSessions,resolveS3RecordingSession } from './s3-recording-session-resolver';
import type { S3ResolvedRecordingSession } from './s3-recording-session-resolver';
import { readS3RecordingSessionIdentity } from './s3-recording-session-identity';
import { scanS3Reconstructions } from './s3-reconstruction-catalog';
import { telemetryIdentity } from './s3-recording-sync-contract';
import type { S3RecordingSync } from './s3-recording-sync-contract';
import { s3RecoveryDirectoryStamp as directory,s3RecoveryNames as names,s3RecoveryExactName as exact } from './s3-recording-management-recovery-inspection';
import type { S3V4RecordingBinding } from './s3-recording-reconstruction-operation-contract';

export const S3_SOURCE_ARCHIVE_NAME='Archive';
const ROOT_LIMIT=32768,CHILD_LIMIT=4096;
const key=(s:string)=>s.normalize('NFC').toLowerCase();
const archivePath=(root:string)=>path.join(root,S3_SOURCE_ARCHIVE_NAME);
const safeFolder=(s:string)=>isS3ManagementFolderName(s)&&key(s)!=='archive';
export type S3ArchivedRecording=Readonly<{folderName:string;name:string;bytes:number;sessionId:string|null}>;
export type S3ArchivedRecordingListing=Readonly<{status:'available';entries:readonly S3ArchivedRecording[]}>|
    Readonly<{status:'refused';reason:string}>;

// Only the exact reserved directory can be an archive. The existing active
// resolver is deliberately not changed to hide a folder merely by name.
// A conflicting ordinary recording/reconstruction claim remains visible to
// its established reader, and this operation refuses to repurpose the folder.
function inspectArchive(root:string):Readonly<{directory:string;entries:readonly S3ResolvedRecordingSession[]}>|null{
    assert.ok(path.isAbsolute(root));root=path.resolve(root);const ri=directory(root);
    if(!exact(names(root,ROOT_LIMIT),S3_SOURCE_ARCHIVE_NAME))return null;
    const folder=archivePath(root),ai=directory(folder),members=names(folder,ROOT_LIMIT);
    const folded=new Set<string>();
    for(const member of members){
        assert.ok(safeFolder(member)&&!folded.has(key(member)),'archive_unsafe_or_conflicting_entry');folded.add(key(member));
        // No flat telemetry, session.json, reconstruction.json, files, links,
        // aliases or unrelated directories are admitted as archive members.
        const child=path.join(folder,member);directory(child);
        assert.ok(!names(child,CHILD_LIMIT).some(n=>key(n)==='reconstruction.json'),'archive_reconstruction_claim');
    }
    const active=scanS3RecordingSessions(root);assert.equal(active.status,'available','archive_active_catalog_unavailable');
    assert.ok(!active.entries.some(e=>e.folderName!==null&&key(e.folderName)==='archive')&&
        !active.refusals.some(e=>e.folderName!==null&&key(e.folderName)==='archive'),'archive_existing_recording_claim');
    const catalog=scanS3RecordingSessions(folder);assert.equal(catalog.status,'available','archive_catalog_unavailable');
    assert.equal(catalog.refusals.length,0,'archive_conflicting_recording_claim');
    assert.ok(catalog.entries.every(e=>e.folderName!==null&&safeFolder(e.folderName)&&e.layout!=='legacy_flat'),'archive_grouped_recording_required');
    assert.deepEqual(catalog.entries.map(e=>e.folderName).sort(),members,'archive_incompatible_contents');
    assert.deepEqual(names(folder,ROOT_LIMIT),members,'archive_membership_changed');
    assert.equal(directory(folder),ai,'archive_directory_changed');assert.equal(directory(root),ri,'archive_root_changed');
    return Object.freeze({directory:folder,entries:catalog.entries});
}
export function listS3ArchivedRecordings(root:string):S3ArchivedRecordingListing{
    try{const archive=inspectArchive(root);
        return Object.freeze({status:'available',entries:Object.freeze((archive?.entries??[]).map(e=>Object.freeze({folderName:e.folderName!,name:e.name,bytes:e.bytes,sessionId:e.identity?.sessionId??null})))});
    }catch(error){return Object.freeze({status:'refused',reason:String(error)});}
}
// Worker-only; the caller has already admitted the publication, established
// intent and verified the reconstruction at its final location.
export function ensureS3SourceArchive(root:string,assertHeld:()=>void):string{
    assertHeld();let archive=inspectArchive(root);
    if(!archive){const ri=directory(root);assertHeld();assert.ok(!exact(names(root,ROOT_LIMIT),S3_SOURCE_ARCHIVE_NAME),'archive_destination_exists');
        fs.mkdirSync(archivePath(root));assert.equal(directory(root),ri,'archive_root_changed');archive=inspectArchive(root);}
    assert.ok(archive,'archive_unavailable');assertHeld();return archive.directory;
}
function fileStamp(file:string):string{
    const s=fs.lstatSync(file,{bigint:true});
    assert.ok(s.isFile()&&!s.isSymbolicLink()&&s.nlink<=1n&&path.relative(file,fs.realpathSync(file))==='','archive_unsafe_file');
    return [s.dev,s.ino,s.mode,s.nlink,s.size].join(':');
}
export type S3BoundArchiveRecording=Readonly<{binding:S3V4RecordingBinding;verifyAt:(parent:string)=>void}>;
// The original hash is verified once per operation; subsequent checks use
// exact recording/manifest bindings and signed file/directory identities.
// No automatic identity establishment for eligible legacy grouped recordings.
export function bindS3ArchiveRecording(parent:string,session:S3ResolvedRecordingSession,expected?:S3RecordingSync['telemetry']):S3BoundArchiveRecording{
    assert.ok(path.isAbsolute(parent));parent=path.resolve(parent);directory(parent);
    const folderName=session.folderName,folder=folderName===null?parent:path.join(parent,folderName);
    assert.ok(folderName===null||safeFolder(folderName),'archive_unsafe_folder_name');
    if(folderName!==null)assert.ok(exact(names(parent,ROOT_LIMIT),folderName),'archive_source_missing');
    const file=path.join(folder,session.name);assert.equal(file,session.fullPath,'archive_source_path_changed');
    const di=directory(folder),stamp=fileStamp(file),telemetry=telemetryIdentity(file);
    if(expected)assert.deepEqual(telemetry,expected,'archive_source_telemetry_changed');
    assert.equal(telemetry.filename,session.name);assert.equal(telemetry.bytes,session.bytes);
    if(session.identity)assert.deepEqual(session.identity.telemetry,{filename:telemetry.filename,bytes:telemetry.bytes,sha256:telemetry.sha256},'archive_source_identity_changed');
    const binding:S3V4RecordingBinding=Object.freeze({folderName,directoryIdentity:di,telemetryFilename:session.name,
        telemetryBytes:telemetry.bytes,telemetrySha256:telemetry.sha256,sessionId:session.identity?.sessionId??null});
    const verifyAt=(base:string)=>{
        directory(base);const current=folderName===null?base:path.join(base,folderName);
        if(folderName!==null)assert.ok(exact(names(base,ROOT_LIMIT),folderName),'archive_source_missing');
        assert.equal(directory(current),di,'archive_source_directory_changed');
        assert.ok(exact(names(current,folderName===null?ROOT_LIMIT:CHILD_LIMIT),session.name),'archive_source_telemetry_missing');
        assert.equal(fileStamp(path.join(current,session.name)),stamp,'archive_source_file_changed');
        if(folderName!==null){const identity=readS3RecordingSessionIdentity(current);
            if(session.identity){assert.ok(identity.status==='available','archive_source_identity_missing');assert.deepEqual(identity.identity,session.identity,'archive_source_identity_changed');}
            else assert.equal(identity.status,'missing','archive_legacy_identity_changed');}
    };
    verifyAt(parent);return Object.freeze({binding,verifyAt});
}
function assertUnclaimed(parent:string,binding:S3V4RecordingBinding):void{
    assert.ok(binding.folderName!==null,'archive_grouped_recording_required');
    assert.ok(!names(parent,ROOT_LIMIT).some(n=>key(n)===key(binding.folderName!)),'archive_destination_exists');
    const active=scanS3RecordingSessions(parent);assert.equal(active.status,'available','archive_target_catalog_unavailable');
    assert.ok(!active.entries.some(e=>key(e.name)===key(binding.telemetryFilename))&&
        !active.refusals.some(e=>e.names.some(n=>key(n)===key(binding.telemetryFilename))),'archive_duplicate_telemetry_basename');
    if(binding.sessionId!==null){const id=binding.sessionId;
        assert.ok(!active.entries.some(e=>e.identity?.sessionId===id)&&!active.refusals.some(e=>e.sessionId===id),'archive_duplicate_session_identity');
        const recon=scanS3Reconstructions(parent);
        assert.ok(!recon.entries.some(e=>e.reconstructionId===id)&&!recon.refusals.some(e=>e.reconstructionId===id),'archive_duplicate_session_identity');}
}
export function assertS3ArchiveMoveAdmission(root:string,bound:S3BoundArchiveRecording,direction:'archive'|'restore'):Readonly<{sourceParent:string;destinationParent:string}>{
    const archive=inspectArchive(root);assert.ok(archive,'archive_unavailable');const b=bound.binding;
    assert.ok(b.folderName!==null,'archive_grouped_recording_required');
    const sourceParent=direction==='archive'?root:archive.directory,destinationParent=direction==='archive'?archive.directory:root;
    bound.verifyAt(sourceParent);
    const current=resolveS3RecordingSession(sourceParent,{name:b.telemetryFilename});
    assert.ok(current.status==='available'&&current.session.folderName===b.folderName&&
        (current.session.identity?.sessionId??null)===b.sessionId,'archive_source_catalog_conflict');
    assertUnclaimed(destinationParent,b);return Object.freeze({sourceParent,destinationParent});
}
export function selectS3ArchivedRecording(root:string,folderName:string):S3ResolvedRecordingSession{
    assert.ok(safeFolder(folderName),'archive_unsafe_folder_name');const archive=inspectArchive(root);
    const entry=archive?.entries.find(e=>e.folderName===folderName);assert.ok(entry,'archive_source_not_found');return entry;
}

// Native moves preserve every original descendant, including unrelated audio
// and portable Repair History. Check bounded membership and physical object
// identities before and after, without hashing entire audio/recording trees.
// This is the approved personal single-user policy, not a distributed lock.
function tree(folder:string):readonly string[]{
    const rows:string[]=[];
    const visit=(file:string,relative:string,depth:number)=>{
        assert.ok(rows.length<ROOT_LIMIT&&depth<=32,'archive_tree_limit');
        const s=fs.lstatSync(file,{bigint:true});
        assert.ok(!s.isSymbolicLink()&&path.relative(file,fs.realpathSync(file))==='','archive_unsafe_tree_entry');
        if(s.isDirectory()){
            const di=directory(file),children=names(file,ROOT_LIMIT),seen=new Set<string>();
            rows.push(JSON.stringify([relative,'directory',di]));
            for(const name of children){const k=key(name);assert.ok(!seen.has(k),'archive_tree_name_conflict');seen.add(k);
                // Preserve existing files, but never move a recording with
                // an unresolved calibration/artwork mutation hidden inside.
                if(depth===0)assert.ok(!/^sync\.(?:replace\.lock|pending-.*\.tmp)$/i.test(name)&&!/^\.s3-artwork-stage-/i.test(name),'archive_source_operation_pending');
                visit(path.join(file,name),relative?relative+'/'+name:name,depth+1);}
            assert.deepEqual(names(file,ROOT_LIMIT),children,'archive_tree_changed');assert.equal(directory(file),di,'archive_tree_changed');
        }else{const stamp=fileStamp(file);rows.push(JSON.stringify([relative,'file',stamp]));assert.equal(fileStamp(file),stamp,'archive_tree_changed');}
    };
    visit(folder,'',0);return Object.freeze(rows);
}
export function bindS3ArchiveTree(folder:string):Readonly<{verifyAt:(location:string)=>void}>{
    const original=tree(folder);return Object.freeze({verifyAt:(location:string)=>assert.deepEqual(tree(location),original,'archive_original_tree_changed')});
}
