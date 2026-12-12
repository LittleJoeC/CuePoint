import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

// R7D3B1: explicit worker-side, read-only inventory of ONE session tree.
// Not a catalog scan, telemetry validator, mutation grant or lifecycle lock.
// The management owner must independently establish quiescence and identity.
// Ordinary management covers recording evidence, not unrelated audio or notes.
// The complete inventory remains available explicitly for diagnostics.
export const S3_MANAGEMENT_INVENTORY_MAX_ENTRIES = 32768;
export const S3_MANAGEMENT_INVENTORY_MAX_DEPTH = 32;
export const S3_MANAGEMENT_INVENTORY_MAX_BYTES = 128 * 1024 ** 3;
const CHUNK_BYTES = 1024 * 1024;

type InventoryScope = 'identity' | 'recording' | 'full';
type DirectoryEntry = Readonly<{ path: string; kind: 'directory' }>;
type FileEntry = Readonly<{ path: string; kind: 'file'; bytes: number; sha256: string }>;
export type S3ManagementInventoryEntry = DirectoryEntry | FileEntry;
export type S3ManagementInventory = Readonly<{
    format: 'StageS3-management-inventory'; version: 1;
    contentSha256: string; revision: string; directoryIdentity: string;
    totalBytes: number; entries: readonly S3ManagementInventoryEntry[]; verificationScope?: InventoryScope;
}>;
type RevisionRow = Readonly<{ path: string; kind: 'directory' | 'file'; stamp: string }>;
type Tree = { directoryIdentity: string; totalBytes: number; entries: S3ManagementInventoryEntry[];
    revisions: RevisionRow[]; rootIdentity: string };
function digest(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}
function cancelled(signal?: AbortSignal): void {
    assert.ok(!signal?.aborted, 'inventory_cancelled');
}
function order(a: string,b: string): number { return a<b?-1:a>b?1:0; }
function directoryIdentity(s: fs.BigIntStats): string {
    assert.ok(s.isDirectory() && !s.isSymbolicLink(), 'inventory_unsafe_directory');
    return [s.dev,s.ino,s.mode].join(':');
}
function snapshot(p: string): fs.BigIntStats { return fs.lstatSync(p,{bigint:true}); }
function revisionStamp(s: fs.BigIntStats, checkTimes=true): string {
    assert.ok(!s.isSymbolicLink() && (s.isDirectory() || s.isFile()), 'inventory_unsafe_entry');
    if(s.isFile())assert.ok(s.nlink<=1n,'inventory_hardlinked_file');
    return (s.isDirectory()?[s.dev,s.ino,s.mode]:checkTimes?[s.dev,s.ino,s.mode,s.nlink,s.size,s.mtimeNs,s.ctimeNs]:[s.dev,s.ino,s.mode,s.nlink,s.size]).join(':');
}
function exactLocation(p: string): void {
    assert.equal(path.relative(p,fs.realpathSync(p)),'','inventory_path_redirected');
}
// Unlike the outer-folder naming policy, telemetry-shaped inner filenames
// and existing history files are legitimate. Never normalize names on disk.
function safeComponent(name: string): boolean {
    return name.length>0 && name.length<=255 && name!=='.' && name!=='..' &&
        !/[\x00-\x1f\x7f<>:"/\\|?*]/.test(name) && !/[\uD800-\uDFFF]/u.test(name) &&
        !/[. ]$/.test(name) &&
        !/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$|CLOCK\$)$/i.test(name.split('.')[0].trimEnd());
}
function names(dir: string,remaining: number,include:(name:string)=>boolean=()=>true): string[] {
    const d=fs.opendirSync(dir),result:string[]=[],seen=new Set<string>();let observed=0;
    try {
        for(let e=d.readSync();e!==null;e=d.readSync()) {
            assert.ok(observed++<remaining,'inventory_entry_limit');
            if(!include(e.name))continue;
            assert.ok(safeComponent(e.name),'inventory_unsafe_name');
            const key=e.name.normalize('NFC').toLowerCase();
            assert.ok(!seen.has(key),'inventory_name_collision');seen.add(key);
            result.push(e.name);
        }
    } finally { d.closeSync(); }
    return result.sort(order);
}
function hashRegular(file:string,before:fs.BigIntStats,buffer:Buffer,signal?:AbortSignal):string {
    const stamp=revisionStamp(before,false),size=Number(before.size);
    const fd=fs.openSync(file,'r');
    try {
        const opened=fs.fstatSync(fd,{bigint:true});
        assert.equal(revisionStamp(opened,false),stamp,'inventory_file_changed');
        const hash=createHash('sha256');
        for(let pos=0;pos<size;) {
            cancelled(signal);
            const n=fs.readSync(fd,buffer,0,Math.min(buffer.length,size-pos),pos);
            assert.ok(n>0,'inventory_file_truncated');hash.update(buffer.subarray(0,n));pos+=n;
        }
        assert.equal(revisionStamp(fs.fstatSync(fd,{bigint:true})),revisionStamp(opened),'inventory_file_changed');
        assert.equal(revisionStamp(snapshot(file),false),stamp,'inventory_file_changed');
        exactLocation(file);return hash.digest('hex');
    } finally {fs.closeSync(fd);}
}
function fileHandleStamp(file:string,before:fs.BigIntStats):string {
    const fd=fs.openSync(file,'r');try{
        const opened=fs.fstatSync(fd,{bigint:true});
        assert.equal(revisionStamp(opened,false),revisionStamp(before,false),'inventory_file_changed');
        return revisionStamp(opened);
    }finally{fs.closeSync(fd);}
}
function context(root:string,folder:string):{root:string;folder:string} {
    assert.ok(path.isAbsolute(root)&&path.isAbsolute(folder),'inventory_absolute_paths_required');
    root=path.resolve(root);folder=path.resolve(folder);
    assert.equal(path.dirname(folder),root,'inventory_not_direct_child');
    assert.ok(folder!==root&&safeComponent(path.basename(folder)),'inventory_unsafe_name');
    return {root,folder};
}
function relevant(name:string,scope:InventoryScope):boolean {
    return /^(?:session\.json|sync\.(?:replace\.lock|pending-.*\.tmp)|Repair History|\.s3-artwork-stage-.*)$/i.test(name)||
        /^StageS3-.*\.jsonl$/i.test(name)||(scope==='recording'&&/^StageS3-.*(?:\.metadata\.json|\.artwork|\.recovered-artwork)$/i.test(name));
}
function walk(root:string,folder:string,hashContents:boolean,signal?:AbortSignal,scope:InventoryScope='recording'):Tree {
    cancelled(signal);
    const rootIdentity=directoryIdentity(snapshot(root));exactLocation(root);
    // Do not require root contents to stay unchanged: the management journal
    // and lock intentionally live there. Only the selected folder is hashed.
    const first=snapshot(folder),id=directoryIdentity(first);exactLocation(folder);
    const entries:S3ManagementInventoryEntry[]=[],revisions:RevisionRow[]=[];
    const buffer=hashContents?Buffer.allocUnsafe(CHUNK_BYTES):null;
    let count=0,totalBytes=0;
    function visit(p:string,relative:string,depth:number,before:fs.BigIntStats):void {
        cancelled(signal);
        assert.ok(depth<=S3_MANAGEMENT_INVENTORY_MAX_DEPTH,'inventory_depth_limit');
        const stamp=before.isDirectory()?revisionStamp(before):fileHandleStamp(p,before);
        exactLocation(p);
        if(relative!=='')assert.ok(++count<=S3_MANAGEMENT_INVENTORY_MAX_ENTRIES,'inventory_entry_limit');
        if(before.isDirectory()) {
            revisions.push({path:relative,kind:'directory',stamp});
            if(relative!=='')entries.push(Object.freeze({path:relative,kind:'directory'}));
            for(const name of names(p,S3_MANAGEMENT_INVENTORY_MAX_ENTRIES-count,n=>relative!==''||scope==='full'||relevant(n,scope))) {
                const child=path.join(p,name),childRelative=relative?relative+'/'+name:name;
                visit(child,childRelative,depth+1,snapshot(child));
            }
        } else {
            assert.ok(before.isFile()&&before.size>=0n,'inventory_unsafe_entry');
            assert.ok(before.size<=BigInt(S3_MANAGEMENT_INVENTORY_MAX_BYTES-totalBytes),'inventory_byte_limit');
            const bytes=Number(before.size);totalBytes+=bytes;
            revisions.push({path:relative,kind:'file',stamp});
            if(buffer)entries.push(Object.freeze({path:relative,kind:'file',bytes,sha256:hashRegular(p,before,buffer,signal)}));
        }
        assert.equal(before.isDirectory()?revisionStamp(snapshot(p)):fileHandleStamp(p,snapshot(p)),stamp,'inventory_entry_changed');
        exactLocation(p);
    }
    visit(folder,'',0,first);
    cancelled(signal);
    assert.equal(directoryIdentity(snapshot(root)),rootIdentity,'inventory_root_changed');exactLocation(root);
    entries.sort((a,b)=>order(a.path,b.path));revisions.sort((a,b)=>order(a.path,b.path));
    return {directoryIdentity:id,totalBytes,entries,revisions,rootIdentity};
}
function treeRevision(root:string,folder:string,tree:Tree):string {
    return digest(['StageS3-management-inventory-revision',1,root,folder,tree.rootIdentity,tree.revisions]);
}
// Portable digest covers exact names, types, byte lengths and SHA-256 of the
// selected scope. Full diagnostics may explicitly select every descendant.
// No filesystem IDs, timestamps, root names or absolute paths enter it.
export function captureS3RecordingManagementInventory(root:string,folder:string,signal?:AbortSignal,scope:InventoryScope='recording'):S3ManagementInventory {
    ({root,folder}=context(root,folder));
    const tree=walk(root,folder,true,signal,scope),revision=treeRevision(root,folder,tree);
    // A later file read can overlap a change to an earlier file. Recheck the
    // selected metadata inventory after all content reads, not just one path.
    assert.equal(treeRevision(root,folder,walk(root,folder,false,signal,scope)),revision,'inventory_changed_during_capture');
    const format='StageS3-management-inventory' as const,version=1 as const;
    const entries=Object.freeze(tree.entries);
    return Object.freeze({format,version,contentSha256:digest([format,version,entries]),revision,
        directoryIdentity:tree.directoryIdentity,totalBytes:tree.totalBytes,entries,verificationScope:scope});
}
// Cheap relative to content hashing, but still a complete bounded metadata
// walk. A revision is location-specific and not cryptographic proof against
// arbitrary external writers. Full content recapture is required after move.
export function assertS3RecordingManagementInventoryCurrent(root:string,folder:string,expected:S3ManagementInventory,
    signal?:AbortSignal):void {
    ({root,folder}=context(root,folder));
    assert.ok(expected.format==='StageS3-management-inventory'&&expected.version===1,'inventory_invalid_expected');
    const actual=walk(root,folder,false,signal,expected.verificationScope);
    assert.equal(treeRevision(root,folder,actual),expected.revision,'inventory_revision_changed');
}

// R7D3B2: once the complete moved tree has been verified, the journal owner
// may add ONLY the current UUID's archive. Retain exact revisions of every
// original descendant; permit directory metadata changes only at the two
// parents necessarily affected by archive creation. The journal independently
// verifies the contents of the excluded operation directory.
export function createS3RecordingManagementArchiveGuard(root:string,folder:string,expected:S3ManagementInventory,
    operationId:string,signal?:AbortSignal):()=>void {
    return archiveGuard(root,folder,expected,operationId,false,signal);
}

// Recovery only: caller must independently verify the original content digest
// and every existing record in the current UUID archive before this guard.
export function createS3RecordingManagementRecoveryArchiveGuard(root:string,folder:string,expected:S3ManagementInventory,
    operationId:string,signal?:AbortSignal):()=>void {
    return archiveGuard(root,folder,expected,operationId,true,signal);
}
// Only recovery of independently verified unpublished artwork may move the
// exact stage subtree to the retained history path. The caller must verify
// that output separately throughout the move and archival.
export function createS3RecordingManagementArtworkDispositionGuard(root:string,folder:string,expected:S3ManagementInventory,
    operationId:string,signal?:AbortSignal):()=>void {
    return archiveGuard(root,folder,expected,operationId,true,signal,true);
}
function archiveGuard(root:string,folder:string,expected:S3ManagementInventory,operationId:string,
    recovery:boolean,signal?:AbortSignal,disposition=false):()=>void {
    ({root,folder}=context(root,folder));
    assert.ok(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(operationId)&&operationId.length===36,
        'inventory_invalid_operation_id');
    const history='Repair History',operation=history+'/'+operationId;
    const stage='.s3-artwork-stage-'+operationId,retained=history+'/'+operationId+'-unpublished-artwork';
    const excludesOutput=(relative:string):boolean=>{
        if(!disposition)return false;
        for(const allowed of [stage,retained]){
            const k=relative.normalize('NFC').toLowerCase(),a=allowed.toLowerCase();
            if(k===a||k.startsWith(a+'/')){assert.ok(relative===allowed||relative.startsWith(allowed+'/'),'inventory_disposition_name_conflict');return true;}
        }return false;
    };
    const initial=walk(root,folder,false,signal,expected.verificationScope);
    assert.equal(treeRevision(root,folder,initial),expected.revision,'inventory_revision_changed');
    const historyRow=initial.revisions.find(r=>r.path.normalize('NFC').toLowerCase()===history.toLowerCase());
    assert.ok(!historyRow||(historyRow.path===history&&historyRow.kind==='directory'),'inventory_history_conflict');
    assert.ok(recovery||!initial.revisions.some(r=>r.path.normalize('NFC').toLowerCase()===operation.toLowerCase()),'inventory_operation_history_exists');
    const project=(tree:Tree):RevisionRow[]=>{
        const currentHistory=tree.revisions.find(r=>r.path.normalize('NFC').toLowerCase()===history.toLowerCase());
        assert.ok(!currentHistory||(currentHistory.path===history&&currentHistory.kind==='directory'),'inventory_history_conflict');
        const currentOperation=tree.revisions.find(r=>r.path.normalize('NFC').toLowerCase()===operation.toLowerCase());
        assert.ok(!currentOperation||(currentOperation.path===operation&&currentOperation.kind==='directory'),'inventory_operation_history_conflict');
        return tree.revisions.filter(r=>r.path!==operation&&!r.path.startsWith(operation+'/')&&(historyRow||r.path!==history)&&!excludesOutput(r.path))
            .map(r=>r.path===''||r.path===history?{...r,stamp:r.stamp.split(':').slice(0,3).join(':')}:r);
    };
    const baseline=digest([initial.rootIdentity,project(initial)]);
    return ()=>{
        const actual=walk(root,folder,false,signal,expected.verificationScope);
        assert.equal(digest([actual.rootIdentity,project(actual)]),baseline,'inventory_original_tree_changed');
    };
}

// R7E2B2B: allow only the new operation-specific stage subtree to change.
// All original descendants retain their exact metadata revisions, including
// previous history. The stage writer independently verifies every new byte.
export function createS3RecordingManagementStageGuard(root:string,folder:string,expected:S3ManagementInventory,
    operationId:string,signal?:AbortSignal):()=>void {
    ({root,folder}=context(root,folder));
    assert.ok(operationId.length===36&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(operationId),'inventory_invalid_operation_id');
    const stage='.s3-artwork-stage-'+operationId;
    const initial=walk(root,folder,false,signal,expected.verificationScope);
    assert.equal(treeRevision(root,folder,initial),expected.revision,'inventory_revision_changed');
    assert.ok(!initial.revisions.some(r=>r.path.split('/')[0].normalize('NFC').toLowerCase().startsWith('.s3-artwork-stage-')),'inventory_existing_artwork_stage');
    const project=(tree:Tree)=>tree.revisions.filter(r=>{
        const first=r.path.split('/')[0];
        if(first.normalize('NFC').toLowerCase()===stage){assert.equal(first,stage,'inventory_stage_name_conflict');return false;}
        return true;
    }).map(r=>r.path===''?{...r,stamp:r.stamp.split(':').slice(0,3).join(':')}:r);
    const original=project(initial);
    return ()=>{
        const current=walk(root,folder,false,signal,expected.verificationScope);
        assert.equal(current.rootIdentity,initial.rootIdentity,'inventory_root_changed');
        assert.equal(current.directoryIdentity,initial.directoryIdentity,'inventory_directory_changed');
        assert.deepEqual(project(current),original,'inventory_original_revision_changed');
    };
}

// R7E2B3A: during a single stage-to-destination move, exclude only the
// two exact operation paths. Every original descendant retains its revision.
// This guard does not prove publication: the caller must independently
// check the output subtree, directory identity and original content digest.
export function createS3RecordingManagementPublicationGuard(root:string,folder:string,expected:S3ManagementInventory,
    operationId:string,destination:string,signal?:AbortSignal):()=>void {
    ({root,folder}=context(root,folder));
    assert.ok(operationId.length===36&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(operationId),'inventory_invalid_operation_id');
    assert.ok(/^StageS3-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{6}\.recovered-artwork$/.test(destination)&&safeComponent(destination),'inventory_invalid_artwork_destination');
    const stage='.s3-artwork-stage-'+operationId,initial=walk(root,folder,false,signal,expected.verificationScope);
    assert.equal(treeRevision(root,folder,initial),expected.revision,'inventory_revision_changed');
    const key=(s:string)=>s.normalize('NFC').toLowerCase();
    assert.ok(initial.revisions.some(r=>r.path===stage&&r.kind==='directory'),'inventory_missing_artwork_stage');
    assert.ok(!initial.revisions.some(r=>key(r.path.split('/')[0])===key(destination)),'inventory_artwork_destination_exists');
    const project=(tree:Tree)=>tree.revisions.filter(r=>{
        const first=r.path.split('/')[0];
        if(key(first)===key(stage)||key(first)===key(destination)){
            assert.ok(first===stage||first===destination,'inventory_publication_name_conflict');return false;
        }
        return true;
    }).map(r=>r.path===''?{...r,stamp:r.stamp.split(':').slice(0,3).join(':')}:r);
    const baseline=project(initial);
    return ()=>{
        const current=walk(root,folder,false,signal,expected.verificationScope);
        assert.equal(current.rootIdentity,initial.rootIdentity,'inventory_root_changed');
        assert.equal(current.directoryIdentity,initial.directoryIdentity,'inventory_directory_changed');
        assert.deepEqual(project(current),baseline,'inventory_original_revision_changed');
    };
}

// R7E3A3: only the exact new session.json regular file may be added. Original
// descendant revisions and root/directory identity remain unchanged. The
// identity owner independently verifies the new file and full content digest.
export function createS3RecordingManagementIdentityGuard(root:string,folder:string,expected:S3ManagementInventory,
    signal?:AbortSignal):()=>void {
    ({root,folder}=context(root,folder));
    const initial=walk(root,folder,false,signal,expected.verificationScope),key=(s:string)=>s.normalize('NFC').toLowerCase();
    assert.equal(treeRevision(root,folder,initial),expected.revision,'inventory_revision_changed');
    assert.ok(!initial.revisions.some(r=>key(r.path.split('/')[0])==='session.json'),'inventory_identity_exists');
    const project=(tree:Tree)=>tree.revisions.filter(r=>{
        if(key(r.path.split('/')[0])==='session.json'){
            assert.ok(r.path==='session.json'&&r.kind==='file','inventory_identity_name_or_type_conflict');return false;
        }
        return true;
    }).map(r=>r.path===''?{...r,stamp:r.stamp.split(':').slice(0,3).join(':')}:r);
    const baseline=project(initial);
    return ()=>{
        const current=walk(root,folder,false,signal,expected.verificationScope);
        assert.equal(current.rootIdentity,initial.rootIdentity,'inventory_root_changed');
        assert.equal(current.directoryIdentity,initial.directoryIdentity,'inventory_directory_changed');
        assert.deepEqual(project(current),baseline,'inventory_original_revision_changed');
    };
}
