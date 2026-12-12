import type { StageS3MultiLibraryManager } from './s3-multi-library-manager';
import type { StageS3LiveLibraryAcquisition } from './s3-live-library-acquisition';
import type { S3LiveLibraryResolution } from './s3-live-library-resolver';
import type { S3DashboardDeck } from './s3-dashboard-state';
import type { S3SdDisplayPadEntry } from './s3-sd-display-types';
import type { S3SdDashboardPadBanks } from './s3-dashboard-sd-display-projection';

// F10C4B: display only. Four bounded per-deck decoded entries, never a
// shared filename/row ID cache. The host checks its current live owner.
// No local fallback, database downloads, beatData, pad events or timing trust.
type Source = Pick<StageS3LiveLibraryAcquisition, 'resolve' | 'isCurrent'>;
type Reader = Pick<StageS3MultiLibraryManager, 'readPadFields'>;
type Match = Extract<S3LiveLibraryResolution, { status: 'resolved' }>;
type Cached = { match: Match; entry: S3SdDisplayPadEntry | null };
const REFUSED: S3SdDashboardPadBanks = Object.freeze({
    provenance: 'SD_IMAGE_DISPLAY_ONLY', cueStatus: 'refused', loopStatus: 'refused',
    cue: null, loop: null, timeline: null
});

export class StageS3LiveLibraryPads {
    private readonly cache = new Map<S3DashboardDeck['deck'], Cached>();
    private closed = false;
    public constructor(private readonly source: Source, private readonly reader: Reader) { }
    public clear(deck: S3DashboardDeck['deck']): void { this.cache.delete(deck); }
    public close(): void { this.closed = true; this.cache.clear(); }
    private same(a: Match, b: Match): boolean {
        return a.handle === b.handle && a.networkPath === b.networkPath &&
            a.track.id === b.track.id && a.track.path === b.track.path;
    }
    private decode(match: Match): S3SdDisplayPadEntry | null {
        const result = this.reader.readPadFields(match.handle, match.track.path);
        if (result.status === 'refused' || result.track.id !== match.track.id ||
            result.track.path !== match.track.path || result.timingAuthorized !== false) return null;
        const fields = result.status === 'ready' ? result.fields : null;
        // Lazy require preserves the host's dependency-free startup controls.
        const { decodeS3SdDisplayPads } = require('./s3-sd-display-pad-decoder') as typeof import('./s3-sd-display-pad-decoder');
        return {
            metadata: {
                sdTrackId: match.track.id, networkPath: match.networkPath,
                title: match.track.title ?? '', artist: match.track.artist ?? '', album: match.track.album,
                performanceStatus: fields === null ? 'missing' : 'unique',
                hasTrackData: fields !== null && fields.trackData !== null,
                hasQuickCues: fields !== null && fields.quickCues !== null,
                hasLoops: fields !== null && fields.loops !== null,
                provenance: 'SD_IMAGE_DISPLAY_ONLY'
            },
            pads: fields === null ? null : decodeS3SdDisplayPads(fields)
        };
    }
    public read(deck: S3DashboardDeck, independentlyAdmittedIdentity = false): S3SdDashboardPadBanks | null {
        if (this.closed || !['A', 'B', 'C', 'D'].includes(deck.deck)) return null;
        const clear = (): null => { this.clear(deck.deck); return null; };
        if ((!independentlyAdmittedIdentity && deck.clockStatus !== 'fresh') || deck.trackKey === null) return clear();
        try {
            const match = this.source.resolve(deck.trackKey);
            if (match.status !== 'resolved' || match.handle.scope.kind !== 'remote' ||
                match.networkPath !== deck.trackKey || match.timingAuthorized !== false ||
                !this.source.isCurrent(match.handle)) return clear();
            let cached = this.cache.get(deck.deck);
            if (!cached || !this.same(cached.match, match)) {
                this.clear(deck.deck);
                const entry = this.decode(match);
                if (!this.source.isCurrent(match.handle)) return clear();
                cached = { match, entry }; this.cache.set(deck.deck, cached);
            }
            if (!this.source.isCurrent(match.handle)) return clear();
            if (cached.entry === null) return REFUSED;
            const { projectS3SdDisplayPads } = require('./s3-dashboard-sd-display-projection') as typeof import('./s3-dashboard-sd-display-projection');
            return projectS3SdDisplayPads(deck, cached.entry, independentlyAdmittedIdentity);
        } catch { return clear(); }
    }
}
