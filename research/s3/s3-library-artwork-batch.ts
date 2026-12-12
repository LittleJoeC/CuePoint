import * as assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3-multiple-ciphers';
import { StageS3MultiLibraryManager } from './s3-multi-library-manager';
import type { S3ExternalArtworkReference, S3LibraryHandle } from './s3-multi-library-manager';
import { StageS3RemoteLibraryAcquisition } from './s3-remote-library-acquisition';
import type { S3RemoteFileTransfer } from './s3-remote-library-acquisition';
import { artworkTestImages, jpegCandidateAccepted } from './s3-library-artwork-image';
import type { Source } from '../../types';

// F10B3B4A: setup-only bounded sequential artwork transfer. The setup owner
// must serialize ALL operations on its existing acquisition adapter, and
// prove association/download approval before starting. No disk writes, raw
// renderer filenames, other sources, embedded transfers or timing authority.
type Inventory = Pick<StageS3MultiLibraryManager, 'list' | 'listExternalArtwork'>;
type Reader = Pick<StageS3RemoteLibraryAcquisition, 'readArtwork'>;
const MAX_BATCH_BYTES = 512 * 1024 * 1024;
export type S3ArtworkBatchFile = Readonly<{
    handle: S3LibraryHandle; reference: S3ExternalArtworkReference; bytes: Buffer; sha256: string
}>;
export type S3ArtworkBatchProgress = Readonly<{
    total: number; processed: number; retrieved: number; unavailable: number; bytes: number
}>;
export type S3ArtworkBatchResult = Readonly<S3ArtworkBatchProgress & {
    embeddedReferences: number; unavailableReferences: number; timingAuthorized: false
}>;
export class StageS3LibraryArtworkBatch {
    private busy = false;
    private closed = false;
    public constructor(private readonly inventory: Inventory, private readonly reader: Reader,
        private readonly ownerCurrent: () => boolean, private readonly maxBytes = MAX_BATCH_BYTES) {
        assert.ok(Number.isSafeInteger(maxBytes) && maxBytes > 0 && maxBytes <= MAX_BATCH_BYTES, 'Invalid artwork byte budget');
    }
    private guard(handle: S3LibraryHandle): void {
        assert.ok(!this.closed && this.ownerCurrent() && handle.scope.kind === 'remote' &&
            handle.timingAuthorized === false && this.inventory.list().includes(handle), 'Artwork owner or snapshot retired');
    }
    public async retrieve(handle: S3LibraryHandle, accept: (file: S3ArtworkBatchFile) => void | Promise<void>,
        progress?: (value: S3ArtworkBatchProgress) => void): Promise<S3ArtworkBatchResult> {
        assert.ok(!this.busy, 'Artwork batch already in progress');
        this.guard(handle); this.busy = true;
        try {
            const manifest = this.inventory.listExternalArtwork(handle);
            assert.ok(manifest.status === 'ready', manifest.status === 'refused' ? manifest.reason : 'Artwork manifest refused');
            let processed = 0, retrieved = 0, unavailable = 0, bytes = 0;
            const report = (): S3ArtworkBatchProgress => Object.freeze({ total: manifest.files.length, processed, retrieved, unavailable, bytes });
            progress?.(report());
            for (const reference of manifest.files) {
                this.guard(handle);
                // The existing reader independently validates the exact handle,
                // track relation, source-scoped filename, size and JPEG header.
                const image = await this.reader.readArtwork(handle, reference.trackId);
                this.guard(handle);
                if (image.status === 'unavailable') { unavailable++; }
                else {
                    assert.ok(image.origin === 'external-remote' && image.mimeType === 'image/jpeg' &&
                        image.artworkId === reference.artworkId && jpegCandidateAccepted(image.bytes), 'Unexpected artwork candidate');
                    assert.ok(bytes + image.bytes.length <= this.maxBytes, 'Artwork batch byte budget exceeded');
                    const owned = Buffer.from(image.bytes);
                    await accept(Object.freeze({ handle, reference, bytes: owned,
                        sha256: createHash('sha256').update(owned).digest('hex') }));
                    this.guard(handle);
                    retrieved++; bytes += owned.length;
                }
                processed++; progress?.(report());
            }
            this.guard(handle);
            return Object.freeze({ ...report(), embeddedReferences: manifest.embeddedReferences,
                unavailableReferences: manifest.unavailableReferences, timingAuthorized: false });
        } finally { this.busy = false; }
    }
    public close(): void { this.closed = true; }
}

// Real SQLite snapshots with a synthetic FileTransfer transport. No local
// library files, hardware, database replacement or artwork installation.
async function selfTest(): Promise<void> {
    const { jpegA, jpegB, png } = artworkTestImages();
    const hash = Buffer.alloc(20, 7), hash2 = Buffer.alloc(20, 8);
    const filename = (h: Buffer): string => h.toString('base64url') + '.jpg';
    function fixture(collision = false): Buffer {
        const db = new Database(':memory:');
        try {
            db.exec(`CREATE TABLE Information(id INTEGER PRIMARY KEY, uuid TEXT);
                CREATE TABLE Track(id INTEGER PRIMARY KEY,path TEXT,filename TEXT,title TEXT,artist TEXT,album TEXT,albumArtId INTEGER,originDatabaseUuid TEXT,originTrackId INTEGER,length REAL,bpmAnalyzed REAL);
                CREATE TABLE PerformanceData(trackId INTEGER PRIMARY KEY,trackData BLOB,beatData BLOB,quickCues BLOB,loops BLOB);
                CREATE TABLE AlbumArt(id INTEGER PRIMARY KEY,hash BLOB,albumArt BLOB);`);
            db.prepare('INSERT INTO Information VALUES(1,?)').run(randomUUID());
            const art = db.prepare('INSERT INTO AlbumArt VALUES(?,?,?)');
            art.run(1, hash, null); art.run(2, hash, null); art.run(3, null, png); art.run(4, hash2, null);
            if (collision) {
                // Two different valid base64url hashes with case-colliding names.
                art.run(5, Buffer.from('A'.repeat(27), 'base64url'), null);
                art.run(6, Buffer.from('a'.repeat(26) + 'A', 'base64url'), null);
            }
            const tr = db.prepare('INSERT INTO Track(id,path,albumArtId) VALUES(?,?,?)');
            [1,1,2,3,4,99,null].forEach((id,i) => tr.run(100+i, `Music/${i}.flac`, id));
            if (collision) { tr.run(200,'Music/c1.flac',5); tr.run(201,'Music/c2.flac',6); }
            return db.serialize();
        } finally { db.close(); }
    }
    const manager = new StageS3MultiLibraryManager(), emitter = new EventEmitter();
    const deviceToken = randomUUID(), session = randomUUID();
    const dbPath = (name: string): string => `/${name}/Engine Library/Database2/m.db`;
    const artPath = (name: string, h: Buffer): string => `/${name}/Engine Library/Artwork/${filename(h)}`;
    const files = new Map<string, Buffer>([[dbPath('A'),fixture()], [dbPath('B'),fixture()], [dbPath('Collision'),fixture(true)],
        [artPath('A',hash),jpegA], [artPath('B',hash),jpegB], [artPath('B',hash2),Buffer.alloc(32)]]);
    const names = ['A','B','Collision']; let reads: string[] = [], owner = true, fail = false;
    let pause: Promise<void> | null = null;
    const raw: S3RemoteFileTransfer = {
        getSources: async (): Promise<Source[]> => {
            emitter.emit('message',{id:3,message:{sources:names}});
            return names.map(name => ({name,database:{location:dbPath(name),size:files.get(dbPath(name))!.length}}));
        },
        getFileSize: async p => { if (fail && p.includes('/Artwork/')) throw Error('Injected transport failure'); return files.get(p)?.length ?? 0; },
        getFileRange: async (p,o,n) => { if(p.includes('/Artwork/')) { reads.push(p); if(pause) await pause; } return Buffer.from(files.get(p)!.subarray(o,o+n)); },
        addListener: (e,l) => emitter.addListener(e,l), removeListener: (e,l) => emitter.removeListener(e,l)
    };
    const remote = new StageS3RemoteLibraryAcquisition(manager,raw,session,deviceToken);
    const batch = new StageS3LibraryArtworkBatch(manager,remote,()=>owner);
    try {
        const refresh = async () => { const result = await remote.refresh(); return (name: string) => {
            const row = result.libraries.find(r=>r.sourceName===name); assert.ok(row?.status==='ready'); return row.handle;
        }; };
        let get = await refresh(); const a = get('A'), b = get('B');
        const manifest = manager.listExternalArtwork(a); assert.ok(manifest.status==='ready');
        assert.deepEqual(manifest.files.map(f=>f.filename),[filename(hash),filename(hash2)]);
        assert.equal(manifest.embeddedReferences,1); assert.equal(manifest.unavailableReferences,1);
        assert.equal(manager.listExternalArtwork(get('Collision')).status,'refused');
        const accepted: S3ArtworkBatchFile[] = [], steps: number[] = [];
        const save = (file: S3ArtworkBatchFile): void => { accepted.push(file); };
        const ar = await batch.retrieve(a,save,p=>steps.push(p.processed));
        const br = await batch.retrieve(b,save);
        assert.deepEqual(steps,[0,1,2]); assert.equal(ar.retrieved,1); assert.equal(ar.unavailable,1);
        assert.equal(br.retrieved,1); assert.equal(br.unavailable,1);
        assert.deepEqual(reads,[artPath('A',hash),artPath('B',hash),artPath('B',hash2)]);
        assert.deepEqual(accepted.map(f=>f.bytes),[jpegA,jpegB]); assert.equal(accepted[0].handle,a); assert.equal(accepted[1].handle,b);
        assert.equal(accepted[0].sha256,createHash('sha256').update(jpegA).digest('hex'));
        console.log('Scoped artwork manifest, repeated references, embedded exclusion and case collision refusal: PASS');
        console.log('Sequential independent transfers, unavailable artwork and progress: PASS');
        await assert.rejects(batch.retrieve(get('Collision'),save),/Case-colliding/);
        const small = new StageS3LibraryArtworkBatch(manager,remote,()=>owner,1);
        await assert.rejects(small.retrieve(a,()=>{throw Error('Unexpected accept');}),/byte budget/); small.close();
        await assert.rejects(batch.retrieve(a,()=>{throw Error('Consumer refused');}),/Consumer refused/);
        assert.equal((await batch.retrieve(a,()=>{})).retrieved,1);
        console.log('Bounded byte budget, consumer failure and reusable batch: PASS');
        let release!:()=>void; pause=new Promise<void>(resolve=>{release=resolve;});
        const pending=batch.retrieve(a,()=>{throw Error('Unexpected accept after retirement');});
        await assert.rejects(batch.retrieve(b,save),/already in progress/); owner=false; release();
        await assert.rejects(pending,/retired/); pause=null; owner=true;
        get=await refresh(); reads=[]; await assert.rejects(batch.retrieve(a,save),/retired/); assert.equal(reads.length,0);
        fail=true; await assert.rejects(batch.retrieve(get('A'),save),/retire FileTransfer session/);
        assert.equal(manager.list().length,0); batch.close();
        await assert.rejects(batch.retrieve(get('B'),save),/retired/);
        console.log('Concurrent operation, stale snapshot, retired owner and transport failure: PASS');
    } finally { batch.close(); remote.close(); manager.close(); }
    console.log('S3-F10B3B4A bulk artwork acquisition: PASS (hardware NONE, no disk writes)');
}
if(require.main===module) selfTest().catch(error=>{console.error(error);process.exitCode=1;});
