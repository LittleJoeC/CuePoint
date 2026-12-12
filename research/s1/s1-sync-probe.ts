import { StageLinqInstance } from '../../StageLinq';
import { ActingAsDevice } from '../../types';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';

const WATCHDOG_CHECK_MS = 250;
const STALE_AFTER_MS = 500;
const RECONNECT_AFTER_MS = 5000;
const INITIAL_GRACE_MS = 12000;

const MIN_PACKET_INTERVAL_MS = 15;
const MAX_PACKET_INTERVAL_MS = 200;
const MAX_CLOCK_DIFFERENCE_MS = 50;
const REQUIRED_GOOD_INTERVALS = 3;

const BASE_RETRY_DELAY_MS = 2000;
const MAX_RETRY_DELAY_MS = 30000;

const startedNs = process.hrtime.bigint();

const fileName =
    'StageS1-' +
    new Date().toISOString().replace(/[:.]/g, '-') +
    '.jsonl';

const logPath = path.resolve(process.cwd(), fileName);

const output = fs.createWriteStream(logPath, {
    flags: 'wx',
    encoding: 'utf8'
});

type Fields = Record<string, unknown>;

type ProbeSession = {
    generation: number;
    client: StageLinqInstance;
    startedNs: bigint;
    lastPacketNs: bigint | null;
    lastDeviceClock: bigint | null;
    lastVerifiedNs: bigint | null;
    goodIntervals: number;
    live: boolean;
    stale: boolean;
    lastBeatReceived: Map<string, bigint>;
};

let currentSession: ProbeSession | null = null;
let nextGeneration = 0;

let watchdogTimer: ReturnType<typeof setInterval> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let replacementPromise: Promise<void> | null = null;

let failedAttempts = 0;
let lastConsoleMs = 0;
let beatPackets = 0;
let stopping = false;

function elapsedMs(later: bigint, earlier: bigint): number {
    return Number(later - earlier) / 1_000_000;
}

function record(
    kind: string,
    fields: Fields,
    receivedNs: bigint = process.hrtime.bigint()
): void {
    output.write(JSON.stringify({
        kind,
        utc: new Date().toISOString(),
        localElapsedNs: (receivedNs - startedNs).toString(),
        hostHrtimeNs: receivedNs.toString(),
        ...fields
    }) + '\n');
}

function isCurrent(session: ProbeSession): boolean {
    return !stopping && currentSession === session;
}

function attachListeners(session: ProbeSession): void {
    const client = session.client;

    client.on('error', error => {
        if (!isCurrent(session)) return;

        const message = String(error);

        record('stageLinqError', {
            generation: session.generation,
            message
        });

        console.error('StageLinQ error:', message);
    });

    client.devices.on('connected', info => {
        if (!isCurrent(session)) return;

        record('connected', {
            generation: session.generation,
            device: info.address,
            port: info.port,
            software: info.software.name
        });

        console.log(
            `[Session ${session.generation}] Connected: ` +
            info.software.name
        );
    });

    client.devices.on('ready', () => {
        if (!isCurrent(session)) return;

        record('ready', {
            generation: session.generation
        });

        console.log('StageLinQ ready. Checking live packets...');
    });

    client.devices.on('trackLoaded', status => {
        if (!isCurrent(session)) return;

        record('trackLoaded', {
            generation: session.generation,
            deck: status.deck,
            title: status.title,
            artist: status.artist,
            networkPath: status.trackNetworkPath,
            trackUri: status.trackUri,
            trackLengthRaw: status.trackLength,
            source: status.source,
            dbSourceName: status.dbSourceName,
            trackPath: status.trackPath
        });

        console.log(
            `Loaded ${status.deck}: ` +
            `${status.artist} - ${status.title}`
        );
    });

    client.devices.on('nowPlaying', status => {
        if (!isCurrent(session)) return;

        record('nowPlaying', {
            generation: session.generation,
            deck: status.deck,
            title: status.title,
            artist: status.artist,
            networkPath: status.trackNetworkPath
        });
    });

    client.devices.on('message', (info, data) => {
        if (!isCurrent(session)) return;

        record('stateMap', {
            generation: session.generation,
            device: info.address,
            path: data.message.name,
            raw: data.message.json ?? data.message.interval ?? null
        });
    });

    client.devices.on('beatMessage', (info, data) => {
        if (!isCurrent(session)) return;

        const receivedNs = process.hrtime.bigint();
        const previousNs = session.lastPacketNs;
        const previousClock = session.lastDeviceClock;

        let believableInterval = false;

        if (previousNs !== null && previousClock !== null) {
            const hostMs = elapsedMs(receivedNs, previousNs);
            const deviceMs =
                Number(data.clock - previousClock) / 1_000_000;

            believableInterval =
                hostMs >= MIN_PACKET_INTERVAL_MS &&
                hostMs <= MAX_PACKET_INTERVAL_MS &&
                deviceMs >= MIN_PACKET_INTERVAL_MS &&
                deviceMs <= MAX_PACKET_INTERVAL_MS &&
                Math.abs(hostMs - deviceMs) <=
                MAX_CLOCK_DIFFERENCE_MS;
        }

        session.lastPacketNs = receivedNs;
        session.lastDeviceClock = data.clock;

        session.goodIntervals = believableInterval
            ? session.goodIntervals + 1
            : 0;

        if (session.goodIntervals >= REQUIRED_GOOD_INTERVALS) {
            const newlyVerified = !session.live || session.stale;

            session.live = true;
            session.stale = false;
            session.lastVerifiedNs = receivedNs;

            if (newlyVerified) {
                record('watchdogLive', {
                    generation: session.generation,
                    goodIntervals: session.goodIntervals
                }, receivedNs);

                console.log(
                    `[WATCHDOG] Session ${session.generation}: ` +
                    'LIVE BeatInfo confirmed.'
                );

                failedAttempts = 0;
            }
        }

        beatPackets++;

        data.decks.forEach((deck, index) => {
            const key = `${info.address}:${index}`;
            const previousDeckNs = session.lastBeatReceived.get(key);

            const hostIntervalMs = previousDeckNs === undefined
                ? null
                : elapsedMs(receivedNs, previousDeckNs);

            session.lastBeatReceived.set(key, receivedNs);

            record('beatInfo', {
                generation: session.generation,
                verifiedLive: session.live && !session.stale,
                device: info.address,
                deckIndex: index,
                deck: 'ABCD'[index] ?? String(index),
                deviceClockRaw: data.clock.toString(),
                beat: deck.beat,
                totalBeats: deck.totalBeats,
                bpm: deck.bpm,
                samplesRaw: deck.samples ?? null,
                hostIntervalMs
            }, receivedNs);
        });

        const sinceStartMs = elapsedMs(receivedNs, startedNs);

        if (sinceStartMs - lastConsoleMs >= 1000) {
            lastConsoleMs = sinceStartMs;

            const summary = data.decks.map((deck, index) => {
                const label = 'ABCD'[index] ?? String(index);

                return `${label}: beat=${deck.beat.toFixed(3)} ` +
                    `samples=${deck.samples ?? 'N/A'}`;
            }).join(' | ');

            const prefix =
                session.live && !session.stale
                    ? ''
                    : '[UNVERIFIED] ';

            console.log(prefix + summary);
        }
    });
}

async function replaceSession(reason: string): Promise<void> {
    if (stopping) return;

    failedAttempts++;

    const oldSession = currentSession;

    // Invalidate old event handlers immediately.
    currentSession = null;

    record('watchdogRestart', {
        reason,
        attempt: failedAttempts,
        previousGeneration: oldSession?.generation ?? null
    });

    console.log(`[WATCHDOG] Starting new connection: ${reason}`);

    if (oldSession !== null) {
        try {
            if (oldSession.client.isConnected) {
                await oldSession.client.disconnect();
            } else {
                oldSession.client.devices.disconnectAll();
            }
        } catch (error) {
            record('watchdogCleanupError', {
                generation: oldSession.generation,
                message: String(error)
            });

            console.error(
                '[WATCHDOG] Old connection cleanup failed:',
                error
            );
        }
    }

    if (stopping) return;

    const client = new StageLinqInstance({
        actingAs: ActingAsDevice.NowPlaying,
        downloadDbSources: false,
        maxRetries: 3
    });

    const session: ProbeSession = {
        generation: ++nextGeneration,
        client,
        startedNs: process.hrtime.bigint(),
        lastPacketNs: null,
        lastDeviceClock: null,
        lastVerifiedNs: null,
        goodIntervals: 0,
        live: false,
        stale: false,
        lastBeatReceived: new Map<string, bigint>()
    };

    currentSession = session;
    attachListeners(session);

    try {
        await client.connect();

        if (isCurrent(session)) {
            record('watchdogListening', {
                generation: session.generation
            });

            console.log(
                `[WATCHDOG] Session ${session.generation} ` +
                'listening for devices.'
            );
        }
    } catch (error) {
        if (currentSession === session) {
            currentSession = null;
        }

        record('watchdogConnectError', {
            generation: session.generation,
            message: String(error)
        });

        console.error('[WATCHDOG] Connection attempt failed:', error);

        try {
            if (client.isConnected) {
                await client.disconnect();
            } else {
                client.devices.disconnectAll();
            }
        } catch (cleanupError) {
            console.error(
                '[WATCHDOG] Failed connection cleanup error:',
                cleanupError
            );
        }
    }
}

function launchReplacement(reason: string): void {
    if (stopping || replacementPromise !== null) return;

    replacementPromise = replaceSession(reason).finally(() => {
        replacementPromise = null;
    });
}

function scheduleReplacement(reason: string): void {
    if (
        stopping ||
        retryTimer !== null ||
        replacementPromise !== null
    ) {
        return;
    }

    const delayMs = failedAttempts === 0
        ? 0
        : Math.min(
            BASE_RETRY_DELAY_MS *
            Math.pow(2, Math.min(failedAttempts - 1, 4)),
            MAX_RETRY_DELAY_MS
        );

    record('watchdogRestartScheduled', {
        reason,
        delayMs,
        failedAttempts
    });

    console.log(
        `[WATCHDOG] ${reason}. ` +
        `Restart scheduled in ${delayMs} ms.`
    );

    if (delayMs === 0) {
        launchReplacement(reason);
        return;
    }

    retryTimer = setTimeout(() => {
        retryTimer = null;
        launchReplacement(reason);
    }, delayMs);
}

function checkWatchdog(): void {
    if (
        stopping ||
        replacementPromise !== null ||
        retryTimer !== null
    ) {
        return;
    }

    const session = currentSession;

    if (session === null) {
        scheduleReplacement('No active connection');
        return;
    }

    const nowNs = process.hrtime.bigint();

    if (!session.live || session.lastVerifiedNs === null) {
        const waitingMs = elapsedMs(nowNs, session.startedNs);

        if (waitingMs >= INITIAL_GRACE_MS) {
            scheduleReplacement(
                'No verified BeatInfo after initial connection'
            );
        }

        return;
    }

    const ageMs = elapsedMs(nowNs, session.lastVerifiedNs);

    if (ageMs >= STALE_AFTER_MS && !session.stale) {
        session.stale = true;
        session.goodIntervals = 0;

        record('watchdogStale', {
            generation: session.generation,
            ageMs
        });

        console.log(
            `[WATCHDOG] STALE: no fresh BeatInfo for ` +
            `${ageMs.toFixed(0)} ms.`
        );
    }

    if (ageMs >= RECONNECT_AFTER_MS) {
        scheduleReplacement(
            `BeatInfo stalled for ${ageMs.toFixed(0)} ms`
        );
    }
}

const input = readline.createInterface({
    input: process.stdin,
    output: process.stdout
});

async function stop(exitCode: number): Promise<void> {
    if (stopping) return;
    stopping = true;

    if (watchdogTimer !== null) {
        clearInterval(watchdogTimer);
        watchdogTimer = null;
    }

    if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
    }

    if (replacementPromise !== null) {
        await replacementPromise;
    }

    const session = currentSession;
    currentSession = null;

    if (session !== null) {
        try {
            if (session.client.isConnected) {
                await session.client.disconnect();
            } else {
                session.client.devices.disconnectAll();
            }
        } catch (error) {
            console.error('Disconnect error:', error);
        }
    }

    record('finished', {
        beatPackets,
        sessionsStarted: nextGeneration
    });

    input.close();

    await new Promise<void>(resolve => {
        output.end(() => resolve());
    });

    console.log(`Saved: ${logPath}`);
    process.exit(exitCode);
}

input.on('line', line => {
    const label = line.trim();

    if (label.toLowerCase() === 'quit') {
        void stop(0);
        return;
    }

    if (label.length > 0) {
        record('manualMarker', { label });
        console.log(`Marker: ${label}`);
    }
});

input.on('SIGINT', () => void stop(0));
process.on('SIGINT', () => void stop(0));

function main(): void {
    console.log('Stage S1 synchronization probe');
    console.log('Watchdog enabled');
    console.log(`Log: ${logPath}`);
    console.log('Type markers and press Enter.');
    console.log("Type 'quit' to finish.");

    watchdogTimer = setInterval(
        checkWatchdog,
        WATCHDOG_CHECK_MS
    );

    launchReplacement('Initial startup');
}

main();
