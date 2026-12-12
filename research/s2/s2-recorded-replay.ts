
import * as fs from 'node:fs';
import * as path from 'node:path';

type JsonRecord = Record<string, unknown>;

export interface ReplayObservation {
    readonly order: number;
    readonly lineNumber: number;
    readonly recordedElapsedNs: bigint;
    readonly virtualTimeNs: bigint;
    readonly record: Readonly<JsonRecord>;
}

export type ReplayConsumer =
    (observation: ReplayObservation) => void;

export class StageS2RecordedReplay {
    private readonly observations: ReplayObservation[];
    private nextIndex = 0;
    private virtualClockNs = 0n;

    public constructor(filePath: string) {
        const fullPath = path.resolve(filePath);
        const contents = fs.readFileSync(fullPath, 'utf8');
        const lines = contents.split(/\r?\n/);

        const loaded: ReplayObservation[] = [];

        let firstTimeNs: bigint | null = null;
        let previousTimeNs: bigint | null = null;

        for (let i = 0; i < lines.length; i++) {
            const text = lines[i].trim();

            if (text.length === 0) {
                continue;
            }

            let parsed: unknown;

            try {
                parsed = JSON.parse(text);
            } catch {
                throw new Error(
                    `Invalid JSON at line ${i + 1}`
                );
            }

            if (
                parsed === null ||
                typeof parsed !== 'object' ||
                Array.isArray(parsed)
            ) {
                throw new Error(
                    `Invalid record at line ${i + 1}`
                );
            }

            const record = parsed as JsonRecord;

            if (
                typeof record.kind !== 'string' ||
                typeof record.localElapsedNs !== 'string' ||
                !/^\d+$/.test(record.localElapsedNs)
            ) {
                throw new Error(
                    `Missing or invalid replay fields at line ${i + 1}`
                );
            }

            const recordedTimeNs =
                BigInt(record.localElapsedNs);

            if (
                previousTimeNs !== null &&
                recordedTimeNs < previousTimeNs
            ) {
                throw new Error(
                    `Out-of-order timestamp at line ${i + 1}`
                );
            }

            if (firstTimeNs === null) {
                firstTimeNs = recordedTimeNs;
            }

            loaded.push({
                order: loaded.length,
                lineNumber: i + 1,
                recordedElapsedNs: recordedTimeNs,
                virtualTimeNs: recordedTimeNs - firstTimeNs,
                record
            });

            previousTimeNs = recordedTimeNs;
        }

        if (loaded.length === 0) {
            throw new Error('Recording contains no events.');
        }

        this.observations = loaded;
    }

    public get eventCount(): number {
        return this.observations.length;
    }

    public get clockNs(): bigint {
        return this.virtualClockNs;
    }

    public get durationNs(): bigint {
        return this.observations[
            this.observations.length - 1
        ].virtualTimeNs;
    }

    public reset(): void {
        this.nextIndex = 0;
        this.virtualClockNs = 0n;
    }

    public step(consumer: ReplayConsumer): boolean {
        if (this.nextIndex >= this.observations.length) {
            return false;
        }

        const observation =
            this.observations[this.nextIndex];

        this.virtualClockNs = observation.virtualTimeNs;
        this.nextIndex++;

        consumer(observation);

        return true;
    }

    public replayAll(consumer: ReplayConsumer): void {
        while (this.step(consumer)) {
            // The virtual clock advances to each recorded timestamp.
        }
    }
}

function main(): void {
    const filePath = process.argv[2];

    if (!filePath) {
        console.log('Stage S2 - Recorded Replay');
        console.log('A Stage S1 JSONL recording path is required.');
        process.exitCode = 1;
        return;
    }

    try {
        const replay = new StageS2RecordedReplay(filePath);

        const eventCounts = new Map<string, number>();
        const deckNames = new Set<string>();
        const beatPacketTimes = new Map<string, number>();

        replay.replayAll(observation => {
            const record = observation.record;
            const kind = record.kind as string;

            eventCounts.set(
                kind,
                (eventCounts.get(kind) ?? 0) + 1
            );

            if (kind === 'beatInfo') {
                const timestamp =
                    observation.virtualTimeNs.toString();

                beatPacketTimes.set(
                    timestamp,
                    (beatPacketTimes.get(timestamp) ?? 0) + 1
                );

                if (typeof record.deck === 'string') {
                    deckNames.add(record.deck);
                }
            }
        });

        const completePackets =
            [...beatPacketTimes.values()]
                .filter(count => count === 4)
                .length;

        console.log('Stage S2 - Recorded Replay');
        console.log('--------------------------');
        console.log(`Events replayed: ${replay.eventCount}`);
        console.log(
            `Virtual duration: ${(Number(replay.durationNs) / 1_000_000_000)
                .toFixed(3)
            } seconds`
        );
        console.log(
            `BeatInfo packet timestamps: ${beatPacketTimes.size}`
        );
        console.log(
            `Four-deck packets: ${completePackets}`
        );
        console.log(
            `Decks observed: ${[...deckNames].sort().join(', ') || 'None'
            }`
        );

        console.log();
        console.log('Event types:');

        for (const [kind, count] of eventCounts) {
            console.log(`  ${kind}: ${count}`);
        }

        console.log();
        console.log('Deterministic replay completed.');

        replay.reset();

        console.log(
            `Reset successful: clock = ${replay.clockNs} ns`
        );
    } catch (error) {
        console.error('Replay failed:', error);
        process.exitCode = 1;
    }
}

if (require.main === module) {
    main();
}
