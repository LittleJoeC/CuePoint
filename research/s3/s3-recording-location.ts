import * as assert from 'node:assert/strict';
import * as path from 'node:path';

// F9C6B2A: one Windows recording root for live recording and offline replay.
// F9C9C: the managed desktop child receives an explicit drive-qualified root.
// Do not create directories here. No silent fallback to the repository.
// Hardware-free tests use their existing explicitly supplied temporary paths.
export function getS3RecordingRoot(platform: NodeJS.Platform = process.platform,
    desktop: boolean = process.argv.includes('--desktop'),
    configured: string | undefined = process.env.S3_DESKTOP_RECORDING_ROOT): string {
    if (platform !== 'win32') {
        throw new Error('The configured Stage S3 recording root requires Windows.');
    }
    // Desktop and explicitly configured diagnostic callers use the same root.
    // There is deliberately no personal or repository-relative fallback.
    assert.ok(typeof configured === 'string' && configured.length <= 4096 &&
        /^[A-Za-z]:[\\/]/.test(configured) && !/[\x00-\x1f]/.test(configured),
        desktop ? 'Choose a desktop recording directory.' : 'Set S3_DESKTOP_RECORDING_ROOT to an absolute Windows recording directory.');
    return path.win32.normalize(configured);
}

if (require.main === module) {
    assert.equal(getS3RecordingRoot('win32', true, 'D:/DJ Sessions'), 'D:\\DJ Sessions');
    assert.equal(getS3RecordingRoot('win32', false, 'D:/DJ Sessions'), 'D:\\DJ Sessions');
    for (const desktop of [true, false]) {
        for (const invalid of ['', 'relative', 'D:relative', 'D:/bad\0'])
            assert.throws(() => getS3RecordingRoot('win32', desktop, invalid));
    }
    assert.throws(() => getS3RecordingRoot('linux', true, 'D:/DJ Sessions'));
    assert.throws(() => getS3RecordingRoot('darwin', true, 'D:/DJ Sessions'));
    console.log('R10 explicit recording root and no personal fallback: PASS (hardware NONE)');
}
