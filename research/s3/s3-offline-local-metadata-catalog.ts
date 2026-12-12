import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';

import Database from 'better-sqlite3-multiple-ciphers';
import { collectS3LegacyEvidence, matchS3LegacyTrack, canonicalLegacyLabel as canonical } from './s3-offline-legacy-evidence';
import type { S3LegacyDbTrack } from './s3-offline-legacy-evidence';
import { resolveS3LocalLibraryFolder, readS3LocalDatabaseImage } from './s3-local-library-acquisition';
import { readS3DashboardLibrarySettings } from './s3-dashboard-library-settings';
import type { S3DashboardLibrarySettings } from './s3-dashboard-library-settings';
import { validateS3LibrarySettings } from './s3-library-settings';
import { validateS3LibraryImage, inspectS3LibraryDatabase } from './s3-multi-library-manager';
import { buildS3CachedTrackSnapshot }
    from './s3-cached-track-snapshot';
import type { S3CachedTrackSnapshot }
    from './s3-cached-track-snapshot';
import { buildS3PadBank, createS3PadCatalog }
    from './s3-pad-state';
import type { S3PadSlot, S3PadState }
    from './s3-pad-state';
import { StageS3OfflineRecordingReplay }
    from './s3-offline-recording-replay';

// R11C: only the original recording and saved, explicitly associated local
// libraries can admit a provisional legacy display. No network or writes.
// Stored pads and source time remain LOCAL_BACKUP_ONLY, not historical SD proof.
const MAX_JPEG_BYTES = 2 * 1024 * 1024;
const ART_NAME = /^[A-Za-z0-9_-]{27}\.jpg$/;
const MAX_TRACKS_PER_RECORDING = 200;
const MAX_DB_BYTES = 128 * 1024 * 1024;
const MAX_TOTAL_DB_BYTES = 256 * 1024 * 1024;
const MAX_ROWS = 100_000;
const MAX_ART_BYTES = 32 * 1024 * 1024;

type PadMarker = Readonly<{
    slot: S3PadSlot;
    label: string | null;
    colorHex: string | null;
    startSeconds: number;
    endSeconds: number | null;
}>;

export type S3OfflineLocalPadBanks = Readonly<{
    cue: readonly S3PadState[];
    loop: readonly S3PadState[];
    timeline: Readonly<{
        durationSeconds: number;
        cues: readonly PadMarker[];
        loops: readonly PadMarker[];
    }>;
}>;

export type S3OfflineLocalDisplay = Readonly<{
    provenance: 'LOCAL_BACKUP_ONLY';
    associationBasis: 'exact_recorded_path' | 'unique_local_backup_identity';
    recordedTrackKey: string;
    title: string;
    artist: string;
    album: string | null;
    artworkUrl: string | null;
    padBanks: S3OfflineLocalPadBanks | null;
}>;

export type S3OfflineLocalCatalogSummary = Readonly<{
    recordedTracks: number;
    associatedTracks: number;
    artworkAvailable: number;
    padCatalogsAvailable: number;
    provenance: 'LOCAL_BACKUP_ONLY';
    sdAuthenticated: false;
}>;

export type S3OfflineSourcePositionPreview = Readonly<{
    estimatedSeconds: number;
    localSampleRateHz: number;
    provenance: 'LOCAL_BACKUP_ONLY';
}>;

type LocalTiming = Readonly<{ sampleRate: number; sampleCount: number }>;
type PerformanceRow = Parameters<typeof buildS3CachedTrackSnapshot>[0];

// A fresh recorded packet proves the SAMPLE OFFSET was observed, not the
// local database's sample rate. This conversion is strictly a preview.
function localSourceTimePreview(
    timing: LocalTiming, samplesRaw: number | null,
    beatStatus: 'fresh_verified' | 'unverified' | 'stale' | 'unavailable'
): S3OfflineSourcePositionPreview | null {
    if (beatStatus !== 'fresh_verified' || samplesRaw === null ||
        !Number.isFinite(samplesRaw) || samplesRaw < 0 ||
        !Number.isSafeInteger(timing.sampleRate) ||
        timing.sampleRate < 8000 || timing.sampleRate > 384000 ||
        !Number.isSafeInteger(timing.sampleCount) ||
        timing.sampleCount <= 0 || samplesRaw > timing.sampleCount) {
        return null;
    }
    const seconds = samplesRaw / timing.sampleRate;
    if (!Number.isFinite(seconds) || seconds < 0 ||
        seconds > timing.sampleCount / timing.sampleRate) return null;
    return {
        estimatedSeconds: seconds, localSampleRateHz: timing.sampleRate,
        provenance: 'LOCAL_BACKUP_ONLY'
    };
}

function slot(value: number): S3PadSlot {
    if (!Number.isInteger(value) || value < 1 || value > 8) {
        throw new Error('Invalid saved pad slot.');
    }
    return value as S3PadSlot;
}
function validTime(value: number | null, duration: number): value is number {
    return value !== null && Number.isFinite(value) && value >= 0 &&
        value <= duration;
}
function validColor(value: string): string | null {
    return /^#[0-9a-f]{6}$/i.test(value) ? value : null;
}

// A local backup supplies SAVED markers only. Never infer a live pad press,
// loop activation, or playhead overlap from the offline JSONL position.
function savedPadPreview(trackKey: string,
    snapshot: S3CachedTrackSnapshot): S3OfflineLocalPadBanks | null {
    const duration = snapshot.durationSeconds;
    if (!Number.isFinite(duration) || duration <= 0 ||
        snapshot.sampleRate < 8000 || !Number.isSafeInteger(snapshot.sampleRate) ||
        !Number.isSafeInteger(snapshot.sampleCount) || snapshot.sampleCount <= 0 ||
        Math.abs(duration - snapshot.sampleCount / snapshot.sampleRate) > 0.000001 ||
        snapshot.hotCues.length !== 8 || snapshot.loops.length !== 8 ||
        snapshot.loops.some(loop => loop.state === 'partial')) return null;

    try {
        const cues: PadMarker[] = [];
        const loops: PadMarker[] = [];
        for (let i = 0; i < 8; i++) {
            const cue = snapshot.hotCues[i];
            const loop = snapshot.loops[i];
            if (cue.slot !== i + 1 || loop.slot !== i + 1) return null;
            if (cue.state === 'saved') {
                if (!validTime(cue.seconds, duration) ||
                    cue.sampleOffset === null || !Number.isFinite(cue.sampleOffset) ||
                    cue.sampleOffset < 0 || cue.sampleOffset > snapshot.sampleCount ||
                    Math.abs(cue.seconds - cue.sampleOffset / snapshot.sampleRate) > 0.000001) {
                    return null;
                }
                cues.push({
                    slot: slot(cue.slot), label: cue.label || null,
                    colorHex: validColor(cue.colorHex),
                    startSeconds: cue.seconds, endSeconds: null
                });
            } else if (cue.state !== 'empty') return null;
            if (loop.state === 'saved') {
                if (!validTime(loop.startSeconds, duration) ||
                    !validTime(loop.endSeconds, duration) ||
                    loop.endSeconds <= loop.startSeconds ||
                    loop.startSamples === null || loop.endSamples === null ||
                    !Number.isFinite(loop.startSamples) ||
                    !Number.isFinite(loop.endSamples) ||
                    loop.startSamples < 0 || loop.endSamples > snapshot.sampleCount ||
                    Math.abs(loop.startSeconds - loop.startSamples / snapshot.sampleRate) > 0.000001 ||
                    Math.abs(loop.endSeconds - loop.endSamples / snapshot.sampleRate) > 0.000001) {
                    return null;
                }
                loops.push({
                    slot: slot(loop.slot), label: loop.label || null,
                    colorHex: validColor(loop.colorHex),
                    startSeconds: loop.startSeconds, endSeconds: loop.endSeconds
                });
            } else if (loop.state !== 'empty') return null;
        }
        const catalog = createS3PadCatalog(trackKey,
            cues.map(cue => ({
                slot: cue.slot, positionSeconds: cue.startSeconds,
                label: cue.label, colorHex: cue.colorHex
            })),
            loops.map(loop => ({
                slot: loop.slot, startSeconds: loop.startSeconds,
                endSeconds: loop.endSeconds!,
                label: loop.label, colorHex: loop.colorHex
            })));

        const unknownPlayback: Parameters<typeof buildS3PadBank>[2] = {
            trackKey,
            clockStatus: 'unavailable',
            positionSeconds: null,
            recentJump: null,
            activeLoop: null
        };

        return {
            cue: buildS3PadBank('cue', catalog, unknownPlayback),
            loop: buildS3PadBank('loop', catalog, unknownPlayback),
            timeline: { durationSeconds: duration, cues, loops }
        };
    } catch {
        return null;
    }
}

function safeJpeg(bytes: Buffer): boolean {
    if (bytes.length < 32 || bytes.length > MAX_JPEG_BYTES ||
        bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff ||
        bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) {
        return false;
    }
    let p = 2;
    let sof = false;
    let sos = false;
    for (let count = 0; count < 128 && p < bytes.length - 2; count++) {
        if (bytes[p++] !== 0xff) return false;
        while (p < bytes.length - 2 && bytes[p] === 0xff) p++;
        const marker = bytes[p++];
        if (marker === undefined || marker === 0x00 || marker === 0xd9 ||
            marker === 0xd8 || marker === 0x01 ||
            (marker >= 0xd0 && marker <= 0xd7)) return false;
        if (p + 2 > bytes.length - 2) return false;
        const len = bytes.readUInt16BE(p);
        if (len < 2 || p + len > bytes.length - 2) return false;
        if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7,
            0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
            if (sof || len < 8) return false;
            const h = bytes.readUInt16BE(p + 3);
            const w = bytes.readUInt16BE(p + 5);
            if (w < 1 || h < 1 || w > 16384 || h > 16384 ||
                w * h > 67_108_864) return false;
            sof = true;
        }
        if (marker === 0xda) { sos = true; break; }
        p += len;
    }
    return sof && sos;
}

// Capture bounded JPEG bytes from the exact admitted library folder. Opaque
// per-catalog tickets preserve the existing URL shape without reusing a hash
// from a different library or a previous replay. No disk I/O on browser polls.
function readLegacyArtwork(folder: string | null, hash: Buffer | null, budget: number): Buffer | null {
    if (!folder || !Buffer.isBuffer(hash) || hash.length !== 20) return null;
    try {
        const file = path.join(folder, hash.toString('base64url') + '.jpg');
        if (path.relative(file, fs.realpathSync(file)) !== '') return null;
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 32 || stat.size > MAX_JPEG_BYTES || stat.size > budget) return null;
        const fd = fs.openSync(file, 'r');
        try {
            const before = fs.fstatSync(fd, {bigint:true});
            if (!before.isFile() || before.size !== BigInt(stat.size)) return null;
            const bytes = Buffer.alloc(stat.size);
            let offset = 0;
            while (offset < bytes.length) {
                const n = fs.readSync(fd, bytes, offset, bytes.length-offset, offset);
                if (!n) return null; offset += n;
            }
            const after = fs.fstatSync(fd, {bigint:true}), current = fs.lstatSync(file, {bigint:true});
            const same = (v: fs.BigIntStats): boolean => v.isFile() && !v.isSymbolicLink() && v.dev === before.dev && v.ino === before.ino && v.size === before.size && v.mtimeNs === before.mtimeNs && v.ctimeNs === before.ctimeNs;
            return same(after) && same(current) && safeJpeg(bytes) ? bytes : null;
        } finally { fs.closeSync(fd); }
    } catch { return null; }
}

export class StageS3OfflineLocalMetadataCatalog {
    private readonly byKey = new Map<string, S3OfflineLocalDisplay>();
    private readonly allowedArt = new Map<string, Buffer>();
    private readonly timingByKey = new Map<string, LocalTiming>();
    public readonly summary: S3OfflineLocalCatalogSummary;
    public readonly deviceToken: string | null;

    public constructor(recordingFile: string, settings: S3DashboardLibrarySettings,
        replay: Pick<StageS3OfflineRecordingReplay, 'assertIndexedSourceBinding'>) {
        const recording = collectS3LegacyEvidence(recordingFile);
        replay.assertIndexedSourceBinding(recording.binding);
        this.deviceToken = recording.deviceToken;
        assert.ok(recording.tracks.length <= MAX_TRACKS_PER_RECORDING, 'Too many unique recording tracks for offline metadata.');
        let dbBudget = MAX_TOTAL_DB_BYTES, artBudget = MAX_ART_BYTES;
        if (settings.status === 'ready' && this.deviceToken !== null) {
            const saved = validateS3LibrarySettings(settings.settings);
            // Existing associations are operator-confirmed device/source ownership.
            // The historical recording has no remote Information UUID proof: all
            // results remain provisional; never substitute another source by name,
            // UUID, path similarity, or by a currently connected controller.
            const bindings = saved.associations.filter(a => a.deviceToken === this.deviceToken &&
                recording.tracks.some(t => t.sourceName === a.sourceName));
            assert.ok(bindings.length <= 24, 'Legacy library count limit');
            for (const binding of bindings) {
                const pending: { key:string; display:S3OfflineLocalDisplay; timing:LocalTiming|null }[] = [];
                const images = new Map<string, Buffer>();
                let remaining = artBudget;
                try {
                    const config = saved.localLibraries.find(c => c.configurationId === binding.localConfigurationId);
                    assert.ok(config, 'Associated library configuration absent');
                    const paths = resolveS3LocalLibraryFolder(config.selectedFolder);
                    assert.equal(path.relative(paths.databasePath, binding.localDatabasePath), '', 'Associated database path changed');
                    const image = readS3LocalDatabaseImage(paths.databasePath, Math.min(MAX_DB_BYTES,dbBudget));
                    dbBudget -= image.length;
                    validateS3LibraryImage(image,MAX_DB_BYTES);
                    const db = new Database(image);
                    try {
                        assert.equal(inspectS3LibraryDatabase(db),binding.localInformationUuid,'Associated database identity changed');
                        // Query only bounded fields, preserving every row for the
                        // historical global uniqueness check WITHIN this library.
                        const rows = db.prepare(`SELECT t.id, t.path, t.filename, t.title, t.artist, t.album,
                            CASE WHEN typeof(a.hash)='blob' AND length(a.hash)=20 THEN a.hash ELSE NULL END AS artworkHash
                            FROM Track t LEFT JOIN AlbumArt a ON a.id=t.albumArtId ORDER BY t.id LIMIT ${MAX_ROWS+1}`).all() as S3LegacyDbTrack[];
                        assert.ok(rows.length <= MAX_ROWS && rows.every(r => Number.isSafeInteger(r.id) && r.id >= 0 &&
                            [r.path,r.filename,r.title,r.artist,r.album].every(v => v === null || typeof v === 'string' && v.length <= 8192)), 'Invalid or oversized local track inventory');
                        assert.equal(new Set(rows.map(r=>r.id)).size, rows.length, 'Ambiguous local row IDs');
                        const query = db.prepare(`SELECT t.id,t.title,t.artist,t.filename,t.originDatabaseUuid,t.originTrackId,
                            t.length,t.bpmAnalyzed,p.trackData,p.beatData,p.quickCues,p.loops
                            FROM Track t LEFT JOIN PerformanceData p ON p.trackId=t.id WHERE t.id=?
                            AND coalesce(length(p.trackData),0)<=131072 AND coalesce(length(p.beatData),0)<=131072
                            AND coalesce(length(p.quickCues),0)<=131072 AND coalesce(length(p.loops),0)<=131072 LIMIT 2`);
                        for (const track of recording.tracks.filter(t=>t.sourceName===binding.sourceName)) {
                            const match=matchS3LegacyTrack(track,rows);
                            if (!match) continue;
                            const row=match.row;
                            let pads:S3OfflineLocalPadBanks|null=null, timing:LocalTiming|null=null;
                            try {
                                const perf=query.all(row.id) as PerformanceRow[];
                                if (perf.length===1) {
                                    const snapshot=buildS3CachedTrackSnapshot(perf[0]);
                                    if(snapshot.localTrackId===row.id && canonical(snapshot.title)===canonical(track.title) && canonical(snapshot.artist)===canonical(track.artist)) {
                                        pads=savedPadPreview(track.networkPath,snapshot);
                                        if(pads)timing={sampleRate:snapshot.sampleRate,sampleCount:snapshot.sampleCount};
                                    }
                                }
                            } catch { /* optional pads and local preview */ }
                            const bytes=readLegacyArtwork(paths.artworkFolder,row.artworkHash,remaining);
                            let artworkUrl:string|null=null;
                            if(bytes){
                                const name=randomBytes(20).toString('base64url')+'.jpg';
                                assert.ok(!images.has(name)&&!this.allowedArt.has(name),'Artwork ticket collision');
                                images.set(name,bytes);remaining-=bytes.length;artworkUrl='/api/replay/artwork/'+name;
                            }
                            pending.push({key:track.networkPath,timing,display:{provenance:'LOCAL_BACKUP_ONLY',associationBasis:match.basis,
                                recordedTrackKey:track.networkPath,title:track.title,artist:track.artist,
                                album:typeof row.album==='string'&&row.album.trim()?row.album.trim().slice(0,200):null,artworkUrl,padBanks:pads}});
                        }
                    } finally { db.close(); }
                    // Publish only after the entire scoped library succeeds.
                    for(const item of pending){this.byKey.set(item.key,item.display);if(item.timing)this.timingByKey.set(item.key,item.timing);}
                    for(const [name,bytes] of images)this.allowedArt.set(name,bytes);
                    artBudget=remaining;
                } catch(error) { console.warn('Optional legacy library refused:',String(error)); }
            }
        }
        replay.assertIndexedSourceBinding(recording.binding);
        this.summary={recordedTracks:recording.tracks.length,associatedTracks:this.byKey.size,
            artworkAvailable:[...this.byKey.values()].filter(v=>v.artworkUrl!==null).length,
            padCatalogsAvailable:[...this.byKey.values()].filter(v=>v.padBanks!==null).length,
            provenance:'LOCAL_BACKUP_ONLY',sdAuthenticated:false};
    }

    public lookup(trackKey: string | null): S3OfflineLocalDisplay | null {
        return trackKey === null ? null : this.byKey.get(trackKey) ?? null;
    }

    public previewSourcePosition(trackKey:string|null,samplesRaw:number|null,
        beatStatus:'fresh_verified'|'unverified'|'stale'|'unavailable'):S3OfflineSourcePositionPreview|null {
        if(trackKey===null||this.lookup(trackKey)===null)return null;
        const timing=this.timingByKey.get(trackKey);
        return timing?localSourceTimePreview(timing,samplesRaw,beatStatus):null;
    }

    public artworkBytes(name:string):Buffer|null {
        const bytes=ART_NAME.test(name)?this.allowedArt.get(name):undefined;
        return bytes?Buffer.from(bytes):null;
    }
}

// Pure synthetic controls: no StageLinQ hardware, DB, filesystem writes,
// source sample-rate admission, or recording mutation.
function tests(): void {
    const trackKey = 'net://fixture/Music/test.flac';
    const baseCue = Array.from({ length: 8 }, (_, i) => ({
        slot: i + 1, state: i === 0 ? 'saved' as const : 'empty' as const,
        label: i === 0 ? 'Drop' : '', seconds: i === 0 ? 4 : null,
        sampleOffset: i === 0 ? 192000 : null, colorHex: '#ffaa33', alpha: 255
    }));
    const baseLoop = Array.from({ length: 8 }, (_, i) => ({
        slot: i + 1, state: i === 5 ? 'saved' as const : 'empty' as const,
        label: i === 5 ? '8' : '', startSeconds: i === 5 ? 6 : null,
        endSeconds: i === 5 ? 8 : null,
        startSamples: i === 5 ? 288000 : null,
        endSamples: i === 5 ? 384000 : null,
        colorHex: '#33bb99', alpha: 255
    }));
    const snapshot = {
        sampleRate: 48000, sampleCount: 480000,
        durationSeconds: 10, hotCues: baseCue, loops: baseLoop
    } as unknown as S3CachedTrackSnapshot;
    const result = savedPadPreview(trackKey, snapshot);
    assert.ok(result !== null);
    assert.equal(result.cue.length, 8);
    assert.equal(result.loop.length, 8);
    assert.equal(result.cue[0].saved, true);
    assert.equal(result.loop[5].saved, true);
    assert.equal(result.cue[0].probableCueTrigger, false);
    assert.equal(result.loop[5].activeLoopMatch, false);
    assert.equal(result.timeline.cues[0].startSeconds, 4);
    assert.equal(result.timeline.loops[0].endSeconds, 8);
    console.log('F9C5A3B2A preview-only cue/loop projection: PASS');
    assert.equal(savedPadPreview(trackKey, {
        ...snapshot, loops: baseLoop.map((loop, i) => i === 5
            ? { ...loop, state: 'partial' as const } : loop)
    }), null);
    assert.equal(savedPadPreview(trackKey, {
        ...snapshot, sampleCount: 1000
    }), null);
    assert.equal(savedPadPreview(trackKey, {
        ...snapshot, hotCues: baseCue.map((cue, i) => i === 0
            ? { ...cue, seconds: 12 } : cue)
    }), null);
    assert.equal(safeJpeg(Buffer.alloc(100)), false);
    assert.equal(safeJpeg(Buffer.from([0xff, 0xd8, 0xff, 0xd9])), false);
    console.log('F9C5A3B2A invalid timing/partial loops/JPEG refusal: PASS');
    console.log('F9C5A3B2A offline metadata catalog: PASS (hardware NONE)');
    const localRate = { sampleRate: 48000, sampleCount: 480000 };
    assert.deepEqual(localSourceTimePreview(localRate, 96000, 'fresh_verified'), {
        estimatedSeconds: 2, localSampleRateHz: 48000,
        provenance: 'LOCAL_BACKUP_ONLY'
    });
    for (const status of ['stale', 'unverified', 'unavailable'] as const) {
        assert.equal(localSourceTimePreview(localRate, 96000, status), null);
    }
    for (const samples of [null, NaN, Infinity, -1, 480001]) {
        assert.equal(localSourceTimePreview(localRate, samples, 'fresh_verified'), null);
    }
    assert.equal(localSourceTimePreview({ ...localRate, sampleRate: 0 },
        48000, 'fresh_verified'), null);
    assert.equal(localSourceTimePreview({ ...localRate, sampleRate: 44100.5 },
        48000, 'fresh_verified'), null);
    assert.equal(localSourceTimePreview({ ...localRate, sampleCount: 0 },
        48000, 'fresh_verified'), null);
    console.log('F9C5A4B1 local-only source-time estimate and refusal: PASS');
}

function main(): void {
    tests();
    if (process.argv.includes('--offline-only')) return;
    const recordingFile = process.argv[2];
    assert.ok(recordingFile && path.isAbsolute(recordingFile), 'Supply the absolute recording path and configured library settings.');
    const replay = new StageS3OfflineRecordingReplay(recordingFile, true, 'indexed');
    const catalog = new StageS3OfflineLocalMetadataCatalog(recordingFile,readS3DashboardLibrarySettings(),replay);
    console.log('Recording:', path.basename(recordingFile));
    console.log('LOCAL_BACKUP_ONLY catalog:', JSON.stringify(catalog.summary));
    console.log('No live/SD identity or sample-rate authority granted.');
    const fiveSeconds = 5_000_000_000n;
    replay.seekTo(replay.durationNs < fiveSeconds ? replay.durationNs : fiveSeconds);
    console.log('F9C5A4B1 source-time PREVIEW at recording elapsed ' +
        `${replay.snapshot().elapsedSeconds.toFixed(3)}s:`);
    for (const deck of replay.snapshot().decks) {
        const estimate = catalog.previewSourcePosition(
            deck.trackKey, deck.samplesRaw, deck.beatStatus);
        console.log(`  Deck ${deck.deck}: ` +
            (estimate === null ? 'REFUSED/UNAVAILABLE' :
                `${estimate.estimatedSeconds.toFixed(3)}s ` +
                `(rate=${estimate.localSampleRateHz} Hz; LOCAL_BACKUP_ONLY)`));
    }
}

if (require.main === module) {
    try { main(); }
    catch (error) {
        console.error('F9C5A3B2A offline metadata failed:', String(error));
        process.exitCode = 1;
    }
}
