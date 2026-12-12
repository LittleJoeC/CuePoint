import { S3_PROCESS_LEGACY_CONTEXT } from './s3-legacy-compatibility';
import { fixtureLegacyContext } from './s3-legacy-compatibility-fixture';
import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { serializeS3RecordingMetadataCompanion } from './s3-recording-metadata-companion';
import type { S3SdDisplayPadList } from './s3-sd-display-types';
import { StageS3LiveEventRecorder } from './s3-live-event-recorder';

// F9C6B2: bounded local companion persistence. No controller or SD writes.
// The live caller supplies a catalog from the current source epoch only.
export type S3RecordingMetadataSource = Readonly<{
    sourceSessionToken: number;
    imageSha256: string;
    catalog: S3SdDisplayPadList;
}>;
export type S3RecordingMetadataReceipt = Readonly<{
    status: 'saved' | 'missing' | 'refused';
    filename: string | null;
    sha256: string | null;
    bytes: number;
    reason: string | null;
}>;
const NAME = /^StageS3-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{6}\.jsonl$/;

function unavailable(status: 'missing' | 'refused', reason: string): S3RecordingMetadataReceipt {
    return Object.freeze({ status, filename: null, sha256: null, bytes: 0, reason });
}

export function saveS3RecordingMetadataCompanion(directory: string,
    recordingFilename: string | null, sourceSessionToken: number,
    source: S3RecordingMetadataSource | null, legacy = S3_PROCESS_LEGACY_CONTEXT): S3RecordingMetadataReceipt {
    if (recordingFilename === null || !NAME.test(recordingFilename) ||
        !Number.isSafeInteger(sourceSessionToken) || sourceSessionToken < 1) {
        return unavailable('refused', 'invalid_recording_binding');
    }
    if (source === null) return unavailable('missing', 'current_sd_catalog_unavailable');
    if (source.sourceSessionToken !== sourceSessionToken) {
        return unavailable('refused', 'source_session_mismatch');
    }
    const filename = recordingFilename.replace(/\.jsonl$/, '.metadata.json');
    const destination = path.join(directory, filename);
    let fd: number | null = null;
    let created = false;
    try {
        // Only bind to an already-created regular local telemetry file.
        const stat = fs.lstatSync(path.join(directory, recordingFilename));
        if (!stat.isFile() || stat.isSymbolicLink()) {
            return unavailable('refused', 'telemetry_file_not_regular');
        }
        const text = serializeS3RecordingMetadataCompanion({
            recordingFilename,
            sourceSessionToken, imageSha256: source.imageSha256
        }, source.catalog, legacy);
        const bytes = Buffer.from(text, 'utf8');
        const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
        // Never replace a prior companion, even after a failed/repeated start.
        fd = fs.openSync(destination, 'wx', 0o600);
        created = true;
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = null;
        return Object.freeze({
            status: 'saved', filename, sha256,
            bytes: bytes.length, reason: null
        });
    } catch (error) {
        if (fd !== null) {
            try { fs.closeSync(fd); } catch { /* preserve original failure */ }
        }
        if (created) {
            try { fs.unlinkSync(destination); } catch { /* no receipt issued */ }
        }
        const code = (error as NodeJS.ErrnoException)?.code;
        return unavailable('refused', code === 'EEXIST' ? 'companion_already_exists' :
            'companion_validation_or_write_failed');
    }
}

async function test(): Promise<void> {
    const legacy = fixtureLegacyContext();
    const saveFixture = (dir: string, filename: string | null, token: number, source: S3RecordingMetadataSource | null) => saveS3RecordingMetadataCompanion(dir, filename, token, source, legacy);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-metadata-store-'));
    const recorder = new StageS3LiveEventRecorder(root);
    const source: S3RecordingMetadataSource = {
        sourceSessionToken: 17, imageSha256: 'a'.repeat(64),
        catalog: {
            list: () => [{
                metadata: {
                    sdTrackId: 1,
                    networkPath: legacy.root + 'Fixture.flac',
                    title: 'Fixture', artist: 'Synthetic', album: null,
                    performanceStatus: 'missing', hasTrackData: false,
                    hasQuickCues: false, hasLoops: false, provenance: 'SD_IMAGE_DISPLAY_ONLY'
                }, pads: null
            }]
        }
    };
    try {
        const started = recorder.start(17);
        const receipt = saveFixture(root, started.filename, 17, source);
        assert.equal(receipt.status, 'saved');
        assert.equal(receipt.filename, started.filename!.replace(/\.jsonl$/, '.metadata.json'));
        const file = path.join(root, receipt.filename!);
        const bytes = fs.readFileSync(file);
        assert.equal(bytes.length, receipt.bytes);
        assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), receipt.sha256);
        const parsed = JSON.parse(bytes.toString('utf8'));
        assert.equal(parsed.recordingFilename, started.filename);
        assert.equal(parsed.sourceSessionToken, 17);
        assert.equal(parsed.imageSha256, source.imageSha256);
        assert.equal(parsed.tracks[0].cues.status, 'missing');
        assert.equal(recorder.record('bootstrapSnapshot', { recordingMetadata: receipt }), true);
        assert.equal((await recorder.stop()).state, 'idle');
        const rows = fs.readFileSync(path.join(root, started.filename!), 'utf8').trimEnd()
            .split('\n').map(line => JSON.parse(line));
        assert.equal(rows[0].sourceSessionToken, 17);
        assert.deepEqual(rows[1].recordingMetadata, receipt);
        assert.equal(rows[2].kind, 'finished');
        console.log('F9C6B2 companion persistence, digest and telemetry binding: PASS');
        const collision = saveFixture(root, started.filename, 17, source);
        assert.equal(collision.reason, 'companion_already_exists');
        assert.deepEqual(fs.readFileSync(file), bytes);
        const second = recorder.start(18);
        assert.equal(saveFixture(root, second.filename, 18, source).reason,
            'source_session_mismatch');
        assert.equal(saveFixture(root, second.filename, 18, null).status, 'missing');
        assert.equal(saveFixture(root, '../escape.jsonl', 18, source).status, 'refused');
        assert.equal(saveFixture(root, second.filename, 18,
            { ...source, sourceSessionToken: 18, imageSha256: 'invalid' }).status, 'refused');
        assert.equal(fs.readdirSync(root).length, 3);
        assert.equal(recorder.record('bootstrapSnapshot', {
            recordingMetadata:
                saveFixture(root, second.filename, 18, null)
        }), true);
        assert.equal((await recorder.stop()).state, 'idle');
        assert.equal(fs.readdirSync(root).length, 3);
        console.log('F9C6B2 exclusive file, stale session and telemetry-only fallback: PASS (hardware NONE)');
    } finally {
        await recorder.stop();
        fs.rmSync(root, { recursive: true, force: true });
    }
}
if (require.main === module) {
    void test().catch(error => {
        console.error('F9C6B2 metadata store FAILED:', error);
        process.exitCode = 1;
    });
}
