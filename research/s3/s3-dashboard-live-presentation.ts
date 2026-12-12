import { Script } from 'node:vm';
import * as assert from 'node:assert/strict';

// Presentation-only counterpart of F9C8D3C's compact replay layout.
// Applied exclusively to the F9B8 live artwork dashboard after its original
// browser script initializes. No shared asset, state API, recorder or clock
// implementation changes. Reuse existing DOM nodes so their writers stay valid.
const css = String.raw`
    .deck .s3-live-position-row { display:flex;align-items:center;
        justify-content:space-between;gap:8px;min-width:0;margin-bottom:5px; }
    .deck .s3-live-position-row .position { font-size:clamp(18px,2.5vh,28px);
        font-weight:680;letter-spacing:-.6px;line-height:1;color:#f4f7fd;
        margin:0;flex-shrink:0; }
    .deck .s3-live-position-row .position-label { font-size:10px;
        letter-spacing:.7px;color:#94a9c4;text-align:right;line-height:1.2;margin:0; }
    main.shell > .grid > .deck .metrics { grid-template-columns:repeat(2,minmax(0,1fr)); }
    .deck .s3-live-status-group { display:flex;align-items:center;gap:7px; }
    .deck .s3-live-info-button { display:grid;place-items:center;width:20px;height:20px;
        border:1px solid #53708e;border-radius:50%;background:transparent;color:#b2c9e4;
        font:700 12px/1 system-ui;cursor:pointer;padding:0; }
    .deck .s3-live-info-button:hover,.deck .s3-live-info-button:focus-visible { background:#243c54; }
    .s3-live-deck-info { position:fixed;inset:auto;margin:0;box-sizing:border-box;
        padding:12px;overflow:auto;color:#d7e5f7;background:#162335;
        border:1px solid #42536d;border-radius:10px;box-shadow:0 8px 24px #0008;
        font-size:12px;line-height:1.45;overflow-wrap:anywhere; }
    .s3-live-deck-info:popover-open { display:grid;gap:8px; }
    .s3-live-deck-info > strong { color:#f0f6ff; }
    .deck .s3-live-deck-info .f9b8-hint { margin:0;font-size:12px;color:#b4c4da; }
    .deck .s3-live-deck-info .track { display:block;margin:0;padding-top:6px; }
    .deck .s3-live-deck-info .track-value { white-space:normal;overflow-wrap:anywhere; }
    .deck .f9b8-label { letter-spacing:1px;overflow-wrap:anywhere; }
    .deck .f9b8-title { font-weight:680;margin-top:3px; }
    .deck .f9b8-artist { margin-top:2px; }
    .deck .f9b8-cover { border-radius:8px;border-color:#344359;background:#202b3c;color:#7594ba; }
    main.shell > .grid > .deck .f9c2c-timeline { margin-top:6px;padding-top:6px; }
    main.shell > .grid > .deck .f9c2c-bar { height:25px; }
    .deck .f9c2c-bar::after { top:13px; }
    .deck .f9c2c-marker[data-bank="cue"] { top:15px;height:9px; }
    .deck .f9c2c-marker[data-bank="loop"] { top:3px;height:8px; }
    .deck .f9c2c-timeline-head { flex-wrap:wrap; }
    .deck .f9c2c-timeline-summary { min-width:0;overflow-wrap:anywhere; }
    /* The recorder retains its existing buttons, status, error highlighting,
       and event handlers. Only its dimensions and typography are harmonized. */
    main.shell > header .s3-header-controls { display:grid;
        grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;min-width:0;margin:0;width:100%; }
    main.shell > header .s3-header-controls > .source-box { min-width:0;
        display:flex;flex-direction:column;justify-content:center;padding:7px 10px; }
    main.shell > header .s3-header-controls > .s3-recorder { min-width:0;max-width:none;
        padding:7px 9px;gap:4px; }
    main.shell > header .s3-recorder-button { border-radius:6px;padding:4px 6px; }
    main.shell > header .s3-recorder-count { overflow-wrap:anywhere; }
    main.shell > header .source-status { overflow-wrap:anywhere; }
    @media(min-width:761px) {
        main.shell { height:auto;min-height:100dvh;gap:8px;
            padding-top:10px;padding-bottom:10px;
            grid-template-rows:auto minmax(min-content,1fr) auto; }
        main.shell > header { display:grid;align-items:stretch;
            grid-template-columns:minmax(0,1fr);gap:7px 10px; }
        main.shell > header > div:first-child { min-width:0;grid-column:1;grid-row:1; }
        main.shell > header > .s3-header-controls { grid-column:1;grid-row:2; }
        main.shell > .grid { min-height:min-content;gap:9px;
            grid-template-rows:repeat(2,minmax(min-content,1fr)); }
        main.shell > .grid > .deck { min-height:min-content;padding-top:8px;padding-bottom:8px;
            display:flex;flex-direction:column; }
        main.shell > .grid > .deck > :not(.f9b8-media) { flex-shrink:0; }
        main.shell > .grid > .deck .deck-head { margin-bottom:5px; }
        main.shell > .grid > .deck .metrics { padding-top:5px; }
        main.shell > .grid > .deck .pad-section { margin-top:5px;padding-top:5px; }
        main.shell > .grid > .deck .f9b8-media { margin-top:6px;padding-top:6px;
            gap:clamp(9px,1.2vw,16px);flex:1 1 54px;min-height:54px;container-type:size; }
        main.shell > .grid > .deck .f9b8-cover { flex:0 0 auto;width:48px;height:48px;
            width:clamp(48px,min(100cqh,30cqw),160px);
            height:clamp(48px,min(100cqh,30cqw),160px); }
        main.shell > .grid > .deck .f9b8-title { font-size:clamp(15px,19cqh,28px); }
        main.shell > .grid > .deck .f9b8-artist { font-size:clamp(13px,13cqh,21px); }
        main.shell > .grid > .deck .f9b8-label { font-size:clamp(10px,8cqh,12px); }
        main.shell > footer { min-height:60px; }
    }
    @media(min-width:1000px) {
        main.shell > header { grid-template-columns:minmax(0,1.3fr) repeat(2,minmax(0,1fr)); }
        main.shell > header > div:first-child { grid-column:1;grid-row:1;align-self:center; }
        main.shell > header > .s3-header-controls { grid-column:2 / 4;grid-row:1; }
        main.shell > header h1 { font-size:clamp(24px,2.8vw,36px); }
        main.shell > header .subtitle { font-size:12px; }
    }
    @media(max-width:490px) {
        main.shell > header .s3-header-controls { grid-template-columns:minmax(0,1fr); }
        .deck .s3-live-position-row { flex-wrap:wrap; }
        .deck .s3-live-position-row .position-label { text-align:left; }
    }
`;

const browser = String.raw`
;(() => {
    // The original artwork script has already created its media and timeline.
    // The shared browser and recorder scripts still own all updates/actions.
    function placeInfo(trigger, panel) {
        const r = trigger.getBoundingClientRect();
        const width = Math.min(380, Math.max(0, window.innerWidth - 16));
        const below = window.innerHeight - r.bottom - 12;
        const above = r.top - 12;
        const useBelow = below >= 180 || below >= above;
        panel.style.width = width + "px";
        panel.style.left = Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8)) + "px";
        panel.style.maxHeight = Math.max(60, useBelow ? below : above) + "px";
        panel.style.top = useBelow ? (r.bottom + 6) + "px" : "auto";
        panel.style.bottom = useBelow ? "auto" : (window.innerHeight - r.top + 6) + "px";
    }
    function install(card) {
        const id = card.dataset.deck;
        const status = card.querySelector('.deck-head [data-field="status"]');
        const age = card.querySelector('.metrics [data-field="age"]')?.parentElement;
        const position = card.querySelector('[data-field="position"]');
        const label = card.querySelector('.position-label');
        const media = card.querySelector('.f9b8-media');
        const mediaLabel = media?.querySelector('.f9b8-label');
        const hint = media?.querySelector('.f9b8-hint');
        if (!status || !age || !position || !label || !media || !mediaLabel || !hint ||
            !/^[ABCD]$/.test(id || '') || card.querySelector('.s3-live-position-row')) return;

        const positionRow = document.createElement('div');
        positionRow.className = 's3-live-position-row';
        label.before(positionRow);
        positionRow.append(position, label);

        const group = document.createElement('div');
        group.className = 's3-live-status-group';
        const trigger = document.createElement('button');
        trigger.type = 'button';
        trigger.className = 's3-live-info-button';
        trigger.textContent = 'i';
        const info = document.createElement('section');
        info.className = 's3-live-deck-info';
        info.id = 's3-live-deck-info-' + id;
        info.setAttribute('popover', 'auto');
        const name = 'Deck ' + id + ' information';
        info.setAttribute('aria-label', name);
        trigger.setAttribute('popovertarget', info.id);
        trigger.setAttribute('aria-label', name);
        trigger.title = name;
        const title = document.createElement('strong');
        title.textContent = name;
        info.append(title, age, hint);
        const track = card.querySelector('.track');
        if (track) info.append(track);
        status.before(group);
        group.append(trigger, status);
        media.append(info);
        info.addEventListener('beforetoggle', event => {
            if (event.newState === 'open') placeInfo(trigger, info);
        });
        window.addEventListener('resize', () => {
            if (info.matches(':popover-open')) placeInfo(trigger, info);
        });
        // Keep metadata provenance visible, with the original detailed hint
        // in the popover. Mirror only known text from the existing renderer.
        function refreshLabel() {
            const message = hint.textContent || '';
            let value = 'NOW LOADED';
            if (message.startsWith('SD metadata · ') || message === 'SD display metadata') value += ' · SD METADATA';
            else if (message === 'Loading SD metadata…') value += ' · LOADING SD METADATA';
            else if (message === 'No exact SD metadata match' || message.includes('filename fallback')) value += ' · METADATA UNVERIFIED';
            if (mediaLabel.textContent !== value) mediaLabel.textContent = value;
        }
        const observer = new MutationObserver(refreshLabel);
        observer.observe(hint, { childList:true, characterData:true, subtree:true });
        refreshLabel();
    }
    for (const card of document.querySelectorAll('.deck')) install(card);
})();
`;

// Startup presentation only. Consume the same state event as the artwork
// renderer; never start an additional poll or change recorder admission.
const startupCss = String.raw`
    main.shell.s3-live-starting { filter:blur(5px); opacity:.58; }
    .s3-live-startup-overlay { position:fixed; inset:0; z-index:10000;
        display:grid; place-items:center; padding:20px; box-sizing:border-box;
        background:rgba(9,14,23,.56); color:#edf3ff; }
    .s3-live-startup-card { box-sizing:border-box; width:min(420px,100%);
        padding:26px; border:1px solid #42536d; border-radius:14px;
        background:#172131; box-shadow:0 18px 56px #0008; text-align:center; }
    .s3-live-startup-spinner { box-sizing:border-box; width:48px; height:48px;
        margin:0 auto 18px; border:4px solid #30425b; border-top-color:#8ab8ff;
        border-radius:50%; animation:s3-live-startup-spin .85s linear infinite; }
    @keyframes s3-live-startup-spin { to { transform:rotate(360deg); } }
    .s3-live-startup-card h2 { margin:0 0 10px; font-size:20px; color:#edf3ff; }
    .s3-live-startup-card p { margin:0 0 18px; line-height:1.5; font-size:13px; color:#b4c4da; }
    .s3-live-startup-card button { border:1px solid #536781; border-radius:7px;
        padding:8px 14px; background:#25354b; color:#edf3ff; font:inherit; font-size:13px; cursor:pointer; }
    .s3-live-startup-card button:hover,.s3-live-startup-card button:focus-visible { background:#365078; }
    @media(prefers-reduced-motion:reduce) { .s3-live-startup-spinner { animation:none; } }
`;
const startupBrowser = String.raw`
;(() => {
    const shell = document.querySelector('main.shell');
    if (!shell || document.querySelector('.s3-live-startup-overlay')) return;
    const overlay = document.createElement('section');
    overlay.className = 's3-live-startup-overlay';
    const card = document.createElement('div'); card.className = 's3-live-startup-card';
    const spinner = document.createElement('div'); spinner.className = 's3-live-startup-spinner';
    spinner.setAttribute('aria-hidden','true');
    const title = document.createElement('h2'); title.textContent = 'Connecting to SC Live 4';
    const status = document.createElement('p'); status.setAttribute('role','status');
    status.textContent = 'Waiting for live deck and mixer data…';
    const show = document.createElement('button'); show.type = 'button';
    show.textContent = 'Show dashboard';
    card.append(spinner,title,status,show); overlay.append(card);
    const originalInert = shell.inert, originalBusy = shell.getAttribute('aria-busy');
    shell.classList.add('s3-live-starting'); shell.inert = true; shell.setAttribute('aria-busy','true');
    document.body.append(overlay);
    let finished = false, slow = false;
    function setStatus(text) { if (status.textContent !== text) status.textContent = text; }
    function dismiss() {
        if (finished) return;
        finished = true; clearTimeout(timer);
        window.removeEventListener('s3-artwork-state',onState);
        shell.classList.remove('s3-live-starting'); shell.inert = originalInert;
        if (originalBusy === null) shell.removeAttribute('aria-busy');
        else shell.setAttribute('aria-busy',originalBusy);
        overlay.remove();
    }
    const validFader = n => Number.isFinite(n) && n >= 0 && n <= 1;
    function onState(event) {
        const state = event.detail;
        if (!state || state.mode !== 'live' || !Array.isArray(state.decks)) return;
        if (state.sourceStatus === 'ready') {
            const freshDeck = state.decks.some(d => d && /^[ABCD]$/.test(d.deck) &&
                d.clockStatus === 'fresh' && Number.isFinite(d.positionSeconds) && d.positionSeconds >= 0);
            // A complete mixer snapshot also admits the dashboard when all
            // four decks are empty. No track, playback or artwork is required.
            const mixerReady = validFader(state.crossfaderPosition) && ['A','B','C','D'].every(id =>
                state.decks.some(d => d && d.deck === id && validFader(d.faderPosition)));
            if (freshDeck || mixerReady) { dismiss(); return; }
            setStatus(slow ? 'Connected, but usable deck or mixer data is still unavailable. You can show the dashboard.' : 'Connected. Waiting for live deck and mixer data…');
        } else if (state.sourceStatus === 'failed') {
            setStatus('Connection failed. Check the DJ equipment or network, or show the dashboard.');
        } else {
            setStatus(slow ? 'Still waiting for the SC Live 4. Check the equipment and network, or show the dashboard.' : 'Waiting for live deck and mixer data…');
        }
    }
    const timer = setTimeout(() => {
        slow = true;
        setStatus('Still waiting for usable live data. Check the equipment and network, or show the dashboard.');
    },15000);
    show.addEventListener('click',dismiss);
    window.addEventListener('s3-artwork-state',onState);
})();
`;

// F10C4C4D2: diagnostic-only browser presentation. The existing artwork,
// pad and clock renderers remain sole writers of their own elements. No
// extra request, inferred beatgrid, playhead correction or deck action.
const timingCss = String.raw`
    .s3-live-deck-info .s3-live-timing-diagnostic { margin:0;padding-top:6px;
        border-top:1px solid #42536d;white-space:pre-line;color:#b4c4da; }
`;
const timingBrowser = String.raw`
;(() => {
    const views = new Map();
    const ids = ['A','B','C','D'];
    for (const id of ids) {
        const card = document.querySelector('.deck[data-deck="' + id + '"]');
        const info = card?.querySelector('.s3-live-deck-info');
        const trigger = card?.querySelector('.s3-live-info-button');
        if (!info || !trigger || info.querySelector('.s3-live-timing-diagnostic')) continue;
        const text = document.createElement('p');
        text.className = 's3-live-timing-diagnostic';
        info.append(text);
        views.set(id, {text, trigger, name: 'Deck ' + id + ' information'});
    }
    if (views.size === 0) return;
    const unavailable = 'Stored timing: unavailable';
    const disclaimer = 'Diagnostic only — live alignment not authorized.';
    const reasons = new Map([
        ['LIVE_CLOCK_OR_LOAD_UNCONFIRMED', 'Live clock or track load is not confirmed.'],
        ['LIVE_DECK_UNCONFIRMED', 'Live track load is not confirmed.'],
        ['LIVE_DECK_CHANGED', 'Track load changed.'],
        ['NO_PREPARED_EVIDENCE', 'Waiting for timing comparison.'],
        ['TIMING_INVENTORY_UNAVAILABLE', 'Associated timing inventory is unavailable.'],
        ['ASSOCIATION_UNASSOCIATED', 'No confirmed local library association.'],
        ['ASSOCIATION_HANDLE_MISMATCH', 'Library association no longer matches.'],
        ['REMOTE_TIMING_UNAVAILABLE', 'Remote track timing is unavailable.'],
        ['ASSOCIATED_LOCAL_TIMING_UNAVAILABLE', 'Associated local track timing is unavailable.'],
        ['TRACK_IDENTITY_MISMATCH', 'Exact track identity differs.'],
        ['TRACK_ORIGIN_OR_METADATA_MISMATCH', 'Track origin or metadata differs.'],
        ['SAMPLE_TIMING_MISMATCH', 'Stored sample timing differs.'],
        ['LIVE_SAMPLE_RATE_MISMATCH', 'Live and stored sample rates differ.'],
        ['BEAT_GRID_MISMATCH', 'Stored beatgrids differ.'],
        ['EVIDENCE_RETIRED', 'Library evidence was retired.']
    ]);
    const pending = new Set(['LIVE_CLOCK_OR_LOAD_UNCONFIRMED','LIVE_DECK_UNCONFIRMED',
        'NO_PREPARED_EVIDENCE','TIMING_INVENTORY_UNAVAILABLE','REMOTE_TIMING_UNAVAILABLE',
        'ASSOCIATED_LOCAL_TIMING_UNAVAILABLE']);
    function write(view, summary, details) {
        const value = [summary, ...details, disclaimer].join('\n');
        if (view.text.textContent !== value) view.text.textContent = value;
        const tooltip = view.name + ' — ' + summary + ' (diagnostic only)';
        if (view.trigger.title !== tooltip) view.trigger.title = tooltip;
    }
    function clear(message) {
        for (const view of views.values()) write(view, unavailable, [message]);
    }
    function render(view, deck) {
        if (!deck || deck.clockStatus !== 'fresh' || typeof deck.trackKey !== 'string' ||
            !deck.trackKey.length || !Number.isFinite(deck.positionSeconds) || deck.positionSeconds < 0 ||
            !Number.isFinite(deck.ageMs) || deck.ageMs < 0 || deck.ageMs > 250) {
            write(view, unavailable, ['Waiting for a fresh loaded deck.']); return;
        }
        const e = deck.timingEvidence;
        if (!e || typeof e !== 'object' || Array.isArray(e) || e.timingAuthorized !== false) {
            write(view, unavailable, ['No current associated timing evidence.']); return;
        }
        if (e.status === 'refused' && typeof e.reason === 'string' &&
            e.sampleRate === null && e.durationSeconds === null && e.cuePositionsEqual === null && e.loopPositionsEqual === null) {
            write(view, pending.has(e.reason) ? unavailable : 'Stored timing: refused',
                [reasons.get(e.reason) || 'Associated timing comparison did not qualify.']); return;
        }
        if (e.status !== 'matched' || e.reason !== null || !Number.isInteger(e.sampleRate) ||
            e.sampleRate < 8000 || e.sampleRate > 384000 || !Number.isFinite(e.durationSeconds) ||
            e.durationSeconds <= 0 || typeof e.cuePositionsEqual !== 'boolean' ||
            typeof e.loopPositionsEqual !== 'boolean') {
            write(view, unavailable, ['No valid associated timing evidence.']); return;
        }
        write(view, 'Stored timing: matched', [
            'Remote and associated local stored timing agree.',
            e.sampleRate + ' Hz · ' + e.durationSeconds.toFixed(3) + ' s',
            'Cue positions: ' + (e.cuePositionsEqual ? 'match' : 'differ') +
                ' · Loop positions: ' + (e.loopPositionsEqual ? 'match' : 'differ')
        ]);
    }
    // The existing state event arrives at the normal 10 Hz rate. A single
    // expiry timer clears only our text if HTTP polling fails or stalls.
    let timer = null;
    function invalidate(message) {
        if (timer !== null) clearTimeout(timer);
        timer = null; clear(message);
    }
    function onState(event) {
        if (timer !== null) clearTimeout(timer);
        timer = null;
        const state = event.detail;
        if (document.hidden || !state || state.mode !== 'live' || state.sourceStatus !== 'ready' ||
            !Number.isSafeInteger(state.sessionToken) || state.sessionToken <= 0 ||
            state.displayCatalogStatus !== 'ready' || !Array.isArray(state.decks)) {
            clear('Waiting for current live timing evidence.'); return;
        }
        // No previous deck data is carried forward. Duplicate or absent deck
        // rows are ambiguous, not a reason to keep the preceding match.
        for (const [id, view] of views) {
            const rows = state.decks.filter(d => d && d.deck === id);
            render(view, rows.length === 1 ? rows[0] : null);
        }
        timer = setTimeout(() => invalidate('Dashboard state updates stopped.'), 500);
    }
    // No previous evidence on initial load, page suspension or history restore.
    invalidate('Waiting for current live timing evidence.');
    window.addEventListener('s3-artwork-state', onState);
    window.addEventListener('pagehide', () => invalidate('Dashboard is not active.'));
    document.addEventListener('visibilitychange', () => invalidate('Waiting for fresh dashboard state.'));
})();
`;

/** Append only to the live artwork response, preserving every original byte. */
export function polishS3LiveArtworkBrowser(source: string): string {
    const style = '\n;(() => { const style = document.createElement("style"); style.textContent = ' +
        JSON.stringify(css + startupCss + timingCss) + '; document.head.appendChild(style); })();\n';
    const result = source + '\n' + style + browser + startupBrowser + timingBrowser;
    // Fail before serving invalid browser JavaScript, not on the live tick.
    new Script(result, { filename: 's3-dashboard-artwork.js' });
    return result;
}

// Execute the actual appended diagnostic browser script against a minimal DOM
// and fake timeout. No browser, network, hardware or user database required.
function timingSelfTest(): void {
    type Callback = (event: { detail?: unknown }) => void;
    type ElementFixture = { className: string; textContent: string; title: string };
    const ids = ['A', 'B', 'C', 'D'];
    const rows = new Map(ids.map(id => [id, {
        children: [] as ElementFixture[], trigger: { className: '', textContent: 'i', title: '' },
        metadata: 'Original title', pad: 'Original pad', position: 'Original position'
    }]));
    const events = new Map<string, Callback>();
    let pending: (() => void) | null = null, timerId = 0, writes = 0;
    const document = {
        hidden: false,
        querySelector: (selector: string) => {
            const id = /^\.deck\[data-deck="([ABCD])"\]$/.exec(selector)?.[1];
            const row = id ? rows.get(id) : undefined;
            if (!row) return null;
            return {
                querySelector: (name: string) => name === '.s3-live-deck-info' ? {
                    querySelector: (className: string) => row.children.find(c => '.' + c.className === className) ?? null,
                    append: (child: ElementFixture) => row.children.push(child)
                } : name === '.s3-live-info-button' ? row.trigger : null
            };
        },
        createElement: (name: string): ElementFixture => {
            assert.equal(name, 'p');
            let value = '';
            return {
                className: '', title: '', get textContent() { return value; },
                set textContent(text: string) { writes++; value = text; }
            };
        },
        addEventListener: (name: string, callback: Callback) => events.set(name, callback)
    };
    const window = { addEventListener: (name: string, callback: Callback) => events.set(name, callback) };
    const context = {
        document, window,
        setTimeout: (fn: () => void, ms: number) => { assert.equal(ms, 500); pending = fn; return ++timerId; },
        clearTimeout: (id: number) => { assert.equal(id, timerId); pending = null; }
    };
    new Script(timingBrowser).runInNewContext(context);
    const view = (id: string) => rows.get(id)!.children[0].textContent;
    const state = (decks: unknown[], extra: Record<string, unknown> = {}) =>
        events.get('s3-artwork-state')!({
            detail: {
                mode: 'live', sourceStatus: 'ready',
                displayCatalogStatus: 'ready', sessionToken: 7, decks, ...extra
            }
        });
    const evidence = {
        status: 'matched', reason: null as string | null, sampleRate: 48000,
        durationSeconds: 100, cuePositionsEqual: true, loopPositionsEqual: false, timingAuthorized: false
    };
    const refused = (reason: string) => ({
        status: 'refused', reason, sampleRate: null as number | null,
        durationSeconds: null as number | null, cuePositionsEqual: null as boolean | null,
        loopPositionsEqual: null as boolean | null, timingAuthorized: false
    });
    const deck = (id: string, e: unknown = evidence, extra: Record<string, unknown> = {}) => ({
        deck: id, trackKey: 'net://fixture/' + id, clockStatus: 'fresh', positionSeconds: 1, ageMs: 20,
        timingEvidence: e, ...extra
    });
    assert.ok(ids.every(id => view(id).includes('unavailable')));
    const mixed = [deck('A'), deck('B', { ...evidence, sampleRate: 44100, cuePositionsEqual: false, loopPositionsEqual: true }),
    deck('C', refused('BEAT_GRID_MISMATCH')), deck('D', refused('NO_PREPARED_EVIDENCE'))];
    state(mixed);
    assert.match(view('A'), /matched[\s\S]*48000 Hz[\s\S]*Cue positions: match · Loop positions: differ/);
    assert.match(view('B'), /matched[\s\S]*44100 Hz[\s\S]*Cue positions: differ · Loop positions: match/);
    assert.match(view('C'), /refused[\s\S]*beatgrids differ/); assert.match(view('D'), /unavailable[\s\S]*Waiting for timing comparison/);
    assert.ok(ids.every(id => view(id).includes('live alignment not authorized')));
    assert.match(rows.get('A')!.trigger.title, /matched \(diagnostic only\)/);
    const previousWrites = writes; state(mixed); assert.equal(writes, previousWrites);
    assert.ok([...rows.values()].every(r => r.children.length === 1 && r.metadata === 'Original title' && r.pad === 'Original pad' && r.position === 'Original position'));
    console.log('F10C4C4D2 four independent deck diagnostics, pad agreement and unchanged display writers: PASS');
    state([deck('A', { ...evidence, timingAuthorized: true }), deck('B', { ...evidence, sampleRate: NaN }),
    deck('C', refused('<img src=x onerror=alert(1)>')), deck('D', null)]);
    assert.match(view('A'), /unavailable/); assert.match(view('B'), /unavailable/);
    assert.match(view('C'), /refused/); assert.ok(!view('C').includes('<img')); assert.match(view('D'), /unavailable/);
    state([deck('A'), deck('A'), deck('B', evidence, { clockStatus: 'stale' }), deck('C', evidence, { ageMs: 251 })]);
    assert.ok(ids.every(id => view(id).includes('unavailable')));
    for (const extra of [{ mode: 'replay' }, { mode: 'synthetic' }, { sourceStatus: 'disconnected' }, { displayCatalogStatus: 'loading' }, { sessionToken: 0 }]) {
        state(mixed); state(mixed, extra); assert.ok(ids.every(id => view(id).includes('unavailable')));
    }
    state(mixed); state([deck('B')], { sessionToken: 8 }); assert.ok(view('B').includes('matched') && ['A', 'C', 'D'].every(id => view(id).includes('unavailable')));
    console.log('F10C4C4D2 stale, missing, duplicate, malformed and non-live evidence refusal: PASS');
    state(mixed);
    const fire = pending as (() => void) | null; assert.ok(fire); fire();
    assert.ok(ids.every(id => view(id).includes('Dashboard state updates stopped.'))); assert.equal(pending, null);
    state(mixed); document.hidden = true; events.get('visibilitychange')!({}); state(mixed);
    assert.ok(ids.every(id => view(id).includes('unavailable'))); assert.equal(pending, null);
    document.hidden = false; events.get('visibilitychange')!({}); state(mixed);
    assert.match(view('A'), /matched/); events.get('pagehide')!({}); assert.ok(ids.every(id => view(id).includes('unavailable')));
    const original = '/* original browser */';
    const assembled = polishS3LiveArtworkBrowser(original);
    assert.ok(assembled.startsWith(original + '\n') && assembled.includes(timingBrowser));
    console.log('F10C4C4D2 state expiry, page visibility and append-only browser wiring: PASS');
    console.log('S3-F10C4C4D2 associated timing presentation: PASS (hardware NONE)');
}
if (require.main === module) {
    try { timingSelfTest(); } catch (error) { console.error(error); process.exitCode = 1; }
}
