import * as assert from 'node:assert/strict';
import * as zlib from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { StageS3LiveLibraryPads } from './s3-live-library-pads';
import type { S3LibraryHandle, S3LibraryTrack, S3LibraryPadFields } from './s3-multi-library-manager';
import type { S3DashboardDeck } from './s3-dashboard-state';
import type { S3LiveLibraryResolution } from './s3-live-library-resolver';

// Existing tested Engine DJ field layout. No native DB writes or hardware.
function compressed(bytes: Buffer): Buffer {
    const length = Buffer.alloc(4); length.writeUInt32BE(bytes.length);
    return Buffer.concat([length, zlib.deflateSync(bytes)]);
}
function fields(saved: boolean) {
    const timing = Buffer.alloc(16);
    timing.writeDoubleBE(48000, 0); timing.writeBigUInt64BE(4800000n, 8);
    const cues = Buffer.alloc(8 + 8 * 13 + 17); cues.writeBigUInt64BE(8n);
    const loops = Buffer.alloc(8 + 8 * 23); loops.writeBigUInt64LE(8n);
    for (let i = 0; i < 8; i++) {
        const c = 8 + 13 * i + 1, l = 8 + 23 * i + 1;
        cues.writeDoubleBE(saved && i === 0 ? 192000 : -1, c);
        cues.set([255, 170, 102, 255], c + 8);
        const hasLoop = saved && i === 5;
        loops.writeDoubleLE(hasLoop ? 384000 : -1, l);
        loops.writeDoubleLE(hasLoop ? 576000 : -1, l + 8);
        loops.set([hasLoop ? 1 : 0, hasLoop ? 1 : 0, 255, 34, 187, 136], l + 16);
    }
    return { trackData: compressed(timing), quickCues: compressed(cues), loops };
}

function test(): void {
    const deviceToken = randomUUID(), sessionId = randomUUID(), informationUuid = randomUUID();
    const handle = (sourceName: string): S3LibraryHandle => ({
        scope: { kind: 'remote', deviceToken, sessionId, sourceName }, revision: randomUUID(),
        informationUuid, sha256: 'a'.repeat(64), imageBytes: 4096, timingAuthorized: false
    });
    const joe = handle('Fixture Library A (SD)'), nick = handle('Fixture Library B (SD)');
    const key = (h: S3LibraryHandle): string => {
        assert.ok(h.scope.kind === 'remote');
        return `net://${deviceToken}/${h.scope.sourceName}/Engine Library/Music/Same.flac`;
    };
    const track: S3LibraryTrack = { id: 1, path: 'Music/Same.flac', title: 'Same', artist: 'Same', album: null, artworkId: 1 };
    let active = [joe, nick], calls = 0;
    let mode: 'normal' | 'missing' | 'invalid' | 'refused' | 'wrong-track' | 'retire' = 'normal';
    const source = {
        resolve: (p: string | null): S3LiveLibraryResolution => {
            const h = active.find(h => key(h) === p);
            return h && p ? { status: 'resolved', handle: h, networkPath: p, track, timingAuthorized: false } :
                { status: 'unavailable', reason: 'TRACK_UNAVAILABLE' };
        },
        isCurrent: (h: S3LibraryHandle): boolean => active.includes(h)
    };
    const reader = {
        readPadFields: (h: S3LibraryHandle, p: string): S3LibraryPadFields => {
            calls++; assert.ok(active.includes(h)); assert.equal(p, track.path);
            if (mode === 'missing') return { status: 'missing', track, timingAuthorized: false };
            if (mode === 'refused') return { status: 'refused', reason: 'Fixture', timingAuthorized: false };
            const f = fields(h === joe);
            if (mode === 'retire') active = active.filter(v => v !== h);
            return { status: 'ready', track: mode === 'wrong-track' ? { ...track, id: 2 } : track,
                fields: mode === 'invalid' ? { ...f, quickCues: 0 } : f, timingAuthorized: false };
        }
    };
    const projector = new StageS3LiveLibraryPads(source, reader);
    const deck = (d: S3DashboardDeck['deck'], trackKey: string | null, positionSeconds = 4): S3DashboardDeck => ({
        deck: d, trackKey, positionSeconds, clockStatus: 'fresh', ageMs: 0, beat: 1, bpm: 128, faderPosition: 0.5
    });
    const a = deck('A', key(joe)), b = deck('B', key(nick));
    try {
        const saved = projector.read(a), empty = projector.read(b);
        assert.equal(saved?.cueStatus, 'available'); assert.equal(saved?.loopStatus, 'available');
        assert.equal(saved?.cue?.[0].saved, true); assert.equal(saved?.cue?.[0].playheadOverlap, true);
        assert.equal(saved?.timeline?.cues[0].startSeconds, 4);
        assert.equal(saved?.timeline?.loops[0].startSeconds, 8); assert.equal(saved?.timeline?.loops[0].endSeconds, 12);
        assert.equal(empty?.cueStatus, 'available'); assert.equal(empty?.loopStatus, 'available');
        assert.equal(empty?.cue?.length, 8); assert.equal(empty?.loop?.length, 8);
        assert.ok(empty?.cue?.every(p => !p.saved)); assert.ok(empty?.loop?.every(p => !p.saved));
        assert.equal(empty?.timeline?.cues.length, 0); assert.equal(empty?.timeline?.loops.length, 0);
        assert.ok([...saved!.cue!, ...saved!.loop!].every(p => !p.probableCueTrigger && !p.activeLoopMatch));
        assert.equal(calls, 2);
        assert.equal(projector.read({ ...a, positionSeconds: 9 })?.loop?.[5].playheadOverlap, true);
        assert.equal(projector.read({ ...a, positionSeconds: 9 })?.cue?.[0].playheadOverlap, false);
        assert.equal(calls, 2);
        console.log('Independent saved and empty banks, bounded per-deck cache and current playhead: PASS');
        assert.equal(projector.read({ ...a, trackKey: key(nick) })?.cue?.[0].saved, false);
        assert.equal(projector.read({ ...a, clockStatus: 'stale' }), null);
        assert.equal(projector.read({ ...a, trackKey: null }), null);
        assert.equal(projector.read({ ...a, trackKey: key(joe) + 'x' }), null);
        assert.equal(projector.read(a)?.cue?.[0].saved, true);
        const replacement = handle('Fixture Library A (SD)'); active = [replacement, nick];
        assert.equal(projector.read(a)?.cue?.[0].saved, false);
        assert.equal(projector.read(b)?.cue?.[0].saved, false);
        console.log('Library switch, unload, stale clock and replaced snapshot: PASS');
        for (const invalid of ['missing', 'invalid', 'refused', 'wrong-track'] as const) {
            mode = invalid; projector.clear('A');
            const result = projector.read(a);
            assert.equal(result?.cueStatus, invalid === 'missing' ? 'missing' : 'refused');
            assert.equal(result?.cue, null);
            assert.equal(result?.loopStatus, invalid === 'invalid' ? 'available' : invalid === 'missing' ? 'missing' : 'refused');
            assert.equal(projector.read(b)?.cueStatus, 'available');
        }
        mode = 'retire'; projector.clear('A'); assert.equal(projector.read(a), null);
        assert.equal(projector.read(b)?.cueStatus, 'available');
        projector.close(); assert.equal(projector.read(b), null);
        console.log('Missing, malformed, wrong-row, retirement and failure isolation: PASS');
    } finally { projector.close(); }
    console.log('S3-F10C4B independent per-deck saved-pad projection: PASS (hardware NONE)');
}
if (require.main === module) {
    try { test(); } catch (error) { console.error(error); process.exitCode = 1; }
}
