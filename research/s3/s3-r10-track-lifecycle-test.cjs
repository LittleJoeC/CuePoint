'use strict';

// Deterministic regression against the actual compiled repository. The queue
// windows are explicitly flushed to reproduce the accepted baseline fixture.
// No hardware, recording reads, user-specific paths or database access.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Player } = require('../../dist/devices/Player.js');
const { UPDATE_RATE_MS } = require('../../dist/devices/PlayerMessageQueue.js');
const { StageS3RecordingBootstrapState } = require('../../dist/research/s3/s3-recording-bootstrap-state.js');
assert.equal(UPDATE_RATE_MS, 1500);
const token = '00000000-0000-4000-8000-000000000001';
const networkPath = (name, library = 'Fixture Library') =>
    `net://fixture-device/${library}/Engine Library/Music/${name}.flac`;

function playerFixture() {
    const stateMap = new EventEmitter();
    const player = new Player({ stateMap, address: '127.0.0.1', port: 0, deviceId: 'fixture-device' });
    const loaded = [], changed = [], playing = [];
    player.on('trackLoaded', status => loaded.push({ ...status }));
    player.on('stateChanged', status => changed.push({ ...status }));
    player.on('nowPlaying', status => playing.push({ ...status }));
    const message = (name, json) => stateMap.emit('message', { message: { name, json } });
    message('/Client/Preferences/Player', { string: '1' });
    const track = (deck, field, raw) => message(`/Engine/Deck${deck}/Track/${field}`, raw);
    const path = (deck, value) => track(deck, 'TrackNetworkPath', { string: value });
    const flag = (deck, state) => track(deck, 'SongLoaded', { state });
    const title = (deck, string) => track(deck, 'SongName', { string });
    const artist = (deck, string) => track(deck, 'ArtistName', { string });
    const play = (deck, state) => message(`/Engine/Deck${deck}/PlayState`, { state });
    const flush = (layer) => player.queue[layer].emptyCue();
    return { path, flag, title, artist, play, message, track, flush, loaded, changed, playing };
}

function testSplit() {
    const f = playerFixture();
    const previous = networkPath('previous');
    const incoming = networkPath('split-batch');
    f.path(2, previous); f.title(2, 'Previous');
    f.track(2, 'Genre', { string: 'Previous genre' });
    f.flag(2, true); f.flush('B');
    assert.equal(f.loaded.length, 1);
    f.message('/Engine/Deck2/ExternalMixerVolume', { value: 0.5 });
    f.path(2, incoming); f.flush('B');
    assert.equal(f.changed.at(-1).trackNetworkPath, incoming);
    assert.equal(f.changed.at(-1).title, undefined);
    assert.equal(f.loaded.length, 1);
    f.flag(2, false); f.title(2, 'Incoming'); f.artist(2, 'Fixture Artist');
    f.flag(2, true); f.flush('B');
    assert.equal(f.loaded.length, 2);
    assert.equal(f.loaded[1].trackNetworkPath, incoming);
    assert.equal(f.loaded[1].songLoaded, true);
    assert.equal(f.loaded[1].title, 'Incoming');
    assert.equal(f.loaded[1].artist, 'Fixture Artist');
    assert.equal(f.loaded[1].genre, undefined);
    assert.equal(f.loaded[1].externalMixerVolume, 0.5);
    f.flag(2, true); f.flush('B');
    assert.equal(f.loaded.length, 2);
    console.log('BUG-01A: split batch, previous metadata invalidation, duplicate flag: PASS');
}

function testPrematureAndRefinement() {
    const f = playerFixture();
    const incoming = networkPath('premature-load');
    f.message('/Engine/Deck1/ExternalMixerVolume', { value: 0.5 });
    f.path(1, incoming); f.flag(1, false); f.flush('A');
    assert.equal(f.loaded.length, 0);
    assert.equal(f.changed.at(-1).trackNetworkPath, incoming);
    f.title(1, 'Incoming'); f.artist(1, 'Fixture Artist');
    f.flag(1, true); f.flush('A');
    assert.equal(f.loaded.length, 1);
    assert.equal(f.loaded[0].songLoaded, true);
    assert.equal(f.loaded[0].trackNetworkPath, incoming);
    assert.equal(f.loaded[0].title, 'Incoming');
    f.track(1, 'Genre', { string: 'Late genre' }); f.flush('A');
    assert.equal(f.changed.at(-1).genre, 'Late genre');
    assert.equal(f.loaded.length, 1);
    f.play(1, true); f.flush('A');
    f.message('/Engine/Deck1/CurrentBPM', { value: 120 }); f.flush('A');
    assert.equal(f.playing.length, 1);
    console.log('BUG-01B: no false callback, confirmed metadata, late refinement and nowPlaying: PASS');
}

function testLifecycle() {
    const f = playerFixture();
    const a = networkPath('same', 'Library A');
    const b = networkPath('same', 'Library B');
    const c = networkPath('third');
    // Both orders are supported within a batch, as in existing Player tests.
    f.flag(1, true); f.path(1, a); f.title(1, 'Library A'); f.play(1, true); f.flush('A');
    f.path(2, b); f.title(2, 'Library B'); f.flag(2, true); f.flush('B');
    assert.deepEqual(f.loaded.map(x => [x.deck, x.trackNetworkPath]), [['1A', a], ['1B', b]]);
    assert.equal(f.playing.length, 1);
    // A genuine unload is visible, and no stale nowPlaying fires.
    f.flag(1, false); f.flush('A');
    assert.equal(f.changed.at(-1).trackNetworkPath, '');
    assert.equal(f.changed.at(-1).title, undefined);
    assert.equal(f.loaded.length, 2);
    f.flag(1, true); f.title(1, 'Reload'); f.flush('A');
    assert.equal(f.loaded.length, 3);
    assert.equal(f.loaded.at(-1).trackNetworkPath, a);
    assert.equal(f.loaded.at(-1).title, 'Reload');
    // An explicit empty path cancels any privately held reload candidate.
    f.flag(1, false); f.path(1, ''); f.flush('A');
    f.flag(1, true); f.flush('A');
    assert.equal(f.loaded.length, 3);
    assert.equal(f.changed.at(-1).trackNetworkPath, '');
    // An intermediate confirmed load superseded inside a single queue
    // window must not be published as the latest live identity.
    f.path(1, a); f.title(1, 'Intermediate'); f.flag(1, true);
    f.path(1, c); f.title(1, 'Third'); f.flag(1, true); f.flush('A');
    assert.equal(f.loaded.length, 4);
    assert.equal(f.loaded.at(-1).trackNetworkPath, c);
    assert.equal(f.loaded.at(-1).title, 'Third');
    f.message('/Engine/Deck2/ExternalMixerVolume', { value: 0.7 }); f.flush('B');
    assert.equal(f.changed.at(-1).trackNetworkPath, b);
    assert.equal(f.changed.at(-1).title, 'Library B');
    assert.equal(f.loaded.length, 4);
    console.log('Player: same-path reload, empty path, rapid replacement, independent decks/libraries: PASS');
}

function testBootstrap() {
    const tracker = new StageS3RecordingBootstrapState(token);
    const incoming = networkPath('startup-track');
    let ns = 0n;
    const event = (kind, fields) => tracker.observe(kind, fields, ++ns);
    const state = (field, raw, deviceToken = token, deck = 1) => event('stateMap', {
        deviceToken, path: `/Engine/Deck${deck}/Track/${field}`, raw
    });
    const load = (networkPath = incoming) => event('trackLoaded', {
        deck: '1A', networkPath, trackPath: 'Music/startup-track.flac', title: 'Startup Track', artist: 'Fixture Artist'
    });
    const dashboard = {
        mode: 'live', sourceStatus: 'ready', sessionToken: 42, crossfaderPosition: 0.5,
        decks: ['A','B','C','D'].map(deck => ({ deck, clockStatus: deck === 'A' ? 'stale' : 'unavailable',
            positionSeconds: null, ageMs: 26000, trackKey: null, beat: null, bpm: null, faderPosition: null }))
    };
    const snapshot = () => tracker.snapshot(dashboard, null, 42);
    const seeds = () => snapshot().seeds.filter(s => s.kind === 'trackLoaded');
    const connect = () => event('connected', { deviceToken: token });
    connect(); load();
    assert.equal(seeds().length, 0, 'Tokenless callback is not sufficient without a fresh clock');
    connect(); state('TrackNetworkPath', { string: incoming });
    state('SongLoaded', { state: false }); state('SampleRate', { value: 44100 });
    state('SongLoaded', { state: true }); load();
    let s = snapshot();
    assert.equal(s.manifest.trackSeeds, 1);
    assert.equal(seeds()[0].fields.networkPath, incoming);
    assert.equal(s.manifest.deckContexts[0].clockStatus, 'stale');
    assert.equal(s.manifest.deckContexts[0].positionSeconds, null);
    assert.equal(s.manifest.replayAdmission, 'PROVISIONAL_ONLY');
    assert.equal(seeds()[0].fields.bootstrapProvenance, 'session_inferred_no_device_token');
    assert.deepEqual(s.seeds.find(x => x.fields.path === '/Engine/Deck1/Track/SampleRate')?.fields.raw, { value: 44100 });
    state('TrackNetworkPath', -1);
    state('SongLoaded', { state: false }, '00000000-0000-4000-8000-000000000002');
    state('SongLoaded', { state: false }, token, 2);
    assert.equal(seeds().length, 1);
    const conflictingDashboard = { ...dashboard, decks: dashboard.decks.map(d => d.deck === 'A'
        ? { ...d, trackKey: networkPath('other') } : d) };
    assert.equal(tracker.snapshot(conflictingDashboard, null, 42).manifest.trackSeeds, 0);
    state('SongLoaded', { state: false });
    assert.equal(seeds().length, 0);
    load(); assert.equal(seeds().length, 0, 'Premature callback cannot reintroduce identity');
    state('SongLoaded', { state: true });
    assert.equal(seeds().length, 0, 'Previous callback preceded the new ready observation');
    load(); assert.equal(seeds().length, 1);
    state('TrackNetworkPath', { string: '' });
    assert.equal(seeds().length, 0);
    connect(); load(); assert.equal(seeds().length, 0);
    assert.throws(() => tracker.snapshot(dashboard, null, 43));
    console.log('BUG-01C: stale-clock bootstrap, pinned corroboration, conflicting/unloaded/foreign/session refusal: PASS');
}

for (const run of [testSplit, testPrematureAndRefinement, testLifecycle, testBootstrap]) run();
console.log('ALL R10 TRACK LIFECYCLE REGRESSION TESTS PASSED (hardware NONE)');
