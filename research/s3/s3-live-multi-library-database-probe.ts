import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import type { ConnectionInfo, Source } from '../../types';

// F10A3b: bounded diagnostic, not a production cache or identity admission.
const HEADER_BYTES = 100;
const MAX_SOURCES = 24;
const MAX_DB_BYTES = 128 * 1024 * 1024;
const MAX_SESSION_BYTES = 256 * 1024 * 1024;
const DEADLINE_MS = 180_000;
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
    console.log('F10A3b synthetic controls: PASS (limits, source refusal, image continuity, WAL refusal)');
}
function log(event: string, fields: object): void {
    console.log(JSON.stringify({ event, ...fields }));
}
function msSince(start: bigint): number { return Number(process.hrtime.bigint() - start) / 1e6; }

async function inspectDatabase(image: Buffer) {
    const Database = (await import('better-sqlite3-multiple-ciphers')).default;
    const db = new Database(image);
    try {
        db.pragma('temp_store = MEMORY');
        db.pragma('query_only = ON');
        assert.equal(db.pragma('query_only', { simple: true }), 1);
        const started = process.hrtime.bigint();
        const check = db.prepare('PRAGMA quick_check(1)').get() as { quick_check: string } | undefined;
        assert.equal(check?.quick_check, 'ok', 'SQLite quick_check failed');
        const quickCheckMs = msSince(started);
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name LIMIT 257").all() as { name: string }[];
        assert.ok(tables.length <= 256, 'Unexpected table count');
        const schema = Object.entries(REQUIRED).map(([table, required]) => {
            // table is from the static REQUIRED map, not device input.
            const columns = db.prepare(`PRAGMA table_info('${table}')`).all() as { name: string; type: string; pk: number }[];
            const missing = required.filter(name => !columns.some(c => c.name === name));
            return { table, columns, missing };
        });
        const compatibleColumns = schema.every(t => t.missing.length === 0);
        if (!compatibleColumns) return { quickCheckMs, tables: tables.map(t => t.name), schema, compatibleColumns };
        const counts = db.prepare(`SELECT
            (SELECT COUNT(*) FROM Track) AS tracks,
            (SELECT COUNT(*) FROM PerformanceData) AS performanceRows,
            (SELECT COUNT(*) FROM AlbumArt) AS artworkRows`).get();
        const origins = db.prepare(`SELECT originDatabaseUuid AS uuid, COUNT(*) AS tracks
            FROM Track GROUP BY originDatabaseUuid ORDER BY COUNT(*) DESC LIMIT 25`).all();
        // Origins describe track provenance; they are NOT the current library UUID.
        return {
            quickCheckMs, tables: tables.map(t => t.name), schema, compatibleColumns,
            counts, originGroupsTop25: origins
        };
    } finally { db.close(); }
}

async function liveProbe(): Promise<void> {
    const { StageLinqInstance } = await import('../../StageLinq');
    const { ActingAsDevice } = await import('../../types');
    const { formatToken } = await import('../../utils');
    const client = new StageLinqInstance({
        actingAs: ActingAsDevice.NowPlaying,
        downloadDbSources: false, enableFileTranfer: true, maxRetries: 3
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
        let requested = 0, valid = 0, refused = 0;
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
            try {
                verifyImage(before, image, after, size, afterSize);
                const sha256 = crypto.createHash('sha256').update(image).digest('hex');
                const result = await inspectDatabase(image);
                ensureActive();
                log('database-evidence', {
                    name, database, sha256, headerContinuity: true,
                    ...result, status: result.compatibleColumns ? 'SNAPSHOT_CHECKED' : 'SCHEMA_REVIEW_REQUIRED',
                    persistentLibraryIdentityVerified: false, localEquivalenceVerified: false
                });
                if (result.compatibleColumns) valid++; else refused++;
            } catch (error) {
                ensureActive(); refused++; log('database-refused', { name, reason: String(error) });
            }
        }
        log('summary', {
            valid, refused, fullRangeBytesRequested: requested,
            persistentCache: false, localDatabaseReads: 0, artworkReads: 0
        });
        assert.ok(valid > 0 && refused === 0, 'One or more sources refused; review evidence');
    }
    client.devices.on('connected', (info: ConnectionInfo) => {
        if (!active || selected || info.software.name !== 'JP20') return;
        selected = true; void probe(info).then(resolveDone, rejectDone);
    });
    console.log('F10A3b: sequential read-only DB ranges; memory only; no artwork or local database reads.');
    console.log('Automatic downloads disabled. Run only when the hardware is idle.');
    const deadline = new Promise<void>((_resolve, reject) => {
        timer = setTimeout(() => { active = false; reject(new Error('Probe deadline exceeded')); }, DEADLINE_MS);
    });
    try {
        await Promise.race([client.connect().then(() => done), done, deadline]);
        console.log('F10A3b database evidence captured: REVIEW REQUIRED');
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
    main().catch(error => { console.error('F10A3b FAILED:', error); process.exitCode = 1; });
}
