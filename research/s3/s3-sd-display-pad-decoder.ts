import * as assert from 'node:assert/strict';
import * as zlib from 'node:zlib';
import { readTiming, readQuickCues, readLoops } from './s3-cached-track-snapshot';
import type { S3CachedCue, S3CachedLoop } from './s3-cached-track-snapshot';

// F9C6A2: saved display metadata only. No beatData, live clock,
// local backup, hardware, grid selection, or database writes.
export type S3SdPadFieldStatus = 'available' | 'missing' | 'refused';
export type S3SdDisplayBank<T> = Readonly<{
    status: S3SdPadFieldStatus;
    slots: readonly T[] | null;
    reason: string | null;
}>;
export type S3SdDisplayTiming = Readonly<{
    sampleRate: number;
    sampleCount: number;
    durationSeconds: number;
}>;
export type S3SdDisplayPads = Readonly<{
    provenance: 'SD_IMAGE_DISPLAY_ONLY';
    timingStatus: S3SdPadFieldStatus;
    timing: S3SdDisplayTiming | null;
    timingReason: string | null;
    cues: S3SdDisplayBank<S3CachedCue>;
    loops: S3SdDisplayBank<S3CachedLoop>;
}>;
export type S3SdPadFields = Readonly<{
    trackData: unknown;
    quickCues: unknown;
    loops: unknown;
}>;

const MAX_FIELD_BYTES = 128 * 1024;

function absent(value: unknown): boolean {
    return value === null || value === undefined;
}
function boundedBlob(value: unknown): value is Buffer {
    return Buffer.isBuffer(value) && value.length > 0 && value.length <= MAX_FIELD_BYTES;
}
function unavailable<T>(status: 'missing' | 'refused', reason: string): S3SdDisplayBank<T> {
    return Object.freeze({ status, slots: null, reason });
}
function decodeBank<T>(blob: unknown, timing: S3SdDisplayTiming | null,
    decode: (bytes: Buffer, timing: S3SdDisplayTiming) => readonly T[]): S3SdDisplayBank<T> {
    if (absent(blob)) return unavailable('missing', 'field_missing');
    if (!boundedBlob(blob)) return unavailable('refused', 'invalid_field_blob');
    if (timing === null) return unavailable('refused', 'track_timing_unavailable');
    try {
        const slots = decode(blob, timing);
        return Object.freeze({ status: 'available', slots: Object.freeze([...slots]), reason: null });
    } catch {
        return unavailable('refused', 'invalid_bank_structure_or_range');
    }
}
function validSeconds(value: number | null, duration: number): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= duration;
}
function cueSlots(blob: Buffer, timing: S3SdDisplayTiming): readonly S3CachedCue[] {
    const { cues } = readQuickCues(blob, timing);
    assert.equal(cues.length, 8);
    return cues.map((cue, index) => {
        assert.equal(cue.slot, index + 1);
        assert.ok(cue.state === 'empty' || (cue.state === 'saved' &&
            validSeconds(cue.seconds, timing.durationSeconds)));
        return Object.freeze({ ...cue });
    });
}
function loopSlots(blob: Buffer, timing: S3SdDisplayTiming): readonly S3CachedLoop[] {
    const loops = readLoops(blob, timing);
    assert.equal(loops.length, 8);
    return loops.map((loop, index) => {
        assert.equal(loop.slot, index + 1);
        // A partial slot is not an empty slot. Withhold this bank rather
        // than inventing a loop boundary; the cue bank remains independent.
        assert.ok(loop.state === 'empty' || (loop.state === 'saved' &&
            validSeconds(loop.startSeconds, timing.durationSeconds) &&
            validSeconds(loop.endSeconds, timing.durationSeconds) &&
            loop.endSeconds > loop.startSeconds));
        return Object.freeze({ ...loop });
    });
}
export function decodeS3SdDisplayPads(fields: S3SdPadFields): S3SdDisplayPads {
    let timing: S3SdDisplayTiming | null = null;
    let timingStatus: S3SdPadFieldStatus = 'refused';
    let timingReason: string | null = 'invalid_track_timing';
    if (absent(fields.trackData)) {
        timingStatus = 'missing';
        timingReason = 'field_missing';
    } else if (boundedBlob(fields.trackData)) {
        try {
            const parsed = readTiming(fields.trackData);
            timing = Object.freeze({ ...parsed, durationSeconds: parsed.sampleCount / parsed.sampleRate });
            timingStatus = 'available';
            timingReason = null;
        } catch { /* Keep timing refused; never supply a guessed rate. */ }
    }
    return Object.freeze({
        provenance: 'SD_IMAGE_DISPLAY_ONLY', timingStatus, timing, timingReason,
        cues: decodeBank(fields.quickCues, timing, cueSlots),
        loops: decodeBank(fields.loops, timing, loopSlots)
    });
}

// Synthetic Engine DJ fields following the established snapshot decoder's
// format. No database or controller access is required by these tests.
function compressed(raw: Buffer): Buffer {
    const header = Buffer.alloc(4);
    header.writeUInt32BE(raw.length);
    return Buffer.concat([header, zlib.deflateSync(raw)]);
}
function fixture(saved = true): { trackData: Buffer; quickCues: Buffer; loops: Buffer } {
    const timing = Buffer.alloc(16);
    timing.writeDoubleBE(48000, 0);
    timing.writeBigUInt64BE(4800000n, 8);
    const cueHeader = Buffer.alloc(8);
    cueHeader.writeBigUInt64BE(8n);
    const loopHeader = Buffer.alloc(8);
    loopHeader.writeBigUInt64LE(8n);
    const cues = [cueHeader];
    const loops = [loopHeader];
    for (let slot = 1; slot <= 8; slot++) {
        const hasCue = saved && slot === 1;
        const cueLabel = Buffer.from(hasCue ? 'Drop' : '');
        const cue = Buffer.alloc(1 + cueLabel.length + 12);
        cue[0] = cueLabel.length;
        cueLabel.copy(cue, 1);
        const c = 1 + cueLabel.length;
        cue.writeDoubleBE(hasCue ? 192000 : -1, c);
        cue.set([255, 170, 102, 255], c + 8);
        cues.push(cue);
        const hasLoop = saved && slot === 6;
        const loopLabel = Buffer.from(hasLoop ? '4' : '');
        const loop = Buffer.alloc(1 + loopLabel.length + 22);
        loop[0] = loopLabel.length;
        loopLabel.copy(loop, 1);
        const l = 1 + loopLabel.length;
        loop.writeDoubleLE(hasLoop ? 384000 : -1, l);
        loop.writeDoubleLE(hasLoop ? 576000 : -1, l + 8);
        loop.set([hasLoop ? 1 : 0, hasLoop ? 1 : 0, 255, 34, 187, 136], l + 16);
        loops.push(loop);
    }
    cues.push(Buffer.alloc(17));
    return {
        trackData: compressed(timing), quickCues: compressed(Buffer.concat(cues)),
        loops: Buffer.concat(loops)
    };
}
function test(): void {
    const row = fixture();
    const valid = decodeS3SdDisplayPads(row);
    assert.equal(valid.timingStatus, 'available');
    assert.deepEqual(valid.timing, { sampleRate: 48000, sampleCount: 4800000, durationSeconds: 100 });
    assert.equal(valid.cues.status, 'available');
    assert.equal(valid.loops.status, 'available');
    assert.equal(valid.cues.slots?.length, 8);
    assert.equal(valid.loops.slots?.length, 8);
    assert.equal(valid.cues.slots?.[0].label, 'Drop');
    assert.equal(valid.cues.slots?.[0].seconds, 4);
    assert.equal(valid.cues.slots?.[0].colorHex, '#aa66ff');
    assert.equal(valid.loops.slots?.[5].label, '4');
    assert.equal(valid.loops.slots?.[5].startSeconds, 8);
    assert.equal(valid.loops.slots?.[5].endSeconds, 12);
    assert.equal(valid.loops.slots?.[5].colorHex, '#22bb88');
    console.log('F9C6A2 saved cue/loop decoding without beatData: PASS');
    for (const bad of [Buffer.alloc(1), Buffer.alloc(MAX_FIELD_BYTES + 1), 'invalid']) {
        const badCues = decodeS3SdDisplayPads({ ...row, quickCues: bad });
        assert.equal(badCues.cues.status, 'refused');
        assert.equal(badCues.cues.slots, null);
        assert.deepEqual(badCues.loops, valid.loops);
        const badLoops = decodeS3SdDisplayPads({ ...row, loops: bad });
        assert.equal(badLoops.loops.status, 'refused');
        assert.deepEqual(badLoops.cues, valid.cues);
    }
    const partial = Buffer.from(row.loops);
    // Five empty slots are 23 bytes each; slot 6 has a one-byte label.
    partial[8 + 5 * 23 + 2 + 17] = 0;
    assert.equal(decodeS3SdDisplayPads({ ...row, loops: partial }).loops.status, 'refused');
    assert.deepEqual(decodeS3SdDisplayPads({ ...row, loops: partial }).cues, valid.cues);
    const outOfRange = Buffer.from(row.loops);
    outOfRange.writeDoubleLE(4800001, 8 + 5 * 23 + 2 + 8);
    assert.equal(decodeS3SdDisplayPads({ ...row, loops: outOfRange }).loops.status, 'refused');
    console.log('F9C6A2 independent bank refusal and strict marker bounds: PASS');
    const empty = decodeS3SdDisplayPads(fixture(false));
    assert.equal(empty.cues.status, 'available');
    assert.equal(empty.loops.status, 'available');
    assert.ok(empty.cues.slots?.every(c => c.state === 'empty'));
    assert.ok(empty.loops.slots?.every(l => l.state === 'empty'));
    const missing = decodeS3SdDisplayPads({ ...row, quickCues: null, loops: null });
    assert.equal(missing.cues.status, 'missing');
    assert.equal(missing.loops.status, 'missing');
    for (const badTiming of [null, Buffer.alloc(1)]) {
        const result = decodeS3SdDisplayPads({ ...row, trackData: badTiming });
        assert.equal(result.timing, null);
        assert.equal(result.cues.status, 'refused');
        assert.equal(result.loops.status, 'refused');
    }
    console.log('F9C6A2 empty/missing distinction and timing refusal: PASS (hardware NONE)');
}
if (require.main === module) {
    try { test(); }
    catch (error) {
        console.error('F9C6A2 display pad decoder FAILED:', error);
        process.exitCode = 1;
    }
}
