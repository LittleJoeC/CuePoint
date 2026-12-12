import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { StageS3LiveLibraryAcquisition } from './s3-live-library-acquisition';
import type { StageS3RemoteLibraryAcquisition } from './s3-remote-library-acquisition';
import type { S3LiveLibraryResolution } from './s3-live-library-resolver';
import { MAX_S3_ARTWORK_BYTES, artworkTestImages } from './s3-library-artwork-image';
import type { S3FetchedArtwork } from './s3-library-artwork-image';

// F10C3A: display only. One adapter per live source owner. The future host
// must exclusively schedule refresh and image I/O on the borrowed acquisition
// (never alongside the legacy artwork sidecar). It must supply the latest
// fresh deck path, not a path supplied by the browser. No timing or recording
// authorization. No local fallback or shared artwork across libraries.
type Source = Pick<StageS3LiveLibraryAcquisition, 'resolve' | 'isCurrent' | 'close'>;
type Reader = Pick<StageS3RemoteLibraryAcquisition, 'readArtwork'>;
type Resolved = Extract<S3LiveLibraryResolution, { status: 'resolved' }>;
export type S3DisplayDeck = 'A' | 'B' | 'C' | 'D';
export type S3LiveLibraryDisplay = Readonly<{
    title: string | null; artist: string | null; album: string | null;
    artworkUrl: string | null; metadataStatus: 'verified_sd_row' | 'unavailable';
    sourceName: string | null; timingAuthorized: false
}>;
export type S3LiveDisplayImage = Readonly<{ mimeType: 'image/png' | 'image/jpeg'; bytes: Buffer }>;
type Ticket = {
    deck: S3DisplayDeck; id: string; match: Resolved; loadRevision: number;
    image?: S3LiveDisplayImage | null;
    pending?: Promise<S3LiveDisplayImage | null>;
};
const DECKS: readonly S3DisplayDeck[] = ['A', 'B', 'C', 'D'];
const MAX_PENDING = 8;
const TICKET = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EMPTY: S3LiveLibraryDisplay = Object.freeze({
    title: null, artist: null, album: null,
    artworkUrl: null, metadataStatus: 'unavailable', sourceName: null, timingAuthorized: false
});
function label(s: string | null): string | null { return s?.trim().slice(0, 200) || null; }

export class StageS3LiveLibraryDisplay {
    private readonly tickets = new Map<S3DisplayDeck, Ticket>();
    private queue: Promise<void> = Promise.resolve();
    private pendingCount = 0;
    private closed = false;
    public constructor(private readonly source: Source, private readonly reader: Reader,
        private readonly currentPath: (deck: S3DisplayDeck) => string | null,
        private readonly currentRevision: (deck: S3DisplayDeck) => number | null = () => 0) { }
    private resolve(deck: S3DisplayDeck): Resolved | null {
        if (this.closed || !DECKS.includes(deck)) return null;
        try {
            const path = this.currentPath(deck);
            const result = this.source.resolve(path);
            return result.status === 'resolved' && result.networkPath === path &&
                result.handle.scope.kind === 'remote' && this.source.isCurrent(result.handle) ? result : null;
        } catch { return null; }
    }
    private same(a: Resolved, b: Resolved): boolean {
        return a.handle === b.handle && a.networkPath === b.networkPath &&
            a.track.id === b.track.id && a.track.artworkId === b.track.artworkId;
    }
    private current(ticket: Ticket): boolean {
        if (this.closed || this.tickets.get(ticket.deck) !== ticket) return false;
        const now = this.resolve(ticket.deck);
        if (now && this.same(now, ticket.match) && this.currentRevision(ticket.deck) === ticket.loadRevision) return true;
        this.tickets.delete(ticket.deck);
        return false;
    }
    // At most one image ticket per deck. No global hash/filename/row-ID key.
    // An unloaded deck, changed path, or replaced revision revokes its ticket.
    public lookup(deck: S3DisplayDeck): S3LiveLibraryDisplay {
        const match = this.resolve(deck), loadRevision = this.currentRevision(deck);
        if (!match || match.handle.scope.kind !== 'remote' || loadRevision === null) {
            this.tickets.delete(deck); return EMPTY;
        }
        let ticket = this.tickets.get(deck);
        if (!ticket || !this.same(ticket.match, match) || ticket.loadRevision !== loadRevision) {
            this.tickets.delete(deck); ticket = undefined;
            if (match.track.artworkId !== null) {
                ticket = { deck, id: randomUUID(), match, loadRevision }; this.tickets.set(deck, ticket);
            }
        }
        return Object.freeze({
            title: label(match.track.title), artist: label(match.track.artist),
            album: label(match.track.album), artworkUrl: ticket && ticket.image !== null ?
                `/api/library-artwork/${ticket.id}` : null,
            metadataStatus: 'verified_sd_row', sourceName: match.handle.scope.sourceName, timingAuthorized: false
        });
    }
    public getImage(id: string): Promise<S3LiveDisplayImage | null> {
        if (this.closed || typeof id !== 'string' || !TICKET.test(id)) return Promise.resolve(null);
        const ticket = [...this.tickets.values()].find(t => t.id === id);
        if (!ticket || !this.current(ticket)) return Promise.resolve(null);
        if (ticket.image !== undefined) return Promise.resolve(this.copy(ticket.image));
        if (ticket.pending) return ticket.pending.then(image => this.current(ticket) ? this.copy(image) : null);
        // Bound pending work even if decks are changed repeatedly during I/O.
        if (this.pendingCount >= MAX_PENDING) return Promise.resolve(null);
        this.pendingCount++;
        const work = this.queue.then(async (): Promise<S3LiveDisplayImage | null> => {
            if (!this.current(ticket)) return null;
            let result: S3FetchedArtwork;
            try { result = await this.reader.readArtwork(ticket.match.handle, ticket.match.track.id); }
            catch {
                // A rejected transfer may have poisoned the service. Retire
                // metadata only; the external owner retains the live clock.
                this.close(); return null;
            }
            if (!this.current(ticket)) return null;
            if (result.status !== 'ready' || result.artworkId !== ticket.match.track.artworkId ||
                !Buffer.isBuffer(result.bytes) || result.bytes.length === 0 || result.bytes.length > MAX_S3_ARTWORK_BYTES ||
                !((result.origin === 'embedded' && result.mimeType === 'image/png') ||
                    (result.origin === 'external-remote' && result.mimeType === 'image/jpeg'))) {
                ticket.image = null; return null;
            }
            ticket.image = { mimeType: result.mimeType, bytes: Buffer.from(result.bytes) };
            return ticket.image;
        }).finally(() => { this.pendingCount--; ticket.pending = undefined; });
        ticket.pending = work;
        this.queue = work.then((): void => { }, (): void => { });
        return work.then(image => this.current(ticket) ? this.copy(image) : null);
    }
    private copy(image: S3LiveDisplayImage | null): S3LiveDisplayImage | null {
        return image ? { mimeType: image.mimeType, bytes: Buffer.from(image.bytes) } : null;
    }
    public close(): void {
        if (this.closed) return;
        this.closed = true; this.tickets.clear(); this.source.close();
    }
}

async function selfTest(): Promise<void> {
    const deviceToken = randomUUID(), sessionId = randomUUID(), informationUuid = randomUUID();
    const handle = (sourceName: string): Resolved['handle'] => ({
        scope: { kind: 'remote', deviceToken, sessionId, sourceName }, revision: randomUUID(),
        informationUuid, sha256: 'a'.repeat(64), imageBytes: 4096, timingAuthorized: false
    });
    const a = handle('Joe (SD)'), b = handle('Nick (SD)');
    const path = (h: Resolved['handle'], file = 'Same.flac'): string => {
        assert.ok(h.scope.kind === 'remote');
        return `net://${deviceToken}/${h.scope.sourceName}/Engine Library/Music/${file}`;
    };
    const track = (h: Resolved['handle'], file = 'Same.flac'): Resolved => ({
        status: 'resolved',
        handle: h, networkPath: path(h, file), timingAuthorized: false,
        track: { id: 1, path: 'Music/' + file, title: h === a ? 'Joe title' : 'Nick title', artist: 'Artist', album: null, artworkId: 1 }
    });
    const matches = new Map([[path(a), track(a)], [path(b), track(b)]]);
    let active = [a, b], retired = false, fail = false, calls = 0, inFlight = 0, peak = 0;
    let pause: Promise<void> | null = null;
    let invalid: 'none' | 'missing' | 'wrong-id' | 'local' = 'none';
    const paths = new Map<S3DisplayDeck, string>([['A', path(a)], ['B', path(b)]]);
    const source: Source = {
        resolve: p => p && matches.get(p) || { status: 'unavailable', reason: 'TRACK_UNAVAILABLE' },
        isCurrent: h => active.includes(h) && !retired, close: () => { retired = true; active = []; }
    };
    const images = artworkTestImages();
    const reader: Reader = {
        readArtwork: async (h, id) => {
            calls++; peak = Math.max(peak, ++inFlight);
            try {
                assert.equal(id, 1); if (pause) await pause;
                if (fail) throw Error('Transport failed');
                if (invalid === 'missing') return { status: 'unavailable', reason: 'Missing artwork' };
                if (invalid === 'wrong-id') return { status: 'ready', origin: 'external-remote', mimeType: 'image/jpeg', artworkId: 2, bytes: images.jpegA };
                if (invalid === 'local') return { status: 'ready', origin: 'external-local', mimeType: 'image/jpeg', artworkId: 1, bytes: images.jpegA };
                if (h === a) return { status: 'ready', origin: 'external-remote', mimeType: 'image/jpeg', artworkId: 1, bytes: images.jpegA };
                return { status: 'ready', origin: 'embedded', mimeType: 'image/png', artworkId: 1, bytes: images.png };
            } finally { inFlight--; }
        }
    };
    const revisions = new Map<S3DisplayDeck, number>([['A', 1], ['B', 1]]);
    const display = new StageS3LiveLibraryDisplay(source, reader, d => paths.get(d) ?? null,
        d => revisions.get(d) ?? null);
    const idOf = (d: S3DisplayDeck): string => {
        const url = display.lookup(d).artworkUrl; assert.ok(url); return url.split('/').pop()!;
    };
    try {
        const aid = idOf('A'), bid = idOf('B'); assert.notEqual(aid, bid);
        assert.equal(display.lookup('A').title, 'Joe title'); assert.equal(display.lookup('B').title, 'Nick title');
        assert.equal(display.lookup('A').sourceName, 'Joe (SD)'); assert.equal(display.lookup('B').sourceName, 'Nick (SD)');
        assert.equal(display.lookup('A').timingAuthorized, false);
        const [jpeg, png, duplicate] = await Promise.all([display.getImage(aid), display.getImage(bid), display.getImage(aid)]);
        assert.ok(jpeg && png && duplicate); assert.equal(jpeg.mimeType, 'image/jpeg'); assert.equal(png.mimeType, 'image/png');
        assert.deepEqual(jpeg.bytes, images.jpegA); assert.deepEqual(png.bytes, images.png);
        assert.equal(calls, 2); assert.equal(peak, 1);
        jpeg.bytes.fill(0); assert.deepEqual((await display.getImage(aid))?.bytes, images.jpegA);
        assert.equal(await display.getImage('../../m.db'), null); assert.equal(await display.getImage(randomUUID()), null);
        console.log('Independent JPEG/PNG tickets, serialized I/O and owned image copies: PASS');

        // Same path, same row, but a new load revision: even without an
        // intervening /api/state poll, the old ticket must be revoked.
        revisions.set('A', 2); assert.equal(await display.getImage(aid), null);
        const reload = idOf('A'); assert.notEqual(reload, aid);
        let releaseReload!: () => void; pause = new Promise<void>(resolve => { releaseReload = resolve; });
        const pendingReload = display.getImage(reload); await Promise.resolve();
        revisions.set('A', 3); releaseReload(); assert.equal(await pendingReload, null); pause = null;
        paths.delete('A'); assert.equal(await display.getImage(reload), null); assert.equal(display.lookup('A').metadataStatus, 'unavailable');
        assert.equal(idOf('B'), bid);
        console.log('BUG-02 same-path load revision and late artwork refusal: PASS');
        const b2 = handle('Nick (SD)'); active = [a, b2]; matches.set(path(b), track(b2));
        assert.equal(await display.getImage(bid), null); const newBid = idOf('B'); assert.notEqual(newBid, bid);
        let release!: () => void; pause = new Promise<void>(resolve => { release = resolve; });
        const pending = display.getImage(newBid); await Promise.resolve(); paths.delete('B'); release();
        assert.equal(await pending, null); assert.equal(display.lookup('B').artworkUrl, null);
        console.log('Deck unload, revision replacement and late artwork completion refusal: PASS');

        pause = null;
        for (const mode of ['missing', 'wrong-id', 'local'] as const) {
            invalid = mode; paths.set('A', path(a)); const bad = idOf('A');
            assert.equal(await display.getImage(bad), null);
            assert.equal(display.lookup('A').artworkUrl, null);
            assert.equal(display.lookup('A').metadataStatus, 'verified_sd_row');
            assert.equal(retired, false);
            paths.delete('A'); display.lookup('A');
        }
        invalid = 'none';
        console.log('Missing, mismatched and local artwork refusal preserves display metadata: PASS');
        paths.set('A', path(a)); const fresh = idOf('A'); fail = true;
        assert.equal(await display.getImage(fresh), null); assert.ok(retired);
        assert.equal(display.lookup('A').metadataStatus, 'unavailable');
        assert.equal(await display.getImage(fresh), null);
        console.log('Transport rejection retires metadata and revokes tickets: PASS');
    } finally { display.close(); }
    console.log('S3-F10C3A live library display adapter: PASS (hardware NONE)');
}
if (require.main === module) selfTest().catch(error => { console.error(error); process.exitCode = 1; });
