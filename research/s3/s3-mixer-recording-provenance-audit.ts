import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';

// Stage S3-F9C3A: hardware-free, READ-ONLY mixer evidence inventory.
// Reads existing S1 JSONL recordings. Never connects to StageLinQ, reads
// Engine DJ databases, modifies recordings, or asserts a deck/fader mapping.
// No live mixer values are admitted to the dashboard by this audit.

const MAX_RECORDINGS = 40;
const MAX_RECORDING_BYTES = 128 * 1024 * 1024;
const MAX_RECORDS_PER_FILE = 900_000;
const MAX_LINE_CHARS = 2 * 1024 * 1024;
const MIN_SIGNIFICANT_CHANGE = 0.02;

type MixerPathKind = 'channel-fader' | 'crossfader' |
    'channel-assignment' | 'deck-external-volume' | 'other-mixer';
type MixerStat = {
    path: string;
    kind: MixerPathKind;
    samples: number;
    numeric: number;
    invalid: number;
    changes: number;
    first: number | null;
    last: number | null;
    minimum: number | null;
    maximum: number | null;
    firstAt: number | null;
    lastAt: number | null;
    exampleRaw: string | null;
};
type FileSummary = {
    file: string;
    lines: number;
    malformed: number;
    stateMap: number;
    mixer: number;
    markers: string[];
    tracks: number;
    stats: Map<string, MixerStat>;
};

function classify(statePath: unknown): MixerPathKind | null {
    if (typeof statePath !== 'string') return null;
    if (/^\/Mixer\/CH[1-4]faderPosition$/i.test(statePath)) return 'channel-fader';
    if (/^\/Mixer\/CrossfaderPosition$/i.test(statePath)) return 'crossfader';
    if (/^\/Mixer\/ChannelAssignment[1-4]$/i.test(statePath)) return 'channel-assignment';
    if (/^\/Engine\/Deck[1-4]\/ExternalMixerVolume$/i.test(statePath)) {
        return 'deck-external-volume';
    }
    if (/^\/Mixer\//i.test(statePath) ||
        /(?:fader|mixer)/i.test(statePath)) return 'other-mixer';
    return null;
}

function numericValue(raw: unknown): number | null {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const value = (raw as Record<string, unknown>).value;
        return typeof value === 'number' && Number.isFinite(value) ? value : null;
    }
    return null;
}

function elapsedMs(value: unknown): number | null {
    if (typeof value !== 'string' || !/^\d{1,22}$/.test(value)) return null;
    return Number(BigInt(value) / 1_000_000n);
}

function emptySummary(file: string): FileSummary {
    return {
        file, lines: 0, malformed: 0, stateMap: 0, mixer: 0,
        markers: [], tracks: 0, stats: new Map()
    };
}

function observe(summary: FileSummary, row: Record<string, unknown>): void {
    if (row.kind === 'manualMarker') {
        if (typeof row.label === 'string' && summary.markers.length < 12) {
            summary.markers.push(`${formatMs(elapsedMs(row.localElapsedNs))} ${row.label.slice(0, 80)}`);
        }
    }
    if (row.kind === 'trackLoaded') summary.tracks++;
    if (row.kind !== 'stateMap') return;
    summary.stateMap++;
    const kind = classify(row.path);
    if (kind === null || typeof row.path !== 'string') return;
    summary.mixer++;
    let stat = summary.stats.get(row.path);
    if (!stat) {
        stat = {
            path: row.path, kind, samples: 0, numeric: 0, invalid: 0,
            changes: 0, first: null, last: null, minimum: null, maximum: null,
            firstAt: null, lastAt: null, exampleRaw: null
        };
        summary.stats.set(row.path, stat);
    }
    stat.samples++;
    const value = numericValue(row.raw);
    if (value === null) {
        stat.invalid++;
        if (stat.exampleRaw === null) {
            stat.exampleRaw = JSON.stringify(row.raw)?.slice(0, 110) ?? 'undefined';
        }
        return;
    }
    const at = elapsedMs(row.localElapsedNs);
    stat.numeric++;
    if (stat.first === null) { stat.first = value; stat.firstAt = at; }
    if (stat.last !== null && Math.abs(stat.last - value) >= MIN_SIGNIFICANT_CHANGE) {
        stat.changes++;
    }
    stat.last = value;
    stat.lastAt = at;
    stat.minimum = stat.minimum === null ? value : Math.min(stat.minimum, value);
    stat.maximum = stat.maximum === null ? value : Math.max(stat.maximum, value);
}

function formatMs(ms: number | null): string {
    if (ms === null || !Number.isFinite(ms) || ms < 0) return '?';
    return `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
}

function fixed(value: number | null): string {
    return value === null ? '—' : value.toFixed(3);
}

async function scan(filePath: string): Promise<FileSummary> {
    const size = fs.statSync(filePath).size;
    if (size <= 0 || size > MAX_RECORDING_BYTES) {
        throw new Error(`Refused empty or oversized file: ${path.basename(filePath)}`);
    }
    const summary = emptySummary(path.basename(filePath));
    const input = fs.createReadStream(filePath, { encoding: 'utf8' });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    try {
        for await (const line of lines) {
            if (++summary.lines > MAX_RECORDS_PER_FILE) {
                throw new Error(`Exceeded record limit: ${summary.file}`);
            }
            if (line.length > MAX_LINE_CHARS) {
                throw new Error(`Exceeded line length: ${summary.file}:${summary.lines}`);
            }
            if (!line.trim()) continue;
            let item: unknown;
            try { item = JSON.parse(line) as unknown; }
            catch { summary.malformed++; continue; }
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
                summary.malformed++;
                continue;
            }
            observe(summary, item as Record<string, unknown>);
        }
    } finally {
        lines.close();
        input.destroy();
    }
    return summary;
}

function discover(): string[] {
    const files: string[] = [];
    const directories = [path.resolve(process.cwd(), 'ReplayData'), process.cwd()];
    for (const dir of directories) {
        if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (!entry.isFile() || !/^StageS1-.*\.jsonl$/i.test(entry.name)) continue;
            const fullPath = path.resolve(dir, entry.name);
            const size = fs.statSync(fullPath).size;
            if (size > 0 && size <= MAX_RECORDING_BYTES) files.push(fullPath);
        }
    }
    const unique = [...new Set(files)];
    unique.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    if (unique.length > MAX_RECORDINGS) {
        console.log(`Found ${unique.length} recordings; scanning ${MAX_RECORDINGS} newest. ` +
            'Pass an explicit filename to inspect an older recording.');
    }
    return unique.slice(0, MAX_RECORDINGS);
}

function syntheticControls(): void {
    const s = emptySummary('synthetic');
    const push = (key: string, raw: unknown, ns: string): void => {
        observe(s, { kind: 'stateMap', path: key, raw, localElapsedNs: ns });
    };
    push('/Mixer/CH1faderPosition', { type: 0, value: 0.1 }, '1000000000');
    push('/Mixer/CH1faderPosition', { type: 0, value: 0.9 }, '1500000000');
    push('/Mixer/CrossfaderPosition', { value: 0.5 }, '1700000000');
    push('/Engine/Deck2/ExternalMixerVolume', 0.7, '2000000000');
    push('/Mixer/ChannelAssignment1', { string: 'A' }, '2100000000');
    push('/Engine/Deck1/Track/SongName', { value: 1 }, '2200000000');
    assert.equal(s.stateMap, 6);
    assert.equal(s.mixer, 5);
    assert.equal(s.stats.size, 4);
    assert.equal(s.stats.get('/Mixer/CH1faderPosition')?.changes, 1);
    assert.equal(s.stats.get('/Mixer/CH1faderPosition')?.minimum, 0.1);
    assert.equal(s.stats.get('/Mixer/CH1faderPosition')?.maximum, 0.9);
    assert.equal(s.stats.get('/Mixer/ChannelAssignment1')?.invalid, 1);
    assert.equal(numericValue({ value: '0.5' }), null);
    console.log('Synthetic controls: PASS (exact paths, numbers, changes, refusal)');
}

function report(summary: FileSummary): void {
    console.log(`\n${summary.file}`);
    console.log(`  Lines=${summary.lines}, malformed=${summary.malformed}, ` +
        `StateMap=${summary.stateMap}, mixer candidates=${summary.mixer}, ` +
        `track loads=${summary.tracks}`);
    for (const marker of summary.markers) console.log(`  Manual marker: ${marker}`);
    if (summary.stats.size === 0) {
        console.log('  No mixer-related StateMap paths recorded.');
        return;
    }
    for (const stat of [...summary.stats.values()].sort((a, b) => a.path.localeCompare(b.path))) {
        console.log(`  ${stat.path} [${stat.kind}]`);
        console.log(`    messages=${stat.samples}, numeric=${stat.numeric}, ` +
            `non-numeric=${stat.invalid}, changes>=0.02=${stat.changes}`);
        if (stat.numeric > 0) {
            console.log(`    first=${fixed(stat.first)} @${formatMs(stat.firstAt)}, ` +
                `last=${fixed(stat.last)} @${formatMs(stat.lastAt)}, ` +
                `range=${fixed(stat.minimum)}..${fixed(stat.maximum)}`);
        } else if (stat.exampleRaw !== null) {
            console.log(`    example raw value: ${stat.exampleRaw}`);
        }
    }
}

async function main(): Promise<void> {
    console.log('Stage S3-F9C3A — Recorded Mixer State Provenance Audit');
    console.log('Hardware NONE | recordings READ ONLY | no UI admission | no writes');
    syntheticControls();
    const argumentsFromUser = process.argv.slice(2);
    const sources = argumentsFromUser.length > 0
        ? argumentsFromUser.map(arg => path.resolve(process.cwd(), arg))
        : discover();
    if (sources.length === 0) {
        console.log('No StageS1-*.jsonl found in ReplayData or repository root.');
        console.log('Optionally pass a recording path as an argument.');
        return;
    }
    console.log(`Recordings selected: ${sources.length}`);
    let withMixerEvidence = 0;
    let totalMessages = 0;
    for (const filename of sources) {
        if (path.extname(filename).toLowerCase() !== '.jsonl' ||
            !fs.existsSync(filename) || !fs.statSync(filename).isFile()) {
            throw new Error(`Expected an existing .jsonl file: ${filename}`);
        }
        const summary = await scan(filename);
        totalMessages += summary.mixer;
        if (summary.mixer > 0) withMixerEvidence++;
        report(summary);
    }
    console.log(`\nAUDIT COMPLETE: ${withMixerEvidence}/${sources.length} recordings ` +
        `with mixer-related states; ${totalMessages} candidate messages.`);
    console.log('Candidate mixer paths are not verified physical deck/channel assignments.');
    console.log('Do not populate live faders/crossfader from this report alone.');
}

if (require.main === module) {
    void main().catch((error: unknown) => {
        console.error('F9C3A mixer evidence audit FAILED:', error);
        process.exitCode = 1;
    });
}
