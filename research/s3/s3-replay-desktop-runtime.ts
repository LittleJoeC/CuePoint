import * as assert from 'node:assert/strict';
import type { S3ReplayDesktopRuntime } from './s3-versioned-replay-audio-session';

// R6F6B: read the offline desktop launcher handoff once at server startup.
// This is trusted local process configuration, NOT authentication against a
// local user who controls the executable/environment. No HTTP input or user
// agent participates. The session controller retains the actual version gate.
const ENV = 'S3_DESKTOP_REPLAY_RUNTIME';
export function readS3ReplayDesktopRuntime(args: readonly string[] = process.argv.slice(2),
    env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): S3ReplayDesktopRuntime | undefined {
    if (!args.includes('--desktop') || args.includes('--lan') || args.includes('--offline-only')) return undefined;
    const keys = Object.keys(env).filter(key => key.toUpperCase() === ENV);
    if (keys.length !== 1 || keys[0] !== ENV) return undefined;
    const raw = env[ENV];
    if (typeof raw !== 'string' || raw.length > 512) return undefined;
    try {
        const value: unknown = JSON.parse(raw);
        if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
        const v = value as Record<string, unknown>;
        if (Object.keys(v).sort().join(',') !== 'chrome,electron,platform') return undefined;
        const version = (x: unknown): x is string => typeof x === 'string' && x.length <= 64 && /^\d+(?:\.\d+){1,3}$/.test(x);
        if (v.platform !== platform || !['win32','linux','darwin'].includes(platform) || !version(v.electron) || !version(v.chrome)) return undefined;
        return Object.freeze({platform, electron:v.electron, chrome:v.chrome});
    } catch { return undefined; }
}

function test(): void {
    const runtime = {platform:'win32',electron:'45.5.0',chrome:'156.0.8078.109'};
    const args = ['--desktop'], env = {[ENV]:JSON.stringify(runtime)};
    const read = (e: NodeJS.ProcessEnv = env, a: readonly string[] = args, p = 'win32') => readS3ReplayDesktopRuntime(a,e,p);
    assert.deepEqual(read(),runtime); assert.ok(Object.isFrozen(read()));
    const newer = {...runtime,electron:'46.0.0'};
    assert.deepEqual(read({[ENV]:JSON.stringify(newer)}),newer); // not a qualification decision
    for (const a of [[],['--lan'],['--desktop','--lan'],['--desktop','--offline-only']]) assert.equal(read(env,a),undefined);
    assert.equal(read(env,args,'linux'),undefined);
    assert.equal(read({}),undefined);
    assert.equal(read({[ENV.toLowerCase()]:env[ENV]}),undefined);
    assert.equal(read({...env,[ENV.toLowerCase()]:env[ENV]}),undefined);
    for(const raw of ['','null','[]','{}','{','x'.repeat(513), JSON.stringify({...runtime,extra:true}),
        JSON.stringify({...runtime,electron:45}),JSON.stringify({...runtime,chrome:'156.0\n'}),JSON.stringify({...runtime,platform:'unknown'})])
        assert.equal(read({[ENV]:raw}),undefined);
    console.log('R6F6B desktop runtime handoff: exact schema, platform, mode, size and stale environment refusal: PASS (hardware NONE)');
}
if(require.main===module){try{test();}catch(error){console.error('R6F6B desktop runtime handoff FAILED:',error);process.exitCode=1;}}
