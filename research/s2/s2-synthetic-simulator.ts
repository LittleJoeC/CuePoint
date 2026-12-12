
import * as assert from 'node:assert/strict';
import type {
    ReplayConsumer,
    ReplayObservation
} from './s2-recorded-replay';

const deckNames = ['A', 'B', 'C', 'D'] as const;

type DeckName = typeof deckNames[number];

interface DeckState {
    positionSeconds: number;
    sourceBpm: number;
    playbackBpm: number;
    sampleRate: number;
    playing: boolean;
    fader: number;

    loopStartSeconds: number | null;
    loopEndSeconds: number | null;
    backspinMultiplier: number | null;
}

export class StageS2SyntheticSimulator {
    private timeNs = 0n;
    private eventOrder = 0;

    // Simulated network and connection state.
    private networkAvailable = true;
    private connectionGeneration = 1;
    private verificationPacketsRemaining = 0;

    private readonly decks: Record<DeckName, DeckState> = {
        A: {
            positionSeconds: 50,
            sourceBpm: 128,
            playbackBpm: 128,
            sampleRate: 44100,
            playing: true,
            fader: 1,
            loopStartSeconds: null,
            loopEndSeconds: null,
            backspinMultiplier: null
        },
        B: {
            positionSeconds: 65,
            sourceBpm: 140,
            playbackBpm: 140,
            sampleRate: 48000,
            playing: true,
            fader: 1,
            loopStartSeconds: null,
            loopEndSeconds: null,
            backspinMultiplier: null
        },
        C: {
            positionSeconds: 20,
            sourceBpm: 120,
            playbackBpm: 120,
            sampleRate: 44100,
            playing: false,
            fader: 0,
            loopStartSeconds: null,
            loopEndSeconds: null,
            backspinMultiplier: null
        },
        D: {
            positionSeconds: 80,
            sourceBpm: 125,
            playbackBpm: 125,
            sampleRate: 48000,
            playing: false,
            fader: 0,
            loopStartSeconds: null,
            loopEndSeconds: null,
            backspinMultiplier: null
        }
    };

    public constructor(
        private readonly consumer: ReplayConsumer
    ) {
    }

    private emit(
        kind: string,
        fields: Record<string, unknown>
    ): void {
        // Nothing reaches the consumer while disconnected.
        if (!this.networkAvailable) {
            return;
        }

        const record: Record<string, unknown> = {
            kind,
            synthetic: true,
            localElapsedNs: this.timeNs.toString(),
            generation: this.connectionGeneration,
            ...fields
        };

        this.consumer({
            order: this.eventOrder++,
            lineNumber: 0,
            recordedElapsedNs: this.timeNs,
            virtualTimeNs: this.timeNs,
            record
        });
    }

    public tick(milliseconds = 35): void {
        if (
            !Number.isFinite(milliseconds) ||
            milliseconds <= 0
        ) {
            throw new Error('Tick duration must be positive.');
        }

        const durationNs = BigInt(
            Math.round(milliseconds * 1_000_000)
        );

        if (durationNs <= 0n) {
            throw new Error('Tick duration is too small.');
        }

        const elapsedSeconds = milliseconds / 1000;

        // Virtual time continues even if networking fails.
        this.timeNs += durationNs;

        // Physical decks continue operating independently
        // of the network connection.
        for (const name of deckNames) {
            const deck = this.decks[name];

            const playbackRate =
                deck.playbackBpm / deck.sourceBpm;

            if (deck.backspinMultiplier !== null) {
                // Backspin is independent of ordinary PlayState.
                deck.positionSeconds = Math.max(
                    0,
                    deck.positionSeconds -
                    elapsedSeconds *
                    playbackRate *
                    deck.backspinMultiplier
                );
            } else if (deck.playing) {
                let nextPosition =
                    deck.positionSeconds +
                    elapsedSeconds * playbackRate;

                const loopStart = deck.loopStartSeconds;
                const loopEnd = deck.loopEndSeconds;

                if (
                    loopStart !== null &&
                    loopEnd !== null &&
                    nextPosition >= loopEnd
                ) {
                    const loopLength = loopEnd - loopStart;

                    const wraps = Math.floor(
                        (nextPosition - loopStart) /
                        loopLength
                    );

                    nextPosition = loopStart +
                        ((nextPosition - loopStart) %
                            loopLength);

                    // Synthetic loop-boundary notifications.
                    // Real StageLinQ may only report a jump.
                    for (let i = 0; i < wraps; i++) {
                        this.emit('syntheticControl', {
                            deck: name,
                            action: 'loopWrap',
                            sourcePositionSeconds: loopStart
                        });
                    }
                }

                deck.positionSeconds = nextPosition;
            }
        }

        // Network failure prevents all observations,
        // but the decks have already advanced above.
        if (!this.networkAvailable) {
            return;
        }

        // Simulate the watchdog requiring three
        // consecutive believable packet intervals.
        if (this.verificationPacketsRemaining > 0) {
            this.verificationPacketsRemaining--;

            if (this.verificationPacketsRemaining === 0) {
                this.emit('watchdogLive', {
                    goodIntervals: 3
                });
            }
        }

        // Every deck shares the same packet timestamp.
        for (const [index, name] of deckNames.entries()) {
            const deck = this.decks[name];

            const sourceBeat =
                deck.positionSeconds *
                deck.sourceBpm / 60;

            this.emit('beatInfo', {
                generation: this.connectionGeneration,
                verifiedLive:
                    this.verificationPacketsRemaining === 0,
                device: 'S2-SYNTHETIC',
                deckIndex: index,
                deck: name,
                deviceClockRaw: this.timeNs.toString(),
                beat: sourceBeat,
                totalBeats: sourceBeat,
                bpm: deck.playbackBpm,
                samplesRaw: Math.round(
                    deck.positionSeconds * deck.sampleRate
                ),
                sourceSampleRate: deck.sampleRate,
                sourcePositionSeconds: deck.positionSeconds,
                playing: deck.playing,
                fader: deck.fader,
                loopActive: deck.loopStartSeconds !== null,
                backspinMultiplier: deck.backspinMultiplier
            });
        }
    }

    // -------------------------------------------------
    // Network simulation
    // -------------------------------------------------

    public disconnect(): void {
        if (!this.networkAvailable) {
            return;
        }

        // Silent failure: consumers get no advance notice.
        this.networkAvailable = false;
    }

    public reconnect(): void {
        if (this.networkAvailable) {
            return;
        }

        const previousGeneration =
            this.connectionGeneration;

        this.connectionGeneration++;
        this.networkAvailable = true;

        // Four packet groups give three intervals.
        // First three groups will be unverified.
        this.verificationPacketsRemaining = 4;

        this.emit('watchdogRestart', {
            reason: 'Synthetic network recovery',
            previousGeneration,
            attempt: 1
        });
    }

    // -------------------------------------------------
    // Transport simulation
    // -------------------------------------------------

    public play(deck: DeckName): void {
        this.decks[deck].playing = true;

        this.emit('syntheticControl', {
            deck,
            action: 'play'
        });
    }

    public pause(deck: DeckName): void {
        this.decks[deck].playing = false;

        this.emit('syntheticControl', {
            deck,
            action: 'pause'
        });
    }

    public hotCue(
        deck: DeckName,
        sourcePositionSeconds: number
    ): void {
        if (
            !Number.isFinite(sourcePositionSeconds) ||
            sourcePositionSeconds < 0
        ) {
            throw new Error('Invalid hot-cue position.');
        }

        const state = this.decks[deck];

        state.positionSeconds = sourcePositionSeconds;

        // Explicit policy for our synthetic test:
        // Hot cues cancel loops and reverse movement.
        state.backspinMultiplier = null;
        state.loopStartSeconds = null;
        state.loopEndSeconds = null;

        this.emit('syntheticControl', {
            deck,
            action: 'hotCue',
            sourcePositionSeconds
        });
    }

    public enableLoop(
        deck: DeckName,
        startSeconds: number,
        endSeconds: number
    ): void {
        if (
            !Number.isFinite(startSeconds) ||
            !Number.isFinite(endSeconds) ||
            startSeconds < 0 ||
            endSeconds <= startSeconds
        ) {
            throw new Error('Invalid loop boundaries.');
        }

        const state = this.decks[deck];

        if (
            state.positionSeconds < startSeconds ||
            state.positionSeconds >= endSeconds
        ) {
            throw new Error(
                'Deck must be inside the loop region.'
            );
        }

        state.loopStartSeconds = startSeconds;
        state.loopEndSeconds = endSeconds;

        this.emit('syntheticControl', {
            deck,
            action: 'loopEnable',
            startSeconds,
            endSeconds
        });
    }

    public disableLoop(deck: DeckName): void {
        const state = this.decks[deck];

        state.loopStartSeconds = null;
        state.loopEndSeconds = null;

        this.emit('syntheticControl', {
            deck,
            action: 'loopDisable'
        });
    }

    public startBackspin(
        deck: DeckName,
        multiplier = 4
    ): void {
        if (
            !Number.isFinite(multiplier) ||
            multiplier <= 0
        ) {
            throw new Error('Invalid backspin multiplier.');
        }

        const state = this.decks[deck];

        // Backspin works independently of PlayState.
        state.backspinMultiplier = multiplier;
        state.loopStartSeconds = null;
        state.loopEndSeconds = null;

        this.emit('syntheticControl', {
            deck,
            action: 'backspinStart',
            multiplier
        });
    }

    public stopBackspin(deck: DeckName): void {
        this.decks[deck].backspinMultiplier = null;

        this.emit('syntheticControl', {
            deck,
            action: 'backspinStop'
        });
    }

    public setTempo(
        deck: DeckName,
        bpm: number
    ): void {
        if (!Number.isFinite(bpm) || bpm <= 0) {
            throw new Error('Invalid tempo.');
        }

        this.decks[deck].playbackBpm = bpm;

        this.emit('syntheticControl', {
            deck,
            action: 'tempo',
            bpm
        });
    }

    public setFader(
        deck: DeckName,
        value: number
    ): void {
        if (
            !Number.isFinite(value) ||
            value < 0 ||
            value > 1
        ) {
            throw new Error('Fader must be between 0 and 1.');
        }

        this.decks[deck].fader = value;

        this.emit('syntheticControl', {
            deck,
            action: 'fader',
            value
        });
    }

    public getPositionSeconds(deck: DeckName): number {
        return this.decks[deck].positionSeconds;
    }
}

// -------------------------------------------------
// Deterministic validation
// -------------------------------------------------

function approximatelyEqual(
    actual: number,
    expected: number
): void {
    assert.ok(
        Math.abs(actual - expected) < 0.000001,
        `Expected ${expected}, received ${actual}`
    );
}

function main(): void {
    const observations: ReplayObservation[] = [];

    const simulator = new StageS2SyntheticSimulator(
        observation => observations.push(observation)
    );

    // Test 1: Independent deck playback.
    for (let i = 0; i < 20; i++) {
        simulator.tick();
    }

    approximatelyEqual(
        simulator.getPositionSeconds('A'),
        50.7
    );

    approximatelyEqual(
        simulator.getPositionSeconds('B'),
        65.7
    );

    // Test 2: Pause one deck, not the others.
    simulator.pause('A');

    for (let i = 0; i < 10; i++) {
        simulator.tick();
    }

    approximatelyEqual(
        simulator.getPositionSeconds('A'),
        50.7
    );

    approximatelyEqual(
        simulator.getPositionSeconds('B'),
        66.05
    );

    // Test 3: Hot cue, tempo and fader.
    simulator.hotCue('A', 96);
    simulator.setTempo('A', 140);
    simulator.play('A');
    simulator.setFader('B', 0);

    for (let i = 0; i < 20; i++) {
        simulator.tick();
    }

    approximatelyEqual(
        simulator.getPositionSeconds('A'),
        96 + 0.7 * (140 / 128)
    );

    approximatelyEqual(
        simulator.getPositionSeconds('B'),
        66.75
    );

    // Test 4: Repeated loop wraps.
    simulator.hotCue('C', 10);
    simulator.play('C');
    simulator.setFader('C', 0);
    simulator.enableLoop('C', 10, 11);

    for (let i = 0; i < 10; i++) {
        simulator.tick(350);
    }

    approximatelyEqual(
        simulator.getPositionSeconds('C'),
        10.5
    );

    const loopWraps = observations.filter(
        observation =>
            observation.record.kind === 'syntheticControl' &&
            observation.record.deck === 'C' &&
            observation.record.action === 'loopWrap'
    );

    assert.equal(loopWraps.length, 3);

    approximatelyEqual(
        simulator.getPositionSeconds('B'),
        70.25
    );

    simulator.disableLoop('C');
    simulator.pause('C');

    // Test 5: Backspin with channel fader at zero.
    simulator.startBackspin('B', 4);

    for (let i = 0; i < 10; i++) {
        simulator.tick(100);
    }

    approximatelyEqual(
        simulator.getPositionSeconds('B'),
        66.25
    );

    // Test 6: Hot cue cancels the backspin.
    simulator.hotCue('B', 90);
    simulator.tick(350);

    approximatelyEqual(
        simulator.getPositionSeconds('B'),
        90.35
    );

    // Test 7: Backspin on a paused deck.
    simulator.hotCue('D', 40);
    simulator.startBackspin('D', 4);

    for (let i = 0; i < 5; i++) {
        simulator.tick(100);
    }

    approximatelyEqual(
        simulator.getPositionSeconds('D'),
        38
    );

    simulator.hotCue('D', 80);

    for (let i = 0; i < 5; i++) {
        simulator.tick(100);
    }

    approximatelyEqual(
        simulator.getPositionSeconds('D'),
        80
    );

    simulator.play('D');
    simulator.tick(350);

    approximatelyEqual(
        simulator.getPositionSeconds('D'),
        80.35
    );

    // Test 8: Silent network failure.
    const observationsBeforeDisconnect =
        observations.length;

    const positionBeforeDisconnect =
        simulator.getPositionSeconds('A');

    simulator.disconnect();

    for (let i = 0; i < 3; i++) {
        simulator.tick(1000);
    }

    // No network observations during the interruption.
    assert.equal(
        observations.length,
        observationsBeforeDisconnect
    );

    // The underlying deck keeps moving.
    approximatelyEqual(
        simulator.getPositionSeconds('A'),
        positionBeforeDisconnect + 3 * (140 / 128)
    );

    // Test 9: Reconnect with a new generation.
    simulator.reconnect();

    for (let i = 0; i < 4; i++) {
        simulator.tick(35);
    }

    const recoveredObservations = observations.filter(
        observation =>
            observation.record.kind === 'beatInfo' &&
            observation.record.generation === 2
    );

    assert.equal(recoveredObservations.length, 16);

    // First three packets must remain unverified.
    assert.equal(
        recoveredObservations.filter(
            observation =>
                observation.record.verifiedLive === false
        ).length,
        12
    );

    // Fourth packet becomes verified.
    assert.equal(
        recoveredObservations.filter(
            observation =>
                observation.record.verifiedLive === true
        ).length,
        4
    );

    // Verify exactly one restart and one live event.
    const restartEvents = observations.filter(
        observation =>
            observation.record.kind === 'watchdogRestart'
    );

    const recoveredLiveEvents = observations.filter(
        observation =>
            observation.record.kind === 'watchdogLive'
    );

    assert.equal(restartEvents.length, 1);
    assert.equal(recoveredLiveEvents.length, 1);

    assert.equal(
        restartEvents[0].record.previousGeneration,
        1
    );

    assert.equal(
        recoveredLiveEvents[0].record.generation,
        2
    );

    // Test 10: All emitted BeatInfo packets
    // retain four simultaneous deck observations.
    const packetCounts = new Map<string, number>();

    for (const observation of observations) {
        if (observation.record.kind !== 'beatInfo') {
            continue;
        }

        const key = observation.virtualTimeNs.toString();

        packetCounts.set(
            key,
            (packetCounts.get(key) ?? 0) + 1
        );
    }

    assert.equal(packetCounts.size, 86);

    for (const count of packetCounts.values()) {
        assert.equal(count, 4);
    }

    // Final observation count regression check.
    assert.equal(observations.length, 366);

    console.log('Stage S2 - Synthetic Simulation');
    console.log('-------------------------------');
    console.log('Four independent decks: PASS');
    console.log('Pause and resume: PASS');
    console.log('Hot-cue seeking: PASS');
    console.log('Tempo adjustment: PASS');
    console.log('Fader independence: PASS');
    console.log('Repeated loop wraps: PASS');
    console.log('Continuous backspin: PASS');
    console.log('Backspin while paused: PASS');
    console.log('Hot cue cancels backspin: PASS');
    console.log('Shared packet timestamps: PASS');
    console.log('Silent network interruption: PASS');
    console.log('Playback continues during outage: PASS');
    console.log('New connection generation: PASS');
    console.log('Live verification after recovery: PASS');
    console.log(`Synthetic BeatInfo packets: ${packetCounts.size}`);
    console.log(`Recorded loop wraps: ${loopWraps.length}`);
    console.log(`Total observations: ${observations.length}`);
    console.log('Deterministic simulation completed.');
}

if (require.main === module) {
    main();
}
