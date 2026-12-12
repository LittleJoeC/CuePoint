
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { StageS2RecordedReplay }
    from './s2-recorded-replay';

import { StageS2PredictiveClock }
    from './s2-predictive-clock';

import type {
    ClockObservation,
    ClockUpdateResult,
    S2Deck
} from './s2-predictive-clock';

import type { ReplayObservation }
    from './s2-recorded-replay';

export type S2TrackReference = Readonly<{ sampleRate: number; sourceBpm: number }>;

// Only explicitly calibrated research inputs can authorize this older clock
// adapter. Current CuePoint replay has its own independently validated timing.
// No default track names, inferred rates, or implicit filesystem lookup.
export function readS2ResearchReferences(filename: string | undefined): ReadonlyMap<string, S2TrackReference> {
    assert.ok(filename, 'Explicit research reference JSON file required');
    const info = fs.lstatSync(filename);
    assert.ok(info.isFile() && !info.isSymbolicLink() && info.size <= 1024 * 1024, 'Invalid research reference file');
    const rows: unknown = JSON.parse(fs.readFileSync(filename, 'utf8'));
    assert.ok(Array.isArray(rows) && rows.length <= 4096, 'Invalid research reference inventory');
    const references = new Map<string, S2TrackReference>();
    for (const row of rows) {
        assert.ok(row && typeof row === 'object' && Object.keys(row).sort().join(',') === 'sampleRate,sourceBpm,trackPath');
        assert.ok(typeof row.trackPath === 'string' && row.trackPath.length > 0 && row.trackPath.length <= 2048 && !/[\x00-\x1f\x7f]/.test(row.trackPath));
        assert.ok(Number.isSafeInteger(row.sampleRate) && row.sampleRate > 0 && Number.isFinite(row.sourceBpm) && row.sourceBpm > 0);
        assert.ok(!references.has(row.trackPath), 'Duplicate research track reference');
        references.set(row.trackPath, Object.freeze({sampleRate:row.sampleRate, sourceBpm:row.sourceBpm}));
    }
    return references;
}

interface DeckState {
    trackKey: string | null;
    reference: S2TrackReference | null;
    playing: boolean | null;
}

const deckNames: readonly S2Deck[] = ['A', 'B', 'C', 'D'];

export class StageS2RecordedObservationAdapter {
    private generation: number | null = null;

    private readonly decks = new Map<S2Deck, DeckState>();

    private readonly references: ReadonlyMap<string, S2TrackReference>;
    public constructor(references: ReadonlyMap<string, S2TrackReference> = new Map()) {
        this.references = new Map([...references].map(([key,value]) => {
            assert.ok(typeof key === 'string' && key.length > 0 && Number.isSafeInteger(value.sampleRate) && value.sampleRate > 0 && Number.isFinite(value.sourceBpm) && value.sourceBpm > 0);
            return [key, Object.freeze({...value})];
        }));
        this.resetDecks();
    }

    private resetDecks(): void {
        this.decks.clear();

        for (const deck of deckNames) {
            this.decks.set(deck, {
                trackKey: null,
                reference: null,
                playing: null
            });
        }
    }

    public process(
        observation: ReplayObservation
    ): ClockObservation | null {
        const record = observation.record;

        // A new StageLinQ session must reacquire
        // track and transport metadata.
        if (typeof record.generation === 'number') {
            if (
                this.generation !== null &&
                record.generation < this.generation
            ) {
                return null;
            }

            if (
                this.generation === null ||
                record.generation > this.generation
            ) {
                this.generation = record.generation;
                this.resetDecks();
            }
        }

        if (record.kind === 'trackLoaded') {
            if (
                typeof record.deck !== 'string' ||
                typeof record.networkPath !== 'string' ||
                typeof record.trackPath !== 'string'
            ) {
                return null;
            }

            const match = /^1([ABCD])$/.exec(record.deck);

            if (match === null) {
                return null;
            }

            const deck = match[1] as S2Deck;
            const state = this.decks.get(deck)!;

            state.trackKey = record.networkPath;
            state.reference =
                this.references.get(record.trackPath) ?? null;

            return null;
        }

        if (record.kind === 'stateMap') {
            if (typeof record.path !== 'string') {
                return null;
            }

            const match = /^\/Engine\/Deck([1-4])\/(Play|PlayState)$/
                .exec(record.path);

            if (match === null) {
                return null;
            }

            const deck = deckNames[Number(match[1]) - 1];
            const raw = record.raw;

            // Engine DJ sometimes reports -1.
            // Only an explicit boolean is trustworthy.
            if (
                raw !== null &&
                typeof raw === 'object' &&
                !Array.isArray(raw)
            ) {
                const state =
                    (raw as Record<string, unknown>).state;

                if (typeof state === 'boolean') {
                    this.decks.get(deck)!.playing = state;
                }
            }

            return null;
        }

        if (
            record.kind !== 'beatInfo' ||
            typeof record.deck !== 'string' ||
            !deckNames.includes(record.deck as S2Deck)
        ) {
            return null;
        }

        const deck = record.deck as S2Deck;
        const state = this.decks.get(deck)!;

        if (
            state.trackKey === null ||
            state.reference === null ||
            state.playing === null ||
            typeof record.samplesRaw !== 'number' ||
            !Number.isFinite(record.samplesRaw) ||
            record.samplesRaw < 0 ||
            typeof record.bpm !== 'number' ||
            !Number.isFinite(record.bpm) ||
            record.bpm <= 0 ||
            typeof record.generation !== 'number'
        ) {
            return null;
        }

        const reference = state.reference;

        return {
            deck,
            hostTimeNs: observation.virtualTimeNs,
            generation: record.generation,
            trackKey: state.trackKey,
            sourcePositionSeconds:
                record.samplesRaw / reference.sampleRate,
            sourceRate: state.playing
                ? record.bpm / reference.sourceBpm
                : 0,
            verifiedLive: record.verifiedLive === true,
            sourceSampleRate: reference.sampleRate
        };
    }
}

function testRecording(
    name: string,
    filename: string,
    expectedObservations: number,
    expectedJumps: number,
    expectedGenerationChanges: number,
    references: ReadonlyMap<string, S2TrackReference>
): void {
    const replay = new StageS2RecordedReplay(filename);
    const adapter = new StageS2RecordedObservationAdapter(references);
    const clock = new StageS2PredictiveClock();

    let accepted = 0;
    const results = new Map<ClockUpdateResult, number>();

    replay.replayAll(observation => {
        const normalized = adapter.process(observation);

        if (normalized === null) {
            return;
        }

        accepted++;

        const result = clock.observe(normalized);

        results.set(
            result,
            (results.get(result) ?? 0) + 1
        );
    });

    assert.equal(accepted, expectedObservations);

    assert.equal(
        results.get('jump') ?? 0,
        expectedJumps
    );

    assert.equal(
        results.get('generationChanged') ?? 0,
        expectedGenerationChanges
    );

    console.log(`${name}: PASS`);
    console.log(`  Clock observations: ${accepted}`);
    console.log(`  Jumps: ${results.get('jump') ?? 0}`);
    console.log(
        `  Generation changes: ${results.get('generationChanged') ?? 0
        }`
    );
}

function testSyntheticReference(): void {
    const trackPath = 'Music/Fixture Artist/Fixture Track.flac';
    const make = (record: Record<string, unknown>): ReplayObservation => ({order:0,lineNumber:1,recordedElapsedNs:0n,virtualTimeNs:0n,record});
    const root = fs.mkdtempSync(path.join(os.tmpdir(),'cuepoint-research-ref-'));
    let references: Map<string, S2TrackReference>;
    try {
        const file = path.join(root,'references.json');
        const row = {trackPath,sampleRate:44100,sourceBpm:128};
        fs.writeFileSync(file,JSON.stringify([row]));
        references = new Map(readS2ResearchReferences(file));
        assert.deepEqual(references.get(trackPath),{sampleRate:44100,sourceBpm:128});
        for (const invalid of [[row,row],[{...row,sampleRate:0}],[{...row,sourceBpm:0}],[{...row,extra:true}],{}]) {
            fs.writeFileSync(file,JSON.stringify(invalid));
            assert.throws(() => readS2ResearchReferences(file));
        }
        assert.throws(() => readS2ResearchReferences(undefined));
    } finally { fs.rmSync(root,{recursive:true,force:true}); }

    const unavailable = new StageS2RecordedObservationAdapter();
    unavailable.process(make({kind:'trackLoaded',generation:1,deck:'1A',networkPath:'net://fixture/track',trackPath}));
    unavailable.process(make({kind:'stateMap',generation:1,path:'/Engine/Deck1/PlayState',raw:{state:true}}));
    assert.equal(unavailable.process(make({kind:'beatInfo',generation:1,deck:'A',samplesRaw:44100,bpm:128,verifiedLive:true})),null);
    const configured = new StageS2RecordedObservationAdapter(references);
    references.clear();
    configured.process(make({kind:'trackLoaded',generation:1,deck:'1A',networkPath:'net://fixture/track',trackPath}));
    configured.process(make({kind:'stateMap',generation:1,path:'/Engine/Deck1/PlayState',raw:{state:true}}));
    const admitted = configured.process(make({kind:'beatInfo',generation:1,deck:'A',samplesRaw:44100,bpm:128,verifiedLive:true}));
    assert.equal(admitted?.sourcePositionSeconds,1);
    assert.equal(admitted?.sourceRate,1);
    configured.process(make({kind:'trackLoaded',generation:1,deck:'1A',networkPath:'net://fixture/foreign',trackPath:'Music/Uncalibrated.flac'}));
    assert.equal(configured.process(make({kind:'beatInfo',generation:1,deck:'A',samplesRaw:44100,bpm:128,verifiedLive:true})),null);
    console.log('Explicit research calibration and unknown-track refusal: PASS');
}
function main(): void {
    testSyntheticReference();
    if (process.argv[2] === '--synthetic-only') return;
    assert.equal(process.argv.length, 5, 'Usage: <reference JSON> <dynamic recording> <recovery recording>');
    const references = readS2ResearchReferences(process.argv[2]);
    testRecording('Dynamic playback', process.argv[3], 1856, 2, 0, references);
    testRecording('Network recovery', process.argv[4], 1453, 0, 1, references);
    console.log('Recorded observation adapter: PASS');
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error('Adapter validation FAILED:', error);
        process.exitCode = 1;
    }
}
