import * as assert from 'node:assert/strict';

// F10B1D2B: bounded image candidates, not full image-decoder validation.
export const MAX_S3_ARTWORK_BYTES = 2 * 1024 * 1024;
const MAX_DIMENSION = 4096;
export type S3FetchedArtwork = Readonly<
    { status: 'ready'; origin: 'embedded' | 'external-local' | 'external-remote';
      mimeType: 'image/png' | 'image/jpeg'; artworkId: number; bytes: Buffer } |
    { status: 'unavailable'; reason: string }
>;
export function artworkUnavailable(reason: string): S3FetchedArtwork {
    return { status: 'unavailable', reason };
}
// Inspect JPEG marker segments before the first scan. Require a supported
// frame, bounded dimensions and end-of-image marker. Entropy decoding is
// deliberately deferred to the consumer; this is not an integrity proof.
export function jpegCandidateAccepted(bytes: Buffer): boolean {
    if (!Buffer.isBuffer(bytes) || bytes.length < 16 || bytes.length > MAX_S3_ARTWORK_BYTES ||
        bytes[0] !== 0xff || bytes[1] !== 0xd8 ||
        bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) return false;
    let pos = 2, frame = false;
    while (pos < bytes.length - 2) {
        if (bytes[pos++] !== 0xff) return false;
        while (pos < bytes.length && bytes[pos] === 0xff) pos++;
        if (pos >= bytes.length - 2) return false;
        const marker = bytes[pos++];
        if (marker === 0 || marker === 0xd8 || marker === 0xd9 || marker === 1 ||
            (marker >= 0xd0 && marker <= 0xd7) || pos + 2 > bytes.length) return false;
        const length = bytes.readUInt16BE(pos);
        if (length < 2 || pos + length > bytes.length - 2) return false;
        const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
        if (isFrame) {
            if (frame || ![0xc0, 0xc1, 0xc2].includes(marker) || length < 11) return false;
            const height = bytes.readUInt16BE(pos + 3), width = bytes.readUInt16BE(pos + 5);
            const components = bytes[pos + 7];
            if (bytes[pos + 2] !== 8 || width < 1 || height < 1 || width > MAX_DIMENSION ||
                height > MAX_DIMENSION || ![1,3,4].includes(components) || length !== 8 + components * 3) return false;
            frame = true;
        }
        if (marker === 0xda) {
            if (length < 8) return false;
            const components = bytes[pos + 2];
            return frame && components >= 1 && components <= 4 && length === 6 + components * 2 &&
                pos + length < bytes.length - 2;
        }
        pos += length;
    }
    return false;
}
// Used only by deterministic tests. These are actual tiny encoded images.
export function artworkTestImages() {
    return { jpegA: Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDi6KKK+ZP3E//Z', 'base64'), jpegB: Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDxyiiiv3E8w//Z', 'base64'),
        png: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGNkaGBgYGBgYmBgYGBgAAAGKgCE5tEtPAAAAABJRU5ErkJggg==', 'base64') };
}
if (require.main === module) {
    const { jpegA, jpegB, png } = artworkTestImages();
    assert.ok(jpegCandidateAccepted(jpegA)); assert.ok(jpegCandidateAccepted(jpegB));
    assert.equal(jpegCandidateAccepted(png), false);
    assert.equal(jpegCandidateAccepted(jpegA.subarray(0, jpegA.length - 2)), false);
    const bad = Buffer.from(jpegA);
    const frame = bad.indexOf(Buffer.from([0xff, 0xc0])); assert.ok(frame > 0);
    bad.writeUInt16BE(4097, frame + 7);
    assert.equal(jpegCandidateAccepted(bad), false);
    assert.equal(jpegCandidateAccepted(Buffer.alloc(MAX_S3_ARTWORK_BYTES + 1)), false);
    console.log('F10B1D2B bounded JPEG candidate checks: PASS');
}
