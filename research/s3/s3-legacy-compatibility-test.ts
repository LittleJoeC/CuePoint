import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import { admitsS3LegacyPath, parseS3LegacyCompatibility, readS3LegacyProfile, serializeS3LegacyContext,
    S3_LEGACY_CONFIG_FILE, S3_LEGACY_CONTEXT_ENV, withoutS3LegacyContext } from './s3-legacy-compatibility';
import { fixtureLegacyContext } from './s3-legacy-compatibility-fixture';

async function test(): Promise<void> {
    const fixture = fixtureLegacyContext(), text = JSON.stringify(fixture.identity);
    assert.deepEqual(parseS3LegacyCompatibility(text), fixture);
    assert.ok(Object.isFrozen(fixture) && Object.isFrozen(fixture.identity));
    for (const malformed of ['null', '[]', '{}', '{', ' '.repeat(4097),
        text.replace('"version":1', '"version":1,"version":1'),
        JSON.stringify({...fixture.identity, extra:true}), JSON.stringify({...fixture.identity, version:2}),
        JSON.stringify({...fixture.identity, deviceToken:fixture.identity.deviceToken.toUpperCase()}),
        JSON.stringify({...fixture.identity, deviceToken:'00000000-0000-0000-0000-000000000000'}),
        ...['', '  ', ' Leading', 'Trailing ', '.', '..', 'A/B', 'A\\B', 'A\u0000B', 'x'.repeat(129)].map(sourceName => JSON.stringify({...fixture.identity, sourceName}))]) {
        assert.equal(parseS3LegacyCompatibility(malformed).status, 'invalid');
    }
    assert.ok(admitsS3LegacyPath(fixture.root+'Artist/Track.flac',fixture));
    for (const wrong of [fixture.root,fixture.root+'../Track.flac',fixture.root+'A//Track.flac',fixture.root+'A\\Track.flac',
        fixture.root.replace('Fixture Library','Other Library')+'Track.flac',fixture.root.toUpperCase()+'Track.flac']) {
        assert.equal(admitsS3LegacyPath(wrong,fixture),false);
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(),'cuepoint-legacy-test-'));
    try {
        const installed = path.join(root,'installed'), portable = path.join(root,'portable');
        fs.mkdirSync(installed);fs.mkdirSync(portable);
        const file=path.join(installed,S3_LEGACY_CONFIG_FILE);
        assert.equal(readS3LegacyProfile(installed).status,'missing');
        fs.writeFileSync(file,text);
        assert.deepEqual(readS3LegacyProfile(installed),fixture);
        assert.equal(readS3LegacyProfile(portable).status,'missing');
        assert.equal(readS3LegacyProfile('relative').status,'invalid');
        const snapshot = serializeS3LegacyContext(readS3LegacyProfile(installed));
        assert.equal(snapshot,text);
        const inherited = {[S3_LEGACY_CONTEXT_ENV]:snapshot, [S3_LEGACY_CONTEXT_ENV.toLowerCase()]:snapshot, KEEP:'yes'};
        assert.deepEqual(withoutS3LegacyContext(inherited),{KEEP:'yes'});
        assert.equal(inherited[S3_LEGACY_CONTEXT_ENV],text);
        fs.writeFileSync(file,Buffer.from([0xff]));
        assert.equal(readS3LegacyProfile(installed).status,'invalid');
        fs.writeFileSync(file,'x'.repeat(4097));
        assert.equal(readS3LegacyProfile(installed).status,'invalid');
        fs.unlinkSync(file);fs.mkdirSync(file);
        assert.equal(readS3LegacyProfile(installed).status,'invalid');
        fs.rmdirSync(file);
        // The worker receives the immutable backend launch snapshot, not a
        // reopened profile file. Changing the private file cannot rebind it.
        const moduleFile=require.resolve('./s3-legacy-compatibility');
        const actual = await new Promise<unknown>((resolve,reject)=>{
            const worker = new Worker(`const {parentPort,workerData}=require('node:worker_threads');parentPort.postMessage(require(workerData).S3_PROCESS_LEGACY_CONTEXT);`,
                {eval:true,workerData:moduleFile,env:{...process.env,[S3_LEGACY_CONTEXT_ENV]:snapshot}});
            worker.once('message',resolve);worker.once('error',reject);worker.once('exit',code=>{if(code!==0)reject(Error('Legacy worker failed'));});
        });
        assert.deepEqual(actual,fixture);
        assert.equal(readS3LegacyProfile(portable).status,'missing');
        assert.equal(fs.readdirSync(portable).length,0);
        console.log('Legacy configuration strict validation, exact scope, profile isolation and worker snapshot: PASS');
    } finally {fs.rmSync(root,{recursive:true,force:true});}
}
void test().catch(e=>{console.error(e);process.exitCode=1;});
