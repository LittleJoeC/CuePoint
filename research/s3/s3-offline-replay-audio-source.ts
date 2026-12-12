import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { S3ReplayAudioStreamDrain } from './s3-replay-audio-stream-drain';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { discoverS3RecordingWav } from './s3-recording-wav-discovery';
import { inspectS3WavFile } from './s3-recording-wav-validator';
import type { S3WavFormat } from './s3-recording-wav-validator';

// F9C8D1: optional, session-scoped, read-only WAV delivery. No calibration,
// decoding, audio clock, or coupling to the telemetry transport.
export type S3ReplayAudioStatus = Readonly<{
    status: 'available' | 'missing' | 'ambiguous' | 'refused';
    reason: string | null;
    filename: string | null;
    format: S3WavFormat | null;
    url: string | null;
}>;
const URL_PATTERN = /^\/api\/replay\/audio\/([1-9][0-9]*)$/;
const MAX_STREAMS = 8;

type Range = { start: number; end: number };
function byteRange(header: string, size: number): Range | null {
    const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
    if (!match || (!match[1] && !match[2])) return null;
    const a = match[1] ? Number(match[1]) : null;
    const b = match[2] ? Number(match[2]) : null;
    if ((a !== null && !Number.isSafeInteger(a)) ||
        (b !== null && !Number.isSafeInteger(b))) return null;
    if (a === null) {
        if (b === null || b <= 0) return null;
        return { start: Math.max(0, size - b), end: size - 1 };
    }
    if (a >= size || (b !== null && b < a)) return null;
    return { start: a, end: b === null ? size - 1 : Math.min(b, size - 1) };
}
function sameIdentity(a: fs.Stats, b: fs.Stats): boolean {
    return a.dev === b.dev && a.ino === b.ino && !b.isSymbolicLink();
}
function sameFile(a: fs.Stats, b: fs.Stats): boolean {
    return b.isFile() && sameIdentity(a, b) && a.size === b.size &&
        a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
function empty(status: S3ReplayAudioStatus['status'], reason: string): S3ReplayAudioStatus {
    return Object.freeze({ status, reason, filename: null, format: null, url: null });
}
function errorResponse(response: http.ServerResponse, code: number,
    extra: http.OutgoingHttpHeaders = {}): void {
    if (response.destroyed || response.writableEnded) return;
    response.writeHead(code, {
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Content-Length': '0', ...extra
    });
    response.end();
}

export class StageS3ReplayAudioSource {
    private readonly streams = new S3ReplayAudioStreamDrain();
    private disposed = false;
    private constructor(public readonly status: S3ReplayAudioStatus,
        private readonly filename: string | null = null,
        private readonly identity: fs.Stats | null = null,
        private readonly folderIdentity: fs.Stats | null = null) { }

    public static load(root: string, recording: string, token: number,
        choice?: string): StageS3ReplayAudioSource {
        const refuse = (status: S3ReplayAudioStatus['status'], reason: string) =>
            new StageS3ReplayAudioSource(empty(status, reason));
        try {
            if (!Number.isSafeInteger(token) || token < 1) return refuse('refused', 'invalid_session_token');
            const found = discoverS3RecordingWav(root, recording, choice);
            if (found.status !== 'available' || found.selectedPath === null || found.selected === null)
                return refuse(found.status === 'available' ? 'refused' : found.status, found.reason ?? 'wav_discovery_failed');
            const filename = found.selectedPath;
            const folder = fs.lstatSync(path.dirname(filename));
            const before = fs.lstatSync(filename);
            const validated = inspectS3WavFile(filename, found.selected.bytes);
            if (validated.status !== 'available' || validated.format === null)
                return refuse('refused', validated.reason ?? 'wav_validation_failed');
            const after = fs.lstatSync(filename);
            if (!folder.isDirectory() || folder.isSymbolicLink() ||
                !sameIdentity(folder, fs.lstatSync(path.dirname(filename))) || !sameFile(before, after))
                return refuse('refused', 'audio_changed_during_load');
            return new StageS3ReplayAudioSource(Object.freeze({
                status: 'available', reason: null,
                filename: found.selected.filename, format: validated.format,
                url: `/api/replay/audio/${token}`
            }), filename, after, folder);
        } catch { return refuse('refused', 'audio_load_failed'); }
    }

    public dispose(): void {
        this.disposed = true;
        this.streams.dispose();
    }
    public disposeAndWait(): Promise<void> {
        this.disposed = true;
        return this.streams.disposeAndWait();
    }

    // Caller must verify the loopback Host before routing here. No request
    // path is ever converted to a filesystem path. Session URL is exact.
    public serve(request: http.IncomingMessage, response: http.ServerResponse, pathname: string): void {
        if (this.disposed || !URL_PATTERN.test(pathname) || pathname !== this.status.url ||
            this.filename === null || this.identity === null || this.folderIdentity === null) {
            errorResponse(response, 404); return;
        }
        if (request.method !== 'GET' && request.method !== 'HEAD') {
            errorResponse(response, 405, { Allow: 'GET, HEAD' }); return;
        }
        if (this.streams.size >= MAX_STREAMS) { errorResponse(response, 503); return; }
        let fd: number | null = null;
        try {
            const folder = fs.lstatSync(path.dirname(this.filename));
            if (!folder.isDirectory() || !sameIdentity(this.folderIdentity, folder) ||
                !sameFile(this.identity, fs.lstatSync(this.filename))) {
                errorResponse(response, 409); return;
            }
            fd = fs.openSync(this.filename, 'r');
            if (!sameFile(this.identity, fs.fstatSync(fd)) ||
                !sameFile(this.identity, fs.lstatSync(this.filename)) ||
                !sameIdentity(this.folderIdentity, fs.lstatSync(path.dirname(this.filename)))) {
                errorResponse(response, 409); return;
            }
            const size = this.identity.size;
            const requested = request.headers.range;
            const range = requested === undefined ? { start: 0, end: size - 1 } : byteRange(requested, size);
            if (range === null) {
                errorResponse(response, 416, { 'Content-Range': `bytes */${size}`, 'Accept-Ranges': 'bytes' }); return;
            }
            const headers: http.OutgoingHttpHeaders = {
                'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes',
                'Content-Length': range.end - range.start + 1,
                'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
                'Cross-Origin-Resource-Policy': 'same-origin'
            };
            if (requested !== undefined) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${size}`;
            if (request.method === 'HEAD') {
                response.writeHead(requested === undefined ? 200 : 206, headers); response.end(); return;
            }
            const stream = fs.createReadStream(this.filename, {
                fd, autoClose: true,
                start: range.start, end: range.end, highWaterMark: 64 * 1024
            });
            fd = null; // stream owns the descriptor
            this.streams.track(stream, () => response.destroy());
            stream.once('error', () => response.destroy());
            response.once('close', () => stream.destroy());
            response.once('error', () => stream.destroy());
            response.writeHead(requested === undefined ? 200 : 206, headers);
            stream.pipe(response);
        } catch {
            if (response.headersSent) response.destroy(); else errorResponse(response, 409);
        } finally { if (fd !== null) fs.closeSync(fd); }
    }
}

function fixtureWav(): Buffer {
    const wav = Buffer.alloc(44 + 32000);
    wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36);
    wav.writeUInt32LE(wav.length - 44, 40);
    for (let i = 44; i < wav.length; i += 2) wav.writeInt16LE((i % 3000) - 1500, i);
    return wav;
}
async function test(): Promise<void> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-audio-delivery-'));
    const session = 'StageS3-2001-02-03T04-05-06-007Z-ab0001';
    const dir = path.join(root, session); fs.mkdirSync(dir);
    const recording = path.join(dir, session + '.jsonl'); fs.writeFileSync(recording, '{}\n');
    const audio = path.join(dir, 'Original audio.WAV'); const wav = fixtureWav();
    let source = StageS3ReplayAudioSource.load(root, recording, 2);
    assert.equal(source.status.status, 'missing'); fs.writeFileSync(audio, wav);
    source = StageS3ReplayAudioSource.load(root, recording, 2);
    assert.equal(source.status.status, 'available');
    assert.equal(source.status.filename, 'Original audio.WAV');
    assert.equal(source.status.format?.sampleFrames, 16000);
    const server = http.createServer((req, res) => source.serve(req, res, req.url ?? ''));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        const addr = server.address(); assert.ok(addr && typeof addr !== 'string');
        const base = `http://127.0.0.1:${addr.port}`;
        const url = base + '/api/replay/audio/2';
        const head = await fetch(url, { method: 'HEAD' });
        assert.equal(head.status, 200); assert.equal(head.headers.get('content-length'), String(wav.length));
        assert.equal(head.headers.get('accept-ranges'), 'bytes');
        const full = await fetch(url); assert.equal(full.status, 200);
        assert.deepEqual(Buffer.from(await full.arrayBuffer()), wav);
        for (const [header, start, end] of [['bytes=0-43', 0, 43], ['bytes=44-', 44, wav.length - 1],
        ['bytes=-10', wav.length - 10, wav.length - 1], ['bytes=0-999999', 0, wav.length - 1]] as const) {
            const partial = await fetch(url, { headers: { Range: header } });
            assert.equal(partial.status, 206);
            assert.equal(partial.headers.get('content-range'), `bytes ${start}-${end}/${wav.length}`);
            assert.deepEqual(Buffer.from(await partial.arrayBuffer()), wav.subarray(start, end + 1));
        }
        for (const range of ['bytes=999999-', 'bytes=-0', 'bytes=10-2', 'bytes=0-1,4-5']) {
            const invalid = await fetch(url, { headers: { Range: range } });
            assert.equal(invalid.status, 416); assert.equal(invalid.headers.get('content-range'), `bytes */${wav.length}`);
        }
        assert.equal((await fetch(url, { method: 'POST' })).status, 405);
        assert.equal((await fetch(base + '/api/replay/audio/1')).status, 404);
        console.log('F9C8D1 exact WAV delivery, HEAD, byte ranges and invalid request refusal: PASS');
        await source.disposeAndWait(); source = StageS3ReplayAudioSource.load(root, recording, 3);
        assert.equal((await fetch(url)).status, 404);
        fs.appendFileSync(audio, Buffer.from([1]));
        assert.equal((await fetch(base + '/api/replay/audio/3')).status, 409);
        fs.writeFileSync(audio, wav); fs.writeFileSync(path.join(dir, 'other.wav'), wav);
        assert.equal(StageS3ReplayAudioSource.load(root, recording, 4).status.status, 'ambiguous');
        assert.equal(StageS3ReplayAudioSource.load(root, recording, 4, 'Original audio.WAV').status.status, 'available');
        console.log('F9C8D1 stale session, changed file and ambiguous audio refusal: PASS (hardware NONE)');
    } finally {
        await source.disposeAndWait(); server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(root, { recursive: true, force: true });
    }
}
if (require.main === module) void test().catch(error => { console.error(error); process.exitCode = 1; });
