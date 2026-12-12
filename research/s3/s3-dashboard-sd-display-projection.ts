import * as assert from 'node:assert/strict';
import { createS3PadCatalog, buildS3PadBank } from './s3-pad-state';
import type { S3PadSlot, S3PadState, S3PadPlayback } from './s3-pad-state';
import type { S3DashboardDeck } from './s3-dashboard-state';
import type { S3SavedPadTimeline, S3SdDisplayPadEntry } from './s3-sd-display-types';
import type { S3SdPadFieldStatus } from './s3-sd-display-pad-decoder';

// F9C6A3B: display-only projection; no grid selection or inferred pad events.
export type S3SdDashboardPadBanks = Readonly<{
    provenance: 'SD_IMAGE_DISPLAY_ONLY';
    cueStatus: S3SdPadFieldStatus;
    loopStatus: S3SdPadFieldStatus;
    cue: readonly S3PadState[] | null;
    loop: readonly S3PadState[] | null;
    timeline: (S3SavedPadTimeline & Readonly<{
        cueStatus: S3SdPadFieldStatus;
        loopStatus: S3SdPadFieldStatus;
    }>) | null;
}>;

export function projectS3SdDisplayPads(deck: S3DashboardDeck,
    entry: S3SdDisplayPadEntry | null, independentlyAdmittedIdentity = false): S3SdDashboardPadBanks | null {
    if (entry === null || (!independentlyAdmittedIdentity && deck.clockStatus !== 'fresh') ||
        deck.trackKey !== entry.metadata.networkPath) return null;
    const pads = entry.pads;
    const absent: S3SdPadFieldStatus = entry.metadata.performanceStatus === 'missing'
        ? 'missing' : 'refused';
    const cueStatus = pads?.cues.status ?? absent;
    const loopStatus = pads?.loops.status ?? absent;
    const timing = pads?.timing ?? null;
    const cues = (pads?.cues.slots ?? []).filter(c => c.state === 'saved').map(c => ({
        slot: c.slot as S3PadSlot, positionSeconds: c.seconds!,
        label: c.label, colorHex: c.colorHex
    }));
    const loops = (pads?.loops.slots ?? []).filter(l => l.state === 'saved').map(l => ({
        slot: l.slot as S3PadSlot, startSeconds: l.startSeconds!, endSeconds: l.endSeconds!,
        label: l.label, colorHex: l.colorHex
    }));
    const catalog = createS3PadCatalog(entry.metadata.networkPath, cues, loops);
    const position = deck.clockStatus === 'fresh' && timing !== null && typeof deck.positionSeconds === 'number' &&
        Number.isFinite(deck.positionSeconds) && deck.positionSeconds >= 0 &&
        deck.positionSeconds <= timing.durationSeconds ? deck.positionSeconds : null;
    const playback: S3PadPlayback = {
        trackKey: deck.trackKey, clockStatus: deck.clockStatus,
        positionSeconds: position, recentJump: null, activeLoop: null
    };
    return {
        provenance: 'SD_IMAGE_DISPLAY_ONLY', cueStatus, loopStatus,
        cue: cueStatus === 'available' ? buildS3PadBank('cue', catalog, playback) : null,
        loop: loopStatus === 'available' ? buildS3PadBank('loop', catalog, playback) : null,
        timeline: timing === null ? null : {
            durationSeconds: timing.durationSeconds, cueStatus, loopStatus,
            cues: catalog.cues.map(c => ({
                slot: c.slot, label: c.label,
                colorHex: c.colorHex, startSeconds: c.positionSeconds, endSeconds: null as number | null
            })),
            loops: catalog.loops.map(l => ({
                slot: l.slot, label: l.label,
                colorHex: l.colorHex, startSeconds: l.startSeconds, endSeconds: l.endSeconds
            }))
        }
    };
}

function test(): void {
    const key = 'net://11111111-1111-4111-8111-111111111111/Library A (SD)/Engine Library/Music/fixture.flac';
    const deck: S3DashboardDeck = {
        deck: 'A', clockStatus: 'fresh', positionSeconds: 4,
        trackKey: key, ageMs: 0, beat: 1, bpm: 128, faderPosition: 0.5
    };
    const entry: S3SdDisplayPadEntry = {
        metadata: {
            sdTrackId: 100, networkPath: key, title: 'Fixture', artist: 'Test',
            album: null, performanceStatus: 'unique', hasTrackData: true, hasQuickCues: true,
            hasLoops: true, provenance: 'SD_IMAGE_DISPLAY_ONLY'
        },
        pads: {
            provenance: 'SD_IMAGE_DISPLAY_ONLY', timingStatus: 'available', timingReason: null,
            timing: { sampleRate: 48000, sampleCount: 4800000, durationSeconds: 100 },
            cues: {
                status: 'available', reason: null, slots: Array.from({ length: 8 }, (_, i) => ({
                    slot: i + 1, state: i === 0 ? 'saved' as const : 'empty' as const,
                    label: i === 0 ? 'Drop' : '', seconds: i === 0 ? 4 : null,
                    sampleOffset: i === 0 ? 192000 : null, colorHex: '#aa66ff', alpha: 255
                }))
            },
            loops: {
                status: 'available', reason: null, slots: Array.from({ length: 8 }, (_, i) => ({
                    slot: i + 1, state: i === 5 ? 'saved' as const : 'empty' as const,
                    label: i === 5 ? '4' : '', startSeconds: i === 5 ? 8 : null,
                    endSeconds: i === 5 ? 12 : null, startSamples: i === 5 ? 384000 : null,
                    endSamples: i === 5 ? 576000 : null, colorHex: '#22bb88', alpha: 255
                }))
            }
        }
    };
    const valid = projectS3SdDisplayPads(deck, entry);
    assert.ok(valid);
    assert.equal(valid.cue?.length, 8);
    assert.equal(valid.loop?.length, 8);
    assert.equal(valid.cue?.[0].label, 'Drop');
    assert.equal(valid.cue?.[0].playheadOverlap, true);
    assert.equal(valid.loop?.[5].saved, true);
    assert.equal(valid.timeline?.loops[0].endSeconds, 12);
    assert.ok([...valid.cue!, ...valid.loop!].every(p => !p.probableCueTrigger && !p.activeLoopMatch));
    assert.equal(projectS3SdDisplayPads({ ...deck, positionSeconds: 9 }, entry)?.loop?.[5].playheadOverlap, true);
    assert.equal(projectS3SdDisplayPads({ ...deck, positionSeconds: 101 }, entry)?.cue?.[0].playheadOverlap, false);
    assert.equal(projectS3SdDisplayPads({ ...deck, trackKey: key + 'x' }, entry), null);
    assert.equal(projectS3SdDisplayPads({ ...deck, clockStatus: 'stale' }, entry), null);
    const staticPads = projectS3SdDisplayPads({ ...deck, clockStatus: 'stale' }, entry, true);
    assert.ok(staticPads?.timeline); assert.deepEqual(staticPads.timeline, projectS3SdDisplayPads(deck, entry)?.timeline);
    assert.ok([...(staticPads.cue ?? []), ...(staticPads.loop ?? [])].every(p =>
        !p.playheadOverlap && !p.probableCueTrigger && !p.activeLoopMatch));
    assert.equal(projectS3SdDisplayPads({ ...deck, trackKey: key + 'x', clockStatus: 'stale' }, entry, true), null);
    assert.equal(projectS3SdDisplayPads(deck, null), null);
    console.log('F9C6A3B display-only projection, identity and playhead guards: PASS');
    const partial = projectS3SdDisplayPads(deck, {
        ...entry, pads: {
            ...entry.pads!,
            loops: { status: 'refused', reason: 'fixture', slots: null }
        }
    });
    assert.equal(partial?.loop, null);
    assert.equal(partial?.loopStatus, 'refused');
    assert.deepEqual(partial?.cue, valid.cue);
    assert.equal(partial?.timeline?.loops.length, 0);
    const empty = projectS3SdDisplayPads(deck, {
        ...entry, pads: {
            ...entry.pads!,
            cues: {
                status: 'available', reason: null, slots: entry.pads!.cues.slots!.map(c => ({
                    ...c, state: 'empty' as const, label: '', seconds: null as number | null, sampleOffset: null as number | null
                }))
            }
        }
    });
    assert.equal(empty?.cueStatus, 'available');
    assert.equal(empty?.cue?.length, 8);
    assert.ok(empty?.cue?.every(p => !p.saved));
    const missing = projectS3SdDisplayPads(deck, {
        metadata: {
            ...entry.metadata,
            performanceStatus: 'missing'
        }, pads: null
    });
    assert.equal(missing?.cueStatus, 'missing');
    assert.equal(missing?.timeline, null);
    assert.equal(missing?.cue, null);
    console.log('F9C6A3B unavailable versus empty bank projection: PASS (hardware NONE)');
}
if (require.main === module) {
    try { test(); }
    catch (error) { console.error('F9C6A3B projection FAILED:', error); process.exitCode = 1; }
}
