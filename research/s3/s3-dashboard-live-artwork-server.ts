import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import * as readline from 'node:readline';

import type { ConnectionInfo } from '../../types';
import { formatToken } from '../../utils';
import { createS3SelectedDevice, matchesS3SelectedDevice } from './s3-device-selection';
import { StageS3SourceController } from './s3-source-controller';
import { StageS3SourceManager } from './s3-source-manager';
import { StageS3DashboardStateReader } from './s3-dashboard-state';
import { StageS3LiveAdapter } from './s3-live-adapter';
import { StageS3LiveEventRecorder } from './s3-live-event-recorder';
import { getS3RecordingRoot } from './s3-recording-location';
import { acquireS3DashboardProcessOwnership } from './s3-dashboard-process-ownership';
import type { S3DashboardProcessOwnership } from './s3-dashboard-process-ownership';
import { reportS3DashboardLibrarySettings } from './s3-dashboard-library-settings';
import type { S3DashboardLibrarySettings } from './s3-dashboard-library-settings';
import { StageS3DashboardLocalTiming } from './s3-dashboard-local-timing';
import type { S3LiveTimingObserver } from './s3-live-adapter';
import type { S3DashboardTimingView } from './s3-dashboard-timing-bridge';
import { StageS3RecordingBootstrapState } from './s3-recording-bootstrap-state';
import { saveS3MultiLibraryRecordingMetadata } from './s3-multi-library-recording-metadata-store';
import { StageS3RecordingStartGate, createS3LiveRecordingArtwork,
    needsS3LiveRecordingFinalization, finishS3LiveRecordingArtwork } from './s3-live-recording-start';
import type { S3LiveRecordingArtworkCapture } from './s3-live-recording-start';
import { addS3SyntheticPadBanks } from './s3-dashboard-pad-decorator';
import { polishS3LiveArtworkBrowser } from './s3-dashboard-live-presentation';
import { createS3LiveDashboardAccess } from './s3-dashboard-live-access';
import { StageS3LiveLibraryDashboardHost, wireS3LibraryArtworkBrowser } from './s3-live-library-dashboard-host';
import { StageS3LiveTrackLoadIdentity, projectS3LivePresentation } from './s3-live-track-load-identity';
import type { S3LivePresentationIdentity } from './s3-live-track-load-identity';
import type { S2Deck } from '../s2/s2-predictive-clock';

// F9B8: isolated experimental LIVE dashboard with read-only SD display
// metadata and bounded, on-demand remote artwork. The working F9A server,
// synthetic dashboard, controller and existing clock behavior are preserved.
// A single StageLinQ session serves live clock and opt-in FileTransfer.
// Metadata failure must not disable the existing live clock.
// Catalog identity is NOT timeline/grids trust. Previous F8 trust stays revoked.

const PORT = 3767;
const access = createS3LiveDashboardAccess(
    PORT, process.argv.includes('--lan'));
const HOST = access.listenHost;
// Synthetic controls only. Production obtains its controller from the launcher.
const DEVICE_TOKEN = '11111111-1111-4111-8111-111111111111';
const NETWORK_ROOT = `net://${DEVICE_TOKEN}/Fixture Library/Engine Library/`;
const MAX_JPEG_BYTES = 2 * 1024 * 1024;
const MIN_JPEG_BYTES = 32;
const ART_PATTERN = /^[A-Za-z0-9_-]{27}\.jpg$/;

// F9C4A3 recording hardening: BeatInfo may briefly lose verification
// after a single irregular packet interval. Preserve strict source-token
// admission; permit only a bounded grace period for the SAME live session.
const RECORDING_FRESHNESS_GRACE_NS = 1_500_000_000n;
type RecordingContinuityDecision =
    'keep' | 'session_lost' | 'beat_unverified_timeout';

class RecordingContinuityGuard {
    private unverifiedSinceNs: bigint | null = null;

    public reset(): void {
        this.unverifiedSinceNs = null;
    }

    public inspect(nowNs: bigint, sessionValid: boolean,
        verifiedLive: boolean): RecordingContinuityDecision {
        if (!sessionValid) {
            this.reset();
            return 'session_lost';
        }
        if (verifiedLive) {
            this.reset();
            return 'keep';
        }
        if (this.unverifiedSinceNs === null ||
            nowNs < this.unverifiedSinceNs) {
            this.unverifiedSinceNs = nowNs;
            return 'keep';
        }
        return nowNs - this.unverifiedSinceNs >=
            RECORDING_FRESHNESS_GRACE_NS
            ? 'beat_unverified_timeout' : 'keep';
    }
}

function canonical(value: string): string {
    return value.normalize('NFC').replace(/\\/g, '/').toLowerCase();
}
function safeRelativePath(value: string | null): value is string {
    return typeof value === 'string' && value.startsWith('Music/') &&
        value.length < 1800 && !value.includes('\\') &&
        value.split('/').every(x => x !== '' && x !== '.' && x !== '..');
}
function artworkName(hash: Buffer | null): string | null {
    if (!Buffer.isBuffer(hash) || hash.length !== 20) return null;
    const filename = `${hash.toString('base64url')}.jpg`;
    return ART_PATTERN.test(filename) ? filename : null;
}
function safeJpeg(bytes: Buffer): boolean {
    if (bytes.length < MIN_JPEG_BYTES || bytes.length > MAX_JPEG_BYTES ||
        bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff ||
        bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) {
        return false;
    }
    // The browser is responsible for pixel decoding. Require bounded JPEG
    // segment lengths, a valid SOF, a scan segment, and a terminal EOI.
    let p = 2;
    let sof = false;
    let sos = false;
    for (let count = 0; count < 128 && p < bytes.length - 2; count++) {
        if (bytes[p++] !== 0xff) return false;
        while (p < bytes.length - 2 && bytes[p] === 0xff) p++;
        const marker = bytes[p++];
        if (marker === undefined || marker === 0x00 || marker === 0xd9 ||
            marker === 0xd8 || marker === 0x01 ||
            (marker >= 0xd0 && marker <= 0xd7)) return false;
        if (p + 2 > bytes.length - 2) return false;
        const len = bytes.readUInt16BE(p);
        if (len < 2 || p + len > bytes.length - 2) return false;
        if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7,
            0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
            if (sof || len < 8) return false;
            const h = bytes.readUInt16BE(p + 3);
            const w = bytes.readUInt16BE(p + 5);
            if (w < 1 || h < 1 || w > 16384 || h > 16384 ||
                w * h > 67_108_864) return false;
            sof = true;
        }
        if (marker === 0xda) { sos = true; break; }
        p += len;
    }
    return sof && sos;
}


// F10C4C4D1: optional startup-only acquisition. The host owns local
// resources after configureTiming succeeds. Failure never disables live.
type TimingLocal = Pick<StageS3DashboardLocalTiming, 'snapshot' | 'bindRemote' | 'close'>;
type TimingHost = Pick<StageS3LiveLibraryDashboardHost, 'configureTiming'>;
type TimingPredict = Parameters<TimingHost['configureTiming']>[1];
function prepareDashboardTiming(settings: S3DashboardLibrarySettings, libraries: TimingHost,
    predict: TimingPredict, selectedToken: string, createLocal: (settings: S3DashboardLibrarySettings, deviceToken: string) => TimingLocal =
        (value, deviceToken) => new StageS3DashboardLocalTiming(value, deviceToken)): S3LiveTimingObserver | null {
    if (settings.status !== 'ready') return null;
    let local: TimingLocal | null = null;
    try {
        local = createLocal(settings, selectedToken);
        const view = local.snapshot();
        const ready = view.rows.filter(row => row.status === 'ready').length;
        console.log(`F10C4C4D1 associated local timing: ${view.status}; ready=${ready}; refused=${view.rows.length - ready}; diagnostic only`);
        if (view.status !== 'ready') {
            local.close(); return null;
        }
        return libraries.configureTiming(local, predict);
    } catch (error) {
        try { local?.close(); }
        catch (closeError) { console.warn('F10C4C4D1 optional local timing close failed:', String(closeError)); }
        console.warn('F10C4C4D1 local timing unavailable (clock independent):', String(error));
        return null;
    }
}

function decorate(snapshot: ReturnType<StageS3DashboardStateReader['read']>,
    libraries: Pick<StageS3LiveLibraryDashboardHost, 'status' | 'lookup' | 'readPads' | 'readTiming'>,
    presentation?: (deck: S2Deck) => S3LivePresentationIdentity | null, readStartedNs = 0n) {
    return {
        ...addS3SyntheticPadBanks(snapshot),
        displayCatalogStatus: libraries.status,
        decks: snapshot.decks.map(deck => {
            const live = snapshot.mode === 'live' && snapshot.sourceStatus === 'ready';
            const view = presentation ? projectS3LivePresentation(deck, live ? presentation(deck.deck) : null,
                snapshot.sessionToken, readStartedNs) : deck;
            return {
                ...view,
                display: libraries.lookup(deck.deck, live && (presentation || deck.clockStatus === 'fresh') ? view.trackKey : null),
                padBanks: libraries.readPads(view, snapshot),
                // Scalar diagnostics only; never used to adjust the clock or pads.
                timingEvidence: live && view.clockStatus === 'fresh' && view.trackKey !== null
                    ? libraries.readTiming(deck, snapshot) : null,
                padEvent: null as null
            };
        })
    };
}

// Read-only asset assembly is also used by the hardware-free Electron regression.
export function browserFiles(): { html: string; originalJs: string; artworkJs: string; recordingJs: string } {
    const root = path.resolve(process.cwd(), 'research/s3');
    const originalHtml = fs.readFileSync(path.join(root, 's3-dashboard.html'), 'utf8');
    // Browser assembly anchors use LF; Windows checkouts may use CRLF.
    const originalJs = fs.readFileSync(path.join(root, 's3-dashboard.js'), 'utf8').replace(/\r\n/g, '\n');
    const artworkJs = fs.readFileSync(path.join(root, 's3-dashboard-artwork.js'), 'utf8');
    const recordingJs = fs.readFileSync(path.join(root, 's3-dashboard-recording.js'), 'utf8');
    const eventMarker = 'const state = await response.json();';
    assert.equal(originalJs.split(eventMarker).length, 2,
        'F9B8 requires exactly one existing state-fetch marker.');
    assert.ok(originalHtml.includes('</body>') &&
        originalHtml.includes('s3-dashboard.js'),
        'Existing dashboard HTML changed unexpectedly.');
    // Only the live browser receives presentation revisions. Preserve the
    // shared replay script and its independent segment epoch handling.
    const padEpoch = 'padView.latestSessionToken =\n                    state.sessionToken;';
    assert.equal(originalJs.split(padEpoch).length, 2, 'Live pad revision anchor changed');
    const unavailable = '    } catch (error) {\n        setTextById(\n            "connection",\n            "Dashboard connection unavailable"';
    assert.equal(originalJs.split(unavailable).length, 2, 'Live transport failure anchor changed');
    const supplementedJs = originalJs.replace(eventMarker,
        eventMarker + '\n        window.dispatchEvent(' +
        'new CustomEvent("s3-artwork-state", { detail: state }));')
        .replace(padEpoch, 'padView.latestSessionToken = String(state.sessionToken) + ":" + String(deck.presentationRevision ?? "none");')
        .replace(unavailable, `    } catch (error) {
        // A failed HTTP state read cannot authorize stale presentation.
        window.dispatchEvent(new CustomEvent("s3-artwork-state", { detail: { mode:"live", sourceStatus:"disconnected", decks:[] } }));
        for (const card of document.querySelectorAll(".deck")) {
            setDeckStatus(card, "unavailable");
            for (const field of ["position", "age", "bpm", "beat"]) setDeckText(card, field, "—");
            setDeckText(card, "track", "No track available");
        }
        for (const view of padViews.values()) {
            view.latestDeck = null; view.latestSessionToken = null;
            renderCompactPadBank(view);
        }
        setTextById(
            "connection",
            "Dashboard connection unavailable"`);
    const css = `<style>
        .f9b8-media { display:flex; align-items:center; gap:15px;
            border-top:1px solid #2a364a; margin-top:13px; padding-top:13px;
            min-width:0; }
        .f9b8-cover { width:98px; height:98px; flex:0 0 98px;
            border:1px solid #34445b; border-radius:9px; background:#1d2b3e;
            display:flex; align-items:center; justify-content:center;
            color:#7086a4; font-size:30px; overflow:hidden; }
        .f9b8-cover img { width:100%; height:100%; object-fit:cover; }
        .f9b8-meta { min-width:0; flex:1; }
        .f9b8-label { font-size:10px; letter-spacing:.13em;
            color:#89a9d0; text-transform:uppercase; }
        .f9b8-title { color:#f4f7fd; font-weight:700; font-size:19px;
            margin-top:7px; overflow:hidden; text-overflow:ellipsis;
            white-space:nowrap; }
        .f9b8-artist { color:#b4c4da; font-size:14px;
            margin-top:5px; overflow:hidden; text-overflow:ellipsis;
            white-space:nowrap; }
        .f9b8-hint { color:#7790ac; font-size:10px; margin-top:6px; }
        .deck .track { display:none; }
        @media(min-width:761px) { .f9b8-cover { width:82px; height:82px;
            flex-basis:82px; } .f9b8-media { padding-top:9px;
            margin-top:9px; } .f9b8-title { font-size:16px; } }
        @media(max-width:490px) { .f9b8-cover { width:76px; height:76px;
            flex-basis:76px; } }
    </style>`;
    const html = originalHtml.replace('</head>', css + '\n</head>')
        .replace('</body>',
            '<script src="/s3-dashboard-artwork.js" defer></script>\n' +
            '<script src="/s3-dashboard-recording.js" defer></script>\n</body>');
    assert.ok(html.includes('s3-dashboard-artwork.js'));
    assert.ok(html.includes('s3-dashboard-recording.js'));
    return {
        html,
        originalJs: supplementedJs,
        artworkJs: polishS3LiveArtworkBrowser(wireS3LibraryArtworkBrowser(artworkJs)),
        recordingJs
    };
}

function syntheticControls(files: ReturnType<typeof browserFiles>): void {
    const hash = Buffer.from('f8709eb544e1608ca085ef8599f7c6661467ff85', 'hex');
    assert.equal(artworkName(hash), '-HCetUThYIyghe-FmffGZhRn_4U.jpg');
    assert.equal(artworkName(Buffer.alloc(4)), null);
    assert.equal(safeRelativePath('Music/A/B/track.mp3'), true);
    assert.equal(safeRelativePath('Music/../secret'), false);
    assert.equal(safeRelativePath('../secret'), false);
    assert.equal(safeRelativePath('Music//secret'), false);
    assert.equal(safeJpeg(Buffer.alloc(64)), false);
    assert.ok(files.originalJs.includes('s3-artwork-state'));
    assert.ok(files.html.includes('s3-dashboard-artwork.js'));
    assert.ok(files.html.includes('s3-dashboard-recording.js'));
    assert.ok(files.artworkJs.includes('library-artwork'));
    assert.ok(files.artworkJs.includes('display.sourceName'));
    assert.ok(files.recordingJs.includes('/api/recording/status'));
    assert.ok(files.recordingJs.includes('command("start")'));
    assert.ok(files.recordingJs.includes('command("stop")'));
    assert.ok(files.recordingJs.includes('command("acknowledge")'));
    assert.ok(files.recordingJs.includes('status.canAcknowledgeFailure'));
    assert.ok(files.recordingJs.includes('status.capacity'));
    const sample = Buffer.from([
        0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x02, 0x00, 0x03,
        0x01, 0x01, 0x11, 0x00, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00,
        0x00, 0x3f, 0x00, 0x12, 0x34, 0x56, 0x78, 0x9a, 0xff, 0xd9
    ]);
    assert.equal(safeJpeg(sample), true);
    assert.equal(safeJpeg(sample.subarray(0, sample.length - 1)), false);
    assert.equal(canonical(NETWORK_ROOT + 'Music/A/track.mp3'),
        canonical(`net://${DEVICE_TOKEN}/Fixture Library/Engine Library/Music/A/track.mp3`));
    console.log('F9B8 synthetic path/JPEG/browser-wiring controls: PASS');
    // A short inconsistent packet interval drops clock verification for
    // three good intervals; it must NOT prematurely terminate telemetry.
    const continuity = new RecordingContinuityGuard();
    const ns = (ms: number): bigint => BigInt(ms) * 1_000_000n;
    assert.equal(continuity.inspect(ns(0), true, true), 'keep');
    assert.equal(continuity.inspect(ns(100), true, false), 'keep');
    assert.equal(continuity.inspect(ns(250), true, false), 'keep');
    assert.equal(continuity.inspect(ns(400), true, true), 'keep');
    assert.equal(continuity.inspect(ns(500), true, false), 'keep');
    assert.equal(continuity.inspect(ns(1999), true, false), 'keep');
    assert.equal(continuity.inspect(ns(2000), true, false),
        'beat_unverified_timeout');
    continuity.reset();
    // Source/token invalidation still aborts immediately.
    assert.equal(continuity.inspect(ns(2050), false, true),
        'session_lost');
    assert.equal(continuity.inspect(ns(2100), true, true), 'keep');
    console.log('F9C4A3 recoverable jitter and hard session loss: PASS');

    // Exercise the same optional startup path as main without disk, network,
    // or any dependency on the user's library settings.
    const settings: S3DashboardLibrarySettings = {
        status: 'ready', revision: 'a'.repeat(64),
        settings: { version: 1, localLibraries: [], associations: [] }
    };
    let opened = 0, closed = 0, configured = 0;
    const local: TimingLocal = {
        snapshot: () => ({ status: 'ready', reason: null, rows: [], timingAuthorized: false }),
        bindRemote: () => { throw Error('No remote in offline startup test'); },
        close: () => { closed++; }
    };
    const create = (value: S3DashboardLibrarySettings, deviceToken: string): TimingLocal => {
        assert.equal(value, settings); assert.equal(deviceToken, DEVICE_TOKEN); opened++; return local;
    };
    const predict: TimingPredict = () => ({
        status: 'unavailable', positionSeconds: null,
        ageMs: null, generation: null, trackKey: null
    });
    const observer: S3LiveTimingObserver = { observeTelemetry: () => { }, observeClock: () => { }, close: () => local.close() };
    const host: TimingHost = {
        configureTiming: (value, callback) => {
            assert.equal(value, local); assert.equal(callback, predict); configured++; return observer;
        }
    };
    assert.equal(prepareDashboardTiming({ status: 'not-configured' }, host, predict, DEVICE_TOKEN, create), null);
    assert.equal(opened, 0); assert.equal(configured, 0);
    assert.equal(prepareDashboardTiming(settings, host, predict, DEVICE_TOKEN, create), observer);
    assert.equal(opened, 1); assert.equal(configured, 1); assert.equal(closed, 0);
    observer.close(); assert.equal(closed, 1);
    assert.equal(prepareDashboardTiming(settings, { configureTiming: () => { throw Error('Intentional timing configuration failure'); } }, predict, DEVICE_TOKEN, create), null);
    assert.equal(opened, 2); assert.equal(closed, 2);
    assert.equal(prepareDashboardTiming(settings, host, predict, DEVICE_TOKEN, () => { throw Error('Intentional local acquisition failure'); }), null);
    assert.equal(configured, 1);
    console.log('F10C4C4D1 optional timing startup, ownership and failure isolation: PASS');

    type DashboardState = ReturnType<StageS3DashboardStateReader['read']>;
    const snapshot: DashboardState = {
        mode: 'live', sourceStatus: 'ready', sessionToken: 7,
        crossfaderPosition: 0.5, decks: [
            {
                deck: 'A', clockStatus: 'fresh', trackKey: NETWORK_ROOT + 'Music/A.flac', positionSeconds: 12.5,
                ageMs: 20, beat: 25, bpm: 120, faderPosition: 0.7
            },
            {
                deck: 'B', clockStatus: 'stale', trackKey: NETWORK_ROOT + 'Music/B.flac', positionSeconds: 8,
                ageMs: 300, beat: 16, bpm: 120, faderPosition: 0.2
            },
            {
                deck: 'C', clockStatus: 'fresh', trackKey: NETWORK_ROOT + 'Music/C.flac', positionSeconds: 1,
                ageMs: 5, beat: 2, bpm: 120, faderPosition: 0
            },
            {
                deck: 'D', clockStatus: 'unavailable', trackKey: null, positionSeconds: null,
                ageMs: null, beat: null, bpm: null, faderPosition: null
            }
        ]
    };
    const matched: S3DashboardTimingView = Object.freeze({
        status: 'matched', reason: null,
        sampleRate: 48000, durationSeconds: 100, cuePositionsEqual: true, loopPositionsEqual: false, timingAuthorized: false
    });
    let timingReads = 0;
    const display: ReturnType<StageS3LiveLibraryDashboardHost['lookup']> = {
        title: 'Track', artist: 'Artist', album: null,
        artworkUrl: null, metadataStatus: 'unavailable', sourceName: null, timingAuthorized: false
    };
    const fake: Pick<StageS3LiveLibraryDashboardHost, 'status' | 'lookup' | 'readPads' | 'readTiming'> = {
        status: 'ready', lookup: () => display, readPads: () => null,
        readTiming: (deck, state) => { assert.equal(state, snapshot); timingReads++; return deck.deck === 'A' ? matched : null; }
    };
    const projected = decorate(snapshot, fake);
    assert.equal(timingReads, 2); assert.equal(projected.decks[0].timingEvidence, matched);
    assert.ok(projected.decks.slice(1).every(deck => deck.timingEvidence === null));
    for (let i = 0; i < snapshot.decks.length; i++) {
        const { display: shown, padBanks, padEvent, timingEvidence, ...base } = projected.decks[i];
        assert.equal(shown, display); assert.equal(padBanks, null); assert.equal(padEvent, null);
        assert.equal(timingEvidence?.timingAuthorized ?? false, false);
        assert.deepEqual(base, snapshot.decks[i]);
    }
    assert.equal(projected.crossfaderPosition, snapshot.crossfaderPosition);
    assert.ok(!JSON.stringify(projected).includes('beatDataSha256'));
    for (const mode of ['replay', 'synthetic'] as const) {
        assert.ok(decorate({ ...snapshot, mode }, fake).decks.every(deck => deck.timingEvidence === null));
    }
    assert.equal(timingReads, 2);
    console.log('F10C4C4D1 diagnostic-only state projection and clock/pad preservation: PASS');
}

async function main(): Promise<void> {
    console.log('Stage S3-F9B8 - Experimental Live Artwork Dashboard');
    console.log('---------------------------------------------------');
    console.log('Original synthetic :3765 and live F9A :3766 servers unchanged.');
    console.log('F9B8 :3767 uses one StageLinQ connection (clock + optional metadata).');
    console.log('F10C3B2: independent mounted SD display libraries; JPEG/PNG.');
    console.log('F10C4B: independent saved cue/loop display from resolved SD tracks.');
    console.log('F10C4C4D1: optional associated stored timing diagnostics; no timing authority.');
    console.log('F10D4B: independent mounted-library recording companions (v2); telemetry-only fallback.');
    console.log('No timeline trust, cue/loop admissions, SD writes or deck controls.');
    const files = browserFiles();
    syntheticControls(files);
    if (process.argv.includes('--offline-only')) {
        console.log('F9B8 offline controls: PASS');
        return;
    }

    // Arbitration precedes runtime initialization and any hardware connection.
    const ownership = await acquireS3DashboardProcessOwnership();
    // Hardware-free diagnostic: exercise the exact production acquisition
    // path, never enter the runtime or touch a recording.
    if (process.argv.includes('--ownership-probe-only')) {
        await ownership.release(() => {});
        console.log('R7D4B3 live dashboard ownership probe: PASS (hardware NONE)');
        return;
    }
    let runtimeStarted = false;
    try { await startLiveDashboard(files, ownership, () => { runtimeStarted = true; }); }
    catch (error) {
        // Before runtime initialization, only synchronous read-only setup
        // occurred. After handoff the runtime owns verified cleanup.
        if (!runtimeStarted) await ownership.release(() => {});
        throw error;
    }
}

async function startLiveDashboard(files: ReturnType<typeof browserFiles>, ownership: S3DashboardProcessOwnership,
    markRuntimeStarted: () => void): Promise<void> {
    const selected = createS3SelectedDevice(process.env.S3_DESKTOP_SELECTED_DEVICE);
    const deviceToken = selected.deviceToken;
    const librarySettings = reportS3DashboardLibrarySettings();
    const controller = new StageS3SourceController();
    // Reuse the existing pinned lifecycle tracker, independently of optional
    // stored-timing diagnostics and independently of recording admission.
    let presentationTracker: StageS3LiveTrackLoadIdentity | null = null;
    let presentationToken: number | null = null;
    const libraries: StageS3LiveLibraryDashboardHost = new StageS3LiveLibraryDashboardHost(
        deviceToken, null, () => controller.snapshot, () => reader.read(), undefined,
        deck => presentationToken === controller.snapshot.token ? presentationTracker?.readPresentation(deck) ?? null : null);
    // F9C4A2: opt-in LOCAL telemetry recording. Never connects to StageLinQ,
    // never writes to the DJ device/SD, and is not an audio recorder.
    const recordingRoot = getS3RecordingRoot();
    const recorder = new StageS3LiveEventRecorder(recordingRoot, 'session');
    console.log(`F9C6B2A recording root: ${recordingRoot}`);
    // Observe context BEFORE the Record button is pressed. Same connection.
    const bootstrap = new StageS3RecordingBootstrapState(deviceToken);
    let recordingOwnerToken: number | null = null;
    let recordingArtwork: S3LiveRecordingArtworkCapture | null = null;
    const recordingStart = new StageS3RecordingStartGate();
    let stopTask: Promise<void> | null = null;
    let startTask: Promise<void> | null = null;
    let pinnedDevice: ConnectionInfo | null = null;
    let pinnedSessionToken: number | null = null;
    let serverStopping = false;
    const recordingContinuity = new RecordingContinuityGuard();
    let timingObserver: S3LiveTimingObserver | null = null;
    const ownsProcess = (): boolean => { try { ownership.verify(); return true; } catch { return false; } };

    const manager = new StageS3SourceManager(controller,
        liveController => new StageS3LiveAdapter(liveController, null,
            (info, service) => {
                if (matchesS3SelectedDevice(info, selected)) {
                    pinnedDevice = info;
                    pinnedSessionToken = controller.snapshot.token;
                    void libraries.start(service)
                        .catch(error => console.error('F10C3B2 library startup failed:', String(error)));
                }
            },
            (kind, fields, receivedNs) => {
                // Passive projection failures must not disrupt raw recording.
                try {
                    const owner = controller.snapshot;
                    if (kind === 'connected' && fields.deviceToken === deviceToken && owner.mode === 'live' &&
                        presentationToken !== owner.token) {
                        presentationTracker?.close();
                        presentationTracker = new StageS3LiveTrackLoadIdentity(deviceToken, owner.token, true);
                        presentationToken = owner.token;
                    }
                    if (owner.mode === 'live' && presentationToken === owner.token &&
                        (kind === 'connected' || kind === 'stateMap' || kind === 'trackLoaded')) {
                        presentationTracker?.observe(owner.token, kind, fields, receivedNs);
                    }
                } catch (error) {
                    presentationTracker?.close(); presentationTracker = null; presentationToken = null;
                    console.warn('BUG-02 live presentation identity unavailable:', String(error));
                }
                bootstrap.observe(kind, fields, receivedNs);
                if (!ownsProcess() || recordingOwnerToken === null ||
                    recordingOwnerToken !== controller.snapshot.token ||
                    pinnedSessionToken !== recordingOwnerToken ||
                    recorder.snapshot().state !== 'recording') return;
                if ((kind === 'connected' || kind === 'stateMap' ||
                    kind === 'beatInfo') && fields.deviceToken !== deviceToken) {
                    return;
                }
                // The scoped adapter has already admitted the actual physical
                // connection of Player callbacks before telemetry publication.
                if (recorder.record(kind, fields, receivedNs) && kind === 'trackLoaded') {
                    recordingArtwork?.observe(fields.networkPath, recordingOwnerToken);
                }
            }, timingObserver, selected));
    const reader: StageS3DashboardStateReader = new StageS3DashboardStateReader(controller, manager);

    function readyLiveAdapter(): StageS3LiveAdapter | null {
        const owner = controller.snapshot;
        const adapter = manager.activeAdapter;
        if (serverStopping || !ownsProcess() || owner.mode !== 'live' ||
            owner.status !== 'ready' || manager.activeMode !== 'live' ||
            !(adapter instanceof StageS3LiveAdapter) || !adapter.active ||
            adapter.token !== owner.token ||
            adapter.freshnessStatus !== 'live' ||
            pinnedDevice === null || pinnedSessionToken !== owner.token) {
            return null;
        }
        return adapter;
    }

    function stopRecording(): Promise<void> {
        if (stopTask !== null) return stopTask;
        const collector = recordingArtwork;
        recordingArtwork = null;
        stopTask = stopRecordingCore(collector).finally(() => { stopTask = null; });
        return stopTask;
    }

    async function stopRecordingCore(collector: S3LiveRecordingArtworkCapture | null): Promise<void> {
        // Disarm the callback synchronously before awaiting disk flush.
        recordingContinuity.reset();
        recordingOwnerToken = null;
        const before = recorder.snapshot();
        const result = await recorder.stop();
        if (result.state === 'error') {
            console.error('F9C4A2 local recording error:', result.message);
        } else if (before.state !== 'idle' && result.filename !== null) {
            console.log(`F9C4A2 saved ${result.filename}: ` +
                `${result.records} events, ${result.bytes} bytes; ${result.completion} (${result.stopReason}).`);
        }
        // Optional artwork cannot delay telemetry closure or make it fail.
        try {
            const receipt = await finishS3LiveRecordingArtwork(result, collector);
            if (receipt !== null) console.log('F10D4B recording artwork: ' + JSON.stringify(receipt));
        } catch (error) {
            console.warn('F10D4B artwork export refused:', String(error));
        }
    }

    function recordingStatus(): unknown {
        const current = recorder.snapshot();
        return {
            ...current,
            capacity: recorder.capacityStatus(),
            canAcknowledgeFailure: !serverStopping && !recordingStart.pending && stopTask === null &&
                recordingOwnerToken === null && recordingArtwork === null && recorder.canAcknowledgeFailure,
            sessionDirectory: recorder.recordingDirectory,
            state: stopTask !== null && current.state === 'idle' ? 'stopping' : current.state,
            sourceReady: !recordingStart.pending && readyLiveAdapter() !== null,
            audioIncluded: false,
            replayAdmission: 'TELEMETRY_ONLY'
        };
    }

    function assertDrained(): void {
        assert.ok(serverStopping && startTask === null && !recordingStart.pending && stopTask === null &&
            recordingOwnerToken === null && recordingArtwork === null && manager.activeMode === null &&
            (recorder.snapshot().state === 'idle' || recorder.canAcknowledgeFailure),
            'Live dashboard resources not drained.');
    }
    // Runtime now owns the gate until all admitted recording work has closed.
    ownership.verify();
    markRuntimeStarted();
    // The adapter factory reads this observer only when manager.select starts.
    // No local filesystem work happens once live telemetry begins.
    timingObserver = prepareDashboardTiming(librarySettings, libraries, (deck, nowNs) =>
        readyLiveAdapter()?.predictDeck(deck, nowNs) ?? {
            status: 'unavailable', positionSeconds: null, ageMs: null, generation: null, trackKey: null
        }, deviceToken);
    const recordingHealthTimer = setInterval(() => {
        // Also retire metadata on source loss when no browser is polling.
        void libraries.status;
        // Bounded in-memory preparation; never performed by the HTTP reader
        // or by a telemetry callback. Existing recording checks still run.
        libraries.refreshTiming();
        // The same single stop task owns telemetry closure and artwork drain.
        if (stopTask !== null) return;
        if (needsS3LiveRecordingFinalization(recorder, recordingOwnerToken !== null)) {
            recordingContinuity.reset();
            void stopRecording().catch(error =>
                console.error('F9C4A2 recorder close failed:', String(error)));
            return;
        }
        if (recorder.snapshot().state !== 'recording') {
            recordingContinuity.reset();
            return;
        }

        // The hard identity/lifecycle checks remain immediate. Only the
        // independently evaluated BeatInfo freshness gets a short grace
        // window; transient clock jitter cannot close a healthy recording.
        const owner = controller.snapshot;
        const adapter = manager.activeAdapter;
        const sessionValid = !serverStopping && ownsProcess() &&
            owner.mode === 'live' && owner.status === 'ready' &&
            manager.activeMode === 'live' &&
            adapter instanceof StageS3LiveAdapter && adapter.active &&
            adapter.token === owner.token &&
            recordingOwnerToken === owner.token &&
            pinnedDevice !== null && pinnedSessionToken === owner.token;
        const decision = recordingContinuity.inspect(
            process.hrtime.bigint(), sessionValid,
            sessionValid && adapter instanceof StageS3LiveAdapter &&
            adapter.freshnessStatus === 'live');
        if (decision === 'keep') return;

        console.warn(decision === 'session_lost'
            ? 'F9C4A3 stopped recording: live source session invalidated.'
            : 'F9C4A3 stopped recording: BeatInfo remained unverified for 1.5s.');
        void stopRecording().catch(error =>
            console.error('F9C4A3 recorder stop failed:', String(error)));
    }, 250);

    try {
        const started = await manager.select('live');
        if (!started) throw new Error('Existing live StageLinQ adapter did not start.');
    } catch (error) {
        serverStopping = true;
        clearInterval(recordingHealthTimer);
        try { libraries.close(); }
        finally { await manager.shutdown(); }
        await ownership.release(assertDrained);
        throw error;
    }
    // FileTransfer uses the SAME clock connection; no second discovery.
    // Catalog loading is asynchronous and will show its status in the browser.

    const server = http.createServer((request, response) => {
        const pathname = (request.url ?? '/').split('?')[0];
        const respond = (status: number, type: string, body: Buffer | string,
            allow?: string): void => {
            if (response.writableEnded || response.destroyed) return;
            response.writeHead(status, {
                'Content-Type': type,
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
                'X-Frame-Options': 'DENY',
                ...(allow === undefined ? {} : { Allow: allow })
            });
            response.end(body);
        };
        if (!access.allowsRequest(request)) {
            respond(403, 'text/plain; charset=utf-8', 'Forbidden');
            return;
        }

        if (serverStopping || !ownsProcess()) {
            respond(503, 'text/plain; charset=utf-8', 'Dashboard process ownership unavailable or stopping');
            return;
        }
        // Recording controls require an admitted same-origin request.
        if (pathname === '/api/recording/start' ||
            pathname === '/api/recording/stop' || pathname === '/api/recording/acknowledge') {
            if (request.method !== 'POST') {
                respond(405, 'text/plain; charset=utf-8', 'Method not allowed', 'POST');
                return;
            }
            if (!access.allowsRecordingControl(request)) {
                respond(403, 'text/plain; charset=utf-8', 'Forbidden');
                return;
            }
            if (pathname.endsWith('/acknowledge')) {
                if (serverStopping || recordingStart.pending || stopTask !== null ||
                    recordingOwnerToken !== null || recordingArtwork !== null ||
                    !recorder.acknowledgeFailure(request.headers['x-s3-recording-filename'])) {
                    respond(409, 'text/plain; charset=utf-8', 'Failed recording is not closed or no longer matches.');
                    return;
                }
                console.log('R5C failed recording acknowledged; original files retained:', recorder.snapshot().filename);
                respond(200, 'application/json; charset=utf-8', JSON.stringify(recordingStatus()));
                return;
            }
            if (pathname.endsWith('/start')) {
                const adapter = readyLiveAdapter();
                if (adapter === null || recordingStart.pending || stopTask !== null || recorder.snapshot().state !== 'idle') {
                    respond(409, 'text/plain; charset=utf-8',
                        'Live source unavailable or recording already active.');
                    return;
                }
                const pending = (async (): Promise<void> => {
                    try {
                        const outcome = await recordingStart.run(adapter, () =>
                            response.destroyed || stopTask !== null || recorder.snapshot().state !== 'idle' ? null : readyLiveAdapter(),
                            () => libraries.prepareRecordingLibraries(), prepared => {
                            // Fail closed if the pre-recording observations do not
                            // belong to the current fresh dashboard source.
                            const context = bootstrap.snapshot(
                                reader.read(), adapter.getMixerState(), adapter.token);
                            const started = recorder.start(adapter.token);
                            const sessionDirectory = recorder.recordingDirectory;
                            if (sessionDirectory === null || started.filename === null) {
                                throw new Error('Recording session directory unavailable.');
                            }
                            const recordingMetadata = saveS3MultiLibraryRecordingMetadata(
                                sessionDirectory, started.filename, adapter.token, deviceToken, prepared,
                                value => libraries.isRecordingLibrariesCurrent(value));
                            console.log('F10D4B recording metadata: ' + JSON.stringify(recordingMetadata));
                            recordingContinuity.reset();
                            recordingOwnerToken = adapter.token;
                            // The connection event happened before the browser started
                            // recording. Explicitly label this as bootstrap context.
                            const info = pinnedDevice!;
                            const connectedWritten = recorder.record('connected', {
                                device: info.address, port: info.port,
                                software: info.software.name, source: info.source,
                                deviceToken: formatToken(info.token),
                                bootstrapSnapshot: true
                            });
                            // A cache snapshot is NOT a new hardware observation.
                            // Explicit provenance makes subsequent replay conservative.
                            if (!connectedWritten || !recorder.record('bootstrapSnapshot', {
                                ...context.manifest,
                                recordingMetadata
                            }) ||
                                !context.seeds.every(seed =>
                                    recorder.record(seed.kind, seed.fields))) {
                                throw new Error('Could not write the initial bootstrap context.');
                            }
                            try {
                                recordingArtwork = createS3LiveRecordingArtwork(sessionDirectory, started.filename,
                                    adapter.token, deviceToken, prepared, recordingMetadata, libraries);
                                for (const seed of context.seeds) {
                                    if (seed.kind === 'trackLoaded') recordingArtwork?.observe(seed.fields.networkPath, adapter.token);
                                }
                            } catch (error) {
                                recordingArtwork?.revoke(); recordingArtwork = null;
                                console.warn('F10D4B artwork setup unavailable:', String(error));
                            }
                            console.log(`F9C4A3 bootstrap: ${context.seeds.length} ` +
                                `provisional replay seeds.`);
                            console.log(`F9C8B1 session folder: ${sessionDirectory}`);
                            console.log(`F9C4A2 recording started: ${started.filename}`);
                        });
                        if (outcome !== 'started') {
                            respond(409, 'text/plain; charset=utf-8', 'Live source changed or recording already active.');
                            return;
                        }
                        respond(200, 'application/json; charset=utf-8',
                            JSON.stringify(recordingStatus()));
                    } catch (error) {
                        console.error('F9C4A2 start refused:', String(error));
                        // If a write failed after open, do not leave it armed.
                        if (recorder.snapshot().state !== 'idle') {
                            void stopRecording().catch(closeError =>
                                console.error('Recorder close failed:', String(closeError)));
                        }
                        respond(503, 'text/plain; charset=utf-8',
                            'Local recording could not start.');
                    }
                })();
                startTask = pending;
                const clearStart = (): void => { if (startTask === pending) startTask = null; };
                void pending.then(clearStart, clearStart);
            } else {
                if (recordingStart.pending) {
                    respond(409, 'text/plain; charset=utf-8', 'Recording preparation is still in progress.');
                    return;
                }
                if (recorder.snapshot().state === 'idle' && stopTask === null) {
                    respond(409, 'text/plain; charset=utf-8', 'No active recording.');
                    return;
                }
                void stopRecording().then(() => {
                    respond(200, 'application/json; charset=utf-8',
                        JSON.stringify(recordingStatus()));
                }, error => {
                    console.error('F9C4A2 stop failed:', String(error));
                    respond(503, 'text/plain; charset=utf-8',
                        'Local recording could not be finalized.');
                });
            }
            return;
        }
        if (request.method !== 'GET') {
            respond(405, 'text/plain; charset=utf-8', 'Method not allowed', 'GET');
            return;
        }
        if (pathname === '/') {
            respond(200, 'text/html; charset=utf-8', files.html);
        } else if (pathname === '/s3-dashboard.js') {
            respond(200, 'text/javascript; charset=utf-8', files.originalJs);
        } else if (pathname === '/s3-dashboard-artwork.js') {
            respond(200, 'text/javascript; charset=utf-8', files.artworkJs);
        } else if (pathname === '/s3-dashboard-recording.js') {
            respond(200, 'text/javascript; charset=utf-8', files.recordingJs);
        } else if (pathname === '/api/recording/status') {
            respond(200, 'application/json; charset=utf-8',
                JSON.stringify(recordingStatus()));
        } else if (pathname === '/api/state') {
            try {
                const readStartedNs = process.hrtime.bigint();
                respond(200, 'application/json; charset=utf-8', JSON.stringify(decorate(reader.read(), libraries,
                    deck => libraries.presentationIdentity(deck), readStartedNs)));
            } catch (error) {
                console.error('F9B8 state read failed:', String(error));
                respond(503, 'text/plain; charset=utf-8', 'State unavailable');
            }
        } else if (pathname.startsWith('/api/library-artwork/')) {
            const ticket = pathname.slice('/api/library-artwork/'.length);
            void libraries.getImage(ticket).then(image => {
                if (image === null) respond(404, 'text/plain; charset=utf-8', 'Artwork unavailable');
                else respond(200, image.mimeType, image.bytes);
            }, error => {
                console.error('F10C3B2 artwork request error:', String(error));
                respond(503, 'text/plain; charset=utf-8', 'Artwork unavailable');
            });
        } else if (pathname.startsWith('/api/artwork/')) {
            // Retired unscoped live endpoint; only library-scoped tickets may
            // authorize current remote artwork. Offline historical APIs unchanged.
            respond(404, 'text/plain; charset=utf-8', 'Artwork unavailable');
        } else if (pathname === '/favicon.ico') {
            respond(204, 'text/plain', '');
        } else {
            respond(404, 'text/plain; charset=utf-8', 'Not found');
        }
    });
    try {
        await new Promise<void>((resolve, reject) => {
            const onError = (error: Error): void => reject(error);
            server.once('error', onError);
            server.listen(PORT, HOST, () => {
                server.off('error', onError);
                resolve();
            });
        });
    } catch (error) {
        serverStopping = true;
        clearInterval(recordingHealthTimer);
        try { await stopRecording(); }
        finally {
            try { libraries.close(); }
            finally { await manager.shutdown(); }
        }
        await ownership.release(assertDrained);
        throw error;
    }
    const input = readline.createInterface({
        input: process.stdin, output: process.stdout
    });
    let stopping = false;
    async function stop(): Promise<void> {
        if (stopping) return;
        stopping = true;
        serverStopping = true;
        clearInterval(recordingHealthTimer);
        input.close();
        console.log('Stopping F9B8 artwork dashboard...');
        try {
            // Do not hold up shutdown on browser image fetch connections.
            server.closeAllConnections();
            await new Promise<void>((resolve, reject) => {
                server.close(error => error ? reject(error) : resolve());
            });
        } finally {
            // Closing the HTTP socket does not settle library preparation.
            // The shutdown flag prevents that preparation opening a recorder.
            try { await startTask; }
            finally {
                try { await stopRecording(); }
                finally {
                    try { libraries.close(); }
                    finally { await manager.shutdown(); }
                }
            }
        }
        await ownership.release(() => { assertDrained(); assert.ok(!server.listening); });
        console.log('F9B8 shutdown complete.');
    }
    input.on('line', line => {
        if (line.trim().toLowerCase() === 'quit') {
            void stop().catch(error => {
                console.error('F9B8 shutdown failed:', String(error));
                process.exitCode = 1;
            });
        }
    });
    // Desktop parent pipe closure also requests graceful finalization.
    // stop() sets stopping before closing readline, so this is idempotent.
    if (process.argv.includes('--desktop')) input.on('close', () => {
        void stop().catch(error => {
            console.error('F9B8 desktop shutdown failed:', String(error));
            process.exitCode = 1;
        });
    });
    process.on('SIGINT', () => {
        void stop().catch(error => {
            console.error('F9B8 shutdown failed:', String(error));
            process.exitCode = 1;
        });
    });
    for (const url of access.urls) {
        console.log(`F9B8 dashboard: ${url}`);
    }
    console.log('Load SD tracks; monitor artwork, metadata and 4-deck clock freshness.');
    console.log('Artwork and title are display metadata ONLY, not timeline proof.');
    console.log('F9C4A2: local opt-in telemetry recording (no audio).');
    console.log('Type quit and Enter to stop.');
}
if (require.main === module) {
    void main().catch(error => {
        console.error('Stage S3-F9B8 FAILED:', error);
        process.exitCode = 1;
    });
}
