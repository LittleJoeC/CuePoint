import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';

// Stage S3-F9C3B: OFFLINE mixer scale/provenance research.
// Existing S1 recordings are READ ONLY. No StageLinQ connection, hardware
// commands, database access, recording writes, or dashboard state admission.
// An observed value range is NOT a proven physical channel assignment or
// a validated normalization rule. Keep live faders unavailable.

const MAX_FILES = 40;
const MAX_BYTES = 128 * 1024 * 1024;
const MAX_LINES = 900_000;
const MAX_LINE_CHARS = 2 * 1024 * 1024;
const EPS = 0.000001;
const STEP = 0.02;

const CHANNELS = [1, 2, 3, 4] as const;
const numericPaths: readonly string[] = [
    ...CHANNELS.map(n => `/Mixer/CH${n}faderPosition`),
    '/Mixer/CrossfaderPosition',
    ...CHANNELS.map(n => `/Engine/Deck${n}/ExternalMixerVolume`)
];
const assignmentPaths: readonly string[] =
    CHANNELS.map(n => `/Mixer/ChannelAssignment${n}`);

type SampleStats = {
    messages: number;
    valid: number;
    invalid: number;
    low: number;
    high: number;
    aboveOne: number;
    belowZero: number;
    aboveOneTwentySeven: number;
    centigrid: number;
    exactChanges: number;
    largeChanges: number;
    previous: number | null;
};
type Recording = {
    filename: string;
    absolutePath: string;
    sha256: string;
    lines: number;
    malformed: number;
    states: number;
    sampleStats: Map<string, SampleStats>;
    assignments: Map<string, Map<string, number>>;
};

function sampleValue(raw: unknown): number | null {
    const candidate = typeof raw === 'number' ? raw :
        raw !== null && typeof raw === 'object' && !Array.isArray(raw)
            ? (raw as Record<string, unknown>).value : null;
    return typeof candidate === 'number' && Number.isFinite(candidate)
        ? candidate : null;
}
function asRawSummary(raw: unknown): string {
    const encoded = JSON.stringify(raw);
    return (encoded === undefined ? 'undefined' : encoded).slice(0, 90);
}
function onCentigrid(value: number): boolean {
    return Math.abs(value * 100 - Math.round(value * 100)) <= EPS;
}
function emptyStats(): SampleStats {
    return {
        messages: 0, valid: 0, invalid: 0, low: Infinity,
        high: -Infinity, aboveOne: 0, belowZero: 0,
        aboveOneTwentySeven: 0, centigrid: 0,
        exactChanges: 0, largeChanges: 0, previous: null
    };
}
function observe(stats: SampleStats, raw: unknown): void {
    stats.messages++;
    const value = sampleValue(raw);
    if (value === null) { stats.invalid++; return; }
    stats.valid++;
    stats.low = Math.min(stats.low, value);
    stats.high = Math.max(stats.high, value);
    if (value > 1 + EPS) stats.aboveOne++;
    if (value < -EPS) stats.belowZero++;
    if (value > 1.27 + EPS) stats.aboveOneTwentySeven++;
    if (onCentigrid(value)) stats.centigrid++;
    if (stats.previous !== null && Math.abs(value - stats.previous) > EPS) {
        stats.exactChanges++;
        if (Math.abs(value - stats.previous) >= STEP - EPS) {
            stats.largeChanges++;
        }
    }
    stats.previous = value;
}
function statFor(map: Map<string, SampleStats>, key: string): SampleStats {
    let stats = map.get(key);
    if (stats === undefined) { stats = emptyStats(); map.set(key, stats); }
    return stats;
}
function addAssignment(recording: Recording, key: string, raw: unknown): void {
    const counts = recording.assignments.get(key) ?? new Map<string, number>();
    const example = asRawSummary(raw);
    counts.set(example, (counts.get(example) ?? 0) + 1);
    recording.assignments.set(key, counts);
}
function observeRow(recording: Recording, raw: unknown): void {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return;
    const row = raw as Record<string, unknown>;
    if (row.kind !== 'stateMap') return;
    recording.states++;
    const name = row.path;
    if (typeof name !== 'string') return;
    if (numericPaths.includes(name)) observe(statFor(recording.sampleStats, name), row.raw);
    if (assignmentPaths.includes(name)) addAssignment(recording, name, row.raw);
}
async function scan(filename: string): Promise<Recording> {
    const size = fs.statSync(filename).size;
    if (size <= 0 || size > MAX_BYTES) throw new Error('Refused recording size: ' + filename);
    const recording: Recording = {
        filename: path.basename(filename), absolutePath: filename,
        sha256: '', lines: 0, malformed: 0, states: 0,
        sampleStats: new Map(), assignments: new Map()
    };
    const hash = crypto.createHash('sha256');
    const input = fs.createReadStream(filename);
    input.on('data', (chunk) => { hash.update(chunk); });
    const reader = readline.createInterface({ input, crlfDelay: Infinity });
    try {
        for await (const line of reader) {
            recording.lines++;
            if (recording.lines > MAX_LINES || line.length > MAX_LINE_CHARS) {
                throw new Error('Refused oversized recording contents: ' + filename);
            }
            if (line.trim().length === 0) continue;
            let parsed: unknown;
            try { parsed = JSON.parse(line) as unknown; }
            catch { recording.malformed++; continue; }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                recording.malformed++;
                continue;
            }
            observeRow(recording, parsed);
        }
    } finally {
        reader.close();
        input.destroy();
    }
    recording.sha256 = hash.digest('hex');
    return recording;
}
function discover(): string[] {
    const candidates: string[] = [];
    for (const dir of [path.resolve('ReplayData'), process.cwd()]) {
        if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (!entry.isFile() || !/^StageS1-.*\.jsonl$/i.test(entry.name)) continue;
            const filename = path.resolve(dir, entry.name);
            if (fs.statSync(filename).size <= MAX_BYTES) candidates.push(filename);
        }
    }
    candidates.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    return [...new Set(candidates)].slice(0, MAX_FILES);
}
function fmt(value: number): string {
    return Number.isFinite(value) ? value.toFixed(3) : '—';
}
function test(): void {
    const r: Recording = {
        filename: 'fixture', absolutePath: '', sha256: '',
        lines: 0, malformed: 0, states: 0,
        sampleStats: new Map(), assignments: new Map()
    };
    const push = (p: string, raw: unknown): void => {
        observeRow(r, { kind: 'stateMap', path: p, raw });
    };
    push('/Mixer/CH1faderPosition', { type: 0, value: 0 });
    push('/Mixer/CH1faderPosition', { value: 0.01 });
    push('/Mixer/CH1faderPosition', { value: 1.27 });
    push('/Mixer/CrossfaderPosition', { value: 0.65 });
    push('/Mixer/ChannelAssignment1', { type: 0, value: 2 });
    push('/Mixer/ChannelAssignment1', { type: 0, value: 2 });
    push('/Mixer/ChannelAssignment2', { string: 'A' });
    push('/Mixer/CH2faderPosition', { value: 'not a number' });
    push('/Mixer/CrossfaderPosition', { value: NaN });
    push('/Unknown/CH1faderPosition', { value: 0.5 });
    const ch1 = r.sampleStats.get('/Mixer/CH1faderPosition');
    assert.ok(ch1);
    assert.equal(ch1.valid, 3);
    assert.equal(ch1.exactChanges, 2);
    assert.equal(ch1.largeChanges, 1);
    assert.equal(ch1.aboveOne, 1);
    assert.equal(ch1.aboveOneTwentySeven, 0);
    assert.equal(ch1.centigrid, 3);
    assert.equal(r.sampleStats.get('/Mixer/CH2faderPosition')?.invalid, 1);
    assert.equal(r.assignments.get('/Mixer/ChannelAssignment1')?.size, 1);
    assert.equal(r.assignments.get('/Mixer/ChannelAssignment1')?.values().next().value, 2);
    assert.equal(r.sampleStats.size, 3);
    assert.equal(onCentigrid(0.657), false);
    console.log('Synthetic controls: PASS (step sensitivity, raw bounds, assignment provenance)');
}
function aggregate(recordings: readonly Recording[]): void {
    const consolidated = new Map<string, {
        recordings: number; messages: number;
        valid: number; invalid: number; low: number; high: number;
        aboveOne: number; aboveOneTwentySeven: number; belowZero: number;
        centigrid: number; exactChanges: number; largeChanges: number
    }>();
    for (const recording of recordings) {
        for (const [name, stats] of recording.sampleStats) {
            const combined = consolidated.get(name) ?? {
                recordings: 0, messages: 0, valid: 0, invalid: 0,
                low: Infinity, high: -Infinity, aboveOne: 0,
                aboveOneTwentySeven: 0, belowZero: 0, centigrid: 0,
                exactChanges: 0, largeChanges: 0
            };
            combined.recordings++;
            combined.messages += stats.messages;
            combined.valid += stats.valid;
            combined.invalid += stats.invalid;
            combined.low = Math.min(combined.low, stats.low);
            combined.high = Math.max(combined.high, stats.high);
            combined.aboveOne += stats.aboveOne;
            combined.aboveOneTwentySeven += stats.aboveOneTwentySeven;
            combined.belowZero += stats.belowZero;
            combined.centigrid += stats.centigrid;
            combined.exactChanges += stats.exactChanges;
            combined.largeChanges += stats.largeChanges;
            consolidated.set(name, combined);
        }
    }
    console.log('\nRAW CHANNEL/DECK SIGNALS (no physical mapping asserted)');
    for (const name of numericPaths) {
        const s = consolidated.get(name);
        if (!s || s.valid === 0) { console.log(name + ': not observed'); continue; }
        console.log(`${name}: files=${s.recordings} messages=${s.messages} ` +
            `range=${fmt(s.low)}..${fmt(s.high)} ` +
            `raw>1=${s.aboveOne} raw>1.27=${s.aboveOneTwentySeven} raw<0=${s.belowZero}`);
        console.log(`  hundredth-grid=${(100 * s.centigrid / s.valid).toFixed(1)}% ` +
            `small+large value changes=${s.exactChanges} ` +
            `adjacent changes>=0.02=${s.largeChanges}, invalid=${s.invalid}`);
    }
    console.log('\nCHANNEL ASSIGNMENT MESSAGES (raw, not interpreted)');
    for (const name of assignmentPaths) {
        const evidence = new Map<string, number>();
        let count = 0;
        for (const recording of recordings) {
            for (const [raw, n] of recording.assignments.get(name) ?? []) {
                count += n;
                evidence.set(raw, (evidence.get(raw) ?? 0) + n);
            }
        }
        console.log(`${name}: ${count} messages`);
        for (const [raw, n] of [...evidence.entries()].slice(0, 4)) {
            console.log(`  ${n} × ${raw}`);
        }
    }
    console.log('\nMOST INFORMATIVE UNIQUE RECORDINGS');
    const ranked = recordings.map(r => ({
        file: r.filename,
        count: [...r.sampleStats.values()].reduce((sum, s) => sum + s.exactChanges, 0),
        assignments: [...r.assignments.values()].reduce((sum, m) =>
            sum + [...m.values()].reduce((t, n) => t + n, 0), 0)
    })).sort((a, b) => b.count - a.count);
    for (const row of ranked.slice(0, 6)) console.log(
        `  ${row.file}: incremental numeric movements=${row.count}, assignments=${row.assignments}`);
    console.log('\nInterpretation limits: hundredth-grid and 1.27 are candidate wire-scale clues,');
    console.log('NOT a verified normalization rule. Per-deck ExternalMixerVolume and physical');
    console.log('mixer channels have distinct meanings. Do not feed these into live dashboard');
    console.log('faders/crossfader until physical positions and assignments are validated.');
}
async function main(): Promise<void> {
    console.log('Stage S3-F9C3B - Offline Mixer Scaling / Assignment Evidence');
    console.log('Hardware NONE | JSONL READ ONLY | device/database/dashboard writes NONE');
    test();
    const args = process.argv.slice(2);
    const paths = args.length > 0 ? args.map(p => path.resolve(p)) : discover();
    if (paths.length === 0) { console.log('No S1 recordings found.'); return; }
    console.log(`Recording paths selected: ${paths.length}`);
    const unique: Recording[] = [];
    const seen = new Map<string, string>();
    for (const filename of paths) {
        if (path.extname(filename).toLowerCase() !== '.jsonl' ||
            !fs.existsSync(filename) || !fs.statSync(filename).isFile()) {
            throw new Error(`Refused missing/non-JSONL file: ${filename}`);
        }
        const recording = await scan(filename);
        const previous = seen.get(recording.sha256);
        if (previous !== undefined) {
            console.log(`  Duplicate content: ${recording.filename} (same bytes as ${previous})`);
            continue;
        }
        seen.set(recording.sha256, recording.filename);
        unique.push(recording);
    }
    console.log(`Distinct file contents: ${unique.length}/${paths.length}`);
    console.log(`StateMap total in distinct recordings: ` +
        unique.reduce((sum, r) => sum + r.states, 0));
    const malformed = unique.reduce((sum, r) => sum + r.malformed, 0);
    console.log(`Malformed rows: ${malformed}`);
    aggregate(unique);
    console.log('\nAUDIT COMPLETE: OFFLINE ONLY; NO LIVE MIXER ADMISSION.');
}
if (require.main === module) {
    void main().catch((err: unknown) => {
        console.error('F9C3B offline mixer scale audit FAILED:', err);
        process.exitCode = 1;
    });
}
