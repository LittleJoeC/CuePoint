import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { extractS3RecordingActionTimeline } from './s3-recording-action-timeline';
import type { S3RecordingActionTimeline, S3SourceMotionState, S3BeatTimelinePoint } from './s3-recording-action-timeline';
import { buildS3RecordingAnalysisWaveform } from './s3-recording-waveform';
import type { S3Waveform, S3AnalysisWaveform } from './s3-recording-waveform';
import { discoverS3RecordingWav } from './s3-recording-wav-discovery';
import { readS3RecordingSync } from './s3-recording-sync-contract';

// S3-F9C8D5D: research-only potential master activity and boundary hypotheses.
// Model forward motion + known open faders, NOT measured audible master output.
// No crossfader assignment, gain/EQ/FX, cue monitoring or source audio inference.
// Preserve unknown evidence; never promote an initial observation to an edge.
// Read saved sync only AFTER blind candidates; never save or select calibration.
const DECKS = ['A', 'B', 'C', 'D'] as const;
type Deck = typeof DECKS[number];
type Activity = 'quiet' | 'active' | 'unknown';
const THRESHOLDS = [-80, -60, -40] as const;
const HOLD_NS = 350_000_000n;
// D5D2: bounded, explicitly provisional recovery of a measured start after
// a short UNKNOWN interruption. Never relabel the gap as quiet or move the edge.
const MAX_PRIOR_UNKNOWN_NS = 100_000_000n;
const MIN_RECOVERED_QUIET_NS = 100_000_000n;
const FRESH_NS = 250_000_000n;
const MAX_BIN_SECONDS = .05;
const MAX_SPREAD_MS = 50;
const MAX_OFFSET_SECONDS = 120; // provisional search window, not a sync-contract limit
const MAX_EDGES = 256;
const MAX_CHANGES = 100_000;
const REPORT_LIMIT = 12;
const MIN_OPEN_FADER = .01;
const nsSeconds = (n: bigint): number => Number(n) / 1e9;
type Timed = { ns: bigint; order: number };
type Change = Timed & (
    { kind: 'reset' } |
    { kind: 'motion'; deck: Deck; value: S3SourceMotionState; cause: string; previousTimeNs?: string; confirmedTimeNs?: string } |
    { kind: 'fader'; deck: Deck; value: number | null; bootstrap: boolean } |
    { kind: 'crossfader'; value: number | null; bootstrap: boolean }
);
type DeckEvidence = { motion: S3SourceMotionState; fader: number | null; bootstrapFader: boolean };
type Model = { decks: Record<Deck, DeckEvidence>; crossfader: number | null; bootstrapCrossfader: boolean };
function emptyModel(): Model {
    const deck = (): DeckEvidence => ({ motion: 'unknown', fader: null, bootstrapFader: false });
    return { decks: { A: deck(), B: deck(), C: deck(), D: deck() }, crossfader: null, bootstrapCrossfader: false };
}
function evaluate(model: Model) {
    const active: Deck[] = [], quiet: Deck[] = [], unknown: Deck[] = [];
    const center = model.crossfader !== null && model.crossfader > .1 && model.crossfader < .9;
    for (const d of DECKS) {
        const s = model.decks[d];
        // Only exact zero is treated as closed; tiny nonzero positions are unknown.
        // Stationary means no observed advancing source, not guaranteed silence.
        if (s.fader === 0 || s.motion === 'stationary') quiet.push(d);
        else if (s.motion === 'forward' && s.fader !== null && s.fader > MIN_OPEN_FADER && center) active.push(d);
        else unknown.push(d);
    }
    const state: Activity = active.length ? 'active' : quiet.length === DECKS.length ? 'quiet' : 'unknown';
    return { state, active, quiet, unknown };
}
type Evaluation = ReturnType<typeof evaluate>;
type Span = { state: Activity; start: bigint; end: bigint; before: Evaluation; after: Evaluation; causes: Change[]; bootstrapMixer: boolean };
type MasterEdge = {
    seconds: number; timeNs: string; active: boolean; precedingSeconds: number; followingSeconds: number;
    before: Evaluation; after: Evaluation; bootstrapMixer: boolean;
    admission: 'continuous_hold' | 'recovered_quiet_start';
    priorUnknownSeconds: number | null; earlierQuietSeconds: number | null;
    causes: { kind: string; deck?: Deck; value?: number | null | string; previousTimeNs?: string; confirmedTimeNs?: string }[];
};
function changeDescription(c: Change): MasterEdge['causes'][number] {
    if (c.kind === 'reset') return { kind: 'source_reset' };
    if (c.kind === 'motion') return { kind: c.cause, deck: c.deck, value: c.value, previousTimeNs: c.previousTimeNs, confirmedTimeNs: c.confirmedTimeNs };
    if (c.kind === 'fader') return { kind: c.kind, deck: c.deck, value: c.value };
    return { kind: c.kind, value: c.value };
}
function apply(model: Model, c: Change): Model {
    if (c.kind === 'reset') return emptyModel();
    if (c.kind === 'motion') model.decks[c.deck].motion = c.value;
    else if (c.kind === 'fader') { model.decks[c.deck].fader = c.value; model.decks[c.deck].bootstrapFader = c.bootstrap; }
    else { model.crossfader = c.value; model.bootstrapCrossfader = c.bootstrap; }
    return model;
}
// Sweep exact recorded time/order. Same timestamp changes are applied together
// to avoid fabricating a zero-length master silence during a deck handoff.
function masterSpans(changes: Change[], duration: bigint): Span[] {
    changes.sort((a, b) => a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : a.order - b.order || Number(b.kind === 'reset') - Number(a.kind === 'reset'));
    let model = emptyModel();
    let current = evaluate(model), start = 0n, before = current, after = current, causes: Change[] = [], bootstrapMixer = false;
    const spans: Span[] = [];
    for (let i = 0; i < changes.length;) {
        const at = changes[i].ns;
        assert.ok(at >= 0n && at <= duration);
        const group: Change[] = [];
        while (i < changes.length && changes[i].ns === at) {
            const change = changes[i++]; group.push(change); model = apply(model, change);
        }
        const next = evaluate(model);
        if (next.state !== current.state) {
            if (at > start) spans.push({ state: current.state, start, end: at, before, after, causes, bootstrapMixer });
            start = at; before = current; after = next; causes = group;
            bootstrapMixer = model.bootstrapCrossfader || DECKS.some(d => model.decks[d].bootstrapFader);
        }
        // Update the deck-level evidence even if master activity stays the same.
        current = next;
    }
    if (duration > start) spans.push({ state: current.state, start, end: duration, before, after, causes, bootstrapMixer });
    return spans;
}
function recoveredStartContext(spans: readonly Span[], i: number) {
    if (i < 3) return null;
    const earlier = spans[i - 3], gap = spans[i - 2], prev = spans[i - 1], next = spans[i];
    if (earlier.state !== 'quiet' || gap.state !== 'unknown' || prev.state !== 'quiet' || next.state !== 'active' ||
        earlier.end !== gap.start || gap.end !== prev.start || prev.end !== next.start ||
        earlier.end - earlier.start < HOLD_NS || gap.end - gap.start > MAX_PRIOR_UNKNOWN_NS ||
        prev.end - prev.start < MIN_RECOVERED_QUIET_NS || next.end - next.start < HOLD_NS ||
        [...gap.causes, ...prev.causes].some(c => c.kind === 'reset')) return null;
    // Require a real stationary-to-forward observation, not an initial state,
    // fader ramp, or recovery from unknown. A single change avoids conflating
    // simultaneous control events with the start of source movement.
    const c = next.causes[0];
    if (next.causes.length !== 1 || c.kind !== 'motion' || c.cause !== 'start_resume' ||
        c.value !== 'forward' || next.before.unknown.length || next.after.active.length !== 1 ||
        next.after.active[0] !== c.deck || c.previousTimeNs === undefined || c.confirmedTimeNs === undefined) return null;
    const previous = BigInt(c.previousTimeNs), confirmed = BigInt(c.confirmedTimeNs);
    if (previous < prev.start || previous >= next.start || confirmed < next.start || confirmed >= next.end) return null;
    return { priorUnknownSeconds: nsSeconds(gap.end - gap.start), earlierQuietSeconds: nsSeconds(earlier.end - earlier.start) };
}
function heldMasterEdges(spans: readonly Span[], allowRecoveredStarts = true) {
    const edges: MasterEdge[] = [];
    let suppressedShort = 0, unknownTransitions = 0;
    for (let i = 1; i < spans.length; i++) {
        const prev = spans[i - 1], next = spans[i];
        if (prev.state === 'unknown' || next.state === 'unknown') { unknownTransitions++; continue; }
        const continuous = prev.end - prev.start >= HOLD_NS && next.end - next.start >= HOLD_NS;
        const recovered = !continuous && allowRecoveredStarts ? recoveredStartContext(spans, i) : null;
        if (!continuous && recovered === null) { suppressedShort++; continue; }
        if (edges.length >= MAX_EDGES) return { status: 'refused' as const, reason: 'dense_master_boundaries', edges: [] as MasterEdge[], suppressedShort, unknownTransitions };
        edges.push({
            seconds: nsSeconds(next.start), timeNs: next.start.toString(), active: next.state === 'active',
            precedingSeconds: nsSeconds(prev.end - prev.start), followingSeconds: nsSeconds(next.end - next.start),
            before: next.before, after: next.after, bootstrapMixer: next.bootstrapMixer,
            admission: continuous ? 'continuous_hold' : 'recovered_quiet_start',
            priorUnknownSeconds: recovered?.priorUnknownSeconds ?? null,
            earlierQuietSeconds: recovered?.earlierQuietSeconds ?? null,
            causes: next.causes.slice(0, REPORT_LIMIT).map(changeDescription)
        });
    }
    return { status: 'available' as const, reason: null as string | null, edges, suppressedShort, unknownTransitions };
}
type MasterSpanSummary = {
    count: number;
    durationsSeconds: Record<Activity, number>;
    first: { state: Activity; start: number; end: number }[];
    last: { state: Activity; start: number; end: number }[];
};
type MasterEvidence = ReturnType<typeof heldMasterEdges> & {
    spans: MasterSpanSummary | null;
};
function masterEvidence(t: S3RecordingActionTimeline<Iterable<S3BeatTimelinePoint>>): MasterEvidence {
    const duration = BigInt(t.durationNs);
    const changes: Change[] = [];
    const refusal = (reason: string): MasterEvidence => ({
        status: 'refused', reason, edges: [],
        suppressedShort: 0, unknownTransitions: 0, spans: null
    });
    if (t.mixerAssignmentRefused) return refusal('mixer_assignment_refused');
    // A reset from another device invalidates both motion and mixer history.
    for (const s of t.sourceChanges) changes.push({ ns: BigInt(s.timeNs), order: s.order, kind: 'reset' });
    for (const d of DECKS) {
        for (const p of t.mixer[d]) changes.push({ ns: BigInt(p.timeNs), order: p.order, kind: 'fader', deck: d, value: p.value, bootstrap: p.bootstrap });
        for (const e of t.transport[d]) changes.push({
            ns: BigInt(e.timeNs), order: e.order, kind: 'motion', deck: d,
            value: e.bootstrap ? 'unknown' : e.state, cause: e.kind, previousTimeNs: e.previousTimeNs, confirmedTimeNs: e.confirmedTimeNs
        });
        // The timeline reports a gap at the next received packet. Expire the
        // held motion state earlier if the verified observation stream stops.
        let last: bigint | null = null;
        for (const p of t.beats[d]) {
            const at = BigInt(p.timeNs);
            if (last !== null && at - last > FRESH_NS) {
                changes.push({ ns: last + FRESH_NS, order: -1, kind: 'motion', deck: d, value: 'unknown', cause: 'freshness_expired' });
                last = null;
            }
            if (p.verifiedLive && !p.bootstrap) last = at;
            else if (last !== null) {
                changes.push({ ns: at, order: p.order, kind: 'motion', deck: d, value: 'unknown', cause: 'unverified_packet' }); last = null;
            }
            if (changes.length > MAX_CHANGES) return refusal('dense_master_changes');
        }
        if (last !== null && duration - last > FRESH_NS)
            changes.push({ ns: last + FRESH_NS, order: -1, kind: 'motion', deck: d, value: 'unknown', cause: 'freshness_expired' });
    }
    for (const p of t.mixer.crossfader) changes.push({ ns: BigInt(p.timeNs), order: p.order, kind: 'crossfader', value: p.value, bootstrap: p.bootstrap });
    if (changes.length > MAX_CHANGES) return refusal('dense_master_changes');
    const spans = masterSpans(changes, duration), held = heldMasterEdges(spans, t.sourceChanges.length === 1);
    const durations = { quiet: 0, active: 0, unknown: 0 };
    for (const s of spans) durations[s.state] += nsSeconds(s.end - s.start);
    return {
        ...held, spans: {
            count: spans.length, durationsSeconds: durations,
            first: spans.slice(0, 6).map(s => ({ state: s.state, start: nsSeconds(s.start), end: nsSeconds(s.end) })),
            last: spans.slice(-6).map(s => ({ state: s.state, start: nsSeconds(s.start), end: nsSeconds(s.end) }))
        }
    };
}
type AudioEdge = { seconds: number; active: boolean; frame: number };
// Same held-peak policy as D5B. Leading activity and EOF are not boundaries.
function audioBoundaries(wave: S3AnalysisWaveform, thresholdDb: number) {
    const level = wave.levels[0], f = wave.format;
    const binSeconds = level.framesPerBin / f.sampleRate;
    const edges: AudioEdge[] = [];
    if (binSeconds > MAX_BIN_SECONDS) return { thresholdDb, status: 'refused' as const, reason: 'resolution_insufficient', binSeconds, edges };
    const threshold = 10 ** (thresholdDb / 20);
    let state: boolean | null = null, pending: boolean | null = null, firstFrame = 0;
    for (let i = 0; i < level.binCount; i++) {
        const frame = i * level.framesPerBin, end = Math.min(f.sampleFrames, frame + level.framesPerBin);
        let peak = 0;
        for (let j = 0; j < f.channels * 2; j++) peak = Math.max(peak, Math.abs(level.peaks[i * f.channels * 2 + j]));
        const next = peak >= threshold;
        if (pending !== next) { pending = next; firstFrame = frame; }
        if (state !== next && (end - firstFrame) / f.sampleRate >= nsSeconds(HOLD_NS)) {
            if (state !== null) {
                if (edges.length >= MAX_EDGES) return { thresholdDb, status: 'refused' as const, reason: 'dense_audio_boundaries', binSeconds, edges: [] as AudioEdge[] };
                edges.push({ frame: firstFrame, seconds: firstFrame / f.sampleRate, active: next });
            }
            state = next;
        }
    }
    return { thresholdDb, status: 'available' as const, reason: null as string | null, binSeconds, edges };
}
type AudioThreshold = ReturnType<typeof audioBoundaries>;
type Pair = { sourceAdmission: MasterEdge['admission']; sourceSeconds: number; sourceTimeNs: string; audioSeconds: number; audioFrame: number; offsetSeconds: number; thresholdDb: number };
function directionEvidence(active: boolean, source: ReturnType<typeof masterEvidence>, audio: readonly AudioThreshold[]) {
    const direction = active ? 'start' : 'stop';
    const base = {
        direction, status: 'insufficient' as 'insufficient' | 'refused' | 'ambiguous' | 'provisional', reason: '', offsetSeconds: null as number | null,
        thresholdSpreadMs: null as number | null, hypotheses: [] as { thresholdDb: number; total: number; reported: Pair[] }[]
    };
    if (source.status !== 'available' || audio.length !== THRESHOLDS.length || audio.some((a, i) => a.status !== 'available' || a.thresholdDb !== THRESHOLDS[i]))
        return { ...base, status: 'refused' as const, reason: 'source_or_audio_unavailable' };
    const matches = audio.map(a => {
        const reported: Pair[] = []; let total = 0;
        for (const s of source.edges) if (s.active === active) for (const e of a.edges) if (e.active === active) {
            const offsetSeconds = s.seconds - e.seconds;
            if (Math.abs(offsetSeconds) > MAX_OFFSET_SECONDS) continue;
            total++;
            if (reported.length < REPORT_LIMIT) reported.push({
                sourceAdmission: s.admission, sourceSeconds: s.seconds, sourceTimeNs: s.timeNs,
                audioSeconds: e.seconds, audioFrame: e.frame, offsetSeconds, thresholdDb: a.thresholdDb
            });
        }
        return { thresholdDb: a.thresholdDb, total, reported };
    });
    const result = { ...base, hypotheses: matches };
    if (matches.every(m => m.total === 0)) return { ...result, reason: 'no_pair_within_search_window' };
    if (matches.some(m => m.total !== 1)) return { ...result, status: 'ambiguous' as const, reason: 'not_one_pair_per_threshold' };
    const pairs = matches.map(m => m.reported[0]);
    if (pairs.some(p => p.sourceTimeNs !== pairs[0].sourceTimeNs)) return { ...result, status: 'ambiguous' as const, reason: 'thresholds_match_different_source_edges' };
    const offsets = pairs.map(p => p.offsetSeconds).sort((a, b) => a - b);
    const thresholdSpreadMs = (offsets[2] - offsets[0]) * 1000;
    if (thresholdSpreadMs > MAX_SPREAD_MS) return { ...result, status: 'ambiguous' as const, reason: 'threshold_spread_exceeds_limit', thresholdSpreadMs };
    return { ...result, status: 'provisional' as const, reason: pairs[0].sourceAdmission === 'recovered_quiet_start' ? 'recovered_quiet_start_threshold_consensus_not_independent_confirmation' : 'unique_same_direction_pair_across_thresholds_not_independent_confirmation', offsetSeconds: offsets[1], thresholdSpreadMs };
}
// F9C8D5E1: expose the existing blind evidence for the combined preview.
// This entry point does not open sync.json or select an offset.
export function evaluateS3MasterActivity(t: S3RecordingActionTimeline<Iterable<S3BeatTimelinePoint>>, wave: S3AnalysisWaveform) {
    const source = masterEvidence(t);
    const audio = THRESHOLDS.map(db => audioBoundaries(wave, db));
    return {
        source, audio, start: directionEvidence(true, source, audio),
        stop: directionEvidence(false, source, audio)
    };
}
function stamp(file: string): string {
    const s = fs.lstatSync(file, { bigint: true });
    assert.ok(s.isFile() && !s.isSymbolicLink());
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
}
function audit(recording: string) {
    const root = path.dirname(path.dirname(recording));
    const found = discoverS3RecordingWav(root, recording);
    assert.ok(found.status === 'available' && found.selectedPath && found.selected, found.reason ?? 'No unambiguous WAV.');
    const wav = found.selectedPath, before = [stamp(recording), stamp(wav)];
    const t = extractS3RecordingActionTimeline(recording, 'compact'), wave = buildS3RecordingAnalysisWaveform(root, recording);
    const { source, audio, start, stop } = evaluateS3MasterActivity(t, wave);
    const agreementMs = start.offsetSeconds !== null && stop.offsetSeconds !== null ? Math.abs(start.offsetSeconds - stop.offsetSeconds) * 1000 : null;
    // No overall offset is selected, even when two provisional boundaries agree.
    const saved = readS3RecordingSync(root, recording);
    const ref = saved.status === 'available' ? saved.sync?.calibration ?? null : null;
    const compare = (x: ReturnType<typeof directionEvidence>) => ({
        ...x,
        referenceErrorMs: x.offsetSeconds !== null && ref?.rateCorrectionPpb === 0 ? (x.offsetSeconds - Number(ref.offsetNs) / 1e9) * 1000 : null
    });
    const after = discoverS3RecordingWav(root, recording);
    assert.ok(after.status === 'available' && after.selectedPath === wav);
    assert.deepEqual([stamp(recording), stamp(wav)], before, 'Recording inputs changed during audit.');
    return {
        recording: path.basename(recording), wav: wave.filename, telemetrySeconds: Number(t.durationNs) / 1e9, wavSeconds: wave.format.durationSeconds,
        policy: {
            holdSeconds: nsSeconds(HOLD_NS), freshnessSeconds: nsSeconds(FRESH_NS), searchWindowSeconds: MAX_OFFSET_SECONDS, maxThresholdSpreadMs: MAX_SPREAD_MS,
            maxPriorUnknownSeconds: nsSeconds(MAX_PRIOR_UNKNOWN_NS), minRecoveredQuietSeconds: nsSeconds(MIN_RECOVERED_QUIET_NS),
            label: 'potential_master_activity_not_measured_audio'
        },
        source: {
            status: source.status, reason: source.reason, edgeCount: source.edges.length, suppressedShort: source.suppressedShort,
            unknownTransitions: source.unknownTransitions, spans: source.spans, edges: source.edges.slice(0, REPORT_LIMIT),
            additionalEdgesOmitted: Math.max(0, source.edges.length - REPORT_LIMIT)
        },
        audio: audio.map(a => ({ ...a, edgeCount: a.edges.length, edges: a.edges.slice(0, REPORT_LIMIT), additionalEdgesOmitted: Math.max(0, a.edges.length - REPORT_LIMIT) })),
        reference: { status: saved.status, reason: saved.reason, calibration: ref },
        start: compare(start), stop: compare(stop), agreementMs,
        decision: 'diagnostic_only_no_calibration_selected_or_written'
    };
}

function test(): void {
    const n = (seconds: number): bigint => BigInt(Math.round(seconds * 1e9));
    let order = 0;
    const fader = (deck: Deck, seconds: number, value: number | null): Change => ({ kind: 'fader', deck, ns: n(seconds), order: ++order, value, bootstrap: false });
    const motion = (deck: Deck, seconds: number, value: S3SourceMotionState): Change => ({ kind: 'motion', deck, ns: n(seconds), order: ++order, value, cause: 'synthetic' });
    const cross = (seconds: number, value: number | null): Change => ({ kind: 'crossfader', ns: n(seconds), order: ++order, value, bootstrap: false });
    const base = (): Change[] => [cross(0, .5), ...DECKS.map(d => fader(d, 0, 0)), motion('A', 0, 'stationary'), motion('B', 0, 'stationary')];
    const fixture = [...base(), fader('A', .5, .8), motion('A', 3, 'forward'),
    motion('B', 4, 'forward'), // muted cueing must not create a master edge
    fader('B', 5, .7), motion('A', 6, 'stationary'), fader('A', 7, 0),
    motion('B', 10, 'stationary')];
    const held = heldMasterEdges(masterSpans(fixture, n(12)));
    assert.equal(held.status, 'available');
    assert.deepEqual(held.edges.map(e => [e.seconds, e.active]), [[3, true], [10, false]]);
    assert.deepEqual(held.edges[0].after.active, ['A']);
    assert.deepEqual(held.edges[1].before.active, ['B']);
    const simultaneous = [...base(), fader('A', .5, .8), fader('B', .5, .8), motion('A', 3, 'forward'),
    motion('A', 6, 'stationary'), motion('B', 6, 'forward'), motion('B', 10, 'stationary')];
    assert.deepEqual(heldMasterEdges(masterSpans(simultaneous, n(12))).edges.map(e => e.seconds), [3, 10]);
    const midSong = [...base(), fader('A', 0, .8), motion('A', 0, 'forward')];
    assert.equal(heldMasterEdges(masterSpans(midSong, n(12))).edges.length, 0);
    const unknown = [...base(), fader('A', .5, .8), motion('A', 3, 'forward'), motion('A', 5, 'unknown'), motion('A', 7, 'forward')];
    assert.deepEqual(heldMasterEdges(masterSpans(unknown, n(12))).edges.map(e => e.seconds), [3]);
    const short = [...base(), fader('A', .5, .8), motion('A', 3, 'forward'), motion('A', 3.1, 'stationary')];
    assert.equal(heldMasterEdges(masterSpans(short, n(12))).edges.length, 0);
    const unobserved = [...base(), fader('A', .5, .8), fader('C', .5, null), motion('A', 3, 'forward')];
    assert.equal(heldMasterEdges(masterSpans(unobserved, n(12))).edges.length, 0);
    const extreme = [...base(), cross(.5, 0), fader('A', .5, .8), motion('A', 3, 'forward')];
    assert.equal(heldMasterEdges(masterSpans(extreme, n(12))).edges.length, 0);
    console.log('F9C8D5D combined activity, muted deck, handoff, initial/EOF, short and unknown state refusal: PASS');
    // Match the observed quiet/unknown/quiet/start pattern without making the
    // actual audit reference or recording-specific timestamp part of the rule.
    const recoveredFixture = (gap: number, quiet: number, cause = 'start_resume', preceding = .03, activeDuration = 2): Span[] => {
        const start = 3 + gap + quiet;
        const startMotion: Change = {
            ...motion('A', start, 'forward'), kind: 'motion', deck: 'A', value: 'forward',
            cause, previousTimeNs: n(start - preceding).toString(), confirmedTimeNs: n(start + .07).toString()
        };
        return masterSpans([...base(), fader('A', .5, .8), motion('A', 3, 'unknown'),
        motion('A', 3 + gap, 'stationary'), startMotion, motion('A', start + activeDuration, 'stationary')], n(12));
    };
    const recovered = heldMasterEdges(recoveredFixture(.046, .138));
    const recoveredEdge = recovered.edges.find(e => e.active);
    assert.ok(recoveredEdge);
    assert.equal(recoveredEdge.timeNs, n(3.184).toString());
    assert.equal(recoveredEdge.admission, 'recovered_quiet_start');
    assert.equal(recoveredEdge.priorUnknownSeconds, .046);
    assert.equal(recoveredEdge.precedingSeconds, .138);
    assert.equal(recoveredEdge.earlierQuietSeconds, 3);
    assert.ok(recoveredFixture(.046, .138).some(s => s.state === 'unknown'));
    for (const rejected of [recoveredFixture(.15, .138), recoveredFixture(.046, .08),
    recoveredFixture(.046, .138, 'initial'), recoveredFixture(.046, .138, 'start_resume', .2),
    recoveredFixture(.046, .138, 'start_resume', .03, .15)])
        assert.ok(!heldMasterEdges(rejected).edges.some(e => e.active));
    assert.ok(!heldMasterEdges(recoveredFixture(.046, .138), false).edges.some(e => e.active));
    console.log('F9C8D5D2 bounded recovered quiet start, timestamp provenance, unknown preservation and rejection controls: PASS');

    // Verify freshness expiry through the real timeline contract, even when
    // no subsequent packet exists to emit a source-motion gap.
    const time = (seconds: number, ord = 1) => ({ timeNs: n(seconds).toString(), order: ord, bootstrap: false });
    const f = (seconds: number, value: number) => ({ ...time(seconds), value });
    const m = (seconds: number, state: S3SourceMotionState, previousState: S3SourceMotionState) => ({
        ...time(seconds), kind: (previousState === 'unknown' ? 'initial' : 'start_resume') as 'initial' | 'start_resume', state, previousState,
        previousTimeNs: n(seconds).toString(), confirmedTimeNs: n(seconds).toString(), previousSamples: 0, samplesRaw: 1, sampleRateHz: null as number | null
    });
    const t: S3RecordingActionTimeline = {
        filename: 'synthetic', durationNs: n(12).toString(), eventCount: 0,
        mixer: { A: [f(0, .8)], B: [f(0, 0)], C: [f(0, 0)], D: [f(0, 0)], crossfader: [f(0, .5)] },
        transport: { A: [m(0, 'stationary', 'unknown'), m(3, 'forward', 'stationary')], B: [], C: [], D: [] },
        beats: { A: Array.from({ length: 41 }, (_, i) => ({ ...time(i / 10), beat: i / 10, bpm: 120, samplesRaw: i, verifiedLive: true })), B: [], C: [], D: [] },
        tracks: [], stateLanes: [], sourceChanges: [], ignoredForeignEvents: 0, invalidBeatPackets: 0, mixerAssignmentRefused: false
    };
    const exp = masterEvidence(t);
    // An iterator-only series deliberately has no array indexing or methods.
    const iterable = (points: readonly S3BeatTimelinePoint[]): Iterable<S3BeatTimelinePoint> => ({
        *[Symbol.iterator]() { yield* points; }
    });
    assert.deepEqual(masterEvidence({ ...t, beats: {
        A: iterable(t.beats.A), B: iterable(t.beats.B), C: iterable(t.beats.C), D: iterable(t.beats.D)
    } }), exp);
    console.log('R4B2B2A master activity iterable BeatInfo evidence parity: PASS (hardware NONE)');
    assert.deepEqual(exp.edges.map(e => [e.seconds, e.active]), [[3, true]]);
    assert.equal(exp.spans?.last.slice(-1)[0].state, 'unknown');
    assert.equal(exp.spans?.last.slice(-1)[0].start, 4.25);
    assert.equal(masterEvidence({ ...t, mixerAssignmentRefused: true }).status, 'refused');
    console.log('F9C8D5D stale motion expiry and mixer assignment refusal: PASS');

    const sampleRate = 8000, framesPerBin = 80, binCount = 1000;
    const peaks = new Float32Array(binCount * 2);
    for (let i = 100; i < 800; i++) { peaks[i * 2] = -.1; peaks[i * 2 + 1] = .1; }
    const wave: S3Waveform = {
        filename: 'synthetic', format: {
            encoding: 'PCM_INTEGER', channels: 1, sampleRate, bitsPerSample: 16,
            blockAlign: 2, byteRate: sampleRate * 2, dataOffset: 44, dataBytes: binCount * framesPerBin * 2, sampleFrames: binCount * framesPerBin,
            durationSeconds: 10, fileBytes: 44 + binCount * framesPerBin * 2
        }, levels: [{ framesPerBin, binCount, peaks }]
    };
    const audio = THRESHOLDS.map(db => audioBoundaries(wave, db));
    assert.deepEqual(audio.map(a => a.edges.map(e => [e.seconds, e.active])), THRESHOLDS.map(() => [[1, true], [8, false]]));
    const source: ReturnType<typeof masterEvidence> = { ...held, spans: null };
    assert.equal(directionEvidence(true, source, audio).offsetSeconds, 2);
    assert.equal(directionEvidence(false, source, audio).offsetSeconds, 2);
    const recoveredSource: ReturnType<typeof masterEvidence> = { ...recovered, spans: null };
    const recoveredCandidate = directionEvidence(true, recoveredSource, audio);
    assert.equal(recoveredCandidate.status, 'provisional');
    assert.equal(recoveredCandidate.reason, 'recovered_quiet_start_threshold_consensus_not_independent_confirmation');
    assert.equal(recoveredCandidate.hypotheses[0].reported[0].sourceAdmission, 'recovered_quiet_start');
    assert.equal(directionEvidence(true, { ...recoveredSource, edges: [...recoveredSource.edges, source.edges[0]] }, audio).status, 'ambiguous');
    const shiftedStop = audio.map((a, i) => i === 2 ? { ...a, edges: a.edges.map(e => e.active ? e : { ...e, seconds: 8.5, frame: 68000 }) } : a);
    assert.equal(directionEvidence(true, source, shiftedStop).offsetSeconds, 2);
    assert.equal(directionEvidence(false, source, shiftedStop).status, 'ambiguous');
    const duplicateStart = { ...source, edges: [...source.edges, { ...source.edges[0], seconds: 4, timeNs: n(4).toString() }] };
    assert.equal(directionEvidence(true, duplicateStart, audio).status, 'ambiguous');
    const negative = audio.map(a => ({ ...a, edges: a.edges.map(e => ({ ...e, seconds: e.seconds + 4, frame: e.frame + 32000 })) }));
    assert.equal(directionEvidence(true, source, negative).offsetSeconds, -2);
    const always = new Float32Array(peaks.length).fill(.1);
    assert.equal(audioBoundaries({ ...wave, levels: [{ framesPerBin, binCount, peaks: always }] }, -60).edges.length, 0);
    const coarse = audioBoundaries({ ...wave, levels: [{ framesPerBin: 800, binCount: 100, peaks }] }, -60);
    assert.equal(coarse.status, 'refused');
    assert.equal(directionEvidence(true, source, [audio[0], coarse, audio[2]]).status, 'refused');
    console.log('F9C8D5D threshold consensus, independent direction diagnostics, signed and ambiguous offsets: PASS');
}

if (require.main === module) {
    try {
        test();
        for (const arg of process.argv.slice(2)) console.log(JSON.stringify(audit(path.resolve(arg)), null, 2));
    } catch (error) { console.error('F9C8D5D master activity audit FAILED:', error); process.exitCode = 1; }
}
