import * as assert from 'node:assert/strict';
import type { S3SyncCalibration } from './s3-recording-sync-contract';
import { S3_MAX_RECORDING_DURATION_NS } from './s3-recording-capacity';

// F9C8D4A: pure, unsaved manual offset editing. No filesystem access,
// session admission, playback changes, or promotion to a validated binding.
// The existing sync contract remains responsible for final validation/save.
const NS = 1_000_000_000n;
const MAX_TIME = S3_MAX_RECORDING_DURATION_NS;

export type S3ManualOffsetCalibration = Readonly<{
    method: 'manual_offset'; offsetNs: string; rateCorrectionPpb: 0;
}>;
export type S3ManualOffsetDraft = Readonly<{
    status: 'preview_only';
    calibration: S3ManualOffsetCalibration;
    overlapStartNs: string;
    overlapEndNs: string;
    overlapDurationNs: string;
}>;
export type S3ManualOffsetBounds = Readonly<{
    telemetryDurationNs: string;
    sampleFrames: number;
    sampleRate: number;
}>;

function duration(value: string): bigint {
    assert.ok(typeof value === 'string' && /^[1-9]\d{0,17}$/.test(value), 'Invalid telemetry duration.');
    const ns = BigInt(value);
    assert.ok(ns <= MAX_TIME, 'Telemetry duration exceeds supported limit.');
    return ns;
}

// Accept exact decimal seconds, not exponent notation or rounded floats.
// Keep nanosecond precision and normalize negative zero.
export function parseS3ManualOffsetSeconds(value: string): bigint {
    assert.ok(typeof value === 'string' && value.length <= 32, 'Invalid offset.');
    const m = /^([+-]?)(\d{1,5})(?:\.(\d{1,9}))?$/.exec(value.trim());
    assert.ok(m, 'Enter signed decimal seconds with up to nine fractional digits.');
    const magnitude = BigInt(m[2]) * NS + BigInt((m[3] ?? '').padEnd(9, '0'));
    const offset = m[1] === '-' ? -magnitude : magnitude;
    assert.ok(offset >= -MAX_TIME && offset <= MAX_TIME, 'Offset exceeds supported limit.');
    return offset;
}

export function formatS3ManualOffsetSeconds(offsetNs: bigint): string {
    assert.ok(typeof offsetNs === 'bigint' && offsetNs >= -MAX_TIME && offsetNs <= MAX_TIME);
    const magnitude = offsetNs < 0n ? -offsetNs : offsetNs;
    return (offsetNs < 0n ? '-' : '') + (magnitude / NS).toString() + '.' +
        (magnitude % NS).toString().padStart(9, '0');
}

export function createS3ManualOffsetDraft(bounds: S3ManualOffsetBounds,
    offsetNs: bigint): S3ManualOffsetDraft {
    const telemetryEnd = duration(bounds.telemetryDurationNs);
    assert.ok(Number.isSafeInteger(bounds.sampleFrames) && bounds.sampleFrames > 0 &&
        Number.isSafeInteger(bounds.sampleRate) && bounds.sampleRate >= 8000 && bounds.sampleRate <= 192000,
        'Invalid WAV timing bounds.');
    const audioEnd = BigInt(bounds.sampleFrames) * NS / BigInt(bounds.sampleRate);
    assert.ok(audioEnd > 0n && audioEnd <= MAX_TIME, 'Invalid WAV duration.');
    assert.ok(typeof offsetNs === 'bigint' && offsetNs >= -MAX_TIME && offsetNs <= MAX_TIME,
        'Offset exceeds supported limit.');
    // Manual offset is zero-drift: telemetry time = WAV time + offset.
    // Same half-open overlap convention as the existing sync contract.
    const mappedEnd = offsetNs + audioEnd;
    const start = offsetNs > 0n ? offsetNs : 0n;
    const end = mappedEnd < telemetryEnd ? mappedEnd : telemetryEnd;
    assert.ok(end > start, 'Audio and telemetry do not overlap.');
    const calibration: S3ManualOffsetCalibration = Object.freeze({
        method: 'manual_offset', offsetNs: offsetNs.toString(), rateCorrectionPpb: 0
    });
    // Compile-time compatibility with the existing persistent contract.
    const compatible: S3SyncCalibration = calibration;
    assert.equal(compatible.method, 'manual_offset');
    return Object.freeze({
        status: 'preview_only', calibration,
        overlapStartNs: start.toString(), overlapEndNs: end.toString(),
        overlapDurationNs: (end - start).toString()
    });
}

// Positive nudge moves WAV playback later on the telemetry timeline.
// No rounding accumulates when repeatedly adjusting by 1/10/100 ms.
export function nudgeS3ManualOffset(bounds: S3ManualOffsetBounds,
    currentOffsetNs: bigint, deltaMs: number): S3ManualOffsetDraft {
    assert.ok(typeof currentOffsetNs === 'bigint' && currentOffsetNs >= -MAX_TIME && currentOffsetNs <= MAX_TIME,
        'Invalid current offset.');
    assert.ok(Number.isSafeInteger(deltaMs), 'Nudge must be whole milliseconds.');
    return createS3ManualOffsetDraft(bounds, currentOffsetNs + BigInt(deltaMs) * 1_000_000n);
}

function test(): void {
    const bounds: S3ManualOffsetBounds = { telemetryDurationNs: '40000000000', sampleFrames: 1440000, sampleRate: 48000 };
    const offset = parseS3ManualOffsetSeconds('2.756099350');
    assert.equal(offset, 2756099350n);
    assert.equal(parseS3ManualOffsetSeconds('-2.756099350'), -offset);
    assert.equal(parseS3ManualOffsetSeconds('-0.000'), 0n);
    assert.equal(parseS3ManualOffsetSeconds(' +0.001 '), 1000000n);
    assert.equal(formatS3ManualOffsetSeconds(-offset), '-2.756099350');
    assert.equal(formatS3ManualOffsetSeconds(0n), '0.000000000');
    for (const invalid of ['', 'NaN', 'Infinity', '1e3', '0.0000000001', '21600.000000001', '1.2x'])
        assert.throws(() => parseS3ManualOffsetSeconds(invalid));
    console.log('F9C8D4A exact signed offset parsing and formatting: PASS');

    const positive = createS3ManualOffsetDraft(bounds, offset);
    assert.equal(positive.status, 'preview_only');
    assert.deepEqual(positive.calibration, { method: 'manual_offset', offsetNs: '2756099350', rateCorrectionPpb: 0 });
    assert.equal(positive.overlapStartNs, '2756099350');
    assert.equal(positive.overlapEndNs, '32756099350');
    assert.equal(positive.overlapDurationNs, '30000000000');
    const negative = createS3ManualOffsetDraft(bounds, -5n * NS);
    assert.equal(negative.overlapStartNs, '0');
    assert.equal(negative.overlapEndNs, '25000000000');
    assert.equal(createS3ManualOffsetDraft(bounds, 20n * NS).overlapDurationNs, '20000000000');
    assert.equal(createS3ManualOffsetDraft(bounds, 40n * NS - 1n).overlapDurationNs, '1');
    console.log('F9C8D4A positive/negative offset and overlap clipping: PASS');

    let current = offset;
    for (let i = 0; i < 1000; i++) current = BigInt(nudgeS3ManualOffset(bounds, current, 1).calibration.offsetNs);
    assert.equal(current, offset + NS);
    for (const delta of [-1000, 100, -100, 10, -10]) current = BigInt(nudgeS3ManualOffset(bounds, current, delta).calibration.offsetNs);
    assert.equal(current, offset);
    assert.equal(positive.calibration.offsetNs, offset.toString());
    assert.ok(Object.isFrozen(positive) && Object.isFrozen(positive.calibration));
    console.log('F9C8D4A exact reversible nudges and immutable preview: PASS');

    for (const invalid of [40n * NS, -30n * NS, 21601n * NS])
        assert.throws(() => createS3ManualOffsetDraft(bounds, invalid));
    for (const invalid of ['0', '-1', '01', '1e9', '21600000000001'])
        assert.throws(() => createS3ManualOffsetDraft({ ...bounds, telemetryDurationNs: invalid }, 0n));
    for (const rate of [0, 7999, 192001, 44100.5])
        assert.throws(() => createS3ManualOffsetDraft({ ...bounds, sampleRate: rate }, 0n));
    assert.throws(() => createS3ManualOffsetDraft({ ...bounds, sampleFrames: 0 }, 0n));
    assert.throws(() => nudgeS3ManualOffset(bounds, offset, 0.5));
    assert.throws(() => nudgeS3ManualOffset(bounds, offset, Infinity));
    assert.throws(() => nudgeS3ManualOffset(bounds, 39n * NS, 1000));
    console.log('F9C8D4A invalid timing, no-overlap and invalid nudge refusal: PASS (hardware NONE)');
    const sixHours: S3ManualOffsetBounds = { telemetryDurationNs: MAX_TIME.toString(),
        sampleFrames: 8000 * 21600, sampleRate: 8000 };
    assert.equal(parseS3ManualOffsetSeconds('21600'), MAX_TIME);
    assert.equal(parseS3ManualOffsetSeconds('-21600'), -MAX_TIME);
    assert.equal(createS3ManualOffsetDraft(sixHours, 0n).overlapDurationNs, MAX_TIME.toString());
    assert.equal(createS3ManualOffsetDraft(sixHours, MAX_TIME - 1n).overlapDurationNs, '1');
    assert.equal(createS3ManualOffsetDraft(sixHours, 18000n * NS).overlapDurationNs, (3600n * NS).toString());
    assert.throws(() => createS3ManualOffsetDraft(sixHours, MAX_TIME));
    assert.throws(() => createS3ManualOffsetDraft({ ...sixHours, sampleFrames: sixHours.sampleFrames + 1 }, 0n));
    console.log('R4B2A six-hour manual offsets, exact overlap and refusal: PASS (hardware NONE)');
}

if (require.main === module) {
    try { test(); }
    catch (error) { console.error('F9C8D4A manual offset draft FAILED:', error); process.exitCode = 1; }
}
