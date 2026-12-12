import { fixtureLegacyContext } from './s3-legacy-compatibility-fixture';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { inspectS3RecordingHealth } from './s3-recording-health-inspection';
import type { S3RecordingHealthInspection } from './s3-recording-health-inspection';

const NAME = 'StageS3-2001-02-03T02-03-04-005Z-ab0011';
const legacy = fixtureLegacyContext(), DEVICE = legacy.identity.deviceToken;
const START = { kind: 'recordingStarted', generation: 1, sourceSessionToken: 2,
    format: 'StageS1-compatible-telemetry', localElapsedNs: '0' };
const CONNECTED = { kind: 'connected', generation: 1, deviceToken: DEVICE, bootstrapSnapshot: true, localElapsedNs: '0' };
const BEAT = { kind: 'beatInfo', generation: 1, deviceToken: DEVICE, localElapsedNs: '1000000000' };
function finish(count: number) { return { kind: 'finished', generation: 1, recordsBeforeFinish: count, localElapsedNs: '2000000000' }; }
function encode(rows: readonly object[]): string { return rows.map(x => JSON.stringify(x)).join('\n') + '\n'; }
function inspected(result: S3RecordingHealthInspection): Extract<S3RecordingHealthInspection, { status: 'inspected' }> {
    if (result.status !== 'inspected') throw new Error('Expected inspection: ' + result.reason);
    return result;
}
function snapshot(dir: string): string {
    return JSON.stringify(fs.readdirSync(dir, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name)).map(e =>
        [e.name, e.isDirectory() ? snapshot(path.join(dir,e.name)) : fs.readFileSync(path.join(dir,e.name)).toString('base64')]));
}
function test(): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-r7b1-health-'));
    try {
        const dir = path.join(root, NAME), file = path.join(dir, NAME + '.jsonl');
        fs.mkdirSync(dir);
        fs.writeFileSync(file, encode([START, CONNECTED, BEAT, finish(3)]));
        const initial = snapshot(root);
        let report = inspected(inspectS3RecordingHealth(root, file, undefined, legacy));
        assert.equal(report.layout, 'grouped');
        assert.equal(report.telemetry.events, 4);
        assert.equal(report.telemetry.durationNs, '2000000000');
        assert.equal(report.telemetry.sha256, createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
        assert.equal(report.strictTelemetry.completion, 'completed');
        assert.equal(report.companions.summary?.metadataStatus, 'missing');
        assert.equal(report.audioDiscovery.status, 'missing');
        assert.equal(report.calibration, 'not_inspected');
        assert.equal(report.audioValidation, 'not_inspected');
        assert.equal(snapshot(root), initial);
        assert.ok(!JSON.stringify(report).includes(root));
        console.log('R7B1 completed recording, exact scan identity and read-only evidence: PASS');

        fs.writeFileSync(file, encode([START, CONNECTED, BEAT]));
        report = inspected(inspectS3RecordingHealth(root, file, undefined, legacy));
        assert.equal(report.strictTelemetry.completion, 'interrupted');
        assert.equal(report.telemetry.hasFinalFinishMarker, false);
        fs.writeFileSync(file, encode([START, CONNECTED, BEAT]).trimEnd());
        report = inspected(inspectS3RecordingHealth(root, file, undefined, legacy));
        assert.equal(report.strictTelemetry.completion, 'unverified');
        fs.writeFileSync(file, encode([START, CONNECTED, BEAT, finish(99)]));
        report = inspected(inspectS3RecordingHealth(root, file, undefined, legacy));
        assert.equal(report.telemetry.hasFinalFinishMarker, true);
        assert.equal(report.strictTelemetry.completion, 'unverified');
        fs.writeFileSync(file, encode([START, CONNECTED, BEAT]) + '{bad');
        assert.equal(inspectS3RecordingHealth(root, file, undefined, legacy).status, 'refused');
        fs.writeFileSync(file, Buffer.concat([Buffer.from(encode([START, CONNECTED, BEAT])), Buffer.from([0xff, 10])]));
        assert.equal(inspectS3RecordingHealth(root, file, undefined, legacy).status, 'refused');
        console.log('R7B1 interrupted, incomplete boundary, invalid finish, malformed JSON and UTF-8: PASS');

        const metaName = NAME + '.metadata.json';
        const meta = Buffer.from(JSON.stringify({ format: 'StageS3-recording-metadata', version: 1,
            provenance: 'SD_IMAGE_DISPLAY_ONLY', recordingFilename: NAME + '.jsonl', sourceSessionToken: 2,
            imageSha256: 'a'.repeat(64), tracks: [] }) + '\n');
        fs.writeFileSync(path.join(dir, metaName), meta);
        const boot = { kind: 'bootstrapSnapshot', generation: 1, sourceSessionToken: 2, sourceDeviceToken: DEVICE,
            bootstrapSnapshot: true, schema: 'StageS3-F9C4A3-bootstrap-v1', localElapsedNs: '0', recordingMetadata: {
                status: 'saved', filename: metaName, sha256: createHash('sha256').update(meta).digest('hex'),
                bytes: meta.length, reason: null as null } };
        fs.writeFileSync(file, encode([START, CONNECTED, boot, BEAT, finish(4)]));
        report = inspected(inspectS3RecordingHealth(root, file, undefined, legacy));
        assert.equal(report.companions.summary?.metadataVersion, 1);
        assert.equal(report.companions.summary?.metadataStatus, 'available');
        assert.equal(report.companions.summary?.artworkStatus, 'missing');
        fs.writeFileSync(path.join(dir, metaName), '{}');
        assert.equal(inspected(inspectS3RecordingHealth(root, file, undefined, legacy)).companions.summary?.metadataStatus, 'refused');
        fs.writeFileSync(file, encode([START, CONNECTED, { ...boot, recordingMetadata: { ...boot.recordingMetadata, version: 2 } }, BEAT, finish(4)]));
        report = inspected(inspectS3RecordingHealth(root, file, undefined, legacy));
        assert.equal(report.companions.summary?.metadataStatus, 'refused');
        assert.notEqual(report.companions.summary?.metadataVersion, 1);
        console.log('R7B1 legacy metadata dispatch, missing artwork, corruption and no unsafe v2 fallback: PASS');

        // Deliberately invalid contents: extension discovery is NOT validation.
        fs.writeFileSync(path.join(dir, 'Mix.wav'), 'not audio');
        fs.writeFileSync(path.join(dir, 'Other.mp3'), 'not audio');
        report = inspected(inspectS3RecordingHealth(root, file, undefined, legacy));
        assert.equal(report.audioDiscovery.status, 'ambiguous');
        report = inspected(inspectS3RecordingHealth(root, file, 'Mix.wav'));
        assert.equal(report.audioDiscovery.selected?.filename, 'Mix.wav');
        assert.equal(report.audioValidation, 'not_inspected');
        assert.equal(inspected(inspectS3RecordingHealth(root, file, '../Mix.wav')).audioDiscovery.status, 'refused');
        assert.equal(inspected(inspectS3RecordingHealth(root, file, 'Other.mp3')).audioDiscovery.selected?.formatHint, 'mp3');
        const before = snapshot(root);
        inspected(inspectS3RecordingHealth(root, file, undefined, legacy));
        assert.equal(snapshot(root), before);
        console.log('R7B1 ambiguous audio, exact selection, traversal refusal and no playback promotion: PASS');

        const flat = path.join(root, 'StageS3-legacy.jsonl');
        fs.writeFileSync(flat, encode([START, CONNECTED, BEAT, finish(3)]));
        report = inspected(inspectS3RecordingHealth(root, flat));
        assert.equal(report.layout, 'legacy_flat');
        assert.equal(report.audioDiscovery.reason, 'legacy_flat_recording');
        assert.equal(inspectS3RecordingHealth(root, 'relative.jsonl').status, 'refused');
        assert.equal(inspectS3RecordingHealth(dir, flat).status, 'refused');
        const nested = path.join(dir, 'nested'); fs.mkdirSync(nested);
        const nestedFile = path.join(nested, NAME + '.jsonl'); fs.copyFileSync(file, nestedFile);
        assert.equal(inspectS3RecordingHealth(root, nestedFile).status, 'refused');
        const empty = path.join(root, 'StageS3-empty.jsonl'); fs.writeFileSync(empty, '');
        assert.equal(inspectS3RecordingHealth(root, empty).status, 'refused');
        const target = path.join(root, 'target'); fs.mkdirSync(target);
        const linkName = 'StageS3-2002-01-24T05-17-24-177Z-abcdef';
        fs.copyFileSync(file, path.join(target, linkName + '.jsonl'));
        const link = path.join(root, linkName);
        fs.symlinkSync(target, link, 'junction');
        try { assert.equal(inspectS3RecordingHealth(root, path.join(link, linkName + '.jsonl')).status, 'refused'); }
        finally { fs.unlinkSync(link); }
        console.log('R7B1 legacy flat compatibility, invalid path, empty file and directory junction refusal: PASS');
        console.log('Stage S3-R7B1 recording health inspection: PASS (hardware NONE)');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
if (require.main === module) {
    try { test(); } catch (error) { console.error('Stage S3-R7B1 FAILED:', error); process.exitCode = 1; }
}
