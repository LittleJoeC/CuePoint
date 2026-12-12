import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import type { ConnectionInfo, Source } from '../../types';

// F10A3c: source-scoped artwork location and Information table evidence only.
// Derived from F10A3b; no dashboard or synchronization changes.
const HEADER_BYTES = 100;
const MAX_SOURCES = 24;
const MAX_DB_BYTES = 128 * 1024 * 1024;
const MAX_SESSION_BYTES = 256 * 1024 * 1024;
const DEADLINE_MS = 240_000;
const MAX_ART_BYTES = 2 * 1024 * 1024;
const ART_PREFIX_BYTES = 64;
const MAX_ART_SAMPLES = 3;
const REQUIRED = {
    Track: ['id', 'path', 'filename', 'title', 'artist', 'album', 'albumArtId',
        'originDatabaseUuid', 'originTrackId', 'length', 'bpmAnalyzed'],
    PerformanceData: ['trackId', 'trackData', 'beatData', 'quickCues', 'loops'],
    AlbumArt: ['id', 'hash']
} as const;

function checkHeader(raw: Buffer, size: number): void {
    assert.equal(raw.length, HEADER_BYTES, 'Incomplete SQLite header');
    assert.equal(raw.subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
    const encoded = raw.readUInt16BE(16);
    const pageSize = encoded === 1 ? 65536 : encoded;
    assert.ok(pageSize >= 512 && pageSize <= 65536 &&
        (pageSize & (pageSize - 1)) === 0, 'Invalid page size');
    assert.equal(raw[18], 1, 'WAL or unsupported write format');
    assert.equal(raw[19], 1, 'WAL or unsupported read format');
    assert.equal(raw.readUInt32BE(24), raw.readUInt32BE(92), 'Page count not authoritative');
    assert.ok(raw.readUInt32BE(28) > 0);
    assert.equal(raw.readUInt32BE(28) * pageSize, size, 'Page count / size mismatch');
}
function admittedSources(sources: readonly Source[]) {
    assert.ok(sources.length > 0 && sources.length <= MAX_SOURCES,
        'Unexpected source inventory count');
    const counts = new Map<string, number>();
    const key = (name: string) => name.normalize('NFC').toLowerCase();
    for (const source of sources) {
        if (typeof source.name === 'string') {
            const k = key(source.name);
            counts.set(k, (counts.get(k) ?? 0) + 1);
        }
    }
    return sources.map(source => {
        const name = source.name;
        const size = source.database?.size;
        const valid = typeof name === 'string' && name.length > 0 && name.length <= 128 &&
            name.trim() === name && name !== '.' && name !== '..' &&
            !/[\\/\x00-\x1f\x7f]/.test(name) && counts.get(key(name)) === 1 &&
            source.database?.location === `/${name}/Engine Library/Database2/m.db` &&
            Number.isSafeInteger(size) && size >= 512 && size <= MAX_DB_BYTES;
        return { source, valid };
    });
}
function verifyImage(before: Buffer, image: Buffer, after: Buffer, size: number, afterSize: number): void {
    checkHeader(before, size);
    assert.equal(image.length, size, 'Incomplete or oversized range');
    assert.equal(afterSize, size, 'FileStat changed');
    assert.ok(image.subarray(0, HEADER_BYTES).equals(before), 'Image header changed');
    assert.ok(after.equals(before), 'Header changed during read');
}
function syntheticTests(): void {
    const image = Buffer.alloc(4096);
    image.write('SQLite format 3\0', 'ascii');
    image.writeUInt16BE(4096, 16); image[18] = image[19] = 1;
    image.writeUInt32BE(1, 28);
    const head = Buffer.from(image.subarray(0, HEADER_BYTES));
    verifyImage(head, image, head, 4096, 4096);
    assert.throws(() => verifyImage(head, image.subarray(0, 4095), head, 4096, 4096));
    assert.throws(() => verifyImage(head, image, head, 4096, 8192));
    const changed = Buffer.from(head); changed.writeUInt32BE(5, 24);
    assert.throws(() => verifyImage(head, image, changed, 4096, 4096));
    const wal = Buffer.from(head); wal[18] = 2;
    assert.throws(() => checkHeader(wal, 4096));
    const make = (name: string, size = 75182080): Source => ({
        name,
        database: { location: `/${name}/Engine Library/Database2/m.db`, size }
    });
    assert.deepEqual(admittedSources([make('A'), make('B')]).map(x => x.valid), [true, true]);
    assert.deepEqual(admittedSources([make('A'), make('a'), make('B')]).map(x => x.valid), [false, false, true]);
    assert.equal(admittedSources([make('..')])[0].valid, false);
    assert.equal(admittedSources([make('A', MAX_DB_BYTES + 1)])[0].valid, false);
    const hash = Buffer.from('f8709eb544e1608ca085ef8599f7c6661467ff85', 'hex');
    assert.equal(artworkFilename(hash), '-HCetUThYIyghe-FmffGZhRn_4U.jpg');
    assert.equal(artworkFilename(Buffer.alloc(19)), null);
    assert.equal(artworkFilename('not a buffer'), null);
    assert.equal(artworkPath(make('A'), artworkFilename(hash)!), '/A/Engine Library/Artwork/-HCetUThYIyghe-FmffGZhRn_4U.jpg');
    assert.notEqual(artworkPath(make('A'), artworkFilename(hash)!), artworkPath(make('B'), artworkFilename(hash)!));
    assert.throws(() => artworkPath(make('A'), '../bad.jpg'));
    assert.throws(() => artworkPath(make('..'), artworkFilename(hash)!));
    assert.equal(isJpegPrefix(Buffer.concat([Buffer.from([255, 216, 255]), Buffer.alloc(61)])), true);
    assert.equal(isJpegPrefix(Buffer.alloc(64)), false);
    console.log('F10A3c synthetic controls: PASS (snapshot continuity, source-scoped artwork paths, hash and JPEG prefix refusal)');
}
function log(event: string, fields: object): void {
    console.log(JSON.stringify({ event, ...fields }));
}
function msSince(start: bigint): number { return Number(process.hrtime.bigint() - start) / 1e6; }

function artworkFilename(hash: unknown): string | null {
    if (!Buffer.isBuffer(hash) || hash.length !== 20) return null;
    const filename = `${hash.toString('base64url')}.jpg`;
    return /^[A-Za-z0-9_-]{27}\.jpg$/.test(filename) ? filename : null;
}
function artworkPath(source: Source, filename: string): string {
    assert.ok(admittedSources([source])[0].valid, 'Unsafe source');
    assert.ok(/^[A-Za-z0-9_-]{27}\.jpg$/.test(filename), 'Unsafe artwork filename');
    return `/${source.name}/Engine Library/Artwork/${filename}`;
}
function isJpegPrefix(bytes: Buffer): boolean {
    return bytes.length === ART_PREFIX_BYTES && bytes[0] === 0xff &&
        bytes[1] === 0xd8 && bytes[2] === 0xff;
}
type ArtRow = {
    trackId: number; path: string | null; title: string | null;
    artist: string | null; artworkId: number; hash: unknown
};
async function inspectDatabase(image: Buffer, sourceName: string) {
    const Database = (await import('better-sqlite3-multiple-ciphers')).default;
    const db = new Database(image);
    try {
        db.pragma('temp_store = MEMORY');
        db.pragma('query_only = ON');
        assert.equal(db.pragma('query_only', { simple: true }), 1);
        const check = db.prepare('PRAGMA quick_check(1)').get() as { quick_check: string } | undefined;
        assert.equal(check?.quick_check, 'ok', 'SQLite quick_check failed');
        for (const [table, required] of Object.entries(REQUIRED)) {
            const cols = db.prepare(`PRAGMA table_info('${table}')`).all() as { name: string }[];
            assert.ok(required.every(name => cols.some(c => c.name === name)), `Missing ${table} columns`);
        }
        // Inspect schema first. Only report bounded scalar identity-like fields;
        // column names are quoted, never interpolated without identifier escaping.
        const infoColumns = db.prepare("PRAGMA table_info('Information')").all() as { name: string; type: string }[];
        assert.ok(infoColumns.length <= 128, 'Unexpected Information column count');
        const identityColumns = infoColumns.filter(c => /uuid|guid/i.test(c.name));
        const informationIdentity = identityColumns.map(c => {
            const quoted = '"' + c.name.replace(/"/g, '""') + '"';
            const values = db.prepare(`SELECT typeof(${quoted}) AS storageType,
                CASE WHEN typeof(${quoted}) = 'text' THEN substr(${quoted}, 1, 128)
                    WHEN typeof(${quoted}) = 'blob' AND length(${quoted}) = 16 THEN hex(${quoted})
                    ELSE NULL END AS observedValue FROM Information LIMIT 8`).all();
            return { column: c.name, values };
        });
        log('artwork-payload-inventory', { sourceName, groups: db.prepare("SELECT typeof(hash) AS hashType, typeof(albumArt) AS payloadType, CASE WHEN albumArt IS NULL THEN 'MISSING' WHEN length(albumArt) = 0 THEN 'EMPTY' WHEN typeof(albumArt) <> 'blob' THEN 'UNSUPPORTED' WHEN hex(substr(albumArt,1,3)) = 'FFD8FF' THEN 'JPEG' WHEN hex(substr(albumArt,1,8)) = '89504E470D0A1A0A' THEN 'PNG' WHEN hex(substr(albumArt,1,4)) = '52494646' AND hex(substr(albumArt,9,4)) = '57454250' THEN 'WEBP' ELSE 'OTHER' END AS format, COUNT(*) AS records, MIN(length(albumArt)) AS minBytes, MAX(length(albumArt)) AS maxBytes, SUM(length(albumArt)) AS totalBytes FROM AlbumArt GROUP BY 1,2,3").all() });
        const hashStorage = db.prepare('SELECT typeof(hash) AS storageType, length(hash) AS bytes, COUNT(*) AS rows FROM AlbumArt GROUP BY typeof(hash), length(hash) ORDER BY COUNT(*) DESC LIMIT 16').all();
        // Select a bounded set of distinct artwork references from THIS library only.
        const rows = db.prepare(`SELECT t.id AS trackId, t.path, t.title, t.artist,
                a.id AS artworkId, a.hash AS hash
            FROM Track t JOIN AlbumArt a ON a.id = t.albumArtId
            WHERE typeof(a.hash) = 'blob' AND length(a.hash) = 20
            ORDER BY t.id LIMIT 256`).all() as ArtRow[];
        const samples: {
            trackId: number; path: string | null; title: string | null;
            artist: string | null; artworkId: number; filename: string
        }[] = [];
        const seen = new Set<string>();
        for (const row of rows) {
            const filename = artworkFilename(row.hash);
            if (filename === null || seen.has(filename)) continue;
            seen.add(filename);
            samples.push({
                trackId: row.trackId, path: row.path?.slice(0, 2048) ?? null,
                title: row.title?.slice(0, 256) ?? null, artist: row.artist?.slice(0, 256) ?? null,
                artworkId: row.artworkId, filename
            });
            if (samples.length >= MAX_ART_SAMPLES) break;
        }
        return { informationColumns: infoColumns, informationIdentity, hashStorage, samples };
    } finally { db.close(); }
}

async function liveProbe(): Promise<void> {
    const { StageLinqInstance } = await import('../../StageLinq');
    const { ActingAsDevice } = await import('../../types');
    const { formatToken } = await import('../../utils');
    const client = new StageLinqInstance({
        actingAs: ActingAsDevice.NowPlaying,
        downloadDbSources: false, enableFileTranfer: true, maxRetries: 3,
        logger: { trace: () => { }, debug: msg => { if (/service|StateMap|BeatInfo|TCP connection/i.test(msg)) console.log('[DEBUG]', msg); }, info: console.log, warn: console.warn, error: console.error }
    });
    let active = true;
    let selected = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let resolveDone!: () => void;
    let rejectDone!: (error: unknown) => void;
    const done = new Promise<void>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
    const ensureActive = () => assert.ok(active, 'Probe stopped');
    const stop = () => { active = false; rejectDone(new Error('Operator interrupted probe')); };
    const onError = (error: unknown) => { if (active) { active = false; rejectDone(error); } };
    process.on('SIGINT', stop);
    client.on('error', onError);
    async function probe(info: ConnectionInfo): Promise<void> {
        const token = formatToken(info.token);
        log('device', { token, source: info.source, software: info.software });
        const service = client.devices.getFileTransferService(`net://${token}`);
        assert.ok(service !== null, 'FileTransfer unavailable');
        const inventory = admittedSources(await service.getSources());
        ensureActive();
        log('inventory', { count: inventory.length, maxDbBytes: MAX_DB_BYTES, maxSessionBytes: MAX_SESSION_BYTES });
        let requested = 0, valid = 0, refused = 0, jpegHeaders = 0, artworkSamples = 0;
        for (const { source, valid: admitted } of inventory) {
            ensureActive();
            const { name, database } = source;
            if (!admitted || requested + database.size > MAX_SESSION_BYTES) {
                refused++; log('source-refused', { name, database, reason: 'Inventory or byte budget refusal' }); continue;
            }
            const { location, size } = database;
            const before = await service.getFileRange(location, 0, HEADER_BYTES);
            ensureActive();
            try { checkHeader(before, size); }
            catch (error) { refused++; log('header-refused', { name, reason: String(error) }); continue; }
            const beforeSize = await service.getFileSize(location);
            ensureActive();
            if (beforeSize !== size) { refused++; log('size-changed', { name, size, beforeSize }); continue; }
            // Sequential range calls only. Any transport error aborts the session:
            // the service does not support cancellation or late-response isolation.
            requested += size;
            log('transfer-start', { name, bytes: size });
            const start = process.hrtime.bigint();
            const image = await service.getFileRange(location, 0, size);
            const transferMs = msSince(start);
            ensureActive();
            log('transfer-end', {
                name, returnedBytes: image.length, transferMs,
                mibPerSecond: image.length / 1048576 / (transferMs / 1000)
            });
            const after = await service.getFileRange(location, 0, HEADER_BYTES);
            ensureActive();
            const afterSize = await service.getFileSize(location);
            ensureActive();
            let evidence: Awaited<ReturnType<typeof inspectDatabase>>;
            let sha256: string;
            try {
                verifyImage(before, image, after, size, afterSize);
                sha256 = crypto.createHash('sha256').update(image).digest('hex');
                evidence = await inspectDatabase(image, name);
                ensureActive();
                log('database-evidence', {
                    name, database, sha256, headerContinuity: true,
                    informationColumns: evidence.informationColumns,
                    informationIdentity: evidence.informationIdentity, hashStorage: evidence.hashStorage,
                    persistentLibraryIdentityVerified: false
                });
            } catch (error) {
                ensureActive(); refused++; log('database-refused', { name, reason: String(error) }); continue;
            }
            let recognized = 0;
            for (const sample of evidence.samples) {
                ensureActive(); artworkSamples++;
                const fullPath = artworkPath(source, sample.filename);
                const artSize = await service.getFileSize(fullPath);
                ensureActive();
                if (!Number.isSafeInteger(artSize) || artSize < ART_PREFIX_BYTES || artSize > MAX_ART_BYTES) {
                    log('artwork-sample', {
                        name, ...sample, fullPath, artSize,
                        status: artSize === 0 ? 'NOT_FOUND_AT_CANDIDATE' : 'SIZE_REFUSED'
                    }); continue;
                }
                const prefix = await service.getFileRange(fullPath, 0, ART_PREFIX_BYTES);
                ensureActive();
                const jpeg = isJpegPrefix(prefix);
                if (jpeg) { recognized++; jpegHeaders++; }
                log('artwork-sample', {
                    name, ...sample, fullPath, artSize, returnedBytes: prefix.length,
                    status: jpeg ? 'JPEG_PREFIX_PRESENT' : 'UNEXPECTED_PREFIX'
                });
            }
            // Repeat header/stat after artwork requests: changes invalidate the
            // association evidence even if candidate files were found.
            const finalHeader = await service.getFileRange(location, 0, HEADER_BYTES);
            ensureActive();
            const finalSize = await service.getFileSize(location);
            ensureActive();
            const unchanged = finalHeader.equals(before) && finalSize === size;
            const passed = unchanged && recognized > 0;
            log('library-artwork-summary', {
                name, samples: evidence.samples.length, jpegHeaders: recognized,
                databaseHeaderUnchanged: unchanged, status: passed ? 'ROOT_SAMPLE_EVIDENCE' : 'REVIEW_REQUIRED',
                fullImagesVerified: false
            });
            if (passed) valid++; else refused++;
        }
        log('summary', {
            valid, refused, fullRangeBytesRequested: requested,
            persistentCache: false, localDatabaseReads: 0, artworkSamples, jpegHeaders, fullImageDownloads: 0
        });
        assert.ok(valid > 0 && refused === 0, 'One or more sources refused; review evidence');
    }
    client.devices.on('connected', (info: ConnectionInfo) => {
        if (!active || selected || info.software.name !== 'JP20') return;
        selected = true; void probe(info).then(resolveDone, rejectDone);
    });
    console.log('F10A3c: sequential RAM-only database snapshots and up to three artwork header samples per source; no local database reads or disk writes.');
    console.log('Automatic downloads disabled. Run only when the hardware is idle.');
    const deadline = new Promise<void>((_resolve, reject) => {
        timer = setTimeout(() => { active = false; reject(new Error('Probe deadline exceeded')); }, DEADLINE_MS);
    });
    try {
        await Promise.race([client.connect().then(() => done), done, deadline]);
        console.log('F10A3c artwork and identity evidence captured: REVIEW REQUIRED');
       
    } finally {
        active = false;
        if (timer !== undefined) clearTimeout(timer);
        process.removeListener('SIGINT', stop);
        if (client.isConnected) await client.disconnect(); else client.devices.disconnectAll();
        console.log('StageLinQ session disconnected.');
    }
}
async function main(): Promise<void> {
    syntheticTests();
    if (!process.argv.includes('--self-test-only')) await liveProbe();
}
if (require.main === module) {
    main().catch(error => { console.error('F10A3c FAILED:', error); process.exitCode = 1; });
}
