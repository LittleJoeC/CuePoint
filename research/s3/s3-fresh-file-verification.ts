import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

// F10B3D4 / R6G4: verification only for freshly written files (or files
// installed by renaming a verified staging file). Never use for arbitrary
// existing files. The caller must retain its exclusive write guard.
const DELAYS = [50, 100, 200, 400] as const;
const FIELDS = ['dev', 'ino', 'mode', 'size', 'mtimeNs', 'ctimeNs'] as const;
type Io = {
    windows: boolean;
    stat(file: string): fs.BigIntStats;
    realpath(file: string): string;
    open(file: string): number;
    fstat(fd: number): fs.BigIntStats;
    read(fd: number, bytes: Buffer, offset: number): number;
    close(fd: number): void;
    wait(ms: number): void;
};
const native: Io = {
    windows: process.platform === 'win32',
    stat: file => fs.lstatSync(file, { bigint: true }),
    realpath: file => fs.realpathSync(file),
    open: file => fs.openSync(file, 'r'),
    fstat: fd => fs.fstatSync(fd, { bigint: true }),
    read: (fd, bytes, offset) => fs.readSync(fd, bytes, offset, bytes.length - offset, offset),
    close: fd => fs.closeSync(fd),
    wait: ms => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
};
function sameExceptMtime(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
    return a.isFile() && b.isFile() && !a.isSymbolicLink() && !b.isSymbolicLink() &&
        a.dev === b.dev && a.ino === b.ino && a.mode === b.mode &&
        a.size === b.size && a.ctimeNs === b.ctimeNs;
}
function same(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
    return sameExceptMtime(a, b) && a.mtimeNs === b.mtimeNs;
}
function details(a: fs.BigIntStats, b: fs.BigIntStats): string {
    return FIELDS.map(k => `${k}: ${a[k]} / ${b[k]} ${a[k] === b[k] ? 'MATCH' : 'MISMATCH'}`).join('\n');
}
function verify(file: string, expected: Buffer, maxBytes: number, io: Io): fs.BigIntStats {
    assert.ok(Buffer.isBuffer(expected) && Number.isSafeInteger(maxBytes) && maxBytes >= 0 &&
        expected.length <= maxBytes, 'Fresh file verification exceeds byte budget');
    let baseline: fs.BigIntStats | null = null;
    let handleMtime: bigint | null = null;
    const exactPath = (): boolean => path.relative(io.realpath(file), file) === '';
    for (let attempt = 0; ; attempt++) {
        const before = io.stat(file);
        assert.ok(before.isFile() && before.size === BigInt(expected.length) && exactPath(),
            'Unsafe fresh file path, type or size: ' + file);
        if (baseline === null) baseline = before;
        else assert.ok(sameExceptMtime(baseline, before), 'Fresh file identity or metadata changed during stabilization: ' + file);
        const fd = io.open(file);
        try {
            const opened = io.fstat(fd);
            if (handleMtime !== null) assert.equal(opened.mtimeNs, handleMtime,
                'Open-handle modification timestamp changed during stabilization: ' + file);
            if (!same(before, opened)) {
                // Do not accept a stale timestamp; wait for exact agreement.
                // Identity, size and ctime must stay unchanged across attempts.
                if (io.windows && attempt < DELAYS.length && sameExceptMtime(before, opened) &&
                    before.mtimeNs < opened.mtimeNs) {
                    handleMtime = opened.mtimeNs;
                } else throw Error('Fresh file changed before read: ' + file + '\n' + details(before, opened));
            } else {
                const bytes = Buffer.alloc(expected.length);
                for (let offset = 0; offset < bytes.length;) {
                    const n = io.read(fd, bytes, offset);
                    assert.ok(n > 0 && n <= bytes.length - offset, 'Fresh file truncated or invalid read: ' + file);
                    offset += n;
                }
                const after = io.stat(file), end = io.fstat(fd);
                assert.ok(same(before, after) && same(before, end) && exactPath(),
                    'Fresh file changed during read: ' + file + '\n' + details(before, after) + '\n' + details(before, end));
                assert.ok(bytes.equals(expected), 'Fresh file byte verification failed: ' + file);
                return before;
            }
        } finally { io.close(fd); }
        // All handles are closed before waiting. No retry after reading bytes,
        // identity changes, reverse timestamp disagreement, or other errors.
        io.wait(DELAYS[attempt]);
    }
}
export function verifyS3FreshFile(file: string, expected: Buffer, maxBytes: number): fs.BigIntStats {
    return verify(file, expected, maxBytes, native);
}

// R7F2 single-user writes: the writer knows the exact bytes and holds the
// local operation barrier. Object identity and actual bytes, not SMB times,
// establish a completed write. The strict R6 verifier above is unchanged.
export function verifyS3ManagementFreshFile(file:string,expected:Buffer,maxBytes:number):fs.BigIntStats {
    assert.ok(Buffer.isBuffer(expected)&&expected.length<=maxBytes&&expected.length>0,'management_fresh_file_budget');
    const before=fs.lstatSync(file,{bigint:true});
    const stamp=(s:fs.BigIntStats)=>{
        assert.ok(s.isFile()&&!s.isSymbolicLink()&&s.nlink<=1n&&s.size===BigInt(expected.length),'management_fresh_file_unsafe');
        return [s.dev,s.ino,s.mode,s.nlink,s.size].join(':');
    };
    const identity=stamp(before);assert.equal(path.relative(file,fs.realpathSync(file)),'','management_fresh_file_redirected');
    const fd=fs.openSync(file,'r');
    try{
        assert.equal(stamp(fs.fstatSync(fd,{bigint:true})),identity,'management_fresh_file_replaced');
        const bytes=Buffer.alloc(expected.length);
        for(let pos=0;pos<bytes.length;){const n=fs.readSync(fd,bytes,pos,bytes.length-pos,pos);assert.ok(n>0,'management_fresh_file_truncated');pos+=n;}
        assert.ok(bytes.equals(expected),'management_fresh_file_bytes_changed');
        assert.equal(stamp(fs.fstatSync(fd,{bigint:true})),identity,'management_fresh_file_replaced');
        assert.equal(stamp(fs.lstatSync(file,{bigint:true})),identity,'management_fresh_file_replaced');
        assert.equal(path.relative(file,fs.realpathSync(file)),'','management_fresh_file_redirected');
        return before;
    }finally{fs.closeSync(fd);}
}

function selfTest(): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's3-fresh-verification-'));
    try {
        const file = path.join(fs.realpathSync(root), 'fixture.bin'), expected = Buffer.from('known bytes');
        fs.writeFileSync(file, expected, { flag: 'wx' });
        verifyS3FreshFile(file, expected, expected.length);
        assert.throws(() => verifyS3FreshFile(file, Buffer.alloc(expected.length), expected.length), /byte verification failed/);
        assert.throws(() => verifyS3FreshFile(file, expected, expected.length - 1), /byte budget/);
        const base = fs.lstatSync(file, { bigint: true });
        const changed = (fields: Partial<fs.BigIntStats>): fs.BigIntStats => Object.assign(
            Object.create(Object.getPrototypeOf(base)), base, fields);
        const older = changed({ mtimeNs: base.mtimeNs - 52_000_000n });
        const other = changed({ ino: base.ino + 1n });
        const newer = changed({ mtimeNs: base.mtimeNs + 1n });
        function simulate(pathStats: fs.BigIntStats[], handleStats: fs.BigIntStats[], windows = true,
            data = expected, resolved = file) {
            const waits: number[] = [];
            let opened = 0, closed = 0, reads = 0;
            const take = (items: fs.BigIntStats[]): fs.BigIntStats => {
                const next = items.shift(); assert.ok(next, 'Unexpected stat call'); return next;
            };
            const io: Io = {
                windows, stat: () => take(pathStats), realpath: () => resolved,
                open: () => ++opened, fstat: () => take(handleStats),
                read: (_fd, bytes, offset) => { reads++; return data.copy(bytes, offset, offset); },
                close: () => { closed++; }, wait: ms => { assert.equal(opened, closed); waits.push(ms); }
            };
            return {
                run: () => verify(file, expected, expected.length, io), waits,
                check: (n: number) => { assert.equal(opened, closed); assert.equal(reads, n); }
            };
        }
        const normal = simulate([base, base], [base, base]); normal.run(); assert.deepEqual(normal.waits, []); normal.check(1);
        const lag = simulate([older, older, base, base], [base, base, base, base]); lag.run();
        assert.deepEqual(lag.waits, [50, 100]); lag.check(1);
        // R6G4: observed sidecar path/handle mtime disagreement of 102,120,500 ns.
        const nasOlder = changed({ mtimeNs: base.mtimeNs - 102_120_500n });
        const nasLag = simulate([nasOlder, nasOlder, base, base], [base, base, base, base]);
        assert.equal(nasLag.run(), base); assert.deepEqual(nasLag.waits, [50, 100]); nasLag.check(1);
        const modeChange = simulate([nasOlder], [changed({mode: base.mode ^ 128n})]);
        assert.throws(modeChange.run, /changed before read/); assert.deepEqual(modeChange.waits, []); modeChange.check(0);
        console.log('R6G4 fresh sidecar timestamp stabilization and mode-change refusal: PASS (simulated metadata)');
        const exhausted = simulate(Array(5).fill(older), Array(5).fill(base));
        assert.throws(exhausted.run, /changed before read/); assert.deepEqual(exhausted.waits, [...DELAYS]); exhausted.check(0);
        const foreign = simulate([older, other], [base]); assert.throws(foreign.run, /identity or metadata changed/); foreign.check(0);
        const changedHandle = simulate([older, older], [base, newer]); assert.throws(changedHandle.run, /Open-handle modification timestamp changed/); changedHandle.check(0);
        for (const rejected of [simulate([base], [other]), simulate([base], [older]), simulate([older], [base], false)]) {
            assert.throws(rejected.run, /changed before read/); assert.deepEqual(rejected.waits, []); rejected.check(0);
        }
        const during = simulate([base, newer], [base, base]); assert.throws(during.run, /changed during read/);
        assert.deepEqual(during.waits, []); during.check(1);
        const corrupt = simulate([base, base], [base, base], true, Buffer.alloc(expected.length));
        assert.throws(corrupt.run, /byte verification failed/); corrupt.check(1);
        const redirected = simulate([base], [], true, expected, file + '.other');
        assert.throws(redirected.run, /Unsafe fresh file/); redirected.check(0);
        console.log('F10B3D4 fresh-file verification: strict read, bounded Windows timestamp stabilization, identity, byte and during-read refusal: PASS');
        const nativeFs=require('node:fs') as {lstatSync:typeof fs.lstatSync},original=nativeFs.lstatSync;
        nativeFs.lstatSync=((p:fs.PathLike,options?:fs.StatOptions)=>{
            const stat=original(p,options);if(p===file&&stat&&typeof stat.ino==='bigint'){
                const s=stat as fs.BigIntStats;s.mtimeNs-=55_601_700n;s.ctimeNs-=55_601_700n;
            }return stat;
        }) as typeof fs.lstatSync;
        try{verifyS3ManagementFreshFile(file,expected,expected.length);
            assert.throws(()=>verifyS3ManagementFreshFile(file,Buffer.alloc(expected.length),expected.length),/bytes_changed/);}
        finally{nativeFs.lstatSync=original;}
        console.log('R7F2 exact owned fresh bytes despite NAS path/handle timestamp disagreement: PASS');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
if (require.main === module) selfTest();
