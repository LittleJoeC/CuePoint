import { fixtureLegacyContext } from './s3-legacy-compatibility-fixture';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as crypto from 'node:crypto';
import { Script } from 'node:vm';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { getS3RecordingRoot } from './s3-recording-location';
import { S3ReplayLifecycleAdmission } from './s3-replay-lifecycle-admission';
import { acquireS3DashboardProcessOwnership } from './s3-dashboard-process-ownership';
import { S3DashboardManagementLifecycle } from './s3-dashboard-management-lifecycle';
import { attachS3DashboardManagementChannel } from './s3-dashboard-management-channel';
import { S3_MAX_RECORDING_SECONDS } from './s3-recording-capacity';
import { listS3DashboardRecordings, resolveS3DashboardRecording, prepareS3DashboardReplay } from './s3-dashboard-recording-admission';
import { reportS3DashboardLibrarySettings, S3_DESKTOP_LIBRARY_SETTINGS } from './s3-dashboard-library-settings';
import { StageS3ReplayAudioSource } from './s3-offline-replay-audio-source';
import { S3VersionedReplayDashboardAudio, VERSIONED_AUDIO_PATHS, parseS3VersionedAudioLoad,
    readS3ReplayDecoderDirectory } from './s3-versioned-replay-dashboard-audio';
import { readS3ReplayDesktopRuntime } from './s3-replay-desktop-runtime';
import { versionedReplayBrowser } from './s3-versioned-replay-browser';
import { prepareS3ReconstructionDashboardReplay, S3ReconstructionDashboardReplay } from './s3-reconstruction-dashboard-replay';
import { scanS3Reconstructions } from './s3-reconstruction-catalog';
import { summarizeS3TrackRecovery } from './s3-track-recovery-management';

import { StageS3OfflineRecordingReplay }
    from './s3-offline-recording-replay';
import type { S3OfflineReplaySnapshot }
    from './s3-offline-recording-replay';
import { StageS3OfflineReplayTransport } from './s3-offline-replay-transport';
import type { S3ReplaySpeed } from './s3-offline-replay-transport';
import type { StageS3OfflineLocalMetadataCatalog }
    from './s3-offline-local-metadata-catalog';
import type {
    S3OfflineLocalDisplay, S3OfflineLocalPadBanks,
    S3OfflineSourcePositionPreview
}
    from './s3-offline-local-metadata-catalog';
import { StageS3OfflineRecordingDisplayCatalog }
    from './s3-offline-recording-display-catalog';
import type {
    S3RecordedDisplay, S3RecordedDisplayPadBanks,
    S3RecordedDisplaySummary, S3RecordedSourcePositionPreview, S3RecordedArtworkImage
}
    from './s3-offline-recording-display-catalog';
import type { S3RecordingMetadataCompanion } from './s3-recording-metadata-companion';
import { saveS3RecordingArtwork } from './s3-recording-artwork-store';
import type { S3MultiLibraryRecordingMetadata } from './s3-multi-library-recording-metadata';
import { saveS3MultiLibraryRecordingArtwork } from './s3-multi-library-recording-artwork-store';
import { artworkTestImages } from './s3-library-artwork-image';
import { StageS3DashboardCalibration, CALIBRATION_PATHS } from './s3-offline-replay-calibration';
import { planS3ReplayAudio } from './s3-offline-replay-audio-clock';
import type { S3ValidatedAudioBinding } from './s3-offline-replay-audio-clock';
import { StageS3ManualReplayPreview } from './s3-manual-replay-preview';
import { evaluateS3AutoSyncInWorker, verifyS3AutoSyncEvaluation } from './s3-recording-auto-sync-worker';
import type { S3AutoSyncProposal } from './s3-recording-auto-sync-proposal';
import type { S3ManualReplayPreview } from './s3-manual-replay-preview';
import { saveS3ManualCalibration } from './s3-manual-calibration-save';
import { captureS3SavedCalibration, replaceS3ManualCalibration } from './s3-manual-calibration-replace';
import type { S3RecordingSync } from './s3-recording-sync-contract';
import { StageS3VisualCalibrationData } from './s3-visual-calibration-data';
import type { S3VisualSummary, S3VisualWindowRequest } from './s3-visual-calibration-data';

const VISUAL_PATHS = new Set(['/api/replay/visual/open', '/api/replay/visual/window']);

const MANUAL_PATHS = new Set([
    '/api/replay/manual/begin', '/api/replay/manual/set',
    '/api/replay/manual/nudge', '/api/replay/manual/cancel', '/api/replay/manual/save',
    '/api/replay/manual/recalibrate', '/api/replay/manual/auto'
]);

// Stage S3-F9C5A2: separate offline-only dashboard.
// No StageLinqInstance, network discovery, SD access, or device control.
// F9C8D1: optional read-only session WAV delivery, not synchronized playback.
// Reuses the existing dashboard assets but never modifies the live server.
// F9C7B: server-owned monotonic transport. Browser polling is read-only;
// seeking remains release-to-seek until the checkpoint stage.
// F9C5A3B2B1: optional read-only local metadata on the OFFLINE route only.
// Saved pads and artwork are LOCAL_BACKUP_ONLY, never authenticated SD state.
// F9C5A4B2A: separately expose local-only source position estimates.
// Authenticated source position and pad activation remain unavailable.
// F9C6B4C2: prefer the selected recording's validated companion, never mix
// its metadata/artwork with local backup rows. Legacy fallback is explicit.
// Browser changes are served by this offline server only, preserving the
// existing shared dashboard and the checked-in legacy browser asset.

const HOST = '127.0.0.1';
const PORT = 3768;
const MAX_BODY_BYTES = 4096;
const DECKS = ['A', 'B', 'C', 'D'] as const;
const SCRIPT_ROOT = path.resolve(process.cwd(), 'research/s3');

type RecordingEntry = Readonly<{ name: string; bytes: number }>;

type ResponseBody = string | Buffer;
type MetadataLookup = Pick<StageS3OfflineLocalMetadataCatalog,
    'lookup' | 'previewSourcePosition' | 'deviceToken'>;
type RecordedLookup = Pick<StageS3OfflineRecordingDisplayCatalog,
    'lookup' | 'previewSourcePosition' | 'artworkImage'>;
type RecordedDashboardDisplay = S3RecordedDisplay & Readonly<{ artworkUrl: string | null }>;
// Historical V1 fixture retains the original format's fixed scope. No runtime selection uses it.
const FIXTURE_DEVICE = '11111111-1111-4111-8111-111111111111';
const ART_URL = /^\/api\/replay\/artwork\/([A-Za-z0-9_-]{27}\.jpg)$/;

// v1 and v2 recorded images require the active replay epoch. The unscoped
// legacy backup route still accepts ONLY the original JPEG names.
const RECORDED_ART_URL = /^\/api\/replay\/artwork\/([1-9][0-9]*)\/([A-Za-z0-9_-]{27}\.jpg|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-[1-9][0-9]{0,15}\.(?:jpg|png)|recovered-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-[1-9][0-9]{0,15}-[a-f0-9]{64}\.(?:jpg|png))$/;

function allowLegacyBackup(summary: S3RecordedDisplaySummary): boolean {
    return summary.metadataVersion === null && summary.metadataStatus === 'missing' &&
        (summary.metadataReason === 'legacy_recording_name' ||
            summary.metadataReason === 'no_startup_receipt' ||
            summary.metadataReason === 'no_metadata_receipt');
}

function replayArtwork(pathname: string, token: number,
    recorded: RecordedLookup | null,
    local: Pick<StageS3OfflineLocalMetadataCatalog, 'artworkBytes'> | null): S3RecordedArtworkImage | null {
    const recordedMatch = RECORDED_ART_URL.exec(pathname);
    if (recordedMatch !== null) {
        if (recordedMatch[1] !== String(token) || recorded === null) return null;
        const image = recorded.artworkImage(recordedMatch[2]);
        const expectedMime = recordedMatch[2].endsWith('.png') ? 'image/png' : 'image/jpeg';
        return image?.mimeType === expectedMime ? image : null;
    }
    const legacyMatch = ART_URL.exec(pathname);
    const bytes = recorded === null && legacyMatch !== null
        ? local?.artworkBytes(legacyMatch[1]) ?? null : null;
    return bytes === null ? null : { mimeType: 'image/jpeg', bytes };
}

type DashboardState = Readonly<{
    mode: 'replay';
    sourceStatus: 'ready' | 'disconnected';
    sessionToken: number;
    crossfaderPosition: number | null;
    decks: readonly {
        deck: 'A' | 'B' | 'C' | 'D';
        clockStatus: 'fresh' | 'unverified' | 'stale' | 'unavailable';
        positionSeconds: null;
        sourcePositionPreview: S3OfflineSourcePositionPreview | S3RecordedSourcePositionPreview | null;
        ageMs: number | null;
        trackKey: string | null;
        beat: number | null;
        bpm: number | null;
        faderPosition: number | null;
        localMetadata: S3OfflineLocalDisplay | null;
        recordedMetadata: RecordedDashboardDisplay | null;
        padBanks: S3OfflineLocalPadBanks | S3RecordedDisplayPadBanks | null;
        padEvent: null;
    }[];
}>;

// R7C2B2: shared root-wide resolution, with unchanged browser list shape.
function listRecordings(folder: string): RecordingEntry[] {
    return listS3DashboardRecordings(folder);
}

function resolveRecording(folder: string, name: unknown): string {
    return resolveS3DashboardRecording(folder, name).fullPath;
}

function isGroupedRecording(folder: string, file: string): boolean {
    return path.dirname(file) !== folder;
}

function mapDashboard(snapshot: S3OfflineReplaySnapshot | null,
    token: number, metadata: MetadataLookup | null = null,
    recorded: RecordedLookup | null = null, artworkPrefix = `/api/replay/artwork/${token}`): DashboardState {
    const lookup = new Map(snapshot?.decks.map(item => [item.deck, item]) ?? []);
    return {
        mode: 'replay', sourceStatus: snapshot === null ? 'disconnected' : 'ready',
        sessionToken: token, crossfaderPosition: snapshot?.crossfaderPosition ?? null,
        decks: DECKS.map(deck => {
            const d = lookup.get(deck);
            const device = snapshot?.deviceToken ?? null;
            const captured = recorded?.lookup(device, d ?? null) ?? null;
            const recordedMetadata: RecordedDashboardDisplay | null = captured === null
                ? null : {
                    ...captured,
                    artworkUrl: captured.artworkName === null ? null :
                        `${artworkPrefix}/${captured.artworkName}`
                };
            // No per-track local fallback when a recorded companion is selected.
            const candidate = recorded === null && device !== null && metadata?.deviceToken === device.toLowerCase()
                ? metadata.lookup(d?.trackKey ?? null) : null;
            const localMetadata = candidate && candidate.recordedTrackKey === d?.trackKey &&
                candidate.title === d.title && candidate.artist === d.artist ? candidate : null;
            // Only a currently admitted recorded identity can receive a preview.
            // The catalog owns timing validation; never substitute for the clock.
            const sourcePositionPreview: S3OfflineSourcePositionPreview | S3RecordedSourcePositionPreview | null =
                d?.trackProvenance === 'track_recovery_display_only' && d.recoveredTimingAssociated !== true ? null :
                recorded !== null ? recorded.previewSourcePosition(device, d ?? null) :
                    d !== undefined &&
                        d.trackKey !== null && d.beatStatus === 'fresh_verified' &&
                        localMetadata !== null &&
                        localMetadata.recordedTrackKey === d.trackKey &&
                        localMetadata.title === d.title && localMetadata.artist === d.artist
                        ? metadata?.previewSourcePosition(
                            d.trackKey, d.samplesRaw, d.beatStatus) ?? null
                        : null;
            return {
                deck,
                clockStatus: d?.beatStatus === 'fresh_verified' ? 'fresh'
                    : d?.beatStatus ?? 'unavailable',
                positionSeconds: null as null,
                sourcePositionPreview,
                ageMs: d?.beatAgeMs ?? null,
                trackKey: d?.trackKey ?? null,
                beat: d?.beat ?? null,
                bpm: d?.bpm ?? null,
                faderPosition: d?.faderPosition ?? null,
                localMetadata,
                recordedMetadata,
                padBanks: recordedMetadata?.padBanks ?? localMetadata?.padBanks ?? null,
                padEvent: null as null
            };
        })
    };
}

// The legacy browser is a shared, checked-in asset. Adapt only its known
// display/provenance seams when serving this offline route. Exact anchors
// must each occur once: an incompatible later asset fails visibly, rather
// than rendering recorded data with misleading LOCAL_BACKUP_ONLY labels.
function companionBrowser(source: string): string {
    let result = source;
    const replace = (before: string, after: string): void => {
        const at = result.indexOf(before);
        assert.ok(at >= 0 && result.indexOf(before, at + before.length) < 0,
            'F9C6B4C2 incompatible offline browser anchor: ' + before);
        result = result.slice(0, at) + after + result.slice(at + before.length);
    };
    replace(String.raw`const ARTWORK_URL = /^\/api\/replay\/artwork\/[A-Za-z0-9_-]{27}\.jpg$/;`,
        String.raw`const ARTWORK_URL = /^\/api\/replay\/artwork\/(?:(?:[1-9][0-9]*\/)?[A-Za-z0-9_-]{27}\.jpg|[1-9][0-9]*\/(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-[1-9][0-9]{0,15}|recovered-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-[1-9][0-9]{0,15}-[a-f0-9]{64})\.(?:jpg|png))$/;`);
    replace('function setArtwork(panel, url) {', 'function setArtwork(panel, url, sourceLabel) {');
    replace('No admissible local-backup artwork', 'No admissible artwork for this recording');
    replace('"Provisional local-backup album artwork"', '`${sourceLabel} album artwork`');
    replace('Local-backup artwork could not be loaded', 'Artwork could not be loaded');
    replace('"Local-backup artwork preview; not historically SD-authenticated"',
        '`${sourceLabel} artwork; display only`');
    replace('const timeline = metadata?.padBanks?.timeline;', `const timeline = metadata?.padBanks?.timeline;
        const captured = metadata?.provenance === "SD_IMAGE_DISPLAY_ONLY";
        const sourceLabel = captured ? "recorded SD snapshot" : "local backup";
        panel.querySelector(".offline-timeline-heading span:first-child").textContent =
            captured ? "SAVED CUES / LOOPS · RECORDED SD SNAPSHOT" : "SAVED CUES / LOOPS · LOCAL BACKUP";`);
    replace('`${location} · local backup`', '`${location} · ${sourceLabel}`');
    replace('`${timeline.cues.length} cues · ${timeline.loops.length} loops`',
        '`' + '${timeline.cueStatus && timeline.cueStatus !== "available" ? "cues unavailable" : timeline.cues.length + " cues"} · ' +
        '${timeline.loopStatus && timeline.loopStatus !== "available" ? "loops unavailable" : timeline.loops.length + " loops"}`');
    replace('"Static local-backup markers · no verified recorded playhead"',
        '`Static ${sourceLabel} markers · no verified recorded playhead`');
    replace('const rate = preview?.localSampleRateHz;', `const captured = local?.provenance === "SD_IMAGE_DISPLAY_ONLY";
        const sourceLabel = captured ? "RECORDED SD SNAPSHOT" : "LOCAL BACKUP";
        const rate = captured ? preview?.companionSampleRateHz : preview?.localSampleRateHz;`);
    replace('preview?.provenance === "LOCAL_BACKUP_ONLY" &&',
        'preview?.provenance === local?.provenance &&');
    replace('`ESTIMATED SOURCE TIME · ${rate.toLocaleString()} Hz · LOCAL BACKUP`',
        '`ESTIMATED SOURCE TIME · ${rate.toLocaleString()} Hz · ${sourceLabel}`');
    replace('Recorded samples divided by local-backup sample rate. Not verified historical timing.',
        'Recorded samples divided by the selected metadata sample rate. Not verified historical timing.');
    replace('`Estimated playhead: ${value.textContent} · local backup only`',
        '`Estimated playhead: ${value.textContent} · ${sourceLabel} only`');
    replace('const local = state?.sourceStatus === "ready" &&',
        'const candidate = deck?.recordedMetadata ?? deck?.localMetadata;\n            const local = state?.sourceStatus === "ready" &&');
    replace('deck.localMetadata?.provenance === "LOCAL_BACKUP_ONLY" &&',
        '(candidate?.provenance === "SD_IMAGE_DISPLAY_ONLY" || candidate?.provenance === "LOCAL_BACKUP_ONLY") &&');
    replace('deck.localMetadata.recordedTrackKey === deck.trackKey', 'candidate.recordedTrackKey === deck.trackKey');
    replace('? deck.localMetadata : null;', '? candidate : null;\n            const captured = local?.provenance === "SD_IMAGE_DISPLAY_ONLY";\n            const sourceLabel = captured ? "Recorded SD snapshot" + (typeof local.sourceName === "string" ? " · " + local.sourceName : "") : "Local backup";');
    replace('"RECORDED TRACK · LOCAL BACKUP PREVIEW"',
        '(captured ? "RECORDED TRACK · " + (local.sourceName || "RECORDED SD SNAPSHOT") + (local.artworkProvenance === "RECOVERED_LOCAL_BACKUP_DISPLAY_ONLY" ? " · RECOVERED ARTWORK" : "") : "RECORDED TRACK · LOCAL BACKUP PREVIEW")');
    replace('`Local album: ${local.album}`', '`${sourceLabel} album: ${local.album}`');
    replace('"Metadata from local backup"', '`Metadata from ${sourceLabel}`');
    replace('setArtwork(panel, local?.artworkUrl ?? null);',
        'setArtwork(panel, local?.artworkUrl ?? null, local?.artworkProvenance === "RECOVERED_LOCAL_BACKUP_DISPLAY_ONLY" ? "Recovered local backup" : sourceLabel);');
    replace('`${snapshot.bootstrapAdmission || "No bootstrap admission"}`;',
        '`${snapshot.bootstrapAdmission || "No bootstrap admission"}` +\n            (status.metadataSummary?.provenance === "SD_IMAGE_DISPLAY_ONLY" && status.metadataSummary?.metadataStatus === "available"\n                ? ` · RECORDED SD SNAPSHOT v${status.metadataSummary.metadataVersion ?? "?"} · ${status.metadataSummary.libraries} ${status.metadataSummary.libraries === 1 ? "library" : "libraries"} · ${status.metadataSummary.tracks} tracks · ${status.metadataSummary.savedArtworkTracks} captured artwork · ${status.metadataSummary.recoveredArtworkTracks ?? 0} recovered artwork${status.metadataSummary.recoveryStatus === "refused" ? " · RECOVERY REFUSED" : ""}`\n                : status.metadataSummary?.provenance === "LOCAL_BACKUP_ONLY" ? " · LOCAL BACKUP"\n                : status.metadataError ? ` · ${status.metadataError}` : "");');
    // Compile the actual served script without executing DOM code.
    new Script(result, { filename: 's3-dashboard-offline-replay.js' });
    return result;
}

// Extend only the offline browser; keep its existing presentation helpers.
function transportBrowser(source: string): string {
    let result = source;
    const replace = (before: string, after: string): void => {
        const at = result.indexOf(before);
        assert.ok(at >= 0 && result.indexOf(before, at + before.length) < 0,
            'F9C7B incompatible offline browser anchor: ' + before);
        result = result.slice(0, at) + after + result.slice(at + before.length);
    };
    replace('slider.step = "0.01";', 'slider.step = "any";');
    replace('toolbar.append(select, button, slider, time, message);', [
        "    const playButton = document.createElement(\"button\");",
        "    playButton.textContent = \"Play\";",
        "    const restartButton = document.createElement(\"button\");",
        "    restartButton.textContent = \"Restart\";",
        "    restartButton.title = \"Return to the start and pause\";",
        "    const speedSelect = document.createElement(\"select\");",
        "    speedSelect.setAttribute(\"aria-label\", \"Replay playback speed\");",
        "    for (const rate of [0.25, 0.5, 1, 2, 4]) {",
        "        const option = document.createElement(\"option\");",
        "        option.value = String(rate);",
        "        option.textContent = `${rate}×`;",
        "        speedSelect.append(option);",
        "    }",
        "    speedSelect.value = \"1\";",
        "    const audioPreview = document.createElement(\"a\");",
        "    audioPreview.target = \"_blank\";",
        "    audioPreview.rel = \"noopener noreferrer\";",
        "    audioPreview.textContent = \"Preview WAV (unsynchronized)\";",
        "    audioPreview.hidden = true;",
        "    audioPreview.style.color = \"#9ecbff\";",
        "    const audioCaption = document.createElement(\"span\");",
        "    audioCaption.className = \"offline-caption\";",
        "    toolbar.append(select, button, playButton, restartButton, speedSelect, slider, time, message, audioCaption, audioPreview);"
    ].join("\n"));
    // Remove the old second API fetch: status contains an atomic projection.
    const refresh = result.indexOf('    async function refreshLocalState() {');
    const details = result.indexOf('    function updateDetails(status) {');
    assert.ok(refresh >= 0 && details > refresh);
    result = result.slice(0, refresh) + result.slice(details);
    const start = result.indexOf('    let busy = false;');
    assert.ok(start >= 0 && result.indexOf('    let busy = false;', start + 1) < 0 &&
        result.trimEnd().endsWith('})();'));
    result = result.slice(0, start) + [
        "    let busy = false;",
        "    let polling = false;",
        "    let scrubbing = false;",
        "    let dragPointer = null;",
        "    let scrubToken = null;",
        "    let pendingSeek = null;",
        "    let seekTimer = null;",
        "    let seekInFlight = false;",
        "    let finishing = false;",
        "    let dragOffsetX = 0;",
        "    let lastSeekStarted = -Infinity;",
        "    const SCRUB_INTERVAL_MS = 100;",
        "    let revision = 0;",
        "    let activeToken = null;",
        "    let currentStatus = null;",
        "    let lastRenderKey = \"\";",
        "    let lastError = \"\";",
        "    let hasRecordings = false;",
        "    let initialSelection = true;",
        "",
        "    function controls() {",
        "        const loaded = currentStatus?.loaded === true &&",
        "            currentStatus?.transportError == null &&",
        "            Number.isSafeInteger(activeToken);",
        "        const playing = currentStatus?.playbackState === \"playing\";",
        "        const ended = currentStatus?.playbackState === \"ended\";",
        "        if (initialSelection && hasRecordings && currentStatus !== null) {",
        "            initialSelection = false;",
        "            const selected = currentStatus.reconstruction ? 'reconstruction:' + currentStatus.reconstruction.reconstructionId : currentStatus.filename;",
        "            if (loaded && [...select.options].some(o=>o.value===selected)) select.value=selected;",
        "        }",
        "        button.disabled = busy || scrubbing || !hasRecordings;",
        "        select.disabled = busy || scrubbing;",
        "        playButton.textContent = playing ? \"Pause\" : \"Play\";",
        "        playButton.disabled = busy || scrubbing || !loaded || ended;",
        "        restartButton.disabled = busy || scrubbing || !loaded;",
        "        speedSelect.disabled = busy || scrubbing || !loaded;",
        "        slider.disabled = busy || !loaded || !(Number(slider.max) > 0);",
        "        paintReplayPosition();",
        "        if (loaded) speedSelect.value = String(currentStatus.playbackSpeed);",
        "        const interrupted = currentStatus?.recordingEnd === \"finish_marker_missing\";",
        "        recordingEndText.hidden = !interrupted;",
        "        repairButtonLabel.hidden = interrupted;",
        "        repairButton.classList.toggle(\"repair-warning\", interrupted);",
        "        const recovery = currentStatus?.trackRecovery;",
        "        const issues = recovery ? Math.max(0,recovery.qualified-recovery.active)+recovery.ambiguous+recovery.insufficient : 0;",
        "        const recoveryText = !loaded||!recovery ? '' : recovery.unavailable ? 'Track recovery unavailable / not fully applied' : issues ? issues+' track issues detected, recommend recovery' : recovery.active ? 'Track recovery applied' : '';",
        "        recoveryButton.hidden = !recoveryText;",
        "        if (recoveryLabel.textContent !== recoveryText) {",
        "            recoveryLabel.textContent = recoveryText;",
        "            recoveryButton.setAttribute('aria-label', recoveryText ? recoveryText + '. Open Track Recovery' : 'Open Track Recovery');",
        "        }",
        "        recoveryButton.classList.toggle(\"repair-warning\", Boolean(issues||recovery?.unavailable));",
        "        recoveryButton.disabled = busy || scrubbing || calibrationRequest !== null || versionedActionBusy() || typeof window.replayManagement?.openTrackRecovery !== \"function\";",
        "        repairButton.disabled = busy || scrubbing || calibrationRequest !== null || versionedActionBusy() || typeof window.replayManagement?.open !== \"function\";",
        "        renameButton.disabled = busy || scrubbing || calibrationRequest !== null || versionedActionBusy() || select.selectedOptions[0]?.dataset.renameable !== \"true\" || typeof window.replayManagement?.openRename !== \"function\";",
        "        const audio = currentStatus?.audioSource;",
        "        const audioUrl = loaded && !busy && audio?.status === \"available\" && audio.url === `/api/replay/audio/${activeToken}` ? audio.url : null;",
        "        audioPreview.hidden = audioUrl === null;",
        "        if (audioUrl === null) audioPreview.removeAttribute(\"href\");",
        "        else audioPreview.href = audioUrl;",
        "        audioCaption.textContent = !loaded ? \"\" : audio?.status === \"available\" ? `WAV: ${audio.filename}` : audio?.status === \"ambiguous\" ? \"Multiple WAV files — selection required\" : audio?.status === \"refused\" ? `WAV refused: ${audio.reason}` : \"Telemetry only (no WAV)\";",
        "    }",
        "",
        "    function render(status, force = false) {",
        "        currentStatus = status;",
        "        activeToken = status?.sessionToken ?? null;",
        "        const key = JSON.stringify([activeToken, status?.snapshot?.elapsedSeconds,",
        "            status?.reconstruction?.elapsedNs, status?.reconstruction?.segmentEpoch,",
        "            status?.playbackState, status?.playbackSpeed, status?.transportError]);",
        "        if (force || key !== lastRenderKey) {",
        "            lastRenderKey = key;",
        "            // A seek response is authoritative for the decks, not for the",
        "            // thumb while the user is still moving it.",
        "            const thumb = scrubbing ? slider.value : null;",
        "            updateDetails(status);",
        "            if (thumb !== null) slider.value = thumb;",
        "            showLocalState(status?.dashboard ?? null);",
        "            if (status?.loaded) {",
        "                message.textContent += ` · ${String(status.playbackState).toUpperCase()} · ${status.playbackSpeed}×`;",
        "                if (status.recordingEnd === \"finish_marker_missing\") message.textContent += \" · Interrupted / incomplete: no final finish marker; replay ends at the last recorded event.\";",
        "            }",
        "            if (status?.transportError) message.textContent += ` · ${status.transportError}`;",
        "        }",
        "        if (lastError) message.textContent = lastError;",
        "        controls();",
        "    }",
        "",
        "    async function apply(url, body) {",
        "        if (busy || scrubbing) return;",
        "        const token = activeToken;",
        "        if (url !== \"/api/replay/load\" && !Number.isSafeInteger(token)) return;",
        "        busy = true;",
        "        revision++;",
        "        lastError = \"\";",
        "        controls();",
        "        try {",
        "            const payload = url === \"/api/replay/load\" ? body : { ...body, sessionToken: token };",
        "            render(await command(url, payload), true);",
        "        } catch (error) {",
        "            lastError = `Replay request failed: ${String(error)}`;",
        "            message.textContent = lastError;",
        "        } finally {",
        "            busy = false;",
        "            controls();",
        "        }",
        "    }",
        "",
        "    // Poll only one request at a time. Discard responses issued before a",
        "    // command or drag began. The browser never advances the replay clock.",
        "    async function poll() {",
        "        if (busy || polling || scrubbing) return;",
        "        polling = true;",
        "        const requestedRevision = revision;",
        "        try {",
        "            const status = await getJson(\"/api/replay/status\");",
        "            if (!busy && !scrubbing && requestedRevision === revision) render(status);",
        "        } catch (error) {",
        "            if (!busy && requestedRevision === revision) {",
        "                currentStatus = null;",
        "                activeToken = null;",
        "                lastRenderKey = \"\";",
        "                controls();",
        "                message.textContent = `Replay status unavailable: ${String(error)}`;",
        "            }",
        "        } finally { polling = false; }",
        "    }",
        "",
        "    button.addEventListener(\"click\", () => {",
        "        if (select.value) void apply(\"/api/replay/load\", { filename: select.value });",
        "    });",
        "    playButton.addEventListener(\"click\", () => {",
        "        void apply(currentStatus?.playbackState === \"playing\" ? \"/api/replay/pause\" : \"/api/replay/play\", {});",
        "    });",
        "    restartButton.addEventListener(\"click\", () => { void apply(\"/api/replay/restart\", {}); });",
        "    speedSelect.addEventListener(\"change\", () => {",
        "        void apply(\"/api/replay/speed\", { speed: Number(speedSelect.value) });",
        "    });",
        "    // Latest-position mailbox. Never send overlapping seeks, even when the",
        "    // mouse generates input faster than the server can reconstruct state.",
        "    function beginScrub() {",
        "        if (busy || slider.disabled || !Number.isSafeInteger(activeToken)) return false;",
        "        if (!scrubbing) {",
        "            scrubbing = true;",
        "            scrubToken = activeToken;",
        "            finishing = false;",
        "            lastError = \"\";",
        "            revision++;",
        "            controls();",
        "        }",
        "        return true;",
        "    }",
        "",
        "    function clearScrub() {",
        "        if (seekTimer !== null) clearTimeout(seekTimer);",
        "        seekTimer = null;",
        "        pendingSeek = null;",
        "        dragPointer = null;",
        "        finishing = false;",
        "        scrubToken = null;",
        "        scrubbing = false;",
        "        revision++;",
        "        controls();",
        "    }",
        "",
        "    function scheduleSeek() {",
        "        if (!scrubbing || seekInFlight || pendingSeek === null) return;",
        "        // Final release skips the throttle, but waits for the active request.",
        "        if (seekTimer !== null) {",
        "            if (!pendingSeek.final) return;",
        "            clearTimeout(seekTimer);",
        "        }",
        "        const delay = pendingSeek.final ? 0 :",
        "            Math.max(0, SCRUB_INTERVAL_MS - (performance.now() - lastSeekStarted));",
        "        seekTimer = setTimeout(() => {",
        "            seekTimer = null;",
        "            void sendSeek();",
        "        }, delay);",
        "    }",
        "",
        "    async function sendSeek() {",
        "        if (!scrubbing || seekInFlight || pendingSeek === null) return;",
        "        const request = pendingSeek;",
        "        const token = scrubToken;",
        "        pendingSeek = null;",
        "        seekInFlight = true;",
        "        lastSeekStarted = performance.now();",
        "        try {",
        "            const status = await command(\"/api/replay/seek\", {",
        "                seconds: request.seconds, sessionToken: token",
        "            });",
        "            if (status?.sessionToken !== token || status?.transportError != null || !status?.loaded) {",
        "                throw new Error(\"Replay session changed or transport unavailable\");",
        "            }",
        "            render(status, true);",
        "            if (request.final && finishing && pendingSeek === null && dragPointer === null) {",
        "                clearScrub();",
        "            }",
        "        } catch (error) {",
        "            clearScrub();",
        "            lastError = `Replay seek failed: ${String(error)}`;",
        "            message.textContent = lastError;",
        "        } finally {",
        "            seekInFlight = false;",
        "            scheduleSeek();",
        "        }",
        "    }",
        "",
        "    function queueSeek(final) {",
        "        paintReplayPosition();",
        "        const seconds = Number(slider.value);",
        "        if (!Number.isFinite(seconds) || seconds < 0 || seconds > Number(slider.max)) {",
        "            clearScrub();",
        "            return;",
        "        }",
        "        pendingSeek = { seconds, final };",
        "        scheduleSeek();",
        "    }",
        "",
        "    function finishScrub() {",
        "        if (!scrubbing || finishing) return;",
        "        dragPointer = null;",
        "        finishing = true;",
        "        queueSeek(true);",
        "    }",
        "",
        // Keep the native range for keyboard/accessibility, but use explicit
        // pointer geometry (16px CSS thumb, 6px center drag hotspot).
        "    function replayPointerGeometry(rect, max, value, x, y) {",
        "        const travel = Math.max(1, rect.width - 16);",
        "        const start = rect.left + 8;",
        "        const center = start + Math.max(0, Math.min(1, max > 0 ? value / max : 0)) * travel;",
        "        const seconds = Math.max(0, Math.min(1, (x - start) / travel)) * max;",
        "        return { center, seconds, drag: Math.hypot(x - center, y - (rect.top + rect.height / 2)) <= 3 };",
        "    }",
        "    function paintReplayPosition() {",
        "        const max = Number(slider.max);",
        "        const fraction = max > 0 ? Math.max(0, Math.min(1, Number(slider.value) / max)) : 0;",
        "        slider.style.setProperty(\"--s3-replay-fill\", (fraction * 100) + \"%\");",
        "    }",
        "    slider.addEventListener(\"pointerdown\", event => {",
        "        if (event.button !== 0 || !event.isPrimary) return;",
        "        event.preventDefault();",
        "        if (busy || slider.disabled || finishing || dragPointer !== null) return;",
        "        slider.focus({ preventScroll: true });",
        "        const position = replayPointerGeometry(slider.getBoundingClientRect(), Number(slider.max), Number(slider.value), event.clientX, event.clientY);",
        "        if (!beginScrub()) return;",
        "        if (!position.drag) {",
        "            slider.value = String(position.seconds);",
        "            finishScrub();",
        "            return;",
        "        }",
        "        dragPointer = event.pointerId;",
        "        dragOffsetX = event.clientX - position.center;",
        "        finishing = false;",
        "        try { slider.setPointerCapture(event.pointerId); } catch { /* Window listeners remain the fallback. */ }",
        "    });",
        "    window.addEventListener(\"pointermove\", event => {",
        "        if (!scrubbing || finishing || dragPointer !== event.pointerId) return;",
        "        event.preventDefault();",
        "        const position = replayPointerGeometry(slider.getBoundingClientRect(), Number(slider.max), Number(slider.value), event.clientX - dragOffsetX, event.clientY);",
        "        slider.value = String(position.seconds);",
        "        queueSeek(false);",
        "    });",
        "    slider.addEventListener(\"lostpointercapture\", event => {",
        "        if (dragPointer === event.pointerId) finishScrub();",
        "    });",
        "    slider.addEventListener(\"input\", () => {",
        "        if (!beginScrub()) return;",
        "        finishing = false;",
        "        queueSeek(false);",
        "    });",
        "    // Native range inputs emit change for keyboard navigation. Pointer",
        "    // releases are handled at window level, including release outside the thumb.",
        "    slider.addEventListener(\"change\", () => {",
        "        if (dragPointer === null) finishScrub();",
        "    });",
        "    window.addEventListener(\"pointerup\", event => {",
        "        if (dragPointer === event.pointerId) finishScrub();",
        "    });",
        "    window.addEventListener(\"pointercancel\", event => {",
        "        if (dragPointer === event.pointerId) finishScrub();",
        "    });",
        "    slider.addEventListener(\"blur\", finishScrub);",
        "    window.addEventListener(\"blur\", finishScrub);",
        "",
        "    controls();",
        "    void getJson(\"/api/replay/recordings\").then(data => {",
        "        select.replaceChildren();",
        "        const recordings = [...(Array.isArray(data.recordings) ? data.recordings : []), ...(Array.isArray(data.reconstructions) ? data.reconstructions : [])];",
        "        for (const item of recordings) {",
        "            const option = document.createElement(\"option\");",
        "            option.value = item.reconstructionId ? 'reconstruction:' + item.reconstructionId : item.name;",
        "            option.textContent = item.reconstructionId ? item.name + ' (reconstruction)' : item.folderName ?? item.name.replace(/\\.jsonl$/i, '') + ' (flat file)';",
        "            option.dataset.renameable = String(!item.reconstructionId && typeof item.folderName === 'string' && item.folderName.length > 0);",
        "            select.append(option);",
        "        }",
        "        try { const preferred = sessionStorage.getItem('s3-replay-rename-selection'); sessionStorage.removeItem('s3-replay-rename-selection'); if (preferred && [...select.options].some(o=>o.value===preferred)) { select.value=preferred; initialSelection=false; } } catch { /* Selection memory is optional. */ }",
        "        hasRecordings = recordings.length > 0;",
        "        controls();",
        "        if (!hasRecordings) message.textContent = \"No StageS3 JSONL recordings in recording directory\";",
        "    }).catch(error => {",
        "        hasRecordings = false;",
        "        controls();",
        "        message.textContent = `Cannot list recordings: ${String(error)}`;",
        "    });",
        "    void poll();",
        "    setInterval(() => { void poll(); }, 100);",
        "})();",
        "",
    ].join("\n");
    new Script(result, { filename: 's3-dashboard-offline-replay.js' });
    return result;
}

// F9C8D2B: add calibration controls only to the served offline browser.
// Keep the existing transport polling, playback and scrub logic authoritative.
function calibrationBrowser(source: string): string {
    let result = source;
    const replace = (before: string, after: string): void => {
        const at = result.indexOf(before);
        assert.ok(at >= 0 && result.indexOf(before, at + before.length) < 0,
            'F9C8D2B incompatible browser anchor: ' + before);
        result = result.slice(0, at) + after + result.slice(at + before.length);
    };
    const panel = String.raw`
    const calibrationPanel = document.createElement("section");
    calibrationPanel.setAttribute("aria-label", "Recorded audio calibration");
    calibrationPanel.id = "s3-offline-audio-panel";
    const calibrationTitle = document.createElement("strong");
    calibrationTitle.textContent = "Audio calibration";
    const checkCalibration = document.createElement("button");
    checkCalibration.textContent = "Check calibration";
    const estimateCalibration = document.createElement("button");
    estimateCalibration.textContent = "Estimate offset";
    const acceptCalibration = document.createElement("button");
    acceptCalibration.textContent = "Accept & save calibration";
    for (const control of [checkCalibration, estimateCalibration, acceptCalibration]) control.type = "button";
    const calibrationCaption = document.createElement("span");
    calibrationCaption.className = "offline-caption offline-calibration-caption";
    calibrationCaption.setAttribute("role", "status");
    const calibrationDetails = document.createElement("details");
    calibrationDetails.className = "offline-calibration-details";
    const calibrationDetailsTitle = document.createElement("summary");
    calibrationDetailsTitle.textContent = "Calibration evidence";
    const calibrationEvidence = document.createElement("pre");
    calibrationEvidence.className = "offline-calibration-evidence";
    calibrationDetails.append(calibrationDetailsTitle, calibrationEvidence);
    calibrationPanel.append(calibrationTitle, checkCalibration, estimateCalibration,
        acceptCalibration, calibrationCaption, calibrationDetails);
    const audioHost = document.getElementById("s3-offline-audio-host");
    if (!audioHost) throw new Error("Missing offline audio controls host.");
    audioHost.append(calibrationPanel);

    let calibrationKey = null;
    let calibrationEpoch = 0;
    let calibrationState = "unavailable";
    let calibrationProposal = null;
    let calibrationRequest = null;

    function calibrationSession() {
        const audio = currentStatus?.audioSource;
        return currentStatus?.loaded === true && Number.isSafeInteger(activeToken) &&
            audio?.status === "available" && audio.url === "/api/replay/audio/" + activeToken
            ? activeToken : null;
    }
    function setCalibrationState(state, caption, evidence = "") {
        calibrationState = state;
        calibrationCaption.textContent = caption;
        calibrationEvidence.textContent = evidence;
        calibrationDetails.hidden = evidence === "";
        if (!evidence) calibrationDetails.open = false;
    }
    function calibrationSummary(calibration) {
        const offset = Number(calibration.offsetNs) / 1e9;
        const rate = calibration.rateCorrectionPpb;
        return "Offset: " + offset.toFixed(9) + " s (telemetry time at WAV time zero)\n" +
            "Rate correction: " + rate + " ppb" + (rate === 0 ? " (no drift correction applied)" : "") +
            "\nMethod: " + calibration.method;
    }
    function showCalibrationSync(sync, saved) {
        if (!sync?.calibration) throw new Error("Missing validated calibration.");
        setCalibrationState("available", (saved ? "Saved calibration" : "Validated calibration") +
            " · offset " + (Number(sync.calibration.offsetNs) / 1e9).toFixed(6) + " s · synchronized playback available separately",
            calibrationSummary(sync.calibration));
    }
    function showCalibrationProposal(proposal) {
        const estimate = proposal.estimate;
        if (!estimate?.calibration || !Array.isArray(estimate.matches) ||
            !/^[a-f0-9]{64}$/.test(proposal.confirmationToken ?? "")) {
            throw new Error("Invalid calibration proposal.");
        }
        const lines = [calibrationSummary(estimate.calibration),
            "Matched transitions: " + estimate.matches.length +
                " (audio markers: " + estimate.audioMarkers + ", telemetry markers: " + estimate.telemetryMarkers + ")",
            "Maximum marker residual: " + (estimate.maxResidualMs == null ? "unavailable" : Number(estimate.maxResidualMs).toFixed(3) + " ms"),
            "Residual is marker agreement, not certified audible latency or drift.",
            "", "Telemetry time | WAV time | Transition | Residual (ms)"];
        for (const match of estimate.matches) {
            lines.push(Number(match.telemetrySeconds).toFixed(3) + " s | " +
                Number(match.audioSeconds).toFixed(3) + " s | " +
                (match.audible ? "audible" : "silent") + " | " + Number(match.residualMs).toFixed(3));
        }
        calibrationProposal = proposal.confirmationToken;
        setCalibrationState("proposed", "Proposed offset " +
            (Number(estimate.calibration.offsetNs) / 1e9).toFixed(6) + " s · " + estimate.matches.length +
            " matches · NOT SAVED. Review evidence before accepting.", lines.join("\n"));
        calibrationDetails.open = true;
    }
    function updateCalibrationControls() {
        const token = calibrationSession();
        const audio = currentStatus?.audioSource;
        const key = token !== null ? "session:" + token : "unavailable:" +
            String(currentStatus?.loaded ? activeToken : null) + ":" + String(audio?.status ?? "none");
        if (key !== calibrationKey) {
            calibrationKey = key;
            calibrationEpoch++;
            calibrationProposal = null;
            if (token !== null) {
                setCalibrationState("unchecked", "Calibration not yet checked.");
            } else {
                const reason = !currentStatus?.loaded ? "Load a recording first." :
                    audio?.status === "ambiguous" ? "Multiple WAV files; calibration unavailable until the WAV is unambiguous." :
                    audio?.status === "refused" ? "WAV refused: " + String(audio.reason ?? "unknown reason") :
                    "No available WAV; telemetry replay is still available.";
                setCalibrationState("unavailable", reason);
            }
        }
        const blocked = token === null || calibrationRequest !== null || busy || scrubbing;
        checkCalibration.disabled = blocked;
        estimateCalibration.disabled = blocked || !["missing", "insufficient", "proposed"].includes(calibrationState);
        acceptCalibration.disabled = blocked || calibrationState !== "proposed" || calibrationProposal === null;
        if (calibrationRequest !== null) {
            // Only recording changes are blocked. Telemetry play/pause, speed,
            // scrubbing and status polling remain independent of the worker.
            button.disabled = true;
            select.disabled = true;
        }
        if (!blocked && calibrationState === "unchecked") void runCalibration("validate");
    }
    async function runCalibration(action, automaticCheck = null) {
        const token = calibrationSession();
        if (token === null || calibrationRequest !== null || busy || scrubbing) return;
        if (action === "preview" && !["missing", "insufficient", "proposed"].includes(calibrationState)) return;
        if (action === "accept" && (calibrationState !== "proposed" || calibrationProposal === null)) return;
        const request = { token, epoch: calibrationEpoch };
        const payload = { sessionToken: token };
        if (action === "accept") payload.confirmationToken = calibrationProposal;
        calibrationProposal = null;
        calibrationRequest = request;
        setCalibrationState("working", action === "validate" ? (automaticCheck ? "Checking saved automatic calibration…" : "Checking calibration…") :
            action === "preview" ? "Estimating offset…" : "Validating and saving calibration…");
        controls();
        const stillCurrent = () => calibrationSession() === request.token && calibrationEpoch === request.epoch;
        try {
            const reply = await command("/api/replay/calibration/" + action, payload);
            if (!stillCurrent()) return;
            if (reply?.sessionToken !== token || reply?.action !== action || !reply.result) {
                throw new Error("Stale or invalid calibration response.");
            }
            const value = reply.result;
            if (action === "accept") showCalibrationSync(value, true);
            else if (action === "validate" && value.status === "available") {
                const proposal = automaticCheck?.proposal;
                const labels = {transport:"transport", fader:"fader", master_start:"master start", master_stop:"master stop"};
                const c = value.sync?.calibration;
                if (proposal && Object.prototype.hasOwnProperty.call(labels, proposal.method) &&
                    c?.method === "manual_offset" && c.rateCorrectionPpb === 0 && c.offsetNs === proposal.offsetNs) {
                    setCalibrationState("available", "Automatically saved and checked · " + labels[proposal.method] + " · offset " +
                        manualOffsetText(c.offsetNs) + " s", calibrationSummary(c) +
                        "\nAutomatic estimator: " + labels[proposal.method] + "\nEvidence: " + proposal.reason);
                } else if (automaticCheck) {
                    // A valid file may have been created even if the save reply was lost.
                    // Never attribute an independently validated different file to this estimate.
                    if (!c) throw new Error("Missing validated calibration.");
                    setCalibrationState("available", "Saved calibration checked · offset " + manualOffsetText(c.offsetNs) + " s",
                        calibrationSummary(c) + (automaticCheck.error ? "\nEstimate response: " + automaticCheck.error :
                            "\nSaved calibration differs from automatic proposal; inspect with Recalibrate."));
                } else showCalibrationSync(value.sync, false);
            }
            else if (action === "preview" && value.status === "proposed") showCalibrationProposal(value);
            else if (action === "preview" && value.status === "existing") {
                // Another client may have saved calibration since the last check.
                setCalibrationState("unchecked", "Existing calibration found; validating…");
            } else {
                const reason = String(value.reason ?? value.status);
                setCalibrationState(value.status === "missing" && action === "validate" && reason === "no_calibration" ? "missing" :
                    value.status === "insufficient" ? "insufficient" : "refused",
                    value.status === "missing" && reason === "no_calibration" ? (automaticCheck ? "Automatic check found no saved calibration — retry Estimate or use Manual offset." : "No saved calibration. Estimate an offset to begin.") :
                    "Calibration " + String(value.status) + ": " + reason,
                    automaticCheck?.error ?? "");
            }
        } catch (error) {
            if (stillCurrent()) setCalibrationState("error", (automaticCheck ? "Automatic check failed: " : "Calibration request failed: ") + String(error) +
                " — Check to retry validation.", automaticCheck?.error ?? "");
        } finally {
            if (calibrationRequest === request) calibrationRequest = null;
            controls();
        }
    }
    const syncAudioButton = document.createElement("button");
    syncAudioButton.type = "button";
    const syncAudioCaption = document.createElement("span");
    syncAudioCaption.className = "offline-caption offline-sync-caption";
    syncAudioCaption.setAttribute("role", "status");
    const syncAudioRow = document.createElement("div");
    syncAudioRow.className = "offline-sync-row";
    syncAudioRow.append(syncAudioButton, syncAudioCaption);
    calibrationPanel.append(syncAudioRow);
    let audioEnabled = false;
    let audioAutoEnablePending = false;
    let audioElement = null;
    let audioToken = null;
    let audioPlanAt = -Infinity;
    let audioNeedsSeek = true;
    let audioPlayPending = false;
    let audioPlayEpoch = 0;
    let audioFailure = "";
    const AUDIO_STALE_MS = 1200;
    const AUDIO_HARD_SEEK = 0.35;
    const AUDIO_DEADBAND = 0.08;
    function pauseSyncAudio() {
        if (audioElement && (!audioElement.paused || audioPlayPending)) {
            audioPlayEpoch++;
            audioPlayPending = false;
            audioElement.pause();
        }
        audioNeedsSeek = true;
    }
    function releaseSyncAudio() {
        pauseSyncAudio();
        const old = audioElement;
        audioElement = null;
        if (old) {
            old.removeAttribute("src");
            old.load();
        }
    }
    function failSyncAudio(message) {
        audioFailure = message;
        audioAutoEnablePending = false;
        audioEnabled = false;
        releaseSyncAudio();
        updateSyncAudio();
    }
    function currentAudioPlan() {
        const p = currentStatus?.audioPlan;
        if (currentStatus?.loaded !== true || currentStatus.transportError != null ||
            !Number.isSafeInteger(activeToken) || p?.sessionToken !== activeToken ||
            !["before_audio", "within_audio", "after_audio"].includes(p.state) ||
            p.url !== "/api/replay/audio/" + activeToken ||
            !Number.isFinite(p.durationSeconds) || p.durationSeconds <= 0 ||
            !Number.isFinite(p.targetSeconds) || p.targetSeconds < 0 || p.targetSeconds > p.durationSeconds ||
            !Number.isFinite(p.playbackRate) || p.playbackRate <= 0 || typeof p.shouldPlay !== "boolean") return null;
        return p;
    }
    function updateSyncAudio() {
        const token = Number.isSafeInteger(activeToken) ? activeToken : null;
        if (token !== audioToken) {
            audioToken = token;
            audioEnabled = false;
            audioAutoEnablePending = token !== null;
            audioFailure = "";
            releaseSyncAudio();
        }
        const p = currentAudioPlan();
        // Default on once per loaded session, only after calibration and a
        // fresh session-scoped audio plan are both available. Never override
        // a manual disable or automatically retry a failed media start.
        if (audioAutoEnablePending && p && calibrationState === "available" &&
            !busy && !scrubbing && !lastError && !document.hidden &&
            performance.now() - audioPlanAt <= AUDIO_STALE_MS) {
            audioAutoEnablePending = false;
            audioEnabled = true;
            audioNeedsSeek = true;
        }
        syncAudioButton.textContent = audioEnabled ? "Disable synced audio" : "Enable synced audio";
        syncAudioButton.disabled = !audioEnabled && (!p || calibrationState !== "available" || busy || scrubbing ||
            performance.now() - audioPlanAt > AUDIO_STALE_MS);
        if (!p || calibrationState !== "available") {
            releaseSyncAudio();
            if (calibrationState !== "working") audioEnabled = false;
            syncAudioCaption.textContent = "Synced audio unavailable — validated calibration required";
            syncAudioButton.textContent = audioEnabled ? "Disable synced audio" : "Enable synced audio";
            return;
        }
        if (!audioEnabled) {
            syncAudioCaption.textContent = audioFailure || "Synced audio ready (disabled)";
            return;
        }
        const age = performance.now() - audioPlanAt;
        if (busy || scrubbing || lastError || document.hidden || age > AUDIO_STALE_MS) {
            pauseSyncAudio();
            syncAudioCaption.textContent = scrubbing ? "Synced audio paused while scrubbing" : "Synced audio waiting for fresh replay state";
            return;
        }
        if (!audioElement) {
            const media = document.createElement("audio");
            media.preload = "auto";
            audioElement = media;
            audioNeedsSeek = true;
            media.addEventListener("loadedmetadata", () => { if (audioElement === media) updateSyncAudio(); });
            media.addEventListener("canplay", () => { if (audioElement === media) updateSyncAudio(); });
            media.addEventListener("error", () => {
                if (audioElement === media) failSyncAudio("WAV playback failed; reload or enable synced audio again.");
            });
            media.src = p.url;
        }
        const media = audioElement;
        if (media.readyState < 1) {
            syncAudioCaption.textContent = "Loading synchronized WAV…";
            return;
        }
        try {
            if (!Number.isFinite(media.duration) || Math.abs(media.duration - p.durationSeconds) > 0.05)
                throw new Error("Browser WAV duration disagrees with validated recording.");
            // The plan is sampled at the server. Extrapolation is deliberately
            // bounded; never advance telemetry or use the media as master clock.
            const target = Math.min(p.durationSeconds, p.targetSeconds +
                (p.shouldPlay ? Math.min(0.15, Math.max(0, age / 1000)) * p.playbackRate : 0));
            const error = target - media.currentTime;
            if (!p.shouldPlay || target >= p.durationSeconds) {
                pauseSyncAudio();
                if (!media.seeking && Math.abs(error) > 0.025) media.currentTime = target;
                syncAudioCaption.textContent = p.state === "before_audio" ? "Synced audio: waiting for WAV start" :
                    p.state === "after_audio" ? "Synced audio: WAV ended" : "Synced audio paused";
                return;
            }
            if (media.seeking) return;
            let rate = p.playbackRate;
            if (audioNeedsSeek || Math.abs(error) > AUDIO_HARD_SEEK) {
                if (Math.abs(error) > 0.025) media.currentTime = target;
                audioNeedsSeek = false;
            } else if (Math.abs(error) > AUDIO_DEADBAND && !media.paused && media.readyState >= 3) {
                // Small bounded corrections avoid repeated audible hard seeks.
                if (rate >= 0.5 && rate <= 2) rate *= 1 + Math.max(-0.03, Math.min(0.03, error * 0.15));
            }
            if (Math.abs(media.playbackRate - rate) > 0.00001) media.playbackRate = rate;
            if (media.paused && !audioPlayPending) {
                const epoch = ++audioPlayEpoch;
                audioPlayPending = true;
                Promise.resolve(media.play()).then(() => {
                    if (audioElement === media && audioPlayEpoch === epoch) audioPlayPending = false;
                }, error => {
                    if (audioElement === media && audioPlayEpoch === epoch) {
                        audioPlayPending = false;
                        failSyncAudio("Browser audio start refused: " + String(error) + " — enable synced audio again.");
                    }
                });
            }
            syncAudioCaption.textContent = media.paused || media.readyState < 3 ? "Synced audio buffering / starting…" :
                "Synced audio · WAV " + media.currentTime.toFixed(3) + " s · position error " + (error * 1000).toFixed(0) + " ms";
        } catch (error) { failSyncAudio("Synced audio refused: " + String(error)); }
    }
    syncAudioButton.addEventListener("click", () => {
        if (audioEnabled) {
            audioAutoEnablePending = false;
            audioEnabled = false;
            audioFailure = "";
            releaseSyncAudio();
        } else if (currentAudioPlan() && calibrationState === "available") {
            audioAutoEnablePending = false;
            audioFailure = "";
            audioEnabled = true;
            audioNeedsSeek = true;
        }
        updateSyncAudio();
    });
    document.addEventListener("visibilitychange", updateSyncAudio);
    window.addEventListener("pagehide", () => { audioAutoEnablePending = false; audioEnabled = false; releaseSyncAudio(); });
    setInterval(updateSyncAudio, 100);

    checkCalibration.addEventListener("click", () => { void runCalibration("validate"); });
    estimateCalibration.addEventListener("click", () => {
        if (estimateCalibration.disabled || !manualEligible() || currentStatus?.manualPreview != null) return;
        void sendManual("auto", {});
    });
    acceptCalibration.addEventListener("click", () => { void runCalibration("accept"); });
`;
    replace('    function controls() {', panel + '\n    function controls() {');
    replace('    }\n\n    function render(status, force = false) {',
        '        updateCalibrationControls();\n        updateSyncAudio();\n    }\n\n    function render(status, force = false) {\n        audioPlanAt = performance.now();\n        if (force) audioNeedsSeek = true;');
    replace('    async function apply(url, body) {\n        if (busy || scrubbing) return;',
        '    async function apply(url, body) {\n        if (busy || scrubbing || (url === "/api/replay/load" && calibrationRequest !== null)) return;');
    new Script(result, { filename: 's3-dashboard-offline-replay.js' });
    return result;
}

// F9C8D3C refinement: compact offline-only presentation. Move the original
// DOM nodes instead of copying diagnostics, so existing updates and identity
// checks still target the same elements. Native popovers do not resize decks.
function compactOfflineBrowser(source: string): string {
    let result = source.replace(/\r\n/g, '\n');
    const replace = (before: string, after: string): void => {
        const at = result.indexOf(before);
        assert.ok(at >= 0 && result.indexOf(before, at + before.length) < 0,
            'F9C8D3C compact browser anchor: ' + before);
        result = result.slice(0, at) + after + result.slice(at + before.length);
    };
    const helpers = String.raw`
    function offlineIcon(button, kind, label) {
        const shapes = {
            play: '<path d="M8 5l12 7-12 7z" fill="currentColor" stroke="none"/>',
            pause: '<path d="M9 5v14M15 5v14" stroke-width="3"/>',
            restart: '<path d="M3 12a9 9 0 1 1 3 6.7M3 4v8h8"/>',
            details: '<path d="m6 9 6 6 6-6"/>',
            "list-restart": '<path d="M21 6H3"/><path d="M7 12H3"/><path d="M7 18H3"/><path d="M12 18a5 5 0 0 0 9-3 4.5 4.5 0 0 0-4.5-4.5c-1.33 0-2.54.54-3.41 1.41L11 14"/><path d="M11 10v4h4"/>',
            wrench: '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4l-6 6a2.1 2.1 0 0 0 3 3l6-6a4 4 0 0 0 5.4-5.4l-3.1 3.1-3-3z"/>'
        };
        if (button.dataset.icon !== kind) {
            button.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + shapes[kind] + '</svg>';
            button.dataset.icon = kind;
        }
        button.title = label;
        button.setAttribute("aria-label", label);
        button.classList.add("offline-icon-button");
    }
    function offlinePopover(trigger, panel, id, label) {
        trigger.type = "button";
        trigger.setAttribute("popovertarget", id);
        trigger.setAttribute("aria-label", label);
        trigger.title = label;
        panel.id = id;
        panel.classList.add("offline-diagnostic-popover");
        panel.setAttribute("popover", "auto");
        panel.setAttribute("aria-label", label);
        panel.addEventListener("beforetoggle", event => {
            if (event.newState !== "open") return;
            const rect = trigger.getBoundingClientRect();
            const width = Math.min(380, window.innerWidth - 16);
            const below = window.innerHeight - rect.bottom - 12;
            const above = rect.top - 12;
            const useBelow = below >= 180 || below >= above;
            panel.style.width = Math.max(0, width) + "px";
            panel.style.left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)) + "px";
            panel.style.maxHeight = Math.max(60, useBelow ? below : above) + "px";
            panel.style.top = useBelow ? (rect.bottom + 6) + "px" : "auto";
            panel.style.bottom = useBelow ? "auto" : (window.innerHeight - rect.top + 6) + "px";
        });
    }
    function offlineDeckInfo(card, media) {
        const id = card.dataset.deck;
        const status = card.querySelector('.deck-head [data-field="status"]');
        const age = card.querySelector('.metrics [data-field="age"]')?.parentElement;
        if (!status || !age) return;
        const heading = document.createElement("div");
        heading.className = "offline-deck-status-group";
        const trigger = document.createElement("button");
        trigger.className = "offline-info-button";
        trigger.textContent = "i";
        const panel = document.createElement("section");
        const title = document.createElement("strong");
        title.textContent = "Deck " + id + " information";
        panel.append(title, age);
        for (const className of ["offline-recorded-album", "offline-recorded-evidence", "offline-recorded-samples"]) {
            const node = media.querySelector("." + className);
            if (node) panel.append(node);
        }
        status.before(heading);
        heading.append(trigger, status);
        // Keep the popover inside both the media panel and its deck: existing
        // put() and setDeckText() selectors must still find the moved nodes.
        media.append(panel);
        offlinePopover(trigger, panel, "s3-deck-info-" + id, "Deck " + id + " information");
    }
`;
    replace('    function recordedPanel(id) {', helpers + '\n    function recordedPanel(id) {');
    replace('        panel.append(cover, info);\n        card.append(panel);\n        return panel;',
        '        panel.append(cover, info);\n        card.append(panel);\n        offlineDeckInfo(card, panel);\n        return panel;');
    replace('    toolbar.append(select, button, playButton, restartButton, speedSelect, slider, time, message, audioCaption, audioPreview);', String.raw`
    offlineIcon(playButton, "play", "Play");
    offlineIcon(restartButton, "restart", "Return to the start and pause");
    const replayInfoButton = document.createElement("button");
    offlineIcon(replayInfoButton, "details", "Replay details");
    const replayInfo = document.createElement("section");
    const replayInfoTitle = document.createElement("strong");
    replayInfoTitle.textContent = "Replay details";
    replayInfo.append(replayInfoTitle, message, audioCaption, audioPreview);
    offlinePopover(replayInfoButton, replayInfo, "s3-offline-replay-info", "Replay details");
    const recordingEndNotice = document.createElement("div");
    recordingEndNotice.id = "s3-recording-end-notice";
    const recordingEndText = document.createElement("span");
    recordingEndText.hidden = true;
    recordingEndText.textContent = "Interrupted recording, recommend repair";
    recordingEndText.title = "No final finish marker. Replay ends at the last recorded event; recovery requires validation.";
    recordingEndText.setAttribute("role", "status");
    const repairButton = document.createElement("button");
    repairButton.type = "button";
    repairButton.id = "s3-recording-repair-button";
    offlineIcon(repairButton, "wrench", "Open recording repair and management");
    repairButton.title = "Open recording management (unloads replay; no automatic repair)";
    const repairButtonLabel = document.createElement("span");
    repairButtonLabel.textContent = "Repair";
    repairButton.prepend(repairButtonLabel);
    repairButton.disabled = true;
    repairButton.addEventListener("click", async () => {
        if (repairButton.disabled) return;
        if (currentStatus?.manualPreview && !window.confirm("Opening recording management discards the unsaved calibration preview. Continue?")) return;
        busy = true;
        controls();
        try { await window.replayManagement.open(); }
        catch (error) { lastError = "Unable to open recording management: " + String(error); message.textContent = lastError; }
        finally { busy = false; controls(); }
    });
    const recoveryButton = document.createElement("button");
    recoveryButton.type = "button"; recoveryButton.id = "s3-track-recovery-button"; recoveryButton.hidden = true; recoveryButton.disabled = true;
    offlineIcon(recoveryButton, "list-restart", "Open Track Recovery");
    recoveryButton.title = "Review track identity recovery (no automatic mutation)";
    const recoveryIcon = document.createElement("span");
    recoveryIcon.className = "recovery-icon";
    recoveryIcon.setAttribute("aria-hidden", "true");
    recoveryIcon.append(recoveryButton.firstElementChild);
    const recoveryLabel = document.createElement("span");
    recoveryLabel.className = "recovery-label";
    recoveryButton.append(recoveryLabel, recoveryIcon);
    recoveryButton.addEventListener("click", async () => {
        if (recoveryButton.disabled) return;
        if (currentStatus?.manualPreview && !window.confirm("Opening recording management discards the unsaved calibration preview. Continue?")) return;
        busy = true; controls();
        try { await window.replayManagement.openTrackRecovery(); }
        catch (error) { lastError = "Unable to open Track Recovery: " + String(error); message.textContent = lastError; }
        finally { busy = false; controls(); }
    });
    recordingEndNotice.append(recordingEndText, repairButton);
    document.querySelector("main.shell > header > .source-box").append(recordingEndNotice, recoveryButton);
    button.textContent = "Load";
    button.setAttribute("aria-label", "Load recording");
    const renameButton = document.createElement("button");
    renameButton.type = "button";
    renameButton.textContent = "Rename";
    renameButton.id = "s3-recording-rename-button";
    renameButton.title = "Rename the selected recording folder (no replay load required)";
    renameButton.disabled = true;
    select.addEventListener("change", () => { initialSelection = false; controls(); });
    renameButton.addEventListener("click", async () => {
        if (renameButton.disabled) return;
        if (currentStatus?.manualPreview && !window.confirm("Opening recording management discards the unsaved calibration preview. Continue?")) return;
        const selected = select.value;
        try { sessionStorage.setItem('s3-replay-rename-selection', selected); } catch { /* Selection memory is optional. */ }
        busy = true; controls();
        try { await window.replayManagement.openRename(selected); }
        catch (error) { lastError = "Unable to open recording rename: " + String(error); message.textContent = lastError; }
        finally { busy = false; controls(); }
    });
    document.getElementById("s3-offline-load-host").append(select, button, renameButton);
    select.style.removeProperty("max-width");
    toolbar.append(playButton, restartButton, speedSelect, slider, time, replayInfoButton, replayInfo);
    // Do not silently hide replay failures when diagnostics are collapsed.
    const refreshReplayIndicator = () => {
        const failed = Boolean(lastError || currentStatus?.transportError ||
            /^(Replay status unavailable|Replay request failed|Seek failed|Unable to|Failed to)/i.test(message.textContent || ""));
        replayInfoButton.classList.toggle("offline-diagnostics-error", failed);
        replayInfoButton.title = failed ? (message.textContent || "Replay error") : "Replay details";
        replayInfoButton.setAttribute("aria-label", failed ? "Replay details: error" : "Replay details");
    };
    const replayIndicatorObserver = new MutationObserver(refreshReplayIndicator);
    replayIndicatorObserver.observe(message, { childList: true, characterData: true, subtree: true });
`);
    replace('        playButton.textContent = playing ? "Pause" : "Play";',
        '        offlineIcon(playButton, playing ? "pause" : "play", playing ? "Pause" : "Play");');
    replace('    syncAudioRow.append(syncAudioButton, syncAudioCaption);', String.raw`
    const syncInfoButton = document.createElement("button");
    syncInfoButton.className = "offline-sync-info-button";
    syncInfoButton.textContent = "i";
    const syncInfoPanel = document.createElement("section");
    const syncInfoTitle = document.createElement("strong");
    syncInfoTitle.textContent = "Synchronized audio information";
    syncInfoPanel.append(syncInfoTitle, syncAudioCaption);
    offlinePopover(syncInfoButton, syncInfoPanel, "s3-offline-sync-info", "Synchronized audio information");
    syncAudioRow.append(syncAudioButton, syncInfoButton, syncInfoPanel);
    // Errors remain discoverable even when the live timing details are closed.
    const refreshSyncIndicator = () => {
        const failed = /failed|refused|error:/i.test(syncAudioCaption.textContent || "");
        syncInfoButton.classList.toggle("offline-diagnostics-error", failed);
        syncInfoButton.title = failed ? syncAudioCaption.textContent : "Synchronized audio information";
        syncInfoButton.setAttribute("aria-label", failed ? "Synchronized audio information: error" : "Synchronized audio information");
    };
    const syncIndicatorObserver = new MutationObserver(refreshSyncIndicator);
    syncIndicatorObserver.observe(syncAudioCaption, { childList: true, characterData: true, subtree: true });
`);
    replace('    checkCalibration.textContent = "Check calibration";',
        '    checkCalibration.textContent = "Check";\n    checkCalibration.title = "Check calibration";\n    checkCalibration.setAttribute("aria-label", "Check calibration");');
    replace('    estimateCalibration.textContent = "Estimate offset";',
        '    estimateCalibration.textContent = "Estimate";\n    estimateCalibration.title = "Estimate offset";\n    estimateCalibration.setAttribute("aria-label", "Estimate offset");');
    replace('    acceptCalibration.textContent = "Accept & save calibration";',
        '    acceptCalibration.textContent = "Accept & save";\n    acceptCalibration.title = "Accept and save calibration";\n    acceptCalibration.setAttribute("aria-label", "Accept and save calibration");');
    replace(' + " s · synchronized playback available separately",', ' + " s",');
    new Script(result, { filename: 's3-dashboard-offline-replay.js' });
    return result;
}

// F9C8D4C: manual-only UI and audition, separate from persisted calibration.
function manualPreviewBrowser(source: string): string {
    let result = source;
    const replace = (before: string, after: string, count = 1): void => {
        const pieces = result.split(before);
        assert.equal(pieces.length - 1, count, 'F9C8D4C manual browser anchor: ' + before);
        result = pieces.join(after);
    };
    const panel = String.raw`
    // F9C8D4C: the user owns an explicit, unsaved audition. Never use an
    // orphaned draft automatically, and never treat it as saved calibration.
    let manualOwner = null;
    let manualNotice = "";
    let manualShownRevision = null;
    const manualButton = document.createElement("button");
    acceptCalibration.hidden = true;
    acceptCalibration.style.display = "none";
    estimateCalibration.title = "Estimate, save and apply synchronization";
    estimateCalibration.setAttribute("aria-label", estimateCalibration.title);
    manualButton.textContent = "Manual offset";
    manualButton.type = "button";
    const manualPanel = document.createElement("section");
    manualPanel.className = "offline-manual-panel";
    const manualTitle = document.createElement("strong");
    manualTitle.textContent = "Manual audio calibration · PREVIEW ONLY";
    const manualHelp = document.createElement("div");
    manualHelp.textContent = "Positive offset delays WAV audio; negative offset advances it. Play, pause and seek using the main replay controls. Changes are not saved.";
    const manualInput = document.createElement("input");
    manualInput.type = "text";
    manualInput.inputMode = "decimal";
    manualInput.value = "0.000000000";
    manualInput.setAttribute("aria-label", "Signed offset in seconds");
    const manualInputLabel = document.createElement("label");
    manualInputLabel.textContent = "Offset in seconds";
    manualInputLabel.append(manualInput);
    const manualActions = document.createElement("div");
    manualActions.className = "offline-manual-actions";
    function manualControl(label, listener) {
        const control = document.createElement("button");
        control.type = "button";
        control.textContent = label;
        control.addEventListener("click", listener);
        return control;
    }
    const manualApply = manualControl("Start preview", () => {
        void sendManual(ownedManual() ? "set" : recalibrationEligible() ? "recalibrate" : "begin", { offsetSeconds: manualInput.value });
    });
    const manualCancel = manualControl("Close", () => {
        if (ownedManual()) void sendManual("cancel", {});
        else manualPanel.hidePopover();
    });
    const manualSave = manualControl("Accept & Save", () => {
        if (!manualSaveReady()) return;
        const offset = manualOffsetText(ownedManual().draft.calibration.offsetNs);
        const replacing = currentStatus?.savedCalibration != null;
        if (window.confirm(replacing ? "Replace the saved calibration with offset " + offset + " s? The original sync.json will be backed up." :
            "Save the applied offset " + offset + " s to this recording's sync.json?")) {
            void sendManual("save", {});
        }
    });
    function manualSaveReady() {
        const p = ownedManual();
        return p?.state === "ready" && !busy && !scrubbing && calibrationRequest === null &&
            !alignGesture && !alignMarker && manualInput.value.trim() === manualOffsetText(p.draft.calibration.offsetNs);
    }
    manualActions.append(manualApply, manualSave, manualCancel);
    const manualStatus = document.createElement("div");
    manualStatus.className = "offline-manual-status";
    manualStatus.setAttribute("role", "status");
    manualPanel.append(manualTitle, manualHelp, manualInputLabel, manualActions, manualStatus);
    acceptCalibration.after(manualButton);
    calibrationPanel.append(manualPanel);
    offlinePopover(manualButton, manualPanel, "s3-offline-manual", "Manual audio calibration");
    // A non-modal panel remains open while the user operates the main transport.
    manualPanel.setAttribute("popover", "manual");
    manualButton.removeAttribute("popovertarget");

    function ownedManual() {
        const p = currentStatus?.manualPreview;
        return manualOwner && p?.mode === "preview_only" && manualOwner.token === activeToken &&
            p.previewId === manualOwner.id ? p : null;
    }
    function manualAudioActive() {
        const p = ownedManual();
        return p?.state === "ready" && p.audioPlan != null;
    }
    function audioCalibrationReady() {
        return manualAudioActive() || calibrationState === "available";
    }
    function manualOffsetText(ns) {
        const n = BigInt(ns);
        const m = n < 0n ? -n : n;
        return (n < 0n ? "-" : "") + (m / 1000000000n).toString() + "." + (m % 1000000000n).toString().padStart(9, "0");
    }
    function recalibrationEligible() {
        return calibrationState === "available" && currentStatus?.savedCalibration?.rateCorrectionPpb === 0;
    }
    function manualEligible() {
        return calibrationSession() !== null && currentStatus?.transportError == null &&
            (currentStatus?.manualPreview != null || recalibrationEligible() || ["missing", "insufficient", "proposed"].includes(calibrationState));
    }
    function updateManualControls() {
        if (manualOwner && !ownedManual() && !busy) {
            manualOwner = null;
            manualShownRevision = null;
            manualNotice = "Preview ended or recording changed. Check calibration status.";
        }
        const p = ownedManual();
        const eligible = manualEligible();
        const blocked = busy || scrubbing || calibrationRequest !== null;
        manualButton.disabled = !eligible || blocked;
        const recalibrating = recalibrationEligible();
        manualButton.textContent = p ? "Manual preview" : recalibrating ? "Recalibrate" : "Manual offset";
        manualButton.setAttribute("aria-label", p ? "Manual audio preview active" : recalibrating ? "Recalibrate saved audio synchronization" : "Manual audio calibration");
        manualTitle.textContent = (recalibrating ? "Recalibration" : "Manual audio calibration") + " · PREVIEW ONLY";
        manualApply.textContent = p ? "Apply offset" : recalibrating ? "Start recalibration" : "Start preview";
        manualCancel.textContent = p ? "Discard preview" : "Close";
        manualApply.disabled = blocked || !eligible || (p ? p.state !== "ready" : currentStatus?.manualPreview != null);
        manualCancel.disabled = blocked || p?.state === "saving";
        manualInput.disabled = blocked || !eligible;
        if (p) {
            checkCalibration.disabled = true;
            estimateCalibration.disabled = true;
            acceptCalibration.disabled = true;
        }
        if (p?.state === "ready" && p.draft?.calibration && p.revision !== manualShownRevision) {
            manualShownRevision = p.revision;
            manualInput.value = manualOffsetText(p.draft.calibration.offsetNs);
        }
        manualSave.disabled = !manualSaveReady();
        const automaticLabel = p?.automaticProposal?.method ? "Automatic " + ({transport:"transport",fader:"fader",master_start:"master start",master_stop:"master stop"}[p.automaticProposal.method] ?? "estimate") + " · proposed " + manualOffsetText(p.automaticProposal.offsetNs) + " s · " : "";
        manualStatus.textContent = manualNotice || (p?.state === "ready" ?
            automaticLabel + "UNSAVED · offset " + manualOffsetText(p.draft.calibration.offsetNs) + " s · overlap " +
                (Number(p.draft.overlapDurationNs) / 1e9).toFixed(3) + " s" :
            p ? "Validating recording…" : recalibrating ? "Saved offset will be retained until you accept a replacement." : eligible ? "Enter an approximate offset and start preview." : "Manual calibration unavailable for this recording.");
    }
    manualButton.addEventListener("click", () => {
        if (!manualEligible() || busy || scrubbing || calibrationRequest !== null) return;
        const p = currentStatus?.manualPreview;
        if (p && !ownedManual()) {
            // After refresh, only an explicit user action may resume a draft.
            manualOwner = { token: activeToken, id: p.previewId };
            manualShownRevision = null;
        }
        manualNotice = "";
        if (!p) manualInput.value = recalibrationEligible() ? manualOffsetText(currentStatus.savedCalibration.offsetNs) : "0.000000000";
        if (!manualPanel.matches(":popover-open")) manualPanel.showPopover();
        controls();
        if (!p && recalibrationEligible()) void sendManual("recalibrate", {});
    });
    manualInput.addEventListener("input", () => { manualSave.disabled = !manualSaveReady(); });
    manualInput.addEventListener("keydown", event => {
        if (event.key === "Enter" && !manualApply.disabled) { event.preventDefault(); manualApply.click(); }
    });
    async function sendManual(action, extra) {
        if (busy || scrubbing || calibrationRequest !== null || !manualEligible()) return;
        const token = activeToken;
        const p = ownedManual();
        const starting = action === "begin" || action === "recalibrate" || action === "auto";
        if (starting ? currentStatus?.manualPreview != null : !p || (action !== "cancel" && p.state !== "ready")) return;
        if (action === "recalibrate" && !recalibrationEligible()) return;
        if (action === "auto" && !["missing", "insufficient", "proposed"].includes(calibrationState)) return;
        if (action === "save" && !manualSaveReady()) return;
        const payload = { sessionToken: token, ...extra };
        if (p) {
            payload.previewId = p.previewId;
            if (action !== "cancel") payload.revision = p.revision;
        }
        busy = true;
        revision++;
        let automaticCheck = action === "auto" ? { proposal: null, error: "" } : null;
        if (action === "auto") setCalibrationState("working", "Estimating and saving synchronization…");
        manualNotice = action === "auto" ? "Estimating synchronization — reading recording and WAV…" : starting ? "Validating recording…" : action === "cancel" ? "Discarding preview…" : action === "save" ? "Revalidating and saving calibration…" : "Applying offset…";
        controls();
        try {
            const status = await command("/api/replay/manual/" + action, payload);
            if (activeToken !== token || status?.sessionToken !== token || !status.loaded) throw new Error("Replay session changed.");
            if (action === "auto") {
                if (status.automaticRefusal) {
                    if (status.manualPreview !== null || status.savedCalibration != null) throw new Error("Unexpected calibration state; check calibration.");
                    automaticCheck = null; // Confirmed refusal: nothing was written.
                    const reason = String(status.automaticRefusal.reason ?? "no usable offset");
                    setCalibrationState("insufficient", "Automatic estimate unavailable — use Manual offset.", reason);
                    manualNotice = "";
                    lastError = "";
                    render(status, true);
                    return;
                }
                const sync = status.savedManualCalibration;
                const proposal = status.savedAutomaticProposal;
                const labels = {transport:"transport", fader:"fader", master_start:"master start", master_stop:"master stop"};
                if (status.manualPreview !== null || !status.audioIncluded || proposal?.status !== "proposed" ||
                    !Object.prototype.hasOwnProperty.call(labels, proposal.method) || sync?.calibration?.method !== "manual_offset" ||
                    sync.calibration.rateCorrectionPpb !== 0 || sync.calibration.offsetNs !== proposal.offsetNs ||
                    status.savedCalibration?.offsetNs !== proposal.offsetNs) throw new Error("Invalid automatic save reply; check calibration.");
                manualOwner = null;
                manualShownRevision = null;
                calibrationProposal = null;
                automaticCheck.proposal = proposal;
                setCalibrationState("working", "Offset saved — checking calibration…");
                audioToken = String(token) + ":saved";
                audioNeedsSeek = true;
                if (manualPanel.matches(":popover-open")) manualPanel.hidePopover();
            } else if (action === "save") {
                const sync = status.savedManualCalibration;
                if (status.manualPreview !== null || !status.audioIncluded ||
                    sync?.calibration?.method !== "manual_offset" || sync.calibration.rateCorrectionPpb !== 0 ||
                    sync.calibration.offsetNs !== p.draft.calibration.offsetNs) throw new Error("Invalid saved calibration reply; check calibration.");
                manualOwner = null;
                manualShownRevision = null;
                calibrationProposal = null;
                showCalibrationSync(sync, true);
                // Keep the same WAV and the user's audio enable preference.
                audioToken = String(token) + ":saved";
                audioNeedsSeek = true;
                manualPanel.hidePopover();
            } else if (action === "cancel") {
                if (status.manualPreview !== null) throw new Error("Preview was not discarded.");
                if (status.savedCalibration != null) {
                    audioToken = String(token) + ":saved";
                    audioNeedsSeek = true;
                } else if (calibrationState === "available") {
                    setCalibrationState("unchecked", "Saved calibration changed — checking again");
                }
                manualOwner = null;
                manualShownRevision = null;
                manualPanel.hidePopover();
            } else {
                const next = status.manualPreview;
                if (next?.mode !== "preview_only" || next.state !== "ready" || !Number.isSafeInteger(next.previewId) ||
                    (p && next.previewId !== p.previewId)) throw new Error("Invalid preview reply.");
                manualOwner = { token, id: next.previewId };
                if (action === "recalibrate") {
                    audioToken = String(token) + ":manual:" + next.previewId;
                    audioNeedsSeek = true;
                }
                manualShownRevision = null;
            }
            manualNotice = "";
            lastError = "";
            render(status, true);
        } catch (error) {
            if (action === "auto" && activeToken === token) {
                automaticCheck = { proposal: automaticCheck?.proposal ?? null, error: String(error) };
                setCalibrationState("working", "Automatic save response uncertain — checking calibration…", String(error));
                manualNotice = "";
            } else if (action !== "auto") {
                manualNotice = (action === "save" ? "Save not confirmed; check calibration before retrying: " : "Preview request refused: ") + String(error);
            }
        } finally {
            busy = false;
            // One read-only validation per attempted auto save, even if its reply
            // was lost. Never retry a write, and never check a different session.
            if (automaticCheck && calibrationSession() === token) {
                await runCalibration("validate", automaticCheck);
            }
            controls();
            void poll();
        }
    }
`;
    replace('    function controls() {', panel + '\n    function controls() {');
    replace("        const blocked = token === null || calibrationRequest !== null || busy || scrubbing;", "        const blocked = token === null || calibrationRequest !== null || busy || scrubbing || currentStatus?.manualPreview != null;");
    replace("        updateCalibrationControls();\n        updateSyncAudio();", "        updateCalibrationControls();\n        updateManualControls();\n        updateSyncAudio();");
    replace("        const p = currentStatus?.audioPlan;", "        const p = manualAudioActive() ? ownedManual().audioPlan : currentStatus?.audioPlan;");
    replace("        const token = Number.isSafeInteger(activeToken) ? activeToken : null;\n        if (token !== audioToken)", "        const token = Number.isSafeInteger(activeToken) ? String(activeToken) + (manualAudioActive() ? \":manual:\" + ownedManual().previewId : \":saved\") : null;\n        if (token !== audioToken)");
    replace("audioAutoEnablePending && p && calibrationState === \"available\"", "audioAutoEnablePending && p && audioCalibrationReady()");
    replace("!p || calibrationState !== \"available\"", "!p || !audioCalibrationReady()", 2);
    replace("currentAudioPlan() && calibrationState === \"available\"", "currentAudioPlan() && audioCalibrationReady()");
    replace("audioEnabled ? \"Disable synced audio\" : \"Enable synced audio\"", "manualAudioActive() ? (audioEnabled ? \"Disable preview audio\" : \"Enable preview audio\") : (audioEnabled ? \"Disable synced audio\" : \"Enable synced audio\")", 2);
    replace("Math.abs(error) > 0.025", "Math.abs(error) > (manualAudioActive() ? 0.001 : 0.025)", 2);
    new Script(result, { filename: 's3-dashboard-offline-replay.js' });
    return result;
}

function visualCalibrationBrowser(source: string): string {
    let result = source;
    const replace = (before: string, after: string): void => {
        const pieces = result.split(before);
        assert.equal(pieces.length, 2, 'F9C8D4V3B browser anchor: ' + before);
        result = pieces.join(after);
    };
    const panel = [
        "    // F9C8D4V3B: independent viewport; never modify recorded timestamps.",
        "    const visualStyle = document.createElement(\"style\");",
        "    visualStyle.textContent = `",
        "        #s3-offline-manual:popover-open { width:min(96vw,1500px)!important; left:50%!important;",
        "            top:50%!important; bottom:auto!important; transform:translate(-50%,-50%);",
        "            max-height:94dvh!important; gap:8px; padding:14px; }",
        "        #s3-offline-manual.visual-positioned:popover-open { left:var(--visual-left)!important;",
        "            top:var(--visual-top)!important; right:auto!important; transform:none; }",
        "        #s3-offline-manual.visual-compact:popover-open { width:min(96vw,max(600px,70vw),1050px)!important;",
        "            max-height:70dvh!important; }",
        "        #s3-offline-manual.visual-compact .visual-chart { height:clamp(440px,48dvh,540px); }",
        "        #s3-offline-manual .visual-window-header { display:flex;align-items:center;gap:8px;",
        "            position:sticky;top:0;z-index:1;background:#162335; }",
        "        #s3-offline-manual .visual-window-handle { flex:1;min-width:0;cursor:grab;user-select:none;",
        "            touch-action:none;padding:5px 0;color:#f0f6ff; }",
        "        #s3-offline-manual .visual-window-handle:active { cursor:grabbing; }",
        "        #s3-offline-manual .visual-window-header button { flex-shrink:0;font-size:12px;padding:5px 9px; }",
        "        #s3-offline-manual .visual-controls { display:flex; align-items:center; flex-wrap:wrap; gap:6px; }",
        "        #s3-offline-manual .visual-controls button { font-size:12px; padding:5px 9px; }",
        "        #s3-offline-manual .visual-controls label { display:flex;align-items:center;gap:5px; }",
        "        #s3-offline-manual .visual-controls input { width:145px; margin:0; }",
        "        #s3-offline-manual .visual-chart { width:100%;height:clamp(480px,60dvh,690px);display:block;flex-shrink:0;",
        "            background:#0c1420;border:1px solid #42536d;border-radius:6px; cursor:crosshair; }",
        "        #s3-offline-manual .visual-status { color:#aabbd1; font-variant-numeric:tabular-nums; min-height:18px; }",
        "        #s3-offline-manual .visual-scroll-row { display:flex;align-items:center;gap:10px;min-width:0;flex-shrink:0;padding:2px 0; }",
        "        #s3-offline-manual .visual-scroll-row label { flex:none;font-size:11px;color:#aabbd1; }",
        "        #s3-offline-manual .visual-scroll { appearance:none;-webkit-appearance:none;flex:1;min-width:0;height:18px;margin:0;padding:0;border:1px solid #42536d;border-radius:5px;background:#0c1420;cursor:ew-resize; }",
        "        #s3-offline-manual .visual-scroll::-webkit-slider-thumb { appearance:none;-webkit-appearance:none;width:var(--visual-thumb,100%);height:16px;background:#647e9e;border:1px solid #9ab6d5;border-radius:4px; }",
        "        #s3-offline-manual .visual-scroll::-moz-range-thumb { width:var(--visual-thumb,100%);height:16px;background:#647e9e;border:1px solid #9ab6d5;border-radius:4px; }",
        "        #s3-offline-manual .visual-scroll:disabled { opacity:.5;cursor:default; }",
        "        #s3-offline-manual .visual-scroll:focus-visible { outline:2px solid #61bbff;outline-offset:2px; }",
        "        #s3-offline-manual .visual-scroll-readout { flex:none;color:#aabbd1;font-size:11px;font-variant-numeric:tabular-nums;white-space:nowrap; }",
        "    `;",
        "    document.head.append(visualStyle);",
        "    manualTitle.textContent = \"Visual audio calibration · PREVIEW ONLY\";",
        "    manualHelp.textContent = \"Start preview, then choose Seek, Drag WAV or Match points. Dragging applies on release; point matching uses a WAV point and a telemetry point. Accept & Save stores the applied offset.\";",
        "    const visualBar = document.createElement(\"div\");",
        "    visualBar.className = \"visual-controls\";",
        "    const visualTransport = document.createElement(\"div\");",
        "    visualTransport.className = \"visual-controls\";",
        "    const visualCanvas = document.createElement(\"canvas\");",
        "    visualCanvas.className = \"visual-chart\";",
        "    visualCanvas.setAttribute(\"aria-label\", \"Stereo waveform and recorded action timeline. Click to seek telemetry.\");",
        "    const visualStatus = document.createElement(\"div\");",
        "    const visualScrollRow=document.createElement(\"div\");visualScrollRow.className=\"visual-scroll-row\";",
        "    const visualScrollLabel=document.createElement(\"label\");visualScrollLabel.textContent=\"Timeline\";visualScrollLabel.htmlFor=\"s3-visual-timeline-scroll\";",
        "    const visualScrollbar=document.createElement(\"input\");visualScrollbar.type=\"range\";visualScrollbar.id=\"s3-visual-timeline-scroll\";visualScrollbar.className=\"visual-scroll\";",
        "    visualScrollbar.min=\"0\";visualScrollbar.max=\"1000000\";visualScrollbar.step=\"1\";visualScrollbar.value=\"0\";visualScrollbar.disabled=true;",
        "    visualScrollbar.setAttribute(\"aria-label\",\"Scroll timeline without changing playback position\");",
        "    const visualScrollReadout=document.createElement(\"span\");visualScrollReadout.className=\"visual-scroll-readout\";",
        "    visualScrollRow.append(visualScrollLabel,visualScrollbar,visualScrollReadout);",
        "    visualStatus.className = \"visual-status\";",
        "    visualStatus.setAttribute(\"role\", \"status\");",
        "    const visualReadout = document.createElement(\"span\");",
        "    const visualPlay = manualControl(\"Play\", () => playButton.click());",
        "    const visualRestart = manualControl(\"Restart\", () => restartButton.click());",
        "    const visualAudio = manualControl(\"Enable preview audio\", () => syncAudioButton.click());",
        "    const visualFit = manualControl(\"Fit all\", () => { if(visualSummary) { fitVisual(); refreshVisual(); } });",
        "    const visualLeft = manualControl(\"◀ Pan\", () => panVisual(-0.5));",
        "    const visualRight = manualControl(\"Pan ▶\", () => panVisual(0.5));",
        "    const visualIn = manualControl(\"Zoom +\", () => zoomVisual(0.5));",
        "    const visualOut = manualControl(\"Zoom −\", () => zoomVisual(2));",
        "    const visualCenter = manualControl(\"Go to playhead\", () => centerVisual());",
        "    const visualFollowButton = manualControl(\"Follow: on\", () => { setVisualFollow(!visualFollowing); if(visualFollowing)centerVisual(); });",
        "    visualFollowButton.setAttribute(\"aria-pressed\",\"true\");",
        "    const visualRetry = manualControl(\"Retry data\", () => { visualError = \"\"; visualKey = \"\"; refreshVisual(); });",
        "    visualTransport.append(visualPlay, visualRestart, visualAudio, visualReadout, manualInputLabel, manualActions);",
        "    const playheadNudges = document.createElement(\"div\");",
        "    playheadNudges.className = \"visual-controls\";",
        "    const playheadLabel = document.createElement(\"strong\");",
        "    playheadLabel.textContent = \"Playhead nudge\";",
        "    playheadNudges.append(playheadLabel);",
        "    const playheadButtons = [];",
        "    function playheadReady(){return visualSummary!==null&&Number.isSafeInteger(activeToken)&&!busy&&!scrubbing&&calibrationRequest===null&&!alignGesture&&[\"paused\",\"playing\",\"ended\"].includes(currentStatus?.playbackState)&&currentStatus?.transportError==null;}",
        "    for(const [ms,label] of [[1000,\"1 s\"],[100,\"100 ms\"],[10,\"10 ms\"],[1,\"1 ms\"]]){",
        "        for(const sign of [-1,1]){",
        "            const control=manualControl((sign<0?\"−\":\"+\")+label,()=>{if(playheadReady())void apply(\"/api/replay/nudge\",{deltaMs:sign*ms});});",
        "            control.setAttribute(\"aria-label\",\"Move playhead \"+(sign<0?\"backward \":\"forward \")+label);",
        "            playheadNudges.append(control);playheadButtons.push({control,delta:sign*ms});",
        "        }",
        "    }",
        "    const alignBar = document.createElement(\"div\");",
        "    alignBar.className = \"visual-controls\";",
        "    const alignSeek = manualControl(\"Seek\", () => setAlignMode(\"seek\"));",
        "    const alignDrag = manualControl(\"Drag WAV\", () => setAlignMode(\"drag\"));",
        "    const alignPoints = manualControl(\"Match points\", () => setAlignMode(\"points\"));",
        "    const alignHint = document.createElement(\"span\");",
        "    alignHint.className = \"visual-status\";",
        "    alignBar.append(alignSeek, alignDrag, alignPoints, alignHint);",
        "    visualBar.append(visualFit, visualLeft, visualRight, visualIn, visualOut, visualCenter, visualFollowButton, visualRetry);",
        "    // Window positioning is presentation-only, independent of waveform alignment.",
        "    const visualWindowHeader = document.createElement(\"div\");",
        "    visualWindowHeader.className = \"visual-window-header\";",
        "    manualTitle.classList.add(\"visual-window-handle\");",
        "    manualTitle.title = \"Drag to move calibration window\";",
        "    let visualWindowDrag = null, visualWindowPosition = null, visualWindowCompact = false;",
        "    function placeVisualWindow(left, top) {",
        "        if (!manualPanel.matches(\":popover-open\")) return;",
        "        const r = manualPanel.getBoundingClientRect();",
        "        const x = Math.max(0,Math.min(Math.max(0,window.innerWidth-r.width),left));",
        "        const y = Math.max(0,Math.min(Math.max(0,window.innerHeight-r.height),top));",
        "        visualWindowPosition = {x,y};",
        "        manualPanel.style.setProperty(\"--visual-left\",x+\"px\");",
        "        manualPanel.style.setProperty(\"--visual-top\",y+\"px\");",
        "        manualPanel.classList.add(\"visual-positioned\");",
        "    }",
        "    function clampVisualWindow() {",
        "        if (visualWindowPosition && manualPanel.matches(\":popover-open\"))",
        "            placeVisualWindow(visualWindowPosition.x,visualWindowPosition.y);",
        "    }",
        "    function centerVisualWindow() {",
        "        const r=manualPanel.getBoundingClientRect();",
        "        placeVisualWindow((window.innerWidth-r.width)/2,(window.innerHeight-r.height)/2);",
        "    }",
        "    const visualCompactButton = manualControl(\"Compact\",()=>{",
        "        if(visualWindowDrag||alignGesture)return;",
        "        const r=manualPanel.getBoundingClientRect();",
        "        visualWindowCompact=!visualWindowCompact;",
        "        manualPanel.classList.toggle(\"visual-compact\",visualWindowCompact);",
        "        visualCompactButton.textContent=visualWindowCompact?\"Full size\":\"Compact\";",
        "        visualCompactButton.setAttribute(\"aria-pressed\",String(visualWindowCompact));",
        "        placeVisualWindow(r.left,r.top);",
        "    });",
        "    visualCompactButton.setAttribute(\"aria-pressed\",\"false\");",
        "    const visualCenterWindowButton=manualControl(\"Center window\",()=>{if(!visualWindowDrag&&!alignGesture)centerVisualWindow();});",
        "    const visualCloseButton=manualControl(\"×\",()=>{if(!manualCancel.disabled){clearAlignGesture();alignMarker=null;manualCancel.click();}});",
        "    visualCloseButton.setAttribute(\"aria-label\",\"Close calibration editor without saving\");",
        "    visualCloseButton.title=\"Close and discard unsaved calibration changes\";",
        "    visualWindowHeader.append(manualTitle,visualCompactButton,visualCenterWindowButton,visualCloseButton);",
        "    function finishVisualWindowDrag(id) {",
        "        if(visualWindowDrag?.id!==id)return;",
        "        visualWindowDrag=null;",
        "        if(manualTitle.hasPointerCapture(id))manualTitle.releasePointerCapture(id);",
        "    }",
        "    manualTitle.addEventListener(\"pointerdown\",e=>{",
        "        if(e.button!==0||visualWindowDrag||alignGesture)return;",
        "        const r=manualPanel.getBoundingClientRect();",
        "        visualWindowDrag={id:e.pointerId,dx:e.clientX-r.left,dy:e.clientY-r.top};",
        "        manualTitle.setPointerCapture(e.pointerId);e.preventDefault();",
        "    });",
        "    manualTitle.addEventListener(\"pointermove\",e=>{",
        "        const g=visualWindowDrag;if(!g||g.id!==e.pointerId)return;",
        "        placeVisualWindow(e.clientX-g.dx,e.clientY-g.dy);",
        "    });",
        "    for(const event of [\"pointerup\",\"pointercancel\",\"lostpointercapture\"])",
        "        manualTitle.addEventListener(event,e=>finishVisualWindowDrag(e.pointerId));",
        "    manualPanel.addEventListener(\"beforetoggle\",e=>{if(e.newState===\"closed\"&&visualWindowDrag)finishVisualWindowDrag(visualWindowDrag.id);});",
        "    manualPanel.addEventListener(\"toggle\",e=>{if(e.newState===\"open\")clampVisualWindow();});",
        "    window.addEventListener(\"resize\",clampVisualWindow);",
        "    new ResizeObserver(clampVisualWindow).observe(manualPanel);",
        "    manualPanel.replaceChildren(visualWindowHeader, manualHelp, visualTransport, playheadNudges, manualStatus, visualBar, alignBar, visualCanvas, visualScrollRow, visualStatus);",
        "    let visualToken = null, visualSummary = null, visualData = null, visualKey = \"\", visualError = \"\";",
        "    let visualBusy = false, visualStart = 0, visualSpan = 1, visualDrawKey = \"\";",
        "    let visualFollowing = true, visualHits = [];",
        "    let visualScrollPointer=null, visualScrollHeldAt=null;",
        "    function syncVisualScrollbar(){",
        "        if(!visualSummary){visualScrollbar.disabled=true;visualScrollbar.value=\"0\";visualScrollReadout.textContent=\"\";return;}",
        "        const [a,b]=visualBounds(),total=b-a,travel=Math.max(0,total-visualSpan);",
        "        visualScrollbar.disabled=travel<=1e-9||!!alignGesture;",
        "        const fraction=travel>1e-9?Math.max(0,Math.min(1,(visualStart-a)/travel)):0;",
        "        visualScrollbar.value=String(Math.round(fraction*1000000));",
        "        visualScrollbar.style.setProperty(\"--visual-thumb\",`max(24px, ${Math.min(100,100*visualSpan/total)}%)`);",
        "        const label=visualStart.toFixed(3)+\" – \"+(visualStart+visualSpan).toFixed(3)+\" s\";",
        "        visualScrollReadout.textContent=label;visualScrollbar.setAttribute(\"aria-valuetext\",label);",
        "    }",
        "    function scrollVisual(){",
        "        if(!visualSummary||visualScrollbar.disabled||alignGesture)return;",
        "        const [a,b]=visualBounds(),v=Number(visualScrollbar.value);if(!Number.isFinite(v))return;",
        "        visualStart=a+Math.max(0,b-a-visualSpan)*Math.max(0,Math.min(1,v/1000000));",
        "        visualScrollHeldAt=currentStatus?.playbackState===\"playing\"?null:visualCursor();",
        "        clampVisual();void refreshVisual();drawVisual();",
        "    }",
        "    visualScrollbar.addEventListener(\"input\",scrollVisual);",
        "    visualScrollbar.addEventListener(\"pointerdown\",e=>{if(!visualScrollbar.disabled&&e.button===0)visualScrollPointer=e.pointerId;});",
        "    function endVisualScroll(e){if(visualScrollPointer===e.pointerId)visualScrollPointer=null;}",
        "    window.addEventListener(\"pointerup\",endVisualScroll);window.addEventListener(\"pointercancel\",endVisualScroll);",
        "    visualScrollbar.addEventListener(\"lostpointercapture\",endVisualScroll);",
        "    window.addEventListener(\"blur\",()=>{visualScrollPointer=null;});",
        "    // F9C8D4V4: alignment gestures are local until explicitly committed.",
        "    let alignMode = \"seek\", alignGesture = null, alignMarker = null, alignNotice = \"\";",
        "    function alignReady(){const p=ownedManual();return visualSummary&&p?.state===\"ready\"&&!busy&&!scrubbing&&calibrationRequest===null;}",
        "    function alignIdentity(){const p=ownedManual();return p? [activeToken,p.previewId,p.revision].join(\":\"):null;}",
        "    function clearAlignGesture(){const g=alignGesture;alignGesture=null;if(g&&visualCanvas.hasPointerCapture(g.id))visualCanvas.releasePointerCapture(g.id);visualDrawKey=\"\";}",
        "    function setAlignMode(mode){clearAlignGesture();alignMarker=null;alignNotice=\"\";alignMode=mode;updateAlignControls();drawVisual();}",
        "    function updateAlignControls(){",
        "        const ready=!!alignReady();",
        "        if(alignGesture&&(!ready||alignGesture.identity!==alignIdentity()))clearAlignGesture();",
        "        if(alignMarker&&(!ready||alignMarker.identity!==alignIdentity()))alignMarker=null;",
        "        alignSeek.disabled=false;alignDrag.disabled=!ready;alignPoints.disabled=!ready;manualSave.disabled=!manualSaveReady();",
        "        if(!ready&&!busy&&alignMode!==\"seek\"){alignMode=\"seek\";alignMarker=null;}",
        "        for(const [button,mode] of [[alignSeek,\"seek\"],[alignDrag,\"drag\"],[alignPoints,\"points\"]])button.setAttribute(\"aria-pressed\",String(alignMode===mode));",
        "        visualCanvas.style.cursor=alignGesture?\"grabbing\":alignMode===\"drag\"?\"grab\":\"crosshair\";",
        "        visualCanvas.style.touchAction=alignMode===\"drag\"?\"none\":\"auto\";",
        "        alignHint.textContent=alignNotice||(alignGesture?\"Preview offset \"+alignGesture.offset.toFixed(6)+\" s (release to apply)\":alignMode===\"drag\"?\"Drag within the waveform to move audio. Release to apply.\":alignMode===\"points\"?(alignMarker?\"WAV \"+alignMarker.audio.toFixed(6)+\" s selected; click the matching telemetry point.\":\"Click a point in the recorded waveform.\"):\"Click the timeline to seek. Start preview to use alignment tools.\");",
        "        if(alignGesture)for(const button of [visualFit,visualLeft,visualRight,visualIn,visualOut,visualCenter,visualFollowButton,visualRetry])button.disabled=true;",
        "        else for(const button of [visualFit,visualLeft,visualRight,visualIn,visualOut,visualCenter,visualFollowButton,visualRetry])button.disabled=false;",
        "        syncVisualScrollbar();",
        "    }",
        "    function alignCoords(e){const r=visualCanvas.getBoundingClientRect(),left=Math.min(124,r.width*.24),plot=r.width-10-left;const x=e.clientX-r.left,y=e.clientY-r.top;return {x,y,plot,inPlot:x>=left&&x<=r.width-10, inWave:y>=27&&y<27+(r.height-37)*.26,inTelemetry:y>=27+(r.height-37)*.26&&y<=r.height-10,time:visualStart+(x-left)/plot*visualSpan};}",
        "    function alignCommit(seconds,identity){",
        "        if(!alignReady()||identity!==alignIdentity())return;",
        "        const td=Number(visualSummary.telemetryDurationNs)/1e9,ad=visualSummary.sampleFrames/visualSummary.sampleRate;",
        "        if(!Number.isFinite(seconds)||Math.abs(seconds)>" + S3_MAX_RECORDING_SECONDS + "||seconds>=td||seconds+ad<=0){alignNotice=\"Offset refused: WAV and telemetry must overlap.\";updateAlignControls();drawVisual();return;}",
        "        const ns=BigInt(Math.round(seconds*1e9));",
        "        manualInput.value=manualOffsetText(ns);alignNotice=\"\";alignMarker=null;visualDrawKey=\"\";",
        "        void sendManual(\"set\",{offsetSeconds:manualInput.value});",
        "    }",
        "    function setVisualFollow(value) {",
        "        visualFollowing = value;visualScrollHeldAt=null;",
        "        visualFollowButton.textContent = value ? \"Follow: on\" : \"Follow: off\";",
        "        visualFollowButton.setAttribute(\"aria-pressed\",String(value));",
        "    }",
        "    function visualCursor() { const p=currentStatus?.snapshot?.elapsedSeconds;return Number.isFinite(p)?p:null; }",
        "    function centerVisual() { visualScrollHeldAt=null;if(!visualSummary)return; const p=visualCursor();if(p===null)return;visualStart=p-visualSpan/2;clampVisual();void refreshVisual(); }",
        "    function followVisualCursor() {",
        "        if(!visualSummary||!visualFollowing||visualBusy||busy||scrubbing||alignGesture||visualScrollPointer!==null)return;",
        "        const p=visualCursor();if(p===null)return;",
        "        const fraction=(p-visualStart)/visualSpan;",
        "        const playing=currentStatus?.playbackState===\"playing\";",
        "        if(visualScrollHeldAt!==null){if(!playing&&p===visualScrollHeldAt)return;visualScrollHeldAt=null;}",
        "        // Page rather than request a new waveform window for every 100ms poll.",
        "        // A seek outside the window is followed even while paused.",
        "        if(fraction<0||fraction>1||(playing&&fraction>=0.90)){",
        "            visualStart=p-visualSpan*(playing?0.20:0.50);clampVisual();",
        "        }",
        "    }",
        "    function visualOffset() { return Number(ownedManual()?.draft?.calibration?.offsetNs ?? currentStatus?.savedCalibration?.offsetNs ?? \"0\") / 1e9; }",
        "    function visualBounds() {",
        "        const o = visualOffset(), s = visualSummary;",
        "        return [Math.min(0,o), Math.max(Number(s.telemetryDurationNs)/1e9, o+s.sampleFrames/s.sampleRate)];",
        "    }",
        "    function clampVisual() {",
        "        const [a,b] = visualBounds();",
        "        visualSpan = Math.min(b-a, Math.max(0.01, visualSpan));",
        "        visualStart = Math.max(a, Math.min(b-visualSpan,visualStart));",
        "        syncVisualScrollbar();",
        "    }",
        "    function fitVisual() { visualScrollHeldAt=null;const [a,b]=visualBounds();visualStart=a;visualSpan=b-a;syncVisualScrollbar(); }",
        "    function panVisual(n) { if(visualSummary){visualStart+=n*visualSpan;clampVisual();void refreshVisual();} }",
        "    function zoomVisual(n) { if(visualSummary){const center=(visualFollowing&&visualScrollHeldAt===null?visualCursor():null)??(visualStart+visualSpan/2);visualSpan*=n;const [a,b]=visualBounds();visualSpan=Math.min(b-a,Math.max(0.01,visualSpan));visualStart=center-visualSpan/2;clampVisual();void refreshVisual();} }",
        "    function visualRequest() {",
        "        const s=visualSummary, o=visualOffset(), end=visualStart+visualSpan;",
        "        const a=Math.max(0,Math.min(s.sampleFrames,Math.floor((visualStart-o)*s.sampleRate)));",
        "        const b=Math.max(0,Math.min(s.sampleFrames,Math.ceil((end-o)*s.sampleRate)));",
        "        const td=Number(s.telemetryDurationNs);",
        "        const t0=Math.max(0,Math.min(td,Math.floor(visualStart*1e9)));",
        "        const t1=Math.max(0,Math.min(td,Math.ceil(end*1e9)));",
        "        return {sessionToken:visualToken,audio:b>a?{startFrame:a,endFrame:b}:null,",
        "            telemetry:t1>t0?{startNs:String(t0),endNs:String(t1)}:null,",
        "            bins:Math.min(2048,Math.max(128,Math.ceil(visualCanvas.clientWidth||1000)))};",
        "    }",
        "    function resetVisual(token) {",
        "        clearAlignGesture();alignMarker=null;alignMode=\"seek\";alignNotice=\"\";visualToken=token;visualSummary=null;visualData=null;visualKey=\"\";visualError=\"\";visualDrawKey=\"\";visualHits=[];",
        "        visualScrollHeldAt=null;visualScrollPointer=null;syncVisualScrollbar();",
        "    }",
        "    function visualViewportKey(){return JSON.stringify([visualRequest(),visualStart,visualSpan,visualOffset()]);}",
        "    function visualViewportReady(){return !!visualSummary&&!!visualData&&!visualError&&visualKey===visualViewportKey();}",
        "    async function refreshVisual() {",
        "        if (!manualPanel.matches(\":popover-open\")) return;",
        "        if(visualToken!==activeToken) resetVisual(activeToken);",
        "        if(!Number.isSafeInteger(visualToken)||!manualEligible()){drawVisual();return;}",
        "        if(visualBusy||visualError||alignGesture){drawVisual();return;}",
        "        const token=visualToken;",
        "        visualBusy=true;let superseded=false;",
        "        try {",
        "            if(!visualSummary){",
        "                visualStatus.textContent=\"Indexing WAV and telemetry…\";",
        "                const summary=await command(\"/api/replay/visual/open\",{sessionToken:token});",
        "                if(token!==activeToken||token!==visualToken)return;",
        "                if(summary?.sessionToken!==token)throw new Error(\"Stale visual summary.\");",
        "                visualSummary=summary;fitVisual();",
        "            }",
        "            clampVisual();",
        "            const req=visualRequest(), key=visualViewportKey();",
        "            if(key===visualKey)return;",
        "            visualStatus.textContent=visualData?\"Loading visible timeline… showing previous view until ready.\":\"Loading visible timeline…\";",
        "            const result=req.audio||req.telemetry?await command(\"/api/replay/visual/window\",req):{sessionToken:token,audio:null,telemetry:null};",
        "            if(token!==activeToken||token!==visualToken)return;",
        "            if(result?.sessionToken!==token)throw new Error(\"Stale visual data.\");",
        "            // A delayed response may not be drawn at a new offset/viewport.",
        "            if(key!==visualViewportKey()){superseded=true;return;}",
        "            visualData=result;visualKey=key;visualDrawKey=\"\";",
        "        }catch(e){if(token===visualToken){visualError=String(e);}}",
        "        finally{visualBusy=false;drawVisual();if(superseded&&token===visualToken&&token===activeToken&&!visualError)void refreshVisual();}",
        "    }",
        "    const visualColors={A:\"#61bbff\",B:\"#e49bff\",C:\"#55dbc1\",D:\"#ffbb75\",crossfader:\"#f4d58a\"};",
        "    function drawVisual() {",
        "        if(!manualPanel.matches(\":popover-open\"))return;",
        "        const w=visualCanvas.clientWidth,h=visualCanvas.clientHeight;if(w<20||h<20)return;",
        "        // Retain the last complete bitmap during asynchronous window changes.",
        "        // Its old axis labels remain truthful; coordinate actions are gated below.",
        "        if(visualSummary&&visualData&&!visualViewportReady()){",
        "            visualHits=[];visualCanvas.title=\"\";visualDrawKey=\"\";",
        "            visualStatus.textContent=visualError||\"Loading visible timeline… showing previous view until ready.\";",
        "            return;",
        "        }",
        "        const ratio=Math.min(2,window.devicePixelRatio||1), cursor=currentStatus?.snapshot?.elapsedSeconds;",
        "        const key=JSON.stringify([visualKey,visualStart,visualSpan,visualOffset(),cursor,w,h,visualError,visualBusy,alignGesture?.offset,alignMarker?.audio]);",
        "        if(key===visualDrawKey)return;visualDrawKey=key;visualHits=[];",
        "        visualCanvas.width=Math.round(w*ratio);visualCanvas.height=Math.round(h*ratio);",
        "        const c=visualCanvas.getContext(\"2d\");if(!c)return;c.scale(ratio,ratio);c.fillStyle=\"#0c1420\";c.fillRect(0,0,w,h);",
        "        c.font=\"11px system-ui\";c.textBaseline=\"middle\";",
        "        const left=Math.min(124,w*.24), right=w-10, plot=right-left;",
        "        const x=t=>left+(t-visualStart)/visualSpan*plot;",
        "        function text(s,xx,yy,col=\"#b9c9db\"){c.fillStyle=col;c.fillText(String(s),xx,yy);}",
        "        function line(x0,y0,x1,y1,col){c.strokeStyle=col;c.beginPath();c.moveTo(x0,y0);c.lineTo(x1,y1);c.stroke();}",
        "        if(!visualSummary){text(visualError||\"Indexing visual data…\",12,22);visualStatus.textContent=visualError||\"Indexing WAV and telemetry…\";return;}",
        "        const s=visualSummary, offset=visualOffset();",
        "        const expected=visualViewportKey();",
        "        const data=visualKey===expected?visualData:null;",
        "        const t=data?.telemetry, a=data?.audio;",
        "        const top=27, bottom=h-10, height=bottom-top;",
        "        const waveH=height*.26, rowH=(height-waveH)/21;",
        "        function lane(name,y,hh,col){c.fillStyle=\"#132033\";c.fillRect(left,y+1,plot,Math.max(1,hh-2));text(name,6,y+hh/2,col);}",
        "        for(let i=0;i<=8;i++){const seconds=visualStart+visualSpan*i/8;const xx=x(seconds);text(seconds.toFixed(visualSpan<1?3:visualSpan<10?2:1)+\" s\",Math.min(w-54,xx),13);}",
        "        const waveRow=waveH/s.channels;",
        "        for(let ch=0;ch<s.channels;ch++){",
        "            const y=top+ch*waveRow,mid=y+waveRow/2;",
        "            lane(s.channels===1?\"WAV mono\":ch===0?\"WAV left\":\"WAV right\",y,waveRow,\"#60cccf\");",
        "            c.save();c.beginPath();c.rect(left,y+1,plot,waveRow-2);c.clip();",
        "            line(left,mid,right,mid,\"#345065\");",
        "            if(a){c.strokeStyle=\"#60cccf\";c.beginPath();for(let i=0;i<a.binCount;i++){",
        "                const xx=x((alignGesture?.offset??offset)+(a.startFrame+i*a.framesPerBin)/s.sampleRate);",
        "                const j=i*s.channels*2+ch*2;",
        "                c.moveTo(xx,mid-a.peaks[j+1]*(waveRow/2-3));c.lineTo(xx,mid-a.peaks[j]*(waveRow/2-3)+0.5);",
        "            }c.stroke();}c.restore();",
        "        }",
        "        function clipRow(y,hh){c.save();c.beginPath();c.rect(left,y+1,plot,Math.max(1,hh-2));c.clip();}",
        "        let y=top+waveH;",
        "        for(const d of [\"A\",\"B\",\"C\",\"D\",\"crossfader\"]){",
        "            const col=visualColors[d];lane(d===\"crossfader\"?\"Crossfader\":\"Deck \"+d+\" fader\",y,rowH,col);clipRow(y,rowH);",
        "            const m=t?.mixer?.[d];if(m?.dense)text(\"Dense lane — zoom in\",left+8,y+rowH/2);",
        "            else if(m){let prev=m.preceding, px=x(Number(t.startNs)/1e9);const yy=v=>y+rowH-3-v*(rowH-6);",
        "                for(const p of m.points){const xx=x(Number(p.timeNs)/1e9);if(prev?.value!=null)line(px,yy(prev.value),xx,yy(prev.value),col);",
        "                    if(prev?.value!=null&&p.value!=null)line(xx,yy(prev.value),xx,yy(p.value),col);",
        "                    if(p.value!=null){c.fillStyle=col;c.fillRect(xx-1,yy(p.value)-1,2,2);}prev=p;px=xx;}",
        "                if(prev?.value!=null)line(px,yy(prev.value),x(Number(t.endNs)/1e9),yy(prev.value),col);}",
        "            c.restore();y+=rowH;",
        "        }",
        "        for(const d of [\"A\",\"B\",\"C\",\"D\"]){lane(\"Deck \"+d+\" beats\",y,rowH,visualColors[d]);clipRow(y,rowH);",
        "            const b=t?.beats?.[d];if(b){let prev=null;for(const p of b.points){const xx=x(Number(p.timeNs)/1e9);",
        "                const crossing=b.stride===1&&prev&&prev.verifiedLive&&p.verifiedLive&&p.beat>=prev.beat&&p.beat-prev.beat<=1.5&&Math.floor(p.beat)>Math.floor(prev.beat);",
        "                line(xx,crossing?y+3:y+rowH*.70,xx,y+rowH-3,crossing?visualColors[d]:p.verifiedLive?\"#51647c\":\"#886f55\");prev=p;}",
        "                if(b.dense)text(\"sampled ×\"+b.stride,left+5,y+rowH/2);}",
        "            c.restore();y+=rowH;",
        "        }",
        "        // Source motion is derived offline from verified sample positions. Raw observations stay separate.",
        "        const motionColors={forward:\"#2b805c\",reverse:\"#a66b26\",stationary:\"#46566c\"};",
        "        const motionNames={initial:\"Initial\",start_resume:\"Start / Resume\",pause_stop:\"Pause / Stop\",direction_change:\"Direction\",discontinuity:\"Jump\",gap:\"Gap\"};",
        "        for(const d of [\"A\",\"B\",\"C\",\"D\"]){",
        "            lane(\"Deck \"+d+\" motion\",y,rowH,visualColors[d]);clipRow(y,rowH);",
        "            const m=t?.transport?.[d];",
        "            if(m?.dense)text(\"Dense motion lane — zoom in\",left+5,y+rowH/2);",
        "            else if(m){",
        "                const events=[...(m.preceding?[m.preceding]:[]),...m.points];",
        "                const start=Number(t.startNs)/1e9,end=Number(t.endNs)/1e9;",
        "                const observed=m.observedThroughNs===null?start:Number(m.observedThroughNs)/1e9;",
        "                for(let i=0;i<events.length;i++){",
        "                    const p=events[i],next=events[i+1]??m.following;",
        "                    const until=next?Number(next.kind===\"gap\"||next.kind===\"discontinuity\"?next.previousTimeNs:next.timeNs)/1e9:end;",
        "                    const lo=Math.max(start,Number(p.timeNs)/1e9),hi=Math.min(end,observed,until);",
        "                    if(hi>lo&&motionColors[p.state]){c.fillStyle=motionColors[p.state];c.fillRect(x(lo),y+3,x(hi)-x(lo),Math.max(1,rowH-6));}",
        "                }",
        "                for(let i=0;i<m.points.length;i++){",
        "                    const p=m.points[i],xx=x(Number(p.timeNs)/1e9),label=motionNames[p.kind]??p.kind;",
        "                    const color=p.kind===\"gap\"?\"#8192a5\":p.kind===\"discontinuity\"?\"#ff7979\":p.state===\"reverse\"?\"#ffc16e\":p.state===\"stationary\"?\"#d1dbe8\":\"#9af0bc\";",
        "                    line(xx,y+2,xx,y+rowH-2,color);",
        "                    const limit=i+1<m.points.length?Math.min(right,x(Number(m.points[i+1].timeNs)/1e9)):right;",
        "                    if(xx+3+c.measureText(label).width+3<=limit)text(label,xx+3,y+rowH/2,color);",
        "                    if(xx>=left&&xx<=right)visualHits.push({x:xx,y,h:rowH,label:(Number(p.timeNs)/1e9).toFixed(9)+\" s · \"+label+\" · \"+p.previousState+\" → \"+p.state+\" · previous observation \"+(Number(p.previousTimeNs)/1e9).toFixed(6)+\" s · confirmed \"+(Number(p.confirmedTimeNs)/1e9).toFixed(6)+\" s\",motionTimeNs:p.kind===\"initial\"||p.kind===\"gap\"?null:p.timeNs});",
        "                }",
        "            }c.restore();y+=rowH;",
        "        }",
        "        // Separate tracks and StateMap observations for each deck.",
        "        function actionHit(p,xx,yy,label){if(xx>=left&&xx<=right)visualHits.push({x:xx,y:yy,h:rowH,label: (Number(p.timeNs)/1e9).toFixed(6)+\" s · \"+label});}",
        "        for(const [i,d] of [\"A\",\"B\",\"C\",\"D\"].entries()){",
        "            const col=visualColors[d];lane(\"Deck \"+d+\" track\",y,rowH,col);clipRow(y,rowH);",
        "            if(t?.tracks.dense)text(\"Dense track lane — zoom in\",left+5,y+rowH/2);",
        "            else if(t){const pts=t.tracks.points.filter(p=>p.deck===d);for(let j=0;j<pts.length;j++){",
        "                const p=pts[j],xx=x(Number(p.timeNs)/1e9), label=p.bootstrap?\"initial\":p.kind;",
        "                line(xx,y+2,xx,y+rowH-2,p.bootstrap?\"#60718a\":col);",
        "                const limit=j+1<pts.length?Math.min(right,x(Number(pts[j+1].timeNs)/1e9)):right;",
        "                if(xx+3+c.measureText(label).width+3<=limit)text(label,xx+3,y+rowH/2,col);",
        "                actionHit(p,xx,y,label+\" · \"+[p.artist,p.title].filter(Boolean).join(\" — \"));",
        "            }}c.restore();y+=rowH;",
        "            lane(\"Deck \"+d+\" state\",y,rowH,col);clipRow(y,rowH);",
        "            if(t){const states=t.states.filter(st=>st.path.startsWith(\"/Engine/Deck\"+(i+1)+\"/\"));",
        "                if(states.some(st=>st.data.dense))text(\"Dense state lane — zoom in\",left+5,y+rowH/2);",
        "                for(const st of states){if(st.data.dense)continue;const name=st.path.split(\"/\").pop();",
        "                    const band=name===\"Play\"?0:name===\"PlayState\"?1:2;",
        "                    for(const p of st.data.points){if(p.bootstrap)continue;const xx=x(Number(p.timeNs)/1e9);",
        "                        const yy=y+2+band*(rowH-4)/3;",
        "                        line(xx,yy,xx,yy+Math.max(2,(rowH-4)/3),\"#b0d4b1\");",
        "                        actionHit(p,xx,y,name+\": \"+(p.scalarAvailable?String(p.value):\"unavailable\"));",
        "                    }",
        "                }",
        "            }c.restore();y+=rowH;",
        "        }",
        "        c.save();c.beginPath();c.rect(left,top,plot,height);c.clip();",
        "        for(let i=0;i<=8;i++){const xx=left+plot*i/8;line(xx,top,xx,bottom,\"#26384e\");}",
        "        if(alignMarker){const xx=x(alignMarker.audio+offset);line(xx,top,xx,top+waveH,\"#f8a5d4\");}",
        "        if(Number.isFinite(cursor))line(x(cursor),top,x(cursor),bottom,\"#f4d58a\");",
        "        c.restore();",
        "        visualStatus.textContent=visualError||(!data?\"Loading visible timeline…\":s.wavFilename+\" · \"+(a? (a.framesPerBin/s.sampleRate*1000).toFixed(2)+\" ms/bin\":\"no WAV in view\")+\" · faint marks: BeatInfo packets; tall marks: observed integer crossings (not exact beat times) · motion: green forward, amber reverse, gray stationary; blank unknown · state markers: recorded scalar changes\");",
        "    }",
        "    function updateVisualControls(){",
        "        if(visualToken!==activeToken){resetVisual(activeToken);if(manualPanel.matches(\":popover-open\"))manualPanel.hidePopover();}",
        "        visualPlay.disabled=playButton.disabled;visualPlay.textContent=currentStatus?.playbackState===\"playing\"?\"Pause\":\"Play\";",
        "        visualRestart.disabled=restartButton.disabled;visualAudio.disabled=syncAudioButton.disabled;visualAudio.textContent=syncAudioButton.textContent;",
        "        visualReadout.textContent=(currentStatus?.snapshot?.elapsedSeconds??0).toFixed(3)+\" s\";",
        "        updateAlignControls();",
        "        visualCloseButton.disabled=manualCancel.disabled;syncVisualScrollbar();",
        "        const cursor=visualCursor(),duration=visualSummary?Number(visualSummary.telemetryDurationNs)/1e9:null;",
        "        for(const {control,delta} of playheadButtons)control.disabled=!playheadReady()||cursor===null||duration===null||(delta<0?cursor<=0:cursor>=duration);",
        "        if(manualPanel.matches(\":popover-open\")){followVisualCursor();void refreshVisual();drawVisual();}",
        "    }",
        "    manualPanel.addEventListener(\"toggle\",e=>{if(e.newState===\"open\"){if(visualToken!==activeToken)resetVisual(activeToken);visualError=\"\";void refreshVisual();}else{clearAlignGesture();alignMarker=null;alignMode=\"seek\";alignNotice=\"\";visualScrollHeldAt=null;visualScrollPointer=null;}});",
        "    visualCanvas.addEventListener(\"pointerdown\",e=>{",
        "        if(alignMode!==\"drag\"||!alignReady()||e.button!==0||visualBusy||!visualViewportReady()||!visualData?.audio||alignGesture)return;",
        "        const p=alignCoords(e), audio=p.time-visualOffset();",
        "        if(!p.inPlot||!p.inWave||audio<0||audio>=visualSummary.sampleFrames/visualSummary.sampleRate)return;",
        "        alignNotice=\"\";alignGesture={id:e.pointerId,identity:alignIdentity(),x:e.clientX,scale:visualSpan/p.plot,base:visualOffset(),offset:visualOffset()};",
        "        visualCanvas.setPointerCapture(e.pointerId);e.preventDefault();updateAlignControls();drawVisual();",
        "    });",
        "    visualCanvas.addEventListener(\"pointermove\",e=>{const g=alignGesture;if(!g||g.id!==e.pointerId)return;g.offset=g.base+(e.clientX-g.x)*g.scale;updateAlignControls();drawVisual();});",
        "    visualCanvas.addEventListener(\"pointerup\",e=>{const g=alignGesture;if(!g||g.id!==e.pointerId)return;const moved=Math.abs(e.clientX-g.x)>=2;const offset=g.base+(e.clientX-g.x)*g.scale;clearAlignGesture();if(moved)alignCommit(offset,g.identity);updateAlignControls();drawVisual();});",
        "    for(const event of [\"pointercancel\",\"lostpointercapture\"])visualCanvas.addEventListener(event,e=>{if(alignGesture?.id===e.pointerId){clearAlignGesture();updateAlignControls();drawVisual();}});",
        "    visualCanvas.addEventListener(\"click\",e=>{",
        "        if(!visualViewportReady()||busy||scrubbing)return;const p=alignCoords(e),d=Number(visualSummary.telemetryDurationNs)/1e9;",
        "        if(!p.inPlot)return;",
        "        if(alignMode===\"seek\"){if(p.time>=0&&p.time<=d)void apply(\"/api/replay/seek\",{seconds:p.time});return;}",
        "        if(alignMode!==\"points\"||!alignReady()||visualBusy)return;",
        "        if(p.inWave){const native=p.time-visualOffset();if(native>=0&&native<visualSummary.sampleFrames/visualSummary.sampleRate){alignMarker={audio:native,identity:alignIdentity()};alignNotice=\"\";visualDrawKey=\"\";updateAlignControls();drawVisual();}return;}",
        "        if(!p.inTelemetry||!alignMarker||p.time<0||p.time>d)return;",
        "        // A unique nearby derived transition is an exact recorded alignment target.",
        "        // Else retain the existing arbitrary-coordinate matching behavior.",
        "        const targets=visualHits.filter(h=>h.motionTimeNs!=null&&Math.abs(h.x-p.x)<=5&&p.y>=h.y&&p.y<h.y+h.h);",
        "        if(targets.length>1){alignNotice=\"Multiple transport markers — zoom in before matching.\";updateAlignControls();return;}",
        "        const targetTime=targets.length===1?Number(targets[0].motionTimeNs)/1e9:p.time;",
        "        const marker=alignMarker;alignCommit(targetTime-marker.audio,marker.identity);updateAlignControls();drawVisual();",
        "    });",
        "    visualCanvas.addEventListener(\"mousemove\",e=>{if(!visualViewportReady()){visualCanvas.title=\"\";return;}const r=visualCanvas.getBoundingClientRect(),xx=e.clientX-r.left,yy=e.clientY-r.top;",
        "        const hits=visualHits.filter(p=>Math.abs(p.x-xx)<=5&&yy>=p.y&&yy<p.y+p.h);",
        "        const labels=hits.slice(0,12).map(p=>p.label);if(hits.length>12)labels.push(\"… \"+(hits.length-12)+\" more; zoom in\");",
        "        visualCanvas.title=labels.join(\"\\n\");});",
        "    visualCanvas.addEventListener(\"mouseleave\",()=>{visualCanvas.title=\"\";});",
        "    new ResizeObserver(()=>{if(manualPanel.matches(\":popover-open\")){visualDrawKey=\"\";drawVisual();void refreshVisual();}}).observe(visualCanvas);"
    ].join("\n");
    replace('    function controls() {', panel + '\n    function controls() {');
    replace('        updateManualControls();\n        updateSyncAudio();', '        updateManualControls();\n        updateSyncAudio();\n        updateVisualControls();');
    new Script(result, { filename: 's3-dashboard-offline-replay.js' });
    return result;
}

function browserFiles(): { html: string; dashboardJs: string; replayJs: string } {
    const original = fs.readFileSync(path.join(SCRIPT_ROOT, 's3-dashboard.html'), 'utf8');
    // Keep the shared live asset unchanged. Reset offline pad state on a
    // segment/seek epoch without changing the composite playback token.
    const dashboardJs = fs.readFileSync(path.join(SCRIPT_ROOT, 's3-dashboard.js'), 'utf8').replace(
        'padView.latestSessionToken =\n                    state.sessionToken;',
        'padView.latestSessionToken = state.segmentEpoch == null ? state.sessionToken : String(state.sessionToken)+":"+state.segmentEpoch;');
    const replayJs = versionedReplayBrowser(visualCalibrationBrowser(manualPreviewBrowser(compactOfflineBrowser(calibrationBrowser(transportBrowser(companionBrowser(fs.readFileSync(
        path.join(SCRIPT_ROOT, 's3-dashboard-offline-replay.js'), 'utf8'))))))));
    assert.ok(original.includes('</header>') && original.includes('</body>'));
    assert.ok(original.includes('src="/s3-dashboard.js"'));
    const toolbar = `
        <section id="s3-offline-toolbar" aria-label="Offline recording controls"></section>`;
    // F9C8D3C: keep calibration/audio in the header and let deck content
    // establish the minimum row height. Higher specificity wins over the
    // late-injected legacy offline desktop layout, without touching live UI.
    const audioHost = '<div id="s3-offline-audio-host"></div>';
    const style = `<style>
        #s3-offline-audio-host { min-width:0; display:flex; }
        #s3-offline-audio-panel { display:flex;flex-wrap:wrap;align-items:center;
            gap:4px 5px;min-width:0;width:100%;align-content:center;padding:7px 9px;background:#121c2b;
            border:1px solid #2a3a50;border-radius:12px; }
        #s3-offline-audio-panel strong { flex:1 0 100%;font-size:12px;color:#eaf0fa; }
        #s3-offline-audio-panel button { font:inherit;font-size:11px;color:#eaf0fa;
            background:#1c2c43;border:1px solid #42536d;border-radius:6px;
            padding:4px 6px;cursor:pointer;max-width:100%; }
        #s3-offline-audio-panel button:disabled { opacity:.45;cursor:not-allowed; }
        #s3-offline-audio-panel .offline-caption { font-size:11px;line-height:1.35;
            color:#9daec3;min-width:0;overflow-wrap:anywhere; }
        #s3-offline-audio-panel .offline-calibration-caption { flex:1 0 100%; }
        #s3-offline-audio-panel .offline-sync-row { display:flex;flex-wrap:wrap;
            align-items:center;gap:5px 7px;flex:1 0 100%;min-width:0; }
        #s3-offline-audio-panel .offline-sync-row { flex-wrap:nowrap; }
        #s3-offline-audio-panel .offline-sync-info-button { display:grid;place-items:center;
            flex:0 0 22px;width:22px;height:22px;padding:0;border-radius:50%;
            font:700 12px/1 system-ui; }
        #s3-offline-audio-panel .offline-sync-info-button.offline-diagnostics-error {
            color:#ffb2a4;border-color:#eb765f; }
        #s3-offline-audio-panel .offline-sync-caption { font-variant-numeric:tabular-nums; }
        #s3-offline-audio-panel .offline-calibration-details { order:2;flex:1 0 100%;
            min-width:0;font-size:11px;color:#9daec3; }
        #s3-offline-audio-panel .offline-calibration-details[hidden] { display:none; }
        #s3-offline-audio-panel summary { cursor:pointer; }
        #s3-offline-audio-panel .offline-calibration-evidence { white-space:pre-wrap;
            overflow-wrap:anywhere;color:#c5d5e8;font-size:11px;max-height:180px;
            overflow:auto;margin:6px 0 0; }
        #s3-offline-manual { font-size:12px; }
        #s3-offline-manual input { display:block; width:100%; min-width:0; margin-top:4px;
            background:#0d1522;color:#eaf0fa;border:1px solid #42536d;border-radius:6px;padding:6px 8px;
            font:inherit;font-variant-numeric:tabular-nums; }
        #s3-offline-manual .offline-manual-actions { display:flex;gap:6px;flex-wrap:wrap; }
        #s3-offline-manual .offline-manual-status { color:#ffd28d; font-variant-numeric:tabular-nums; }
        #s3-offline-toolbar { display:flex;flex-wrap:wrap;align-items:center;gap:10px;
            background:#121c2b;border:1px solid #2a3a50;border-radius:12px;padding:8px 12px; }
        #s3-offline-load-host { display:flex;align-items:center;gap:7px;margin-top:10px;min-width:0; }
        #s3-offline-load-host select { flex:1;min-width:0;width:0; }
        #s3-offline-load-host button { flex:none;white-space:nowrap; }
        #s3-offline-toolbar select, #s3-offline-toolbar button,
        #s3-offline-load-host select, #s3-offline-load-host button,
        #s3-offline-toolbar input { font:inherit;color:#eaf0fa; }
        #s3-offline-toolbar select, #s3-offline-toolbar button,
        #s3-offline-load-host select, #s3-offline-load-host button { border:1px solid #42536d;
            border-radius:7px;background:#1c2c43;padding:7px 10px; }
        #s3-offline-toolbar button:disabled, #s3-offline-load-host button:disabled { opacity:.45;cursor:not-allowed; }
        #s3-offline-toolbar input[type=range] { flex:1;min-width:85px;appearance:none;
            height:24px;box-sizing:border-box;margin:0;padding:0;border:0;background:transparent;
            direction:ltr;touch-action:none;cursor:pointer; }
        #s3-offline-toolbar input[type=range]:disabled { opacity:.45;cursor:not-allowed; }
        #s3-offline-toolbar input[type=range]:focus-visible { outline:2px solid #9ecbff;outline-offset:2px;border-radius:4px; }
        #s3-offline-toolbar input[type=range]::-webkit-slider-runnable-track { height:6px;border-radius:3px;
            background:linear-gradient(to right,#a2c8fa 0 var(--s3-replay-fill,0%),#3b4b60 var(--s3-replay-fill,0%) 100%); }
        #s3-offline-toolbar input[type=range]::-webkit-slider-thumb { appearance:none;width:16px;height:16px;
            box-sizing:border-box;margin-top:-5px;border:1px solid #759ac8;border-radius:50%;background:#a2c8fa; }
        #s3-offline-toolbar .offline-playback-time { font-variant-numeric:tabular-nums;white-space:nowrap;font-size:13px; }
        #s3-recording-end-notice { display:flex;align-items:center;justify-content:flex-end;gap:7px;
            margin-top:8px;color:#d5a36c;font-size:12px;line-height:1.3; }
        #s3-recording-end-notice [hidden] { display:none !important; }
        #s3-recording-repair-button { display:inline-flex;align-items:center;justify-content:center;gap:6px;flex:none;
            min-width:28px;height:28px;padding:4px 9px;border:1px solid #42536d;border-radius:5px;
            background:#1c2c43;color:#eaf0fa;font:inherit;cursor:pointer; }
        #s3-recording-repair-button.repair-warning { width:28px;padding:4px;border-color:#a67b52;background:#302921;color:#d5a36c; }
        #s3-recording-repair-button:disabled { opacity:.55;cursor:not-allowed; }
        #s3-track-recovery-button { display:flex;align-items:center;justify-content:flex-end;gap:7px;
            width:100%;min-width:0;margin-top:6px;padding:0;border:0;background:transparent;
            color:#86d2b8;font:inherit;font-size:12px;line-height:1.3;text-align:right;cursor:pointer; }
        #s3-track-recovery-button .recovery-label { min-width:0;overflow-wrap:anywhere; }
        #s3-track-recovery-button .recovery-icon { display:inline-flex;align-items:center;justify-content:center;flex:none;
            box-sizing:border-box;width:28px;height:28px;padding:4px;border:1px solid #487a68;border-radius:5px;
            background:#20352f;color:inherit; }
        #s3-track-recovery-button.repair-warning { color:#d5a36c; }
        #s3-track-recovery-button.repair-warning .recovery-icon { border-color:#a67b52;background:#302921; }
        #s3-track-recovery-button:focus-visible { outline:2px solid #9ecbff;outline-offset:2px;border-radius:5px; }
        #s3-track-recovery-button[hidden] { display:none !important; }
        #s3-track-recovery-button:disabled { opacity:.55;cursor:not-allowed; }
        #s3-offline-toolbar .offline-icon-button { display:inline-grid;place-items:center;
            flex:0 0 32px;width:32px;height:32px;padding:5px;cursor:pointer; }
        #s3-offline-toolbar .offline-diagnostics-error { color:#ffb2a4;border-color:#eb765f; }
        .offline-diagnostic-popover { position:fixed;inset:auto;margin:0;box-sizing:border-box;
            padding:12px;overflow:auto;color:#d7e5f7;background:#162335;
            border:1px solid #42536d;border-radius:10px;box-shadow:0 8px 24px #0008;
            font-size:12px;line-height:1.45;overflow-wrap:anywhere; }
        .offline-diagnostic-popover:popover-open { display:grid;gap:8px; }
        .offline-diagnostic-popover > strong { color:#f0f6ff; }
        .offline-diagnostic-popover [hidden] { display:none !important; }
        .offline-diagnostic-popover .offline-recorded-album { white-space:normal; }
        .offline-diagnostic-popover a { color:#9ecbff; }
        .deck .offline-deck-status-group { display:flex;align-items:center;gap:7px; }
        .deck .offline-info-button { display:grid;place-items:center;width:20px;height:20px;
            border:1px solid #53708e;border-radius:50%;background:transparent;color:#b2c9e4;
            font:700 12px/1 system-ui;cursor:pointer;padding:0; }
        .deck .offline-info-button:hover,.deck .offline-info-button:focus-visible { background:#243c54; }
        main.shell > .grid > .deck .metrics { grid-template-columns:repeat(2,minmax(0,1fr)); }
        #s3-offline-toolbar .offline-caption {font-size:12px;color:#9daec3;}
        .offline-deck-meta {color:#9dafc4;font-size:11px;line-height:1.5;
            border-top:1px solid #29374b;margin-top:8px;padding-top:6px;overflow-wrap:anywhere;}
        @media(min-width:761px) {
            main.shell { height:auto;min-height:100dvh;gap:8px;
                padding-top:10px;padding-bottom:10px;
                grid-template-rows:auto auto minmax(min-content,1fr) auto; }
            main.shell > header { display:grid;align-items:stretch;
                grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:7px 10px; }
            main.shell > header > div:first-child { min-width:0;grid-column:1 / -1;grid-row:1; }
            main.shell > header > .source-box { grid-column:2;grid-row:2;min-width:0;
                display:flex;flex-direction:column;justify-content:center;padding:7px 10px; }
            #s3-offline-audio-host { grid-column:1;grid-row:2; }
            main.shell > .grid { min-height:min-content;gap:9px;
                grid-template-rows:repeat(2,minmax(min-content,1fr)); }
            main.shell > .grid > .deck { min-height:min-content;padding-top:8px;padding-bottom:8px;
                display:flex;flex-direction:column; }
            main.shell > .grid > .deck > :not(.offline-recorded-media) { flex-shrink:0; }
            main.shell > .grid > .deck .deck-head { margin-bottom:5px; }
            main.shell > .grid > .deck .metrics { padding-top:5px; }
            main.shell > .grid > .deck .pad-section { margin-top:5px;padding-top:5px; }
            /* The track block absorbs spare height; the timeline and controls retain
               their intrinsic heights. Size containment prevents the artwork from
               increasing the deck minimum height as it grows. */
            main.shell > .grid > .deck .offline-recorded-media {
                margin-top:6px;padding-top:6px;gap:clamp(9px,1.2vw,16px);
                flex:1 1 54px;min-height:54px;container-type:size;
            }
            main.shell > .grid > .deck .offline-recorded-cover {
                flex:0 0 auto;width:48px;height:48px;
                width:clamp(48px,min(100cqh,30cqw),160px);
                height:clamp(48px,min(100cqh,30cqw),160px);
            }
            main.shell > .grid > .deck .offline-recorded-title {
                font-size:clamp(15px,19cqh,28px);
            }
            main.shell > .grid > .deck .offline-recorded-artist {
                font-size:clamp(13px,13cqh,21px);
            }
            main.shell > .grid > .deck .offline-recorded-label {
                font-size:clamp(10px,8cqh,12px);
            }
            main.shell > .grid > .deck .offline-saved-timeline { margin-top:6px;padding-top:6px; }
            main.shell > .grid > .deck .offline-timeline-bar { height:25px; }
            main.shell > footer { min-height:60px; }
        }
        @media(min-width:1000px) {
            main.shell > header { grid-template-columns:minmax(0,1.3fr) repeat(2,minmax(0,1fr)); }
            main.shell > header > div:first-child { grid-column:1;grid-row:1;align-self:center; }
            main.shell > header > .source-box { grid-column:3;grid-row:1; }
            #s3-offline-audio-host { grid-column:2;grid-row:1; }
            main.shell > header h1 { font-size:clamp(24px,2.8vw,36px); }
            main.shell > header .subtitle { font-size:12px; }
        }
        @media(max-width:760px) {
            #s3-offline-load-host { flex-wrap:wrap; }
            #s3-offline-load-host select { flex:1 1 180px; }
        }
    </style>`;
    const html = original
        .replace('<title>CuePoint — Recording Studio</title>', '<title>CuePoint — Offline Replay</title>')
        .replace('<h1>Recording Studio</h1>', '<h1>Offline Replay</h1><div id="s3-offline-load-host" aria-label="Recording selection"></div>')
        .replace('</head>', `${style}</head>`)
        .replace('<div class="source-box">', `${audioHost}<div class="source-box">`)
        .replace('</header>', `</header>${toolbar}`)
        .replace('</body>', '<script src="/s3-dashboard-offline-replay.js" defer></script></body>');
    assert.ok(html.includes('s3-dashboard-offline-replay.js'));
    assert.ok(html.includes('id="s3-offline-audio-host"') &&
        replayJs.includes('audioHost.append(calibrationPanel)'), 'F9C8D3C audio header host missing');
    assert.ok(replayJs.includes('offlineDeckInfo(card, panel)') &&
        replayJs.includes('offlinePopover(replayInfoButton, replayInfo') &&
        replayJs.includes('offlineIcon(playButton, playing ?') &&
        replayJs.includes('offlinePopover(syncInfoButton, syncInfoPanel'), 'F9C8D3C compact controls missing');
    assert.ok(replayJs.includes('/api/replay/load'));
    assert.ok(dashboardJs.includes('"/api/state"'));
    return { html, dashboardJs, replayJs };
}

function secondsToNs(seconds: unknown, durationNs: bigint): bigint {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
        throw new Error('Seek time must be a nonnegative finite number.');
    }
    // The browser sends the exact displayed duration as a double at the end.
    const ns = seconds === Number(durationNs) / 1e9 ? durationNs :
        BigInt(Math.round(seconds * 1e9));
    if (ns > durationNs) throw new Error('Seek exceeds recording duration.');
    return ns;
}

const TRANSPORT_PATHS = new Set([
    '/api/replay/seek', '/api/replay/play', '/api/replay/pause',
    '/api/replay/restart', '/api/replay/speed', '/api/replay/nudge'
]);

function applyTransportCommand(transport: StageS3OfflineReplayTransport,
    pathname: string, body: Record<string, unknown>, sessionToken: number): void {
    if (body.sessionToken !== sessionToken) throw new Error('Stale replay session.');
    switch (pathname) {
        case '/api/replay/seek':
            transport.seek(secondsToNs(body.seconds, transport.snapshot().durationNs));
            return;
        case '/api/replay/nudge': {
            const delta = body.deltaMs;
            if (typeof delta !== 'number' || !Number.isSafeInteger(delta) ||
                delta === 0 || Math.abs(delta) > 1000) throw new Error('Invalid playhead nudge.');
            // Relative to the authoritative transport clock, never the last
            // browser poll. Preserve normal seek playback/end behavior.
            const current = transport.tick();
            const desired = current.elapsedNs + BigInt(delta) * 1_000_000n;
            transport.seek(desired < 0n ? 0n : desired > current.durationNs ? current.durationNs : desired);
            return;
        }
        case '/api/replay/play': transport.play(); return;
        case '/api/replay/pause': transport.pause(); return;
        case '/api/replay/restart': transport.restart(); return;
        case '/api/replay/speed': {
            const speed = body.speed;
            if (speed !== 0.25 && speed !== 0.5 && speed !== 1 && speed !== 2 && speed !== 4) {
                throw new Error('Unsupported replay speed.');
            }
            transport.setSpeed(speed as S3ReplaySpeed);
            return;
        }
        default: throw new Error('Unknown replay command.');
    }
}

// Invalid input must not unload a healthy replay. A failed indexed disk
// batch, however, invalidates the reducer and must revoke the whole session.
function applyDashboardTransportCommand(replay: {snapshot:()=>unknown},
    transport: StageS3OfflineReplayTransport, pathname: string,
    body: Record<string, unknown>, sessionToken: number,
    invalidate: (error: unknown) => void): void {
    try { applyTransportCommand(transport, pathname, body, sessionToken); }
    catch (error) {
        try { replay.snapshot(); }
        catch { invalidate(error); }
        throw error;
    }
}

async function bodyJson(request: http.IncomingMessage): Promise<Record<string, unknown>> {
    const contentType = String(request.headers['content-type'] ?? '');
    if (!contentType.startsWith('application/json')) {
        throw new Error('JSON request required.');
    }
    let size = 0;
    const pieces: Buffer[] = [];
    for await (const chunk of request) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
        size += buffer.length;
        if (size > MAX_BODY_BYTES) throw new Error('Request too large.');
        pieces.push(buffer);
    }
    const obj = JSON.parse(Buffer.concat(pieces).toString('utf8')) as unknown;
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
        throw new Error('JSON object required.');
    }
    return obj as Record<string, unknown>;
}

function offlineTests(): void {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 's3-f9c5a2-'));
    try {
        const token = FIXTURE_DEVICE;
        const file = 'StageS3-2002-01-23T17-43-13-740Z-a1b2c3.jsonl';
        const events = [
            { kind: 'recordingStarted', generation: 1, localElapsedNs: '0' },
            { kind: 'connected', generation: 1, localElapsedNs: '100', deviceToken: token },
            {
                kind: 'trackLoaded', generation: 1, localElapsedNs: '200',
                deck: '1A', title: 'Fixture', artist: 'Test', networkPath: 'net://fixture'
            },
            {
                kind: 'beatInfo', generation: 1, localElapsedNs: '50000000',
                deviceToken: token, deck: 'A', beat: 10, bpm: 128,
                samplesRaw: 44100, verifiedLive: true
            },
            { kind: 'finished', generation: 1, localElapsedNs: '1000000000' }
        ];
        fs.writeFileSync(path.join(folder, file), events.map(e => JSON.stringify(e)).join('\n') + '\n');
        assert.equal(listRecordings(folder).length, 1);
        assert.equal(resolveRecording(folder, file), path.join(folder, file));
        assert.throws(() => resolveRecording(folder, '../etc/passwd'));
        assert.throws(() => resolveRecording(folder, 'StageS3-missing.jsonl'));
        console.log('Local recording-only file admission: PASS');
        // A folder with an exact matching telemetry basename is admitted.
        const groupedName = 'StageS3-2002-01-24T05-17-24-177Z-742a77';
        const grouped = path.join(folder, groupedName);
        fs.mkdirSync(grouped);
        const groupedFile = path.join(grouped, groupedName + '.jsonl');
        assert.equal(listRecordings(folder).length, 1); // no telemetry yet
        fs.copyFileSync(path.join(folder, file), groupedFile);
        fs.writeFileSync(path.join(grouped, 'original recording.wav'), 'fixture');
        assert.equal(listRecordings(folder).length, 2);
        assert.equal(resolveRecording(folder, groupedName + '.jsonl'), groupedFile);
        assert.ok(isGroupedRecording(folder, groupedFile));
        assert.equal(isGroupedRecording(folder, path.join(folder, file)), false);
        assert.equal(new StageS3OfflineRecordingReplay(groupedFile, true, 'indexed').durationNs, 1_000_000_000n);
        assert.throws(() => resolveRecording(folder, groupedName + '/' + groupedName + '.jsonl'));
        fs.copyFileSync(groupedFile, path.join(folder, groupedName + '.jsonl'));
        assert.equal(listRecordings(folder).length, 1);
        assert.throws(() => resolveRecording(folder, groupedName + '.jsonl'));
        fs.unlinkSync(path.join(folder, groupedName + '.jsonl'));
        assert.equal(listRecordings(folder).length, 2);
        console.log('F9C8B1 grouped and legacy recording discovery, duplicate and path refusal: PASS');
        // Discovery checks the size and identity, not the JSONL payload.
        // Extend a temporary fixture, without allocating its bytes in RAM.
        const largeName = 'StageS3-2002-01-25T00-00-00-000Z-aabbcc';
        const largeDir = path.join(folder, largeName);
        const largeFile = path.join(largeDir, largeName + '.jsonl');
        const formerLimit = 256 * 1024 * 1024;
        fs.mkdirSync(largeDir);
        fs.writeFileSync(largeFile, 'fixture');
        try {
            fs.truncateSync(largeFile, formerLimit + 1);
            assert.deepEqual(listRecordings(folder).find(e => e.name === largeName + '.jsonl'),
                { name: largeName + '.jsonl', bytes: formerLimit + 1 });
            assert.equal(resolveRecording(folder, largeName + '.jsonl'), largeFile);
            const duplicate = path.join(folder, largeName + '.jsonl');
            fs.writeFileSync(duplicate, 'fixture');
            assert.throws(() => resolveRecording(folder, largeName + '.jsonl'));
            fs.unlinkSync(duplicate);
            fs.truncateSync(largeFile, 0);
            assert.throws(() => resolveRecording(folder, largeName + '.jsonl'));
        } finally { fs.rmSync(largeDir, { recursive: true, force: true }); }
        assert.equal(listRecordings(folder).length, 2);
        console.log('R4B3 large recording discovery, duplicate and empty refusal: PASS (hardware NONE)');
        const replay = new StageS3OfflineRecordingReplay(resolveRecording(folder, file), true, 'indexed');
        replay.seekTo(100_000_000n);
        const dashboard = mapDashboard(replay.snapshot(), 3);
        assert.equal(dashboard.mode, 'replay');
        assert.equal(dashboard.sourceStatus, 'ready');
        assert.equal(dashboard.decks[0].clockStatus, 'fresh');
        assert.equal(dashboard.decks[0].beat, 10);
        assert.equal(dashboard.decks[0].trackKey, 'net://fixture');
        assert.equal(dashboard.decks[0].positionSeconds, null);
        assert.equal(dashboard.decks[0].sourcePositionPreview, null);
        assert.equal(dashboard.decks[0].localMetadata, null);
        assert.equal(dashboard.decks[0].padBanks, null);
        const provisional: S3OfflineLocalDisplay = {
            provenance: 'LOCAL_BACKUP_ONLY',
            associationBasis: 'unique_local_backup_identity',
            recordedTrackKey: 'net://fixture', title: 'Fixture', artist: 'Test',
            album: null, artworkUrl: null, padBanks: null
        };
        const matched: MetadataLookup = {
            deviceToken: token,
            lookup: key => key === 'net://fixture' ? provisional : null,
            previewSourcePosition: (key, samples, beatStatus) =>
                key === 'net://fixture' && samples === 44100 &&
                    beatStatus === 'fresh_verified'
                    ? {
                        estimatedSeconds: 1, localSampleRateHz: 44100,
                        provenance: 'LOCAL_BACKUP_ONLY'
                    }
                    : null
        };
        const enriched = mapDashboard(replay.snapshot(), 3, matched);
        assert.equal(enriched.decks[0].localMetadata?.provenance,
            'LOCAL_BACKUP_ONLY');
        assert.equal(enriched.decks[0].positionSeconds, null);
        assert.deepEqual(enriched.decks[0].sourcePositionPreview, {
            estimatedSeconds: 1, localSampleRateHz: 44100,
            provenance: 'LOCAL_BACKUP_ONLY'
        });
        assert.equal(enriched.decks[1].sourcePositionPreview, null);
        const current = replay.snapshot();
        const recovered={...current,decks:current.decks.map(d=>d.deck==='A'?{...d,trackProvenance:'track_recovery_display_only'}:d)};
        assert.equal(mapDashboard(recovered,3,matched).decks[0].sourcePositionPreview,null);
        assert.equal(mapDashboard(recovered,3,matched).decks[0].localMetadata?.provenance,'LOCAL_BACKUP_ONLY');
        const associated={...recovered,decks:recovered.decks.map(d=>d.deck==='A'?{...d,recoveredTimingAssociated:true}:d)};
        const estimate=mapDashboard(associated,3,matched).decks[0];
        assert.deepEqual(estimate.sourcePositionPreview,enriched.decks[0].sourcePositionPreview);
        assert.equal(estimate.positionSeconds,null);assert.equal(estimate.padEvent,null);
        assert.equal(mapDashboard({...associated,deviceToken:'foreign'},3,matched).decks[0].sourcePositionPreview,null);
        assert.equal(mapDashboard({...associated,decks:associated.decks.map(d=>({...d,beatStatus:'stale' as const}))},3,matched).decks[0].sourcePositionPreview,null);
        assert.equal(mapDashboard({ ...current, deviceToken: 'foreign' }, 3,
            matched).decks[0].sourcePositionPreview, null);
        const mismatched: MetadataLookup = {
            ...matched, lookup: () => ({ ...provisional, title: 'Different track' })
        };
        assert.equal(mapDashboard(associated,3,mismatched).decks[0].sourcePositionPreview,null);
        assert.equal(mapDashboard(current, 3, mismatched)
            .decks[0].sourcePositionPreview, null);
        replay.seekTo(1_000_000_000n);
        assert.equal(mapDashboard(replay.snapshot(), 3, matched)
            .decks[0].sourcePositionPreview, null);
        replay.seekTo(100_000_000n);
        assert.equal(mapDashboard(replay.snapshot(), 3, matched)
            .decks[0].sourcePositionPreview?.estimatedSeconds, 1);
        console.log('F9C5A4B2A separate provisional source-position mapping: PASS');
        assert.equal(enriched.decks[0].padEvent, null);
        assert.equal(enriched.decks[1].localMetadata, null);
        assert.equal(ART_URL.test('/api/replay/artwork/' + 'A'.repeat(27) + '.jpg'), true);
        assert.equal(ART_URL.test('/api/replay/artwork/../other.jpg'), false);
        console.log('F9C5A3B2B1 local-only mapping and bounded artwork route: PASS');
        assert.equal(dashboard.crossfaderPosition, null);
        replay.seekTo(0n);
        assert.equal(replay.snapshot().decks[0].trackKey, null);
        assert.equal(mapDashboard(replay.snapshot(), 3, matched)
            .decks[0].sourcePositionPreview, null);
        console.log('Four-deck display mapping and backward seek: PASS');
        assert.equal(secondsToNs(0.25, replay.durationNs), 250_000_000n);
        assert.throws(() => secondsToNs(-1, replay.durationNs));
        assert.throws(() => secondsToNs(2, replay.durationNs));
        assert.throws(() => secondsToNs(NaN, replay.durationNs));
        console.log('Bounded manual seek admission: PASS');
        const guarded = new StageS3OfflineRecordingReplay(groupedFile, true, 'indexed');
        const guardedTransport = new StageS3OfflineReplayTransport(guarded, () => 0n);
        let invalidations = 0;
        const guardedCommand = (route: string, body: Record<string, unknown>): void =>
            applyDashboardTransportCommand(guarded, guardedTransport, '/api/replay/' + route,
                body, 7, () => { invalidations++; });
        guardedCommand('seek', { sessionToken: 7, seconds: 0.1 });
        const admitted = guarded.snapshot();
        assert.throws(() => guardedCommand('speed', { sessionToken: 7, speed: 3 }), /Unsupported/);
        assert.throws(() => guardedCommand('seek', { sessionToken: 6, seconds: 0 }), /Stale/);
        assert.equal(invalidations, 0);
        assert.deepEqual(guarded.snapshot(), admitted);
        // Change only the disposable test fixture, never a user's recording.
        fs.appendFileSync(groupedFile, '\n');
        assert.throws(() => guardedCommand('seek', { sessionToken: 7, seconds: 0.2 }), /changed/);
        assert.equal(invalidations, 1);
        assert.throws(() => guarded.snapshot(), /invalidated/);
        assert.equal(new StageS3OfflineRecordingReplay(groupedFile, true, 'indexed').eventCount, events.length);
        console.log('R3F indexed dashboard command refusal, stale recording invalidation and reload: PASS (hardware NONE)');
        console.log('F9C5A2 offline dashboard foundation: PASS (hardware NONE)');
    } finally {
        fs.rmSync(folder, { recursive: true, force: true });
    }
}

function recordedCompanionTests(): void {
    const legacyContext = fixtureLegacyContext(), PINNED_DEVICE = legacyContext.identity.deviceToken;
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 's3-f9c6b4c2-'));
    const file = 'StageS3-2001-02-03T02-03-04-005Z-ab0010.jsonl';
    const session = path.join(folder, file.slice(0, -6));
    fs.mkdirSync(session);
    const full = path.join(session, file);
    const metadataName = file.replace(/\.jsonl$/, '.metadata.json');
    const root = legacyContext.root;
    type Track = S3RecordingMetadataCompanion['tracks'][number];
    const a: Track = {
        sdTrackId: 1, networkPath: root + 'A.flac', title: 'A', artist: 'Fixture', album: 'Album',
        performanceStatus: 'unique', timingStatus: 'available', timingReason: null,
        timing: { sampleRate: 48000, sampleCount: 480000, durationSeconds: 10 },
        cues: {
            status: 'available', reason: null, markers: [{
                slot: 2, label: 'Drop', colorHex: '#abcdef', alpha: 255,
                startSamples: 48000, startSeconds: 1, endSamples: null, endSeconds: null
            }]
        },
        loops: { status: 'refused', reason: 'invalid_bank_structure_or_range', markers: null }
    };
    const b: Track = {
        ...a, sdTrackId: 2, networkPath: root + 'B.flac', title: 'B',
        cues: { status: 'available', reason: null, markers: [] },
        loops: { status: 'available', reason: null, markers: [] }
    };
    const companion: S3RecordingMetadataCompanion = {
        format: 'StageS3-recording-metadata', version: 1, provenance: 'SD_IMAGE_DISPLAY_ONLY',
        recordingFilename: file, sourceSessionToken: 2, imageSha256: 'a'.repeat(64), tracks: [a, b]
    };
    const event = (kind: string, ns: number, fields: Record<string, unknown> = {}): string =>
        JSON.stringify({ kind, generation: 1, localElapsedNs: String(ns), ...fields });
    try {
        const bytes = Buffer.from(JSON.stringify(companion) + '\n');
        fs.writeFileSync(path.join(session, metadataName), bytes);
        const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
        fs.writeFileSync(full, [
            event('recordingStarted', 0, { sourceSessionToken: 2, format: 'StageS1-compatible-telemetry' }),
            event('connected', 100, { deviceToken: PINNED_DEVICE, bootstrapSnapshot: true }),
            event('bootstrapSnapshot', 200, {
                sourceSessionToken: 2, sourceDeviceToken: PINNED_DEVICE,
                bootstrapSnapshot: true, schema: 'StageS3-F9C4A3-bootstrap-v1', recordingMetadata: {
                    status: 'saved', filename: metadataName, sha256, bytes: bytes.length, reason: null
                }
            }),
            event('trackLoaded', 300, { deck: '1A', networkPath: a.networkPath, title: a.title, artist: a.artist, bootstrapSnapshot: true }),
            event('beatInfo', 100_000_000, { deviceToken: PINNED_DEVICE, deck: 'A', beat: 1, bpm: 128, samplesRaw: 48000, verifiedLive: true }),
            event('trackLoaded', 1_000_000_000, { deck: '1A', networkPath: b.networkPath, title: b.title, artist: b.artist }),
            event('beatInfo', 1_100_000_000, { deviceToken: PINNED_DEVICE, deck: 'A', beat: 2, bpm: 128, samplesRaw: 96000, verifiedLive: true }),
            event('finished', 2_000_000_000)
        ].join('\n') + '\n');
        const name = 'A'.repeat(27) + '.jpg';
        const jpg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAEAAQDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwCnRRRXYch//9k=', 'base64');
        saveS3RecordingArtwork(session, {
            recordingFilename: file, sourceSessionToken: 2,
            imageSha256: companion.imageSha256, metadataSha256: sha256
        },
            [{ networkPath: a.networkPath, artworkName: name, bytes: jpg }], legacyContext);
        const player = new StageS3OfflineRecordingReplay(full, true, 'indexed');
        const catalog = new StageS3OfflineRecordingDisplayCatalog(full, true, legacyContext);
        assert.equal(allowLegacyBackup(catalog.summary), false);
        assert.equal(catalog.summary.metadataStatus, 'available');
        assert.equal(catalog.summary.savedArtworkTracks, 1);
        player.seekTo(100_000_000n);
        const unconfigured = new StageS3OfflineRecordingDisplayCatalog(full, true, {status:'missing',reason:'legacy_configuration_missing'});
        assert.equal(allowLegacyBackup(unconfigured.summary), false);
        const telemetryOnly = mapDashboard(player.snapshot(), 7, null, unconfigured).decks[0];
        assert.equal(telemetryOnly.recordedMetadata, null);
        assert.equal(telemetryOnly.trackKey, a.networkPath);
        const initial = mapDashboard(player.snapshot(), 7, null, catalog).decks[0];
        assert.equal(initial.recordedMetadata?.recordedTrackKey, a.networkPath);
        assert.equal(initial.localMetadata, null);
        assert.equal(initial.padBanks?.cue?.[1].label, 'Drop');
        assert.equal(initial.recordedMetadata?.padBanks.loopStatus, 'refused');
        assert.equal(initial.padBanks?.loop, null);
        assert.equal(initial.positionSeconds, null);
        assert.equal(initial.padEvent, null);
        assert.deepEqual(initial.sourcePositionPreview, { estimatedSeconds: 1, companionSampleRateHz: 48000, provenance: 'SD_IMAGE_DISPLAY_ONLY' });
        const url = `/api/replay/artwork/7/${name}`;
        assert.equal(initial.recordedMetadata?.artworkUrl, url);
        assert.deepEqual(replayArtwork(url, 7, catalog, null), { mimeType: 'image/jpeg', bytes: jpg });
        assert.equal(replayArtwork(url, 8, catalog, null), null);
        assert.equal(replayArtwork('/api/replay/artwork/' + name, 7, catalog, null), null);
        assert.equal(replayArtwork('/api/replay/artwork/7/../' + name, 7, catalog, null), null);
        player.seekTo(1_100_000_000n);
        const changed = mapDashboard(player.snapshot(), 7, null, catalog).decks[0];
        assert.equal(changed.recordedMetadata?.recordedTrackKey, b.networkPath);
        assert.equal(changed.recordedMetadata?.artworkUrl, null);
        assert.ok(changed.padBanks?.cue?.every(p => !p.saved));
        player.seekTo(100_000_000n);
        assert.deepEqual(mapDashboard(player.snapshot(), 7, null, catalog).decks[0], initial);
        player.seekTo(0n);
        assert.equal(mapDashboard(player.snapshot(), 7, null, catalog).decks[0].recordedMetadata, null);
        console.log('F9C6B4C2 recorded dashboard mapping, seek and artwork epoch: PASS');
        // Actual replay engine and companion projection under a deterministic host clock.
        let host = 100n;
        const transport = new StageS3OfflineReplayTransport(player, () => host);
        const control = (route: string, fields: Record<string, unknown> = {}): void =>
            applyTransportCommand(transport, '/api/replay/' + route, { sessionToken: 7, ...fields }, 7);
        control('play');
        host += 100_000_000n;
        transport.tick();
        assert.deepEqual(mapDashboard(player.snapshot(), 7, null, catalog).decks[0], initial);
        const beforePause = player.snapshot();
        control('pause');
        host += 5_000_000_000n;
        transport.tick();
        assert.deepEqual(player.snapshot(), beforePause);
        control('speed', { speed: 2 });
        control('play');
        host += 500_000_000n;
        transport.tick();
        assert.deepEqual(mapDashboard(player.snapshot(), 7, null, catalog).decks[0], changed);
        control('seek', { seconds: 0.1 });
        assert.equal(transport.snapshot().state, 'playing');
        assert.deepEqual(mapDashboard(player.snapshot(), 7, null, catalog).decks[0], initial);
        assert.throws(() => control('speed', { speed: 3 }));
        assert.throws(() => control('seek', { seconds: 0, sessionToken: 6 }));
        assert.equal(player.virtualTimeNs, 100_000_000n);
        host += 2_000_000_000n;
        transport.tick();
        assert.equal(transport.snapshot().state, 'ended');
        assert.equal(player.snapshot().recordingComplete, true);
        control('restart');
        assert.equal(transport.snapshot().state, 'paused');
        assert.equal(player.virtualTimeNs, 0n);
        assert.equal(mapDashboard(player.snapshot(), 7, null, catalog).decks[0].recordedMetadata, null);
        console.log('F9C7B real replay transport, metadata transitions, stale command and end handling: PASS');
        control('seek', { seconds: 0.1 });
        control('nudge', { deltaMs: 1 });
        assert.equal(transport.snapshot().elapsedNs, 101_000_000n);
        control('nudge', { deltaMs: -1 });
        assert.equal(transport.snapshot().elapsedNs, 100_000_000n);
        assert.equal(transport.snapshot().state, 'paused');
        for (const deltaMs of [0, 0.1, 1001, '1', null])
            assert.throws(() => control('nudge', { deltaMs }));
        assert.throws(() => control('nudge', { deltaMs: 1, sessionToken: 6 }));
        assert.equal(transport.snapshot().elapsedNs, 100_000_000n);
        control('nudge', { deltaMs: -1000 });
        assert.equal(transport.snapshot().elapsedNs, 0n);
        control('seek', { seconds: 1.99 });
        control('nudge', { deltaMs: 100 });
        assert.equal(transport.snapshot().elapsedNs, 2_000_000_000n);
        assert.equal(transport.snapshot().state, 'ended');
        control('nudge', { deltaMs: -100 });
        assert.equal(transport.snapshot().elapsedNs, 1_900_000_000n);
        assert.equal(transport.snapshot().state, 'paused');
        control('seek', { seconds: 0.1 });
        control('speed', { speed: 1 });
        control('play'); host += 50_000_000n;
        control('nudge', { deltaMs: 10 });
        assert.equal(transport.snapshot().elapsedNs, 160_000_000n);
        assert.equal(transport.snapshot().state, 'playing');
        control('restart');
        console.log('F9C8D4D1 exact playhead nudges, boundaries, active playback and stale request refusal: PASS (hardware NONE)');
        const legacy: S3RecordedDisplaySummary = { ...catalog.summary, metadataVersion: null, metadataStatus: 'missing', metadataReason: 'no_metadata_receipt' };
        assert.equal(allowLegacyBackup(legacy), true);
        assert.equal(allowLegacyBackup({ ...legacy, metadataReason: 'writer_current_sd_catalog_unavailable' }), false);
        fs.appendFileSync(path.join(session, metadataName), ' ');
        const refused = new StageS3OfflineRecordingDisplayCatalog(full, false, legacyContext);
        assert.equal(allowLegacyBackup(refused.summary), false);
        assert.equal(refused.summary.metadataStatus, 'refused');
        player.seekTo(100_000_000n);
        const rejected = mapDashboard(player.snapshot(), 8, null, refused).decks[0];
        assert.equal(rejected.recordedMetadata, null);
        assert.equal(rejected.padBanks, null);
        assert.equal(rejected.sourcePositionPreview, null);
        assert.equal(rejected.trackKey, a.networkPath);
        assert.equal(replayArtwork(`/api/replay/artwork/8/${name}`, 8, refused, null), null);
        console.log('F9C6B4C2 legacy fallback and corrupt companion isolation: PASS (hardware NONE)');
    } finally { fs.rmSync(folder, { recursive: true, force: true }); }
}

// F10D5B: exercise the actual v2 reader, replay engine and route selector.
// All fixtures are temporary, no hardware, local backup DB or WAV required.
function multiLibraryCompanionTests(): void {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 's3-f10d5b-'));
    const file = 'StageS3-2002-01-25T04-11-53-314Z-c2f7d4.jsonl';
    const full = path.join(folder, file);
    const metadataName = file.replace(/\.jsonl$/, '.metadata.json');
    const sources = ['Fixture A (SD)', 'Fixture B (SD)'];
    const revisions = sources.map(() => crypto.randomUUID());
    const librarySessionId = crypto.randomUUID(), informationUuid = crypto.randomUUID();
    type Track = S3RecordingMetadataCompanion['tracks'][number];
    const tracks = sources.map((sourceName, i): Track => {
        const rate = i === 0 ? 48000 : 44100;
        return {
            sdTrackId: 54, networkPath: `net://${FIXTURE_DEVICE}/${sourceName}/Engine Library/Music/Same.flac`,
            title: 'Same', artist: 'Fixture', album: null,
            performanceStatus: 'unique', timingStatus: 'available', timingReason: null,
            timing: { sampleRate: rate, sampleCount: rate * 10, durationSeconds: 10 },
            cues: {
                status: 'available', reason: null, markers: i === 0 ? [{
                    slot: 2, label: 'Drop', colorHex: '#abcdef', alpha: 255,
                    startSamples: rate, startSeconds: 1, endSamples: null, endSeconds: null
                }] : []
            },
            loops: { status: 'available', reason: null, markers: [] }
        };
    });
    const companion: S3MultiLibraryRecordingMetadata = {
        format: 'StageS3-recording-metadata', version: 2, provenance: 'SD_IMAGE_DISPLAY_ONLY', timingAuthorized: false,
        recordingFilename: file, sourceSessionToken: 2, deviceToken: FIXTURE_DEVICE, librarySessionId,
        libraries: sources.map((sourceName, i) => ({
            sourceName, revision: revisions[i], informationUuid,
            imageSha256: 'a'.repeat(64), imageBytes: 4096, tracks: [tracks[i]]
        }))
    };
    const bytes = Buffer.from(JSON.stringify(companion) + '\n');
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const receipt = {
        version: 2, status: 'saved', filename: metadataName, sha256, bytes: bytes.length,
        reason: null as null, librarySessionId
    };
    const event = (kind: string, ns: number, fields: Record<string, unknown> = {}): string =>
        JSON.stringify({ kind, generation: 1, localElapsedNs: String(ns), ...fields });
    const trackEvent = (i: number, deck: string, ns: number, bootstrapSnapshot = false): string =>
        event('trackLoaded', ns, {
            deck, networkPath: tracks[i].networkPath, title: tracks[i].title,
            artist: tracks[i].artist, ...(bootstrapSnapshot ? { bootstrapSnapshot: true } : {})
        });
    const beat = (deck: string, ns: number): string => event('beatInfo', ns, {
        deviceToken: FIXTURE_DEVICE, deck, beat: 1, bpm: 128, samplesRaw: 44100, verifiedLive: true
    });
    const startup = (r: unknown): void => fs.writeFileSync(full, [
        event('recordingStarted', 0, { sourceSessionToken: 2, format: 'StageS1-compatible-telemetry' }),
        event('connected', 100, { deviceToken: FIXTURE_DEVICE, bootstrapSnapshot: true }),
        event('bootstrapSnapshot', 200, {
            sourceSessionToken: 2, sourceDeviceToken: FIXTURE_DEVICE,
            bootstrapSnapshot: true, schema: 'StageS3-F9C4A3-bootstrap-v1', recordingMetadata: r
        }),
        trackEvent(0, '1A', 300, true), trackEvent(1, '1B', 400, true),
        beat('A', 100_000_000), beat('B', 100_000_001),
        trackEvent(1, '1A', 1_000_000_000), beat('A', 1_100_000_000),
        event('finished', 2_000_000_000)
    ].join('\n') + '\n');
    try {
        fs.writeFileSync(path.join(folder, metadataName), bytes); startup(receipt);
        const images = artworkTestImages();
        const saved = saveS3MultiLibraryRecordingArtwork(folder, {
            recordingFilename: file, sourceSessionToken: 2, deviceToken: FIXTURE_DEVICE, librarySessionId,
            metadataSha256: sha256
        }, tracks.map((t, i) => ({
            networkPath: t.networkPath, sourceName: sources[i], revision: revisions[i],
            sdTrackId: t.sdTrackId, status: 'ready' as const, artworkId: 1,
            mimeType: i === 0 ? 'image/jpeg' as const : 'image/png' as const,
            origin: i === 0 ? 'external-remote' as const : 'embedded' as const,
            bytes: i === 0 ? images.jpegA : images.png
        })));
        const player = new StageS3OfflineRecordingReplay(full, true, 'indexed');
        const catalog = new StageS3OfflineRecordingDisplayCatalog(full, true);
        assert.equal(catalog.summary.metadataVersion, 2); assert.equal(catalog.summary.libraries, 2);
        assert.equal(allowLegacyBackup(catalog.summary), false);
        player.seekTo(100_000_001n);
        const state = mapDashboard(player.snapshot(), 7, null, catalog);
        const [a, b] = state.decks;
        assert.equal(a.recordedMetadata?.sourceName, sources[0]);
        assert.equal(b.recordedMetadata?.sourceName, sources[1]);
        assert.equal(a.padBanks?.cue?.[1].label, 'Drop');
        assert.ok(b.padBanks?.cue?.every(p => !p.saved));
        assert.equal(a.sourcePositionPreview?.estimatedSeconds, 44100 / 48000);
        assert.equal(b.sourcePositionPreview?.estimatedSeconds, 1);
        assert.ok(state.decks.every(d => d.positionSeconds === null && d.padEvent === null && d.localMetadata === null));
        const jpegUrl = a.recordedMetadata!.artworkUrl!, pngUrl = b.recordedMetadata!.artworkUrl!;
        assert.notEqual(jpegUrl, pngUrl);
        assert.deepEqual(replayArtwork(jpegUrl, 7, catalog, null), { mimeType: 'image/jpeg', bytes: images.jpegA });
        assert.deepEqual(replayArtwork(pngUrl, 7, catalog, null), { mimeType: 'image/png', bytes: images.png });
        const local = { artworkBytes: (): Buffer => images.jpegB };
        assert.equal(replayArtwork(pngUrl, 8, catalog, local), null);
        assert.equal(replayArtwork(pngUrl, 7, null, local), null);
        assert.equal(replayArtwork(pngUrl.replace('/7/', '/'), 7, null, local), null);
        assert.equal(replayArtwork(pngUrl.replace('.png', '.jpg'), 7, catalog, local), null);
        assert.equal(replayArtwork(pngUrl.replace('/7/', '/7/../'), 7, catalog, local), null);
        const legacyUrl = '/api/replay/artwork/' + 'A'.repeat(27) + '.jpg';
        assert.equal(replayArtwork(legacyUrl, 7, catalog, local), null);
        assert.deepEqual(replayArtwork(legacyUrl, 7, null, local), { mimeType: 'image/jpeg', bytes: images.jpegB });
        player.seekTo(1_100_000_000n);
        assert.equal(mapDashboard(player.snapshot(), 7, null, catalog).decks[0].recordedMetadata?.artworkUrl, pngUrl);
        player.seekTo(100_000_001n);
        assert.deepEqual(mapDashboard(player.snapshot(), 7, null, catalog), state);
        player.seekTo(0n);
        assert.ok(mapDashboard(player.snapshot(), 7, null, catalog).decks.every(d => d.recordedMetadata === null));
        console.log('F10D5B mixed-library replay, seek, display-only rates and scoped JPEG/PNG routes: PASS');
        fs.unlinkSync(path.join(folder, saved.directory, a.recordedMetadata!.artworkName!));
        const damaged = new StageS3OfflineRecordingDisplayCatalog(full);
        player.seekTo(100_000_001n);
        const partial = mapDashboard(player.snapshot(), 8, null, damaged);
        assert.equal(partial.decks[0].recordedMetadata?.artworkUrl, null);
        assert.equal(partial.decks[0].padBanks?.cue?.[1].label, 'Drop');
        assert.deepEqual(replayArtwork(partial.decks[1].recordedMetadata!.artworkUrl!, 8, damaged, null),
            { mimeType: 'image/png', bytes: images.png });
        for (const r of [{ ...receipt, sha256: 'b'.repeat(64) }, {
            version: 2, status: 'missing', filename: null as null,
            sha256: null as null, bytes: 0, reason: 'current_library_catalog_unavailable', librarySessionId: null as null
        }]) {
            startup(r);
            const unavailable = new StageS3OfflineRecordingDisplayCatalog(full);
            assert.notEqual(unavailable.summary.metadataStatus, 'available');
            assert.equal(allowLegacyBackup(unavailable.summary), false);
            assert.ok(mapDashboard(player.snapshot(), 9, null, unavailable).decks.every(d => d.recordedMetadata === null));
            assert.equal(replayArtwork(pngUrl.replace('/7/', '/9/'), 9, unavailable, local), null);
        }
        console.log('F10D5B damaged-image isolation, unavailable v2 metadata and no legacy fallback: PASS');
    } finally { fs.rmSync(folder, { recursive: true, force: true }); }
}

function multiLibraryBrowserTests(source: string): void {
    // Evaluate only the served URL predicate, not the browser's DOM or timers.
    const line = source.split('\n').filter(l =>
        l.trimStart().startsWith('const ARTWORK_URL = '));
    assert.equal(line.length, 1);

    const allowed = new Script(
        line[0] + '\nARTWORK_URL;'
    ).runInNewContext() as RegExp;

    const root = '/api/replay/artwork/';
    const old = 'A'.repeat(27) + '.jpg';
    const scoped = '12345678-1234-1234-1234-123456789abc-1';

    const recovered = 'recovered-' + scoped + '-' + 'a'.repeat(64);
    const recoveredJpeg = recovered + '.jpg';
    const recoveredPng = recovered + '.png';

    for (const url of [
        root + old,
        root + '7/' + old,
        root + '7/' + scoped + '.jpg',
        root + '7/' + scoped + '.png',
        root + '7/' + recoveredJpeg,
        root + '7/' + recoveredPng
    ]) {
        assert.ok(allowed.test(url));
    }

    for (const url of [
        root + scoped + '.png',
        root + '0/' + scoped + '.png',
        root + '7/../' + old,
        root + '7/' + scoped + '.svg',
        root + '7/' + scoped + '.png?x=1',
        'https://example.com/' + old,
        root + recoveredPng,
        root + '0/' + recoveredPng,
        root + '7/../' + recoveredPng,
        root + '7/' + recovered + '.svg',
        root + '7/' + recoveredPng + '?x=1'
    ]) {
        assert.equal(allowed.test(url), false);
    }

    assert.ok(source.includes('local.sourceName || "RECORDED SD SNAPSHOT"'));
    assert.ok(source.includes('status.metadataSummary.libraries'));
    assert.ok(source.includes('candidate.recordedTrackKey === deck.trackKey'));

    console.log(
        'F10D5B served browser artwork allowlist and library provenance: PASS (hardware NONE)'
    );

    const images = artworkTestImages();

    const catalog: RecordedLookup = {
        lookup: () => null,
        previewSourcePosition: () => null,
        artworkImage: name => {
            if (name === recoveredJpeg) {
                return {
                    mimeType: 'image/jpeg',
                    bytes: images.jpegA
                };
            }

            if (name === recoveredPng) {
                return {
                    mimeType: 'image/png',
                    bytes: images.png
                };
            }

            return null;
        }
    };

    const jpegUrl = root + '7/' + recoveredJpeg;
    const pngUrl = root + '7/' + recoveredPng;

    assert.deepEqual(replayArtwork(jpegUrl, 7, catalog, null), {
        mimeType: 'image/jpeg',
        bytes: images.jpegA
    });

    assert.deepEqual(replayArtwork(pngUrl, 7, catalog, null), {
        mimeType: 'image/png',
        bytes: images.png
    });

    assert.equal(replayArtwork(pngUrl, 8, catalog, null), null);
    assert.equal(replayArtwork(pngUrl, 7, null, null), null);

    assert.equal(
        replayArtwork(root + recoveredPng, 7, catalog, null),
        null
    );

    assert.equal(
        replayArtwork(root + '7/../' + recoveredPng, 7, catalog, null),
        null
    );

    assert.equal(
        replayArtwork(
            root + '7/' + recoveredPng.replace(
                'a'.repeat(64), 'b'.repeat(64)
            ),
            7, catalog, null
        ),
        null
    );

    assert.equal(
        replayArtwork(pngUrl, 7, {
            ...catalog,
            artworkImage: () => ({
                mimeType: 'image/jpeg',
                bytes: images.jpegA
            })
        }, null),
        null
    );

    assert.ok(source.includes('RECOVERED ARTWORK'));
    assert.ok(source.includes('Recovered local backup'));
    assert.ok(source.includes('recoveredArtworkTracks'));

    console.log(
        'R2D2 recovered artwork routes, epoch isolation, MIME and browser provenance: PASS (hardware NONE)'
    );
}

// Internal trusted backend control, not a browser or standalone mutation API.
export type S3OfflineReplayDashboardControl = Readonly<{
    management: Pick<S3DashboardManagementLifecycle, 'inspect' | 'execute' | 'assessRepair' | 'previewArtworkRepair' | 'reconstructionSources' | 'reconstructionPreview' | 'closeReconstructionAudition' | 'applyReconstructionCalibrations' | 'archivedRecordings' | 'trackRecoverySegments' | 'previewTrackRecovery'> & Readonly<{
        openIndividualCalibration:(draftId:string,name:string,startNs:string|null)=>ReturnType<S3DashboardManagementLifecycle['openIndividualCalibration']>;
        finishIndividualCalibration:(draftId:string,token:number,revision:number|null)=>ReturnType<S3DashboardManagementLifecycle['finishIndividualCalibration']>;
    }>;
    stop: () => void;
    stopped: Promise<void>;
}>;
export async function runS3OfflineReplayDashboard(): Promise<S3OfflineReplayDashboardControl | null> {
    console.log('Stage S3-F9C5A2 - Offline Recording Dashboard');
    console.log('------------------------------------------------');
    offlineTests();
    recordedCompanionTests();
    multiLibraryCompanionTests();
    const files = browserFiles();
    multiLibraryBrowserTests(files.replayJs);
    assert.ok(files.replayJs.includes('recordingEndText.hidden = !interrupted;'));
    assert.ok(files.replayJs.includes('repairButtonLabel.hidden = interrupted;'));
    assert.ok(files.replayJs.includes('offlineIcon(recoveryButton, "list-restart", "Open Track Recovery");'));
    assert.ok(files.replayJs.includes('recoveryButton.append(recoveryLabel, recoveryIcon);'));
    assert.ok(files.replayJs.includes('recoveryButton.hidden = !recoveryText;'));
    assert.ok(files.replayJs.includes('recoveryLabel.textContent = recoveryText;'));
    assert.ok(!files.replayJs.includes('recoveryButton.textContent = recoveryText;'));
    assert.ok(files.replayJs.includes('window.replayManagement.openTrackRecovery()'));
    assert.ok(files.replayJs.includes('repairButtonLabel.textContent = "Repair";'));
    assert.ok(files.replayJs.includes('window.replayManagement.open()'));
    assert.ok(!files.replayJs.includes('recordingEndNotice.hidden ='));
    assert.ok(files.replayJs.includes('recordingEndText.textContent = "Interrupted recording, recommend repair";'));
    assert.ok(files.replayJs.includes('replay ends at the last recorded event.'));
    assert.ok(files.html.includes('id="s3-offline-load-host"') && files.replayJs.includes('document.getElementById("s3-offline-load-host").append(select, button, renameButton)'));
    assert.ok(files.replayJs.includes('window.replayManagement.openRename(selected)'));
    assert.ok(files.replayJs.includes('button.textContent = "Load";'));
    assert.ok(files.replayJs.includes('item.folderName ?? item.name.replace('));
    assert.ok(!files.replayJs.includes('s3-versioned-audio-mode'));
    const pointerStart = files.replayJs.indexOf('    function replayPointerGeometry(');
    const pointerEnd = files.replayJs.indexOf('    function paintReplayPosition()', pointerStart);
    assert.ok(pointerStart >= 0 && pointerEnd > pointerStart);
    const geometry = new Script(files.replayJs.slice(pointerStart, pointerEnd) + '\nreplayPointerGeometry').runInNewContext();
    const rect = {left:10,top:20,width:1016,height:24};
    assert.equal(geometry(rect,6000,3000,518,32).drag,true);
    assert.equal(geometry(rect,6000,3000,522,32).drag,false);
    assert.equal(geometry(rect,6000,3000,522,32).seconds,3024);
    assert.equal(geometry(rect,6000,3000,514,32).seconds,2976);
    assert.equal(geometry(rect,6000,3000,518,36).drag,false);
    assert.equal(geometry(rect,6000,3000,0,32).seconds,0);
    assert.equal(geometry(rect,6000,3000,2000,32).seconds,6000);
    const timeStart = files.replayJs.indexOf('    function formatTime(');
    const timeEnd = files.replayJs.indexOf('    function preciseTime(', timeStart);
    assert.ok(timeStart >= 0 && timeEnd > timeStart);
    const format = new Script(files.replayJs.slice(timeStart, timeEnd) + '\nformatTime').runInNewContext();
    assert.equal(format(3599),'00:59:59');assert.equal(format(3600),'01:00:00');
    assert.equal(format(21600),'06:00:00');assert.equal(format(5400),'01:30:00');
    console.log('R9B replay header, hour timecode, pointer geometry and default audio anchors: PASS');
    console.log('R1D interrupted recording notice and details browser anchors: PASS (hardware NONE)');
    console.log('F9C6B4C2 offline browser provenance and syntax: PASS');
    console.log('F9C7B transport browser anchors and syntax: PASS (hardware NONE)');
    console.log('F9C7D continuous scrub browser syntax: PASS (hardware NONE)');
    console.log('F9C8D1 WAV preview browser syntax: PASS (hardware NONE)');
    console.log('F9C8D2B calibration browser anchors and syntax: PASS (hardware NONE)');
    console.log('F9C8D3B synchronized audio browser syntax: PASS (hardware NONE)');
    console.log('F9C8D3C offline header and deck layout anchors: PASS (hardware NONE)');
    console.log('F9C8D3C compact transport and deck information popover anchors: PASS (hardware NONE)');
    console.log('F9C8D4C manual preview browser anchors and syntax: PASS (hardware NONE)');
    console.log('F9C8D4V3B visual calibration browser anchors and syntax: PASS (hardware NONE)');
    console.log('F9C8D4D1 playhead nudge browser syntax: PASS (hardware NONE)');
    console.log('F9C8D4D2 manual accept and save browser syntax: PASS (hardware NONE)');
    console.log('F9C8D4D3C recalibration browser syntax: PASS (hardware NONE)');
    console.log('R6F6D versioned audio browser and visual integration anchors and syntax: PASS (hardware NONE)');
    if (process.argv.includes('--offline-only')) return null;
    const librarySettings = reportS3DashboardLibrarySettings();
    const ROOT = getS3RecordingRoot();
    const lifecycle = new S3ReplayLifecycleAdmission();
    const decoderDirectory = readS3ReplayDecoderDirectory();
    const versionedAudio = new S3VersionedReplayDashboardAudio(ROOT, decoderDirectory, readS3ReplayDesktopRuntime());
    let replayLoading = false;
    let replay: StageS3OfflineRecordingReplay | null = null;
    let reconstruction: S3ReconstructionDashboardReplay | null = null;
    let reconstructionClosing: Promise<void> | null = null;
    type ReconstructionFrame = ReturnType<S3ReconstructionDashboardReplay['frame']>;
    function currentReconstructionFrame(): ReconstructionFrame | null {
        if (!reconstruction) return null;
        try { return reconstruction.frame(); }
        catch (error) { invalidateReplay(error); return null; }
    }
    function dashboardFrame(frame: ReconstructionFrame | null, snapshot: S3OfflineReplaySnapshot | null) {
        if (!frame || !reconstruction) return mapDashboard(snapshot, sessionToken, metadata, recorded);
        const d = frame.diagnostic;
        const prefix = d.activeSegmentId ? reconstruction.artworkPrefix(d.activeSegmentId, d.segmentEpoch) : undefined;
        return {...mapDashboard(frame.snapshot, sessionToken, null, frame.catalog, prefix),
            segmentEpoch:d.segmentEpoch, sourceSegmentId:d.activeSegmentId};
    }
    function retireReconstruction(): void {
        const old = reconstruction; reconstruction = null;
        if (!old) return;
        const closing = old.close(); reconstructionClosing = closing;
        lifecycle.retire(() => closing);
        void closing.then(() => { if (reconstructionClosing === closing) reconstructionClosing = null; }, () => {});
    }
    let transport: StageS3OfflineReplayTransport | null = null;
    let transportError: string | null = null;
    let metadata: StageS3OfflineLocalMetadataCatalog | null = null;
    let recorded: StageS3OfflineRecordingDisplayCatalog | null = null;
    let recordedSummary: S3RecordedDisplaySummary | null = null;
    let metadataError: string | null = null;
    let currentFile: string | null = null;
    let audioSource: StageS3ReplayAudioSource | null = null;
    let selectedRecording: string | null = null;
    let audioBinding: S3ValidatedAudioBinding | null = null;
    let audioBindingFiles: readonly { file: string; stamp: string }[] = [];
    let lastAudioBindingCheck = -Infinity;
    function clearAudioBinding(): void {
        audioBinding = null;
        audioBindingFiles = [];
        lastAudioBindingCheck = -Infinity;
    }
    function stampAudioFile(file: string): string {
        const st = fs.lstatSync(file, { bigint: true });
        assert.ok(st.isFile() && !st.isSymbolicLink());
        return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
    }
    function audioInputs(): readonly { file: string; stamp: string }[] {
        assert.ok(selectedRecording && audioSource?.status.filename);
        const files = [selectedRecording, path.join(path.dirname(selectedRecording), audioSource.status.filename)];
        return files.map(file => ({ file, stamp: stampAudioFile(file) }));
    }
    function bindAudio(sync: S3ValidatedAudioBinding['sync'], token: number,
        inputs: readonly { file: string; stamp: string }[]): void {
        // The worker has verified the full hashes. Only bind its actual
        // result to the unchanged current inputs and persisted calibration.
        assert.ok(token === sessionToken && selectedRecording);
        assert.deepEqual(audioInputs(), inputs);
        const syncFile = path.join(path.dirname(selectedRecording), 'sync.json');
        const stamp = stampAudioFile(syncFile);
        const fd = fs.openSync(syncFile, 'r');
        try {
            const st = fs.fstatSync(fd, { bigint: true });
            assert.ok(st.isFile() && st.size > 0n && st.size <= 16384n);
            assert.equal([st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':'), stamp);
            const bytes = Buffer.alloc(Number(st.size));
            let pos = 0;
            while (pos < bytes.length) {
                const n = fs.readSync(fd, bytes, pos, bytes.length - pos, pos);
                assert.ok(n > 0); pos += n;
            }
            assert.equal(stampAudioFile(syncFile), stamp);
            assert.deepEqual(JSON.parse(bytes.toString('utf8')), sync);
        } finally { fs.closeSync(fd); }
        audioBindingFiles = [...inputs, { file: syncFile, stamp }];
        lastAudioBindingCheck = -Infinity;
        audioBinding = { sessionToken: token, sync };
    }
    function checkAudioBinding(force = false): void {
        if (!audioBinding) return;
        const now = Number(process.hrtime.bigint() / 1000000n);
        if (!force && now - lastAudioBindingCheck < 1000) return;
        lastAudioBindingCheck = now;
        // Bounded metadata-only check on status requests, never on a replay tick.
        try {
            for (const item of audioBindingFiles) assert.equal(stampAudioFile(item.file), item.stamp);
        } catch { clearAudioBinding(); }
    }
    let sessionToken = 1;
    const calibration = new StageS3DashboardCalibration();
    // F9C8D4B2: manual audition is a separate, unsaved audio plan. The
    // existing persisted audio binding and browser controller are unchanged.
    const manual = new StageS3ManualReplayPreview();
    let manualId: number | null = null;
    let nextManualId = 0;
    let manualBusy = false;
    let manualSaving = false;
    let savedCalibrationBusy = false;
    let manualCurrent: S3ManualReplayPreview | null = null;
    let manualAutomaticProposal: S3AutoSyncProposal | null = null;
    let manualCheckedAt = -Infinity;
    let loadedInputs: readonly { file: string; stamp: string }[] | null = null;
    // One cached worker per admitted recording; dispose on source change.
    let visual: { service: StageS3VisualCalibrationData; summary: S3VisualSummary | null; busy: boolean } | null = null;
    function clearVisual(): void {
        const old = visual; visual = null;
        if (old) lifecycle.retire(() => old.service.dispose());
    }
    async function visualCommand(pathname: string, body: Record<string, unknown>): Promise<unknown> {
        const token = sessionToken;
        assert.ok(body.sessionToken === token && selectedRecording && transport && loadedInputs &&
            audioSource?.status.status === 'available', 'No current replay WAV or stale visual session.');
        assert.deepEqual(audioInputs(), loadedInputs, 'Recording inputs changed; reload.');
        if (pathname === '/api/replay/visual/open') {
            if (visual) {
                assert.ok(!visual.busy && visual.summary, 'Visual index is busy.');
                return visual.summary;
            }
            const v = { service: new StageS3VisualCalibrationData(token), summary: null as S3VisualSummary | null, busy: true };
            visual = v;
            try {
                const summary = await v.service.open(ROOT, selectedRecording);
                assert.ok(visual === v && token === sessionToken, 'Stale visual index.');
                assert.deepEqual(audioInputs(), loadedInputs, 'Recording inputs changed; reload.');
                assert.equal(summary.telemetryDurationNs, transport.snapshot().durationNs.toString());
                assert.equal(summary.wavFilename, audioSource.status.filename);
                v.summary = summary;
                return summary;
            } catch (error) { if (visual === v) clearVisual(); throw error; }
            finally { v.busy = false; }
        }
        const v = visual;
        assert.ok(v && v.summary && !v.busy, 'Visual index not ready or busy.');
        v.busy = true;
        try {
            const value = await v.service.window(body as unknown as S3VisualWindowRequest);
            assert.ok(visual === v && token === sessionToken, 'Stale visual response.');
            assert.deepEqual(audioInputs(), loadedInputs, 'Recording inputs changed; reload.');
            return value;
        } finally { v.busy = false; }
    }
    function clearManual(): void {
        manual.clear();
        manualId = null;
        manualCurrent = null;
        manualAutomaticProposal = null;
        manualCheckedAt = -Infinity;
    }
    function checkManual(): void {
        if (!manualCurrent || manualSaving) return;
        const now = Number(process.hrtime.bigint() / 1000000n);
        if (now - manualCheckedAt < 1000) return;
        manualCheckedAt = now;
        try {
            assert.deepEqual(audioInputs(), loadedInputs);
            const p = manual.get(sessionToken);
            assert.ok(p && p === manualCurrent);
        } catch { clearManual(); }
    }
    // No replay-derived state survives a disk batch failure. Advance the
    // epoch before disposing so pending worker replies cannot bind to it.
    // Existing admitted save workers may settle; never delete their output.
    function invalidateReplay(error: unknown): void {
        console.error('R3F replay stopped:', String(error));
        transportError = 'Replay stopped; reload recording';
        retireReplay();
    }
    function retireLegacyAudio(): void {
        const old = audioSource;
        audioSource = null;
        if (old) lifecycle.retire(() => old.disposeAndWait());
    }
    function cancelVersionedAudio(): void {
        lifecycle.retire(() => versionedAudio.reset());
    }
    function retireReplay(): void {
        management.retireReconstructionAudition();
        sessionToken++;
        retireReconstruction();
        replay = null;
        transport = null;
        metadata = null;
        recorded = null;
        recordedSummary = null;
        metadataError = null;
        currentFile = null;
        selectedRecording = null;
        loadedInputs = null;
        clearVisual();
        clearAudioBinding();
        clearManual();
        retireLegacyAudio();
        cancelVersionedAudio();
    }
    // Only call under closed admission, AFTER every admitted command settles.
    function unloadReplay(): void {
        assert.ok(!lifecycle.admitting && !replayLoading && !manualBusy && !manualSaving && !savedCalibrationBusy,
            'Replay command drain incomplete.');
        retireReplay();
        calibration.clear();
        transportError = null;
    }
    type AutoSaveResult = { sync: S3RecordingSync; automaticProposal: S3AutoSyncProposal } |
    { automaticRefusal: S3AutoSyncProposal };
    async function manualCommand(pathname: string, body: Record<string, unknown>): Promise<S3RecordingSync | AutoSaveResult | void> {
        const token = sessionToken;
        assert.ok(body.sessionToken === token && selectedRecording && transport &&
            audioSource?.status.status === 'available', 'No current replay WAV or stale session.');
        assert.ok(!manualSaving, 'Manual calibration save is in progress.');
        if (pathname === '/api/replay/manual/cancel') {
            assert.ok(manualId !== null && body.previewId === manualId, 'Stale manual preview.');
            clearManual();
            checkAudioBinding(true);
            return;
        }
        assert.ok(!savedCalibrationBusy && !manualBusy, 'Calibration operation in progress.');
        assert.ok(loadedInputs !== null, 'Manual preview requires unchanged recording inputs.');
        assert.deepEqual(audioInputs(), loadedInputs, 'Recording inputs changed; reload.');
        if (pathname === '/api/replay/manual/begin' || pathname === '/api/replay/manual/recalibrate' || pathname === '/api/replay/manual/auto') {
            assert.ok(manualId === null, 'Cancel the current preview first.');
            const recalibrating = pathname === '/api/replay/manual/recalibrate';
            const automatic = pathname === '/api/replay/manual/auto';
            let original: ReturnType<typeof captureS3SavedCalibration> | null = null;
            if (recalibrating) {
                checkAudioBinding(true);
                assert.ok(audioBinding && audioBinding.sessionToken === token &&
                    audioBinding.sync.calibration.rateCorrectionPpb === 0, 'Validated zero-drift calibration required.');
                const syncFile = path.join(path.dirname(selectedRecording), 'sync.json');
                const saved = audioBindingFiles.find(f => f.file === syncFile);
                assert.ok(saved, 'Saved calibration identity unavailable.');
                original = captureS3SavedCalibration(selectedRecording, audioBinding.sync, saved.stamp);
            } else {
                assert.ok(!audioBinding && (automatic || typeof body.offsetSeconds === 'string'), 'New calibration requires an unsaved recording and decimal offset or automatic estimate.');
                if (automatic) {
                    // Do not run expensive estimation on an existing calibration,
                    // including invalid or not-yet-validated sync.json files.
                    try {
                        fs.lstatSync(path.join(path.dirname(selectedRecording), 'sync.json'));
                        throw new Error('Existing calibration must be preserved.');
                    } catch (error) {
                        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                    }
                }
            }
            assert.ok(nextManualId < Number.MAX_SAFE_INTEGER);
            const id = ++nextManualId;
            manualId = id;
            manualBusy = true;
            try {
                const recording = selectedRecording;
                const inputs = loadedInputs;
                const evaluated = automatic ? await evaluateS3AutoSyncInWorker(ROOT, recording) : null;
                assert.ok(token === sessionToken && manualId === id, 'Manual preview cancelled or session changed.');
                assert.deepEqual(audioInputs(), inputs, 'Recording inputs changed; reload.');
                let offsetSeconds = body.offsetSeconds as string;
                if (evaluated !== null) {
                    const proposal = evaluated.proposal;
                    verifyS3AutoSyncEvaluation(ROOT, recording, evaluated);
                    if (proposal.status !== 'proposed' || proposal.offsetNs === null) {
                        clearManual();
                        return { automaticRefusal: proposal };
                    }
                    const ns = BigInt(proposal.offsetNs), magnitude = ns < 0n ? -ns : ns;
                    offsetSeconds = (ns < 0n ? '-' : '') + (magnitude / 1000000000n).toString() + '.' +
                        (magnitude % 1000000000n).toString().padStart(9, '0');
                }
                const p = original ? await manual.beginRecalibration(ROOT, recording, token, original) :
                    await manual.begin(ROOT, recording, token, offsetSeconds);
                if (evaluated !== null) {
                    verifyS3AutoSyncEvaluation(ROOT, recording, evaluated);
                    assert.equal(p.draft.calibration.offsetNs, evaluated.proposal.offsetNs);
                }
                assert.ok(token === sessionToken && manualId === id, 'Manual preview cancelled or session changed.');
                assert.deepEqual(audioInputs(), loadedInputs, 'Recording inputs changed; reload.');
                const plan = planS3ReplayAudio(token, currentFile, transport?.snapshot() ?? null,
                    audioSource?.status ?? null, { sessionToken: token, sync: p.sync });
                assert.notEqual(plan.state, 'unavailable', 'Preview timing does not match active replay.');
                if (evaluated !== null) {
                    // Clicking Estimate now explicitly authorizes the proposed offset.
                    // The draft is internal only; never publish a ready manual preview.
                    // Hold the write lock until the exclusive save worker exits.
                    assert.equal(manual.get(token), p, 'Automatic draft changed before save.');
                    manualSaving = true;
                    try {
                        const sync = await saveS3ManualCalibration(ROOT, recording, p.sync, inputs);
                        assert.ok(token === sessionToken && manualId === id, 'Automatic save session changed.');
                        assert.equal(sync.calibration.offsetNs, evaluated.proposal.offsetNs);
                        bindAudio(sync, token, inputs);
                        clearManual();
                        return { sync, automaticProposal: evaluated.proposal };
                    } finally { manualSaving = false; }
                }
                manualCurrent = p;
                manualCheckedAt = -Infinity;
            } catch (error) {
                if (manualId === id) clearManual();
                throw error;
            } finally { manualBusy = false; }
            return;
        }
        assert.ok(manualId !== null && body.previewId === manualId &&
            typeof body.revision === 'number' && Number.isSafeInteger(body.revision), 'Stale manual preview or revision.');
        if (pathname === '/api/replay/manual/save') {
            // Do not trust an offset or file identity supplied by the browser.
            // Accept exactly the current, server-owned draft and revision.
            const p = manual.get(token);
            assert.ok(p && p === manualCurrent && p.revision === body.revision, 'Stale manual preview revision.');
            const original = manual.getOriginal(token);
            assert.ok(manual.get(token) === p, 'Manual preview changed before save.');
            const inputs = loadedInputs;
            const id = manualId;
            manualBusy = true;
            manualSaving = true;
            try {
                const replacement = original ? await replaceS3ManualCalibration(ROOT, selectedRecording, original, p.sync, inputs) : null;
                const sync = replacement ? replacement.sync : await saveS3ManualCalibration(ROOT, selectedRecording, p.sync, inputs);
                if (replacement) console.log('F9C8D4D3C original calibration backup: ' + replacement.backupFilename);
                assert.ok(token === sessionToken && manualId === id && manualCurrent === p, 'Manual save session changed.');
                bindAudio(sync, token, inputs);
                clearManual();
                return sync;
            } catch (error) {
                // A write may have completed before an external change or a
                // binding failure. Never overwrite or delete that evidence.
                checkAudioBinding(true);
                if (!manual.get(token)) { clearManual(); clearAudioBinding(); }
                throw new Error('Manual calibration save not confirmed; check calibration before retrying. ' + String(error));
            } finally { manualSaving = false; manualBusy = false; manualCheckedAt = -Infinity; }
        }
        // The service rechecks input metadata, missing sync and exact revision
        // on every explicit edit. Rejected edits cannot replace a valid draft.
        try {
            if (pathname === '/api/replay/manual/set') {
                assert.ok(typeof body.offsetSeconds === 'string', 'Offset must be decimal seconds.');
                manualCurrent = manual.setOffset(token, body.revision, body.offsetSeconds);
            } else if (pathname === '/api/replay/manual/nudge') {
                assert.ok(typeof body.deltaMs === 'number' && Number.isSafeInteger(body.deltaMs), 'Nudge must be whole milliseconds.');
                manualCurrent = manual.nudge(token, body.revision, body.deltaMs);
            } else throw new Error('Unknown manual preview command.');
        } catch (error) {
            if (!manual.get(token)) clearManual();
            throw error;
        } finally { manualCheckedAt = -Infinity; }
    }

    let desktopStopping = false;
    // The lifecycle retains both admitted commands and earlier retirements.
    const server = http.createServer((request, response) => {
        const pathname = (request.url ?? '/').split('?')[0];
        const respond = (status: number, contentType: string, body: ResponseBody,
            allow?: string): void => {
            if (response.destroyed || response.writableEnded) return;
            response.writeHead(status, {
                'Content-Type': contentType,
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
                'X-Frame-Options': 'DENY',
                ...(allow ? { Allow: allow } : {})
            });
            response.end(body);
        };
        const json = (value: unknown): void =>
            respond(200, 'application/json; charset=utf-8', JSON.stringify(value));
        if (desktopStopping) { respond(503, 'text/plain', 'Dashboard shutting down'); return; }
        try { ownership.verify(); }
        catch { respond(503, 'text/plain', 'Dashboard process ownership unavailable'); return; }
        // Static dashboard assets remain available. No recording reads,
        // playback, catalog scans or new commands while the barrier is closed.
        if (!management.replayAllowed && pathname.startsWith('/api/')) {
            respond(503, 'text/plain', 'Replay management or resource drain in progress or unverified'); return;
        }
        // A capability URL is issued only by the private management channel.
        // Keep the ordinary replay audio route and cross-origin rules intact.
        if(pathname.startsWith('/api/reconstruction/audition/')){
            if(request.headers.host!==`${HOST}:${PORT}`||request.url!==pathname||!process.argv.includes('--desktop')){
                respond(403,'text/plain','Forbidden');return;
            }
            management.serveReconstructionAudition(request,response,pathname);return;
        }
        // Explicit backend unload, no UI or management mutation. The epoch
        // selector and same-origin checks match existing replay controls.
        if (pathname === '/api/replay/unload') {
            if (request.method !== 'POST') { respond(405, 'text/plain', 'POST required', 'POST'); return; }
            if (request.headers.host !== `${HOST}:${PORT}` ||
                request.headers.origin !== `http://${HOST}:${PORT}` ||
                request.headers['x-s3-replay-control'] !== '1') {
                respond(403, 'text/plain', 'Forbidden'); return;
            }
            void bodyJson(request).then(async body => {
                management.assertReplayAllowed();
                assert.ok(!desktopStopping && lifecycle.admitting, 'Replay admission closed.');
                assert.equal(body.sessionToken, sessionToken, 'Stale unload session.');
                assert.ok(!management.individualCalibrationActive, 'Return from individual calibration first.');
                // The unload command is not a member of the set it drains.
                await lifecycle.hold(unloadReplay, cancelVersionedAudio);
                lifecycle.assertHeld();
                if (!desktopStopping) {
                    ownership.verify();
                    lifecycle.resume();
                    json(status());
                }
            }).catch(error => respond(400, 'text/plain; charset=utf-8', String(error)));
            return;
        }
        if (pathname === '/api/replay/load' || TRANSPORT_PATHS.has(pathname) ||
            CALIBRATION_PATHS.has(pathname) || MANUAL_PATHS.has(pathname) || VISUAL_PATHS.has(pathname) ||
            VERSIONED_AUDIO_PATHS.has(pathname)) {
            if (request.method !== 'POST') {
                respond(405, 'text/plain', 'POST required', 'POST');
                return;
            }
            if (request.headers.host !== `${HOST}:${PORT}` ||
                request.headers.origin !== `http://${HOST}:${PORT}` ||
                request.headers['x-s3-replay-control'] !== '1') {
                respond(403, 'text/plain', 'Forbidden');
                return;
            }
            const pending = bodyJson(request).then(async body => {
                try {
                    management.assertReplayAllowed();
                    assert.ok(!desktopStopping && lifecycle.admitting && !replayLoading, 'Replay loading or dashboard stopping.');
                    if(management.individualCalibrationActive)assert.ok(TRANSPORT_PATHS.has(pathname)||
                        ['/api/replay/versioned/nudge','/api/replay/versioned/offset','/api/replay/versioned/visual/open','/api/replay/versioned/visual/window'].includes(pathname),
                        'Return from individual calibration first.');
                    if (reconstruction && (VERSIONED_AUDIO_PATHS.has(pathname) || CALIBRATION_PATHS.has(pathname) ||
                        MANUAL_PATHS.has(pathname) || VISUAL_PATHS.has(pathname)))
                        throw new Error('Reconstruction alignments are read-only in replay.');
                    if (VERSIONED_AUDIO_PATHS.has(pathname)) {
                        assert.ok(transport && body.sessionToken === sessionToken, 'No current versioned replay session.');
                        json(await versionedAudio.execute(pathname, body, transport.snapshot()));
                        return;
                    }
                    // A versioned epoch never uses the legacy WAV writer or visual worker.
                    if (versionedAudio.active && (CALIBRATION_PATHS.has(pathname) || MANUAL_PATHS.has(pathname) || VISUAL_PATHS.has(pathname)))
                        throw new Error('Use versioned audio commands for this replay session.');
                    if (VISUAL_PATHS.has(pathname)) {
                        json(await visualCommand(pathname, body));
                        return;
                    }
                    if (MANUAL_PATHS.has(pathname)) {
                        const saved = await manualCommand(pathname, body);
                        if (saved && 'automaticRefusal' in saved) json({ ...status(), automaticRefusal: saved.automaticRefusal });
                        else if (saved && 'automaticProposal' in saved) json({ ...status(), savedManualCalibration: saved.sync, savedAutomaticProposal: saved.automaticProposal });
                        else json(saved ? { ...status(), savedManualCalibration: saved } : status());
                        return;
                    }
                    if (CALIBRATION_PATHS.has(pathname)) {
                        // Estimate uses the unified estimator and validated save.
                        // Keep the older standalone calibration service unchanged.
                        assert.equal(pathname, '/api/replay/calibration/validate', 'Use Estimate or manual calibration.');
                        assert.ok(transport !== null && selectedRecording !== null && body.sessionToken === sessionToken,
                            'No active replay or stale calibration session.');
                        assert.ok(!manualBusy && manualId === null && !savedCalibrationBusy,
                            'Cancel manual preview or wait for the current calibration operation.');
                        // Invalidate on a current-session recheck, even if validation fails.
                        // A stale request must not invalidate another recording's binding.
                        const token = sessionToken;
                        const current = body.sessionToken === token;
                        if (current) clearAudioBinding();
                        const inputs = current ? audioInputs() : [];
                        savedCalibrationBusy = true;
                        let reply: Awaited<ReturnType<StageS3DashboardCalibration['execute']>>;
                        try { reply = await calibration.execute(pathname, body); }
                        finally { savedCalibrationBusy = false; }
                        if (reply.sessionToken === sessionToken) {
                            try {
                                if (reply.action === 'validate' && reply.result.status === 'available' && reply.result.sync)
                                    bindAudio(reply.result.sync, token, inputs);
                                else if (reply.action === 'accept') bindAudio(reply.result, token, inputs);
                            } catch {
                                clearAudioBinding();
                                throw new Error('Calibration inputs changed before audio binding; check calibration again.');
                            }
                        }
                        json(reply);
                        return;
                    }
                    if (pathname === '/api/replay/load') {
                        assert.ok(!manualSaving && !manualBusy && !savedCalibrationBusy, 'Calibration operation is in progress.');
                        management.retireReconstructionAudition();
                        if (Object.prototype.hasOwnProperty.call(body,'reconstructionId')) {
                            assert.deepEqual(Object.keys(body),['reconstructionId'],'Invalid reconstruction selector.');
                            replayLoading = true;
                            try {
                                const next = await prepareS3ReconstructionDashboardReplay(ROOT,body.reconstructionId,decoderDirectory);
                                management.assertReplayAllowed();
                                assert.ok(!desktopStopping && lifecycle.admitting,'Replay admission closed.');
                                next.verify();
                                retireReplay(); calibration.clear();
                                await versionedAudio.reset(); await reconstructionClosing;
                                management.assertReplayAllowed();
                                assert.ok(!desktopStopping && lifecycle.admitting,'Replay admission closed.');
                                next.verify();
                                reconstruction = new S3ReconstructionDashboardReplay(next,sessionToken,readS3ReplayDesktopRuntime());
                                transport = reconstruction.transport; currentFile = reconstruction.name; transportError = null;
                                console.log('R8C reconstruction loaded:',reconstruction.name,reconstruction.replay.indexBytes,'index bytes');
                            } finally { replayLoading = false; }
                            json(status()); return;
                        }
                        const audioMode = parseS3VersionedAudioLoad(body);
                        replayLoading = true;
                        try {
                        const admission = prepareS3DashboardReplay(ROOT, body.filename);
                        const selected = admission.session.fullPath;
                        const next = admission.replay;
                        const nextTransport = new StageS3OfflineReplayTransport(next);
                        // Metadata is optional and must never prevent replay.
                        // Construct from the SAME admitted JSONL file, not a
                        // separately selected recording or an SD connection.
                        let nextMetadata: StageS3OfflineLocalMetadataCatalog | null = null;
                        let nextMetadataError: string | null = null;
                        let nextRecorded: StageS3OfflineRecordingDisplayCatalog | null = null;
                        let nextRecordedSummary: S3RecordedDisplaySummary | null = null;
                        try {
                            const catalog = new StageS3OfflineRecordingDisplayCatalog(selected, true);
                            nextRecordedSummary = catalog.summary;
                            if (!isGroupedRecording(ROOT, selected) && allowLegacyBackup(catalog.summary)) {
                                // Only original admitted recording evidence and explicitly associated local libraries.
                                const { StageS3OfflineLocalMetadataCatalog: LocalCatalog } =
                                    require('./s3-offline-local-metadata-catalog') as typeof import('./s3-offline-local-metadata-catalog');
                                nextMetadata = new LocalCatalog(selected, librarySettings, next);
                            } else {
                                nextRecorded = catalog;
                                if (catalog.summary.metadataStatus !== 'available') {
                                    nextMetadataError = 'Recorded metadata ' + catalog.summary.metadataStatus;
                                }
                            }
                        } catch (error) {
                            nextMetadataError = 'Optional replay metadata unavailable';
                            console.warn('F9C6B4C2 metadata refused:', String(error));
                        }
                        // Commit the new source and its catalog together. Never retain a previous file's artwork.
                        // Audio discovery and validation are optional and read-only.
                        // Revoke the old versioned owner before publishing a new epoch.
                        admission.verify();
                        if (reconstruction) retireReplay();
                        await reconstructionClosing;
                        await versionedAudio.reset();
                        management.assertReplayAllowed();
                        assert.ok(!desktopStopping && lifecycle.admitting, 'Dashboard shutting down or replay admission closed.');
                        // The asynchronous reset can span a filesystem change or new
                        // identity conflict. Do not publish an obsolete source. If
                        // the old audio owner was retired, invalidate its epoch too.
                        try { admission.verify(); }
                        catch (error) { invalidateReplay(error); throw error; }
                        const nextAudio = audioMode ? null : calibration.loadAudio(ROOT, selected, sessionToken + 1);
                        if (audioMode) versionedAudio.start(selected, sessionToken + 1, audioMode.choice, audioMode.preferred);
                        retireLegacyAudio();
                        audioSource = nextAudio;
                        selectedRecording = selected;
                        clearVisual();
                        clearAudioBinding();
                        clearManual();
                        loadedInputs = null;
                        try { loadedInputs = audioInputs(); } catch { /* optional WAV */ }
                        replay = next;
                        transport = nextTransport;
                        transportError = null;
                        metadata = nextMetadata;
                        recorded = nextRecorded;
                        recordedSummary = nextRecordedSummary;
                        metadataError = nextMetadataError;
                        currentFile = path.basename(selected);
                        sessionToken++;
                        console.log(audioMode ? 'R6F6C versioned replay audio preparing' : 'F9C8D1 replay WAV: ' + JSON.stringify(audioSource?.status));
                        console.log('F9C6B4C2 recorded companion:', JSON.stringify(recordedSummary));
                        if (metadata !== null) console.log('F9C6B4C2 LOCAL_BACKUP_ONLY fallback:',
                            JSON.stringify(metadata.summary));
                        console.log(`F9C5A2 offline file loaded: ${currentFile}; ` +
                            `${next.eventCount} events, ` +
                            `${(Number(next.durationNs) / 1e9).toFixed(2)}s`);
                        console.log(`R3F indexed replay: ${next.indexBytes} index bytes`);
                        } finally { replayLoading = false; }
                    } else {
                        const target = reconstruction?.replay ?? replay;
                        if (transport === null || target === null) throw new Error('No active replay transport.');
                        applyDashboardTransportCommand(target, transport, pathname, body, sessionToken, invalidateReplay);
                    }
                    json(status());
                } catch (error) {
                    respond(400, 'text/plain; charset=utf-8', String(error));
                }
            }).catch(error =>
                respond(400, 'text/plain; charset=utf-8', String(error)));
            lifecycle.trackCommand(pending);
            return;
        }
        if (pathname.startsWith('/api/replay/audio/')) {
            // No arbitrary filesystem paths, cross-origin embeds or stale epochs.
            if (request.headers.host !== `${HOST}:${PORT}` ||
                request.headers['sec-fetch-site'] === 'cross-site') {
                respond(403, 'text/plain', 'Forbidden');
            } else if (reconstruction) {
                try { reconstruction.serve(request, response, request.url ?? ''); }
                catch (error) { invalidateReplay(error); respond(404,'text/plain','Audio unavailable'); }
            } else if (versionedAudio.active) {
                versionedAudio.serve(request, response, request.url ?? '');
            } else if (audioSource === null) {
                respond(404, 'text/plain', 'Audio unavailable');
            } else {
                audioSource.serve(request, response, pathname);
            }
            return;
        }
        if (request.method !== 'GET') {
            respond(405, 'text/plain', 'GET required', 'GET');
            return;
        }
        if (pathname === '/') {
            respond(200, 'text/html; charset=utf-8', files.html);
        } else if (pathname === '/s3-dashboard.js') {
            respond(200, 'text/javascript; charset=utf-8', files.dashboardJs);
        } else if (pathname === '/s3-dashboard-offline-replay.js') {
            respond(200, 'text/javascript; charset=utf-8', files.replayJs);
        } else if (pathname === '/api/state') {
            const frame = currentReconstructionFrame();
            json(dashboardFrame(frame,frame ? frame.snapshot : replay?.snapshot() ?? null));
        } else if (pathname.startsWith('/api/replay/artwork/')) {
            // Composite URLs additionally bind the active segment and seek epoch.
            // No stale segment result may become an observation of another source.
            let image: S3RecordedArtworkImage | null = null;
            if (reconstruction) {
                const m = /^\/api\/replay\/artwork\/([1-9][0-9]*)\/([0-9]+)\/([a-f0-9-]{36})\/([^/]+)$/.exec(pathname);
                if (m && m[1] === String(sessionToken) && Number.isSafeInteger(Number(m[2]))) {
                    try {
                        const catalog = reconstruction.artworkCatalog(m[3],Number(m[2]));
                        if (catalog) image = replayArtwork('/api/replay/artwork/'+sessionToken+'/'+m[4],sessionToken,catalog,null);
                    } catch (error) { invalidateReplay(error); }
                }
            } else if (RECORDED_ART_URL.test(pathname) || ART_URL.test(pathname)) {
                image = replayArtwork(pathname,sessionToken,recorded,metadata);
            }
            if (image === null) respond(404, 'text/plain', 'Artwork unavailable');
            else respond(200, image.mimeType, image.bytes);
        } else if (pathname === '/api/replay/recordings') {
            try {
                const recordings = listS3DashboardRecordings(ROOT,true);
                let reconstructions: {name:string;reconstructionId:string;bytes:number}[] = [];
                try { reconstructions = scanS3Reconstructions(ROOT).entries.map(({name,reconstructionId,bytes})=>({name,reconstructionId,bytes})); }
                catch (error) { console.warn('R8C reconstruction catalog unavailable:',String(error)); }
                json({recordings,reconstructions});
            } catch (error) { respond(503, 'text/plain', String(error)); }
        } else if (pathname === '/api/replay/status') {
            json(status());
        } else if (pathname === '/favicon.ico') {
            respond(204, 'text/plain', '');
        } else {
            respond(404, 'text/plain', 'Not found');
        }
    });

    function status() {
        const frame = currentReconstructionFrame();
        const snapshot = frame ? frame.snapshot : replay?.snapshot() ?? null;
        const playback = transport?.snapshot() ?? null;
        const compositeAudio = reconstruction?.audioState(playback) ?? null;
        checkAudioBinding();
        const audioPlan = compositeAudio?.plans.saved ?? planS3ReplayAudio(sessionToken, currentFile, playback,
            audioSource?.status ?? null, audioBinding);
        checkManual();
        const previewPlan = manualCurrent && !manualSaving ? planS3ReplayAudio(sessionToken, currentFile, playback,
            audioSource?.status ?? null, { sessionToken, sync: manualCurrent.sync }) : null;
        const manualPreview = manualId === null ? null : {
            mode: 'preview_only', previewId: manualId,
            state: manualSaving ? 'saving' : manualCurrent ? 'ready' : 'validating',
            revision: manualCurrent?.revision ?? null,
            draft: manualCurrent?.draft ?? null,
            automaticProposal: manualAutomaticProposal,
            audioPlan: previewPlan
        };
        return {
            filename: currentFile,
            loaded: replay !== null || reconstruction !== null,
            replayStorage: replay === null && reconstruction === null ? null : 'indexed',
            replayIndexBytes: reconstruction?.replay.indexBytes ?? replay?.indexBytes ?? 0,
            reconstruction: frame?.diagnostic ?? null,
            trackRecovery: summarizeS3TrackRecovery(reconstruction?reconstruction.replay.trackRecoveryReports.map(s=>s.report):replay?[replay.trackRecovery]:[]),
            recordingEnd: replay === null ? null :
                replay.hasFinalFinishMarker ? 'finish_marker_present' : 'finish_marker_missing',
            sessionToken,
            snapshot,
            dashboard: dashboardFrame(frame,snapshot),
            metadataSummary: frame ? frame.catalog?.summary ?? null : recorded?.summary ?? metadata?.summary ?? null,
            recordedCompanionSummary: frame ? frame.catalog?.summary ?? null : recordedSummary,
            metadataError: frame ? frame.snapshot && !frame.catalog ? 'Optional segment metadata unavailable' : null : metadataError,
            // Availability, not a claim that a browser is currently audible.
            audioIncluded: audioPlan.state !== 'unavailable',
            audioPlan,
            manualPreview,
            savedCalibration: audioBinding?.sync.calibration ?? null,
            audioSource: audioSource?.status ?? null,
            versionedAudio: compositeAudio ?? versionedAudio.status(playback),
            playbackState: transportError !== null ? 'error' : playback?.state ?? 'unloaded',
            playbackSpeed: playback?.speed ?? 1,
            transportError,
            sourceConnection: false
        };
    }

    // Acquire before the first actual HTTP listener. Offline-only tests do
    // not own the production gate, and startup contention admits no replay.
    // The desktop launcher owns this configuration. No management request
    // supplies a settings or decoder path; missing/invalid launch configuration
    // disables repair admission while preserving legacy replay and recovery.
    const settingsFile = process.argv.includes('--desktop') ? process.env[S3_DESKTOP_LIBRARY_SETTINGS] : undefined;
    const repairConfiguration = settingsFile && path.isAbsolute(settingsFile) && settingsFile.length <= 4096 &&
        !/[\x00-\x1f\x7f]/.test(settingsFile) ? {settingsFile: path.resolve(settingsFile), decoderDirectory} : undefined;
    const ownership = await acquireS3DashboardProcessOwnership();
    const management = new S3DashboardManagementLifecycle(ROOT, ownership, lifecycle, unloadReplay, cancelVersionedAudio, repairConfiguration);
    try {
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(PORT, HOST, () => {
                server.off('error', reject);
                resolve();
            });
        });
    } catch (error) {
        desktopStopping = true;
        await management.beginShutdown();
        await ownership.release(() => { management.assertShutdownDrained(); assert.ok(!server.listening); });
        throw error;
    }
    // Server advances playback independently of browser connections and polls.
    const transportTimer = setInterval(() => {
        try {
            if (!management.replayAllowed || transport?.snapshot().state !== 'playing') return;
            ownership.verify();
            transport.tick();
        } catch (error) { invalidateReplay(error); }
    }, 20);
    const cleanup = async (): Promise<void> => {
        clearInterval(transportTimer);
        await management.beginShutdown();
        await ownership.release(() => {
            management.assertShutdownDrained();
            assert.ok(desktopStopping && !server.listening, 'Replay listener not drained.');
        });
    };
    // Desktop EOF/quit and ordinary Ctrl+C use the same cooperative drain.
    const input = process.argv.includes('--desktop') ?
        require('node:readline').createInterface({ input: process.stdin }) : null;
    const stop = (): void => {
        if (desktopStopping) return;
        desktopStopping = true;
        input?.close();
        clearInterval(transportTimer);
        // Stop accepting new work and close network streams, not save workers.
        void management.beginShutdown();
        server.close();
        server.closeAllConnections();
    };
    input?.on('line', (line: string) => { if (line.trim().toLowerCase() === 'quit') stop(); });
    input?.on('close', stop);
    process.on('SIGINT', stop);
    let resolveStopped!: () => void, rejectStopped!: (error: unknown) => void;
    const stopped = new Promise<void>((resolve, reject) => { resolveStopped = resolve; rejectStopped = reject; });
    void stopped.catch(() => {});
    server.once('close', () => {
        desktopStopping = true;
        input?.close();
        void cleanup().then(() => {
            process.off('SIGINT', stop);
            console.log('F9C9B offline dashboard shutdown complete.');
            resolveStopped();
        }).catch(error => {
            console.error('F9C9B shutdown failed:', String(error)); process.exitCode = 1;
            rejectStopped(error);
        });
    });
    console.log(`F9C5A2 offline dashboard: http://${HOST}:${PORT}`);
    console.log(`No SC Live 4 connection. Read-only recordings from ${ROOT}.`);
    console.log('Recorded SD snapshots are display-only; local backup is legacy fallback only.');
    console.log('Use Ctrl+C to stop the offline dashboard.');
    // Activate a normal paused telemetry transport using only the protected
    // segment capability. The shared audio is admitted by the existing service.
    const openIndividualCalibration:S3OfflineReplayDashboardControl['management']['openIndividualCalibration']=(id,name,start)=>
        management.openIndividualCalibration(id,name,start,context=>{
            assert.ok(!replay&&!transport&&!versionedAudio.active,'individual_calibration_previous_replay_not_drained');
            context.verify();const admission=prepareS3DashboardReplay(ROOT,context.name);
            assert.equal(admission.session.fullPath,context.recording);
            admission.replay.assertIndexedSourceBinding(context.telemetryIdentity);
            const nextTransport=new StageS3OfflineReplayTransport(admission.replay);
            admission.verify();context.verify();
            versionedAudio.startReconstruction(context,sessionToken);
            assert.ok(versionedAudio.status(nextTransport.snapshot())?.preview,'individual_calibration_preview_unavailable');
            replay=admission.replay;transport=nextTransport;selectedRecording=context.recording;currentFile=context.name;transportError=null;
            try{recorded=new StageS3OfflineRecordingDisplayCatalog(context.recording,true);recordedSummary=recorded.summary;}
            catch{recorded=null;recordedSummary=null;metadataError='Optional replay metadata unavailable';}
            return sessionToken;
        });
    // Only trusted code in this backend process receives the control. No
    // HTTP route can invoke these methods or supply exclusive-access evidence.
    return Object.freeze({management: Object.freeze({inspect: management.inspect.bind(management),
        assessRepair: management.assessRepair.bind(management), previewArtworkRepair: management.previewArtworkRepair.bind(management),
        archivedRecordings: management.archivedRecordings.bind(management),
        trackRecoverySegments: management.trackRecoverySegments.bind(management),
        previewTrackRecovery: management.previewTrackRecovery.bind(management),
        reconstructionSources: management.reconstructionSources.bind(management),
        reconstructionPreview: management.reconstructionPreview.bind(management),
        closeReconstructionAudition: management.closeReconstructionAudition.bind(management),
        applyReconstructionCalibrations: management.applyReconstructionCalibrations.bind(management),
        openIndividualCalibration, finishIndividualCalibration:(id:string,token:number,revision:number|null)=>
            management.finishIndividualCalibration(id,token,revision,(t,r)=>versionedAudio.acceptReconstruction(t,r)),
        execute: management.execute.bind(management)}), stop, stopped});
}

if (require.main === module) {
    void runS3OfflineReplayDashboard().then(control => {
        // Direct CLI / legacy diagnostic launches have no inherited IPC.
        // Only the owned desktop child exposes this private control channel.
        if (control && process.argv.includes('--desktop') && process.send && process.connected)
            attachS3DashboardManagementChannel(control);
    }).catch(error => {
        console.error('F9C5A2 offline dashboard FAILED:', error);
        process.exitCode = 1;
    });
}
