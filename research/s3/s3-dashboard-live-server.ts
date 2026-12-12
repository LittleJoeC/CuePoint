import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import * as readline from 'node:readline';

import { StageS3SourceController } from './s3-source-controller';
import { StageS3SourceManager } from './s3-source-manager';
import { StageS3DashboardStateReader } from './s3-dashboard-state';
import { addS3SyntheticPadBanks } from './s3-dashboard-pad-decorator';

// Stage S3-F9A - Isolated live entrypoint for the EXISTING HTML dashboard.
//
// Original s3-dashboard-server.ts remains untouched, including all synthetic
// mixer/pad demos. Both entrypoints serve the exact same HTML/JavaScript and
// dashboard-state schema. Live runs on a different local port.
//
// This stage does not import, admit, or present cached SD timeline data.
// The default StageS3LiveAdapter disables automatic SD DB downloads.
// No HTTP endpoint can control a deck or modify data.

const HOST = '127.0.0.1';
const LIVE_PORT = 3766;

type RouteResult = Readonly<{
    status: number;
    contentType: string;
    body: string;
    allow?: string;
}>;

function route(
    method: string | undefined,
    rawUrl: string | undefined,
    html: string,
    browserJs: string,
    readState: () => unknown
): RouteResult {
    if (method !== 'GET') {
        return {
            status: 405,
            contentType: 'text/plain; charset=utf-8',
            body: 'Method not allowed',
            allow: 'GET'
        };
    }

    const pathname = (rawUrl ?? '/').split('?')[0];

    if (pathname === '/api/state') {
        return {
            status: 200,
            contentType: 'application/json; charset=utf-8',
            body: JSON.stringify(readState())
        };
    }

    if (pathname === '/') {
        return {
            status: 200,
            contentType: 'text/html; charset=utf-8',
            body: html
        };
    }

    if (pathname === '/s3-dashboard.js') {
        return {
            status: 200,
            contentType: 'text/javascript; charset=utf-8',
            body: browserJs
        };
    }

    if (pathname === '/favicon.ico') {
        return { status: 204, contentType: 'text/plain', body: '' };
    }

    return {
        status: 404,
        contentType: 'text/plain; charset=utf-8',
        body: 'Not found'
    };
}

function syntheticRouteControls(html: string, browserJs: string): void {
    const fake = {
        mode: 'live',
        sourceStatus: 'connecting',
        sessionToken: 3,
        crossfaderPosition: null as number | null,
        decks: [] as unknown[]
    };
    const read = (): unknown => fake;

    assert.ok(browserJs.includes('"/api/state"'),
        'Existing dashboard script must poll the relative API route.');
    assert.ok(html.includes('s3-dashboard.js'),
        'The existing HTML must load the existing browser script.');

    const api = route('GET', '/api/state?cache=off', html, browserJs, read);
    assert.equal(api.status, 200);
    assert.deepEqual(JSON.parse(api.body), fake);
    assert.equal(route('GET', '/', html, browserJs, read).body, html);
    assert.equal(route('GET', '/s3-dashboard.js', html, browserJs, read).body,
        browserJs);
    assert.equal(route('POST', '/api/state', html, browserJs, read).status, 405);
    assert.equal(route('GET', '/bad', html, browserJs, read).status, 404);
    assert.equal(route('GET', '/favicon.ico', html, browserJs, read).status, 204);

    // The dashboard cannot accidentally mutate live state through HTTP.
    let reads = 0;
    const guarded = (): unknown => {
        reads++;
        return fake;
    };
    route('POST', '/api/state', html, browserJs, guarded);
    route('GET', '/bad', html, browserJs, guarded);
    assert.equal(reads, 0);

    console.log('Offline HTML/API/GET-only route controls: PASS');
}

async function main(): Promise<void> {
    console.log('Stage S3-F9A - Live HTML Dashboard Foundation');
    console.log('------------------------------------------------');
    console.log('Source: real StageLinQ BeatInfo through existing Live adapter.');
    console.log('Synthetic dashboard unchanged at http://127.0.0.1:3765');
    console.log('Live dashboard uses the same HTML, JS and state reader.');
    console.log('Automatic SD database downloads: DISABLED.');
    console.log('No cached timeline admission, grid selection, or deck control.');

    const htmlPath = path.resolve(
        process.cwd(), 'research/s3/s3-dashboard.html');
    const jsPath = path.resolve(
        process.cwd(), 'research/s3/s3-dashboard.js');

    const html = fs.readFileSync(htmlPath, 'utf8');
    const browserJs = fs.readFileSync(jsPath, 'utf8');
    syntheticRouteControls(html, browserJs);

    if (process.argv.includes('--offline-only')) {
        console.log('Stage S3-F9A offline validation: PASS (hardware not started)');
        return;
    }

    const controller = new StageS3SourceController();
    const manager = new StageS3SourceManager(controller);
    const reader = new StageS3DashboardStateReader(controller, manager);

    // No optional cached bridge: this is only the F9A live foundation.
    let started = false;
    try {
        started = await manager.select('live');
    } catch (error) {
        await manager.shutdown();
        throw error;
    }
    if (!started) {
        await manager.shutdown();
        throw new Error('Existing StageS3LiveAdapter failed to start.');
    }

    const server = http.createServer((request, response) => {
        let reply: RouteResult;
        try {
            reply = route(
                request.method, request.url, html, browserJs,
                () => addS3SyntheticPadBanks(reader.read())
            );
        } catch (error) {
            // Never send a partially stale or invented state to the browser.
            console.error('Dashboard snapshot failed:', error);
            reply = {
                status: 503,
                contentType: 'text/plain; charset=utf-8',
                body: 'Dashboard state temporarily unavailable'
            };
        }

        response.writeHead(reply.status, {
            'Content-Type': reply.contentType,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            ...(reply.allow === undefined ? {} : { Allow: reply.allow })
        });
        response.end(reply.body);
    });

    try {
        await new Promise<void>((resolve, reject) => {
            const onError = (error: Error): void => reject(error);
            server.once('error', onError);
            server.listen(LIVE_PORT, HOST, () => {
                server.off('error', onError);
                resolve();
            });
        });
    } catch (error) {
        await manager.shutdown();
        throw error;
    }

    const input = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });

    let stopping = false;

    async function stop(): Promise<void> {
        if (stopping) return;
        stopping = true;
        input.close();
        console.log('Closing F9A live dashboard...');
        try {
            await new Promise<void>((resolve, reject) => {
                server.close(error => {
                    if (error) reject(error);
                    else resolve();
                });
            });
        } finally {
            await manager.shutdown();
        }
        console.log(`Live source: ${controller.snapshot.status}`);
        console.log('F9A live dashboard stopped cleanly.');
    }

    input.on('line', line => {
        if (line.trim().toLowerCase() === 'quit') {
            void stop().catch(error => {
                console.error('F9A shutdown failed:', error);
                process.exitCode = 1;
            });
        }
    });
    process.on('SIGINT', () => {
        void stop().catch(error => {
            console.error('F9A shutdown failed:', error);
            process.exitCode = 1;
        });
    });

    console.log(`Live dashboard: http://${HOST}:${LIVE_PORT}`);
    console.log('Open the address in your browser.');
    console.log('Load/play tracks on the SC Live 4 and check all four deck cards.');
    console.log('Faders/crossfader and saved cue/loop pads remain unavailable in live mode.');
    console.log('Type quit and Enter to stop.');
}

if (require.main === module) {
    void main().catch(error => {
        console.error('Stage S3-F9A FAILED:', error);
        process.exitCode = 1;
    });
}
