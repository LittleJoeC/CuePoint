import { admitsS3LegacyPath, S3_PROCESS_LEGACY_CONTEXT } from './s3-legacy-compatibility';
import type { S3LegacyCompatibility } from './s3-legacy-compatibility';
import { fixtureLegacyContext } from './s3-legacy-compatibility-fixture';
import * as assert from 'node:assert/strict';
import type { S3SdDisplayPadList, S3SdDisplayPadEntry }
    from './s3-sd-display-types';
import type { S3SdPadFieldStatus, S3SdDisplayTiming }
    from './s3-sd-display-pad-decoder';

// F9C6B1: bounded, versioned metadata snapshot for a single recording.
// Pure serialization only. No file writes, network, database, live clock,
// or timing authority. Importing an untrusted companion is a later step.
const MAX_TRACKS = 50000;
const MAX_BYTES = 16 * 1024 * 1024;
const NAME = /^StageS3-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{6}\.jsonl$/;

type Marker = Readonly<{
    slot: number;
    label: string;
    colorHex: string;
    alpha: number;
    startSamples: number;
    endSamples: number | null;
    startSeconds: number;
    endSeconds: number | null;
}>;
type Bank = Readonly<{
    status: S3SdPadFieldStatus;
    reason: string | null;
    markers: readonly Marker[] | null;
}>;
type CompanionTrack = Readonly<{
    sdTrackId: number;
    networkPath: string;
    title: string;
    artist: string;
    album: string | null;
    performanceStatus: 'unique' | 'missing' | 'ambiguous';
    timingStatus: S3SdPadFieldStatus;
    timingReason: string | null;
    timing: S3SdDisplayTiming | null;
    cues: Bank;
    loops: Bank;
}>;
export type S3RecordingMetadataBinding = Readonly<{
    recordingFilename: string;
    sourceSessionToken: number;
    imageSha256: string;
}>;
export type S3RecordingMetadataCompanion = Readonly<{
    format: 'StageS3-recording-metadata';
    version: 1;
    provenance: 'SD_IMAGE_DISPLAY_ONLY';
    recordingFilename: string;
    sourceSessionToken: number;
    imageSha256: string;
    tracks: readonly CompanionTrack[];
}>;

function validText(value: string): boolean {
    return typeof value === 'string' && value.trim().length > 0 &&
        value.length <= 2048 && !/[\x00-\x1f\x7f]/.test(value);
}
function validateTiming(t: S3SdDisplayTiming): void {
    assert.ok(Number.isSafeInteger(t.sampleRate) && t.sampleRate >= 8000 && t.sampleRate <= 384000);
    assert.ok(Number.isSafeInteger(t.sampleCount) && t.sampleCount > 0);
    assert.equal(t.durationSeconds, t.sampleCount / t.sampleRate);
}
function unavailable(status: 'missing' | 'refused', reason: string): Bank {
    return Object.freeze({ status, reason, markers: null });
}
function bank(status: S3SdPadFieldStatus, reason: string | null,
    markers: Marker[], timing: S3SdDisplayTiming | null, loop: boolean): Bank {
    if (status !== 'available') {
        assert.ok(status === 'missing' || status === 'refused');
        assert.ok(reason && markers.length === 0);
        return unavailable(status, reason);
    }
    assert.ok(timing && reason === null);
    const slots = new Set<number>();
    const within = (n: number): boolean => Number.isFinite(n) && n >= 0 && n <= timing.sampleCount;
    for (const m of markers) {
        assert.ok(Number.isInteger(m.slot) && m.slot >= 1 && m.slot <= 8 && !slots.has(m.slot));
        slots.add(m.slot);
        assert.ok(typeof m.label === 'string' && Buffer.byteLength(m.label, 'utf8') <= 1024);
        assert.match(m.colorHex, /^#[0-9a-f]{6}$/i);
        assert.ok(Number.isInteger(m.alpha) && m.alpha >= 0 && m.alpha <= 255);
        assert.ok(within(m.startSamples));
        assert.equal(m.startSeconds, m.startSamples / timing.sampleRate);
        if (loop) {
            assert.ok(m.endSamples !== null && within(m.endSamples) && m.endSamples > m.startSamples);
            assert.equal(m.endSeconds, m.endSamples / timing.sampleRate);
        } else {
            assert.equal(m.endSamples, null);
            assert.equal(m.endSeconds, null);
        }
        Object.freeze(m);
    }
    return Object.freeze({ status, reason: null, markers: Object.freeze(markers) });
}
function project(entry: S3SdDisplayPadEntry, legacy: S3LegacyCompatibility): CompanionTrack {
    const m = entry.metadata;
    assert.equal(m.provenance, 'SD_IMAGE_DISPLAY_ONLY');
    assert.ok(Number.isSafeInteger(m.sdTrackId) && m.sdTrackId >= 0);
    assert.ok(admitsS3LegacyPath(m.networkPath, legacy));
    assert.ok(validText(m.title) && validText(m.artist) && (m.album === null || validText(m.album)));
    const common = {
        sdTrackId: m.sdTrackId, networkPath: m.networkPath,
        title: m.title, artist: m.artist, album: m.album, performanceStatus: m.performanceStatus
    };
    const p = entry.pads;
    if (p === null) {
        assert.ok(m.performanceStatus === 'missing' || m.performanceStatus === 'ambiguous');
        const status = m.performanceStatus === 'missing' ? 'missing' : 'refused';
        const reason = `performance_${m.performanceStatus}`;
        return Object.freeze({
            ...common, timingStatus: status, timingReason: reason,
            timing: null, cues: unavailable(status, reason), loops: unavailable(status, reason)
        });
    }
    assert.equal(m.performanceStatus, 'unique');
    assert.equal(p.provenance, 'SD_IMAGE_DISPLAY_ONLY');
    const timing = p.timing === null ? null : Object.freeze({ ...p.timing });
    if (p.timingStatus === 'available') {
        assert.ok(timing && p.timingReason === null);
        validateTiming(timing);
    } else {
        assert.ok((p.timingStatus === 'missing' || p.timingStatus === 'refused') && timing === null && p.timingReason);
    }
    assert.equal(p.cues.status === 'available', p.cues.slots !== null);
    assert.equal(p.loops.status === 'available', p.loops.slots !== null);
    if (p.cues.slots !== null) {
        assert.equal(p.cues.slots.length, 8);
        p.cues.slots.forEach((c, i) => {
            assert.equal(c.slot, i + 1);
            assert.ok(c.state === 'empty' || c.state === 'saved');
        });
    }
    if (p.loops.slots !== null) {
        assert.equal(p.loops.slots.length, 8);
        p.loops.slots.forEach((l, i) => {
            assert.equal(l.slot, i + 1);
            assert.ok(l.state === 'empty' || l.state === 'saved');
        });
    }
    const cues = (p.cues.slots ?? []).filter(c => c.state === 'saved').map<Marker>(c => {
        assert.ok(c.sampleOffset !== null && c.seconds !== null);
        return {
            slot: c.slot, label: c.label, colorHex: c.colorHex, alpha: c.alpha,
            startSamples: c.sampleOffset, endSamples: null, startSeconds: c.seconds, endSeconds: null
        };
    });
    const loops = (p.loops.slots ?? []).filter(l => l.state === 'saved').map<Marker>(l => {
        assert.ok(l.startSamples !== null && l.endSamples !== null && l.startSeconds !== null && l.endSeconds !== null);
        return {
            slot: l.slot, label: l.label, colorHex: l.colorHex, alpha: l.alpha,
            startSamples: l.startSamples, endSamples: l.endSamples, startSeconds: l.startSeconds, endSeconds: l.endSeconds
        };
    });
    return Object.freeze({
        ...common, timingStatus: p.timingStatus, timingReason: p.timingReason, timing,
        cues: bank(p.cues.status, p.cues.reason, cues, timing, false),
        loops: bank(p.loops.status, p.loops.reason, loops, timing, true)
    });
}

// Takes the catalog and its original image hash from one prepared SD image.
// Caller must establish current session ownership before invoking this function.
export function buildS3RecordingMetadataCompanion(binding: S3RecordingMetadataBinding,
    catalog: S3SdDisplayPadList, legacy = S3_PROCESS_LEGACY_CONTEXT): S3RecordingMetadataCompanion {
    assert.match(binding.recordingFilename, NAME);
    assert.ok(Number.isSafeInteger(binding.sourceSessionToken) && binding.sourceSessionToken > 0);
    assert.match(binding.imageSha256, /^[a-f0-9]{64}$/);
    assert.ok(legacy.status === 'configured', 'Legacy configuration unavailable');
    const entries = catalog.list();
    assert.ok(entries.length <= MAX_TRACKS);
    const paths = new Set<string>();
    const ids = new Set<number>();
    const tracks = entries.map(entry => {
        const track = project(entry, legacy);
        const key = track.networkPath.normalize('NFC').toLowerCase();
        assert.ok(!paths.has(key) && !ids.has(track.sdTrackId), 'Ambiguous companion track.');
        paths.add(key); ids.add(track.sdTrackId);
        return track;
    });
    return Object.freeze({
        format: 'StageS3-recording-metadata', version: 1,
        provenance: 'SD_IMAGE_DISPLAY_ONLY', recordingFilename: binding.recordingFilename,
        sourceSessionToken: binding.sourceSessionToken, imageSha256: binding.imageSha256,
        tracks: Object.freeze(tracks)
    });
}

export function serializeS3RecordingMetadataCompanion(binding: S3RecordingMetadataBinding,
    catalog: S3SdDisplayPadList, legacy = S3_PROCESS_LEGACY_CONTEXT): string {
    const json = JSON.stringify(buildS3RecordingMetadataCompanion(binding, catalog, legacy)) + '\n';
    assert.ok(Buffer.byteLength(json, 'utf8') <= MAX_BYTES, 'Companion exceeds byte limit.');
    return json;
}

function test(): void {
    const legacy = fixtureLegacyContext(), ROOT = legacy.root;
    const buildFixture = (binding: S3RecordingMetadataBinding, catalog: S3SdDisplayPadList) => buildS3RecordingMetadataCompanion(binding, catalog, legacy);
    const serializeFixture = (binding: S3RecordingMetadataBinding, catalog: S3SdDisplayPadList) => serializeS3RecordingMetadataCompanion(binding, catalog, legacy);
    const binding = {
        recordingFilename: 'StageS3-2001-02-02T01-02-03-004Z-ab0005.jsonl',
        sourceSessionToken: 17, imageSha256: 'a'.repeat(64)
    };
    const entry = (id: number): S3SdDisplayPadEntry => ({
        metadata: {
            sdTrackId: id, networkPath: ROOT + `Track-${id}.flac`, title: `Track ${id}`,
            artist: 'Fixture', album: null, performanceStatus: 'unique', hasTrackData: true,
            hasQuickCues: true, hasLoops: true, provenance: 'SD_IMAGE_DISPLAY_ONLY'
        },
        pads: {
            provenance: 'SD_IMAGE_DISPLAY_ONLY', timingStatus: 'available', timingReason: null,
            timing: { sampleRate: 48000, sampleCount: 4800000, durationSeconds: 100 },
            cues: {
                status: 'available', reason: null, slots: Array.from({ length: 8 }, (_, i) => ({
                    slot: i + 1, state: i === 0 ? 'saved' as const : 'empty' as const,
                    label: i === 0 ? 'Drop' : '', colorHex: '#aa66ff', alpha: 255,
                    seconds: i === 0 ? 4 : null, sampleOffset: i === 0 ? 192000 : null
                }))
            },
            loops: {
                status: 'available', reason: null, slots: Array.from({ length: 8 }, (_, i) => ({
                    slot: i + 1, state: 'empty' as const, label: '', colorHex: '#22bb88', alpha: 255,
                    startSeconds: null as number | null, endSeconds: null as number | null,
                    startSamples: null as number | null, endSamples: null as number | null
                }))
            }
        }
    });
    const first = entry(1);
    const second = entry(2);
    const refused: S3SdDisplayPadEntry = {
        ...second, pads: {
            ...second.pads!,
            loops: { status: 'refused', reason: 'invalid_bank_structure_or_range', slots: null }
        }
    };
    const third = entry(3);
    const missing: S3SdDisplayPadEntry = {
        metadata: {
            ...third.metadata,
            performanceStatus: 'missing', hasTrackData: false, hasQuickCues: false, hasLoops: false
        }, pads: null
    };
    const snapshot = buildFixture(binding, { list: () => [first, refused, missing] });
    assert.equal(snapshot.version, 1);
    assert.equal(snapshot.recordingFilename, binding.recordingFilename);
    assert.equal(snapshot.sourceSessionToken, 17);
    assert.equal(snapshot.imageSha256, binding.imageSha256);
    assert.equal(snapshot.tracks[0].cues.markers?.[0].startSeconds, 4);
    assert.deepEqual(snapshot.tracks[0].loops.markers, []);
    assert.equal(snapshot.tracks[1].loops.markers, null);
    assert.equal(snapshot.tracks[1].loops.status, 'refused');
    assert.equal(snapshot.tracks[2].timingStatus, 'missing');
    assert.equal(snapshot.tracks[2].cues.markers, null);
    assert.ok(Object.isFrozen(snapshot.tracks[0].cues.markers?.[0]));
    const saved = entry(4);
    const slots = saved.pads!.loops.slots!.map((l, i) => i === 5 ? {
        ...l,
        state: 'saved' as const, label: '4', startSamples: 384000, endSamples: 576000,
        startSeconds: 8, endSeconds: 12
    } : l);
    const withLoop: S3SdDisplayPadEntry = {
        ...saved, pads: {
            ...saved.pads!,
            loops: { ...saved.pads!.loops, slots }
        }
    };
    const json = serializeFixture(binding, { list: () => [first, refused, missing, withLoop] });
    const roundTrip = JSON.parse(json) as S3RecordingMetadataCompanion;
    assert.equal(roundTrip.tracks[3].loops.markers?.[0].slot, 6);
    assert.equal(roundTrip.tracks[3].loops.markers?.[0].endSeconds, 12);
    assert.equal(roundTrip.tracks[3].loops.markers?.[0].label, '4');
    console.log('F9C6B1 recording binding and saved marker snapshot: PASS');
    console.log('F9C6B1 empty, missing and refused metadata: PASS');
    assert.throws(() => buildFixture({ ...binding, recordingFilename: '../other.jsonl' }, { list: () => [first] }));
    assert.throws(() => buildFixture({ ...binding, sourceSessionToken: 0 }, { list: () => [first] }));
    assert.throws(() => buildFixture({ ...binding, imageSha256: 'invalid' }, { list: () => [first] }));
    assert.throws(() => buildFixture(binding, { list: () => [first, first] }));
    const badLoop: S3SdDisplayPadEntry = {
        ...withLoop, pads: {
            ...withLoop.pads!, loops: {
                ...withLoop.pads!.loops, slots: slots.map((l, i) => i === 5 ? { ...l, endSeconds: 13 } : l)
            }
        }
    };
    assert.throws(() => buildFixture(binding, { list: () => [badLoop] }));
    const library = Array.from({ length: 570 }, (_, i) => entry(i));
    const large = serializeFixture(binding, { list: () => library });
    assert.equal((JSON.parse(large) as S3RecordingMetadataCompanion).tracks.length, 570);
    console.log(`F9C6B1 binding refusal and 570-track snapshot: PASS (${Buffer.byteLength(large)} bytes; hardware NONE)`);
}
if (require.main === module) {
    try { test(); }
    catch (error) {
        console.error('F9C6B1 metadata companion FAILED:', error);
        process.exitCode = 1;
    }
}
