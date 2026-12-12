import { admitsS3LegacyPath, S3_PROCESS_LEGACY_CONTEXT } from './s3-legacy-compatibility';
import type { S3LegacyCompatibility } from './s3-legacy-compatibility';
import { fixtureLegacyContext } from './s3-legacy-compatibility-fixture';
import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isS3RecordingJpeg, saveS3RecordingArtwork } from './s3-recording-artwork-store';
import type {
    S3RecordingArtworkBinding, S3RecordingArtworkInput,
    S3RecordingArtworkReceipt
} from './s3-recording-artwork-store';

// F9C6B3B: per-recording collection, independent of browser requests.
// Exact admitted track identities, one outstanding fetch, bounded memory.
// No new StageLinQ connection; all remote work belongs to the supplied service.
const MAX_TRACKS = 512;
const MAX_BYTES = 64 * 1024 * 1024;
const ART_NAME = /^[A-Za-z0-9_-]{27}\.jpg$/;
export type S3RecordingArtworkSource = Readonly<{
    isCurrent: () => boolean;
    artworkName: (key: string) => string | null;
    fetch: (name: string) => Promise<Buffer | null>;
}>;
export class S3RecordingArtworkCollector {
    private readonly admitted: Set<string>;
    private readonly tracks = new Map<string, string | null>();
    private readonly images = new Map<string, Buffer | null>();
    private readonly queue: string[] = [];
    private bytes = 0;
    private worker: Promise<void> | null = null;
    private accepting = true;
    private sealed = false;
    private finishTask: Promise<S3RecordingArtworkReceipt> | null = null;
    public constructor(private readonly directory: string,
        private readonly binding: S3RecordingArtworkBinding,
        keys: readonly string[], private readonly source: S3RecordingArtworkSource,
        private readonly legacy: S3LegacyCompatibility = S3_PROCESS_LEGACY_CONTEXT) {
        assert.ok(legacy.status === 'configured' && keys.every(key => admitsS3LegacyPath(key, legacy)), 'Legacy configuration or track scope unavailable');
        assert.ok(keys.length <= 50000);
        this.admitted = new Set(keys);
        assert.equal(this.admitted.size, keys.length);
    }
    public observe(key: unknown, token: number): void {
        if (!this.accepting || token !== this.binding.sourceSessionToken ||
            typeof key !== 'string' || !this.admitted.has(key) ||
            this.tracks.has(key) || this.tracks.size >= MAX_TRACKS) return;
        let name: string | null = null;
        try {
            if (this.source.isCurrent()) {
                const candidate = this.source.artworkName(key);
                if (candidate !== null && ART_NAME.test(candidate)) name = candidate;
            }
        } catch { /* metadata unavailable; preserve track with missing artwork */ }
        this.tracks.set(key, name);
        if (name === null || this.images.has(name)) return;
        // Reserve name before enqueue: shared art requires only one transfer.
        this.images.set(name, null);
        this.queue.push(name);
        this.startWorker();
    }
    private startWorker(): void {
        if (this.worker !== null || this.sealed) return;
        this.worker = Promise.resolve().then(async () => {
            while (!this.sealed && this.queue.length) {
                const name = this.queue.shift()!;
                try {
                    if (!this.source.isCurrent()) continue;
                    const bytes = await this.source.fetch(name);
                    if (this.sealed || !this.source.isCurrent() ||
                        !Buffer.isBuffer(bytes) || !isS3RecordingJpeg(bytes) ||
                        this.bytes + bytes.length > MAX_BYTES) continue;
                    this.images.set(name, Buffer.from(bytes));
                    this.bytes += bytes.length;
                } catch { /* optional artwork; telemetry is unaffected */ }
            }
        }).finally(() => {
            this.worker = null;
            if (!this.sealed && this.queue.length) this.startWorker();
        });
    }
    // Caller must close telemetry first. No new tracks after this call.
    public finish(waitMs = 8000): Promise<S3RecordingArtworkReceipt> {
        if (this.finishTask !== null) return this.finishTask;
        this.accepting = false;
        this.finishTask = this.finalize(waitMs);
        return this.finishTask;
    }
    private async finalize(waitMs: number): Promise<S3RecordingArtworkReceipt> {
        assert.ok(Number.isInteger(waitMs) && waitMs >= 0 && waitMs <= 8000);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            if (this.worker !== null) {
                await Promise.race([this.worker, new Promise<void>(resolve => {
                    timer = setTimeout(resolve, waitMs);
                })]);
            }
        } finally {
            if (timer !== undefined) clearTimeout(timer);
            this.sealed = true;
            this.queue.length = 0;
        }
        const inputs: S3RecordingArtworkInput[] = [...this.tracks].map(([networkPath, artworkName]) => ({
            networkPath, artworkName,
            bytes: artworkName === null ? null : this.images.get(artworkName) ?? null
        }));
        return saveS3RecordingArtwork(this.directory, this.binding, inputs, this.legacy);
    }
}

async function test(): Promise<void> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3-artwork-collector-'));
    const legacy = fixtureLegacyContext(), root = legacy.root;
    const keys = ['A', 'B', 'C', 'D'].map(x => root + x + '.flac');
    const imageName = 'A'.repeat(27) + '.jpg';
    const otherName = 'B'.repeat(27) + '.jpg';
    const fixture = (suffix: string): S3RecordingArtworkBinding => {
        const recordingFilename = `StageS3-2001-02-03T01-02-03-004Z-${suffix}.jsonl`;
        const base = { recordingFilename, sourceSessionToken: 2, imageSha256: 'a'.repeat(64) };
        const metadata = Buffer.from(JSON.stringify({
            format: 'StageS3-recording-metadata', version: 1,
            provenance: 'SD_IMAGE_DISPLAY_ONLY', ...base, tracks: keys.map(networkPath => ({ networkPath }))
        }));
        fs.writeFileSync(path.join(dir, recordingFilename), '{}\n');
        fs.writeFileSync(path.join(dir, recordingFilename.replace(/\.jsonl$/, '.metadata.json')), metadata);
        return { ...base, metadataSha256: crypto.createHash('sha256').update(metadata).digest('hex') };
    };
    const jpg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAEAAQDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwCnRRRXYch//9k=', 'base64');
    try {
        let calls = 0;
        let current = true;
        const binding = fixture('abcdef');
        const collector = new S3RecordingArtworkCollector(dir, binding, keys, {
            isCurrent: () => current,
            artworkName: key => key === keys[2] ? null : key === keys[3] ? otherName : imageName,
            fetch: async name => { calls++; if (name === otherName) throw new Error('optional failure'); return jpg; }
        }, legacy);
        collector.observe(keys[0], 3); collector.observe(root + 'foreign', 2);
        collector.observe(keys[0], 2); collector.observe(keys[0], 2);
        collector.observe(keys[1], 2); collector.observe(keys[2], 2); collector.observe(keys[3], 2);
        const finishing = collector.finish();
        assert.equal(collector.finish(), finishing);
        const result = await finishing;
        assert.equal(calls, 2); assert.equal(result.tracks, 4);
        assert.equal(result.savedTracks, 2); assert.equal(result.uniqueImages, 1);
        assert.equal(result.imageBytes, jpg.length);
        console.log('F9C6B3B browser-independent collection, deduplication and optional failure: PASS');
        let release: (b: Buffer) => void = () => undefined;
        const blocked = new S3RecordingArtworkCollector(dir, fixture('abcdee'), keys, {
            isCurrent: () => current, artworkName: () => imageName,
            fetch: () => new Promise<Buffer>(resolve => { release = resolve; })
        }, legacy);
        blocked.observe(keys[0], 2);
        await Promise.resolve();
        const expired = await blocked.finish(1);
        current = false;
        release(jpg);
        await Promise.resolve();
        blocked.observe(keys[1], 2);
        assert.equal(expired.savedTracks, 0); assert.equal(expired.tracks, 1);
        const manifest = JSON.parse(fs.readFileSync(path.join(dir, expired.directory, 'manifest.json'), 'utf8'));
        assert.equal(manifest.tracks[0].status, 'missing');
        assert.equal(fs.readdirSync(path.join(dir, expired.directory)).length, 1);
        console.log('F9C6B3B bounded drain, stale session and late result isolation: PASS (hardware NONE)');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
if (require.main === module) void test().catch(error => {
    console.error('F9C6B3B artwork collector FAILED:', error); process.exitCode = 1;
});
