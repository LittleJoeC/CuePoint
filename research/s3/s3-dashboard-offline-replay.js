
"use strict";

// Stage S3-F9C5A3B2B2: offline recording controls and local-backup preview.
// JSONL remains authoritative for track identity and telemetry. Optional K:
// artwork and saved markers are LOCAL_BACKUP_ONLY, not historical SD proof.
// No hardware, audio, source-position conversion, or pad-event inference.
(() => {
    const toolbar = document.getElementById("s3-offline-toolbar");
    if (!toolbar) return;

    const DECKS = ["A", "B", "C", "D"];
    const ARTWORK_URL = /^\/api\/replay\/artwork\/[A-Za-z0-9_-]{27}\.jpg$/;
    const COLOR = /^#[0-9a-f]{6}$/i;

    const style = document.createElement("style");
    style.textContent = `
        .offline-recorded-media {
            display:flex; align-items:center; gap:13px; min-width:0;
            border-top:1px solid #2a364a; padding-top:10px; margin-top:11px;
        }
        .offline-recorded-cover {
            display:grid; place-items:center; overflow:hidden;
            flex:0 0 68px; width:68px; height:68px;
            border:1px solid #344359; border-radius:8px;
            background:#202b3c; color:#7594ba; font-size:30px;
        }
        .offline-recorded-cover img { width:100%; height:100%; object-fit:cover; }
        .offline-recorded-info { min-width:0; flex:1; }
        .offline-recorded-label {
            font-size:10px; color:#89a9d0; letter-spacing:1px;
            text-transform:uppercase;
        }
        .offline-recorded-title {
            font-size:17px; font-weight:680; color:#f4f7fd;
            margin-top:3px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
        }
        .offline-recorded-artist, .offline-recorded-album {
            font-size:13px; color:#b4c4da; margin-top:2px;
            overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
        }
        .offline-recorded-album { font-size:10px; color:#9eacc1; }
        .offline-recorded-evidence {
            color:#8097b5; font-size:10px; margin-top:3px; overflow-wrap:anywhere;
        }
        .offline-recorded-samples {
            color:#9dafc4; font-size:11px; margin-top:6px; overflow-wrap:anywhere;
        }
        .offline-saved-timeline {
            border-top:1px solid #2a364a; padding-top:8px; margin-top:9px;
            min-width:0;
        }
        .offline-saved-timeline[hidden] { display:none !important; }
        .offline-timeline-heading {
            display:flex; justify-content:space-between; gap:8px;
            font-size:10px; color:#a9b9d0; font-weight:600;
        }
        .offline-timeline-heading span:last-child {
            color:#899cb5; font-weight:400;
        }
        .offline-timeline-bar {
            position:relative; margin-top:5px; height:25px; overflow:hidden;
            border:1px solid #344359; border-radius:5px; background:#080e17;
        }
        .offline-timeline-bar::after {
            content:""; position:absolute; top:13px; left:0; right:0;
            border-top:1px solid #26374e; pointer-events:none;
        }
        .offline-timeline-marker {
            position:absolute; border:0; padding:0; cursor:pointer;
            background:var(--marker-color, #9cacc1); z-index:1;
        }
        .offline-timeline-marker[data-bank="cue"] {
            width:3px; height:9px; top:15px; transform:translateX(-50%);
        }
        .offline-timeline-marker[data-bank="loop"] {
            height:8px; top:3px; border-radius:2px; opacity:.7;
        }
        .offline-timeline-marker:hover,
        .offline-timeline-marker:focus-visible {
            opacity:1; outline:1px solid #f5fbff; z-index:3;
        }
        .offline-timeline-scale {
            display:flex; justify-content:space-between; gap:8px;
            margin-top:3px; font-size:10px; color:#8193ad;
        }
        .offline-timeline-detail {
            min-height:13px; margin-top:4px;
            font-size:10px; color:#8ba4c2; overflow-wrap:anywhere;
        }
        @media(min-width:761px) {
            .offline-recorded-cover {
                flex-basis:58px; width:58px; height:58px;
            }
            .offline-recorded-title { font-size:15px; }
        }
    `;

    // Offline-only layout corrections.
    // Keep recorded identities in state while hiding the redundant
    // diagnostic panel. Source time remains unavailable until the
    // historical source sample rate has been validated.
    style.textContent += `
        .deck .track {
            display: none;
        }

        .deck [data-field="position"] {
            display: none;
        }

        .deck .position-label {
            font-size: 10px;
            letter-spacing: 0.7px;
            margin-bottom: 5px;
            color: #94a9c4;
        }

        .deck .metrics {
            padding-top: 6px;
        }

        @media (min-width: 761px) and (min-height: 900px) {
            .shell {
                height: 100dvh;
                min-height: 0;
                grid-template-rows: auto auto minmax(0, 1fr) auto;
            }

            .grid {
                min-height: 0;
                grid-template-rows: repeat(2, minmax(0, 1fr));
            }

            .deck {
                min-height: 0;
                padding-top: 9px;
                padding-bottom: 8px;
            }

            .offline-recorded-media {
                margin-top: 7px;
                padding-top: 7px;
            }

            .offline-saved-timeline {
                margin-top: 6px;
                padding-top: 6px;
            }
        }
    `;

    document.head.appendChild(style);

    // The raw sample offsets are already shown beneath each track.
    // Do not substitute local-backup sample rates for recorded proof.
    for (const label of document.querySelectorAll(
        ".deck .position-label"
    )) {
        label.textContent =
            "SOURCE TIME UNVERIFIED · RAW SAMPLES SHOWN BELOW";
    }


    const select = document.createElement("select");
    select.setAttribute("aria-label", "Local StageS3 recording");
    select.style.maxWidth = "min(330px, 68vw)";

    const button = document.createElement("button");
    button.textContent = "Load recording";

    const slider = document.createElement("input");
    slider.type = "range";
    slider.min = "0";
    slider.max = "1";
    slider.step = "0.01";
    slider.value = "0";
    slider.disabled = true;
    slider.setAttribute("aria-label", "Replay position");

    const time = document.createElement("span");
    time.className = "offline-caption offline-playback-time";
    time.textContent = "00:00:00 / 00:00:00";

    const message = document.createElement("span");
    message.className = "offline-caption";
    message.setAttribute("role", "status");
    message.textContent = "Choose a recording from the local Recordings folder";

    toolbar.append(select, button, slider, time, message);

    function formatTime(seconds) {
        const s = Math.max(0, Math.floor(Number(seconds) || 0));
        return `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
    }

    function preciseTime(seconds) {
        if (typeof seconds !== "number" ||
            !Number.isFinite(seconds) || seconds < 0) return "—";
        const minutes = Math.floor(seconds / 60);
        return `${minutes}:${(seconds % 60).toFixed(3).padStart(6, "0")}`;
    }

    async function getJson(url) {
        const response = await fetch(url, { cache: "no-store" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
    }

    async function command(url, body) {
        const response = await fetch(url, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "X-S3-Replay-Control": "1"
            },
            body: JSON.stringify(body),
            cache: "no-store"
        });
        if (!response.ok) {
            throw new Error((await response.text()).slice(0, 250));
        }
        return response.json();
    }

    function recordedPanel(id) {
        const card = document.querySelector(`[data-deck="${id}"]`);
        if (!card) return null;

        let panel = card.querySelector(".offline-recorded-media");
        if (panel) return panel;

        panel = document.createElement("section");
        panel.className = "offline-recorded-media";
        panel.setAttribute(
            "aria-label", "Recorded track and local-backup preview"
        );

        const cover = document.createElement("div");
        cover.className = "offline-recorded-cover";
        cover.textContent = "♫";
        cover.title = "Artwork unavailable";

        const info = document.createElement("div");
        info.className = "offline-recorded-info";

        for (const [className, initial] of [
            ["offline-recorded-label", "RECORDED TRACK"],
            ["offline-recorded-title", "No recorded track"],
            ["offline-recorded-artist", "—"],
            ["offline-recorded-album", ""],
            ["offline-recorded-evidence", "Awaiting recording data"],
            ["offline-recorded-samples", ""]
        ]) {
            const el = document.createElement("div");
            el.className = className;
            el.textContent = initial;
            info.append(el);
        }

        panel.append(cover, info);
        card.append(panel);
        return panel;
    }

    function put(panel, className, value) {
        const el = panel?.querySelector(`.${className}`);
        if (el) el.textContent = value;
    }

    function setRecordedMetadata(deck) {
        const panel = recordedPanel(deck.deck);
        if (!panel) return;

        const hasTrack = typeof deck.trackKey === "string" &&
            deck.trackKey.length > 0;

        put(
            panel, "offline-recorded-title",
            hasTrack ? (deck.title || "Title not recorded") : "No recorded track"
        );
        put(
            panel, "offline-recorded-artist",
            hasTrack ? (deck.artist || "Artist not recorded") : "—"
        );
        put(
            panel, "offline-recorded-evidence",
            hasTrack
                ? `Identity: ${deck.trackProvenance || "unknown"} · SD metadata not authenticated`
                : "Track identity unavailable at this timestamp"
        );

        const samples = typeof deck.samplesRaw === "number" &&
            Number.isFinite(deck.samplesRaw)
            ? Math.round(deck.samplesRaw).toLocaleString()
            : "unavailable";

        put(
            panel, "offline-recorded-samples",
            hasTrack
                ? `Raw samples: ${samples} · packet: ${deck.beatStatus || "unavailable"}`
                : "Artwork and saved markers are not included in JSONL"
        );

        const old = panel.closest(".deck")?.querySelector(".offline-deck-meta");
        if (old) old.remove();
    }

    function setArtwork(panel, url) {
        const cover = panel?.querySelector(".offline-recorded-cover");
        if (!cover) return;

        const allowed = typeof url === "string" && ARTWORK_URL.test(url)
            ? url : "";

        if (cover.dataset.artworkUrl === allowed) return;

        cover.dataset.artworkUrl = allowed;
        cover.replaceChildren();

        if (!allowed) {
            cover.textContent = "♫";
            cover.title = "No admissible local-backup artwork";
            return;
        }

        const image = document.createElement("img");
        image.alt = "Provisional local-backup album artwork";
        image.loading = "lazy";
        image.decoding = "async";
        image.onerror = () => {
            if (cover.dataset.artworkUrl !== allowed ||
                !cover.contains(image)) return;

            cover.dataset.artworkUrl = "";
            cover.replaceChildren();
            cover.textContent = "♫";
            cover.title = "Local-backup artwork could not be loaded";
        };

        cover.title =
            "Local-backup artwork preview; not historically SD-authenticated";
        image.src = allowed;
        cover.append(image);
    }

    function timelinePanel(id) {
        const card = document.querySelector(`[data-deck="${id}"]`);
        if (!card) return null;

        let panel = card.querySelector(".offline-saved-timeline");
        if (panel) return panel;

        panel = document.createElement("section");
        panel.className = "offline-saved-timeline";
        panel.hidden = true;
        panel.setAttribute(
            "aria-label", "Provisional saved cue and loop timeline"
        );

        const head = document.createElement("div");
        head.className = "offline-timeline-heading";

        const label = document.createElement("span");
        label.textContent = "SAVED CUES / LOOPS · LOCAL BACKUP";

        const summary = document.createElement("span");
        summary.className = "offline-timeline-summary";
        head.append(label, summary);

        const bar = document.createElement("div");
        bar.className = "offline-timeline-bar";

        const scale = document.createElement("div");
        scale.className = "offline-timeline-scale";

        const start = document.createElement("span");
        start.textContent = "0:00";

        const end = document.createElement("span");
        end.className = "offline-timeline-end";
        scale.append(start, end);

        const detail = document.createElement("div");
        detail.className = "offline-timeline-detail";

        panel.append(head, bar, scale, detail);
        card.append(panel);
        return panel;
    }

    function markersValid(values, duration, isLoop) {
        if (!Array.isArray(values) || values.length > 8) return false;

        const seen = new Set();

        for (const marker of values) {
            if (!marker ||
                !Number.isInteger(marker.slot) ||
                marker.slot < 1 || marker.slot > 8 ||
                seen.has(marker.slot) ||
                !Number.isFinite(marker.startSeconds) ||
                marker.startSeconds < 0 ||
                marker.startSeconds > duration ||
                (isLoop
                    ? !Number.isFinite(marker.endSeconds) ||
                    marker.endSeconds <= marker.startSeconds ||
                    marker.endSeconds > duration
                    : marker.endSeconds !== null) ||
                (marker.label !== null &&
                    typeof marker.label !== "string") ||
                (marker.colorHex !== null &&
                    (typeof marker.colorHex !== "string" ||
                        !COLOR.test(marker.colorHex)))) {
                return false;
            }
            seen.add(marker.slot);
        }

        return true;
    }

    function showTimeline(id, metadata) {
        const panel = timelinePanel(id);
        if (!panel) return;

        const timeline = metadata?.padBanks?.timeline;
        const duration = timeline?.durationSeconds;

        if (!metadata ||
            !Number.isFinite(duration) || duration <= 0 ||
            !markersValid(timeline.cues, duration, false) ||
            !markersValid(timeline.loops, duration, true)) {
            panel.hidden = true;
            panel.querySelector(".offline-timeline-bar").replaceChildren();
            return;
        }

        const bar = panel.querySelector(".offline-timeline-bar");
        bar.replaceChildren();

        function add(marker, bank) {
            const button = document.createElement("button");
            button.type = "button";
            button.className = "offline-timeline-marker";
            button.dataset.bank = bank;

            button.style.setProperty(
                "--marker-color",
                typeof marker.colorHex === "string" &&
                    COLOR.test(marker.colorHex)
                    ? marker.colorHex : "#90a9c4"
            );

            button.style.left =
                `${100 * marker.startSeconds / duration}%`;

            if (bank === "loop") {
                button.style.width =
                    `${Math.max(0.25,
                        100 * (marker.endSeconds - marker.startSeconds) /
                        duration)}%`;
            }

            const label = typeof marker.label === "string" &&
                marker.label.trim()
                ? ` “${marker.label.slice(0, 60)}”` : "";

            const location = bank === "cue"
                ? preciseTime(marker.startSeconds)
                : `${preciseTime(marker.startSeconds)} – ${preciseTime(marker.endSeconds)}`;

            const description =
                `${bank === "cue" ? "C" : "L"}${marker.slot}${label} · ` +
                `${location} · local backup`;

            button.title = description;
            button.setAttribute("aria-label", description);

            button.addEventListener("click", () => {
                panel.querySelector(".offline-timeline-detail").textContent =
                    description;
            });
            button.addEventListener("focus", () => {
                panel.querySelector(".offline-timeline-detail").textContent =
                    description;
            });

            bar.append(button);
        }

        for (const loop of timeline.loops) add(loop, "loop");
        for (const cue of timeline.cues) add(cue, "cue");

        panel.querySelector(".offline-timeline-summary").textContent =
            `${timeline.cues.length} cues · ${timeline.loops.length} loops`;

        panel.querySelector(".offline-timeline-end").textContent =
            preciseTime(duration);

        panel.querySelector(".offline-timeline-detail").textContent =
            "Static local-backup markers · no verified recorded playhead";

        panel.hidden = false;
    }


    // F9C5A4B2B: display-only position from the local backup rate.
    // The shared dashboard still owns the hidden authoritative field.
    style.textContent += `
        .deck .position-label {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            min-width: 0;
        }
        .offline-preview-time {
            font-size: clamp(18px, 2.5vh, 28px);
            font-weight: 680;
            font-variant-numeric: tabular-nums;
            letter-spacing: -0.6px;
            line-height: 1;
            color: #f4f7fd;
            white-space: nowrap;
            flex-shrink: 0;
        }
        .offline-preview-caption {
            text-align: right;
            line-height: 1.2;
        }
        .offline-timeline-playhead {
            position: absolute;
            top: 0;
            bottom: 0;
            width: 2px;
            background: #f4f7fd;
            box-shadow: 0 0 4px #f4f7fd;
            transform: translateX(-50%);
            pointer-events: none;
            z-index: 2;
        }
    `;

    function showSourcePositionPreview(id, deck, local) {
        const card = document.querySelector(`[data-deck="${id}"]`);
        const label = card?.querySelector(".position-label");
        if (!label) return;

        const preview = deck?.sourcePositionPreview;
        const seconds = preview?.estimatedSeconds;
        const rate = preview?.localSampleRateHz;
        const totalMs = Math.round(seconds * 1000);
        const valid = local !== null &&
            deck?.clockStatus === "fresh" &&
            preview?.provenance === "LOCAL_BACKUP_ONLY" &&
            Number.isFinite(seconds) && seconds >= 0 &&
            Number.isSafeInteger(totalMs) &&
            Number.isInteger(rate) && rate >= 8000 && rate <= 384000;

        const value = document.createElement("span");
        value.className = "offline-preview-time";
        value.textContent = valid
            ? `${String(Math.floor(totalMs / 60000)).padStart(2, "0")}:` +
            `${String(Math.floor(totalMs / 1000) % 60).padStart(2, "0")}.` +
            `${String(totalMs % 1000).padStart(3, "0")}`
            : "--:--.---";

        const caption = document.createElement("span");
        caption.className = "offline-preview-caption";
        caption.textContent = valid
            ? `ESTIMATED SOURCE TIME · ${rate.toLocaleString()} Hz · LOCAL BACKUP`
            : "SOURCE TIME UNAVAILABLE";
        label.title = valid
            ? "Recorded samples divided by local-backup sample rate. Not verified historical timing."
            : "No admissible source-time estimate for this packet.";
        label.replaceChildren(value, caption);

        const panel = card.querySelector(".offline-saved-timeline");
        const bar = panel?.querySelector(".offline-timeline-bar");
        bar?.querySelector(".offline-timeline-playhead")?.remove();

        const duration = local?.padBanks?.timeline?.durationSeconds;
        if (!valid || !panel || panel.hidden || !bar ||
            !Number.isFinite(duration) || duration <= 0 || seconds > duration) {
            return;
        }

        const playhead = document.createElement("span");
        playhead.className = "offline-timeline-playhead";
        playhead.setAttribute("aria-hidden", "true");
        playhead.style.left =
            `clamp(1px, ${100 * seconds / duration}%, calc(100% - 1px))`;
        bar.append(playhead);

        panel.querySelector(".offline-timeline-detail").textContent =
            `Estimated playhead: ${value.textContent} · local backup only`;
    }

    function showLocalState(state) {
        const decks = new Map(
            Array.isArray(state?.decks)
                ? state.decks
                    .filter(deck => deck && DECKS.includes(deck.deck))
                    .map(deck => [deck.deck, deck])
                : []
        );

        for (const id of DECKS) {
            const deck = decks.get(id);
            const panel = recordedPanel(id);
            if (!panel) continue;

            const local = state?.sourceStatus === "ready" &&
                deck &&
                typeof deck.trackKey === "string" &&
                deck.localMetadata?.provenance === "LOCAL_BACKUP_ONLY" &&
                deck.localMetadata.recordedTrackKey === deck.trackKey
                ? deck.localMetadata : null;

            put(
                panel, "offline-recorded-label",
                local
                    ? "RECORDED TRACK · LOCAL BACKUP PREVIEW"
                    : "RECORDED TRACK"
            );
            put(
                panel, "offline-recorded-album",
                local
                    ? (local.album
                        ? `Local album: ${local.album}`
                        : "Metadata from local backup")
                    : ""
            );

            setArtwork(panel, local?.artworkUrl ?? null);
            showTimeline(id, local);
            showSourcePositionPreview(id, deck, local);
        }
    }



    async function refreshLocalState() {
        try {
            showLocalState(await getJson("/api/state"));
        } catch (error) {
            showLocalState(null);
            message.textContent =
                `Local metadata preview unavailable: ${String(error)}`;
        }
    }

    function updateDetails(status) {
        const snapshot = status?.snapshot;
        slider.disabled = !snapshot;

        if (!snapshot) {
            showLocalState(null);
            return;
        }

        slider.max = String(snapshot.durationSeconds);
        slider.value = String(snapshot.elapsedSeconds);

        time.textContent =
            `${formatTime(snapshot.elapsedSeconds)} / ` +
            `${formatTime(snapshot.durationSeconds)}`;

        message.textContent =
            `${snapshot.processedEvents.toLocaleString()} / ` +
            `${snapshot.totalEvents.toLocaleString()} events · ` +
            `${snapshot.bootstrapAdmission || "No bootstrap admission"}`;

        for (const deck of snapshot.decks) {
            setRecordedMetadata(deck);
        }
    }

    let busy = false;

    async function apply(url, body) {
        if (busy) return;
        busy = true;
        button.disabled = true;
        slider.disabled = true;

        try {
            updateDetails(await command(url, body));
            await refreshLocalState();
        } catch (error) {
            message.textContent =
                `Replay request failed: ${String(error)}`;
        } finally {
            busy = false;
            button.disabled = false;
            if (Number(slider.max) > 0) slider.disabled = false;
        }
    }

    button.addEventListener("click", () => {
        if (select.value) {
            void apply("/api/replay/load", { filename: select.value });
        }
    });

    slider.addEventListener("change", () => {
        if (!slider.disabled) {
            void apply("/api/replay/seek", {
                seconds: Number(slider.value)
            });
        }
    });

    void getJson("/api/replay/recordings").then(data => {
        select.replaceChildren();
        const recordings = Array.isArray(data.recordings)
            ? data.recordings : [];

        for (const item of recordings) {
            const option = document.createElement("option");
            option.value = item.name;
            option.textContent = item.name;
            select.append(option);
        }

        button.disabled = recordings.length === 0;
        if (recordings.length === 0) {
            message.textContent =
                "No StageS3 JSONL recordings in Recordings/";
        }
    }).catch(error => {
        button.disabled = true;
        message.textContent =
            `Cannot list recordings: ${String(error)}`;
    });

    void getJson("/api/replay/status").then(async status => {
        updateDetails(status);
        await refreshLocalState();
    }).catch(() => { });
})();
