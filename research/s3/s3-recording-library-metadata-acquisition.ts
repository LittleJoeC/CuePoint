import * as assert from 'node:assert/strict';
import * as zlib from 'node:zlib';
import { randomUUID } from 'node:crypto';
import type { S3LibraryHandle, S3LibraryTrack, StageS3MultiLibraryManager } from './s3-multi-library-manager';
import type { StageS3LiveLibraryAcquisition } from './s3-live-library-acquisition';
import { parseS3LiveNetworkPath } from './s3-live-library-resolver';
import type { S3LiveLibraryContext } from './s3-live-library-resolver';
import type { S3SourceSnapshot } from './s3-source-controller';
import { decodeS3SdDisplayPads } from './s3-sd-display-pad-decoder';
import type { S3SdDisplayPadEntry } from './s3-sd-display-types';
import { serializeS3MultiLibraryRecordingMetadata, parseS3MultiLibraryRecordingMetadata } from './s3-multi-library-recording-metadata';
import type { S3RecordingLibraryInput, S3MultiLibraryRecordingBinding } from './s3-multi-library-recording-metadata';

// F10D2A: read-only, bounded acquisition of a recording catalog from the
// already admitted live REMOTE snapshots. No extra transfer, local fallback,
// database writes, recording files, beatData reads or clock authority.
// Prepare outside telemetry callbacks, before the future Record request.
const MAX_LIBRARIES = 24;
const MAX_TRACKS = 50_000;
const MAX_PREPARED_BYTES = 64 * 1024 * 1024; // decoded input budget, not disk limit
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BATCH_TRACKS = 16;
const BATCH_NS = 4_000_000n;
type Manager = Pick<StageS3MultiLibraryManager, 'list' | 'listIndexedTrackPaths' | 'readPadFields'>;
type Source = Pick<StageS3LiveLibraryAcquisition, 'snapshot' | 'resolve' | 'isCurrent'>;
type Owner = () => S3SourceSnapshot;
export type S3RecordingLibraryAcquisitionSummary = Readonly<{
    sourceName: string; revision: string; admittedTracks: number;
    excludedIndexPaths: number; skippedIndexRows: number; refusedTracks: number;
}>;
export type S3PreparedRecordingLibraries = Readonly<
    { status: 'ready'; context: S3LiveLibraryContext; sourceSessionToken: number;
        inputs: readonly S3RecordingLibraryInput[]; summaries: readonly S3RecordingLibraryAcquisitionSummary[];
        refusedLibraries: number; timingAuthorized: false } |
    { status: 'missing' | 'refused'; reason: string; timingAuthorized: false }
>;
function unavailable(status: 'missing' | 'refused', reason: string): S3PreparedRecordingLibraries {
    return Object.freeze({ status, reason, timingAuthorized: false });
}
function validLabel(v: unknown): v is string {
    return typeof v === 'string' && v.trim().length > 0 && v.length <= 2048 && !/[\x00-\x1f\x7f]/.test(v);
}
function sameTrack(a: S3LibraryTrack, b: S3LibraryTrack): boolean {
    return a.id === b.id && a.path === b.path && a.title === b.title && a.artist === b.artist &&
        a.album === b.album && a.artworkId === b.artworkId;
}
function sourceKey(s: string): string { return s.normalize('NFC').toLowerCase().normalize('NFC'); }
function ownerReady(getOwner: Owner, token: number): boolean {
    const o = getOwner(); return o.mode === 'live' && o.status === 'ready' && o.token === token;
}
function validScope(h: S3LibraryHandle, c: S3LiveLibraryContext): boolean {
    return h.scope.kind === 'remote' && h.scope.deviceToken === c.deviceToken && h.scope.sessionId === c.sessionId &&
        h.timingAuthorized === false;
}
function sameInventory(manager: Manager, source: Source, handles: readonly S3LibraryHandle[],
    context: S3LiveLibraryContext, token: number, getOwner: Owner): boolean {
    if (!ownerReady(getOwner, token)) return false;
    const snapshot = source.snapshot();
    if (snapshot.phase !== 'ready') return false;
    const active = manager.list();
    const ready = snapshot.libraries.filter(l => l.status === 'ready');
    if (active.length !== handles.length || ready.length !== handles.length || new Set(active).size !== active.length) return false;
    return handles.every(h => {
        const scope = h.scope;
        return validScope(h, context) && active.includes(h) && source.isCurrent(h) &&
            scope.kind === 'remote' && ready.some(l => l.sourceName === scope.sourceName &&
                l.informationUuid === h.informationUuid && l.imageBytes === h.imageBytes);
    });
}

// Recheck before future persistence. Old prepared metadata must never be
// relabeled as belonging to a replacement snapshot or a new live session.
export function isS3PreparedRecordingLibrariesCurrent(value: S3PreparedRecordingLibraries,
    manager: Manager, source: Source, getOwner: Owner): boolean {
    try {
        return value.status === 'ready' && sameInventory(manager, source, value.inputs.map(i => i.handle),
            value.context, value.sourceSessionToken, getOwner);
    } catch { return false; }
}

export async function acquireS3RecordingLibraries(context: S3LiveLibraryContext, sourceSessionToken: number,
    manager: Manager, source: Source, getOwner: Owner): Promise<S3PreparedRecordingLibraries> {
    try {
        assert.ok(UUID.test(context.deviceToken) && UUID.test(context.sessionId) &&
            Number.isSafeInteger(sourceSessionToken) && sourceSessionToken > 0, 'Invalid recording scope');
        const pinned = Object.freeze({ ...context });
        if (!ownerReady(getOwner, sourceSessionToken)) return unavailable('refused', 'SOURCE_NOT_READY');
        const inventory = source.snapshot();
        if (inventory.phase !== 'ready') return unavailable('missing', 'REMOTE_INVENTORY_UNAVAILABLE');
        const handles = manager.list().slice();
        if (!handles.length) return unavailable('missing', 'NO_CURRENT_REMOTE_LIBRARIES');
        assert.ok(handles.length <= MAX_LIBRARIES && sameInventory(manager, source, handles, pinned, sourceSessionToken, getOwner),
            'Inconsistent live recording inventory');
        const names = new Set<string>(), revisions = new Set<string>();
        for (const h of handles) {
            assert.ok(h.scope.kind === 'remote' && !names.has(sourceKey(h.scope.sourceName)) && !revisions.has(h.revision),
                'Ambiguous recording library');
            names.add(sourceKey(h.scope.sourceName)); revisions.add(h.revision);
        }
        const current = (): void => {
            assert.ok(sameInventory(manager, source, handles, pinned, sourceSessionToken, getOwner), 'Recording inventory retired');
        };
        let remaining = MAX_TRACKS, preparedBytes = 0, batch = 0, startNs = process.hrtime.bigint();
        const inputs: S3RecordingLibraryInput[] = [], summaries: S3RecordingLibraryAcquisitionSummary[] = [];
        const yieldAndCheck = async (): Promise<void> => {
            await new Promise<void>(resolve => setImmediate(resolve));
            current(); batch = 0; startNs = process.hrtime.bigint();
        };
        for (const h of handles) {
            current();
            assert.ok(h.scope.kind === 'remote');
            const sourceName = h.scope.sourceName;
            const paths = manager.listIndexedTrackPaths(h, remaining);
            assert.ok(paths.status === 'ready', paths.status === 'refused' ? paths.reason : undefined);
            remaining -= paths.paths.length;
            const entries: S3SdDisplayPadEntry[] = [];
            let refusedTracks = 0;
            for (const relativePath of paths.paths) {
                if (++batch >= BATCH_TRACKS || process.hrtime.bigint() - startNs >= BATCH_NS) await yieldAndCheck();
                const networkPath = `net://${pinned.deviceToken}/${sourceName}/Engine Library/${relativePath}`;
                const parsed = parseS3LiveNetworkPath(networkPath);
                assert.ok(parsed && parsed.sourceName === sourceName && parsed.relativePath === relativePath, 'Invalid indexed path');
                const match = source.resolve(networkPath);
                assert.ok(source.isCurrent(h), 'Recording library retired');
                if (match.status !== 'resolved') { refusedTracks++; continue; }
                assert.ok(match.handle === h && match.networkPath === networkPath && match.track.path === relativePath &&
                    match.timingAuthorized === false, 'Inconsistent exact recording track');
                const t = match.track;
                if (!validLabel(t.title) || !validLabel(t.artist) || (t.album !== null && !validLabel(t.album))) {
                    refusedTracks++; continue;
                }
                const result = manager.readPadFields(h, relativePath);
                assert.ok(source.isCurrent(h), 'Recording library retired');
                if (result.status === 'refused') { refusedTracks++; continue; }
                assert.ok(result.timingAuthorized === false && sameTrack(result.track, t), 'Inconsistent recording pad row');
                const fields = result.status === 'ready' ? result.fields : null;
                const entry: S3SdDisplayPadEntry = Object.freeze({
                    metadata: Object.freeze({
                        sdTrackId: t.id, networkPath, title: t.title, artist: t.artist, album: t.album,
                        performanceStatus: fields === null ? 'missing' as const : 'unique' as const,
                        hasTrackData: fields !== null && fields.trackData !== null,
                        hasQuickCues: fields !== null && fields.quickCues !== null,
                        hasLoops: fields !== null && fields.loops !== null,
                        provenance: 'SD_IMAGE_DISPLAY_ONLY' as const
                    }),
                    pads: fields === null ? null : decodeS3SdDisplayPads(fields)
                });
                preparedBytes += Buffer.byteLength(JSON.stringify(entry), 'utf8');
                assert.ok(preparedBytes <= MAX_PREPARED_BYTES, 'Prepared recording metadata budget exceeded');
                entries.push(entry);
            }
            inputs.push(Object.freeze({ handle: h, entries: Object.freeze(entries) }));
            summaries.push(Object.freeze({ sourceName, revision: h.revision, admittedTracks: entries.length,
                excludedIndexPaths: paths.excludedIndexPaths, skippedIndexRows: paths.skippedRows, refusedTracks }));
            await yieldAndCheck();
        }
        current();
        return Object.freeze({ status: 'ready', context: pinned, sourceSessionToken,
            inputs: Object.freeze(inputs), summaries: Object.freeze(summaries),
            refusedLibraries: inventory.libraries.filter(l => l.status === 'refused').length, timingAuthorized: false });
    } catch (error) {
        return unavailable('refused', error instanceof Error ? error.message : 'Recording library acquisition failed');
    }
}

// Native SQLite test with a synthetic already-borrowed acquisition service.
// No network, real mounted libraries, local settings, or recording files.
function compressed(raw: Buffer): Buffer {
    const h = Buffer.alloc(4); h.writeUInt32BE(raw.length); return Buffer.concat([h, zlib.deflateSync(raw)]);
}
function fields(rate: number, saved: boolean) {
    const timing = Buffer.alloc(16); timing.writeDoubleBE(rate, 0); timing.writeBigUInt64BE(BigInt(rate * 100), 8);
    const cues = Buffer.alloc(8 + 8 * 13 + 17); cues.writeBigUInt64BE(8n);
    const loops = Buffer.alloc(8 + 8 * 23); loops.writeBigUInt64LE(8n);
    for (let i = 0; i < 8; i++) {
        const c = 8 + i * 13 + 1, l = 8 + i * 23 + 1;
        cues.writeDoubleBE(saved && i === 0 ? 4 * rate : -1, c); cues.set([255, 170, 102, 255], c + 8);
        const hasLoop = saved && i === 5;
        loops.writeDoubleLE(hasLoop ? 8 * rate : -1, l); loops.writeDoubleLE(hasLoop ? 12 * rate : -1, l + 8);
        loops.set([hasLoop ? 1 : 0, hasLoop ? 1 : 0, 255, 34, 187, 136], l + 16);
    }
    return { timing: compressed(timing), cues: compressed(cues), loops };
}
function fixture(uuid: string, rate: number, saved: boolean): Buffer {
    const Database = require('better-sqlite3-multiple-ciphers') as typeof import('better-sqlite3-multiple-ciphers');
    const db = new Database(':memory:');
    try {
        db.exec(`CREATE TABLE Information(id INTEGER PRIMARY KEY, uuid TEXT);
            CREATE TABLE Track(id INTEGER PRIMARY KEY,path TEXT,filename TEXT,title TEXT,artist TEXT,album TEXT,albumArtId INTEGER,originDatabaseUuid TEXT,originTrackId INTEGER,length REAL,bpmAnalyzed REAL);
            CREATE TABLE PerformanceData(trackId INTEGER PRIMARY KEY,trackData BLOB,beatData BLOB,quickCues BLOB,loops BLOB);
            CREATE TABLE AlbumArt(id INTEGER PRIMARY KEY,hash BLOB,albumArt BLOB);`);
        db.prepare('INSERT INTO Information VALUES(1,?)').run(uuid);
        const insert = db.prepare('INSERT INTO Track VALUES(?,?,?,?,?,NULL,NULL,?,?,100,128)');
        const paths = ['Music/Same.flac', 'Music/Missing.flac', 'Music/BadCue.flac', 'Music/BlankTitle.flac',
            'Music/Case.flac', 'Music/case.flac', 'Music/Other/Exact.flac', 'music/Lower.flac',
            'Music\\Backslash.flac', 'Music/../Unsafe.flac', 'Music/Literal &amp; %20.flac'];
        for (const [i, p] of paths.entries()) insert.run(i + 1, p, p.split('/').pop(), i === 3 ? ' ' : p, 'Artist', uuid, i + 1);
        const f = fields(rate, saved), perf = db.prepare('INSERT INTO PerformanceData VALUES(?,?,?,?,?)');
        for (const id of [1, 3, 7, 11]) perf.run(id, f.timing, null, id === 3 ? Buffer.alloc(128 * 1024 + 1) : f.cues, f.loops);
        return db.serialize();
    } finally { db.close(); }
}
async function selfTest(): Promise<void> {
    const { StageS3MultiLibraryManager } = require('./s3-multi-library-manager') as typeof import('./s3-multi-library-manager');
    const { StageS3LiveLibraryAcquisition } = require('./s3-live-library-acquisition') as typeof import('./s3-live-library-acquisition');
    const context = { sessionId: randomUUID(), deviceToken: randomUUID() }, uuid = randomUUID();
    const token = 7;
    let owner: S3SourceSnapshot = { mode: 'live', token, status: 'ready', error: null };
    const manager = new StageS3MultiLibraryManager();
    const sourceNames = ['Library A (SD)', 'Library B (SD)', 'Identical (USB)'];
    const a = fixture(uuid, 48000, true), b = fixture(uuid, 44100, false);
    const runtime = new StageS3LiveLibraryAcquisition(manager, {
        refresh: async () => ({ libraries: [...sourceNames.map((sourceName, i) => {
            const r = manager.admit({ kind: 'remote', ...context, sourceName }, i === 1 ? b : a);
            if (r.status !== 'ready') throw Error(r.reason);
            return { sourceName, status: 'ready' as const, handle: r.handle, databasePath: `/${sourceName}/Engine Library/Database2/m.db` };
        }), { sourceName: 'Missing (USB)', status: 'refused' as const, reason: 'Missing database' }], requestedDatabaseBytes: a.length * 2 + b.length }),
        close: () => { }
    }, context, token, () => owner);
    const capture = () => acquireS3RecordingLibraries(context, token, manager, runtime, () => owner);
    try {
        assert.equal((await capture()).status, 'missing');
        await runtime.refresh();
        const [ha, hb, hc] = manager.list();
        assert.equal(ha.sha256, hc.sha256); assert.equal(ha.informationUuid, hb.informationUuid);
        const paths = manager.listIndexedTrackPaths(ha, 50000);
        assert.ok(paths.status === 'ready');
        assert.deepEqual([...paths.paths].sort(), ['Music/Same.flac', 'Music/Missing.flac', 'Music/BadCue.flac',
            'Music/BlankTitle.flac', 'Music/Other/Exact.flac', 'Music/Literal &amp; %20.flac'].sort());
        assert.equal(paths.excludedIndexPaths, 3); assert.equal(paths.skippedRows, 1);
        assert.ok(Object.isFrozen(paths.paths));
        for (const limit of [-1, 0, 5, 50001, NaN]) assert.equal(manager.listIndexedTrackPaths(ha, limit).status, 'refused');
        assert.equal(manager.listIndexedTrackPaths({ ...ha }, 50000).status, 'refused');
        console.log('Bounded exact-path enumeration, collision exclusion and stale-handle refusal: PASS');
        const result = await capture(); assert.ok(result.status === 'ready');
        assert.equal(result.refusedLibraries, 1); assert.equal(result.inputs.length, 3);
        assert.deepEqual(result.summaries.map(x => [x.admittedTracks, x.refusedTracks, x.excludedIndexPaths, x.skippedIndexRows]),
            [[5, 1, 3, 1], [5, 1, 3, 1], [5, 1, 3, 1]]);
        assert.ok(isS3PreparedRecordingLibrariesCurrent(result, manager, runtime, () => owner));
        assert.ok(Object.isFrozen(result.inputs[0].entries) && Object.isFrozen(result.inputs[0].entries[0].metadata));
        const binding: S3MultiLibraryRecordingBinding = {
            recordingFilename: 'StageS3-2000-01-01T00-00-00-000Z-a00005.jsonl',
            sourceSessionToken: token, deviceToken: context.deviceToken, librarySessionId: context.sessionId
        };
        const stored = parseS3MultiLibraryRecordingMetadata(serializeS3MultiLibraryRecordingMetadata(binding, result.inputs), binding);
        const [first, second, third] = stored.libraries;
        const find = (lib: typeof first, name: string) => lib.tracks.find(t => t.networkPath.endsWith('/' + name))!;
        assert.equal(first.imageSha256, third.imageSha256);
        assert.equal(find(first, 'Same.flac').sdTrackId, find(second, 'Same.flac').sdTrackId);
        assert.equal(find(first, 'Same.flac').timing?.sampleRate, 48000);
        assert.equal(find(second, 'Same.flac').timing?.sampleRate, 44100);
        assert.equal(find(first, 'Same.flac').cues.markers?.[0].startSeconds, 4);
        assert.equal(find(first, 'Same.flac').loops.markers?.[0].slot, 6);
        assert.deepEqual(find(second, 'Same.flac').cues.markers, []); assert.deepEqual(find(second, 'Same.flac').loops.markers, []);
        assert.equal(find(first, 'Missing.flac').cues.status, 'missing');
        assert.equal(find(first, 'BadCue.flac').cues.status, 'refused'); assert.equal(find(first, 'BadCue.flac').loops.status, 'available');
        console.log('Three independent remote catalogs, real SQLite pads and v2 round-trip: PASS');
        const refused = await acquireS3RecordingLibraries({ ...context, sessionId: randomUUID() }, token, manager, runtime, () => owner);
        assert.equal(refused.status, 'refused');
        const extra = manager.admit({ kind: 'local', configurationId: randomUUID() }, a);
        assert.ok(extra.status === 'ready');
        assert.equal((await capture()).status, 'refused');
        assert.ok(manager.remove(extra.handle));
        await runtime.refresh();
        assert.ok(!isS3PreparedRecordingLibrariesCurrent(result, manager, runtime, () => owner));
        assert.equal(manager.listIndexedTrackPaths(ha, 50000).status, 'refused');
        assert.equal(manager.listIndexedTrackPaths(hb, 50000).status, 'refused');
        const next = await capture(); assert.ok(next.status === 'ready');
        const nextHandle = next.inputs[0].handle;
        // Simulate losing the owner on the first event-loop yield. No partial
        // snapshot is returned, even if some metadata was already decoded.
        const changeOwner = setImmediate(() => { owner = { ...owner, token: token + 1 }; });
        const ended = await capture(); clearImmediate(changeOwner);
        assert.equal(ended.status, 'refused'); assert.ok(!isS3PreparedRecordingLibrariesCurrent(next, manager, runtime, () => owner));
        // The capture does not own the manager. The live owner closes it.
        assert.equal(runtime.snapshot().phase, 'closed');
        assert.equal(manager.listIndexedTrackPaths(nextHandle, 50000).status, 'refused');
        console.log('Foreign scope, asynchronous owner retirement and prepared catalog invalidation: PASS');
    } finally { runtime.close(); manager.close(); }
    console.log('S3-F10D2A independent recording metadata acquisition: PASS (hardware NONE)');
}
if (require.main === module) void selfTest().catch(error => { console.error(error); process.exitCode = 1; });
