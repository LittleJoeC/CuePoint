import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { StageS2RecordedReplay } from '../s2/s2-recorded-replay';
import type { ReplayObservation } from '../s2/s2-recorded-replay';
import { StageS3IndexedReplayRecording } from './s3-indexed-replay-recording';
import { S3ReplayTrackRecoveryScan, activeS3ReplayCorrections, assertS3ReplayTrackRecoveryCurrent,
    unavailableS3ReplayTrackRecovery, S3_RECOVERED_TRACK_PROVENANCE } from './s3-track-recovery-replay';
import type { S3ReplayTrackRecovery } from './s3-track-recovery-replay';
import type { S3TrackRecoveryCorrection } from './s3-track-recovery-companion';

// F9C5A1: offline, read-only Stage S3 recording reconstruction.
// Intentionally independent of StageLinqInstance, all live adapters, and
// hardware/SD access. Displays RAW recorded beats/samples only: source
// sample rate and source-position seconds are NOT inferred here.
// Audio syncing, clock calibration, transport prediction, and a browser
// replay UI are future, independently validated checkpoints.

const DECKS = ['A', 'B', 'C', 'D'] as const;
export type S3OfflineDeck = typeof DECKS[number];
const MAX_INPUT_BYTES = 256 * 1024 * 1024;
const FULL_FADER_RAW = 1.27;
const FRESH_BEAT_NS = 500_000_000n;

// Derived, immutable admission for one exact recorded load interval. A
// correction can identify a track but never attest to a timing packet.
type RecoveredTimingInterval = Readonly<{
    correction: S3TrackRecoveryCorrection;
    recordingStart: number;
    connection: number;
    start: number;
}>;

type MutableDeck = {
    trackKey: string | null;
    title: string | null;
    artist: string | null;
    trackPath: string | null;
    trackProvenance: string;
    beat: number | null;
    bpm: number | null;
    samplesRaw: number | null;
    beatVerifiedAtPacket: boolean;
    beatReceivedNs: bigint | null;
    lastBeatOrder: number | null;
    recoveredInterval: RecoveredTimingInterval | null;
    recoveredPacketOrder: number | null;
    faderPosition: number | null;
};

// Optional display-only observer during checkpoint construction. Only an
// admitted trackLoaded event is reported; no callbacks during replay seeks.
type TrackLoadObserver = (deck: S3OfflineDeck,
    track: Readonly<Pick<MutableDeck, 'title' | 'artist' | 'faderPosition'>>, atNs: bigint) => void;

export type S3OfflineDeckSnapshot = Readonly<{
    deck: S3OfflineDeck;
    trackKey: string | null;
    title: string | null;
    artist: string | null;
    trackPath: string | null;
    trackProvenance: string;
    beat: number | null;
    bpm: number | null;
    samplesRaw: number | null;
    beatAgeMs: number | null;
    beatStatus: 'fresh_verified' | 'unverified' | 'stale' | 'unavailable';
    faderPosition: number | null;
    // Estimated preview eligibility only; raw timing and authenticated
    // position are unchanged. Absent for ordinary recorded identities.
    recoveredTimingAssociated?: boolean;
    // Do not guess seconds without a verified source sample rate.
    positionSeconds: null;
}>;

export type S3OfflineReplaySnapshot = Readonly<{
    elapsedSeconds: number;
    durationSeconds: number;
    processedEvents: number;
    totalEvents: number;
    recordingComplete: boolean;
    bootstrapSchema: string | null;
    bootstrapAdmission: string | null;
    deviceToken: string | null;
    mixerMapping: 'default_sc_live4' | 'refused_assignment';
    crossfaderPosition: number | null;
    decks: readonly S3OfflineDeckSnapshot[];
}>;

function textOrNull(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 &&
        value.length <= 4096 ? value : null;
}
function finite(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value)
        ? value : null;
}
function rawNumber(value: unknown): number | null {
    if (value !== null && typeof value === 'object' &&
        !Array.isArray(value)) {
        const o = value as Record<string, unknown>;
        return finite(o.value);
    }
    return finite(value);
}
function normalizeMixer(raw: unknown): number | null {
    const n = rawNumber(raw);
    // Only validated, physically plausible 0..1.27 values can be shown.
    return n !== null && n >= 0 && n <= FULL_FADER_RAW
        ? n / FULL_FADER_RAW : null;
}
function newDeck(): MutableDeck {
    return {
        trackKey: null, title: null, artist: null, trackPath: null,
        trackProvenance: 'unavailable', beat: null, bpm: null,
        samplesRaw: null, beatVerifiedAtPacket: false,
        beatReceivedNs: null, lastBeatOrder: null, recoveredInterval: null,
        recoveredPacketOrder: null, faderPosition: null
    };
}

// F9C7C: immutable snapshots of the reducer, not predicted state. The
// cursor is the number of events applied, including ignored events.
const MIN_CHECKPOINT_STRIDE = 512;
const MAX_CHECKPOINTS = 2048;
type ReplayCheckpoint = Readonly<{
    timeNs: bigint;
    processed: number;
    generation: number | null;
    recoveryRecordingStart: number | null;
    recoveryConnection: number | null;
    token: string | null;
    bootstrapSchema: string | null;
    bootstrapAdmission: string | null;
    recordingComplete: boolean;
    assignmentRefused: boolean;
    crossfader: number | null;
    decks: readonly Readonly<MutableDeck>[];
}>;

export class StageS3OfflineRecordingReplay {
    private readonly observations: ReplayObservation[] = [];
    private readonly checkpoints: ReplayCheckpoint[] = [];
    private checkpointStride = MIN_CHECKPOINT_STRIDE;
    private readonly indexed: StageS3IndexedReplayRecording | null = null;
    private indexedInvalidated = false;
    private recoveryReport:S3ReplayTrackRecovery|null=null;
    private recoveryFile:string|null=null;
    private recoveryCorrections=new Map<number,S3TrackRecoveryCorrection[]>();
    private readonly recoveryTimingStarts=new Map<number,RecoveredTimingInterval[]>();
    private recoveryRecordingStart:number|null=null;
    private recoveryConnection:number|null=null;
    public get trackRecovery():S3ReplayTrackRecovery|null {this.requireUsable();return this.recoveryReport;}
    private lastSeekAppliedEvents = 0;
    private timeNs = 0n;
    private processed = 0;
    private generation: number | null = null;
    private token: string | null = null;
    private bootstrapSchema: string | null = null;
    private bootstrapAdmission: string | null = null;
    private recordingComplete = false;
    private assignmentRefused = false;
    private crossfader: number | null = null;
    private readonly decks = new Map<S3OfflineDeck, MutableDeck>();

    // R3D: explicit opt-in until the dashboard's disk-read error handling and
    // lifecycle are validated. Existing callers keep the eager backend.
    public constructor(filePath: string, enableCheckpoints = true,
        storage: 'eager' | 'indexed' = 'eager', observeTrackLoad?: TrackLoadObserver,
        recoverySessionId?:string|null) {
        assert.ok(storage === 'eager' || storage === 'indexed', 'Unsupported replay storage mode.');
        assert.ok(!observeTrackLoad || enableCheckpoints, 'Track observation requires checkpoint construction.');
        assert.ok(recoverySessionId===undefined||(storage==='indexed'&&enableCheckpoints&&!observeTrackLoad),
            'Track recovery requires indexed checkpoint admission without a legacy track observer.');
        const fullPath = path.resolve(filePath);
        if (storage === 'indexed') {
            this.clearState();
            const detector=recoverySessionId===undefined?null:new S3ReplayTrackRecoveryScan();
            // Detect during the SAME validated index scan, retaining ordinary
            // checkpoints until the complete recovery revision is admitted.
            this.indexed = new StageS3IndexedReplayRecording(fullPath, row => {
                detector?.observe(row);
                if (!enableCheckpoints) return;
                this.apply(row, observeTrackLoad);
                this.processed++;
                this.maybeCaptureIndexedCheckpoint(row.virtualTimeNs);
            });
            if(detector&&recoverySessionId!==undefined){
                this.recoveryFile=fullPath;
                this.recoveryReport=detector.finish(fullPath,recoverySessionId,this.indexed.summary);
                this.admitRecoveredCheckpoints();
            }
            this.reset();
            return;
        }
        const stat = fs.statSync(fullPath);
        if (!stat.isFile() || stat.size < 1 ||
            stat.size > MAX_INPUT_BYTES) {
            throw new Error('Recording must be a nonempty local file of at most 256 MiB.');
        }
        // Reuse S2 parsing/order validation without changing its public API.
        // Keep references to the parsed observations, not duplicate records.
        const replay = new StageS2RecordedReplay(fullPath);
        replay.replayAll(row => { this.observations.push(row); });
        this.checkpointStride = Math.max(MIN_CHECKPOINT_STRIDE,
            Math.ceil(this.eventCount / MAX_CHECKPOINTS));
        this.clearState();
        // Build once at load time with the SAME event reducer as playback.
        // Reset to the original pre-event-zero state before exposing it.
        if (enableCheckpoints) {
            for (const row of this.observations) {
                this.apply(row, observeTrackLoad);
                this.processed++;
                if (this.processed % this.checkpointStride === 0) {
                    this.checkpoints.push(this.captureCheckpoint(row.virtualTimeNs));
                }
            }
            this.reset();
        }
    }

    // Only an active, completely admitted companion needs a second reducer
    // pass over the existing index. No speculative corrected checkpoints or
    // event array; invalid recovery falls back to the original checkpoints.
    private admitRecoveredCheckpoints():void {
        const report=this.recoveryReport!,index=this.indexed!,original=this.checkpoints.slice(),stride=this.checkpointStride;
        if(report.status!=='ready')return;
        try{
            this.recoveryCorrections=activeS3ReplayCorrections(report);
            if(this.recoveryCorrections.size){
                this.checkpoints.length=0;this.checkpointStride=MIN_CHECKPOINT_STRIDE;this.reset();
                index.withReader(read=>{
                    this.prepareRecoveredTimingIntervals(read);
                    for(let i=0;i<index.eventCount;i++){
                        const row=read(i);this.apply(row);this.processed++;
                        this.maybeCaptureIndexedCheckpoint(row.virtualTimeNs);
                    }
                });
            }
            assertS3ReplayTrackRecoveryCurrent(this.recoveryFile!,report);index.assertUnchanged();
        }catch(error){
            index.assertUnchanged(); // a changed telemetry source is fatal, not optional
            this.recoveryCorrections.clear();this.recoveryTimingStarts.clear();
            this.checkpoints.length=0;this.checkpoints.push(...original);
            this.checkpointStride=stride;
            this.recoveryReport=unavailableS3ReplayTrackRecovery(String(error),report.scan);
        }
    }
    // The detector has already validated the full companion against these
    // exact bytes. Independently locate the original positive load and scope
    // observations; no new timing is inferred from a correction's timestamp.
    // An absent timing interval suppresses only the estimated playhead.
    private prepareRecoveredTimingIntervals(read:(order:number)=>ReplayObservation):void {
        this.recoveryTimingStarts.clear();
        for(const corrections of this.recoveryCorrections.values())for(const c of corrections){
            if(!c.effective)continue;
            const rows=c.evidence.filter(e=>e.nested===undefined).map(e=>read(e.order))
                .filter(row=>row.record.generation===c.generation&&row.order<=c.effective!.order);
            const begins=rows.filter(row=>row.record.kind==='recordingStarted'&&row.record.sourceSessionToken===c.sourceSessionToken);
            const connections=rows.filter(row=>row.record.kind==='connected'&&row.record.deviceToken===c.deviceToken);
            if(begins.length!==1||connections.length!==1||begins[0].order>=connections[0].order)continue;
            let start:number;
            if(c.type==='startup_identity'){
                const row=read(c.effective.order),r=row.record;
                // The admitted detector already verified the original nested
                // bootstrap path, positive flag and callback corroboration.
                if(r.kind!=='bootstrapSnapshot'||r.generation!==c.generation||r.sourceDeviceToken!==c.deviceToken||
                    r.sourceSessionToken!==c.sourceSessionToken||r.schema!=='StageS3-F9C4A3-bootstrap-v1')continue;
                start=row.order;
            }else{
                const deckPath=`/Engine/Deck${DECKS.indexOf(c.deck)+1}/Track/SongLoaded`;
                const positives=rows.filter(row=>{
                    const r=row.record;
                    return r.kind==='stateMap'&&r.deviceToken===c.deviceToken&&r.path===deckPath&&
                        r.raw!==null&&typeof r.raw==='object'&&!Array.isArray(r.raw)&&
                        (r.raw as Record<string,unknown>).state===true;
                });
                if(positives.length!==1)continue;
                start=positives[0].order;
                if(c.type==='missing_transition'&&start!==c.effective.order)continue;
                if(c.type==='metadata_completion'){
                    const callbacks=rows.filter(row=>row.record.kind==='trackLoaded'&&row.record.deck===`1${c.deck}`&&
                        row.record.networkPath===c.networkPath&&row.record.trackPath===c.trackPath);
                    if(callbacks.length!==1)continue;
                    // A callback resets the original reducer's packet state.
                    // Retain packets after both original lifecycle boundaries,
                    // even when the metadata completion takes effect later.
                    start=Math.max(start,callbacks[0].order);
                }
            }
            if(start<=connections[0].order||start>c.effective.order)continue;
            const interval=Object.freeze({correction:c,recordingStart:begins[0].order,connection:connections[0].order,start});
            const list=this.recoveryTimingStarts.get(start)??[];
            list.push(interval);this.recoveryTimingStarts.set(start,list);
        }
    }
    private recoveredScopeMatches(interval:RecoveredTimingInterval):boolean {
        return interval.recordingStart===this.recoveryRecordingStart&&interval.connection===this.recoveryConnection&&
            interval.correction.deviceToken===this.token&&interval.correction.generation===this.generation;
    }
    private clearRecoveredTiming(d:MutableDeck):void {
        d.recoveredInterval=null;d.recoveredPacketOrder=null;
    }
    public assertTrackRecoveryCurrent():void {
        this.requireUsable();
        try{if(this.recoveryFile&&this.recoveryReport)assertS3ReplayTrackRecoveryCurrent(this.recoveryFile,this.recoveryReport);}
        catch(error){this.indexedInvalidated=true;this.clearState();throw error;}
    }

    // The final event count is unknown during a one-pass scan. When the
    // checkpoint budget fills, retain every second aligned checkpoint and
    // double the stride. This preserves an exact reducer snapshot at each
    // retained boundary and bounds the checkpoint count throughout loading.
    private maybeCaptureIndexedCheckpoint(timeNs: bigint): void {
        if (this.processed % this.checkpointStride !== 0) return;
        if (this.checkpoints.length >= MAX_CHECKPOINTS) {
            this.checkpointStride *= 2;
            let keep = 0;
            for (const cp of this.checkpoints) {
                if (cp.processed % this.checkpointStride === 0) this.checkpoints[keep++] = cp;
            }
            this.checkpoints.length = keep;
        }
        if (this.processed % this.checkpointStride === 0) {
            this.checkpoints.push(this.captureCheckpoint(timeNs));
        }
    }

    public get durationNs(): bigint {
        return this.indexed?.durationNs ?? this.observations[this.observations.length - 1].virtualTimeNs;
    }
    public get eventCount(): number { return this.indexed?.eventCount ?? this.observations.length; }
    public get indexBytes(): number { return this.indexed?.indexBytes ?? 0; }
    // Explicit load-time assertion against the actual indexed scan. Never
    // treat the earlier identity read as proof of which bytes were indexed.
    // Keep the existing per-read index snapshot guards unchanged.
    public assertIndexedSourceBinding(expected: Readonly<{bytes:number;sha256:string}> | null): void {
        this.requireUsable();
        assert.ok(this.indexed, 'Indexed replay required for source admission.');
        this.indexed.assertUnchanged();
        this.assertTrackRecoveryCurrent();
        if(expected)assert.ok(this.indexed.summary.fileBytes===expected.bytes &&
            this.indexed.summary.sha256===expected.sha256, 'Indexed recording identity binding mismatch.');
    }
    // File-level evidence, independent of the current replay cursor. A marker
    // is not a full integrity or calibration admission check.
    public get hasFinalFinishMarker(): boolean {
        return this.indexed?.hasFinalFinishMarker ?? (this.observations[this.observations.length - 1].record.kind === 'finished');
    }
    public get seekDiagnostics(): Readonly<{ checkpoints: number; stride: number; appliedEvents: number }> {
        this.requireUsable();
        return Object.freeze({
            checkpoints: this.checkpoints.length,
            stride: this.checkpointStride, appliedEvents: this.lastSeekAppliedEvents
        });
    }
    public get virtualTimeNs(): bigint { this.requireUsable(); return this.timeNs; }

    private requireUsable(): void {
        assert.ok(!this.indexedInvalidated, 'Indexed replay invalidated; reload recording.');
    }

    private clearState(): void {
        this.recoveryRecordingStart=null;this.recoveryConnection=null;
        this.token = null;
        this.bootstrapSchema = null;
        this.bootstrapAdmission = null;
        this.recordingComplete = false;
        this.assignmentRefused = false;
        this.crossfader = null;
        this.decks.clear();
        for (const deck of DECKS) this.decks.set(deck, newDeck());
    }

    public reset(): void {
        this.requireUsable();
        this.lastSeekAppliedEvents = 0;
        this.timeNs = 0n;
        this.processed = 0;
        this.generation = null;
        this.clearState();
    }

    private captureCheckpoint(timeNs: bigint): ReplayCheckpoint {
        return Object.freeze({
            timeNs, processed: this.processed,
            generation: this.generation, token: this.token,
            recoveryRecordingStart:this.recoveryRecordingStart,recoveryConnection:this.recoveryConnection,
            bootstrapSchema: this.bootstrapSchema, bootstrapAdmission: this.bootstrapAdmission,
            recordingComplete: this.recordingComplete, assignmentRefused: this.assignmentRefused,
            crossfader: this.crossfader,
            decks: Object.freeze(DECKS.map(deck => Object.freeze({ ...this.decks.get(deck)! })))
        });
    }

    private restoreCheckpoint(checkpoint: ReplayCheckpoint): void {
        this.timeNs = checkpoint.timeNs;
        this.processed = checkpoint.processed;
        this.generation = checkpoint.generation;
        this.recoveryRecordingStart=checkpoint.recoveryRecordingStart;this.recoveryConnection=checkpoint.recoveryConnection;
        this.token = checkpoint.token;
        this.bootstrapSchema = checkpoint.bootstrapSchema;
        this.bootstrapAdmission = checkpoint.bootstrapAdmission;
        this.recordingComplete = checkpoint.recordingComplete;
        this.assignmentRefused = checkpoint.assignmentRefused;
        this.crossfader = checkpoint.crossfader;
        this.decks.clear();
        // Clone on restore so later events cannot mutate stored state.
        DECKS.forEach((deck, index) => this.decks.set(deck, { ...checkpoint.decks[index] }));
    }

    private checkpointAt(targetNs: bigint): ReplayCheckpoint | null {
        let low = 0, high = this.checkpoints.length;
        // Upper bound selects the LAST checkpoint at or before target,
        // including multiple checkpoints sharing one event timestamp.
        while (low < high) {
            const mid = Math.floor((low + high) / 2);
            if (this.checkpoints[mid].timeNs <= targetNs) low = mid + 1;
            else high = mid;
        }
        return low === 0 ? null : this.checkpoints[low - 1];
    }

    public advanceTo(targetNs: bigint): number {
        this.requireUsable();
        if (targetNs < this.timeNs || targetNs < 0n ||
            targetNs > this.durationNs) {
            throw new Error('Replay advance must be forward and within the recording.');
        }
        this.timeNs = targetNs;
        const before = this.processed;
        if (this.indexed !== null) {
            try {
                // One descriptor and one read window per batch, NOT per event.
                // Even at EOF validate the admitted file before exposing state.
                if (this.processed === this.eventCount) this.indexed.assertUnchanged();
                else this.indexed.withReader(read => {
                    while (this.processed < this.eventCount) {
                        const row = read(this.processed);
                        if (row.virtualTimeNs > targetNs) break;
                        this.apply(row);
                        this.processed++;
                    }
                });
            } catch (error) {
                // A batch may have partly applied before its final identity
                // check fails. Never expose or reuse that derived state.
                this.indexedInvalidated = true;
                this.clearState();
                throw error;
            }
            return this.processed - before;
        }
        while (this.processed < this.eventCount &&
            this.observations[this.processed].virtualTimeNs <= targetNs) {
            this.apply(this.observations[this.processed]);
            this.processed++;
        }
        return this.processed - before;
    }

    // Preserve the original return contract (total events reconstructed).
    // The diagnostics report actual work, not the logical event count.
    public seekTo(targetNs: bigint): number {
        this.requireUsable();
        if (targetNs < 0n || targetNs > this.durationNs) {
            throw new Error('Replay seek outside recording duration.');
        }
        const checkpoint = this.checkpointAt(targetNs);
        if (checkpoint === null) this.reset();
        else this.restoreCheckpoint(checkpoint);
        this.lastSeekAppliedEvents = this.advanceTo(targetNs);
        return this.processed;
    }

    private apply(item: ReplayObservation, observeTrackLoad?: TrackLoadObserver): void {
        const priorGeneration=this.generation,priorStart=this.recoveryRecordingStart;
        this.applyOriginal(item,observeTrackLoad);
        if(!this.recoveryCorrections.size)return;
        const r=item.record;
        if(r.generation!==this.generation){
            // Valid older generations cannot affect this source. An unscoped
            // lifecycle event, however, cannot establish ongoing association.
            if(!(typeof r.generation==='number'&&Number.isSafeInteger(r.generation)&&r.generation>=0&&
                this.generation!==null&&r.generation<this.generation)&&
                (r.kind==='recordingStarted'||r.kind==='connected'||r.kind==='trackLoaded'||
                    (r.kind==='stateMap'&&r.deviceToken===this.token&&typeof r.path==='string'&&
                        /^\/Engine\/Deck[1-4]\/Track\/(TrackNetworkPath|SongLoaded)$/.test(r.path)))){
                for(const d of this.decks.values())this.clearRecoveredTiming(d);
            }
            return;
        }
        if(r.kind==='recordingStarted'||r.kind==='connected'){
            if(r.kind==='recordingStarted'){
                this.recoveryRecordingStart=item.order;this.recoveryConnection=null;
            }else{
                // applyOriginal can clear decks on a new device. The recording
                // start is still the same original event within this generation.
                this.recoveryRecordingStart=priorGeneration===this.generation?priorStart:null;
                this.recoveryConnection=item.order;
            }
            for(const d of this.decks.values()){
                this.clearRecoveredTiming(d);
                if(d.trackProvenance===S3_RECOVERED_TRACK_PROVENANCE){
                    d.trackKey=null;d.title=null;d.artist=null;d.trackPath=null;d.trackProvenance='unavailable';
                }
            }
        }
        // Clear only a recovered display identity at its actual raw unload
        // or replacement boundary. Original replay and raw clocks are intact.
        if(r.kind==='stateMap'&&r.deviceToken===this.token&&typeof r.path==='string'){
            const m=/^\/Engine\/Deck([1-4])\/Track\/(TrackNetworkPath|SongLoaded)$/.exec(r.path);
            if(m){
                const d=this.decks.get(DECKS[Number(m[1])-1])!;
                const raw=r.raw!==null&&typeof r.raw==='object'&&!Array.isArray(r.raw)?r.raw as Record<string,unknown>:null;
                const interval=d.recoveredInterval;
                if(interval&&(m[2]==='TrackNetworkPath'?
                    (!raw||raw.string!==interval.correction.networkPath||interval.correction.type==='startup_identity'):
                    (!raw||raw.state!==true)))this.clearRecoveredTiming(d);
                if(d.trackProvenance===S3_RECOVERED_TRACK_PROVENANCE&&raw&&
                    ((m[2]==='TrackNetworkPath'&&typeof raw.string==='string'&&raw.string!==d.trackKey)||
                     (m[2]==='SongLoaded'&&raw.state===false))){
                    d.trackKey=null;d.title=null;d.artist=null;d.trackPath=null;d.trackProvenance='unavailable';
                }
            }
        }
        // An admitted interval starts at an original confirmed load, not at a
        // synthetic event. Even an equally timestamped earlier packet is old.
        for(const interval of this.recoveryTimingStarts.get(item.order)??[]){
            if(!this.recoveredScopeMatches(interval))continue;
            const d=this.decks.get(interval.correction.deck)!;
            d.recoveredInterval=interval;d.recoveredPacketOrder=null;
        }
        if(r.kind==='beatInfo'&&r.deviceToken===this.token&&typeof r.deck==='string'&&DECKS.includes(r.deck as S3OfflineDeck)){
            const d=this.decks.get(r.deck as S3OfflineDeck)!,interval=d.recoveredInterval;
            d.recoveredPacketOrder=interval&&this.recoveredScopeMatches(interval)&&item.order>interval.start&&
                d.lastBeatOrder===item.order&&d.beatVerifiedAtPacket?item.order:null;
        }
        for(const c of this.recoveryCorrections.get(item.order)??[]){
            assert.ok(c.effective&&c.effective.virtualTimeNs===item.virtualTimeNs.toString()&&
                c.deviceToken===this.token&&c.generation===this.generation,'track_recovery_anchor_scope_mismatch');
            const d=this.decks.get(c.deck)!;
            if(c.type==='metadata_completion'){
                assert.equal(d.trackKey,c.networkPath,'track_recovery_metadata_generation_mismatch');
                assert.ok((d.title===null||d.title===c.title)&&(d.artist===null||d.artist===c.artist),'track_recovery_metadata_conflict');
            }else if(c.type==='startup_identity')assert.equal(d.trackKey,null,'track_recovery_startup_already_seeded');
            // Recovery does not itself authorize a packet. Metadata completion
            // may retain an independently associated packet from this exact
            // interval; no synthetic load or raw timing reset is introduced.
            if(d.recoveredInterval?.correction.id!==c.id)this.clearRecoveredTiming(d);
            d.trackKey=c.networkPath;d.trackPath=c.trackPath;d.title=c.title;d.artist=c.artist;
            d.trackProvenance=S3_RECOVERED_TRACK_PROVENANCE;
        }
    }

    private applyOriginal(item: ReplayObservation, observeTrackLoad?: TrackLoadObserver): void {
        const r = item.record;
        if (typeof r.generation === 'number' &&
            Number.isSafeInteger(r.generation) && r.generation >= 0) {
            if (this.generation !== null && r.generation < this.generation) {
                return; // Older source sessions cannot contaminate this one.
            }
            if (this.generation !== r.generation) {
                this.clearState();
                this.generation = r.generation;
            }
        }
        switch (r.kind) {
            case 'connected': {
                const token = textOrNull(r.deviceToken);
                if (token === null) return;
                if (this.token !== null && this.token !== token) {
                    // New source identity cannot inherit prior deck/mixer state.
                    this.clearState();
                }
                this.token = token;
                return;
            }
            case 'bootstrapSnapshot':
                if (this.token !== null && r.sourceDeviceToken === this.token) {
                    this.bootstrapSchema = textOrNull(r.schema);
                    this.bootstrapAdmission = textOrNull(r.replayAdmission);
                }
                return;
            case 'trackLoaded': {
                // This StageLinQ event lacks a device token. It is a
                // session-inferred identity only, never source-authenticated.
                if (this.token === null || typeof r.deck !== 'string') return;
                const match = /^1([ABCD])$/.exec(r.deck);
                const key = textOrNull(r.networkPath);
                if (match === null || key === null) return;
                const d = this.decks.get(match[1] as S3OfflineDeck)!;
                const fader = d.faderPosition;
                Object.assign(d, newDeck());
                d.faderPosition = fader;
                d.trackKey = key;
                d.title = textOrNull(r.title);
                d.artist = textOrNull(r.artist);
                d.trackPath = textOrNull(r.trackPath);
                d.trackProvenance = r.bootstrapSnapshot === true
                    ? 'bootstrap_session_inferred'
                    : 'live_event_session_inferred';
                observeTrackLoad?.(match[1] as S3OfflineDeck, {
                    title: d.title, artist: d.artist, faderPosition: d.faderPosition
                }, item.virtualTimeNs);
                return;
            }
            case 'stateMap': {
                if (this.token === null || r.deviceToken !== this.token ||
                    typeof r.path !== 'string') return;
                if (/^\/Mixer\/ChannelAssignment[1-4]$/.test(r.path)) {
                    this.assignmentRefused = true;
                    for (const d of this.decks.values()) d.faderPosition = null;
                    return;
                }
                if (r.path === '/Mixer/CrossfaderPosition') {
                    this.crossfader = normalizeMixer(r.raw);
                    return;
                }
                const match = /^\/Mixer\/CH([1-4])faderPosition$/.exec(r.path);
                if (match !== null && !this.assignmentRefused) {
                    this.decks.get(DECKS[Number(match[1]) - 1])!
                        .faderPosition = normalizeMixer(r.raw);
                }
                return;
            }
            case 'beatInfo': {
                if (this.token === null || r.deviceToken !== this.token ||
                    typeof r.deck !== 'string' ||
                    !DECKS.includes(r.deck as S3OfflineDeck)) return;
                const d = this.decks.get(r.deck as S3OfflineDeck)!;
                const beat = finite(r.beat);
                const bpm = finite(r.bpm);
                const samples = finite(r.samplesRaw);
                if (beat === null || bpm === null || bpm <= 0 ||
                    samples === null || samples < 0) {
                    d.beatVerifiedAtPacket = false;
                    return;
                }
                d.beat = beat;
                d.bpm = bpm;
                d.samplesRaw = samples;
                d.beatReceivedNs = item.virtualTimeNs;
                d.lastBeatOrder = item.order;
                d.beatVerifiedAtPacket = r.verifiedLive === true;
                return;
            }
            case 'finished':
                this.recordingComplete = true;
                return;
            default:
                return;
        }
    }

    public snapshot(): S3OfflineReplaySnapshot {
        this.requireUsable();
        const decks: S3OfflineDeckSnapshot[] = DECKS.map((deck): S3OfflineDeckSnapshot => {
            const d = this.decks.get(deck)!;
            const age = d.beatReceivedNs === null ? null
                : this.timeNs - d.beatReceivedNs;
            const beatStatus = age === null ? 'unavailable'
                : age > FRESH_BEAT_NS ? 'stale'
                    : d.beatVerifiedAtPacket ? 'fresh_verified' : 'unverified';
            return {
                deck, trackKey: d.trackKey, title: d.title,
                artist: d.artist, trackPath: d.trackPath,
                trackProvenance: d.trackProvenance,
                beat: d.beat, bpm: d.bpm, samplesRaw: d.samplesRaw,
                beatAgeMs: age === null ? null : Number(age) / 1e6,
                beatStatus, faderPosition: d.faderPosition,
                ...(d.trackProvenance===S3_RECOVERED_TRACK_PROVENANCE?{recoveredTimingAssociated:
                    beatStatus==='fresh_verified'&&d.recoveredInterval!==null&&this.recoveredScopeMatches(d.recoveredInterval)&&
                    d.recoveredInterval.correction.networkPath===d.trackKey&&d.recoveredPacketOrder!==null&&
                    d.recoveredPacketOrder===d.lastBeatOrder}:{}),
                positionSeconds: null
            };
        });
        return {
            elapsedSeconds: Number(this.timeNs) / 1e9,
            durationSeconds: Number(this.durationNs) / 1e9,
            processedEvents: this.processed,
            totalEvents: this.eventCount,
            recordingComplete: this.recordingComplete,
            bootstrapSchema: this.bootstrapSchema,
            bootstrapAdmission: this.bootstrapAdmission,
            deviceToken: this.token,
            mixerMapping: this.assignmentRefused
                ? 'refused_assignment' : 'default_sc_live4',
            crossfaderPosition: this.crossfader,
            decks
        };
    }
}

// Pure offline tests. Creates only an ephemeral local fixture in OS temp.
function tests(): void {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 's3-f9c5a1-'));
    const filename = path.join(directory, 'offline.jsonl');
    const event = (ns: number, kind: string, fields: Record<string, unknown> = {}) =>
        JSON.stringify({
            kind, generation: 1,
            localElapsedNs: BigInt(ns).toString(), ...fields
        });
    const token = '12345678-1234-4123-8123-123456789abc';
    try {
        const lines = [
            event(0, 'recordingStarted'),
            event(0, 'connected', { deviceToken: token }),
            event(0, 'bootstrapSnapshot', {
                sourceDeviceToken: token,
                schema: 'StageS3-F9C4A3-bootstrap-v1',
                replayAdmission: 'PROVISIONAL_ONLY'
            }),
            event(0, 'trackLoaded', {
                deck: '1A', networkPath: 'net://track-a',
                title: 'Synthetic A', artist: 'Fixture',
                bootstrapSnapshot: true
            }),
            event(0, 'stateMap', {
                deviceToken: token,
                path: '/Mixer/CH1faderPosition', raw: { value: 0.635 }
            }),
            event(0, 'stateMap', {
                deviceToken: token,
                path: '/Mixer/CrossfaderPosition', raw: { value: 1.27 }
            }),
            event(30_000_000, 'beatInfo', {
                deviceToken: token, deck: 'A',
                beat: 2, bpm: 128, samplesRaw: 44100, verifiedLive: true
            }),
            event(70_000_000, 'beatInfo', {
                deviceToken: token, deck: 'A',
                beat: 2.1, bpm: 128, samplesRaw: 46000, verifiedLive: true
            }),
            event(100_000_000, 'stateMap', {
                deviceToken: 'other',
                path: '/Mixer/CH1faderPosition', raw: { value: 1.27 }
            }),
            event(150_000_000, 'stateMap', {
                deviceToken: token,
                path: '/Mixer/ChannelAssignment1', raw: { value: 2 }
            }),
            event(160_000_000, 'stateMap', {
                deviceToken: token,
                path: '/Mixer/CH1faderPosition', raw: { value: 1.27 }
            }),
            event(700_000_000, 'finished')
        ];
        fs.writeFileSync(filename, lines.join('\n') + '\n');
        const player = new StageS3OfflineRecordingReplay(filename);
        assert.equal(player.eventCount, lines.length);
        assert.equal(player.hasFinalFinishMarker, true);
        assert.equal(player.snapshot().recordingComplete, false);
        assert.equal(player.advanceTo(0n), 6);
        let s = player.snapshot();
        assert.equal(s.decks[0].title, 'Synthetic A');
        assert.equal(s.decks[0].trackProvenance, 'bootstrap_session_inferred');
        assert.equal(s.decks[0].faderPosition, 0.5);
        assert.equal(s.crossfaderPosition, 1);
        assert.equal(s.decks[0].beatStatus, 'unavailable');
        assert.equal(s.bootstrapAdmission, 'PROVISIONAL_ONLY');
        console.log('F9C4A3 bootstrap and pinned mixer reconstruction: PASS');

        player.advanceTo(70_000_000n);
        s = player.snapshot();
        assert.equal(s.decks[0].samplesRaw, 46000);
        assert.equal(s.decks[0].beatStatus, 'fresh_verified');
        assert.equal(s.decks[0].positionSeconds, null);
        assert.throws(() => player.advanceTo(69_000_000n));
        console.log('Recorded beat cadence and no invented sample rate: PASS');

        player.advanceTo(160_000_000n);
        s = player.snapshot();
        assert.equal(s.mixerMapping, 'refused_assignment');
        assert.equal(s.decks[0].faderPosition, null);
        assert.equal(s.crossfaderPosition, 1);
        console.log('Foreign-source and assignment refusal: PASS');

        player.seekTo(30_000_000n);
        s = player.snapshot();
        assert.equal(s.decks[0].samplesRaw, 44100);
        assert.equal(s.decks[0].faderPosition, 0.5);
        assert.equal(s.mixerMapping, 'default_sc_live4');
        player.advanceTo(player.durationNs);
        s = player.snapshot();
        assert.equal(s.recordingComplete, true);
        assert.equal(s.decks[0].beatStatus, 'stale');
        assert.throws(() => player.seekTo(-1n));
        console.log('Deterministic backward seek and clean finish: PASS');

        player.seekTo(0n);
        assert.equal(player.snapshot().recordingComplete, false);
        assert.equal(player.hasFinalFinishMarker, true);
        fs.writeFileSync(filename, lines.slice(0, -1).join('\n') + '\n');
        const interrupted = new StageS3OfflineRecordingReplay(filename);
        assert.equal(interrupted.hasFinalFinishMarker, false);
        assert.equal(interrupted.durationNs, 160_000_000n);
        interrupted.advanceTo(interrupted.durationNs);
        assert.equal(interrupted.snapshot().recordingComplete, false);
        assert.equal(interrupted.hasFinalFinishMarker, false);
        interrupted.seekTo(0n);
        assert.equal(interrupted.hasFinalFinishMarker, false);
        console.log('R1D file finish marker independent of replay cursor: PASS (hardware NONE)');

        fs.writeFileSync(filename, [
            event(1_000_000, 'recordingStarted'),
            event(999_999, 'finished')
        ].join('\n'));
        assert.throws(() => new StageS3OfflineRecordingReplay(filename));
        console.log('Out-of-order JSONL rejection: PASS');
        console.log('F9C5A1 offline replay reconstruction: PASS (hardware NONE)');
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

function checkpointTests(): void {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 's3-f9c7c-'));
    const file = path.join(folder, 'fixture.jsonl');
    const token = '12345678-1234-4123-8123-123456789abc';
    const rows: string[] = [];
    const add = (ns: bigint, kind: string, fields: Record<string, unknown> = {}): void => {
        rows.push(JSON.stringify({ kind, generation: 1, localElapsedNs: String(ns), ...fields }));
    };
    try {
        add(0n, 'connected', { deviceToken: token });
        // 15 minutes of four-deck telemetry at 30 packets/sec/deck.
        // Equal timestamps straddle checkpoint boundaries intentionally.
        for (let i = 0; i < 27000; i++) {
            const t = BigInt(i) * 1_000_000_000n / 30n;
            const generation = i >= 18000 ? 2 : 1;
            if (i === 18000) add(t, 'connected', { generation, deviceToken: token });
            if (i % 3000 === 0) {
                for (const deck of DECKS) add(t, 'trackLoaded', {
                    generation,
                    deck: '1' + deck, networkPath: `net://${deck}-${i}`, title: `Track ${i}`, artist: 'Fixture'
                });
                add(t, 'stateMap', {
                    generation, deviceToken: token,
                    path: '/Mixer/CH1faderPosition', raw: { value: 0.635 }
                });
            }
            if (i === 12000) add(t, 'stateMap', {
                generation, deviceToken: token,
                path: '/Mixer/ChannelAssignment1', raw: { value: 2 }
            });
            for (const deck of DECKS) add(t, 'beatInfo', {
                generation, deck,
                deviceToken: token, beat: i / 15, bpm: 128, samplesRaw: i * 1600, verifiedLive: i % 17 !== 0
            });
            if (i === 19000) add(t, 'trackLoaded', {
                generation: 1,
                deck: '1A', networkPath: 'net://stale', title: 'Stale'
            });
        }
        add(900_000_000_000n, 'finished', { generation: 2 });
        fs.writeFileSync(file, rows.join('\n') + '\n');
        const fast = new StageS3OfflineRecordingReplay(file);
        const linear = new StageS3OfflineRecordingReplay(file, false);
        const indexed = new StageS3OfflineRecordingReplay(file, true, 'indexed');
        assert.deepEqual(fast.snapshot(), linear.snapshot());
        assert.deepEqual(indexed.snapshot(), fast.snapshot());
        assert.equal(indexed.durationNs, fast.durationNs);
        assert.equal(indexed.hasFinalFinishMarker, fast.hasFinalFinishMarker);
        assert.ok(indexed.indexBytes > 0);
        assert.equal(indexed.seekDiagnostics.stride, fast.seekDiagnostics.stride);
        assert.equal(indexed.seekDiagnostics.checkpoints, fast.seekDiagnostics.checkpoints);
        assert.ok(fast.seekDiagnostics.checkpoints > 100);
        assert.ok(fast.seekDiagnostics.checkpoints <= MAX_CHECKPOINTS);
        const positions = [0n, fast.durationNs, 600_000_000_000n,
            599_999_999_999n, 400_000_000_000n, 399_999_999_999n, 0n];
        let seed = 12345;
        for (let i = 0; i < 100; i++) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            positions.push(fast.durationNs * BigInt(seed) / 4294967296n);
        }
        let maxWork = 0;
        for (const target of positions) {
            assert.equal(fast.seekTo(target), linear.seekTo(target));
            assert.deepEqual(fast.snapshot(), linear.snapshot());
            assert.equal(indexed.seekTo(target), fast.snapshot().processedEvents);
            assert.deepEqual(indexed.snapshot(), fast.snapshot());
            assert.deepEqual(indexed.seekDiagnostics, fast.seekDiagnostics);
            assert.ok(fast.seekDiagnostics.appliedEvents < fast.seekDiagnostics.stride);
            maxWork = Math.max(maxWork, fast.seekDiagnostics.appliedEvents);
            const after = target + 20_000_000n > fast.durationNs ? fast.durationNs : target + 20_000_000n;
            const advanced = fast.advanceTo(after);
            assert.equal(advanced, linear.advanceTo(after));
            assert.equal(advanced, indexed.advanceTo(after));
            assert.deepEqual(fast.snapshot(), linear.snapshot());
            assert.deepEqual(indexed.snapshot(), fast.snapshot());
        }
        console.log(`F9C7C checkpoint equivalence and bounded work: PASS (${fast.eventCount} events; ${positions.length} seeks; max ${maxWork} applied events)`);
        console.log(`R3D indexed and eager reducer/checkpoint parity: PASS (${positions.length} seeks and advances)`);
        // Zero-duration, many equal-time events, and restart boundaries.
        fs.writeFileSync(file, Array.from({ length: 1500 }, (_, i) => JSON.stringify({
            kind: i === 1499 ? 'finished' : 'recordingStarted', generation: 1, localElapsedNs: '0'
        })).join('\n') + '\n');
        const zero = new StageS3OfflineRecordingReplay(file);
        const zeroLinear = new StageS3OfflineRecordingReplay(file, false);
        const zeroIndexed = new StageS3OfflineRecordingReplay(file, true, 'indexed');
        assert.equal(zero.seekTo(0n), 1500);
        assert.equal(zeroIndexed.seekTo(0n), 1500);
        assert.deepEqual(zeroIndexed.snapshot(), zero.snapshot());
        zeroLinear.seekTo(0n);
        assert.deepEqual(zero.snapshot(), zeroLinear.snapshot());
        zero.reset(); zeroLinear.reset(); zeroIndexed.reset();
        assert.deepEqual(zero.snapshot(), zeroLinear.snapshot());
        assert.deepEqual(zeroIndexed.snapshot(), zero.snapshot());
        assert.equal(zero.advanceTo(0n), 1500);
        assert.equal(zeroIndexed.advanceTo(0n), 1500);
        assert.deepEqual(zeroIndexed.snapshot(), zero.snapshot());
        assert.throws(() => zeroIndexed.seekTo(1n));
        assert.deepEqual(zeroIndexed.snapshot(), zero.snapshot());
        assert.throws(() => zero.seekTo(1n));
        assert.throws(() => zero.seekTo(-1n));
        console.log('F9C7C equal timestamps, restart and boundary refusal: PASS (hardware NONE)');
    } finally { fs.rmSync(folder, { recursive: true, force: true }); }
}

function indexedSafetyTests(): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3-r3d-indexed-'));
    const file = path.join(dir, 'fixture.jsonl');
    try {
        const prefix = [
            { kind: 'connected', generation: 1, deviceToken: 'fixture', localElapsedNs: '12' },
            { kind: 'trackLoaded', generation: 1, deck: '1A', networkPath: 'net://fixture', title: 'Ü 🎵', localElapsedNs: '13' },
            { kind: 'beatInfo', generation: 1, deviceToken: 'fixture', deck: 'A', beat: 3, bpm: 128, samplesRaw: 120, verifiedLive: true, localElapsedNs: '14' }
        ].map(e => JSON.stringify(e)).join('\r\n');
        fs.writeFileSync(file, prefix);
        const eager = new StageS3OfflineRecordingReplay(file);
        const indexed = new StageS3OfflineRecordingReplay(file, true, 'indexed');
        const linear = new StageS3OfflineRecordingReplay(file, false, 'indexed');
        assert.equal(indexed.hasFinalFinishMarker, false);
        assert.equal(indexed.durationNs, 2n);
        assert.equal(linear.seekDiagnostics.checkpoints, 0);
        for (const target of [2n, 0n, 1n, 2n]) {
            assert.equal(indexed.seekTo(target), eager.seekTo(target));
            assert.equal(linear.seekTo(target), eager.snapshot().processedEvents);
            assert.deepEqual(indexed.snapshot(), eager.snapshot());
            assert.deepEqual(linear.snapshot(), eager.snapshot());
        }
        assert.throws(() => indexed.advanceTo(1n), /forward/);
        assert.deepEqual(indexed.snapshot(), eager.snapshot());
        // Change the input at EOF; even a zero-work advance must detect it.
        fs.appendFileSync(file, '\n');
        assert.throws(() => indexed.advanceTo(2n), /changed/);
        assert.throws(() => indexed.snapshot(), /invalidated/);
        assert.throws(() => indexed.seekTo(0n), /invalidated/);
        assert.throws(() => indexed.reset(), /invalidated/);
        const reloaded = new StageS3OfflineRecordingReplay(file, true, 'indexed');
        reloaded.seekTo(2n); assert.deepEqual(reloaded.snapshot(), eager.snapshot());
        fs.appendFileSync(file, '{');
        assert.throws(() => new StageS3OfflineRecordingReplay(file, true, 'indexed'), /Invalid JSON/);
        console.log('R3D interrupted recording, linear indexed mode and stale replay invalidation: PASS');

        // Cross the initial 512 x 2048 checkpoint budget, without keeping a
        // million generated strings in RAM. All early rows share time zero.
        const count = MAX_CHECKPOINTS * MIN_CHECKPOINT_STRIDE + MIN_CHECKPOINT_STRIDE;
        const line = JSON.stringify({ kind: 'ignored', generation: 1, localElapsedNs: '0' }) + '\n';
        const blockRows = 4096, block = line.repeat(blockRows);
        const fd = fs.openSync(file, 'w');
        try {
            for (let i = 0; i < Math.floor(count / blockRows); i++) fs.writeFileSync(fd, block);
            fs.writeFileSync(fd, line.repeat(count % blockRows));
            fs.writeFileSync(fd, JSON.stringify({ kind: 'finished', generation: 1, localElapsedNs: '1' }) + '\n');
        } finally { fs.closeSync(fd); }
        const large = new StageS3OfflineRecordingReplay(file, true, 'indexed');
        assert.equal(large.eventCount, count + 1);
        assert.equal(large.seekDiagnostics.stride, MIN_CHECKPOINT_STRIDE * 2);
        assert.ok(large.seekDiagnostics.checkpoints <= MAX_CHECKPOINTS);
        assert.equal(large.seekTo(0n), count);
        assert.ok(large.seekDiagnostics.appliedEvents < large.seekDiagnostics.stride);
        assert.equal(large.snapshot().recordingComplete, false);
        assert.equal(large.advanceTo(1n), 1);
        assert.equal(large.snapshot().recordingComplete, true);
        assert.equal(large.seekTo(0n), count);
        assert.equal(large.snapshot().recordingComplete, false);
        console.log('R3D bounded one-pass checkpoint thinning and equal-time seeks: PASS (hardware NONE)');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function indexedBenchmark(file: string): void {
    const memory = () => Object.fromEntries(Object.entries(process.memoryUsage()).map(([k, v]) => [k, +(v / 1048576).toFixed(2)]));
    global.gc?.();
    const beforeMiB = memory(), start = performance.now();
    const r = new StageS3OfflineRecordingReplay(file, true, 'indexed');
    const loadMs = performance.now() - start;
    global.gc?.();
    const afterMiB = memory();
    const seeks = [0, 25, 75, 10, 100, 50, 0].map(percent => {
        const target = r.durationNs * BigInt(percent) / 100n, start = performance.now();
        r.seekTo(target);
        return { percent, ms: +(performance.now() - start).toFixed(3), ...r.seekDiagnostics };
    });
    console.log(JSON.stringify({ fileMiB: fs.statSync(file).size / 1048576, events: r.eventCount,
        durationSeconds: Number(r.durationNs) / 1e9, finished: r.hasFinalFinishMarker,
        indexBytes: r.indexBytes, loadMs, beforeMiB, afterMiB,
        peakRssMiB: process.resourceUsage().maxRSS / 1024, seeks }, null, 2));
}

function main(): void {
    if (process.argv[2] === '--indexed-benchmark') {
        assert.equal(process.argv.length, 4, 'Usage: --indexed-benchmark <recording JSONL path>');
        indexedBenchmark(process.argv[3]);
        return;
    }
    tests();
    checkpointTests();
    indexedSafetyTests();
    const filePath = process.argv[2];
    if (!filePath) return;
    const player = new StageS3OfflineRecordingReplay(filePath);
    const linear = new StageS3OfflineRecordingReplay(filePath, false);
    for (let i = 20; i >= 0; i--) {
        const target = player.durationNs * BigInt(i) / 20n;
        assert.equal(player.seekTo(target), linear.seekTo(target));
        assert.deepEqual(player.snapshot(), linear.snapshot());
        assert.ok(player.seekDiagnostics.appliedEvents < player.seekDiagnostics.stride);
    }
    console.log('F9C7C supplied recording seek equivalence: PASS', JSON.stringify(player.seekDiagnostics));
    player.reset();
    // The F9C4A3 bootstrap rows follow recordingStarted by fractions of a
    // millisecond. Show a faithful initial 5 ms slice, not a fabricated
    // bootstrap state at exact time zero.
    const initialNs = player.durationNs < 5_000_000n
        ? player.durationNs : 5_000_000n;
    player.advanceTo(initialNs);
    console.log('Recording initial context (5 ms max):',
        JSON.stringify(player.snapshot(), null, 2));
    player.advanceTo(player.durationNs);
    const end = player.snapshot();
    console.log('Recording summary:');
    console.log(`  Events: ${end.totalEvents}, duration: ${end.durationSeconds.toFixed(3)}s`);
    console.log(`  Complete: ${end.recordingComplete}, bootstrap: ${end.bootstrapSchema ?? 'none'}`);
    console.log(`  Deck tracks: ${end.decks.map(d =>
        `${d.deck}=${d.artist ?? '?'} - ${d.title ?? '?'}`).join(' | ')}`);
}

if (require.main === module) {
    try { main(); }
    catch (error) {
        console.error('F9C5A1 replay FAILED:', error);
        process.exitCode = 1;
    }
}
