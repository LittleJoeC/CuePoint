import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as zlib from 'node:zlib';

import Database from 'better-sqlite3-multiple-ciphers';

// Stage S3-F6A1: experimental, in-memory, read-only Engine DJ snapshots.
// No StageLinQ connection, dashboard integration, persisted cache or writes.
const MAX_UNPACKED_BYTES = 64 * 1024;
const MAX_GRID_MARKERS = 1024;
const PAD_SLOTS = 8;

type TrackRow = {
    id: number;
    title: string | null;
    artist: string | null;
    filename: string | null;
    originDatabaseUuid: string | null;
    originTrackId: number | null;
    length: number | null;
    bpmAnalyzed: number | null;
    trackData: Buffer | null;
    beatData: Buffer | null;
    quickCues: Buffer | null;
    loops: Buffer | null;
};

export type S3CachedGridMarker = Readonly<{
    sampleOffset: number;
    beatNumber: number;
    beatsToNext: number;
    unknownValue: number;
}>;

export type S3CachedGridSegment = Readonly<{
    fromBeat: number;
    toBeat: number;
    startSeconds: number;
    endSeconds: number;
    bpm: number;
}>;

export type S3CachedBeatGrid = Readonly<{
    markers: readonly S3CachedGridMarker[];
    segments: readonly S3CachedGridSegment[];
}>;

export type S3CachedCue = Readonly<{
    slot: number;
    state: 'saved' | 'empty';
    label: string;
    seconds: number | null;
    sampleOffset: number | null;
    colorHex: string;
    alpha: number;
}>;

export type S3CachedLoop = Readonly<{
    slot: number;
    state: 'saved' | 'empty' | 'partial';
    label: string;
    startSeconds: number | null;
    endSeconds: number | null;
    startSamples: number | null;
    endSamples: number | null;
    colorHex: string;
    alpha: number;
}>;

export type S3CachedTrackSnapshot = Readonly<{
    originDatabaseUuid: string;
    originTrackId: number;
    localTrackId: number;
    artist: string;
    title: string;
    filename: string;
    sampleRate: number;
    sampleCount: number;
    durationSeconds: number;
    metadataDurationSeconds: number | null;
    analyzedBpm: number | null;
    defaultGrid: S3CachedBeatGrid;
    adjustedGrid: S3CachedBeatGrid;
    gridPreference: 'adjusted_candidate_unverified';
    stageLinqIdentity: 'not_verified';
    hotCues: readonly S3CachedCue[];
    mainCue: Readonly<{
        adjusted: boolean;
        adjustedSeconds: number;
        defaultSeconds: number;
    }>;
    loops: readonly S3CachedLoop[];
    diagnostics: Readonly<{
        differentGrids: boolean;
        beatGridTrailingBytes: number;
        quickCueTrailingBytes: number;
        partialLoopSlots: number;
    }>;
}>;

type ParsedTiming = { sampleRate: number; sampleCount: number };
type ParsedBeatData = {
    sampleRate: number;
    sampleCount: number;
    flag: number;
    defaultGrid: S3CachedBeatGrid;
    adjustedGrid: S3CachedBeatGrid;
    trailingBytes: number;
};
type ParsedQuickCues = {
    cues: readonly S3CachedCue[];
    mainCue: S3CachedTrackSnapshot['mainCue'];
    trailingBytes: number;
};

function verifySqliteHeader(databasePath: string): void {
    const handle = fs.openSync(databasePath, 'r');
    try {
        const header = Buffer.alloc(100);
        const count = fs.readSync(handle, header, 0, 100, 0);
        if (count !== 100 ||
            header.toString('ascii', 0, 16) !== 'SQLite format 3\0') {
            throw new Error('Not a supported SQLite database.');
        }
        // Fail closed rather than risk opening WAL/sidecar files.
        if (header[18] !== 1 || header[19] !== 1) {
            throw new Error('Database is not in rollback-journal mode.');
        }
    } finally {
        fs.closeSync(handle);
    }
}

function unpack(blob: Buffer, minimum = 16): Buffer {
    if (blob.length < 6) throw new Error('Compressed field is truncated.');
    const expected = blob.readUInt32BE(0);
    if (expected < minimum || expected > MAX_UNPACKED_BYTES) {
        throw new Error(`Unreasonable uncompressed length ${expected}.`);
    }
    const raw = zlib.inflateSync(blob.subarray(4), {
        maxOutputLength: MAX_UNPACKED_BYTES
    });
    if (raw.length !== expected) {
        throw new Error('Compressed-field length mismatch.');
    }
    return raw;
}

function readTiming(blob: Buffer): ParsedTiming {
    const raw = unpack(blob);
    const sampleRate = raw.readDoubleBE(0);
    const sampleCountBig = raw.readBigUInt64BE(8);
    if (!Number.isInteger(sampleRate) || sampleRate < 8000 ||
        sampleRate > 384000 || sampleCountBig === 0n ||
        sampleCountBig > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error('Unsupported trackData sample timing.');
    }
    return { sampleRate, sampleCount: Number(sampleCountBig) };
}

function readGrid(raw: Buffer, start: number, sampleRate: number): { grid: S3CachedBeatGrid; next: number } {
    if (start + 8 > raw.length) throw new Error('Truncated grid header.');
    const countBig = raw.readBigInt64BE(start);
    if (countBig < 2n || countBig > BigInt(MAX_GRID_MARKERS)) {
        throw new Error(`Unsupported marker count ${countBig}.`);
    }
    const count = Number(countBig);
    let position = start + 8;
    if (count * 24 > raw.length - position) {
        throw new Error('Truncated grid markers.');
    }
    const markers: S3CachedGridMarker[] = [];
    for (let i = 0; i < count; i++) {
        const beatBig = raw.readBigInt64LE(position + 8);
        if (beatBig < BigInt(Number.MIN_SAFE_INTEGER) ||
            beatBig > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new Error('Grid beat number exceeds safe integer range.');
        }
        const marker: S3CachedGridMarker = {
            sampleOffset: raw.readDoubleLE(position),
            beatNumber: Number(beatBig),
            beatsToNext: raw.readInt32LE(position + 16),
            unknownValue: raw.readInt32LE(position + 20)
        };
        if (!Number.isFinite(marker.sampleOffset)) {
            throw new Error('Non-finite grid marker position.');
        }
        markers.push(marker);
        position += 24;
    }

    const segments: S3CachedGridSegment[] = [];
    for (let i = 0; i + 1 < markers.length; i++) {
        const first = markers[i];
        const second = markers[i + 1];
        const sampleSpan = second.sampleOffset - first.sampleOffset;
        if (sampleSpan <= 0 || first.beatsToNext <= 0 ||
            second.beatNumber - first.beatNumber !== first.beatsToNext) {
            throw new Error('Discontinuous beat grid.');
        }
        const bpm = 60 * sampleRate * first.beatsToNext / sampleSpan;
        if (!Number.isFinite(bpm) || bpm <= 0) {
            throw new Error('Invalid beat-grid segment tempo.');
        }
        segments.push({
            fromBeat: first.beatNumber,
            toBeat: second.beatNumber,
            startSeconds: first.sampleOffset / sampleRate,
            endSeconds: second.sampleOffset / sampleRate,
            bpm
        });
    }
    return { grid: { markers, segments }, next: position };
}

function readBeatData(blob: Buffer): ParsedBeatData {
    const raw = unpack(blob, 33);
    const sampleRate = raw.readDoubleBE(0);
    const sampleCount = raw.readDoubleBE(8);
    const flag = raw.readUInt8(16);
    if (!Number.isInteger(sampleRate) || sampleRate < 8000 ||
        sampleRate > 384000 || !Number.isFinite(sampleCount) ||
        sampleCount <= 0 || flag !== 1) {
        throw new Error('Unsupported beatData timing or unset grid.');
    }
    const original = readGrid(raw, 17, sampleRate);
    const adjusted = readGrid(raw, original.next, sampleRate);
    return {
        sampleRate, sampleCount, flag,
        defaultGrid: original.grid,
        adjustedGrid: adjusted.grid,
        trailingBytes: raw.length - adjusted.next
    };
}

function colorHex(red: number, green: number, blue: number): string {
    return '#' + [red, green, blue]
        .map(v => v.toString(16).padStart(2, '0')).join('');
}

function readQuickCues(blob: Buffer, timing: ParsedTiming): ParsedQuickCues {
    const raw = unpack(blob, 25);
    if (raw.readBigUInt64BE(0) !== BigInt(PAD_SLOTS)) {
        throw new Error('Unsupported quick-cue slot count.');
    }
    const cues: S3CachedCue[] = [];
    let position = 8;
    for (let slot = 1; slot <= PAD_SLOTS; slot++) {
        if (position + 1 > raw.length) throw new Error('Truncated cue label.');
        const labelLength = raw.readUInt8(position++);
        const after = PAD_SLOTS - slot;
        const remaining = labelLength + 12 + after * 13 + 17;
        if (remaining > raw.length - position) {
            throw new Error(`Truncated quick cue ${slot}.`);
        }
        const label = raw.subarray(position, position + labelLength)
            .toString('utf8');
        position += labelLength;
        const sampleOffset = raw.readDoubleBE(position);
        position += 8;
        const alpha = raw.readUInt8(position++);
        const red = raw.readUInt8(position++);
        const green = raw.readUInt8(position++);
        const blue = raw.readUInt8(position++);

        const empty = sampleOffset === -1 && label.length === 0;
        if (!empty && (!Number.isFinite(sampleOffset) ||
            sampleOffset < 0 ||
            sampleOffset > timing.sampleCount + timing.sampleRate)) {
            throw new Error(`Invalid quick-cue position at slot ${slot}.`);
        }
        cues.push({
            slot, state: empty ? 'empty' : 'saved', label,
            sampleOffset: empty ? null : sampleOffset,
            seconds: empty ? null : sampleOffset / timing.sampleRate,
            colorHex: colorHex(red, green, blue), alpha
        });
    }
    if (raw.length - position < 17) {
        throw new Error('Truncated main-cue footer.');
    }
    const adjustedSamples = raw.readDoubleBE(position);
    position += 8;
    const flag = raw.readUInt8(position++);
    const defaultSamples = raw.readDoubleBE(position);
    position += 8;
    if ((flag !== 0 && flag !== 1) ||
        !Number.isFinite(adjustedSamples) ||
        !Number.isFinite(defaultSamples)) {
        throw new Error('Invalid main-cue footer.');
    }
    return {
        cues,
        mainCue: {
            adjusted: flag === 1,
            adjustedSeconds: adjustedSamples / timing.sampleRate,
            defaultSeconds: defaultSamples / timing.sampleRate
        },
        trailingBytes: raw.length - position
    };
}

function readLoops(blob: Buffer, timing: ParsedTiming):
    readonly S3CachedLoop[] {
    if (blob.length < 8 || blob.readBigUInt64LE(0) !== BigInt(PAD_SLOTS)) {
        throw new Error('Unsupported saved-loop slot count.');
    }
    const loops: S3CachedLoop[] = [];
    let position = 8;
    for (let slot = 1; slot <= PAD_SLOTS; slot++) {
        if (position >= blob.length) throw new Error('Truncated loop label.');
        const labelLength = blob.readUInt8(position++);
        if (labelLength + 22 > blob.length - position) {
            throw new Error(`Truncated saved loop ${slot}.`);
        }
        const label = blob.subarray(position, position + labelLength)
            .toString('utf8');
        position += labelLength;
        const start = blob.readDoubleLE(position);
        position += 8;
        const end = blob.readDoubleLE(position);
        position += 8;
        const startFlag = blob.readUInt8(position++);
        const endFlag = blob.readUInt8(position++);
        const alpha = blob.readUInt8(position++);
        const red = blob.readUInt8(position++);
        const green = blob.readUInt8(position++);
        const blue = blob.readUInt8(position++);

        const saved = startFlag === 1 && endFlag === 1 &&
            Number.isFinite(start) && Number.isFinite(end) &&
            start >= 0 && end > start &&
            end <= timing.sampleCount + timing.sampleRate;
        const empty = startFlag === 0 && endFlag === 0 &&
            start === -1 && end === -1;
        const state: S3CachedLoop['state'] =
            saved ? 'saved' : empty ? 'empty' : 'partial';
        loops.push({
            slot, state, label,
            startSamples: saved ? start : null,
            endSamples: saved ? end : null,
            startSeconds: saved ? start / timing.sampleRate : null,
            endSeconds: saved ? end / timing.sampleRate : null,
            colorHex: colorHex(red, green, blue), alpha
        });
    }
    if (position !== blob.length) {
        throw new Error('Saved-loop structure has trailing bytes.');
    }
    return loops;
}

function gridsDiffer(a: S3CachedBeatGrid, b: S3CachedBeatGrid): boolean {
    if (a.markers.length !== b.markers.length) return true;
    return a.markers.some((m, i) => {
        const n = b.markers[i];
        return m.sampleOffset !== n.sampleOffset ||
            m.beatNumber !== n.beatNumber ||
            m.beatsToNext !== n.beatsToNext ||
            m.unknownValue !== n.unknownValue;
    });
}

function requiredText(value: string | null, field: string): string {
    if (value === null || value.trim().length === 0) {
        throw new Error(`Missing track ${field}.`);
    }
    return value;
}

export function buildS3CachedTrackSnapshot(
    row: TrackRow
): S3CachedTrackSnapshot {
    if (!Number.isSafeInteger(row.id) || row.id < 0 ||
        row.originTrackId === null ||
        !Number.isSafeInteger(row.originTrackId) ||
        row.originTrackId < 0) {
        throw new Error('Missing or unsupported track identity.');
    }
    const requiredBlobs = [row.trackData, row.beatData,
    row.quickCues, row.loops];
    if (!requiredBlobs.every(blob => Buffer.isBuffer(blob))) {
        throw new Error('One or more performance BLOBs are missing.');
    }
    const timing = readTiming(row.trackData as Buffer);
    const beat = readBeatData(row.beatData as Buffer);
    if (beat.sampleRate !== timing.sampleRate ||
        Math.abs(beat.sampleCount - timing.sampleCount) > 1) {
        throw new Error('trackData and beatData timing disagree.');
    }
    const cues = readQuickCues(row.quickCues as Buffer, timing);
    const loops = readLoops(row.loops as Buffer, timing);
    return {
        originDatabaseUuid: requiredText(
            row.originDatabaseUuid, 'origin database UUID'),
        originTrackId: row.originTrackId,
        localTrackId: row.id,
        artist: requiredText(row.artist, 'artist'),
        title: requiredText(row.title, 'title'),
        filename: requiredText(row.filename, 'filename'),
        sampleRate: timing.sampleRate,
        sampleCount: timing.sampleCount,
        durationSeconds: timing.sampleCount / timing.sampleRate,
        metadataDurationSeconds: row.length,
        analyzedBpm: row.bpmAnalyzed,
        defaultGrid: beat.defaultGrid,
        adjustedGrid: beat.adjustedGrid,
        gridPreference: 'adjusted_candidate_unverified',
        stageLinqIdentity: 'not_verified',
        hotCues: cues.cues,
        mainCue: cues.mainCue,
        loops,
        diagnostics: {
            differentGrids: gridsDiffer(beat.defaultGrid, beat.adjustedGrid),
            beatGridTrailingBytes: beat.trailingBytes,
            quickCueTrailingBytes: cues.trailingBytes,
            partialLoopSlots: loops.filter(loop => loop.state === 'partial').length
        }
    };
}

export { readTiming, readQuickCues, readLoops };
function fixtureCompressed(raw: Buffer): Buffer {
    const header = Buffer.alloc(4);
    header.writeUInt32BE(raw.length, 0);
    return Buffer.concat([header, zlib.deflateSync(raw)]);
}

function makeSyntheticRow(): TrackRow {
    const rate = 48000;
    const samples = 4_800_000;
    const trackData = Buffer.alloc(16);
    trackData.writeDoubleBE(rate, 0);
    trackData.writeBigUInt64BE(BigInt(samples), 8);

    const beatData = Buffer.alloc(33 + 2 * (8 + 2 * 24));
    beatData.writeDoubleBE(rate, 0);
    beatData.writeDoubleBE(samples, 8);
    beatData.writeUInt8(1, 16);
    let p = 17;
    for (const span of [16, 32]) {
        beatData.writeBigInt64BE(2n, p);
        p += 8;
        for (const [beat, at, count] of [
            [-4, -48000, span],
            [span - 4, 96000, 0]
        ]) {
            beatData.writeDoubleLE(at, p);
            beatData.writeBigInt64LE(BigInt(beat), p + 8);
            beatData.writeInt32LE(count, p + 16);
            beatData.writeInt32LE(0, p + 20);
            p += 24;
        }
    }

    const cueParts: Buffer[] = [];
    const countCue = Buffer.alloc(8);
    countCue.writeBigUInt64BE(8n);
    cueParts.push(countCue);
    for (let slot = 1; slot <= 8; slot++) {
        const label = slot === 1 ? Buffer.from('Cue 1') : Buffer.alloc(0);
        const b = Buffer.alloc(1 + label.length + 12);
        b.writeUInt8(label.length, 0);
        label.copy(b, 1);
        b.writeDoubleBE(slot === 1 ? 48000 : -1, 1 + label.length);
        b.writeUInt8(255, 1 + label.length + 8);
        cueParts.push(b);
    }
    const footer = Buffer.alloc(17);
    footer.writeDoubleBE(4800, 0);
    footer.writeUInt8(0, 8);
    footer.writeDoubleBE(4800, 9);
    cueParts.push(footer);

    const loopParts: Buffer[] = [];
    const countLoop = Buffer.alloc(8);
    countLoop.writeBigUInt64LE(8n);
    loopParts.push(countLoop);
    for (let slot = 1; slot <= 8; slot++) {
        const label = slot === 8 ? Buffer.from('64 (I)') : Buffer.alloc(0);
        const b = Buffer.alloc(1 + label.length + 22);
        b.writeUInt8(label.length, 0);
        label.copy(b, 1);
        const offset = 1 + label.length;
        b.writeDoubleLE(slot === 8 ? 96000 : -1, offset);
        b.writeDoubleLE(slot === 8 ? 864000 : -1, offset + 8);
        b.writeUInt8(slot === 8 ? 1 : 0, offset + 16);
        b.writeUInt8(slot === 8 ? 1 : 0, offset + 17);
        loopParts.push(b);
    }
    return {
        id: 1, originTrackId: 1,
        originDatabaseUuid: 'fixture-library',
        artist: 'Synthetic', title: 'Track', filename: 'track.flac',
        length: 100, bpmAnalyzed: 128,
        trackData: fixtureCompressed(trackData),
        beatData: fixtureCompressed(beatData),
        quickCues: fixtureCompressed(Buffer.concat(cueParts)),
        loops: Buffer.concat(loopParts)
    };
}

function runSyntheticControls(): void {
    const row = makeSyntheticRow();
    const snapshot = buildS3CachedTrackSnapshot(row);
    assert.equal(snapshot.adjustedGrid.segments.length, 1);
    assert.equal(snapshot.hotCues.length, 8);
    assert.equal(snapshot.hotCues[0].label, 'Cue 1');
    assert.equal(snapshot.hotCues[0].seconds, 1);
    assert.equal(snapshot.hotCues[5].state, 'empty');
    assert.equal(snapshot.loops.length, 8);
    assert.equal(snapshot.loops[5].state, 'empty'); // Loop 6 is optional.
    assert.equal(snapshot.loops[7].label, '64 (I)');
    assert.equal(snapshot.diagnostics.differentGrids, true);
    assert.equal(snapshot.stageLinqIdentity, 'not_verified');
    assert.equal(snapshot.mainCue.defaultSeconds, 0.1);
    assert.throws(() => buildS3CachedTrackSnapshot({
        ...row, quickCues: null
    }));
    assert.throws(() => buildS3CachedTrackSnapshot({
        ...row, beatData: Buffer.from('invalid')
    }));
    assert.throws(() => buildS3CachedTrackSnapshot({
        ...row, originDatabaseUuid: null
    }));
    console.log('Synthetic controls: PASS (assembly, labels, empty slot 6, timing, rejection)');
}

function describe(snapshot: S3CachedTrackSnapshot): void {
    const savedCues = snapshot.hotCues.filter(cue => cue.state === 'saved');
    const savedLoops = snapshot.loops.filter(loop => loop.state === 'saved');
    console.log('');
    console.log(`Track ${snapshot.localTrackId}: ${snapshot.artist} - ${snapshot.title}`);
    console.log(`  Origin: ${snapshot.originDatabaseUuid} / ${snapshot.originTrackId}`);
    console.log(`  Audio: ${snapshot.sampleRate} Hz, ` +
        `${snapshot.durationSeconds.toFixed(3)} s`);
    console.log(`  Analyzed BPM: ${snapshot.analyzedBpm ?? 'unavailable'}`);
    console.log(`  Grids: default=${snapshot.defaultGrid.markers.length} markers; ` +
        `adjusted=${snapshot.adjustedGrid.markers.length} markers; ` +
        `different=${snapshot.diagnostics.differentGrids}`);
    console.log(`  Adjusted segments (BPM): ` +
        snapshot.adjustedGrid.segments
            .map(seg => seg.bpm.toFixed(4)).join(', '));
    console.log(`  Hot cues: ${savedCues.length}/8; ` +
        `main cue=${snapshot.mainCue.defaultSeconds.toFixed(3)} s`);
    console.log(`  Saved loops: ${savedLoops.length}/8; ` +
        `Loop 6=${snapshot.loops[5].state}`);
    console.log(`  Saved labels: cues=[${savedCues.map(x => x.label).join(' | ')}]`);
    console.log(`                loops=[${savedLoops.map(x => x.label).join(' | ')}]`);
    console.log(`  Diagnostics: partial loops=${snapshot.diagnostics.partialLoopSlots}; ` +
        `beat extra=${snapshot.diagnostics.beatGridTrailingBytes} bytes; ` +
        `cue extra=${snapshot.diagnostics.quickCueTrailingBytes} bytes`);
    console.log('  Authority: offline snapshot only; StageLinQ identity unverified');
}

function main(): void {
    console.log('Stage S3-F6A1 - Cached Track Snapshot Assembly');
    console.log('------------------------------------------------');
    console.log('Hardware: NONE; cache: MEMORY ONLY; reports: NONE');
    runSyntheticControls();
    if(process.argv.includes('--offline-only'))return;
    const databasePath=process.argv[2], ids=process.argv.slice(3).map(Number);
    assert.ok(databasePath && ids.length>0 && ids.length<=200 && ids.every(id=>Number.isSafeInteger(id)&&id>0), 'Supply database path and explicit Track IDs.');
    verifySqliteHeader(databasePath);

    const db = new Database(databasePath, {
        readonly: true, fileMustExist: true, timeout: 1000
    });
    const cache = new Map<string, S3CachedTrackSnapshot>();
    try {
        if (!db.readonly) throw new Error('Database is not read-only.');
        db.pragma('query_only = ON');
        console.log('Database: READ ONLY; query_only: ON');

        const statement = db.prepare(`
            SELECT t.id, t.artist, t.title, t.filename, t.length,
                   t.bpmAnalyzed, t.originDatabaseUuid, t.originTrackId,
                   p.trackData, p.beatData, p.quickCues, p.loops
            FROM Track AS t
            LEFT JOIN PerformanceData AS p ON p.trackId = t.id
            WHERE t.id = ?
        `);
        for (const id of ids) {
            const row = statement.get(id) as TrackRow | undefined;
            if (row === undefined) throw new Error(`Missing Track ${id}.`);
            const snapshot = buildS3CachedTrackSnapshot(row);
            const key = `${snapshot.originDatabaseUuid}/${snapshot.originTrackId}`;
            if (cache.has(key)) throw new Error('Duplicate cached origin identity.');
            cache.set(key, snapshot);
            describe(snapshot);
        }
    } finally {
        db.close();
        console.log('');
        console.log('Database connection closed.');
    }
    console.log(`In-memory snapshots assembled: ${cache.size}`);
    console.log('No cache files written; no live device identity established.');
    console.log('No changes to dashboard, StageLinQ source code or production contracts.');
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error('Stage S3-F6A1 FAILED:', error);
        process.exitCode = 1;
    }
}
