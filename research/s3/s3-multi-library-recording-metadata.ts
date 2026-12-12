import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { parseS3LiveNetworkPath } from './s3-live-library-resolver';
import type { S3LibraryHandle } from './s3-multi-library-manager';
import type { S3RecordingMetadataCompanion } from './s3-recording-metadata-companion';
import type { S3SdDisplayPadEntry } from './s3-sd-display-types';

// F10D1: version 2 recording metadata, with independent mounted-library
// identity. Pure codec, no disk, hardware, local fallback or clock authority.
// Version 1 writer/reader remain unchanged. Trusted callers must establish
// live ownership before supplying snapshots; this codec cannot prove that.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
const NAME = /^StageS3-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{6}\.jsonl$/;
const MAX_LIBRARIES = 24;
const MAX_TRACKS = 50000;
export const MAX_S3_MULTI_LIBRARY_METADATA_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE = 128 * 1024 * 1024;
const MAX_TOTAL_IMAGE = 256 * 1024 * 1024;
type Track = S3RecordingMetadataCompanion['tracks'][number];
type Bank = Track['cues'];
type Marker = NonNullable<Bank['markers']>[number];
type Obj = Record<string, unknown>;
export type S3MultiLibraryRecordingBinding = Readonly<{
    recordingFilename: string; sourceSessionToken: number;
    deviceToken: string; librarySessionId: string;
}>;
export type S3RecordingLibraryMetadata = Readonly<{
    sourceName: string; revision: string; informationUuid: string | null;
    imageSha256: string; imageBytes: number; tracks: readonly Track[];
}>;
export type S3MultiLibraryRecordingMetadata = Readonly<S3MultiLibraryRecordingBinding & {
    format: 'StageS3-recording-metadata'; version: 2;
    provenance: 'SD_IMAGE_DISPLAY_ONLY'; timingAuthorized: false;
    libraries: readonly S3RecordingLibraryMetadata[];
}>;
export type S3RecordingLibraryInput = Readonly<{
    handle: S3LibraryHandle; entries: readonly S3SdDisplayPadEntry[];
}>;

function object(v: unknown, keys: readonly string[]): Obj {
    assert.ok(v !== null && typeof v === 'object' && !Array.isArray(v));
    const o = v as Obj;
    assert.equal(Object.keys(o).length, keys.length, 'Unexpected metadata fields');
    assert.ok(keys.every(k => Object.prototype.hasOwnProperty.call(o, k)), 'Missing metadata field');
    return o;
}
function text(v: unknown): v is string {
    return typeof v === 'string' && v.trim().length > 0 && v.length <= 2048 && !/[\x00-\x1f\x7f]/.test(v);
}
function uuid(v: unknown): v is string { return typeof v === 'string' && UUID.test(v); }
function hash(v: unknown): v is string { return typeof v === 'string' && HASH.test(v); }
function int(v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): v is number {
    return typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
}
function finite(v: unknown, min: number, max: number): v is number {
    return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
}
function key(v: string): string { return v.normalize('NFC').toLowerCase().normalize('NFC'); }
function checkBinding(b: S3MultiLibraryRecordingBinding): void {
    assert.ok(typeof b.recordingFilename === 'string' && NAME.test(b.recordingFilename));
    assert.ok(int(b.sourceSessionToken, 1) && uuid(b.deviceToken) && uuid(b.librarySessionId));
}
function sourceNameValid(name: unknown, deviceToken: string): name is string {
    if (typeof name !== 'string') return false;
    const parsed = parseS3LiveNetworkPath(`net://${deviceToken}/${name}/Engine Library/Music/fixture`);
    return parsed !== null && parsed.sourceName === name && parsed.deviceToken === deviceToken;
}
function absent(status: unknown, reason: unknown, value: unknown): void {
    assert.ok((status === 'missing' || status === 'refused') && text(reason) && value === null);
}
function validateBank(value: unknown, timing: Track['timing'], loop: boolean): Bank {
    const b = object(value, ['status', 'reason', 'markers']);
    if (b.status !== 'available') {
        absent(b.status, b.reason, b.markers);
    } else {
        assert.ok(timing && b.reason === null && Array.isArray(b.markers) && b.markers.length <= 8);
        const slots = new Set<number>();
        for (const row of b.markers) {
            const m = object(row, ['slot', 'label', 'colorHex', 'alpha', 'startSamples', 'endSamples', 'startSeconds', 'endSeconds']);
            assert.ok(int(m.slot, 1, 8) && !slots.has(m.slot)); slots.add(m.slot);
            assert.ok(typeof m.label === 'string' && Buffer.byteLength(m.label, 'utf8') <= 1024);
            assert.ok(typeof m.colorHex === 'string' && /^#[0-9a-f]{6}$/i.test(m.colorHex));
            assert.ok(int(m.alpha, 0, 255) && finite(m.startSamples, 0, timing.sampleCount));
            assert.equal(m.startSeconds, m.startSamples / timing.sampleRate);
            if (loop) {
                assert.ok(finite(m.endSamples, 0, timing.sampleCount) && m.endSamples > m.startSamples);
                assert.equal(m.endSeconds, m.endSamples / timing.sampleRate);
            } else { assert.equal(m.endSamples, null); assert.equal(m.endSeconds, null); }
            Object.freeze(m);
        }
        Object.freeze(b.markers);
    }
    return Object.freeze(b) as unknown as Bank;
}
function validateTrack(value: unknown, binding: S3MultiLibraryRecordingBinding, source: string,
    paths: Set<string>, ids: Set<number>): Track {
    const t = object(value, ['sdTrackId', 'networkPath', 'title', 'artist', 'album', 'performanceStatus',
        'timingStatus', 'timingReason', 'timing', 'cues', 'loops']);
    assert.ok(int(t.sdTrackId, 0) && !ids.has(t.sdTrackId), 'Duplicate track ID in library');
    assert.ok(typeof t.networkPath === 'string');
    const parsed = parseS3LiveNetworkPath(t.networkPath);
    assert.ok(parsed && parsed.deviceToken === binding.deviceToken && parsed.sourceName === source, 'Track outside library scope');
    const canonical = key(parsed.relativePath);
    assert.ok(!paths.has(canonical), 'Ambiguous track path in library');
    assert.ok(text(t.title) && text(t.artist) && (t.album === null || text(t.album)));
    assert.ok(t.performanceStatus === 'unique' || t.performanceStatus === 'missing' || t.performanceStatus === 'ambiguous');
    let timing: Track['timing'] = null;
    if (t.timingStatus === 'available') {
        const x = object(t.timing, ['sampleRate', 'sampleCount', 'durationSeconds']);
        assert.ok(t.timingReason === null && int(x.sampleRate, 8000, 384000) && int(x.sampleCount, 1));
        assert.equal(x.durationSeconds, x.sampleCount / x.sampleRate);
        timing = Object.freeze(x) as unknown as NonNullable<Track['timing']>;
    } else absent(t.timingStatus, t.timingReason, t.timing);
    const cues = validateBank(t.cues, timing, false), loops = validateBank(t.loops, timing, true);
    if (t.performanceStatus !== 'unique') {
        const status = t.performanceStatus === 'missing' ? 'missing' : 'refused';
        const reason = `performance_${t.performanceStatus}`;
        assert.equal(t.timingStatus, status); assert.equal(t.timingReason, reason);
        for (const bank of [cues, loops]) { assert.equal(bank.status, status); assert.equal(bank.reason, reason); }
    }
    ids.add(t.sdTrackId); paths.add(canonical);
    return Object.freeze(t) as unknown as Track;
}

// Both the writer and future replay reader use this one v2 validator.
// Scope, revision, UUID and digest are separate fields: equal digests/UUIDs
// never combine libraries or allow a track to escape its exact source.
function validate(value: unknown, binding: S3MultiLibraryRecordingBinding): S3MultiLibraryRecordingMetadata {
    checkBinding(binding);
    const m = object(value, ['format', 'version', 'provenance', 'timingAuthorized', 'recordingFilename',
        'sourceSessionToken', 'deviceToken', 'librarySessionId', 'libraries']);
    assert.equal(m.format, 'StageS3-recording-metadata'); assert.equal(m.version, 2);
    assert.equal(m.provenance, 'SD_IMAGE_DISPLAY_ONLY'); assert.equal(m.timingAuthorized, false);
    for (const field of ['recordingFilename', 'sourceSessionToken', 'deviceToken', 'librarySessionId'] as const)
        assert.equal(m[field], binding[field], 'Recording binding mismatch');
    assert.ok(Array.isArray(m.libraries) && m.libraries.length <= MAX_LIBRARIES);
    const names = new Set<string>(), revisions = new Set<string>();
    let totalTracks = 0, totalImage = 0;
    for (const row of m.libraries) {
        const l = object(row, ['sourceName', 'revision', 'informationUuid', 'imageSha256', 'imageBytes', 'tracks']);
        assert.ok(sourceNameValid(l.sourceName, binding.deviceToken) && !names.has(key(l.sourceName)), 'Ambiguous library source');
        assert.ok(uuid(l.revision) && !revisions.has(l.revision), 'Duplicate/invalid library revision');
        assert.ok(l.informationUuid === null || uuid(l.informationUuid));
        assert.ok(hash(l.imageSha256) && int(l.imageBytes, 512, MAX_IMAGE));
        totalImage += l.imageBytes; assert.ok(totalImage <= MAX_TOTAL_IMAGE);
        assert.ok(Array.isArray(l.tracks)); totalTracks += l.tracks.length; assert.ok(totalTracks <= MAX_TRACKS);
        const paths = new Set<string>(), ids = new Set<number>();
        for (const t of l.tracks) validateTrack(t, binding, l.sourceName, paths, ids);
        names.add(key(l.sourceName)); revisions.add(l.revision);
        Object.freeze(l.tracks); Object.freeze(l);
    }
    Object.freeze(m.libraries);
    return Object.freeze(m) as unknown as S3MultiLibraryRecordingMetadata;
}

function project(entry: S3SdDisplayPadEntry): Track {
    const m = entry.metadata, p = entry.pads;
    assert.equal(m.provenance, 'SD_IMAGE_DISPLAY_ONLY');
    const common = {
        sdTrackId: m.sdTrackId, networkPath: m.networkPath, title: m.title,
        artist: m.artist, album: m.album, performanceStatus: m.performanceStatus
    };
    if (p === null) {
        assert.ok(m.performanceStatus === 'missing' || m.performanceStatus === 'ambiguous');
        const status = m.performanceStatus === 'missing' ? 'missing' : 'refused';
        const reason = `performance_${m.performanceStatus}`;
        const bank: Bank = { status, reason, markers: null };
        return { ...common, timingStatus: status, timingReason: reason, timing: null, cues: bank, loops: { ...bank } };
    }
    assert.equal(m.performanceStatus, 'unique'); assert.equal(p.provenance, 'SD_IMAGE_DISPLAY_ONLY');
    function slots<T extends { slot: number; state: string }>(bank: { status: string; slots: readonly T[] | null }): readonly T[] | null {
        assert.equal(bank.status === 'available', bank.slots !== null);
        if (bank.slots === null) return null;
        assert.equal(bank.slots.length, 8);
        bank.slots.forEach((s, i) => { assert.equal(s.slot, i + 1); assert.ok(s.state === 'saved' || s.state === 'empty'); });
        return bank.slots;
    }
    const cues = slots(p.cues)?.filter(c => c.state === 'saved').map<Marker>(c => {
        assert.ok(c.sampleOffset !== null && c.seconds !== null);
        return {
            slot: c.slot, label: c.label, colorHex: c.colorHex, alpha: c.alpha,
            startSamples: c.sampleOffset, endSamples: null, startSeconds: c.seconds, endSeconds: null
        };
    }) ?? null;
    const loops = slots(p.loops)?.filter(l => l.state === 'saved').map<Marker>(l => {
        assert.ok(l.startSamples !== null && l.endSamples !== null && l.startSeconds !== null && l.endSeconds !== null);
        return {
            slot: l.slot, label: l.label, colorHex: l.colorHex, alpha: l.alpha,
            startSamples: l.startSamples, endSamples: l.endSamples, startSeconds: l.startSeconds, endSeconds: l.endSeconds
        };
    }) ?? null;
    return {
        ...common, timingStatus: p.timingStatus, timingReason: p.timingReason,
        timing: p.timing === null ? null : { ...p.timing },
        cues: { status: p.cues.status, reason: p.cues.reason, markers: cues },
        loops: { status: p.loops.status, reason: p.loops.reason, markers: loops }
    };
}

export function serializeS3MultiLibraryRecordingMetadata(binding: S3MultiLibraryRecordingBinding,
    inputs: readonly S3RecordingLibraryInput[]): string {
    checkBinding(binding); assert.ok(inputs.length <= MAX_LIBRARIES);
    let tracks = 0, estimatedBytes = 0;
    const libraries = inputs.map(({ handle, entries }): S3RecordingLibraryMetadata => {
        const s = handle.scope;
        assert.ok(handle.timingAuthorized === false && s.kind === 'remote' &&
            s.deviceToken === binding.deviceToken && s.sessionId === binding.librarySessionId, 'Non-current scope supplied');
        tracks += entries.length; assert.ok(tracks <= MAX_TRACKS);
        const rows = entries.map(e => {
            const row = project(e);
            // Count actual serialized bytes per row before accumulating the
            // complete JSON. The final exact envelope limit is checked below.
            estimatedBytes += Buffer.byteLength(JSON.stringify(row), 'utf8');
            assert.ok(estimatedBytes <= MAX_S3_MULTI_LIBRARY_METADATA_BYTES);
            return row;
        });
        return {
            sourceName: s.sourceName, revision: handle.revision, informationUuid: handle.informationUuid,
            imageSha256: handle.sha256, imageBytes: handle.imageBytes, tracks: rows
        };
    });
    const result = validate({
        format: 'StageS3-recording-metadata', version: 2,
        provenance: 'SD_IMAGE_DISPLAY_ONLY', timingAuthorized: false,
        recordingFilename: binding.recordingFilename, sourceSessionToken: binding.sourceSessionToken,
        deviceToken: binding.deviceToken, librarySessionId: binding.librarySessionId, libraries
    }, binding);
    const json = JSON.stringify(result) + '\n';
    assert.ok(Buffer.byteLength(json, 'utf8') <= MAX_S3_MULTI_LIBRARY_METADATA_BYTES);
    return json;
}

// Does not read files or verify the telemetry receipt's byte hash. The
// storage reader must verify that receipt BEFORE calling this pure decoder.
export function parseS3MultiLibraryRecordingMetadata(json: string, binding: S3MultiLibraryRecordingBinding): S3MultiLibraryRecordingMetadata {
    assert.ok(typeof json === 'string' && Buffer.byteLength(json, 'utf8') <= MAX_S3_MULTI_LIBRARY_METADATA_BYTES);
    return validate(JSON.parse(json) as unknown, binding);
}

function selfTest(): void {
    const b: S3MultiLibraryRecordingBinding = {
        recordingFilename: 'StageS3-2001-02-04T01-02-03-004Z-ab0004.jsonl',
        sourceSessionToken: 5, deviceToken: randomUUID(), librarySessionId: randomUUID()
    };
    const info = randomUUID();
    const handle = (sourceName: string): S3LibraryHandle => ({
        scope: {
            kind: 'remote', sessionId: b.librarySessionId,
            deviceToken: b.deviceToken, sourceName
        }, revision: randomUUID(), informationUuid: info,
        sha256: 'a'.repeat(64), imageBytes: 4096, timingAuthorized: false
    });
    const a = handle('Library A (SD)'), c = handle('Library B (SD)');
    const entry = (source: string, saved: boolean, id = 1): S3SdDisplayPadEntry => ({
        metadata: {
            sdTrackId: id, networkPath: `net://${b.deviceToken}/${source}/Engine Library/Music/Same.flac`,
            title: 'Same', artist: 'Fixture', album: null, performanceStatus: 'unique', hasTrackData: true,
            hasQuickCues: true, hasLoops: true, provenance: 'SD_IMAGE_DISPLAY_ONLY'
        },
        pads: {
            provenance: 'SD_IMAGE_DISPLAY_ONLY', timingStatus: 'available', timingReason: null,
            timing: { sampleRate: 48000, sampleCount: 4800000, durationSeconds: 100 },
            cues: {
                status: 'available', reason: null, slots: Array.from({ length: 8 }, (_, i) => ({
                    slot: i + 1, state: saved && i === 0 ? 'saved' as const : 'empty' as const,
                    label: saved && i === 0 ? 'Drop' : '', colorHex: '#aa66ff', alpha: 255,
                    seconds: saved && i === 0 ? 4 : null, sampleOffset: saved && i === 0 ? 192000 : null
                }))
            },
            loops: {
                status: 'available', reason: null, slots: Array.from({ length: 8 }, (_, i) => ({
                    slot: i + 1, state: saved && i === 5 ? 'saved' as const : 'empty' as const,
                    label: saved && i === 5 ? '4' : '', colorHex: '#22bb88', alpha: 255,
                    startSeconds: saved && i === 5 ? 8 : null, endSeconds: saved && i === 5 ? 12 : null,
                    startSamples: saved && i === 5 ? 384000 : null, endSamples: saved && i === 5 ? 576000 : null
                }))
            }
        }
    });
    const x = entry('Library A (SD)', true), y = entry('Library B (SD)', false);
    const inputs = [{ handle: a, entries: [x] }, { handle: c, entries: [y] }];
    const json = serializeS3MultiLibraryRecordingMetadata(b, inputs);
    const m = parseS3MultiLibraryRecordingMetadata(json, b);
    assert.equal(m.version, 2); assert.equal(m.timingAuthorized, false);
    const [first, second] = m.libraries;
    assert.equal(first.imageSha256, second.imageSha256); assert.equal(first.informationUuid, second.informationUuid);
    assert.equal(first.tracks[0].sdTrackId, second.tracks[0].sdTrackId);
    assert.notEqual(first.tracks[0].networkPath, second.tracks[0].networkPath);
    assert.equal(first.tracks[0].cues.markers?.[0].startSeconds, 4);
    assert.equal(first.tracks[0].loops.markers?.[0].slot, 6);
    assert.deepEqual(second.tracks[0].cues.markers, []); assert.deepEqual(second.tracks[0].loops.markers, []);
    assert.ok(Object.isFrozen(first.tracks[0].cues.markers?.[0]));
    assert.ok(Object.isFrozen(m.libraries) && Object.isFrozen(first.tracks) && !Object.isFrozen(x.metadata));
    console.log('Independent library identity, overlapping IDs/paths/hashes, saved and empty banks: PASS');
    const missing: S3SdDisplayPadEntry = {
        metadata: {
            ...x.metadata, sdTrackId: 2,
            networkPath: x.metadata.networkPath.replace('Same.flac', 'Missing.flac'), performanceStatus: 'missing',
            hasTrackData: false, hasQuickCues: false, hasLoops: false
        }, pads: null
    };
    const refused: S3SdDisplayPadEntry = { ...x, pads: { ...x.pads!, loops: { status: 'refused', reason: 'invalid_bank_structure_or_range', slots: null } } };
    const partial = parseS3MultiLibraryRecordingMetadata(serializeS3MultiLibraryRecordingMetadata(b,
        [{ handle: a, entries: [refused, missing] }]), b);
    assert.equal(partial.libraries[0].tracks[0].cues.status, 'available');
    assert.equal(partial.libraries[0].tracks[0].loops.status, 'refused');
    assert.equal(partial.libraries[0].tracks[1].timingStatus, 'missing');
    assert.equal(partial.libraries[0].tracks[1].cues.markers, null);
    console.log('Independent refused/missing fields and available-empty banks: PASS');
    assert.throws(() => serializeS3MultiLibraryRecordingMetadata(b, [{ handle: a, entries: [y] }]));
    assert.throws(() => serializeS3MultiLibraryRecordingMetadata(b, [{ handle: a, entries: [x, x] }]));
    assert.throws(() => serializeS3MultiLibraryRecordingMetadata(b, [{
        handle: a, entries: [x, {
            ...x, metadata: {
                ...x.metadata, sdTrackId: 2, networkPath: x.metadata.networkPath.replace('Same.flac', 'same.flac')
            }
        }]
    }]));
    assert.throws(() => serializeS3MultiLibraryRecordingMetadata(b, [...inputs, { handle: handle('library a (sd)'), entries: [] }]));
    assert.throws(() => serializeS3MultiLibraryRecordingMetadata(b, [{ handle: { ...a, scope: { kind: 'local', configurationId: randomUUID() } }, entries: [x] }]));
    assert.throws(() => serializeS3MultiLibraryRecordingMetadata({ ...b, librarySessionId: randomUUID() }, inputs));
    assert.throws(() => parseS3MultiLibraryRecordingMetadata(json, { ...b, sourceSessionToken: 6 }));
    assert.throws(() => parseS3MultiLibraryRecordingMetadata(json, { ...b, recordingFilename: '../other.jsonl' }));
    for (const change of [(v: any) => { v.version = 1; }, (v: any) => { v.timingAuthorized = true; },
    (v: any) => { v.libraries[0].tracks[0].loops.markers[0].endSeconds = 99; },
    (v: any) => { v.libraries[0].tracks[0].extra = true; },
    (v: any) => { v.libraries[0].tracks[0].networkPath = y.metadata.networkPath; },
    (v: any) => { v.libraries[1].revision = v.libraries[0].revision; }]) {
        const tampered = JSON.parse(json); change(tampered);
        assert.throws(() => parseS3MultiLibraryRecordingMetadata(JSON.stringify(tampered), b));
    }
    assert.throws(() => parseS3MultiLibraryRecordingMetadata(' '.repeat(MAX_S3_MULTI_LIBRARY_METADATA_BYTES + 1), b));
    assert.throws(() => serializeS3MultiLibraryRecordingMetadata(b, [{ handle: a, entries: Array(50001).fill(x) }]));
    console.log('Scope, duplicate/collision, binding, malformed/tampered data and bounds refusal: PASS');
    console.log('S3-F10D1 multi-library recording metadata codec: PASS (hardware NONE)');
}
if (require.main === module) { try { selfTest(); } catch (error) { console.error(error); process.exitCode = 1; } }
