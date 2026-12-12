import * as assert from 'node:assert/strict';
import { audioToTelemetryNs, telemetryToAudioNs } from './s3-recording-sync-contract';
import type { S3RecordingSync } from './s3-recording-sync-contract';
import type { S3ReplayAudioStatus } from './s3-offline-replay-audio-source';
import type { S3ReplayTransportSnapshot } from './s3-offline-replay-transport';

// F9C8D3A: project the existing authoritative telemetry clock onto a
// separately validated WAV. No disk access, browser operations, hashing,
// transport mutation, clock promotion or calibration writes on this path.
const BILLION = 1_000_000_000n;

// Only construct this binding from a successful session-scoped validation
// or acceptance result. File integrity remains the calibration workflow's
// responsibility; matching filenames alone is NOT validation.
export type S3ValidatedAudioBinding = Readonly<{
    sessionToken: number;
    sync: S3RecordingSync;
}>;

export type S3ReplayAudioPlan = Readonly<{
    sessionToken: number;
    state: 'unavailable' | 'before_audio' | 'within_audio' | 'after_audio';
    reason: string | null;
    url: string | null;
    targetSeconds: number | null;
    durationSeconds: number | null;
    playbackRate: number | null;
    shouldPlay: boolean;
}>;

function unavailable(sessionToken: number, reason: string): S3ReplayAudioPlan {
    return Object.freeze({
        sessionToken, state: 'unavailable', reason,
        url: null, targetSeconds: null, durationSeconds: null,
        playbackRate: null, shouldPlay: false
    });
}

export function planS3ReplayAudio(
    sessionToken: number,
    recordingFilename: string | null,
    transport: S3ReplayTransportSnapshot | null,
    audio: S3ReplayAudioStatus | null,
    binding: S3ValidatedAudioBinding | null
): S3ReplayAudioPlan {
    if (!Number.isSafeInteger(sessionToken) || sessionToken <= 0 || !transport || !recordingFilename)
        return unavailable(sessionToken, 'no_active_transport');
    if (!audio || audio.status !== 'available' || audio.format === null ||
        audio.filename === null || audio.url !== `/api/replay/audio/${sessionToken}`)
        return unavailable(sessionToken, 'no_current_audio_source');
    if (!binding || binding.sessionToken !== sessionToken)
        return unavailable(sessionToken, 'no_current_validated_calibration');

    try {
        const { sync } = binding;
        const format = audio.format;
        // Guard the join between the validated calibration, transport and
        // current WAV. Actual hash verification happened outside this clock.
        assert.equal(sync.format, 'StageS3-recording-sync');
        assert.equal(sync.version, 1);
        assert.equal(sync.telemetry.filename, recordingFilename);
        assert.equal(BigInt(sync.telemetry.durationNs), transport.durationNs);
        assert.equal(sync.wav.filename, audio.filename);
        assert.equal(sync.wav.bytes, format.fileBytes);
        assert.equal(sync.wav.sampleRate, format.sampleRate);
        assert.equal(sync.wav.sampleFrames, format.sampleFrames);
        assert.ok(Number.isSafeInteger(format.sampleRate) && format.sampleRate > 0);
        assert.ok(Number.isSafeInteger(format.sampleFrames) && format.sampleFrames > 0);
        assert.ok(transport.elapsedNs >= 0n && transport.elapsedNs <= transport.durationNs);
        assert.ok(['paused', 'playing', 'ended'].includes(transport.state));
        assert.ok([0.25, 0.5, 1, 2, 4].includes(transport.speed));

        const audioEndNs = BigInt(format.sampleFrames) * BILLION / BigInt(format.sampleRate);
        const durationSeconds = format.sampleFrames / format.sampleRate;
        assert.ok(audioEndNs > 0n);
        // Use the established contract for signed offsets and drift. Its
        // conversion deliberately does not clamp, so overlap is enforced here.
        const start = audioToTelemetryNs(0n, sync.calibration);
        const end = audioToTelemetryNs(audioEndNs, sync.calibration);
        assert.ok(end > start && end > 0n && start < transport.durationNs);
        const rate = transport.speed / (1 + sync.calibration.rateCorrectionPpb / 1e9);
        assert.ok(Number.isFinite(rate) && rate > 0);

        let state: S3ReplayAudioPlan['state'];
        let targetSeconds: number;
        if (transport.elapsedNs < start) {
            state = 'before_audio';
            targetSeconds = 0;
        } else if (transport.elapsedNs >= end) {
            state = 'after_audio';
            targetSeconds = durationSeconds;
        } else {
            state = 'within_audio';
            const ns = telemetryToAudioNs(transport.elapsedNs, sync.calibration);
            targetSeconds = Math.min(durationSeconds, Math.max(0, Number(ns) / 1e9));
        }
        return Object.freeze({
            sessionToken, state, reason: null, url: audio.url,
            targetSeconds, durationSeconds, playbackRate: rate,
            shouldPlay: state === 'within_audio' && transport.state === 'playing' &&
                transport.elapsedNs < transport.durationNs && targetSeconds < durationSeconds
        });
    } catch {
        return unavailable(sessionToken, 'audio_clock_binding_or_timing_invalid');
    }
}

// Deterministic projection tests. Fixtures are in memory only: these tests
// do not assert that a real WAV or sync.json has passed integrity validation.
function test(): void {
    const token = 7;
    const filename = 'StageS3-test.jsonl';
    const audio: S3ReplayAudioStatus = {
        status: 'available', reason: null, filename: 'Original mix.wav',
        url: '/api/replay/audio/7',
        format: {
            encoding: 'PCM_INTEGER', channels: 2, sampleRate: 48000,
            bitsPerSample: 16, blockAlign: 4, byteRate: 192000, dataOffset: 44,
            dataBytes: 5_760_000, sampleFrames: 1_440_000, durationSeconds: 30,
            fileBytes: 5_760_044
        }
    };
    const sync: S3RecordingSync = {
        format: 'StageS3-recording-sync', version: 1,
        telemetry: { filename, bytes: 500, sha256: 'a'.repeat(64), durationNs: '40000000000', events: 12 },
        wav: {
            filename: 'Original mix.wav', bytes: 5_760_044,
            sha256: 'b'.repeat(64), sampleRate: 48000, sampleFrames: 1_440_000
        },
        calibration: { method: 'fader_transition_estimate', offsetNs: '2756099350', rateCorrectionPpb: 0 }
    };
    const binding: S3ValidatedAudioBinding = { sessionToken: token, sync };
    const snap = (elapsedNs: bigint, state: S3ReplayTransportSnapshot['state'] = 'playing',
        speed: S3ReplayTransportSnapshot['speed'] = 1): S3ReplayTransportSnapshot =>
    ({ elapsedNs, durationNs: 40n * BILLION, state, speed });
    const plan = (s: S3ReplayTransportSnapshot, b: S3ValidatedAudioBinding | null = binding) =>
        planS3ReplayAudio(token, filename, s, audio, b);
    const start = BigInt(sync.calibration.offsetNs);
    assert.equal(plan(snap(0n)).state, 'before_audio');
    assert.equal(plan(snap(start - 1n)).shouldPlay, false);
    assert.equal(plan(snap(start)).state, 'within_audio');
    assert.equal(plan(snap(start)).targetSeconds, 0);
    assert.equal(plan(snap(start)).shouldPlay, true);
    assert.equal(plan(snap(start + 10n * BILLION)).targetSeconds, 10);
    assert.equal(plan(snap(start + 30n * BILLION - 1n)).state, 'within_audio');
    assert.equal(plan(snap(start + 30n * BILLION)).state, 'after_audio');
    assert.equal(plan(snap(start + 30n * BILLION)).shouldPlay, false);
    assert.equal(plan(snap(40n * BILLION, 'ended')).targetSeconds, 30);
    console.log('F9C8D3A positive offset, pre-roll, audio start and end boundaries: PASS');

    const position = start + 5n * BILLION;
    assert.equal(plan(snap(position, 'paused')).targetSeconds, 5);
    assert.equal(plan(snap(position, 'paused')).shouldPlay, false);
    assert.equal(plan(snap(position)).shouldPlay, true);
    assert.equal(plan(snap(position - 2n * BILLION)).targetSeconds, 3);
    assert.equal(plan(snap(0n, 'paused')).shouldPlay, false);
    for (const speed of [0.25, 0.5, 1, 2, 4] as const) {
        assert.equal(plan(snap(position, 'playing', speed)).playbackRate, speed);
        assert.equal(plan(snap(position, 'playing', speed)).targetSeconds, 5);
    }
    // Telemetry may end before the WAV. Never continue audio past replay end.
    const longerSync: S3RecordingSync = {
        ...sync,
        calibration: { method: 'manual_offset', offsetNs: '20000000000', rateCorrectionPpb: 0 }
    };
    assert.equal(plan(snap(40n * BILLION, 'ended'), { sessionToken: token, sync: longerSync }).shouldPlay, false);
    console.log('F9C8D3A pause, resume, backward seek, restart and all transport speeds: PASS');

    const negative = {
        ...sync, calibration: {
            method: 'manual_offset' as const,
            offsetNs: '-2000000000', rateCorrectionPpb: 0
        }
    };
    assert.equal(plan(snap(0n), { sessionToken: token, sync: negative }).targetSeconds, 2);
    for (const correction of [-100000, 100000]) {
        const drift = {
            ...sync, calibration: {
                method: 'manual_two_point' as const,
                offsetNs: '-500000000', rateCorrectionPpb: correction
            }
        };
        const mapped = audioToTelemetryNs(10n * BILLION, drift.calibration);
        const p = plan(snap(mapped, 'playing', 2), { sessionToken: token, sync: drift });
        assert.equal(p.targetSeconds, 10);
        assert.ok(Math.abs(p.playbackRate! - 2 / (1 + correction / 1e9)) < 1e-12);
    }
    console.log('F9C8D3A signed offsets and inverse rate correction: PASS');

    const refused = (p: S3ReplayAudioPlan): void => {
        assert.equal(p.state, 'unavailable'); assert.equal(p.shouldPlay, false);
        assert.equal(p.url, null); assert.equal(p.targetSeconds, null);
    };
    refused(plan(snap(position), null));
    refused(plan(snap(position), { ...binding, sessionToken: token - 1 }));
    refused(planS3ReplayAudio(token, filename, snap(position), null, binding));
    refused(planS3ReplayAudio(token, filename, null, audio, binding));
    refused(planS3ReplayAudio(token, filename, snap(position), { ...audio, url: '/api/replay/audio/6' }, binding));
    refused(planS3ReplayAudio(token, 'Other.jsonl', snap(position), audio, binding));
    refused(plan(snap(position), { ...binding, sync: { ...sync, wav: { ...sync.wav, bytes: 1 } } }));
    refused(plan(snap(position), { ...binding, sync: { ...sync, wav: { ...sync.wav, sampleRate: 44100 } } }));
    refused(plan(snap(position), { ...binding, sync: { ...sync, wav: { ...sync.wav, sampleFrames: 100 } } }));
    refused(plan(snap(position), { ...binding, sync: { ...sync, telemetry: { ...sync.telemetry, durationNs: '1' } } }));
    refused(plan(snap(position), { ...binding, sync: { ...sync, calibration: { ...sync.calibration, offsetNs: '40000000000' } } }));
    refused(plan(snap(position), { ...binding, sync: { ...sync, calibration: { ...sync.calibration, rateCorrectionPpb: 9000000 } } }));
    console.log('F9C8D3A missing calibration, stale session and incompatible audio refusal: PASS (hardware NONE)');
}

if (require.main === module) {
    try { test(); }
    catch (error) { console.error('F9C8D3A audio clock FAILED:', error); process.exitCode = 1; }
}
