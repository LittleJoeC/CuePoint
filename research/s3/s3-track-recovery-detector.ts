import { createHash } from 'node:crypto';
import { parseS3LiveNetworkPath } from './s3-live-library-resolver';
import { scanS3ReplayRecording } from './s3-streaming-replay-reader';
import type { S3StreamingReplayObservation, S3StreamingReplaySummary } from './s3-streaming-replay-reader';

// R10: read-only evidence qualification. No recovery state, DB lookups,
// timing authorization or writes. Consume during a validated streaming scan;
// discard the detector if the scan fails. Publication must revalidate against
// the exact telemetry identity and independently regenerate these candidates.
export const S3_TRACK_RECOVERY_DETECTOR_VERSION = 'R10-detector-2';
const DECKS = ['A', 'B', 'C', 'D'] as const;
type Deck = typeof DECKS[number];
const MAX_ISSUES = 1024;
const MAX_TEXT = 8192;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const FIELDS = /^\/Engine\/Deck([1-4])\/Track\/(TrackNetworkPath|SongLoaded|TrackName|SongName|ArtistName|TrackUri|SampleRate)$/;
export type S3TrackRecoveryEvidence = Readonly<{
    order: number; line: number; startByte: number; endByte: number;
    recordedElapsedNs: string; virtualTimeNs: string;
    nested?: string; // exact JSON pointer inside the original bootstrap record
}>;
type Mark<T> = { value: T; ref: S3TrackRecoveryEvidence };
type Scope = { generation: number; sourceSessionToken: number; deviceToken: string; connection: S3TrackRecoveryEvidence; recordingStart: S3TrackRecoveryEvidence };
type Kind = 'missing_transition' | 'metadata_completion' | 'startup_identity';
type Finding = Readonly<{
    type: Kind; status: 'qualified' | 'ambiguous' | 'insufficient'; reason: string;
    deck: Deck; generation: number; sourceSessionToken: number; deviceToken: string;
    networkPath: string; trackPath: string | null; title: string | null; artist: string | null;
    effective: S3TrackRecoveryEvidence | null; evidence: readonly S3TrackRecoveryEvidence[];
    timingAuthorized: false;
}>;
export type S3TrackRecoveryFinding = Finding & Readonly<{ id: string }>;
export type S3TrackRecoveryScan = Readonly<{
    detectorVersion: string; telemetry: { bytes: number; sha256: string; eventCount: number; durationNs: string; hasFinalFinishMarker: boolean };
    status: 'complete' | 'limit_exceeded'; findings: readonly S3TrackRecoveryFinding[];
    qualified: number; ambiguous: number; insufficient: number; prematureComplete: number;
    timingAuthorized: false;
}>;
function object(v: unknown): Record<string, unknown> | null {
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
}
function string(v: unknown): string | null {
    return typeof v === 'string' && v.length <= MAX_TEXT && !/[\x00-\x1f\x7f]/.test(v) ? v : null;
}
function nonempty(v: unknown): string | null { const s = string(v); return s && s.trim() ? s : null; }
function nat(v: unknown): v is number { return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0; }
function locator(row: S3StreamingReplayObservation, nested?: string): S3TrackRecoveryEvidence {
    return { order: row.order, line: row.lineNumber, startByte: row.startOffset, endByte: row.endOffset,
        recordedElapsedNs: row.recordedElapsedNs.toString(), virtualTimeNs: row.virtualTimeNs.toString(), ...(nested === undefined ? {} : { nested }) };
}
function scopedPath(path: string, scope: Scope) {
    const parsed = parseS3LiveNetworkPath(path);
    return parsed?.deviceToken === scope.deviceToken.toLowerCase() ? parsed : null;
}
function mark<T>(value: T, row: S3StreamingReplayObservation): Mark<T> { return { value, ref: locator(row) }; }
function sorted(refs: S3TrackRecoveryEvidence[]): S3TrackRecoveryEvidence[] {
    return [...new Map(refs.map(r => [`${r.order}:${r.nested ?? ''}`, r])).values()].sort((a,b) => a.order-b.order);
}
type Episode = {
    path: string; scope: Scope; deck: Deck; announcement: S3TrackRecoveryEvidence;
    reload: boolean; pathRef: S3TrackRecoveryEvidence; negative: S3TrackRecoveryEvidence | null; positive: S3TrackRecoveryEvidence | null;
    name: Mark<string> | null; title: Mark<string> | null; artist: Mark<string> | null;
    rate: Mark<number> | null; conflict: boolean; unsupported: boolean;
    callback: Mark<{ title: string | null; artist: string | null }> | null;
    playing: Mark<{ title: string | null; artist: string | null }> | null; callbackCount: number; complete: boolean; prematureComplete: boolean;
};
type Startup = { scope: Scope; path: string; effective: S3TrackRecoveryEvidence; refs: S3TrackRecoveryEvidence[];
    corroboration: Mark<{ title: string; artist: string }> | null; title: Mark<string> | null; artist: Mark<string> | null; conflict: boolean; seeded: boolean };
type DeckState = { episode: Episode | null; startup: Startup | null; sawIdentity: boolean };
function blank(): DeckState { return { episode: null, startup: null, sawIdentity: false }; }
function episode(scope: Scope, deck: Deck, path: string, row: S3StreamingReplayObservation, reload = false): Episode {
    return { scope, deck, path, announcement: locator(row), reload, pathRef: locator(row), negative: null, positive: null, name: null, title: null,
        artist: null, rate: null, conflict: false, unsupported: false, callback: null, playing: null, callbackCount: 0, complete: false, prematureComplete: false };
}

export class StageS3TrackRecoveryDetector {
    private generation: number | null = null;
    private token: number | null = null;
    private recordingStart: S3TrackRecoveryEvidence | null = null;
    private scope: Scope | null = null;
    private decks = new Map<Deck, DeckState>(DECKS.map(d => [d, blank()]));
    private findings: Finding[] = [];
    private exceeded = false;
    private finalized = false;
    private startupSeen = false;
    private prematureComplete = 0;
    private count = 0;

    private retain(f: Finding): void {
        if (this.findings.length >= MAX_ISSUES) this.exceeded = true;
        else this.findings.push(f);
    }
    private closeEpisode(d: DeckState, boundary?: S3TrackRecoveryEvidence): void {
        const e = d.episode; d.episode = null;
        if (!e) return;
        if (e.prematureComplete) this.prematureComplete++;
        // A complete original callback already represents the transition.
        // An unload without a new positive flag is not a same-path reload.
        if (e.complete || (e.reload && !e.positive && !e.callbackCount)) return;
        const p = scopedPath(e.path, e.scope);
        const refs = [e.scope.recordingStart, e.scope.connection, e.announcement, e.pathRef];
        for (const x of [e.negative, e.positive, e.name?.ref, e.title?.ref, e.artist?.ref, e.rate?.ref, e.callback?.ref, e.playing?.ref, boundary]) if (x) refs.push(x);
        const inconsistent = (m: Episode['callback']): boolean => m !== null &&
            ((m.value.title !== null && m.value.title !== e.title?.value) ||
             (m.value.artist !== null && m.value.artist !== e.artist?.value));
        const conflict = e.conflict || e.unsupported || e.callbackCount > 1 || inconsistent(e.callback) || inconsistent(e.playing);
        const enough = p !== null && e.positive !== null && e.name !== null && e.name.value.endsWith(`/Engine Library/${p.relativePath}`) &&
            e.title !== null && e.artist !== null && e.rate !== null &&
            (!e.negative || (e.title.ref.order > e.negative.order && e.artist.ref.order > e.negative.order && e.rate.ref.order > e.negative.order)) &&
            (!e.reload || e.name.ref.order > e.announcement.order);
        const status = conflict ? 'ambiguous' : enough ? 'qualified' : 'insufficient';
        // Metadata completion never inserts a second load. Its activation is
        // at or after the original callback, positive flag, and metadata.
        // Missing transition uses the positive flag even if later evidence
        // corroborates it; effective and evidence locators remain separate.
        const type: Kind = e.callbackCount ? 'metadata_completion' : 'missing_transition';
        let effective = e.positive;
        if (type === 'metadata_completion' && effective) {
            for (const r of [e.callback?.ref, e.title?.ref, e.artist?.ref]) if (r && r.order > effective.order) effective = r;
        }
        this.retain({ type, status, reason: conflict ? 'conflicting_or_unsupported_evidence' : enough ? 'corroborated_load' : 'missing_required_evidence',
            deck: e.deck, generation: e.scope.generation, sourceSessionToken: e.scope.sourceSessionToken, deviceToken: e.scope.deviceToken,
            networkPath: e.path, trackPath: p?.relativePath ?? null, title: e.title?.value ?? null, artist: e.artist?.value ?? null,
            effective: status === 'qualified' ? effective : null, evidence: sorted(refs), timingAuthorized: false });
    }
    private closeStartup(deck: Deck, d: DeckState, boundary?: S3TrackRecoveryEvidence): void {
        const s = d.startup; d.startup = null;
        if (!s || s.seeded) return;
        const p = scopedPath(s.path, s.scope);
        const c = s.corroboration;
        const conflict = s.conflict || !!(c && ((s.title && s.title.value !== c.value.title) || (s.artist && s.artist.value !== c.value.artist)));
        const status = conflict ? 'ambiguous' : p && c ? 'qualified' : 'insufficient';
        this.retain({ type: 'startup_identity', status, reason: conflict ? 'contradictory_startup_evidence' : c && p ? 'bootstrap_and_later_corroboration' : 'missing_startup_corroboration',
            deck, generation: s.scope.generation, sourceSessionToken: s.scope.sourceSessionToken, deviceToken: s.scope.deviceToken,
            networkPath: s.path, trackPath: p?.relativePath ?? null, title: c?.value.title ?? null, artist: c?.value.artist ?? null,
            effective: status === 'qualified' ? s.effective : null,
            evidence: sorted([...s.refs, ...(c ? [c.ref] : []), ...(s.title ? [s.title.ref] : []), ...(s.artist ? [s.artist.ref] : []), ...(boundary ? [boundary] : [])]), timingAuthorized: false });
    }
    private resetScope(boundary?: S3TrackRecoveryEvidence): void {
        for (const [deck,d] of this.decks) { this.closeEpisode(d,boundary); this.closeStartup(deck,d,boundary); }
        this.decks = new Map(DECKS.map(d => [d,blank()])); this.scope = null; this.startupSeen = false;
    }
    private bootstrap(row: S3StreamingReplayObservation, scope: Scope): void {
        const r = row.record;
        if (this.startupSeen) {
            for (const d of this.decks.values()) if (d.startup) d.startup.conflict = true;
            return;
        }
        this.startupSeen = true;
        if (typeof r.hostHrtimeNs !== 'string' || !/^\d{1,30}$/.test(r.hostHrtimeNs)) return;
        const bootstrapHostNs = BigInt(r.hostHrtimeNs);
        if (r.schema !== 'StageS3-F9C4A3-bootstrap-v1' || r.sourceDeviceToken !== scope.deviceToken || r.sourceSessionToken !== scope.sourceSessionToken ||
            !Array.isArray(r.deckContexts) || !Array.isArray(r.startupEvidence) || r.deckContexts.length > 4 || r.startupEvidence.length > 4) return;
        for (const deck of DECKS) {
            const d = this.decks.get(deck)!;
            if (d.sawIdentity) continue;
            const cs = r.deckContexts.map((v,i) => ({v:object(v),i})).filter(x => x.v?.deck === deck);
            const es = r.startupEvidence.map((v,i) => ({v:object(v),i})).filter(x => x.v?.deck === deck);
            if (cs.length !== 1 || es.length !== 1) continue;
            const c = cs[0].v!, e = es[0].v!;
            if (c.seededTrackLoaded !== false || e.admissionPhase !== 'confirmed' || e.pinnedPath !== true ||
                e.omitted !== 0 || !Array.isArray(e.observations) || e.observations.length > 16 || e.count !== e.observations.length) continue;
            let path: string | null = null, positive = false, confirmed = false, last = -1n, valid = true;
            let pathRef: S3TrackRecoveryEvidence | null = null, posRef: S3TrackRecoveryEvidence | null = null, cbRef: S3TrackRecoveryEvidence | null = null;
            for (let i=0;i<e.observations.length;i++) {
                const o = object(e.observations[i]);
                if (!o || typeof o.observedHostHrtimeNs !== 'string' || !/^\d{1,30}$/.test(o.observedHostHrtimeNs)) { valid=false; break; }
                const t=BigInt(o.observedHostHrtimeNs); if(t<last || t>bootstrapHostNs){valid=false;break;} last=t;
                const ref=locator(row,`/startupEvidence/${es[0].i}/observations/${i}`);
                if(o.field==='TrackNetworkPath') {
                    if(o.ignoredInterval===-1) continue;
                    const next=nonempty(o.value); if(next!==path || next===null){path=next;positive=false;confirmed=false;posRef=null;cbRef=null;pathRef=ref;}
                } else if(o.field==='SongLoaded') {
                    if(o.value===true && path){positive=true;posRef=ref;}
                    else {positive=false;confirmed=false;posRef=null;cbRef=null;}
                } else if(o.field==='trackLoaded') {
                    confirmed=positive && path!==null && o.value===path && o.trackPathPresent===true;
                    cbRef=confirmed?ref:null;
                }
            }
            if (!valid || !path || !positive || !confirmed || !pathRef || !posRef || !cbRef || !scopedPath(path,scope) ||
                (nonempty(c.trackKey)!==null && c.trackKey!==path)) continue;
            d.startup={scope,path,effective:locator(row),refs:[scope.recordingStart,scope.connection,locator(row,`/deckContexts/${cs[0].i}`),locator(row,`/startupEvidence/${es[0].i}`),pathRef,posRef,cbRef],corroboration:null,title:null,artist:null,conflict:false,seeded:false};
        }
    }
    public observe(row: S3StreamingReplayObservation): void {
        if (this.finalized) throw Error('Detector already finalized.');
        this.count++;
        const r=row.record;
        // Ignore all unscoped/old events, including foreign devices.
        if(!nat(r.generation) || (this.generation!==null && r.generation<this.generation)) return;
        if(r.generation!==this.generation){this.resetScope(locator(row));this.generation=r.generation;this.token=null;this.recordingStart=null;}
        if(r.kind==='recordingStarted'){this.resetScope(locator(row));this.token=nat(r.sourceSessionToken)&&r.sourceSessionToken>0?r.sourceSessionToken:null;this.recordingStart=locator(row);return;}
        if(r.kind==='connected'){
            this.resetScope(locator(row));
            if(this.token!==null && this.recordingStart!==null && typeof r.deviceToken==='string' && UUID.test(r.deviceToken)) this.scope={generation:r.generation,sourceSessionToken:this.token,deviceToken:r.deviceToken,connection:locator(row),recordingStart:this.recordingStart};
            return;
        }
        if(r.kind==='finished'){this.resetScope(locator(row));return;}
        const scope=this.scope;if(!scope)return;
        if(r.kind==='bootstrapSnapshot'){this.bootstrap(row,scope);return;}
        if(r.kind==='stateMap'){
            if(r.deviceToken!==scope.deviceToken || typeof r.path!=='string')return;
            const m=FIELDS.exec(r.path);if(!m)return;
            const raw=object(r.raw);if(!raw)return;
            const deck=DECKS[Number(m[1])-1],d=this.decks.get(deck)!,field=m[2];
            if(field==='TrackNetworkPath'){
                const path=string(raw.string); if(path===null){if(d.episode)d.episode.conflict=true;if(d.startup)d.startup.conflict=true;return;}
                d.sawIdentity=true;
                // Same-path duplicate does not create a new generation. Any
                // announcement ends the startup-only corroboration interval.
                this.closeStartup(deck,d,locator(row));
                if(d.episode?.path===path){d.episode.pathRef=locator(row);return;}
                this.closeEpisode(d,locator(row));
                if(path!=='') d.episode=episode(scope,deck,path,row);
                return;
            }
            if(field==='SongLoaded' && raw.state===false){
                d.sawIdentity=true;this.closeStartup(deck,d,locator(row));
                if(d.episode?.positive){const previous=d.episode.path, pathRef=d.episode.pathRef;this.closeEpisode(d,locator(row));d.episode=episode(scope,deck,previous,row,true);d.episode.pathRef=pathRef;}
            }
            if(d.startup){
                const s=d.startup;
                if(field==='SongLoaded' && typeof raw.state!=='boolean') s.conflict=true;
                if(field==='SongName'||field==='ArtistName'){
                    const key=field==='SongName'?'title':'artist', v=nonempty(raw.string);
                    if(v===null || (s[key] && s[key]!.value!==v))s.conflict=true;
                    else s[key]=mark(v,row);
                }else if(field==='TrackName'){
                    const p=scopedPath(s.path,s.scope), name=nonempty(raw.string);
                    if(!p||!name||!name.endsWith(`/Engine Library/${p.relativePath}`))s.conflict=true;
                }else if(field==='TrackUri' && raw.string!==undefined && raw.string!==null && raw.string!=='')s.conflict=true;
            }
            const e=d.episode;if(!e)return;
            if(field==='SongLoaded'){
                if(raw.state===false){if(!e.negative)e.negative=locator(row);e.title=null;e.artist=null;e.rate=null;}
                else if(raw.state===true){if(!e.positive)e.positive=locator(row);}
                else e.conflict=true;
            }else if(field==='TrackUri'){
                if(raw.string!==undefined && raw.string!==null && raw.string!=='') e.unsupported=true;
            }else if(field==='SampleRate'){
                const v=raw.value;if(nat(v)&&v>=8000&&v<=384000){if(e.rate&&e.rate.value!==v)e.conflict=true;e.rate=mark(v,row);}else {e.rate=null;if(e.positive)e.conflict=true;}
            }else{
                const v=nonempty(raw.string);
                const key=field==='TrackName'?'name':field==='SongName'?'title':'artist';
                if(v!==null){if(e[key]&&e[key]!.value!==v)e.conflict=true;e[key]=mark(v,row);}
                else {if(e.positive)e.conflict=true;e[key]=null;}
            }
            return;
        }
        if(r.kind!=='trackLoaded'&&r.kind!=='nowPlaying')return;
        const m=typeof r.deck==='string'?/^1([ABCD])$/.exec(r.deck):null;if(!m)return;
        const deck=m[1] as Deck,d=this.decks.get(deck)!;
        const path=nonempty(r.networkPath),title=nonempty(r.title),artist=nonempty(r.artist);
        if(d.startup){
            const s=d.startup;
            if(path!==s.path)s.conflict=true;
            else if(r.kind==='trackLoaded' && r.bootstrapSnapshot===true)s.seeded=true;
            else if(r.kind==='nowPlaying' && title&&artist){
                if(s.corroboration&&(s.corroboration.value.title!==title||s.corroboration.value.artist!==artist))s.conflict=true;
                if(!s.corroboration)s.corroboration=mark({title,artist},row);
            } else if(r.kind==='trackLoaded')s.conflict=true;
        }
        const e=d.episode;if(!e)return;
        // Legacy nowPlaying may omit the path after a confirmed raw load.
        // Matching metadata is not a conflicting identity, but a pathless
        // callback must never supply missing evidence or a transition anchor.
        // Explicitly different/malformed paths, mismatching metadata and
        // unconfirmed loads retain the existing fail-closed behavior.
        if(r.kind==='nowPlaying' && r.networkPath===undefined && e.positive &&
            title!==null && artist!==null && title===e.title?.value && artist===e.artist?.value) return;
        if(path!==e.path){e.conflict=true;return;}
        if(r.kind==='nowPlaying'){
            if((title&&e.title&&title!==e.title.value)||(artist&&e.artist&&artist!==e.artist.value)||
                (e.playing&&((title&&e.playing.value.title&&title!==e.playing.value.title)||(artist&&e.playing.value.artist&&artist!==e.playing.value.artist)))) e.conflict=true;
            if((title||artist)&&!e.playing)e.playing=mark({title,artist},row);
            return;
        }
        e.callbackCount++;
        const p=scopedPath(e.path,scope);
        const validPath=p!==null&&r.trackPath===p.relativePath&&r.dbSourceName===`net://${scope.deviceToken}/${p.sourceName}`;
        if(!validPath|| (r.trackUri!==undefined&&r.trackUri!==null&&r.trackUri!==''))e.unsupported=true;
        if(!e.callback)e.callback=mark({title,artist},row);
        if(title&&artist&&validPath){e.complete=true;if(e.negative&&!e.positive)e.prematureComplete=true;}
    }
    public finish(summary: S3StreamingReplaySummary): S3TrackRecoveryScan {
        if(this.finalized||summary.eventCount!==this.count||!(/^[0-9a-f]{64}$/).test(summary.sha256))throw Error('Detector scan binding mismatch.');
        this.finalized=true;this.resetScope();
        // Refuse a partial candidate inventory on resource exhaustion.
        const findings=this.exceeded?[]:this.findings.sort((a,b)=>(a.effective??a.evidence[1]).order-(b.effective??b.evidence[1]).order||(a.deck<b.deck?-1:a.deck>b.deck?1:0)).map(f=>({ ...f,
            id:createHash('sha256').update(JSON.stringify([S3_TRACK_RECOVERY_DETECTOR_VERSION,summary.sha256,f.type,f.deck,f.generation,f.sourceSessionToken,f.deviceToken,f.networkPath,f.evidence.map(r=>[r.order,r.nested??null])])).digest('hex') }));
        return {detectorVersion:S3_TRACK_RECOVERY_DETECTOR_VERSION,telemetry:{bytes:summary.fileBytes,sha256:summary.sha256,eventCount:summary.eventCount,durationNs:summary.durationNs.toString(),hasFinalFinishMarker:summary.hasFinalFinishMarker},
            status:this.exceeded?'limit_exceeded':'complete',findings,qualified:findings.filter(f=>f.status==='qualified').length,
            ambiguous:findings.filter(f=>f.status==='ambiguous').length,insufficient:findings.filter(f=>f.status==='insufficient').length,prematureComplete:this.prematureComplete,timingAuthorized:false};
    }
}
export function scanS3TrackRecovery(file: string): S3TrackRecoveryScan {
    const detector=new StageS3TrackRecoveryDetector();
    const summary=scanS3ReplayRecording(file,row=>detector.observe(row));
    return detector.finish(summary);
}
if(require.main===module){
    try {if(process.argv.length!==3)throw Error('Usage: <original telemetry JSONL>');const start=performance.now();const result=scanS3TrackRecovery(process.argv[2]);console.log(JSON.stringify({...result,scanMs:performance.now()-start},null,2));if(result.status!=='complete')process.exitCode=1;}
    catch(e){console.error('R10 track recovery scan failed:',e);process.exitCode=1;}
}
