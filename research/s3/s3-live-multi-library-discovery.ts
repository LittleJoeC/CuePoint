import * as assert from 'node:assert/strict';
import * as readline from 'node:readline';
import type { Source } from '../../types';

// S3-F10A1: discovery evidence only. No database reads, artwork fetches,
// cache changes, dashboard imports, or production identity decisions.
// Verified source baseline: cfc591563de16363d013a0935c620ecb61b93f7e.
const BASELINE = 'cfc591563de16363d013a0935c620ecb61b93f7e';
const DEVICE_SOFTWARE = 'JP20'; // Existing SC Live 4 implementation; no pinned token.
const SOURCE_LOCATIONS = 0x03; // FileTransfer.ts MessageId.SourceLocations.
const MAX_SOURCES = 24;
const MAX_STATE_EVENTS = 1200;
const INVENTORY_TIMEOUT_MS = 180_000;
const SESSION_TIMEOUT_MS = 600_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FIELDS = new Set(['TrackNetworkPath', 'TrackUri', 'SongLoaded',
    'SongName', 'TrackName', 'ArtistName', 'TrackLength', 'SampleRate']);

type TrackPath = { token: string; source: string; relative: string };
type DeckState = Record<string, unknown>;
function safeSegment(s: string): boolean {
    return s.length > 0 && s.length <= 255 && s !== '.' && s !== '..' &&
        !/[\\/\x00-\x1f\x7f]/.test(s);
}
function parsePath(raw: unknown): TrackPath | null {
    if (typeof raw !== 'string' || raw.length > 2048 || /[\x00-\x1f\x7f]/.test(raw)) return null;
    const match = /^net:\/\/([^/]+)\/([^/]+)\/Engine Library\/(Music\/.+)$/i.exec(raw);
    if (!match || !UUID.test(match[1]) || !safeSegment(match[2]) ||
        !match[3].split('/').every(safeSegment)) return null;
    return { token: match[1].toLowerCase(), source: match[2], relative: match[3] };
}
function inventory(raw: readonly string[], dbs: readonly Source[]) {
    if (raw.length === 0 || raw.length > MAX_SOURCES || dbs.length > MAX_SOURCES ||
        !raw.every(safeSegment) || new Set(raw).size !== raw.length) {
        throw new Error('Missing, duplicate, unsafe or excessive raw source inventory.');
    }
    // Refuse labels which collide under conventional Windows normalization;
    // preserve the wire spelling and do not use normalization to pick a source.
    const canonical = raw.map(x => x.normalize('NFC').toLowerCase());
    if (new Set(canonical).size !== raw.length) throw new Error('Source label collision.');
    const seen = new Set<string>();
    for (const db of dbs) {
        const name = db.name;
        const root = `/${name}/Engine Library/`;
        if (!raw.includes(name) || seen.has(name) ||
            ![`${root}Database2/m.db`, `${root}m.db`].includes(db.database?.location) ||
            !Number.isSafeInteger(db.database?.size) || db.database.size <= 0) {
            throw new Error('Unexpected or ambiguous database inventory entry.');
        }
        seen.add(name);
    }
    return raw.map(name => ({ name, database: dbs.find(db => db.name === name)?.database ?? null }));
}
type Inventory = ReturnType<typeof inventory>;
function association(path: unknown, token: string, sources: Inventory | null) {
    const parsed = parsePath(path);
    if (path === '') return { status: 'EMPTY_PATH' };
    if (!parsed) return { status: 'UNSUPPORTED_OR_UNOBSERVED_PATH' };
    if (parsed.token !== token.toLowerCase()) return { status: 'OTHER_PATH_DEVICE', parsed };
    if (sources === null) return { status: 'INVENTORY_UNAVAILABLE', parsed };
    const source = sources.find(s => s.name === parsed.source);
    if (!source) return { status: 'SOURCE_NOT_IN_INVENTORY', parsed };
    return { status: source.database ? 'EXACT_SOURCE_AND_TOKEN_WITH_DB_STAT' : 'SOURCE_WITHOUT_DB_STAT',
        parsed, database: source.database };
}
function syntheticTests(): void {
    const token = '11111111-2222-3333-4444-555555555555';
    const raw = ['Alpha (SD)', 'Beta (SD)', 'No DB'];
    const dbs = raw.slice(0, 2).map(name => ({ name,
        database: { location: `/${name}/Engine Library/Database2/m.db`, size: 1234 } }));
    const sources = inventory(raw, dbs);
    const p = (name: string) => `net://${token}/${name}/Engine Library/Music/same.mp3`;
    assert.equal(association(p(raw[0]), token, sources).status, 'EXACT_SOURCE_AND_TOKEN_WITH_DB_STAT');
    assert.equal(association(p(raw[1]), token, sources).status, 'EXACT_SOURCE_AND_TOKEN_WITH_DB_STAT');
    assert.notDeepEqual(association(p(raw[0]), token, sources), association(p(raw[1]), token, sources));
    assert.equal(association(p(raw[2]), token, sources).status, 'SOURCE_WITHOUT_DB_STAT');
    assert.equal(association(p('alpha (SD)'), token, sources).status, 'SOURCE_NOT_IN_INVENTORY');
    assert.equal(association(p(raw[0]), 'other', sources).status, 'OTHER_PATH_DEVICE');
    assert.equal(association(p(raw[0]), token, null).status, 'INVENTORY_UNAVAILABLE');
    assert.equal(association('', token, sources).status, 'EMPTY_PATH');
    assert.equal(parsePath(p(raw[0]).replace('same.mp3', '../bad.mp3')), null);
    assert.equal(parsePath('streaming://x'), null);
    assert.throws(() => inventory(['Alpha', 'alpha'], []));
    assert.throws(() => inventory([raw[0], raw[0]], dbs));
    assert.throws(() => inventory(raw, [{ ...dbs[0], database: dbs[1].database }]));
    console.log('F10A1 synthetic controls: PASS (path separation, missing DB, ambiguity, refusal)');
}

async function live(): Promise<void> {
    // Delay hardware/library imports until AFTER --self-test-only handling.
    const { StageLinqInstance } = await import('../../StageLinq');
    const { ActingAsDevice } = await import('../../types');
    const { formatToken } = await import('../../utils');
    const client = new StageLinqInstance({ actingAs: ActingAsDevice.NowPlaying,
        downloadDbSources: false, enableFileTranfer: true, maxRetries: 3 });
    const started = process.hrtime.bigint();
    let seq = 0;
    const emit = (event: string, payload: object = {}) => console.log(JSON.stringify({
        seq: ++seq, elapsedMs: Number(process.hrtime.bigint() - started) / 1e6,
        utc: new Date().toISOString(), event, ...payload }));
    const decks = new Map<number, DeckState>();
    const observedMatches = new Set<string>();
    let selectedToken: string | null = null;
    let sources: Inventory | null = null;
    let active = true;
    let failure = false;
    let stateCount = 0;
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    const input = readline.createInterface({ input: process.stdin, output: process.stdout });
    const stop = (reason: string, failed = false) => {
        if (!active) return;
        active = false; failure ||= failed;
        emit('stop', { reason }); finish();
    };
    const report = (deck: number, path: unknown) => {
        const result = association(path, selectedToken ?? '', sources);
        if (result.status === 'EXACT_SOURCE_AND_TOKEN_WITH_DB_STAT' && result.parsed) {
            observedMatches.add(JSON.stringify([deck, result.parsed.source]));
        }
        emit('path-evidence', { deck, rawPath: path ?? null, ...result });
    };
    const snapshot = (label: string) => emit('snapshot', { label,
        deviceToken: selectedToken, decks: [1, 2, 3, 4].map(deck => ({
            deck, latestIndependentObservations: decks.get(deck) ?? {},
            pathEvidence: association(decks.get(deck)?.TrackNetworkPath, selectedToken ?? '', sources)
        })) });
    input.on('line', line => {
        const value = line.trim();
        if (value.toLowerCase() === 'quit') stop('operator quit');
        else if (value.toLowerCase().startsWith('mark ')) snapshot(value.slice(5, 205));
        else if (value.toLowerCase() === 'snapshot') snapshot('operator snapshot');
        else console.log('Commands: snapshot | mark <description> | quit');
    });
    input.on('SIGINT', () => stop('Ctrl+C'));
    input.on('close', () => stop('stdin closed'));
    const onSigint = () => stop('Ctrl+C');
    process.on('SIGINT', onSigint);
    const inventoryTimer = setTimeout(() => { if (!sources) stop('inventory deadline', true); }, INVENTORY_TIMEOUT_MS);
    const sessionTimer = setTimeout(() => stop('session deadline'), SESSION_TIMEOUT_MS);
    client.devices.on('connected', info => {
        if (!active) return;
        const token = formatToken(info.token);
        emit('device-connected', { token, source: info.source, action: info.action,
            address: info.address, port: info.port, software: info.software });
        if (info.software.name !== DEVICE_SOFTWARE) {
            emit('device-not-selected', { token, reason: 'not baseline SC Live 4 software identifier' });
            return;
        }
        if (selectedToken !== null) {
            stop('second SC Live 4 connection observed; rerun with only target device', true);
            return;
        }
        selectedToken = token;
        void (async () => {
            const service = client.devices.getFileTransferService(`net://${token}`);
            if (!service) { stop('FileTransfer unavailable', true); return; }
            let raw: string[] | null = null;
            let responses = 0;
            const onMessage = (message: { id: number; message: unknown }) => {
                if (message.id !== SOURCE_LOCATIONS || !active) return;
                responses++;
                const names = (message.message as { sources?: unknown } | null)?.sources;
                if (!Array.isArray(names) || !names.every(x => typeof x === 'string') || names.length > MAX_SOURCES) {
                    emit('raw-source-list-refused', { count: Array.isArray(names) ? names.length : null });
                    return;
                }
                raw = names.slice();
                emit('raw-source-list', { token, names: raw });
            };
            service.addListener('message', onMessage);
            try {
                // Public API: SourceLocations + FileStat only. It does not download.
                const dbs = await service.getSources();
                if (!active) return;
                emit('database-stat-results', { token, sources: dbs });
                if (responses !== 1 || raw === null) throw new Error('No unique usable raw source response.');
                sources = inventory(raw, dbs);
                clearTimeout(inventoryTimer);
                for (const source of sources) {
                    emit('source-inventory', { token, ...source,
                        artworkRootCandidate: source.database ? `/${source.name}/Engine Library/Artwork/` : null,
                        artworkStatus: 'NOT_VERIFIED' });
                }
                emit('inventory-ready', { count: sources.length, databaseBacked: dbs.length });
                for (const [deck, state] of decks) {
                    if ('TrackNetworkPath' in state) report(deck, state.TrackNetworkPath);
                }
                console.log('Inventory ready. Load tracks, then type mark <description> after each test.');
            } catch (error) {
                if (active) {
                    failure = true;
                    emit('inventory-error', { error: String(error) });
                    console.log('Inventory failed; StateMap observations remain available. Type quit when finished.');
                    clearTimeout(inventoryTimer);
                }
            } finally { service.removeListener('message', onMessage); }
        })().catch(error => stop(`discovery error: ${String(error)}`, true));
    });
    client.devices.on('message', (info, data) => {
        if (!active || selectedToken === null || formatToken(info.token) !== selectedToken) return;
        const match = /^\/Engine\/Deck([1-4])\/Track\/([^/]+)$/.exec(data.message.name);
        if (!match || !FIELDS.has(match[2]) || data.message.json === undefined) return;
        const deck = Number(match[1]);
        const field = match[2];
        const raw = data.message.json;
        // Keep each original small JSON observation; do not infer coherent load epochs.
        const encoded = JSON.stringify(raw);
        if (encoded === undefined || encoded.length > 8192) {
            emit('state-value-refused', { deck, field });
            stop('oversized StateMap field', true); return;
        }
        const value: unknown = field === 'TrackNetworkPath' ? raw?.string : raw;
        const state = decks.get(deck) ?? {};
        if (JSON.stringify(state[field]) === JSON.stringify(value)) return;
        if (++stateCount > MAX_STATE_EVENTS) { stop('StateMap evidence limit', true); return; }
        state[field] = value; decks.set(deck, state);
        emit('state', { token: selectedToken, deck, name: data.message.name, json: raw });
        if (field === 'TrackNetworkPath') report(deck, value);
    });
    client.on('error', error => stop(`StageLinQ error: ${String(error)}`, true));
    try {
        emit('start', { baseline: BASELINE, automaticDatabaseDownloads: false,
            remoteOperations: 'SourceLocations + FileStat + existing telemetry subscriptions',
            databaseContents: 'NONE', artworkContents: 'NONE' });
        await client.connect();
        console.log('Awaiting SC Live 4 source inventory. Commands: snapshot | mark <description> | quit');
        await done;
    } finally {
        active = false;
        clearTimeout(inventoryTimer); clearTimeout(sessionTimer);
        process.removeListener('SIGINT', onSigint); input.close();
        snapshot('final');
        emit('summary', { inventoryAvailable: sources !== null, observedDeckSourcePairs:
            [...observedMatches].map(x => JSON.parse(x)), stateCount,
            status: failure || sources === null ? 'INCOMPLETE' : 'EVIDENCE_CAPTURED_REVIEW_REQUIRED' });
        // Existing transport waitForMessage timers may briefly outlive disconnect.
        const watchdog = setTimeout(() => { console.error('Shutdown exceeded 15 seconds'); process.exit(1); }, 15_000);
        watchdog.unref();
        try {
            if (client.isConnected) await client.disconnect();
            else client.devices.disconnectAll();
            emit('disconnected');
        } catch (error) { failure = true; emit('cleanup-error', { error: String(error) }); }
    }
    if (failure || sources === null) process.exitCode = 1;
}

async function main(): Promise<void> {
    syntheticTests();
    if (process.argv.includes('--self-test-only')) return;
    await live();
}
if (require.main === module) {
    main().catch(error => { console.error('F10A1 FAILED:', error); process.exitCode = 1; });
}
