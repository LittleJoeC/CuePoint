import { S3_PROCESS_LEGACY_CONTEXT } from './s3-legacy-compatibility';
import type { S3LegacyCompatibility } from './s3-legacy-compatibility';
import { fixtureLegacyContext } from './s3-legacy-compatibility-fixture';
import * as assert from 'node:assert/strict';
import { S3_RECOVERED_TRACK_PROVENANCE } from './s3-track-recovery-replay';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readS3RecordingMetadata } from './s3-recording-metadata-reader';
import { readS3RecordingArtwork } from './s3-recording-artwork-reader';
import { saveS3RecordingArtwork } from './s3-recording-artwork-store';
import type { S3RecordingMetadataCompanion } from './s3-recording-metadata-companion';
import { readS3MultiLibraryRecordingMetadata } from './s3-multi-library-recording-metadata-store';
import { readS3MultiLibraryRecordingArtwork, saveS3MultiLibraryRecordingArtwork }
    from './s3-multi-library-recording-artwork-store';
import type { S3MultiLibraryRecordingMetadata } from './s3-multi-library-recording-metadata';
import { artworkTestImages } from './s3-library-artwork-image';
import { readS3RecoveredArtwork } from './s3-recording-recovered-artwork-store';
import type { S3RecoveredArtworkReadResult } from './s3-recording-recovered-artwork-store';
import { parseS3LiveNetworkPath } from './s3-live-library-resolver';

// F9C6B4C1: project one recording's validated companions into a display-only
// catalog. No hardware, local backup database, clock promotion or pad events.
// The caller supplies the CURRENT replay deck, not a previous seek's deck.
// F10D5A: explicit version dispatch; v2 is never retried as v1 on failure.
// Preserve exact network paths and the originating library revision. No
// local backup database access here, no timing authority, no pad activation.
// R2D1: opt-in projection of an independently validated recovery companion.
// Captured artwork always wins; recovered artwork has its own provenance.
const PROVENANCE = 'SD_IMAGE_DISPLAY_ONLY' as const;
const SLOTS = [1, 2, 3, 4, 5, 6, 7, 8] as const;
type Slot = typeof SLOTS[number];
type Track = S3RecordingMetadataCompanion['tracks'][number];
type Bank = Track['cues'];
type Marker = NonNullable<Bank['markers']>[number];
type BankKind = 'cue' | 'loop';
export type S3RecordedDisplayDeck = Readonly<{
    trackKey: string | null;
    title: string | null;
    artist: string | null;
    trackProvenance: string;
    recoveredTimingAssociated?: boolean;
    samplesRaw: number | null;
    beatStatus: 'fresh_verified' | 'unverified' | 'stale' | 'unavailable';
}>;
export type S3RecordedDisplayPad = Readonly<{
    slot: Slot; bank: BankKind; saved: boolean; label: string | null; colorHex: string | null;
    playheadOverlap: false; probableCueTrigger: false; activeLoopMatch: false;
}>;
export type S3RecordedDisplayPadBanks = Readonly<{
    provenance: typeof PROVENANCE;
    cueStatus: Bank['status']; loopStatus: Bank['status'];
    cueReason: string | null; loopReason: string | null;
    cue: readonly S3RecordedDisplayPad[] | null;
    loop: readonly S3RecordedDisplayPad[] | null;
    timeline: Readonly<{
        durationSeconds: number;
        cueStatus: Bank['status']; loopStatus: Bank['status'];
        cues: readonly Marker[]; loops: readonly Marker[];
    }> | null;
}>;
export type S3RecordedSourcePositionPreview = Readonly<{
    estimatedSeconds: number;
    companionSampleRateHz: number;
    provenance: typeof PROVENANCE;
}>;
export type S3RecordedDisplay = Readonly<{
    provenance: typeof PROVENANCE;
    associationBasis: 'exact_recorded_path';
    recordedTrackKey: string;
    sourceName: string;
    title: string; artist: string; album: string | null;
    artworkName: string | null;
    artworkProvenance: typeof PROVENANCE | 'RECOVERED_LOCAL_BACKUP_DISPLAY_ONLY' | null;
    padBanks: S3RecordedDisplayPadBanks;
}>;
export type S3RecordedDisplaySummary = Readonly<{
    provenance: typeof PROVENANCE;
    metadataStatus: 'available' | 'missing' | 'refused';
    metadataReason: string | null;
    metadataVersion: 1 | 2 | null;
    libraries: number;
    tracks: number;
    artworkStatus: 'available' | 'missing' | 'refused';
    artworkReason: string | null;
    savedArtworkTracks: number;
    recoveryStatus: 'not_requested' | 'not_applicable' | S3RecoveredArtworkReadResult['status'];
    recoveryReason: string | null;
    recoveredArtworkTracks: number;
    uniqueImages: number;
    imageBytes: number;
}>;

function padBank(bank: Bank, kind: BankKind): readonly S3RecordedDisplayPad[] | null {
    if (bank.status !== 'available' || bank.markers === null) return null;
    const bySlot = new Map(bank.markers.map(m => [m.slot, m]));
    return Object.freeze(SLOTS.map(slot => {
        const marker = bySlot.get(slot);
        const pad: S3RecordedDisplayPad = {
            slot, bank: kind, saved: marker !== undefined,
            label: marker?.label ?? null, colorHex: marker?.colorHex ?? null,
            playheadOverlap: false, probableCueTrigger: false, activeLoopMatch: false
        };
        return Object.freeze(pad);
    }));
}
function pads(track: Track): S3RecordedDisplayPadBanks {
    return Object.freeze({
        provenance: PROVENANCE,
        cueStatus: track.cues.status, loopStatus: track.loops.status,
        cueReason: track.cues.reason, loopReason: track.loops.reason,
        cue: padBank(track.cues, 'cue'), loop: padBank(track.loops, 'loop'),
        timeline: track.timing === null ? null : Object.freeze({
            durationSeconds: track.timing.durationSeconds,
            cueStatus: track.cues.status, loopStatus: track.loops.status,
            cues: track.cues.markers ?? Object.freeze([] as Marker[]),
            loops: track.loops.markers ?? Object.freeze([] as Marker[])
        })
    });
}

export type S3RecordedArtworkImage = Readonly<{ mimeType: 'image/jpeg' | 'image/png'; bytes: Buffer }>;
type CatalogTrack = Readonly<{ track: Track; sourceName: string; revision: string | null }>;
type ImageAccess = Readonly<{
    status: S3RecordedDisplaySummary['artworkStatus']; reason: string | null;
    metadataSha256: string | null; savedTracks: number; uniqueImages: number; imageBytes: number;
    lookup(row: CatalogTrack): string | null;
    image(name: string): S3RecordedArtworkImage | null;
}>;
function emptyArtwork(status: 'missing' | 'refused', reason: string): ImageAccess {
    return {
        status, reason, metadataSha256: null, savedTracks: 0, uniqueImages: 0, imageBytes: 0,
        lookup: () => null, image: () => null
    };
}
function legacyArtwork(recordingPath: string, legacy: S3LegacyCompatibility): ImageAccess {
    const art = readS3RecordingArtwork(recordingPath, legacy);
    return {
        status: art.status, reason: art.reason, metadataSha256: art.metadataSha256,
        savedTracks: art.savedTracks, uniqueImages: art.uniqueImages, imageBytes: art.imageBytes,
        lookup: row => {
            const found = art.lookup(row.track.networkPath);
            return found?.status === 'saved' ? found.artworkName : null;
        },
        image: name => {
            const bytes = art.artworkBytes(name);
            return bytes === null ? null : { mimeType: 'image/jpeg', bytes };
        }
    };
}
function multiLibraryArtwork(recordingPath: string): ImageAccess {
    const art = readS3MultiLibraryRecordingArtwork(recordingPath);
    return {
        status: art.status, reason: art.reason, metadataSha256: art.metadataSha256,
        savedTracks: art.savedTracks, uniqueImages: art.uniqueImages, imageBytes: art.imageBytes,
        lookup: row => {
            const found = art.lookup(row.track.networkPath);
            return found?.status === 'saved' && found.sourceName === row.sourceName &&
                found.revision === row.revision && found.sdTrackId === row.track.sdTrackId ? found.artworkName : null;
        },
        image: name => art.artworkBytes(name)
    };
}

export class StageS3OfflineRecordingDisplayCatalog {
    private readonly tracks = new Map<string, Track>();
    private readonly displays = new Map<string, S3RecordedDisplay>();
    private readonly artwork: ImageAccess;
    private readonly deviceToken: string | null;
    private readonly allowedImages = new Set<string>();
    private readonly allowedRecoveredImages = new Set<string>();
    private readonly recovery: S3RecoveredArtworkReadResult | null;
    public readonly summary: S3RecordedDisplaySummary;

    // R2D2 will opt in only when the HTTP route and browser support provenance.
    public constructor(recordingPath: string, includeRecoveredArtwork = false, legacy = S3_PROCESS_LEGACY_CONTEXT) {
        const v2 = readS3MultiLibraryRecordingMetadata(recordingPath);
        let metadataStatus: S3RecordedDisplaySummary['metadataStatus'] = v2.status;
        let metadataReason: string | null = v2.reason;
        let metadataSha256: string | null = v2.metadataSha256;
        let metadataVersion: 1 | 2 | null = null, libraries = 0;
        let device: string | null = null;
        let rows: CatalogTrack[] = [];
        let art: ImageAccess = emptyArtwork(v2.status === 'refused' ? 'refused' : 'missing',
            v2.reason === 'legacy_recording_name' ? 'legacy_recording_name' : 'metadata_not_admitted');
        if (v2.status === 'available') {
            const m = v2.companion;
            metadataVersion = 2; libraries = m.libraries.length; device = m.deviceToken;
            rows = m.libraries.flatMap(l => l.tracks.map(track => ({ track, sourceName: l.sourceName, revision: l.revision })));
            art = multiLibraryArtwork(recordingPath);
        } else if (v2.status === 'missing' && v2.reason === 'legacy_metadata_receipt') {
            // The v2 reader checked the exact unversioned receipt shape.
            // No v2 corruption or explicit writer refusal can enter here.
            const v1 = readS3RecordingMetadata(recordingPath, legacy);
            metadataStatus = v1.status; metadataReason = v1.reason; metadataSha256 = v1.metadataSha256;
            metadataVersion = 1;
            if (v1.status === 'available' && v1.companion !== null) {
                // The historical V1 reader has already bound every path to
                // the original startup receipt and its single-library format.
                // Never assign a current controller or a developer default.
                const first = parseS3LiveNetworkPath(v1.companion.tracks[0]?.networkPath);
                libraries = 1; device = first?.deviceToken ?? null;
                if (first) rows = v1.companion.tracks.map((track): CatalogTrack => {
                    const scope=parseS3LiveNetworkPath(track.networkPath);
                    assert.ok(scope && scope.deviceToken===first.deviceToken && scope.sourceName===first.sourceName, 'Mixed historical V1 scope');
                    return {track,sourceName:scope.sourceName,revision:null};
                });
                art = legacyArtwork(recordingPath, legacy);
            } else art = emptyArtwork(v1.status === 'refused' ? 'refused' : 'missing', 'metadata_not_admitted');
        }
        this.deviceToken = device;
        this.artwork = art;
        // Both readers independently validate the startup receipt. Only use
        // images if their binding agrees with the exact admitted metadata.
        const artworkMatches = metadataStatus === 'available' && metadataSha256 !== null &&
            art.status === 'available' && art.metadataSha256 === metadataSha256;
        const mismatch = art.status === 'available' && !artworkMatches;
        const recovery = includeRecoveredArtwork && v2.status === 'available'
            ? readS3RecoveredArtwork(recordingPath) : null;
        this.recovery = recovery;
        const recoveryMatches = recovery !== null && recovery.status === 'available' &&
            metadataSha256 !== null && recovery.metadataSha256 === metadataSha256;
        const recoveryMismatch = recovery?.status === 'available' && !recoveryMatches;
        let savedArtworkTracks = 0, recoveredArtworkTracks = 0;
        for (const row of rows) {
            const track = row.track;
            // The validated v2 companion permits equal row IDs across library
            // revisions, never equal full network paths. No fallback lookup.
            assert.ok(!this.tracks.has(track.networkPath), 'Duplicate recording track path');
            this.tracks.set(track.networkPath, track);
            let name = artworkMatches ? art.lookup(row) : null;
            let artworkProvenance: S3RecordedDisplay['artworkProvenance'] = null;
            if (name !== null) {
                this.allowedImages.add(name); savedArtworkTracks++;
                artworkProvenance = PROVENANCE;
            } else if (recoveryMatches && recovery !== null) {
                const found = recovery.lookup(track.networkPath);
                if (found !== null && found.sourceName === row.sourceName &&
                    found.recordedRevision === row.revision && found.recordedTrackId === track.sdTrackId) {
                    name = found.artworkName;
                    this.allowedRecoveredImages.add(name); recoveredArtworkTracks++;
                    artworkProvenance = recovery.provenance;
                }
            }
            this.displays.set(track.networkPath, Object.freeze({
                provenance: PROVENANCE, associationBasis: 'exact_recorded_path' as const,
                recordedTrackKey: track.networkPath, sourceName: row.sourceName, title: track.title, artist: track.artist,
                album: track.album, artworkName: name, artworkProvenance, padBanks: pads(track)
            }));
        }
        this.summary = Object.freeze({
            provenance: PROVENANCE, metadataStatus, metadataReason, metadataVersion, libraries,
            tracks: this.tracks.size, artworkStatus: mismatch ? 'refused' : art.status,
            artworkReason: mismatch ? 'metadata_binding_changed' : art.reason,
            savedArtworkTracks,
            recoveryStatus: recoveryMismatch ? 'refused' : recovery?.status ??
                (includeRecoveredArtwork ? 'not_applicable' : 'not_requested'),
            recoveryReason: recoveryMismatch ? 'metadata_binding_changed' : recovery?.reason ?? null,
            recoveredArtworkTracks,
            uniqueImages: artworkMatches ? art.uniqueImages : 0,
            imageBytes: artworkMatches ? art.imageBytes : 0
        });
    }

    public lookup(deviceToken: string | null, deck: S3RecordedDisplayDeck | null): S3RecordedDisplay | null {
        if (this.deviceToken === null || deviceToken !== this.deviceToken || deck === null || deck.trackKey === null ||
            (deck.trackProvenance !== 'bootstrap_session_inferred' &&
                deck.trackProvenance !== 'live_event_session_inferred' &&
                deck.trackProvenance !== S3_RECOVERED_TRACK_PROVENANCE)) return null;
        // Exact identity, never case-folded, basename, title or artist matching.
        return this.displays.get(deck.trackKey) ?? null;
    }

    public previewSourcePosition(deviceToken: string | null,
        deck: S3RecordedDisplayDeck | null): S3RecordedSourcePositionPreview | null {
        const display = this.lookup(deviceToken, deck);
        if (display === null || deck === null ||
            (deck.trackProvenance===S3_RECOVERED_TRACK_PROVENANCE && deck.recoveredTimingAssociated!==true) ||
            deck.beatStatus !== 'fresh_verified' ||
            display.title !== deck.title || display.artist !== deck.artist ||
            deck.samplesRaw === null || !Number.isFinite(deck.samplesRaw) || deck.samplesRaw < 0) return null;
        const timing = this.tracks.get(display.recordedTrackKey)?.timing;
        if (!timing || deck.samplesRaw > timing.sampleCount) return null;
        // SD snapshot rate, not the live-confirmed per-load rate. Never write
        // to positionSeconds or infer a pad activation from this estimate.
        return Object.freeze({
            estimatedSeconds: deck.samplesRaw / timing.sampleRate,
            companionSampleRateHz: timing.sampleRate, provenance: PROVENANCE
        });
    }

    // New callers use the MIME-aware result; the legacy JPEG-only API
    // must never hand a PNG buffer to an image/jpeg HTTP response.
    public artworkImage(name: string): S3RecordedArtworkImage | null {
        if (this.allowedImages.has(name)) return this.artwork.image(name);
        return this.allowedRecoveredImages.has(name) ? this.recovery?.artworkBytes(name) ?? null : null;
    }
    public artworkBytes(name: string): Buffer | null {
        const image = this.artworkImage(name);
        return image?.mimeType === 'image/jpeg' ? image.bytes : null;
    }
}

function test(): void {
    const legacy = fixtureLegacyContext(), PINNED_DEVICE = legacy.identity.deviceToken, ROOT = legacy.root;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3-recorded-display-'));
    const name = 'StageS3-2001-02-03T02-03-04-005Z-ab0010.jsonl';
    const file = path.join(dir, name);
    const meta = name.replace(/\.jsonl$/, '.metadata.json');
    const a: Track = {
        sdTrackId: 1, networkPath: ROOT + 'A.flac', title: 'A', artist: 'Test', album: null,
        performanceStatus: 'unique', timingStatus: 'available', timingReason: null,
        timing: { sampleRate: 48000, sampleCount: 480000, durationSeconds: 10 },
        cues: {
            status: 'available', reason: null, markers: [{
                slot: 2, label: 'Drop', colorHex: '#abcdef', alpha: 255,
                startSamples: 48000, startSeconds: 1, endSamples: null, endSeconds: null
            }]
        },
        loops: { status: 'refused', reason: 'invalid_bank_structure_or_range', markers: null }
    };
    const b: Track = {
        ...a, sdTrackId: 2, networkPath: ROOT + 'B.flac', title: 'B',
        cues: { status: 'available', reason: null, markers: [] },
        loops: {
            status: 'available', reason: null, markers: [{
                slot: 6, label: '4', colorHex: '#22bb88', alpha: 255,
                startSamples: 96000, startSeconds: 2, endSamples: 192000, endSeconds: 4
            }]
        }
    };
    const m: S3RecordingMetadataCompanion = {
        format: 'StageS3-recording-metadata', version: 1,
        provenance: PROVENANCE, recordingFilename: name, sourceSessionToken: 2,
        imageSha256: 'a'.repeat(64), tracks: [a, b]
    };
    const deck: S3RecordedDisplayDeck = {
        trackKey: a.networkPath, title: a.title, artist: a.artist,
        trackProvenance: 'bootstrap_session_inferred', samplesRaw: 48000, beatStatus: 'fresh_verified'
    };
    try {
        const bytes = Buffer.from(JSON.stringify(m) + '\n');
        fs.writeFileSync(path.join(dir, meta), bytes);
        const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
        fs.writeFileSync(file, [
            { kind: 'recordingStarted', generation: 1, sourceSessionToken: 2, format: 'StageS1-compatible-telemetry' },
            { kind: 'connected', generation: 1, deviceToken: PINNED_DEVICE, bootstrapSnapshot: true },
            {
                kind: 'bootstrapSnapshot', generation: 1, sourceSessionToken: 2, sourceDeviceToken: PINNED_DEVICE,
                bootstrapSnapshot: true, schema: 'StageS3-F9C4A3-bootstrap-v1', recordingMetadata: {
                    status: 'saved', filename: meta, sha256, bytes: bytes.length, reason: null as null
                }
            }
        ].map(x => JSON.stringify(x)).join('\n') + '\n');
        const unavailableLegacy = new StageS3OfflineRecordingDisplayCatalog(file, true, {status:'missing', reason:'legacy_configuration_missing'});
        assert.equal(unavailableLegacy.summary.metadataStatus, 'refused');
        assert.equal(unavailableLegacy.summary.metadataReason, 'legacy_configuration_missing');
        assert.equal(unavailableLegacy.summary.artworkStatus, 'refused');
        assert.equal(unavailableLegacy.lookup(PINNED_DEVICE, deck), null);
        const catalog = new StageS3OfflineRecordingDisplayCatalog(file, false, legacy);
        assert.equal(catalog.summary.metadataStatus, 'available');
        assert.equal(catalog.summary.metadataVersion, 1);
        assert.equal(catalog.summary.libraries, 1);
        assert.equal(catalog.summary.artworkStatus, 'missing');
        const initial = catalog.lookup(PINNED_DEVICE, deck)!;
        assert.equal(initial.sourceName, legacy.identity.sourceName);
        assert.equal(initial.padBanks.cue?.length, 8);
        assert.equal(initial.padBanks.cue?.[1].label, 'Drop');
        assert.equal(initial.padBanks.loopStatus, 'refused');
        assert.equal(initial.padBanks.loop, null);
        assert.equal(initial.padBanks.timeline?.loops.length, 0);
        assert.ok(initial.padBanks.cue?.every(p => !p.playheadOverlap && !p.probableCueTrigger && !p.activeLoopMatch));
        assert.equal(initial.artworkName, null);
        assert.equal(catalog.artworkBytes('A'.repeat(27) + '.jpg'), null);
        assert.equal(catalog.lookup('foreign', deck), null);
        assert.equal(catalog.lookup(PINNED_DEVICE, { ...deck, trackKey: a.networkPath.toUpperCase() }), null);
        assert.equal(catalog.lookup(PINNED_DEVICE, { ...deck, trackKey: null }), null);
        assert.equal(catalog.lookup(PINNED_DEVICE, { ...deck, trackProvenance: 'unavailable' }), null);
        const changed = { ...deck, trackKey: b.networkPath, title: b.title, trackProvenance: 'live_event_session_inferred' };
        const second = catalog.lookup(PINNED_DEVICE, changed)!;
        assert.ok(second.padBanks.cue?.every(p => !p.saved));
        assert.equal(second.padBanks.loop?.[5].saved, true);
        assert.equal(second.padBanks.timeline?.loops[0].endSeconds, 4);
        assert.equal(catalog.lookup(PINNED_DEVICE, deck), initial);
        console.log('F9C6B4C1 exact replay identity, empty/refused banks and seek isolation: PASS');
        assert.deepEqual(catalog.previewSourcePosition(PINNED_DEVICE, deck), {
            estimatedSeconds: 1, companionSampleRateHz: 48000, provenance: PROVENANCE
        });
        const recoveredDeck={...deck,trackProvenance:S3_RECOVERED_TRACK_PROVENANCE};
        assert.equal(catalog.lookup(PINNED_DEVICE,recoveredDeck),initial);
        assert.equal(catalog.previewSourcePosition(PINNED_DEVICE,recoveredDeck),null);
        const associated={...recoveredDeck,recoveredTimingAssociated:true};
        assert.deepEqual(catalog.previewSourcePosition(PINNED_DEVICE,associated),catalog.previewSourcePosition(PINNED_DEVICE,deck));
        for(const beatStatus of ['stale','unverified','unavailable'] as const)
            assert.equal(catalog.previewSourcePosition(PINNED_DEVICE,{...associated,beatStatus}),null);
        assert.equal(catalog.previewSourcePosition(PINNED_DEVICE,{...associated,recoveredTimingAssociated:false}),null);
        assert.equal(catalog.previewSourcePosition('foreign',associated),null);
        assert.equal(catalog.previewSourcePosition(PINNED_DEVICE,{...associated,title:'Other'}),null);
        assert.equal(catalog.previewSourcePosition(PINNED_DEVICE,{...associated,samplesRaw:480001}),null);
        assert.equal(catalog.previewSourcePosition(PINNED_DEVICE, { ...deck, beatStatus: 'stale' }), null);
        assert.equal(catalog.previewSourcePosition(PINNED_DEVICE, { ...deck, title: 'Other' }), null);
        assert.equal(catalog.previewSourcePosition(PINNED_DEVICE, { ...deck, samplesRaw: 480001 }), null);
        assert.equal(catalog.previewSourcePosition(PINNED_DEVICE, { ...deck, samplesRaw: -1 }), null);
        // Export a structurally valid JPEG with the existing recording writer.
        const jpg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAEAAQDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwCnRRRXYch//9k=', 'base64');
        const artName = 'A'.repeat(27) + '.jpg';
        saveS3RecordingArtwork(dir, {
            recordingFilename: name, sourceSessionToken: 2,
            imageSha256: m.imageSha256, metadataSha256: sha256
        }, [
            { networkPath: a.networkPath, artworkName: artName, bytes: jpg },
            { networkPath: b.networkPath, artworkName: null, bytes: null }
        ], legacy);
        const withArtwork = new StageS3OfflineRecordingDisplayCatalog(file, false, legacy);
        assert.equal(withArtwork.summary.savedArtworkTracks, 1);
        assert.equal(withArtwork.lookup(PINNED_DEVICE, deck)?.artworkName, artName);
        assert.equal(withArtwork.lookup(PINNED_DEVICE, changed)?.artworkName, null);
        assert.deepEqual(withArtwork.artworkBytes(artName), jpg);
        assert.equal(withArtwork.artworkBytes('../' + artName), null);
        withArtwork.artworkBytes(artName)!.fill(0);
        assert.deepEqual(withArtwork.artworkBytes(artName), jpg);
        fs.unlinkSync(path.join(dir, name.replace(/\.jsonl$/, '.artwork'), artName));
        const withoutImage = new StageS3OfflineRecordingDisplayCatalog(file, false, legacy);
        assert.equal(withoutImage.lookup(PINNED_DEVICE, deck)?.artworkName, null);
        assert.equal(withoutImage.lookup(PINNED_DEVICE, deck)?.padBanks.cue?.[1].label, 'Drop');
        console.log('F9C6B4C1 recorded artwork projection and missing-image isolation: PASS');
        fs.appendFileSync(path.join(dir, meta), ' ');
        const refused = new StageS3OfflineRecordingDisplayCatalog(file, false, legacy);
        assert.equal(refused.summary.metadataStatus, 'refused');
        assert.equal(refused.lookup(PINNED_DEVICE, deck), null);
        assert.equal(refused.artworkBytes('A'.repeat(27) + '.jpg'), null);
        console.log('F9C6B4C1 provisional position, missing artwork and companion refusal: PASS (hardware NONE)');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
// Real v2 metadata receipt and artwork store. Separate temporary recording;
// no native SQLite, hardware, local backup or original media dependency.
function testMultiLibrary(): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3-recorded-display-v2-'));
    const recordingFilename = 'StageS3-2002-01-25T04-11-53-314Z-c2f7d4.jsonl';
    const file = path.join(dir, recordingFilename), meta = recordingFilename.replace(/\.jsonl$/, '.metadata.json');
    const deviceToken = fixtureLegacyContext().identity.deviceToken, librarySessionId = crypto.randomUUID(), sourceSessionToken = 7;
    const informationUuid = crypto.randomUUID();
    const sources = ['Fixture Library A (SD)', 'Fixture Library B (SD)', 'Another (USB)'];
    const revs = sources.map(() => crypto.randomUUID());
    const network = (i: number): string => `net://${deviceToken}/${sources[i]}/Engine Library/Music/Same.flac`;
    const tracks: Track[] = sources.map((_, i): Track => {
        const rate = i === 1 ? 44100 : 48000;
        return {
            sdTrackId: 54, networkPath: network(i), title: 'Same', artist: 'Fixture', album: null,
            performanceStatus: 'unique', timingStatus: 'available', timingReason: null,
            timing: { sampleRate: rate, sampleCount: rate * 100, durationSeconds: 100 },
            cues: {
                status: 'available', reason: null, markers: i === 1 ? [] : [{
                    slot: 1, label: i === 0 ? 'Drop' : 'Other cue', colorHex: '#abcdef', alpha: 255,
                    startSamples: rate * 4, startSeconds: 4, endSamples: null, endSeconds: null
                }]
            },
            loops: i === 1 ? { status: 'available', reason: null, markers: [] } :
                { status: 'refused', reason: 'invalid_bank_structure_or_range', markers: null }
        };
    });
    const m: S3MultiLibraryRecordingMetadata = {
        format: 'StageS3-recording-metadata', version: 2, provenance: PROVENANCE, timingAuthorized: false,
        recordingFilename, sourceSessionToken, deviceToken, librarySessionId,
        libraries: sources.map((sourceName, i) => ({
            sourceName, revision: revs[i], informationUuid, imageSha256: 'a'.repeat(64), imageBytes: 4096,
            tracks: [tracks[i]]
        }))
    };
    const bytes = Buffer.from(JSON.stringify(m) + '\n'), metadataSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const receipt = {
        version: 2, status: 'saved', filename: meta, sha256: metadataSha256,
        bytes: bytes.length, reason: null as null, librarySessionId
    };
    const startup = (r: unknown): void => fs.writeFileSync(file, [
        { kind: 'recordingStarted', generation: 1, sourceSessionToken, format: 'StageS1-compatible-telemetry' },
        { kind: 'connected', generation: 1, deviceToken, bootstrapSnapshot: true },
        {
            kind: 'bootstrapSnapshot', generation: 1, sourceSessionToken, sourceDeviceToken: deviceToken,
            bootstrapSnapshot: true, schema: 'StageS3-F9C4A3-bootstrap-v1', recordingMetadata: r
        },
        { kind: 'finished', generation: 1 }
    ].map(x => JSON.stringify(x)).join('\n') + '\n');
    const deck = (i: number): S3RecordedDisplayDeck => ({
        trackKey: network(i), title: 'Same', artist: 'Fixture', trackProvenance: 'live_event_session_inferred',
        samplesRaw: 44100, beatStatus: 'fresh_verified'
    });
    try {
        fs.writeFileSync(path.join(dir, meta), bytes); startup(receipt);
        for (const context of [{status:'missing',reason:'legacy_configuration_missing'}, {status:'invalid',reason:'legacy_configuration_invalid'}] as const) {
            const independent = new StageS3OfflineRecordingDisplayCatalog(file, false, context);
            assert.equal(independent.summary.metadataStatus, 'available');
            assert.equal(independent.summary.metadataVersion, 2);
            assert.equal(independent.summary.tracks, 3);
        }
        const noArt = new StageS3OfflineRecordingDisplayCatalog(file);
        assert.equal(noArt.summary.metadataVersion, 2); assert.equal(noArt.summary.libraries, 3);
        assert.equal(noArt.summary.tracks, 3); assert.equal(noArt.summary.artworkStatus, 'missing');
        const a = noArt.lookup(deviceToken, deck(0))!, b = noArt.lookup(deviceToken, deck(1))!, c = noArt.lookup(deviceToken, deck(2))!;
        assert.deepEqual([a.sourceName, b.sourceName, c.sourceName], sources);
        assert.equal(a.padBanks.cue?.[0].label, 'Drop'); assert.equal(c.padBanks.cue?.[0].label, 'Other cue');
        assert.ok(b.padBanks.cue?.every(p => !p.saved)); assert.ok(b.padBanks.loop?.every(p => !p.saved));
        assert.equal(a.padBanks.loop, null); assert.equal(a.padBanks.loopStatus, 'refused');
        assert.equal(noArt.previewSourcePosition(deviceToken, deck(0))?.estimatedSeconds, 44100 / 48000);
        assert.equal(noArt.previewSourcePosition(deviceToken, deck(1))?.estimatedSeconds, 1);
        assert.equal(noArt.previewSourcePosition(deviceToken, { ...deck(1), beatStatus: 'stale' }), null);
        assert.equal(noArt.lookup(crypto.randomUUID(), deck(0)), null);
        assert.equal(noArt.lookup(deviceToken, { ...deck(0), trackKey: network(0).replace('Same', 'same') }), null);
        assert.equal(noArt.lookup(deviceToken, { ...deck(0), trackProvenance: 'unavailable' }), null);
        assert.ok(a.padBanks.cue?.every(p => !p.playheadOverlap && !p.probableCueTrigger && !p.activeLoopMatch));
        console.log('F10D5A independent recorded libraries, exact paths, empty/refused banks and display-only rate previews: PASS');
        const images = artworkTestImages();
        const saved = saveS3MultiLibraryRecordingArtwork(dir, {
            recordingFilename, sourceSessionToken, deviceToken, librarySessionId, metadataSha256
        }, tracks.map((t, i) => ({
            networkPath: t.networkPath, sourceName: sources[i], revision: revs[i], sdTrackId: t.sdTrackId,
            status: 'ready' as const, artworkId: 1,
            mimeType: i === 1 ? 'image/png' as const : 'image/jpeg' as const,
            origin: i === 1 ? 'embedded' as const : 'external-remote' as const,
            bytes: i === 1 ? images.png : images.jpegA
        })));
        assert.equal(saved.uniqueImages, 3);
        const catalog = new StageS3OfflineRecordingDisplayCatalog(file);
        const names = tracks.map((_, i) => catalog.lookup(deviceToken, deck(i))!.artworkName!);
        assert.equal(new Set(names).size, 3); assert.equal(catalog.summary.savedArtworkTracks, 3);
        assert.deepEqual(catalog.artworkImage(names[0]), { mimeType: 'image/jpeg', bytes: images.jpegA });
        assert.deepEqual(catalog.artworkImage(names[1]), { mimeType: 'image/png', bytes: images.png });
        assert.equal(catalog.artworkBytes(names[1]), null); // old JPEG-only API
        assert.deepEqual(catalog.artworkBytes(names[2]), images.jpegA);
        catalog.artworkImage(names[1])!.bytes.fill(0);
        assert.deepEqual(catalog.artworkImage(names[1])?.bytes, images.png);
        assert.equal(catalog.artworkImage('../' + names[0]), null);
        fs.unlinkSync(path.join(dir, saved.directory, names[0]));
        const damaged = new StageS3OfflineRecordingDisplayCatalog(file);
        assert.equal(damaged.lookup(deviceToken, deck(0))?.artworkName, null);
        assert.equal(damaged.lookup(deviceToken, deck(0))?.padBanks.cue?.[0].label, 'Drop');
        assert.deepEqual(damaged.artworkImage(names[1])?.bytes, images.png);
        assert.deepEqual(damaged.artworkImage(names[2])?.bytes, images.jpegA);
        console.log('F10D5A independent JPEG/PNG identity, MIME-aware retrieval and missing-image isolation: PASS');
        // R2D1: real on-disk recovered companion, including a candidate that
        // must NOT override captured artwork. Fixture does not access a backup.
        const recoveryFolder = path.join(dir, recordingFilename.replace(/\.jsonl$/, '.recovered-artwork'));
        fs.mkdirSync(recoveryFolder);
        const hash = (data: Buffer): string => crypto.createHash('sha256').update(data).digest('hex');
        const recoveryTracks = [0, 1].map(i => {
            const image = i === 0 ? images.png : images.jpegB;
            const sha256 = hash(image), localArtworkId = 99;
            const artworkName = `recovered-${revs[i]}-${localArtworkId}-${sha256}.${i === 0 ? 'png' : 'jpg'}`;
            fs.writeFileSync(path.join(recoveryFolder, artworkName), image);
            return {
                networkPath: network(i), sourceName: sources[i], recordedRevision: revs[i], recordedTrackId: tracks[i].sdTrackId,
                matchBasis: 'exact_recorded_path', localTrackId: tracks[i].sdTrackId, localArtworkId,
                association: { deviceToken, sourceName: sources[i], remoteInformationUuid: informationUuid,
                    localConfigurationId: crypto.randomUUID(), localInformationUuid: crypto.randomUUID(),
                    localDatabasePath: path.join(dir, `backup-${i}`, 'Engine Library', 'Database2', 'm.db') },
                localDatabaseSha256: 'b'.repeat(64), recordedDatabaseSha256: 'a'.repeat(64), timingMatched: true,
                origin: i === 0 ? 'embedded' : 'external-local', mimeType: i === 0 ? 'image/png' : 'image/jpeg',
                sha256, artworkName, imageBytes: image.length
            };
        });
        const recoveryManifest = {
            format: 'StageS3-recovered-artwork', version: 1, provenance: 'RECOVERED_LOCAL_BACKUP_DISPLAY_ONLY', timingAuthorized: false,
            recordingFilename, metadataSha256, telemetrySha256: hash(fs.readFileSync(file)), settingsRevision: 'c'.repeat(64),
            observedTracks: 3, tracks: recoveryTracks, unavailable: [{ networkPath: network(2), reason: 'artwork_unavailable' }]
        };
        fs.writeFileSync(path.join(recoveryFolder, 'manifest.json'), JSON.stringify(recoveryManifest));
        const disabled = new StageS3OfflineRecordingDisplayCatalog(file);
        assert.equal(disabled.summary.recoveryStatus, 'not_requested');
        assert.equal(disabled.lookup(deviceToken, deck(0))?.artworkName, null);
        const recovered = new StageS3OfflineRecordingDisplayCatalog(file, true);
        assert.equal(recovered.summary.recoveryStatus, 'available');
        assert.equal(recovered.summary.savedArtworkTracks, 2);
        assert.equal(recovered.summary.recoveredArtworkTracks, 1);
        const first = recovered.lookup(deviceToken, deck(0))!;
        assert.equal(first.artworkName, recoveryTracks[0].artworkName);
        assert.equal(first.artworkProvenance, 'RECOVERED_LOCAL_BACKUP_DISPLAY_ONLY');
        assert.equal(first.provenance, PROVENANCE);
        assert.deepEqual(first.padBanks, damaged.lookup(deviceToken, deck(0))?.padBanks);
        assert.deepEqual(recovered.previewSourcePosition(deviceToken, deck(0)), damaged.previewSourcePosition(deviceToken, deck(0)));
        assert.equal(recovered.lookup(deviceToken, deck(1))?.artworkName, names[1]);
        assert.equal(recovered.lookup(deviceToken, deck(1))?.artworkProvenance, PROVENANCE);
        assert.equal(recovered.artworkImage(recoveryTracks[1].artworkName), null); // overridden candidate not allowed
        assert.deepEqual(recovered.artworkImage(recoveryTracks[0].artworkName), { mimeType: 'image/png', bytes: images.png });
        assert.equal(recovered.artworkImage('../' + recoveryTracks[0].artworkName), null);
        recovered.artworkImage(recoveryTracks[0].artworkName)!.bytes.fill(0);
        assert.deepEqual(recovered.artworkImage(recoveryTracks[0].artworkName)?.bytes, images.png);
        // Capture still works if recovery is damaged or stale.
        fs.writeFileSync(path.join(recoveryFolder, recoveryTracks[0].artworkName), Buffer.from('bad'));
        const badRecovery = new StageS3OfflineRecordingDisplayCatalog(file, true);
        assert.equal(badRecovery.summary.recoveryStatus, 'refused');
        assert.equal(badRecovery.lookup(deviceToken, deck(0))?.artworkName, null);
        assert.equal(badRecovery.lookup(deviceToken, deck(1))?.artworkName, names[1]);
        fs.writeFileSync(path.join(recoveryFolder, recoveryTracks[0].artworkName), images.png);
        const oldTelemetry = fs.readFileSync(file);
        fs.appendFileSync(file, ' ');
        const staleRecovery = new StageS3OfflineRecordingDisplayCatalog(file, true);
        assert.equal(staleRecovery.summary.recoveryStatus, 'refused');
        assert.equal(staleRecovery.lookup(deviceToken, deck(1))?.artworkName, names[1]);
        fs.writeFileSync(file, oldTelemetry);
        console.log('R2D1 recovered artwork provenance, captured priority, MIME and corruption isolation: PASS (hardware NONE)');
        // A v2 writer failure, malformed version or wrong digest cannot be
        // relabeled legacy or trigger local-backup fallback in the server.
        for (const r of [{ ...receipt, version: 3 }, { ...receipt, sha256: 'b'.repeat(64) },
        { ...receipt, librarySessionId: crypto.randomUUID() }]) {
            startup(r);
            const refused = new StageS3OfflineRecordingDisplayCatalog(file);
            assert.equal(refused.summary.metadataStatus, 'refused');
            assert.equal(refused.lookup(deviceToken, deck(0)), null);
            assert.equal(refused.artworkImage(names[1]), null);
        }
        startup({
            version: 2, status: 'missing', filename: null, sha256: null, bytes: 0,
            reason: 'current_library_catalog_unavailable', librarySessionId: null
        });
        const missing = new StageS3OfflineRecordingDisplayCatalog(file);
        assert.equal(missing.summary.metadataStatus, 'missing');
        assert.equal(missing.summary.metadataReason, 'writer_current_library_catalog_unavailable');
        assert.equal(missing.lookup(deviceToken, deck(0)), null);
        startup(receipt); fs.appendFileSync(path.join(dir, meta), ' ');
        const tampered = new StageS3OfflineRecordingDisplayCatalog(file);
        assert.equal(tampered.summary.metadataStatus, 'refused');
        assert.equal(tampered.lookup(deviceToken, deck(1)), null);
        console.log('F10D5A explicit version dispatch, metadata tampering and telemetry-only refusal: PASS');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    console.log('S3-F10D5A multi-library and legacy replay catalog: PASS (hardware NONE)');
}

if (require.main === module) {
    try {
        test();
        testMultiLibrary();
        if (process.argv[2]) {
            assert.ok(process.argv.length === 3 || (process.argv.length === 4 && process.argv[3] === '--recovered'), 'Usage: <recording path> [--recovered]');
            const catalog = new StageS3OfflineRecordingDisplayCatalog(path.resolve(process.argv[2]), process.argv[3] === '--recovered');
            console.log(JSON.stringify(catalog.summary));
            if (catalog.summary.metadataStatus !== 'available') process.exitCode = 1;
        }
    } catch (error) { console.error('F9C6B4C1 recorded display catalog FAILED:', error); process.exitCode = 1; }
}
