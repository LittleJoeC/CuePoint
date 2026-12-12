
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import * as readline from 'node:readline';

import { StageS3SourceController }
    from './s3-source-controller';

import { StageS3SourceManager }
    from './s3-source-manager';

import { StageS3SyntheticAdapter }
    from './s3-synthetic-adapter';

import { StageS3DashboardStateReader }
    from './s3-dashboard-state';

import { StageS3SyntheticPadRuntime }
    from './s3-synthetic-pad-runtime';

import { addS3SyntheticPadBanks }
    from './s3-dashboard-pad-decorator';

import { findS3SyntheticPadCatalog }
    from './s3-synthetic-pad-catalog';

import {
    sampleS3SyntheticMixer,
    S3_MIXER_DEMO_DURATION_MS
} from './s3-synthetic-mixer-sequence';

import type { S2Deck }
    from '../s2/s2-predictive-clock';

import type { S3PadSlot }
    from './s3-pad-state';

const HOST = '127.0.0.1';
const PORT = 3765;

const SYNTHETIC_TICK_MS = 35;
const PAD_DEMO_CYCLE_MS = 16000;

const DEMO_DECKS: readonly S2Deck[] = [
    'A', 'B', 'C', 'D'
];

const mixerDemoEnabled =
    process.argv.includes('--mixer-demo');

const padDemoEnabled =
    process.argv.includes('--pad-demo');

type PadDemoStep =
    | {
        timeMs: number;
        kind: 'cue';
        deck: S2Deck;
        slot: S3PadSlot;
    }
    | {
        timeMs: number;
        kind: 'loopStart';
        deck: S2Deck;
        slot: S3PadSlot;
    }
    | {
        timeMs: number;
        kind: 'loopEnd';
        deck: S2Deck;
    };

// Every step represents an explicit
// synthetic controller operation.
//
// Ordinary playback through a cue or loop
// region cannot trigger these actions.
const PAD_DEMO_STEPS: readonly PadDemoStep[] = [
    {
        timeMs: 2000,
        kind: 'cue',
        deck: 'A',
        slot: 1
    },
    {
        timeMs: 5000,
        kind: 'loopStart',
        deck: 'A',
        slot: 6
    },
    {
        timeMs: 9000,
        kind: 'loopEnd',
        deck: 'A'
    },
    {
        timeMs: 11000,
        kind: 'cue',
        deck: 'B',
        slot: 2
    },
    {
        timeMs: 13000,
        kind: 'loopStart',
        deck: 'C',
        slot: 2
    },
    {
        timeMs: 15000,
        kind: 'loopEnd',
        deck: 'C'
    }
];

async function main(): Promise<void> {
    console.log(
        'Stage S3-F3C3D - Four-Deck Dashboard'
    );
    console.log(
        '----------------------------------'
    );

    // Keep the two demo modes independent.
    if (mixerDemoEnabled && padDemoEnabled) {
        throw new Error(
            'Select only one demo mode.'
        );
    }

    const htmlPath = path.resolve(
        process.cwd(),
        'research/s3/s3-dashboard.html'
    );

    const html = fs.readFileSync(
        htmlPath,
        'utf8'
    );

    const scriptPath = path.resolve(
        process.cwd(),
        'research/s3/s3-dashboard.js'
    );

    const dashboardScript = fs.readFileSync(
        scriptPath,
        'utf8'
    );

    const controller =
        new StageS3SourceController();

    const manager =
        new StageS3SourceManager(controller);

    const reader =
        new StageS3DashboardStateReader(
            controller,
            manager
        );

    const started =
        await manager.select('synthetic');

    if (!started) {
        throw new Error(
            'Synthetic source failed to start.'
        );
    }

    const synthetic =
        manager.activeAdapter;

    if (
        !(synthetic instanceof
            StageS3SyntheticAdapter)
    ) {
        throw new Error(
            'Unexpected source adapter.'
        );
    }

    // The runtime exists only in pad demo
    // mode. Normal dashboard mode continues
    // showing saved metadata without events.
    const padRuntime = padDemoEnabled
        ? new StageS3SyntheticPadRuntime(
            synthetic
        )
        : null;

    // Execute one explicit synthetic cue
    // or loop operation.
    //
    // We use the validated catalog positions
    // rather than inventing new cue locations.
    function executePadDemoStep(
        step: PadDemoStep
    ): void {
        if (padRuntime === null) {
            return;
        }

        if (step.kind === 'loopEnd') {
            if (!padRuntime.disableLoop(step.deck)) {
                throw new Error(
                    'Synthetic loop end failed.'
                );
            }

            console.log(
                `Pad demo: Deck ${step.deck} loop ended`
            );

            return;
        }

        const catalog =
            findS3SyntheticPadCatalog(
                `synthetic-${step.deck}`
            );

        if (catalog === null) {
            throw new Error(
                'Synthetic pad catalog unavailable.'
            );
        }

        if (step.kind === 'cue') {
            const cue = catalog.cues.find(
                item => item.slot === step.slot
            );

            if (cue === undefined) {
                throw new Error(
                    'Requested synthetic cue is missing.'
                );
            }

            if (
                !padRuntime.hotCue(
                    step.deck,
                    cue.positionSeconds
                )
            ) {
                throw new Error(
                    'Synthetic hot cue failed.'
                );
            }

            console.log(
                `Pad demo: Deck ${step.deck} ` +
                `Hot Cue ${step.slot}`
            );

            return;
        }

        const loop = catalog.loops.find(
            item => item.slot === step.slot
        );

        if (loop === undefined) {
            throw new Error(
                'Requested synthetic loop is missing.'
            );
        }

        // Move the simulator playhead into
        // the saved loop before activation.
        //
        // This is an actual synthetic hot cue
        // followed by an actual loop operation.
        if (
            !padRuntime.hotCue(
                step.deck,
                loop.startSeconds
            )
        ) {
            throw new Error(
                'Synthetic loop seek failed.'
            );
        }

        if (
            !padRuntime.enableLoop(
                step.deck,
                loop.startSeconds,
                loop.endSeconds
            )
        ) {
            throw new Error(
                'Synthetic loop activation failed.'
            );
        }

        console.log(
            `Pad demo: Deck ${step.deck} ` +
            `Loop ${step.slot} (${loop.label ?? '—'})`
        );
    }

    // The browser remains read-only.
    // It cannot send simulated or real
    // controller commands.
    const server = http.createServer(
        (request, response) => {
            if (request.method !== 'GET') {
                response.writeHead(405, {
                    'Allow': 'GET'
                });

                response.end();
                return;
            }

            const route =
                (request.url ?? '/').split('?')[0];

            if (route === '/api/state') {
                const snapshot = reader.read();

                const state = addS3SyntheticPadBanks(
                    snapshot,

                    padRuntime === null
                        ? undefined
                        : deck => padRuntime.read(
                            deck.deck,
                            deck.trackKey,
                            deck.clockStatus === 'fresh'
                        )
                );

                response.writeHead(200, {
                    'Content-Type':
                        'application/json; charset=utf-8',
                    'Cache-Control': 'no-store',
                    'X-Content-Type-Options':
                        'nosniff'
                });

                response.end(
                    JSON.stringify(state)
                );

                return;
            }

            if (route === '/') {
                response.writeHead(200, {
                    'Content-Type':
                        'text/html; charset=utf-8',
                    'Cache-Control': 'no-store',
                    'X-Content-Type-Options':
                        'nosniff'
                });

                response.end(html);
                return;
            }

            if (route === '/s3-dashboard.js') {
                response.writeHead(200, {
                    'Content-Type':
                        'text/javascript; charset=utf-8',
                    'Cache-Control': 'no-store',
                    'X-Content-Type-Options':
                        'nosniff'
                });

                response.end(dashboardScript);
                return;
            }

            if (route === '/favicon.ico') {
                response.writeHead(204);
                response.end();
                return;
            }

            response.writeHead(404, {
                'Content-Type':
                    'text/plain; charset=utf-8'
            });

            response.end('Not found');
        }
    );

    try {
        await new Promise<void>(
            (resolve, reject) => {
                const onError = (
                    error: Error
                ): void => {
                    reject(error);
                };

                server.once('error', onError);

                server.listen(
                    PORT,
                    HOST,
                    () => {
                        server.off('error', onError);
                        resolve();
                    }
                );
            }
        );
    } catch (error) {
        padRuntime?.clear();
        await manager.shutdown();
        throw error;
    }

    // The mixer and pad demos use separate
    // virtual timelines.
    let mixerElapsedMs = 0;
    let padElapsedMs = 0;
    let nextPadStep = 0;

    const simulationTimer = setInterval(
        () => {
            if (!synthetic.active) {
                return;
            }

            if (mixerDemoEnabled) {
                const frame =
                    sampleS3SyntheticMixer(
                        mixerElapsedMs
                    );

                for (const deck of DEMO_DECKS) {
                    synthetic.setFader(
                        deck,
                        frame.faders[deck]
                    );
                }

                synthetic.setCrossfader(
                    frame.crossfaderPosition
                );

                mixerElapsedMs +=
                    SYNTHETIC_TICK_MS;
            }

            if (padDemoEnabled) {
                // Begin each new demo cycle
                // with a fresh schedule.
                if (
                    padElapsedMs >=
                    PAD_DEMO_CYCLE_MS
                ) {
                    padElapsedMs =
                        padElapsedMs %
                        PAD_DEMO_CYCLE_MS;

                    nextPadStep = 0;
                }

                // Execute each scheduled event
                // exactly once per cycle.
                while (
                    nextPadStep <
                    PAD_DEMO_STEPS.length &&
                    padElapsedMs >=
                    PAD_DEMO_STEPS[nextPadStep]
                        .timeMs
                ) {
                    executePadDemoStep(
                        PAD_DEMO_STEPS[nextPadStep]
                    );

                    nextPadStep++;
                }

                // Advance through the
                // pad runtime so actions
                // are reconciled with
                // accepted clock updates.
                padRuntime!.tick(
                    SYNTHETIC_TICK_MS
                );

                padElapsedMs +=
                    SYNTHETIC_TICK_MS;
            } else {
                // Original dashboard behavior.
                synthetic.tick(
                    SYNTHETIC_TICK_MS
                );
            }
        },
        SYNTHETIC_TICK_MS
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

        clearInterval(simulationTimer);
        input.close();

        padRuntime?.clear();

        console.log(
            'Closing dashboard server...'
        );

        try {
            await new Promise<void>(
                (resolve, reject) => {
                    server.close(error => {
                        if (error) {
                            reject(error);
                        } else {
                            resolve();
                        }
                    });
                }
            );
        } finally {
            await manager.shutdown();
        }

        console.log(
            'Stage S3-F3C3D dashboard closed.'
        );
    }

    input.on('line', line => {
        if (
            line.trim().toLowerCase() === 'quit'
        ) {
            void shutdown().catch(
                console.error
            );
        }
    });

    process.on('SIGINT', () => {
        void shutdown().catch(
            console.error
        );
    });

    console.log(
        'Source: Synthetic (4 decks)'
    );

    console.log(
        mixerDemoEnabled
            ? 'Mixer demo: ENABLED'
            : 'Mixer demo: DISABLED'
    );

    console.log(
        padDemoEnabled
            ? 'Pad demo: ENABLED'
            : 'Pad demo: DISABLED'
    );

    if (mixerDemoEnabled) {
        console.log(
            `Mixer cycle: ${S3_MIXER_DEMO_DURATION_MS / 1000
            } seconds`
        );
    }

    if (padDemoEnabled) {
        console.log(
            `Pad cycle: ${PAD_DEMO_CYCLE_MS / 1000
            } seconds`
        );
    }

    console.log(
        `Dashboard: http://${HOST}:${PORT}`
    );

    console.log(
        'Open the address in your browser.'
    );

    console.log(
        'Type quit and press Enter to stop.'
    );
}

if (require.main === module) {
    void main().catch(error => {
        console.error(
            'Stage S3-F3C3D FAILED:',
            error
        );

        process.exitCode = 1;
    });
}
