import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { S3_MAX_TELEMETRY_BYTES, S3_MAX_TELEMETRY_EVENTS, S3_MAX_RECORDING_DURATION_NS } from './s3-recording-capacity';

// Stage S3-F9C4A1: bounded, read-only StageLinQ telemetry recording.
// Creates new LOCAL JSONL recordings, never writes to the SC Live 4 / SD.
// No StageLinQ connection is created here. This will be attached to the
// existing StageS3LiveAdapter after the offline tests have passed.
// Records follow the original Stage S1 event names and timestamp fields.

export type S3RecordingEventKind =
    | 'connected'
    | 'ready'
    | 'trackLoaded'
    | 'nowPlaying'
    | 'stateMap'
    | 'beatInfo'
    | 'stageLinqError'
    | 'bootstrapSnapshot';

export type S3RecordingState = 'idle' | 'recording' | 'stopping' | 'error';
export type S3RecordingCompletion = 'none' | 'completed' | 'capacity_limited' | 'failed';
export type S3RecordingStopReason = 'manual' | 'duration_limit' | 'file_size_limit' | 'event_count_limit';

export type S3RecordingStatus = Readonly<{
    state: S3RecordingState;
    filename: string | null;
    startedUtc: string | null;
    elapsedSeconds: number;
    records: number;
    bytes: number;
    message: string | null;
    completion: S3RecordingCompletion;
    stopReason: S3RecordingStopReason | null;
}>;

const MAX_RECORD_BYTES = S3_MAX_TELEMETRY_BYTES;
const MAX_PENDING_BYTES = 1024 * 1024;
const MAX_EVENT_BYTES = 256 * 1024;
const MAX_DURATION_NS = S3_MAX_RECORDING_DURATION_NS;
// Reserve a final record and a bounded marker in both the total and
// pending-write budgets. Capacity exhaustion is a coordinated clean stop;
// genuine serialization, pending-write and I/O failures remain errors.
const FINISH_RESERVE_BYTES = 1024;
function capacityRefusal(bytes: number, records: number, pending: number,
    eventBytes: number, finishing: boolean,
    byteLimit = MAX_RECORD_BYTES, eventLimit = S3_MAX_TELEMETRY_EVENTS): string | null {
    const reserve = finishing ? 0 : FINISH_RESERVE_BYTES;
    if (eventBytes > MAX_EVENT_BYTES || (finishing && eventBytes > FINISH_RESERVE_BYTES))
        return 'Recording event size limit reached.';
    // A genuine backpressure violation is an error even if a capacity limit
    // would also reject this same event.
    if (pending + eventBytes + reserve > MAX_PENDING_BYTES)
        return 'Recording pending-write safety limit reached.';
    if (records + 1 + (finishing ? 0 : 1) > eventLimit)
        return 'Recording event count limit reached.';
    if (bytes + eventBytes + reserve > byteLimit)
        return 'Recording file size limit reached.';
    return null;
}

export class StageS3LiveEventRecorder {
    private writer: fs.WriteStream | null = null;
    private state: S3RecordingState = 'idle';
    private filename: string | null = null;
    private activeDirectory: string | null = null;
    private startedUtc: string | null = null;
    private startedNs: bigint | null = null;
    private records = 0;
    private bytes = 0;
    private message: string | null = null;
    private finishing: Promise<S3RecordingStatus> | null = null;
    private lastAcceptedElapsedNs = 0n;
    private stoppedElapsedNs: bigint | null = null;
    private completion: S3RecordingCompletion = 'none';
    private stopReason: S3RecordingStopReason | null = null;
    // Production uses the shared hard limits. Only in-module tests lower these
    // private limits to exercise actual file/event exhaustion without GiB writes.
    private capacity = { bytes: MAX_RECORD_BYTES, events: S3_MAX_TELEMETRY_EVENTS };

    public constructor(private readonly directory: string =
        path.resolve(process.cwd(), 'Recordings'),
        private readonly layout: 'flat' | 'session' = 'flat') { }

    // F9C8B1: capture this value immediately after start; companion writers
    // receive the same immutable directory string for that session.
    public get recordingDirectory(): string | null { return this.activeDirectory; }

    public snapshot(nowNs: bigint = process.hrtime.bigint()): S3RecordingStatus {
        const runningElapsed = this.startedNs === null || nowNs <= this.startedNs ? 0n : nowNs - this.startedNs;
        const boundedElapsed = runningElapsed > MAX_DURATION_NS ? MAX_DURATION_NS : runningElapsed;
        const elapsed = Number(this.stoppedElapsedNs ?? boundedElapsed) / 1e9;
        return {
            state: this.state, filename: this.filename,
            startedUtc: this.startedUtc,
            elapsedSeconds: elapsed, records: this.records,
            bytes: this.bytes, message: this.message,
            completion: this.completion, stopReason: this.stopReason
        };
    }

    // R5C: counters measure accepted writes, not confirmed durable bytes.
    // Include the reserved final marker when estimating remaining capacity.
    public capacityStatus(nowNs: bigint = process.hrtime.bigint()) {
        const status = this.snapshot(nowNs);
        const reserve = status.state === 'recording' ? FINISH_RESERVE_BYTES : 0;
        const durationLimitSeconds = Number(MAX_DURATION_NS) / 1e9;
        const fractions = {
            duration: status.elapsedSeconds / durationLimitSeconds,
            bytes: (status.bytes + reserve) / this.capacity.bytes,
            events: (status.records + (reserve > 0 ? 1 : 0)) / this.capacity.events
        };
        const warnings = (['duration', 'bytes', 'events'] as const)
            .filter(key => status.state === 'recording' && fractions[key] >= 0.9);
        return { durationLimitSeconds, byteLimit: this.capacity.bytes,
            eventLimit: this.capacity.events, fractions, warnings };
    }

    public get canAcknowledgeFailure(): boolean {
        return this.state === 'error' && this.completion === 'failed' &&
            this.writer === null && this.filename !== null;
    }

    // A stale request cannot acknowledge a later failed recording. Preserve
    // the previous error details until a new exclusive session starts.
    public acknowledgeFailure(expectedFilename: unknown): boolean {
        if (!this.canAcknowledgeFailure || expectedFilename !== this.filename) return false;
        this.state = 'idle';
        this.finishing = null;
        return true;
    }

    public start(sourceSessionToken: number): S3RecordingStatus {
        if (this.state !== 'idle' || this.writer !== null) {
            throw new Error('A recording is already active or finishing.');
        }
        if (!Number.isSafeInteger(sourceSessionToken) || sourceSessionToken < 1) {
            throw new Error('A current source session token is required.');
        }
        fs.mkdirSync(this.directory, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const name = `StageS3-${stamp}-${crypto.randomBytes(3).toString('hex')}.jsonl`;
        const session = this.layout === 'session';
        const destination = session ? path.join(this.directory, name.slice(0, -6)) : this.directory;
        // Exclusive session folder and exclusive telemetry file: never reuse
        // a previous recording's companions even on a generated-name collision.
        if (session) fs.mkdirSync(destination);
        const fullPath = path.join(destination, name);
        let fd: number;
        try { fd = fs.openSync(fullPath, 'wx', 0o600); }
        catch (error) {
            if (session) {
                try { fs.rmdirSync(destination); } catch { /* preserve evidence and original error */ }
            }
            throw error;
        }
        const stream = fs.createWriteStream(fullPath, {
            fd, autoClose: true, encoding: 'utf8', highWaterMark: 256 * 1024
        });
        this.writer = stream;
        this.state = 'recording';
        this.filename = name;
        this.activeDirectory = destination;
        this.startedNs = process.hrtime.bigint();
        this.startedUtc = new Date().toISOString();
        this.records = 0;
        this.bytes = 0;
        this.message = null;
        this.finishing = null;
        this.lastAcceptedElapsedNs = 0n;
        this.stoppedElapsedNs = null;
        this.completion = 'none';
        this.stopReason = null;
        stream.on('error', error => {
            if (this.writer === stream) this.fail(`Local recording write failed: ${String(error)}`);
        });
        stream.on('close', () => {
            if (this.writer === stream && this.state !== 'error' &&
                (this.state !== 'stopping' || !stream.writableFinished)) {
                this.fail('Local recording closed before finalization completed.');
            }
        });
        this.write('recordingStarted', {
            generation: 1, sourceSessionToken,
            format: 'StageS1-compatible-telemetry', audioIncluded: false
        }, this.startedNs);
        return this.snapshot();
    }

    public record(
        kind: S3RecordingEventKind,
        fields: Readonly<Record<string, unknown>>,
        receivedNs: bigint = process.hrtime.bigint()
    ): boolean {
        if (this.state !== 'recording') return false;
        return this.write(kind, { ...fields, generation: 1 }, receivedNs);
    }

    private write(
        kind: string,
        fields: Readonly<Record<string, unknown>>,
        receivedNs: bigint
    ): boolean {
        const writer = this.writer;
        const startedNs = this.startedNs;
        if (writer === null || startedNs === null || this.state !== 'recording') {
            return false;
        }
        const elapsedNs = receivedNs >= startedNs ? receivedNs - startedNs : 0n;
        if (elapsedNs > MAX_DURATION_NS) {
            if (kind === 'finished') this.fail('Final marker exceeds recording duration.');
            else this.beginFinish('duration_limit', receivedNs);
            return false;
        }
        if (elapsedNs < this.lastAcceptedElapsedNs) {
            this.fail('Out-of-order telemetry receipt timestamp.');
            return false;
        }
        let json: string;
        try {
            json = JSON.stringify({
                ...fields,
                kind,
                utc: new Date().toISOString(),
                localElapsedNs: elapsedNs.toString(),
                hostHrtimeNs: receivedNs.toString()
            }, (_key, value: unknown) =>
                typeof value === 'bigint' ? value.toString() : value) + '\n';
        } catch (error) {
            this.fail(`Unserializable telemetry event: ${String(error)}`);
            return false;
        }
        const byteCount = Buffer.byteLength(json, 'utf8');
        const refusal = capacityRefusal(this.bytes, this.records, writer.writableLength,
            byteCount, kind === 'finished', this.capacity.bytes, this.capacity.events);
        if (refusal !== null) {
            if (kind !== 'finished' && this.records > 0 && refusal === 'Recording file size limit reached.') {
                this.beginFinish('file_size_limit', receivedNs);
            } else if (kind !== 'finished' && this.records > 0 && refusal === 'Recording event count limit reached.') {
                this.beginFinish('event_count_limit', receivedNs);
            } else this.fail(refusal);
            return false;
        }
        try {
            writer.write(json);
            this.records++;
            this.bytes += byteCount;
            this.lastAcceptedElapsedNs = elapsedNs;
            return true;
        } catch (error) {
            this.fail(`Local recording write failed: ${String(error)}`);
            return false;
        }
    }

    private fail(reason: string): void {
        if (this.state !== 'recording' && this.state !== 'stopping') return;
        this.state = 'error';
        this.completion = 'failed';
        this.message = reason;
        // Counts and frozen time describe accepted writes, not a guarantee of
        // durable bytes after an I/O error. Never invent a successful finish.
        this.stoppedElapsedNs = this.stoppedElapsedNs ?? this.lastAcceptedElapsedNs;
        if (this.writer && !this.writer.destroyed && !this.writer.writableEnded) this.writer.end();
    }

    // Also called by the owner health timer in R5B, so a quiet/disconnected
    // source cannot keep a session open indefinitely past its duration cap.
    public checkDuration(nowNs: bigint = process.hrtime.bigint()): boolean {
        if (this.state !== 'recording' || this.startedNs === null || nowNs - this.startedNs < MAX_DURATION_NS) return false;
        this.beginFinish('duration_limit', nowNs);
        return true;
    }

    private beginFinish(reason: S3RecordingStopReason, nowNs: bigint): void {
        if (this.state !== 'recording' || this.startedNs === null || this.writer === null) return;
        this.stopReason = reason;
        const limited = reason !== 'manual';
        // Capacity stops end at the final accepted observation, not at the
        // timestamp of the rejected packet or a later disk-flush callback.
        const lastNs = this.startedNs + this.lastAcceptedElapsedNs;
        const endNs = limited || nowNs < lastNs ? lastNs : nowNs;
        const completion = limited ? 'capacity_limited' : 'completed';
        this.message = reason === 'duration_limit' ? 'Six-hour recording limit reached.' :
            reason === 'file_size_limit' ? 'Recording file size limit reached.' :
                reason === 'event_count_limit' ? 'Recording event count limit reached.' : null;
        if (this.write('finished', { generation: 1, recordsBeforeFinish: this.records,
            completion, stopReason: reason }, endNs)) {
            this.stoppedElapsedNs = this.lastAcceptedElapsedNs;
            this.state = 'stopping';
            this.writer.end();
        }
        // Keep stopping until the owning lifecycle calls stop(), even if the
        // stream has already closed. This prevents a new start before companion
        // finalization. R5B wires this state to the live dashboard's stop path.
    }

    public stop(): Promise<S3RecordingStatus> {
        if (this.finishing !== null) return this.finishing;
        const writer = this.writer;
        if (writer === null) return Promise.resolve(this.snapshot());
        if (this.state === 'recording') {
            const now = process.hrtime.bigint();
            if (!this.checkDuration(now)) this.beginFinish('manual', now);
        }
        this.finishing = new Promise(resolve => {
            const closed = (): void => {
                if (this.state !== 'error') {
                    if (!writer.writableFinished || this.state !== 'stopping' || this.stopReason === null) {
                        this.fail('Local recording closed before finalization completed.');
                    } else {
                        this.completion = this.stopReason === 'manual' ? 'completed' : 'capacity_limited';
                        this.state = 'idle';
                    }
                }
                this.writer = null;
                resolve(this.snapshot());
            };
            // destroyed is not the same as closed: wait for the close and
            // error events before advertising successful completion.
            if (writer.closed) closed();
            else writer.once('close', closed);
        });
        return this.finishing;
    }
}

// Hardware-free deterministic tests. No network, no SD, no live session.
async function main(): Promise<void> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-recording-'));
    try {
        const recorder = new StageS3LiveEventRecorder(root);
        assert.equal(recorder.snapshot().state, 'idle');
        assert.equal(recorder.record('stateMap', { path: '/Mixer/CH1faderPosition', raw: 1.27 }), false);
        assert.throws(() => recorder.start(0));
        const started = recorder.start(17);
        assert.equal(started.state, 'recording');
        assert.equal(recorder.record('stateMap', {
            path: '/Mixer/CH1faderPosition', raw: { state: 1.27 }
        }), true);
        assert.equal(recorder.record('trackLoaded', {
            deck: '1A', title: 'Synthetic Track', artist: 'Test',
            networkPath: 'net://synthetic/Music/test.flac', trackPath: 'Music/test.flac'
        }), true);
        assert.equal(recorder.record('beatInfo', {
            deckIndex: 0, deck: 'A', deviceClockRaw: '1000000000',
            beat: 4, totalBeats: 128, bpm: 128, samplesRaw: 44100,
            verifiedLive: true, hostIntervalMs: null
        }), true);
        const stopped = await recorder.stop();
        assert.equal(stopped.state, 'idle');
        assert.equal(recorder.record('stateMap', { raw: 0 }), false);
        assert.equal(stopped.records, 5);
        assert.equal(stopped.completion, 'completed');
        assert.equal(stopped.stopReason, 'manual');
        const lines = fs.readFileSync(path.join(root, started.filename!), 'utf8')
            .trimEnd().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
        assert.deepEqual(lines.map(r => r.kind), [
            'recordingStarted', 'stateMap', 'trackLoaded', 'beatInfo', 'finished'
        ]);
        assert.equal(lines[0].sourceSessionToken, 17);
        assert.equal(lines[1].generation, 1);
        assert.equal((lines[1].raw as { state: number }).state, 1.27);
        assert.ok(lines.every(r => typeof r.localElapsedNs === 'string' &&
            typeof r.hostHrtimeNs === 'string'));
        assert.ok(lines.every((r, i) => i === 0 ||
            BigInt(r.localElapsedNs as string) >= BigInt(lines[i - 1].localElapsedNs as string)));
        assert.equal(lines[4].completion, 'completed');
        assert.equal(lines[4].stopReason, 'manual');
        assert.equal(lines[4].recordsBeforeFinish, 4);
        assert.equal(stopped.elapsedSeconds, Number(lines[4].localElapsedNs) / 1e9);
        assert.equal(recorder.snapshot(process.hrtime.bigint() + 10000000000n).elapsedSeconds, stopped.elapsedSeconds);
        console.log('S1-style JSONL event ordering and timestamp provenance: PASS');
        assert.equal((await recorder.stop()).state, 'idle');
        const second = recorder.start(18);
        assert.notEqual(second.filename, started.filename);
        await recorder.stop();
        assert.equal(fs.readdirSync(root).length, 2);
        console.log('Exclusive files, restart, idempotent stop, session isolation: PASS');
        const limited = new StageS3LiveEventRecorder(path.join(root, 'bounds'));
        limited.start(19);
        assert.equal(limited.record('stateMap', { raw: 'a'.repeat(MAX_EVENT_BYTES) }), false);
        assert.equal(limited.snapshot().state, 'error');
        await limited.stop();
        console.log('Bounded event size and fail-closed recorder: PASS');
        assert.equal(MAX_DURATION_NS, 21600000000000n);
        assert.equal(MAX_RECORD_BYTES, 2147483648);
        const maxEvents = S3_MAX_TELEMETRY_EVENTS;
        const reserve = FINISH_RESERVE_BYTES;
        assert.equal(capacityRefusal(MAX_RECORD_BYTES - reserve - 1, maxEvents - 2,
            MAX_PENDING_BYTES - reserve - 1, 1, false), null);
        assert.match(capacityRefusal(MAX_RECORD_BYTES - reserve, 1, 0, 1, false)!, /file size/);
        assert.match(capacityRefusal(1, maxEvents - 1, 0, 1, false)!, /event count/);
        assert.match(capacityRefusal(1, 1, MAX_PENDING_BYTES - reserve, 1, false)!, /pending-write/);
        assert.match(capacityRefusal(1, 1, 0, MAX_EVENT_BYTES + 1, false)!, /event size/);
        assert.equal(capacityRefusal(MAX_RECORD_BYTES - reserve, maxEvents - 1,
            MAX_PENDING_BYTES - reserve, reserve, true), null);
        assert.match(capacityRefusal(MAX_RECORD_BYTES - reserve + 1, maxEvents - 1, 0, reserve, true)!, /file size/);
        assert.match(capacityRefusal(1, maxEvents, 0, 1, true)!, /event count/);
        assert.match(capacityRefusal(1, 1, 0, reserve + 1, true)!, /event size/);
        const duration = new StageS3LiveEventRecorder(path.join(root, 'duration'));
        duration.start(22);
        // Exercise the elapsed limit using a receipt beyond the six-hour cap.
        assert.equal(duration.record('stateMap', { raw: 0 },
            process.hrtime.bigint() + MAX_DURATION_NS + 1n), false);
        assert.equal(duration.snapshot().state, 'stopping');
        const durationEnd = await duration.stop();
        assert.equal(durationEnd.state, 'idle');
        assert.equal(durationEnd.completion, 'capacity_limited');
        assert.equal(durationEnd.stopReason, 'duration_limit');
        assert.match(durationEnd.message!, /Six-hour/);
        console.log('R4C shared recorder capacity, final marker reservation and duration cutoff: PASS (hardware NONE)');
        // Exercise both capacity paths with real files and actual finish rows.
        for (const reason of ['file_size_limit', 'event_count_limit', 'duration_limit'] as const) {
            const folder = path.join(root, reason);
            const r = new StageS3LiveEventRecorder(folder);
            r['capacity'] = { bytes: reason === 'file_size_limit' ? 4096 : MAX_RECORD_BYTES,
                events: reason === 'event_count_limit' ? 4 : S3_MAX_TELEMETRY_EVENTS };
            const start = r.start(23);
            const at = process.hrtime.bigint();
            assert.equal(r.record('connected', { deviceToken: 'synthetic' }, at), true);
            assert.equal(r.record('stateMap', { deviceToken: 'synthetic', path: '/Mixer/CH1faderPosition', raw: 1 }, at), true);
            if (reason === 'duration_limit') assert.equal(r.checkDuration(at + MAX_DURATION_NS), true);
            else assert.equal(r.record('stateMap', { raw: 'x'.repeat(4096) }, at + 1n), false);
            assert.equal(r.snapshot().state, 'stopping');
            assert.equal(r.snapshot().completion, 'none');
            assert.throws(() => r.start(24));
            assert.equal(r.record('stateMap', { raw: 0 }), false);
            const stream = r['writer']!;
            if (!stream.closed) await new Promise<void>(resolve => stream.once('close', resolve));
            assert.equal(r.snapshot().state, 'stopping'); // owner acknowledgement still required
            const pending = r.stop(); assert.equal(r.stop(), pending);
            const final = await pending;
            assert.equal(final.state, 'idle');
            assert.equal(final.completion, 'capacity_limited'); assert.equal(final.stopReason, reason);
            const bytes = fs.readFileSync(path.join(folder, start.filename!));
            const rows = bytes.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line));
            assert.equal(rows.length, 4); assert.equal(final.records, rows.length); assert.equal(final.bytes, bytes.length);
            assert.equal(rows[3].kind, 'finished'); assert.equal(rows[3].recordsBeforeFinish, 3);
            assert.equal(rows[3].completion, 'capacity_limited'); assert.equal(rows[3].stopReason, reason);
            assert.equal(rows[3].localElapsedNs, rows[2].localElapsedNs);
            assert.equal(final.elapsedSeconds, Number(rows[3].localElapsedNs) / 1e9);
            assert.equal(r.snapshot(at + 2n * MAX_DURATION_NS).elapsedSeconds, final.elapsedSeconds);
            r.start(25); assert.equal(r.snapshot().completion, 'none'); assert.equal(r.snapshot().stopReason, null);
            await r.stop();
        }
        console.log('R5A clean capacity stops, exact final timestamps, owner acknowledgement and restart: PASS (hardware NONE)');
        const failed = new StageS3LiveEventRecorder(path.join(root, 'write-failure'));
        failed.start(26);
        const writer = failed['writer']!;
        const closing = failed.stop();
        writer.destroy(new Error('injected write failure'));
        assert.equal(failed.canAcknowledgeFailure, false);
        assert.equal(failed.acknowledgeFailure(failed.snapshot().filename), false);
        const failure = await closing;
        assert.equal(failure.state, 'error'); assert.equal(failure.completion, 'failed');
        assert.match(failure.message!, /injected write failure/);
        assert.equal(failed.snapshot(process.hrtime.bigint() + MAX_DURATION_NS).elapsedSeconds, failure.elapsedSeconds);
        assert.equal((await failed.stop()).state, 'error');
        console.log('R5A write failure during finalization stays failed, frozen duration and idempotent stop: PASS (hardware NONE)');
        assert.equal(failed.canAcknowledgeFailure, true);
        const failedPath = path.join(root, 'write-failure', failure.filename!);
        const preserved = fs.readFileSync(failedPath);
        assert.throws(() => failed.start(27));
        assert.equal(failed.acknowledgeFailure('wrong-session.jsonl'), false);
        assert.equal(failed.acknowledgeFailure(failure.filename), true);
        assert.equal(failed.snapshot().state, 'idle');
        assert.equal(failed.snapshot().completion, 'failed');
        assert.equal(failed.snapshot().message, failure.message);
        assert.equal((await failed.stop()).state, 'idle');
        assert.equal(failed.acknowledgeFailure(failure.filename), false);
        const recovered = failed.start(27);
        assert.notEqual(recovered.filename, failure.filename);
        assert.equal(recovered.completion, 'none');
        assert.equal(recovered.message, null);
        assert.equal(failed.acknowledgeFailure(failure.filename), false);
        assert.equal((await failed.stop()).completion, 'completed');
        assert.deepEqual(fs.readFileSync(failedPath), preserved);
        console.log('R5C closed failure acknowledgement, stale refusal and isolated restart: PASS (hardware NONE)');

        const warning = new StageS3LiveEventRecorder(path.join(root, 'warnings'));
        assert.deepEqual(warning.capacityStatus().warnings, []);
        warning['capacity'] = { bytes: MAX_RECORD_BYTES, events: 10 };
        warning.start(28);
        const startNs = warning['startedNs']!;
        assert.deepEqual(warning.capacityStatus(startNs + MAX_DURATION_NS * 9n / 10n - 1n).warnings, []);
        assert.deepEqual(warning.capacityStatus(startNs + MAX_DURATION_NS * 9n / 10n).warnings, ['duration']);
        for (let i = 0; i < 7; i++) assert.ok(warning.record('stateMap', { raw: i }));
        assert.deepEqual(warning.capacityStatus().warnings, ['events']);
        warning['capacity'].bytes = warning.snapshot().bytes + FINISH_RESERVE_BYTES + 10;
        assert.deepEqual(warning.capacityStatus().warnings, ['bytes', 'events']);
        assert.equal((await warning.stop()).completion, 'completed');
        assert.deepEqual(warning.capacityStatus().warnings, []);
        console.log('R5C capacity warning boundaries and final marker reservation: PASS (hardware NONE)');
        console.log('F9C4A1 StageLinQ telemetry recorder: PASS (hardware NONE)');

        const sessionRoot = path.join(root, 'sessions');
        const grouped = new StageS3LiveEventRecorder(sessionRoot, 'session');
        assert.equal(grouped.recordingDirectory, null);
        const one = grouped.start(20);
        const firstDir = grouped.recordingDirectory!;
        assert.equal(firstDir, path.join(sessionRoot, one.filename!.slice(0, -6)));
        await grouped.stop();
        assert.equal(grouped.recordingDirectory, firstDir);
        assert.deepEqual(fs.readdirSync(firstDir), [one.filename!]);
        assert.ok(fs.readFileSync(path.join(firstDir, one.filename!), 'utf8').includes('"kind":"finished"'));
        const companion = path.join(firstDir, one.filename!.replace(/\.jsonl$/, '.metadata.json'));
        fs.writeFileSync(companion, 'fixture');
        const two = grouped.start(21);
        const secondDir = grouped.recordingDirectory!;
        assert.notEqual(firstDir, secondDir);
        await grouped.stop();
        assert.deepEqual(fs.readdirSync(secondDir), [two.filename!]);
        assert.equal(fs.readFileSync(companion, 'utf8'), 'fixture');
        assert.equal(fs.readdirSync(sessionRoot, { withFileTypes: true }).filter(e => e.isDirectory()).length, 2);
        assert.equal(fs.readdirSync(sessionRoot, { withFileTypes: true }).filter(e => e.isFile()).length, 0);
        console.log('F9C8B1 exclusive session folders, stable directory and legacy flat layout: PASS (hardware NONE)');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}
if (require.main === module) {
    void main().catch(error => {
        console.error('F9C4A1 recorder test FAILED:', error);
        process.exitCode = 1;
    });
}
