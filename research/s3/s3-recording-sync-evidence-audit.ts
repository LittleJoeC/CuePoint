import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { extractS3RecordingActionTimeline } from './s3-recording-action-timeline';
import type { S3RecordingActionTimeline, S3SourceMotionEvent, S3BeatTimelinePoint } from './s3-recording-action-timeline';
import { buildS3RecordingAnalysisWaveform } from './s3-recording-waveform';
import type { S3Waveform, S3AnalysisWaveform } from './s3-recording-waveform';
import { discoverS3RecordingWav } from './s3-recording-wav-discovery';
import { readS3RecordingSync, audioToTelemetryNs } from './s3-recording-sync-contract';
import type { S3RecordingSync } from './s3-recording-sync-contract';
import { estimateS3RecordingOffset } from './s3-recording-offset-estimator';
import type { S3OffsetEstimate } from './s3-recording-offset-estimator';

// F9C8D5A: read-only evidence audit, not an automatic calibration decision.
// Peak boundaries are threshold-dependent, not authenticated sound events.
// Existing sync is used ONLY for retrospective comparison, never candidate generation.
const DECKS = ['A', 'B', 'C', 'D'] as const;
type Deck = typeof DECKS[number];
const THRESHOLDS = [-80, -60, -40] as const;
const HOLD_SECONDS = .35;
const MAX_BIN_SECONDS = .05;
const MAX_EDGES = 256;
const MAX_INTERVAL_ERROR_SECONDS = .25;
const MAX_REPORT = 12;
type Edge = Readonly<{ seconds: number; frame: number; active: boolean }>;
type SourceEdge = Readonly<{
    deck: Deck; seconds: number; timeNs: string; previousTimeNs: string;
    confirmedTimeNs: string; active: boolean; samplesRaw: number; sampleRateHz: number | null;
    fader: number | null; crossfader: number | null
}>;
type SourceInterval = Readonly<{ deck: Deck; start: number; end: number }>;
function stamp(file: string): string {
    const s = fs.lstatSync(file, { bigint: true });
    assert.ok(s.isFile() && !s.isSymbolicLink());
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
}
function boundaries(wave: S3AnalysisWaveform, thresholdDb: number) {
    const level = wave.levels[0], f = wave.format;
    const binSeconds = level.framesPerBin / f.sampleRate;
    if (binSeconds > MAX_BIN_SECONDS) return { status: 'resolution_insufficient' as const, binSeconds, edges: [] as Edge[] };
    const threshold = 10 ** (thresholdDb / 20);
    const edges: Edge[] = [];
    let state: boolean | null = null, pending: boolean | null = null, firstFrame = 0;
    for (let i = 0; i < level.binCount; i++) {
        const frame = i * level.framesPerBin;
        const end = Math.min(f.sampleFrames, frame + level.framesPerBin);
        let peak = 0;
        for (let j = 0; j < f.channels * 2; j++) peak = Math.max(peak, Math.abs(level.peaks[i * f.channels * 2 + j]));
        const next = peak >= threshold;
        if (pending !== next) { pending = next; firstFrame = frame; }
        if (state !== next && (end - firstFrame) / f.sampleRate >= HOLD_SECONDS) {
            // The leading state is not a measured boundary: recording may start mid-song.
            if (state !== null) {
                if (edges.length === MAX_EDGES) return { status: 'dense_refused' as const, binSeconds, edges: [] as Edge[] };
                edges.push({ frame: firstFrame, seconds: firstFrame / f.sampleRate, active: next });
            }
            state = next;
        }
    }
    // No artificial stop at end of file.
    return { status: 'available' as const, binSeconds, edges };
}
function sourceEvidence(t: S3RecordingActionTimeline<Iterable<S3BeatTimelinePoint>>) {
    const edges: SourceEdge[] = [], intervals: SourceInterval[] = [];
    const counts = { A: 0, B: 0, C: 0, D: 0 };
    const valueAt = (lane: S3RecordingActionTimeline['mixer']['A'], at: S3SourceMotionEvent): number | null => {
        let lo = 0, hi = lane.length;
        const ns = BigInt(at.timeNs);
        while (lo < hi) {
            const mid = (lo + hi) >>> 1, p = lane[mid], n = BigInt(p.timeNs);
            if (n < ns || (n === ns && p.order <= at.order)) lo = mid + 1; else hi = mid;
        }
        return lo > 0 ? lane[lo - 1].value : null;
    };
    for (const deck of DECKS) {
        let start: number | null = null;
        for (const e of t.transport[deck]) {
            const seconds = Number(e.timeNs) / 1e9;
            if (e.kind === 'start_resume' || e.kind === 'pause_stop') {
                counts[deck]++;
                if (edges.length < MAX_EDGES) edges.push({
                    deck, seconds, timeNs: e.timeNs,
                    previousTimeNs: e.previousTimeNs, confirmedTimeNs: e.confirmedTimeNs,
                    active: e.kind === 'start_resume', samplesRaw: e.samplesRaw, sampleRateHz: e.sampleRateHz,
                    fader: t.mixerAssignmentRefused ? null : valueAt(t.mixer[deck], e), crossfader: valueAt(t.mixer.crossfader, e)
                });
            }
            if (e.kind === 'start_resume' && e.state === 'forward') start = seconds;
            else {
                if (e.kind === 'pause_stop' && start !== null && seconds > start && intervals.length < MAX_EDGES)
                    intervals.push({ deck, start, end: seconds });
                // Gaps, jumps, reversals and initial observations break the interval.
                start = null;
            }
        }
    }
    const dense = Object.values(counts).reduce((a, b) => a + b, 0) > MAX_EDGES;
    return { counts, dense, edges: dense ? [] : edges.sort((a, b) => a.seconds - b.seconds), intervals: dense ? [] : intervals };
}
// Blind hypotheses from complete forward source intervals and complete WAV
// active intervals of similar length. Not a confidence score or acceptance.
function hypotheses(source: readonly SourceInterval[], audio: readonly Edge[]) {
    const matches: {
        deck: Deck; sourceStart: number; sourceEnd: number; audioStart: number; audioEnd: number;
        offsetSeconds: number; edgeDisagreementMs: number
    }[] = [];
    let total = 0;
    for (let i = 0; i + 1 < audio.length; i++) {
        const a = audio[i], b = audio[i + 1];
        if (!a.active || b.active) continue;
        for (const s of source) {
            const x = s.start - a.seconds, y = s.end - b.seconds;
            const disagreement = Math.abs(x - y);
            if (disagreement > MAX_INTERVAL_ERROR_SECONDS) continue;
            total++;
            matches.push({
                deck: s.deck, sourceStart: s.start, sourceEnd: s.end, audioStart: a.seconds,
                audioEnd: b.seconds, offsetSeconds: (x + y) / 2, edgeDisagreementMs: disagreement * 1000
            });
        }
    }
    matches.sort((a, b) => a.edgeDisagreementMs - b.edgeDisagreementMs);
    return { total, reported: matches.slice(0, MAX_REPORT) };
}
function compareReference(sync: S3RecordingSync, edges: readonly SourceEdge[], audio: readonly Edge[], blind: ReturnType<typeof hypotheses>) {
    const projected = audio.map(a => ({
        ...a, telemetrySeconds: Number(audioToTelemetryNs(
            BigInt(Math.round(a.seconds * 1e9)), sync.calibration)) / 1e9
    }));
    return {
        // Independent closest edges for inspection only; not one-to-one matching.
        nearestSameDirection: edges.map(e => {
            let nearest: typeof projected[number] | null = null;
            for (const a of projected) if (a.active === e.active &&
                (nearest === null || Math.abs(a.telemetrySeconds - e.seconds) < Math.abs(nearest.telemetrySeconds - e.seconds))) nearest = a;
            return {
                deck: e.deck, sourceSeconds: e.seconds, active: e.active,
                audioSeconds: nearest?.seconds ?? null, deltaMs: nearest ? (e.seconds - nearest.telemetrySeconds) * 1000 : null
            };
        }),
        blindOffsetErrorsMs: sync.calibration.rateCorrectionPpb === 0 ? blind.reported.map(h =>
            (h.offsetSeconds - Number(sync.calibration.offsetNs) / 1e9) * 1000) : null
    };
}
// D5B: conservative research policy, not an accepted calibration. Thresholds
// are provisional. Agreement is not a measurement of absolute timing error.
const MAX_EDGE_DISAGREEMENT_MS = 50;
const MAX_THRESHOLD_SPREAD_MS = 50;
const MAX_METHOD_DISAGREEMENT_MS = 100;
const MIN_OPEN_FADER = 0.01;
type BlindThreshold = ReturnType<typeof boundaries> & {
    thresholdDb: number; hypotheses: ReturnType<typeof hypotheses>
};
type Candidate = Readonly<{
    status: 'candidate' | 'insufficient' | 'ambiguous' | 'refused';
    reason: string; offsetSeconds: number | null;
}>;
function candidate(status: Candidate['status'], reason: string, offsetSeconds: number | null = null): Candidate {
    return { status, reason, offsetSeconds };
}
function transportCandidate(source: ReturnType<typeof sourceEvidence>, blind: readonly BlindThreshold[], mixerRefused: boolean): Candidate {
    if (source.dense || mixerRefused) return candidate('refused', 'unreliable_source_or_mixer_evidence');
    if (blind.length !== THRESHOLDS.length || blind.some((b, i) => b.thresholdDb !== THRESHOLDS[i] || b.status !== 'available'))
        return candidate('refused', 'threshold_evidence_unavailable');
    if (blind.some(b => b.hypotheses.total > 1)) return candidate('ambiguous', 'multiple_transport_hypotheses');
    if (blind.every(b => b.hypotheses.total === 0)) return candidate('insufficient', 'no_matching_transport_interval');
    if (blind.some(b => b.hypotheses.total !== 1 || b.hypotheses.reported.length !== 1))
        return candidate('ambiguous', 'thresholds_do_not_all_identify_a_unique_interval');
    const matches = blind.map(b => b.hypotheses.reported[0]);
    const first = matches[0];
    if (matches.some(m => m.deck !== first.deck || m.sourceStart !== first.sourceStart || m.sourceEnd !== first.sourceEnd))
        return candidate('ambiguous', 'thresholds_disagree_on_source_interval');
    const start = source.edges.find(e => e.deck === first.deck && e.seconds === first.sourceStart && e.active);
    const end = source.edges.find(e => e.deck === first.deck && e.seconds === first.sourceEnd && !e.active);
    // Open faders are necessary but not sufficient evidence of audible output.
    // Crossfader extremes or missing positions are not modeled in this policy.
    if (!start || !end || [start, end].some(e => e.fader === null || e.fader <= MIN_OPEN_FADER ||
        e.crossfader === null || e.crossfader <= .1 || e.crossfader >= .9))
        return candidate('insufficient', 'source_interval_not_admitted_by_mixer_guard');
    if (matches.some(m => !Number.isFinite(m.offsetSeconds) || !Number.isFinite(m.edgeDisagreementMs) ||
        m.edgeDisagreementMs > MAX_EDGE_DISAGREEMENT_MS))
        return candidate('ambiguous', 'start_stop_disagreement');
    const offsets = matches.map(m => m.offsetSeconds).sort((a, b) => a - b);
    if ((offsets[2] - offsets[0]) * 1000 > MAX_THRESHOLD_SPREAD_MS)
        return candidate('ambiguous', 'threshold_offset_disagreement');
    return candidate('candidate', 'three_threshold_consensus_open_fader_guard', offsets[1]);
}
function faderCandidate(fader: S3OffsetEstimate): Candidate {
    if (fader.status !== 'estimated') return candidate(fader.status, fader.reason ?? 'no_fader_estimate');
    if (!fader.calibration || fader.calibration.method !== 'fader_transition_estimate' ||
        fader.calibration.rateCorrectionPpb !== 0)
        return candidate('refused', 'unsupported_fader_calibration');
    const offset = Number(fader.calibration.offsetNs) / 1e9;
    return Number.isFinite(offset) ? candidate('candidate', 'existing_fader_estimator', offset) :
        candidate('refused', 'invalid_fader_offset');
}
function combine(transport: Candidate, fader: Candidate) {
    const result = (status: Candidate['status'], reason: string, method: 'transport' | 'fader' | null = null,
        offsetSeconds: number | null = null, disagreementMs: number | null = null) => ({ status, reason, method, offsetSeconds, disagreementMs });
    if (transport.status === 'refused' || fader.status === 'refused') return result('refused', 'method_refused');
    if (transport.status === 'ambiguous' || fader.status === 'ambiguous') return result('ambiguous', 'method_ambiguous');
    if (transport.status === 'candidate' && fader.status === 'candidate') {
        const disagreementMs = Math.abs(transport.offsetSeconds! - fader.offsetSeconds!) * 1000;
        if (disagreementMs > MAX_METHOD_DISAGREEMENT_MS) return result('ambiguous', 'methods_disagree', null, null, disagreementMs);
        // Do not average estimates with unknown, potentially different biases.
        return result('candidate', 'methods_agree_transport_selected', 'transport', transport.offsetSeconds, disagreementMs);
    }
    if (transport.status === 'candidate') return result('candidate', 'transport_only', 'transport', transport.offsetSeconds);
    if (fader.status === 'candidate') return result('candidate', 'fader_only', 'fader', fader.offsetSeconds);
    return result('insufficient', 'neither_method_has_evidence');
}
// F9C8D5E1: reuse the verified D5B policy without a reference calibration.
export function evaluateS3TransportEvidence(t: S3RecordingActionTimeline<Iterable<S3BeatTimelinePoint>>, wave: S3AnalysisWaveform) {
    const source = sourceEvidence(t);
    const blind = THRESHOLDS.map(thresholdDb => {
        const a = boundaries(wave, thresholdDb);
        return { thresholdDb, ...a, hypotheses: hypotheses(source.intervals, a.edges) };
    });
    const transport = transportCandidate(source, blind, t.mixerAssignmentRefused);
    return { source, blind, transport };
}
// The dedicated fader estimate retains its original admission rules.
export function evaluateS3FaderEvidence(estimate: S3OffsetEstimate): Candidate {
    return faderCandidate(estimate);
}
function audit(recording: string) {
    const root = path.dirname(path.dirname(recording));
    const found = discoverS3RecordingWav(root, recording);
    assert.ok(found.status === 'available' && found.selectedPath && found.selected, found.reason ?? 'No unambiguous WAV.');
    const wav = found.selectedPath, before = [stamp(recording), stamp(wav)];
    const t = extractS3RecordingActionTimeline(recording, 'compact'), wave = buildS3RecordingAnalysisWaveform(root, recording);
    const { source, blind, transport } = evaluateS3TransportEvidence(t, wave);
    const faderEstimate = estimateS3RecordingOffset(root, recording);
    const fader = evaluateS3FaderEvidence(faderEstimate);
    const proposal = combine(transport, fader);
    // The entire blind result is computed before reading the saved calibration.
    const saved = readS3RecordingSync(root, recording);
    const after = discoverS3RecordingWav(root, recording);
    assert.ok(after.status === 'available' && after.selectedPath === wav);
    assert.deepEqual([stamp(recording), stamp(wav)], before, 'Recording inputs changed during audit.');
    return {
        recording: path.basename(recording), wav: wave.filename, telemetrySeconds: Number(t.durationNs) / 1e9,
        wavSeconds: wave.format.durationSeconds, peakHoldSeconds: HOLD_SECONDS,
        source, mixerAssignmentRefused: t.mixerAssignmentRefused,
        reference: { status: saved.status, reason: saved.reason, calibration: saved.sync?.calibration ?? null },
        thresholds: blind.map(b => ({
            ...b, referenceComparison: saved.status === 'available' && saved.sync ?
                compareReference(saved.sync, source.edges, b.edges, b.hypotheses) : null
        })),
        researchPolicy: {
            transport, fader, faderEvidence: {
                audioMarkers: faderEstimate.audioMarkers,
                telemetryMarkers: faderEstimate.telemetryMarkers, maxResidualMs: faderEstimate.maxResidualMs
            },
            proposal, referenceErrorMs: proposal.offsetSeconds !== null && saved.status === 'available' &&
                saved.sync?.calibration.rateCorrectionPpb === 0 ?
                (proposal.offsetSeconds - Number(saved.sync.calibration.offsetNs) / 1e9) * 1000 : null
        },
        decision: 'diagnostic_only_no_calibration_selected_or_written'
    };
}
function test(): void {
    // 10 ms native bins. Include a short transient that must not create a boundary.
    const rate = 8000, framesPerBin = 80, binCount = 600;
    const peaks = new Float32Array(binCount * 2);
    for (let i = 0; i < binCount; i++) if (i === 40 || (i >= 100 && i < 400)) { peaks[2 * i] = -.1; peaks[2 * i + 1] = .1; }
    const wave: S3Waveform = {
        filename: 'synthetic', format: {
            encoding: 'PCM_INTEGER', channels: 1,
            sampleRate: rate, bitsPerSample: 16, blockAlign: 2, byteRate: rate * 2, dataOffset: 44,
            dataBytes: binCount * framesPerBin * 2, sampleFrames: binCount * framesPerBin,
            durationSeconds: 6, fileBytes: 44 + binCount * framesPerBin * 2
        }, levels: [{ framesPerBin, binCount, peaks }]
    };
    const a = boundaries(wave, -60);
    assert.equal(a.status, 'available'); assert.deepEqual(a.edges.map(e => [e.seconds, e.active]), [[1, true], [4, false]]);
    assert.equal(boundaries({ ...wave, levels: [{ framesPerBin: 800, binCount: 60, peaks }] }, -60).status, 'resolution_insufficient');
    const always = new Float32Array(peaks.length).fill(.1);
    assert.deepEqual(boundaries({ ...wave, levels: [{ framesPerBin, binCount, peaks: always }] }, -60).edges, []);
    const h = hypotheses([{ deck: 'A', start: 3, end: 6 }, { deck: 'B', start: .5, end: 3.5 },
    { deck: 'C', start: 3, end: 8 }], a.edges);
    assert.equal(h.total, 2); assert.deepEqual(h.reported.map(x => x.offsetSeconds), [2, -.5]);
    assert.equal(hypotheses([], a.edges).total, 0);
    console.log('F9C8D5A held peak boundaries, recording-edge and coarse-resolution refusal, signed and ambiguous hypotheses: PASS (hardware NONE)');
}
function testPolicy(): void {
    const base = {
        deck: 'A' as const, sourceStart: 3, sourceEnd: 6, audioStart: 1, audioEnd: 4,
        offsetSeconds: 2, edgeDisagreementMs: 5
    };
    const blind: BlindThreshold[] = THRESHOLDS.map((thresholdDb, i) => ({
        thresholdDb, status: 'available',
        binSeconds: .01, edges: [] as Edge[], hypotheses: { total: 1, reported: [{ ...base, offsetSeconds: 2 + (i - 1) * .01 }] }
    }));
    const edge = (seconds: number, active: boolean): SourceEdge => ({
        deck: 'A', seconds, active,
        timeNs: String(seconds * 1e9), previousTimeNs: String(seconds * 1e9 - 1), confirmedTimeNs: String(seconds * 1e9 + 1),
        samplesRaw: 0, sampleRateHz: 44100, fader: .7, crossfader: .5
    });
    const source = {
        counts: { A: 2, B: 0, C: 0, D: 0 }, dense: false, edges: [edge(3, true), edge(6, false)],
        intervals: [{ deck: 'A' as const, start: 3, end: 6 }]
    };
    const t = transportCandidate(source, blind, false);
    assert.equal(t.offsetSeconds, 2); assert.equal(t.status, 'candidate');
    assert.equal(transportCandidate({ ...source, edges: source.edges.map(e => ({ ...e, fader: 0 })) }, blind, false).status, 'insufficient');
    assert.equal(transportCandidate(source, blind, true).status, 'refused');
    assert.equal(transportCandidate(source, blind.map(b => ({ ...b, hypotheses: { total: 2, reported: b.hypotheses.reported } })), false).status, 'ambiguous');
    assert.equal(transportCandidate(source, blind.map((b, i) => i === 2 ? { ...b, hypotheses: { total: 1, reported: [{ ...base, offsetSeconds: 2.2 }] } } : b), false).status, 'ambiguous');
    assert.equal(transportCandidate(source, blind.map((b, i) => i === 2 ? { ...b, hypotheses: { total: 1, reported: [{ ...base, edgeDisagreementMs: 51 }] } } : b), false).status, 'ambiguous');
    const none = candidate('insufficient', 'test'), f = candidate('candidate', 'test', 2.02);
    assert.equal(combine(t, none).method, 'transport'); assert.equal(combine(none, f).method, 'fader');
    assert.equal(combine(t, f).offsetSeconds, 2);
    assert.equal(combine(t, candidate('candidate', 'test', 2.2)).status, 'ambiguous');
    assert.equal(combine(t, candidate('ambiguous', 'test')).offsetSeconds, null);
    assert.equal(combine(t, candidate('refused', 'test')).offsetSeconds, null);
    assert.equal(combine(none, none).offsetSeconds, null);
    console.log('F9C8D5B threshold consensus, mixer guard, method fallback and conflict refusal: PASS (hardware NONE)');
}
if (require.main === module) {
    try {
        test();
        testPolicy();
        for (const arg of process.argv.slice(2)) console.log(JSON.stringify(audit(path.resolve(arg)), null, 2));
    } catch (error) { console.error('F9C8D5A evidence audit FAILED:', error); process.exitCode = 1; }
}
