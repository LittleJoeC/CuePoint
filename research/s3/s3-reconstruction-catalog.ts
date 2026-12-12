import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isS3ManagementFolderName } from './s3-recording-management-lease';
import { scanS3RecordingSessions } from './s3-recording-session-resolver';
import { readS3RecordingReconstruction, reconstructionDirectoryStamp, S3_RECONSTRUCTION_FILENAME } from './s3-recording-reconstruction-contract';
import type { S3RecordingReconstructionV1 } from './s3-recording-reconstruction-contract';

export type S3ReconstructionCatalogEntry=Readonly<{kind:'reconstruction';name:string;reconstructionId:string;directory:string;bytes:number}>;
export type S3ReconstructionCatalog=Readonly<{entries:readonly S3ReconstructionCatalogEntry[];refusals:readonly Readonly<{folderName:string;reason:string;reconstructionId?:string}>[]}>;
const key=(s:string)=>s.normalize('NFC').toLowerCase();
const missing=(e:unknown)=>(e as NodeJS.ErrnoException)?.code==='ENOENT';
// Lightweight discovery: no source hashes or decoder work. The existing
// recording resolver remains authoritative for single-session admission.
// A staged tree is never a visible reconstruction or a source recording.
export function scanS3Reconstructions(root:string):S3ReconstructionCatalog{
    assert.ok(path.isAbsolute(root));root=path.resolve(root);
    const before=reconstructionDirectoryStamp(root),singles=scanS3RecordingSessions(root);
    assert.equal(singles.status,'available',singles.reason??'reconstruction_root_unavailable');
    const singleIds=new Set([...singles.entries.map(s=>s.identity?.sessionId),...singles.refusals.map(s=>s.sessionId)]);
    const singleFolders=new Set([...singles.entries.map(s=>s.folderName),...singles.refusals.map(s=>s.folderName)].filter((s):s is string=>typeof s==='string').map(key));
    const candidates:S3ReconstructionCatalogEntry[]=[],refusals:{folderName:string;reason:string;reconstructionId?:string}[]=[];
    const names=new Set<string>(),duplicates=new Set<string>();let count=0;
    const d=fs.opendirSync(root);
    try{for(let e=d.readSync();e!==null;e=d.readSync()){
        assert.ok(++count<=32768,'reconstruction_root_entry_limit');
        const normalized=key(e.name);if(names.has(normalized))duplicates.add(normalized);names.add(normalized);
        if(!e.isDirectory()||/^\.s3-/i.test(e.name))continue;
        const directory=path.join(root,e.name),file=path.join(directory,S3_RECONSTRUCTION_FILENAME);
        try{fs.lstatSync(file);}catch(error){if(missing(error))continue;throw error;}
        try{
            assert.ok(isS3ManagementFolderName(e.name),'reconstruction_invalid_folder_name');
            const loaded=readS3RecordingReconstruction(directory),m=loaded.manifest;
            loaded.verify();
            candidates.push(Object.freeze({kind:'reconstruction',name:e.name,reconstructionId:m.reconstructionId,directory,bytes:m.segments.reduce((n,s)=>n+s.telemetry.bytes,0)}));
        }catch(error){refusals.push({folderName:e.name,reason:String(error)});}
    }}finally{d.closeSync();}
    assert.equal(reconstructionDirectoryStamp(root),before,'reconstruction_root_changed');
    const ids=new Map<string,number>();for(const e of candidates)ids.set(e.reconstructionId,(ids.get(e.reconstructionId)??0)+1);
    const entries=candidates.filter(e=>{
        const conflict=duplicates.has(key(e.name))||singleFolders.has(key(e.name))||singleIds.has(e.reconstructionId)||(ids.get(e.reconstructionId)??0)>1;
        if(conflict)refusals.push({folderName:e.name,reason:'reconstruction_catalog_conflict',reconstructionId:e.reconstructionId});return !conflict;
    }).sort((a,b)=>a.name.localeCompare(b.name));
    return Object.freeze({entries:Object.freeze(entries),refusals:Object.freeze(refusals.map(r=>Object.freeze(r)))});
}
export function resolveS3Reconstruction(root:string,id:unknown):Readonly<{entry:S3ReconstructionCatalogEntry;manifest:S3RecordingReconstructionV1;verify:()=>void}>{
    assert.ok(typeof id==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)&&id.length===36,'reconstruction_invalid_selector');
    const entry=scanS3Reconstructions(root).entries.find(e=>e.reconstructionId===id);
    assert.ok(entry,'reconstruction_not_found_or_conflicting');
    const loaded=readS3RecordingReconstruction(entry.directory);assert.equal(loaded.manifest.reconstructionId,id);
    const verify=()=>{loaded.verify();assert.deepEqual(scanS3Reconstructions(root).entries.find(e=>e.reconstructionId===id),entry,'reconstruction_catalog_changed');loaded.verify();};
    verify();return Object.freeze({entry,manifest:loaded.manifest,verify});
}
