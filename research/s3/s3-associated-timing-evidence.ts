import { isDeepStrictEqual } from 'node:util';
import type { S3CachedTrackSnapshot } from './s3-cached-track-snapshot';
import type { S3LibraryHandle, StageS3MultiLibraryManager } from './s3-multi-library-manager';
import type { S3LibraryAssociation, StageS3LibraryAssociations } from './s3-library-association';
import type { S3LocalLibraryResult } from './s3-local-library-acquisition';
import { resolveS3LiveLibraryTrack } from './s3-live-library-resolver';
import type { S3LiveLibraryContext } from './s3-live-library-resolver';

// F10C4C2: compare stored evidence only, outside telemetry callbacks. The
// trusted live host owns the current context, association registry and complete
// acquired local results. Never search other libraries when evidence is absent.
// No clock alignment, grid selection, disk/network reads or timing authority.
type Inventory = Pick<StageS3MultiLibraryManager, 'list' | 'readTrackByPath' | 'readTimingSnapshot'>;
type Associations = Pick<StageS3LibraryAssociations, 'resolve'>;
export type S3AssociatedTimingEvidence = Readonly<
    { status: 'matched'; networkPath: string; relativePath: string;
      remote: S3LibraryHandle; local: S3LibraryHandle; association: S3LibraryAssociation;
      remoteTrackId: number; localTrackId: number; snapshot: S3CachedTrackSnapshot;
      beatDataSha256: string; cuePositionsEqual: boolean; loopPositionsEqual: boolean;
      timingAuthorized: false } |
    { status: 'refused'; reason: string; timingAuthorized: false }
>;

const SHA = /^[0-9a-f]{64}$/;
function validTiming(s: S3CachedTrackSnapshot): boolean {
    return Number.isSafeInteger(s.sampleRate) && s.sampleRate >= 8000 &&
        s.sampleRate <= 384000 && Number.isSafeInteger(s.sampleCount) && s.sampleCount > 0 &&
        Number.isFinite(s.durationSeconds) && s.durationSeconds === s.sampleCount / s.sampleRate &&
        s.stageLinqIdentity === 'not_verified' && s.gridPreference === 'adjusted_candidate_unverified' &&
        s.defaultGrid.segments.length > 0 && s.adjustedGrid.segments.length > 0;
}
// Compare timing-relevant fields, not colors or user labels. Empty banks are
// genuine evidence of no saved positions; partial loops never qualify.
function cuesEqual(a: S3CachedTrackSnapshot, b: S3CachedTrackSnapshot): boolean {
    const positions = (s: S3CachedTrackSnapshot) => s.hotCues.map(c => [c.slot,c.state,c.sampleOffset]);
    return a.hotCues.length === 8 && b.hotCues.length === 8 &&
        a.diagnostics.quickCueTrailingBytes === 0 && b.diagnostics.quickCueTrailingBytes === 0 &&
        isDeepStrictEqual(positions(a), positions(b)) && isDeepStrictEqual(a.mainCue, b.mainCue);
}
function loopsEqual(a: S3CachedTrackSnapshot, b: S3CachedTrackSnapshot): boolean {
    const positions = (s: S3CachedTrackSnapshot) => s.loops.map(l => [l.slot,l.state,l.startSamples,l.endSamples]);
    return a.loops.length === 8 && b.loops.length === 8 &&
        a.loops.every(l => l.state !== 'partial') && b.loops.every(l => l.state !== 'partial') &&
        isDeepStrictEqual(positions(a), positions(b));
}

export function compareS3AssociatedTimingEvidence(manager: Inventory, associations: Associations,
    available: readonly S3LocalLibraryResult[], context: S3LiveLibraryContext,
    networkPath: string | null): S3AssociatedTimingEvidence {
    const refused = (reason: string): S3AssociatedTimingEvidence => ({ status: 'refused', reason, timingAuthorized: false });
    try {
        const match = resolveS3LiveLibraryTrack(manager, context, networkPath);
        if (match.status !== 'resolved') return refused(match.reason);
        const binding = associations.resolve(match.handle, available);
        if (binding.status !== 'associated') return refused(`ASSOCIATION_${binding.status.toUpperCase().replace(/-/g, '_')}`);
        if (binding.remote !== match.handle || binding.local.scope.kind !== 'local' ||
            binding.timingAuthorized !== false || !manager.list().includes(binding.local))
            return refused('ASSOCIATION_HANDLE_MISMATCH');
        const relativePath = match.track.path;
        const r = manager.readTimingSnapshot(match.handle, relativePath);
        if (r.status !== 'ready') return refused('REMOTE_TIMING_UNAVAILABLE');
        const l = manager.readTimingSnapshot(binding.local, relativePath);
        if (l.status !== 'ready') return refused('ASSOCIATED_LOCAL_TIMING_UNAVAILABLE');
        if (r.timingAuthorized !== false || l.timingAuthorized !== false ||
            r.track.id !== match.track.id || r.track.path !== relativePath || l.track.path !== relativePath ||
            r.snapshot.localTrackId !== r.track.id || l.snapshot.localTrackId !== l.track.id)
            return refused('TRACK_IDENTITY_MISMATCH');
        const a = r.snapshot, b = l.snapshot;
        if (a.originDatabaseUuid.toLowerCase() !== b.originDatabaseUuid.toLowerCase() ||
            a.originTrackId !== b.originTrackId || a.filename !== b.filename ||
            a.title !== b.title || a.artist !== b.artist)
            return refused('TRACK_ORIGIN_OR_METADATA_MISMATCH');
        if (!validTiming(a) || !validTiming(b) || a.sampleRate !== b.sampleRate || a.sampleCount !== b.sampleCount)
            return refused('SAMPLE_TIMING_MISMATCH');
        if (!SHA.test(r.beatDataSha256) || r.beatDataSha256 !== l.beatDataSha256 ||
            !isDeepStrictEqual(a.defaultGrid, b.defaultGrid) || !isDeepStrictEqual(a.adjustedGrid, b.adjustedGrid))
            return refused('BEAT_GRID_MISMATCH');
        const cuePositionsEqual = cuesEqual(a,b), loopPositionsEqual = loopsEqual(a,b);
        // Re-resolve the association before publishing. Callers must repeat
        // the current-owner/deck checks before using this evidence later.
        const current = resolveS3LiveLibraryTrack(manager, context, networkPath);
        const currentBinding = associations.resolve(match.handle, available);
        if (current.status !== 'resolved' || current.handle !== match.handle || current.track.id !== match.track.id ||
            currentBinding.status !== 'associated' || currentBinding.remote !== match.handle ||
            currentBinding.local !== binding.local || currentBinding.association !== binding.association)
            return refused('EVIDENCE_RETIRED');
        return Object.freeze({ status: 'matched', networkPath: match.networkPath, relativePath,
            remote: match.handle, local: binding.local, association: binding.association,
            remoteTrackId: r.track.id, localTrackId: l.track.id, snapshot: b,
            beatDataSha256: l.beatDataSha256, cuePositionsEqual, loopPositionsEqual, timingAuthorized: false });
    } catch { return refused('TIMING_COMPARISON_FAILED'); }
}
