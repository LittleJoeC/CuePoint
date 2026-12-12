import * as assert from 'node:assert/strict';
import type { ConnectionInfo, Source } from '../../types';

// F10A3a: read-only header evidence, not database identity or cache admission.
const HEADER_BYTES = 100;
const MAX_SOURCES = 24;
const DEADLINE_MS = 100_000;

function inspectHeader(raw: Buffer, fileSize: number) {
    assert.equal(raw.length, HEADER_BYTES, 'Incomplete SQLite header');
    assert.equal(raw.subarray(0, 16).toString('ascii'), 'SQLite format 3\0',
        'Invalid SQLite magic');
    const encoded = raw.readUInt16BE(16);
    const pageSize = encoded === 1 ? 65536 : encoded;
    assert.ok(pageSize >= 512 && pageSize <= 65536 &&
        (pageSize & (pageSize - 1)) === 0, 'Invalid page size');
    const writeVersion = raw[18];
    const readVersion = raw[19];
    assert.ok([1, 2].includes(writeVersion) && [1, 2].includes(readVersion),
        'Unsupported read/write format');
    const changeCounter = raw.readUInt32BE(24);
    const declaredPages = raw.readUInt32BE(28);
    const versionValidFor = raw.readUInt32BE(92);
    const pageCountAuthoritative = declaredPages !== 0 &&
        changeCounter === versionValidFor;
    return {
        pageSize, readVersion, writeVersion, changeCounter, declaredPages,
        versionValidFor, pageCountAuthoritative,
        fileSizePageAligned: fileSize % pageSize === 0,
        declaredSizeMatchesStat: pageCountAuthoritative
            ? declaredPages * pageSize === fileSize : null,
        schemaCookie: raw.readUInt32BE(40),
        schemaFormat: raw.readUInt32BE(44),
        userVersion: raw.readUInt32BE(60),
        applicationId: raw.readUInt32BE(68),
        sqliteVersionNumber: raw.readUInt32BE(96)
    };
}

function validSource(source: Source): boolean {
    const label = source.name;
    return typeof label === 'string' && label.length > 0 && label.length <= 128 &&
        label.trim() === label && label !== '.' && label !== '..' &&
        !/[\\/\x00-\x1f\x7f]/.test(label) &&
        (source.database?.location === `/${label}/Engine Library/Database2/m.db` ||
            source.database?.location === `/${label}/Engine Library/m.db`) &&
        Number.isSafeInteger(source.database?.size) && source.database.size >= HEADER_BYTES;
}

function uniqueSources(sources: readonly Source[]) {
    assert.ok(sources.length > 0 && sources.length <= MAX_SOURCES,
        'Unexpected database-backed source count');
    const counts = new Map<string, number>();
    const key = (s: Source) => s.name.normalize('NFC').toLowerCase();
    for (const source of sources) {
        if (typeof source.name === 'string') {
            counts.set(key(source), (counts.get(key(source)) ?? 0) + 1);
        }
    }
    return sources.map(source => ({
        source,
        admitted: validSource(source) && counts.get(key(source)) === 1
    }));
}

function syntheticTests(): void {
    const raw = Buffer.alloc(HEADER_BYTES);
    raw.write('SQLite format 3\0', 'ascii');
    raw.writeUInt16BE(4096, 16);
    raw[18] = raw[19] = 1;
    raw.writeUInt32BE(4, 24);
    raw.writeUInt32BE(675, 28);
    raw.writeUInt32BE(4, 92);
    assert.equal(inspectHeader(raw, 2764800).declaredSizeMatchesStat, true);
    assert.equal(inspectHeader(raw, 2768896).declaredSizeMatchesStat, false);
    raw.writeUInt32BE(5, 92);
    assert.equal(inspectHeader(raw, 2764800).declaredSizeMatchesStat, null);
    raw[18] = raw[19] = 2;
    assert.equal(inspectHeader(raw, 2764800).writeVersion, 2);
    assert.throws(() => inspectHeader(raw.subarray(0, 99), 2764800));
    const bad = Buffer.from(raw); bad[0] = 0;
    assert.throws(() => inspectHeader(bad, 2764800));
    const make = (name: string): Source => ({
        name,
        database: { location: `/${name}/Engine Library/Database2/m.db`, size: 75182080 }
    });
    assert.deepEqual(uniqueSources([make('Alpha'), make('Beta')]).map(x => x.admitted), [true, true]);
    assert.deepEqual(uniqueSources([make('Alpha'), make('alpha'), make('Beta')]).map(x => x.admitted), [false, false, true]);
    assert.equal(validSource(make('..')), false);
    assert.equal(validSource(make('bad/name')), false);
    console.log('F10A3a synthetic controls: PASS (header, page count, WAL reporting, source refusal)');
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
    const done = new Promise<void>((resolve, reject) => {
        resolveDone = resolve; rejectDone = reject;
    });
    const ensureActive = () => assert.ok(active, 'Probe stopped');
    const stop = () => { active = false; rejectDone(new Error('Operator interrupted probe')); };
    const onError = (error: unknown) => { if (active) rejectDone(error); };
    process.on('SIGINT', stop);
    client.on('error', onError);
    const log = (event: string, fields: object) => console.log(JSON.stringify({ event, ...fields }));
    async function probe(info: ConnectionInfo): Promise<void> {
        const token = formatToken(info.token);
        log('device', { token, source: info.source, software: info.software });
        const service = client.devices.getFileTransferService(`net://${token}`);
        assert.ok(service !== null, 'FileTransfer unavailable');
        const inventory = uniqueSources(await service.getSources());
        ensureActive();
        log('inventory', { count: inventory.length });
        let valid = 0;
        let failed = 0;
        for (const { source, admitted } of inventory) {
            ensureActive();
            const identity = { name: source.name, database: source.database };
            if (!admitted) {
                failed++;
                log('source-refused', identity);
                continue;
            }
            // The transport has no request cancellation or independent transaction
            // routing after failure. Abort further wire operations on any I/O error.
            const start = process.hrtime.bigint();
            const raw = await service.getFileRange(source.database.location, 0, HEADER_BYTES);
            const rangeMs = Number(process.hrtime.bigint() - start) / 1e6;
            ensureActive();
            const afterSize = await service.getFileSize(source.database.location);
            ensureActive();
            try {
                assert.equal(afterSize, source.database.size, 'FileStat size changed during read');
                const header = inspectHeader(raw, afterSize);
                assert.ok(header.fileSizePageAligned, 'File size is not page aligned');
                assert.notEqual(header.declaredSizeMatchesStat, false, 'Authoritative page count mismatch');
                valid++;
                log('header', {
                    ...identity, returnedBytes: raw.length, rangeMs,
                    afterSize, header, status: 'HEADER_VALID_ONLY', identityVerified: false,
                    artworkVerified: false
                });
            } catch (error) {
                failed++;
                log('header-refused', {
                    ...identity, returnedBytes: raw.length,
                    afterSize, reason: String(error)
                });
            }
        }
        log('summary', {
            valid, failed, databaseIdentityVerified: false,
            fullDatabaseDownloads: 0, artworkReads: 0
        });
        assert.ok(valid > 0 && failed === 0, 'One or more sources refused; review evidence');
    }
    client.devices.on('connected', (info: ConnectionInfo) => {
        if (!active || selected || info.software.name !== 'JP20') return;
        selected = true;
        void probe(info).then(resolveDone, rejectDone);
    });
    console.log('F10A3a: remote SourceLocations, FileStat and first 100 database bytes only.');
    console.log('No full DB downloads, artwork reads, local DB opens or disk writes.');
    const deadline = new Promise<void>((_resolve, reject) => {
        timer = setTimeout(() => { active = false; reject(new Error('Probe deadline exceeded')); }, DEADLINE_MS);
    });
    try {
        await Promise.race([client.connect().then(() => done), done, deadline]);
        console.log('F10A3a header evidence captured: REVIEW REQUIRED');
    } finally {
        active = false;
        if (timer !== undefined) clearTimeout(timer);
        process.removeListener('SIGINT', stop);
        if (client.isConnected) await client.disconnect();
        else client.devices.disconnectAll();
        console.log('StageLinQ session disconnected.');
    }
}

async function main(): Promise<void> {
    syntheticTests();
    if (!process.argv.includes('--self-test-only')) await liveProbe();
}

if (require.main === module) {
    main().catch(error => { console.error('F10A3a FAILED:', error); process.exitCode = 1; });
}
