import * as readline from 'node:readline';

import { StageLinqInstance }
    from '../../StageLinq';

import { ActingAsDevice }
    from '../../types';

import type { ConnectionInfo } from '../../types';
import type { FileTransfer } from '../../services';
import { formatToken } from '../../utils';

import { StageS3SourceController }
    from './s3-source-controller';

import { StageS3LiveClockNormalizer }
    from './s3-live-clock-normalizer';

import { StageS3CachedTrackLiveEventRelay }
    from './s3-cached-track-live-event-relay';

import type { StageS3CachedTrackSourceBridge }
    from './s3-cached-track-source-bridge';

import type { S3ResolverMatch }
    from './s3-cached-track-resolver';

import { StageS3LiveFreshnessMonitor }
    from './s3-live-freshness-monitor';

import { StageS3LiveMixerState }
    from './s3-live-mixer-state';
import { createS3SelectedDevice, matchesS3SelectedDevice } from './s3-device-selection';
import type { S3SelectedDevice } from './s3-device-selection';

import type { S3RecordingEventKind }
    from './s3-live-event-recorder';

import type { S3LiveFreshnessStatus }
    from './s3-live-freshness-monitor';

import type {
    ClockObservation,
    ClockPrediction,
    ClockUpdateResult,
    S2Deck
} from '../s2/s2-predictive-clock';

const decks: readonly S2Deck[] = [
    'A', 'B', 'C', 'D'
];

const DECK_STALE_AFTER_NS = 500_000_000n;
const FRESHNESS_POLL_MS = 100;

export interface S3LiveDeckSnapshot {
    deck: S2Deck;
    beat: number;
    totalBeats: number;
    bpm: number;
    samplesRaw: number | null;
    receivedAtNs: bigint;
}

// F10C4C4C2A: optional, read-only timing sidecar. The actual adapter token
// and accepted clock result are supplied by their owner, not inferred by UI.
export interface S3LiveTimingObserver {
    observeTelemetry(adapterToken: number, kind: S3RecordingEventKind,
        fields: Readonly<Record<string, unknown>>, receivedNs: bigint): void;
    observeClock(adapterToken: number, deviceToken: string | null,
        observation: Readonly<ClockObservation>, result: ClockUpdateResult | null): void;
    close(): void;
}

export class StageS3LiveAdapter {
    public readonly token: number;

    private client: StageLinqInstance | null = null;
    private connectionTask: Promise<void> | null = null;
    private stopTask: Promise<void> | null = null;

    private freshnessTimer:
        ReturnType<typeof setInterval> | null = null;

    private started = false;
    private stopping = false;

    private readonly normalizer =
        new StageS3LiveClockNormalizer();

    private readonly freshness =
        new StageS3LiveFreshnessMonitor();

    private readonly mixer: StageS3LiveMixerState;
    private readonly selectedDevice: S3SelectedDevice | null;
    private selectedOrigin: ConnectionInfo | null = null;

    private readonly latest =
        new Map<S2Deck, S3LiveDeckSnapshot>();

    private readonly cachedRelay:
        StageS3CachedTrackLiveEventRelay | null;

    private reportedFreshness:
        S3LiveFreshnessStatus = 'waiting';

    private packets = 0;
    private accepted = 0;
    private jumps = 0;
    private lastReportNs = 0n;
    private readonly lastTelemetryBeatNs = new Map<S2Deck, bigint>();

    public constructor(
        private readonly controller: StageS3SourceController,
        cachedBridge: StageS3CachedTrackSourceBridge | null = null,
        // Optional read-only metadata observer. Existing F9A/live callers
        // omit this argument; their transport configuration is unchanged.
        private readonly fileTransferObserver: ((
            info: ConnectionInfo, service: FileTransfer | null
        ) => void) | null = null,
        private readonly telemetryObserver: ((
            kind: S3RecordingEventKind,
            fields: Readonly<Record<string, unknown>>,
            receivedNs: bigint
        ) => void) | null = null,
        private timingObserver: S3LiveTimingObserver | null = null,
        selectedDevice: S3SelectedDevice | null = null
    ) {
        if (selectedDevice !== null && selectedDevice.profileId !== 'sc_live_4')
            throw new Error('Unsupported selected controller profile.');
        this.selectedDevice = selectedDevice === null ? null : createS3SelectedDevice(selectedDevice.deviceToken);
        this.mixer = new StageS3LiveMixerState(this.selectedDevice?.deviceToken);
        this.token = controller.selectMode('live');
        // One StageS3LiveAdapter owns one outer source token. Any future
        // connection replacement creates a new adapter and relay epoch.
        this.cachedRelay = cachedBridge === null
            ? null
            : new StageS3CachedTrackLiveEventRelay(
                cachedBridge, this.token, 1
            );
    }

    // The receiver never controls the network source. A faulty optional
    // recorder must never stop the clock or artwork.
    private publishTelemetry(
        kind: S3RecordingEventKind,
        fields: Readonly<Record<string, unknown>>,
        receivedNs: bigint = process.hrtime.bigint()
    ): void {
        if (!this.active) return;
        if (this.telemetryObserver !== null) {
            try {
                this.telemetryObserver(kind, fields, receivedNs);
            } catch (error) {
                console.error('Optional recorder observer failed:', String(error));
            }
        }
        // The timing sidecar needs only identity events, not raw BeatInfo.
        // A separate callback must also work without a recording observer.
        if (this.timingObserver !== null && this.active &&
            (kind === 'connected' || kind === 'trackLoaded' || kind === 'stateMap')) {
            try {
                const copy = { ...fields };
                const raw = fields.raw;
                if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
                    copy.raw = Object.freeze({ ...raw });
                }
                this.timingObserver.observeTelemetry(this.token, kind,
                    Object.freeze(copy), receivedNs);
            } catch (error) {
                this.failTimingObserver(error);
            }
        }
    }

    private retireTimingObserver(): void {
        const observer = this.timingObserver;
        this.timingObserver = null;
        if (observer !== null) {
            try { observer.close(); }
            catch (error) { console.error('Optional timing observer close failed:', String(error)); }
        }
    }

    private failTimingObserver(error: unknown): void {
        console.error('Optional timing observer retired:', String(error));
        this.retireTimingObserver();
    }

    private publishClockProof(info: ConnectionInfo, observation: ClockObservation,
        result: ClockUpdateResult | null): void {
        if (this.timingObserver === null || !this.active) return;
        try {
            // The predictive clock retains its own observation object. Never
            // let a sidecar mutate that object or substitute a sender token.
            const sender = info.token?.length === 16 ? formatToken(info.token) : null;
            this.timingObserver.observeClock(this.token, sender,
                Object.freeze({ ...observation }), result);
        } catch (error) {
            this.failTimingObserver(error);
        }
    }

    private ownsSession(): boolean {
        const snapshot = this.controller.snapshot;

        return snapshot.token === this.token &&
            snapshot.mode === 'live';
    }

    public get active(): boolean {
        return this.ownsSession() && !this.stopping;
    }

    public get packetCount(): number {
        return this.packets;
    }

    public get normalizedCount(): number {
        return this.accepted;
    }

    public get jumpCount(): number {
        return this.jumps;
    }

    // One session-bound, source-pinned snapshot. Stationary controls
    // remain valid while the existing live BeatInfo heartbeat is fresh.
    public getMixerState() {
        if (!this.active || this.freshnessStatus !== 'live') {
            return null;
        }
        return this.mixer.snapshot();
    }

    // An optional cached association is never authenticated identity.
    // Fresh BeatInfo is also required before an application can see it.
    // Sample-rate agreement and beat-grid bounds still need separate checks.
    public getProvisionalCachedTrack(deck: S2Deck): S3ResolverMatch | null {
        if (!this.active || this.freshnessStatus !== 'live') {
            return null;
        }
        return this.cachedRelay?.getProvisionalTrack(deck) ?? null;
    }

    // A dashboard can query this independently
    // of incoming packets.
    public get freshnessStatus():
        S3LiveFreshnessStatus {
        if (!this.active) {
            return 'waiting';
        }

        return this.freshness.statusAt(
            process.hrtime.bigint()
        );
    }

    // Never expose old deck values as current.
    // Raw values are retained internally for
    // diagnostic console output.
    public getDeck(
        deck: S2Deck
    ): S3LiveDeckSnapshot | null {
        if (
            !this.active ||
            this.freshnessStatus !== 'live'
        ) {
            return null;
        }

        const value = this.latest.get(deck);

        if (value === undefined) {
            return null;
        }

        const nowNs = process.hrtime.bigint();

        if (
            nowNs - value.receivedAtNs >
            DECK_STALE_AFTER_NS
        ) {
            return null;
        }

        return { ...value };
    }

    // Safe dashboard-facing prediction.
    // A healthy connection is required in
    // addition to the S2 clock's own checks.
    public predictDeck(
        deck: S2Deck,
        timeNs: bigint = process.hrtime.bigint()
    ): ClockPrediction {
        if (
            !this.active ||
            this.freshness.statusAt(timeNs) !== 'live'
        ) {
            return {
                status: 'unavailable',
                positionSeconds: null,
                ageMs: null,
                generation: null,
                trackKey: null
            };
        }

        return this.controller.predict(
            deck,
            timeNs
        );
    }

    private reportFreshness(
        nowNs: bigint = process.hrtime.bigint()
    ): void {
        if (!this.active) {
            return;
        }

        const status =
            this.freshness.statusAt(nowNs);

        if (status === this.reportedFreshness) {
            return;
        }

        this.reportedFreshness = status;

        switch (status) {
            case 'live':
                console.log(
                    'Live BeatInfo clock verified.'
                );
                break;

            case 'stale':
                console.warn(
                    'BeatInfo stream STALE: ' +
                    'no recent trustworthy packets.'
                );
                break;

            case 'unverified':
                console.log(
                    'BeatInfo clock unverified; ' +
                    'acquiring consistent packets.'
                );
                break;

            case 'waiting':
                console.log(
                    'Waiting for BeatInfo...'
                );
                break;
        }
    }

    private admitsOrigin(info: ConnectionInfo): boolean {
        // The transport passes the original connection object. A matching
        // media path, mutable PlayerStatus.deviceId or copied UUID is not it.
        return this.active && (this.selectedDevice === null ||
            (this.selectedOrigin !== null && info === this.selectedOrigin &&
                matchesS3SelectedDevice(info, this.selectedDevice)));
    }

    private attachListeners(
        client: StageLinqInstance
    ): void {
        client.on('error', error => {
            if (!this.active) {
                return;
            }

            this.publishTelemetry('stageLinqError', {
                message: String(error)
            });

            console.error(
                'StageLinQ error:',
                String(error)
            );

            void this.stop(String(error));
        });

        client.devices.on('connected', info => {
            if (!this.active) return;
            if (this.selectedDevice !== null) {
                if (!matchesS3SelectedDevice(info, this.selectedDevice)) return;
                if (this.selectedOrigin !== null) {
                    if (this.selectedOrigin !== info) void this.stop('Selected controller connection replaced.');
                    return;
                }
                this.selectedOrigin = info;
            }

            this.publishTelemetry('connected', {
                device: info.address, port: info.port,
                software: info.software.name, source: info.source,
                deviceToken: info.token?.length === 16
                    ? formatToken(info.token) : null
            });

            console.log(
                `Device connected: ${info.software.name} ` +
                `(${info.address})`
            );

            // The same StageLinQ session serves clock and optional metadata.
            // Never initiate a second listener or a separate announcement.
            if (this.fileTransferObserver !== null) {
                try {
                    const service = client.devices.getFileTransferService(
                        `net://${formatToken(info.token)}`
                    );
                    this.fileTransferObserver(info, service);
                } catch (error) {
                    // Metadata is optional and must not stop live clocks.
                    console.error('Read-only metadata observer error:',
                        String(error));
                }
            }
        });

        client.devices.on('deviceDisconnected', info => {
            if (!this.active || this.selectedDevice === null) return;
            if (this.admitsOrigin(info) || (this.selectedOrigin === null &&
                matchesS3SelectedDevice(info, this.selectedDevice))) {
                void this.stop('Selected controller disconnected.');
            }
        });

        client.devices.on('ready', () => {
            if (!this.active || (this.selectedDevice !== null && this.selectedOrigin === null)) {
                return;
            }

            this.publishTelemetry('ready', {});

            console.log(
                'StageLinQ device discovery complete.'
            );

            console.log(
                'Waiting for live BeatInfo packets...'
            );
        });

        client.devices.on('trackLoaded', (status, origin) => {
            if (!this.admitsOrigin(origin)) {
                return;
            }

            const match =
                /^1([ABCD])$/.exec(status.deck);

            if (
                match !== null &&
                typeof status.trackNetworkPath ===
                'string'
            ) {
                this.normalizer.setTrack(
                    match[1] as S2Deck,
                    status.trackNetworkPath
                );
            }

            // Passive metadata sidecar; never replaces normalizer.
            this.cachedRelay?.observeTrackLoaded({
                deck: status.deck,
                trackNetworkPath: status.trackNetworkPath,
                trackPath: status.trackPath,
                dbSourceName: status.dbSourceName,
                trackUri: status.trackUri,
                title: status.title,
                artist: status.artist
            });

            this.publishTelemetry('trackLoaded', {
                deck: status.deck, title: status.title, artist: status.artist,
                networkPath: status.trackNetworkPath, trackUri: status.trackUri,
                trackLengthRaw: status.trackLength, source: status.source,
                dbSourceName: status.dbSourceName, trackPath: status.trackPath
            });

            console.log(
                `Loaded ${status.deck}: ` +
                `${status.artist} - ${status.title}`
            );
        });

        client.devices.on('nowPlaying', (status, origin) => {
            if (!this.admitsOrigin(origin)) return;
            this.publishTelemetry('nowPlaying', {
                deck: status.deck, title: status.title, artist: status.artist,
                networkPath: status.trackNetworkPath
            });
        });

        // Continue reading track identity and
        // sample-rate metadata through StateMap.
        client.devices.on('message', (info, data) => {
            if (!this.admitsOrigin(info)) {
                return;
            }

            // No second StateMap subscription or StageLinQ connection.
            // The dashboard admits only the pinned device's token.
            if (info.token?.length === 16) {
                this.publishTelemetry('stateMap', {
                    device: info.address, deviceToken: formatToken(info.token),
                    path: data.message.name,
                    raw: data.message.json ?? data.message.interval ?? null
                });

                // Existing mixer mapper; its strict admission rules remain.
                this.mixer.observe(
                    formatToken(info.token),
                    data.message.name,
                    data.message.json ?? data.message.interval ?? null
                );
            }

            this.normalizer.observeState(
                data.message.name,
                data.message.json ?? null
            );

            // Track identity only. SampleRate remains with the clock.
            this.cachedRelay?.observeStateMap(
                data.message.name,
                data.message.json ?? null
            );
        });

        client.devices.on('beatMessage', (info, data) => {
            if (!this.admitsOrigin(info)) {
                return;
            }

            const receivedNs =
                process.hrtime.bigint();

            this.packets++;

            // Verification is now owned entirely
            // by the shared freshness monitor.
            const freshness =
                this.freshness.observePacket(
                    receivedNs,
                    data.clock
                );

            this.reportFreshness(receivedNs);

            // Preserve raw per-deck BeatInfo for S1-compatible research
            // recordings. These observations are NOT predicted clocks.
            if (info.token?.length === 16 && this.telemetryObserver !== null) {
                const deviceToken = formatToken(info.token);
                for (let index = 0; index < Math.min(4, data.decks.length); index++) {
                    const deck = decks[index];
                    const observed = data.decks[index];
                    const lastNs = this.lastTelemetryBeatNs.get(deck);
                    this.lastTelemetryBeatNs.set(deck, receivedNs);
                    this.publishTelemetry('beatInfo', {
                        device: info.address, deviceToken,
                        deckIndex: index, deck,
                        deviceClockRaw: data.clock.toString(),
                        beat: observed.beat, totalBeats: observed.totalBeats,
                        bpm: observed.bpm, samplesRaw: observed.samples ?? null,
                        verifiedLive: freshness === 'live',
                        hostIntervalMs: lastNs === undefined ? null :
                            Number(receivedNs - lastNs) / 1_000_000
                    }, receivedNs);
                }
            }

            // Connected means BeatInfo is arriving.
            // It does not guarantee a calibrated
            // or currently verified playhead.
            if (
                this.controller.snapshot.status !==
                'ready'
            ) {
                this.controller.markReady(this.token);

                console.log(
                    'Live BeatInfo received.'
                );
            }

            for (
                let index = 0;
                index < Math.min(
                    decks.length,
                    data.decks.length
                );
                index++
            ) {
                const value = data.decks[index];

                if (
                    !Number.isFinite(value.beat) ||
                    !Number.isFinite(value.totalBeats) ||
                    !Number.isFinite(value.bpm)
                ) {
                    continue;
                }

                const samplePosition =
                    typeof value.samples === 'number' &&
                        Number.isFinite(value.samples)
                        ? value.samples
                        : null;

                const deck = decks[index];

                // Retain raw diagnostics, but
                // getDeck() will not expose them
                // as current unless freshness passes.
                this.latest.set(deck, {
                    deck,
                    beat: value.beat,
                    totalBeats: value.totalBeats,
                    bpm: value.bpm,
                    samplesRaw: samplePosition,
                    receivedAtNs: receivedNs
                });

                const normalized =
                    this.normalizer.observeBeat({
                        deck,
                        timeNs: receivedNs,
                        generation: this.token,
                        verifiedLive:
                            freshness === 'live',
                        samplesRaw: samplePosition
                    });

                if (normalized === null) {
                    continue;
                }

                const result =
                    this.controller.acceptNormalized(
                        this.token,
                        'live',
                        normalized
                    );

                // Only the controller knows the outcome of this observation.
                // Ignored/null results are forwarded as such, never promoted.
                this.publishClockProof(info, normalized, result);

                if (result === null) {
                    continue;
                }

                this.accepted++;

                if (result === 'jump') {
                    this.jumps++;
                }
            }

            // Preserve once-per-second raw diagnostics.
            // The prediction is now protected by
            // both freshness and S2 clock validation.
            if (
                receivedNs - this.lastReportNs <
                1_000_000_000n
            ) {
                return;
            }

            this.lastReportNs = receivedNs;

            const summary = decks.map(deck => {
                const value = this.latest.get(deck);

                if (value === undefined) {
                    return `${deck}: unavailable`;
                }

                const samples =
                    value.samplesRaw === null
                        ? 'N/A'
                        : value.samplesRaw.toFixed(0);

                const prediction =
                    this.predictDeck(
                        deck,
                        receivedNs
                    );

                const position =
                    prediction.status === 'fresh' &&
                        prediction.positionSeconds !== null
                        ? prediction.positionSeconds
                            .toFixed(3) + 's'
                        : 'N/A';

                return (
                    `${deck}: ` +
                    `beat=${value.beat.toFixed(3)} ` +
                    `BPM=${value.bpm.toFixed(2)} ` +
                    `samples=${samples} ` +
                    `position=${position} ` +
                    `(${prediction.status})`
                );
            });

            console.log(
                `[${freshness}] ` +
                summary.join(' | ')
            );
        });
    }

    public async start(): Promise<boolean> {
        if (
            this.started ||
            !this.active ||
            this.controller.snapshot.status !==
            'disconnected'
        ) {
            return false;
        }

        this.started = true;

        this.controller.markConnecting(this.token);

        // Optional and predecoded; no database work in callbacks.
        // A failed relay start cannot disable the existing live clock.
        this.cachedRelay?.begin();

        const client = new StageLinqInstance({
            actingAs: ActingAsDevice.NowPlaying,
            downloadDbSources: false,
            maxRetries: 3,
            ...(this.selectedDevice === null ? {} : {
                deviceFilter: (info: ConnectionInfo) => this.active &&
                    matchesS3SelectedDevice(info, this.selectedDevice!)
            })
        });

        this.client = client;

        this.attachListeners(client);

        // Periodic status checks detect stale
        // packets without requiring a new event.
        this.freshnessTimer = setInterval(() => {
            this.reportFreshness();
        }, FRESHNESS_POLL_MS);

        try {
            this.connectionTask = client.connect();

            await this.connectionTask;

            if (!this.active) {
                return false;
            }

            console.log(
                'StageLinQ discovery started.'
            );

            return true;
        } catch (error) {
            if (!this.stopping) {
                const message = error instanceof Error
                    ? error.message
                    : String(error);

                console.error(
                    'StageLinQ connection failed:',
                    message
                );

                await this.stop(message);
            }

            return false;
        } finally {
            this.connectionTask = null;
        }
    }

    private async cleanup(): Promise<void> {
        if (this.connectionTask !== null) {
            try {
                await this.connectionTask;
            } catch {
                // Connection failure is handled by
                // the start method.
            }
        }

        const client = this.client;
        this.client = null;

        if (client === null) {
            return;
        }

        try {
            if (client.isConnected) {
                await client.disconnect();
            } else {
                client.devices.disconnectAll();
            }
        } catch (error) {
            console.error(
                'StageLinQ cleanup error:',
                String(error)
            );

            client.devices.disconnectAll();
        } finally {
            if (this.selectedDevice !== null) await client.devices.drainScopedConnections();
        }
    }

    public stop(
        error: string | null = null
    ): Promise<void> {
        if (this.stopTask !== null) {
            return this.stopTask;
        }

        this.stopping = true;
        this.retireTimingObserver();

        // End before the source controller invalidates this token.
        this.cachedRelay?.end();

        if (this.freshnessTimer !== null) {
            clearInterval(this.freshnessTimer);
            this.freshnessTimer = null;
        }

        // Immediately invalidate the old session
        // and remove previously received data.
        this.controller.endSession(
            this.token,
            error
        );

        this.normalizer.reset();
        this.freshness.reset();
        this.latest.clear();
        this.mixer.reset();
        this.lastTelemetryBeatNs.clear();

        this.stopTask = this.cleanup();

        return this.stopTask;
    }
}

// ---------------------------------------------
// Stage S3-E3B interactive integration test
// ---------------------------------------------

async function main(): Promise<void> {
    const controller = new StageS3SourceController();

    const adapter = new StageS3LiveAdapter(
        controller
    );

    const input = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });

    let closing = false;

    async function shutdown(): Promise<void> {
        if (closing) {
            return;
        }

        closing = true;

        console.log();
        console.log('Closing live StageLinQ session...');

        await adapter.stop();

        input.close();

        console.log(
            `BeatInfo packets received: ${adapter.packetCount}`
        );

        console.log(
            `Normalized observations: ` +
            adapter.normalizedCount
        );

        console.log(
            `Detected clock jumps: ` +
            adapter.jumpCount
        );

        console.log(
            `Final source status: ` +
            controller.snapshot.status
        );

        console.log(
            'Stage S3-E3B connection shutdown complete.'
        );
    }

    input.on('line', line => {
        if (line.trim().toLowerCase() === 'quit') {
            void shutdown();
        }
    });

    input.on('SIGINT', () => {
        void shutdown();
    });

    process.on('SIGINT', () => {
        void shutdown();
    });

    console.log('Stage S3-E3B - Live StageLinQ Freshness');
    console.log('------------------------------------');
    console.log('Read-only freshness integration test');
    console.log('Type quit and press Enter to disconnect.');
    console.log();

    const started = await adapter.start();

    if (!started && !closing) {
        console.error(
            'StageLinQ discovery could not start.'
        );
    }
}

if (require.main === module) {
    void main().catch(error => {
        console.error(
            'Stage S3-E3B FAILED:', error);

        process.exitCode = 1;
    });
}
