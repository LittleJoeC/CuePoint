import * as assert from 'node:assert/strict';

// R4A: common target capacity for bounded Stage S3 telemetry consumers.
// Adopted reader-first. The recorder, recording discovery, and calibration
// consumers must not expose this capacity until their own R4 validation.
// The eager S2 reference parser is NOT a large-recording backend.
export const S3_MAX_TELEMETRY_BYTES = 2 * 1024 * 1024 * 1024;
export const S3_MAX_TELEMETRY_EVENTS = 8_000_000;
export const S3_MAX_RECORDING_SECONDS = 6 * 60 * 60;
export const S3_MAX_RECORDING_DURATION_NS = BigInt(S3_MAX_RECORDING_SECONDS) * 1_000_000_000n;
export const S3_TELEMETRY_SIZE_ERROR = 'Recording must be a nonempty regular file of at most 2 GiB.';

// All three limits include their exact upper boundary. The byte and event
// totals include the recording header and any final marker. The duration
// is elapsed replay time, not a wall-clock deadline. The recorder will
// reserve room for finalization separately in R5.
export function isS3TelemetrySizeSupported(bytes: bigint): boolean {
    return bytes > 0n && bytes <= BigInt(S3_MAX_TELEMETRY_BYTES);
}

function selfTest(): void {
    const max = BigInt(S3_MAX_TELEMETRY_BYTES);
    assert.equal(max, 2147483648n);
    assert.equal(S3_MAX_RECORDING_DURATION_NS, 21600000000000n);
    assert.equal(S3_MAX_TELEMETRY_EVENTS, 8_000_000);
    assert.ok(isS3TelemetrySizeSupported(1n));
    assert.ok(isS3TelemetrySizeSupported(256n * 1024n * 1024n + 1n));
    assert.ok(isS3TelemetrySizeSupported(max));
    assert.ok(!isS3TelemetrySizeSupported(0n));
    assert.ok(!isS3TelemetrySizeSupported(-1n));
    assert.ok(!isS3TelemetrySizeSupported(max + 1n));
    // Offsets and even physical line numbers (one byte per line in the
    // worst case) fit in the existing unsigned 32-bit index fields.
    assert.ok(max <= 0xffffffffn);
    console.log('R4A shared telemetry capacity and unsigned offset boundaries: PASS (hardware NONE)');
}

if (require.main === module) {
    try { selfTest(); }
    catch (error) { console.error('R4A capacity policy FAILED:', error); process.exitCode = 1; }
}
