"use strict";

// Stage S3-F9B8: read-only display overlay on the existing deck cards.
// Original synthetic dashboard and live browser script are not modified.
// The F9B8 server emits the state event after every existing /api/state read.
// No browser request can control playback or edit Engine DJ metadata.
//
// F9C2C: saved cue/loop timeline is a PREVIEW of SD track-time metadata.
// F9C2D: the visual playhead follows the already-verified live source
// position at dashboard polling cadence. No audio-sync guarantee, beat-grid
// selection, hardware control, or independent timing interpolation.

(() => {
    const views = new Map();

    // Live-only visual addition. The synthetic dashboard does not load this
    // script and retains its existing layout and color behavior.
    const style = document.createElement("style");
    style.textContent = `
        .f9c2c-timeline {
            border-top: 1px solid #2a364a;
            padding-top: 7px;
            margin-top: 7px;
            min-width: 0;
        }
        .f9c2c-timeline[hidden] { display: none !important; }
        .f9c2c-timeline-head {
            display: flex;
            justify-content: space-between;
            align-items: center;
            gap: 8px;
            color: #8495ad;
            font-size: 10px;
            font-weight: 650;
            letter-spacing: .03em;
        }
        .f9c2c-timeline-summary { color: #b4c4da; font-weight: 500; }
        .f9c2c-bar {
            position: relative;
            height: 29px;
            margin-top: 5px;
            border: 1px solid #344359;
            border-radius: 5px;
            background: #080e17;
            overflow: hidden;
        }
        .f9c2c-bar::after {
            content: '';
            position: absolute;
            left: 0; right: 0; top: 15px;
            border-top: 1px solid #28354a;
            pointer-events: none;
        }
        .f9c2c-marker {
            position: absolute;
            display: block;
            padding: 0;
            border: 0;
            background: var(--f9c2c-color, #90a9c4);
            cursor: pointer;
            opacity: .85;
            z-index: 1;
        }
        .f9c2c-marker:hover, .f9c2c-marker:focus-visible {
            opacity: 1;
            outline: 1px solid #edf5ff;
            outline-offset: 1px;
            z-index: 3;
        }
        .f9c2c-marker[data-bank="cue"] {
            top: 17px;
            height: 10px;
            width: 3px;
            transform: translateX(-50%);
            border-radius: 1px;
        }
        .f9c2c-marker[data-bank="loop"] {
            top: 4px;
            height: 9px;
            min-width: 4px;
            border-radius: 3px;
            opacity: .65;
        }
        /* Distinct from saved CUE lines and LOOP ranges. This is the
           latest fresh, predicted source position, NOT a beat-grid marker. */
        .f9c2d-playhead {
            position: absolute;
            top: 0;
            bottom: 0;
            width: 2px;
            transform: translateX(-50%);
            background: #eaf8ff;
            box-shadow: 0 0 5px #5fdbff;
            z-index: 2;
            pointer-events: none;
        }
        .f9c2d-playhead[hidden] { display: none !important; }
        .f9c2d-playhead::before {
            content: '';
            position: absolute;
            top: 0;
            left: 50%;
            width: 7px;
            height: 5px;
            transform: translateX(-50%);
            border-radius: 0 0 3px 3px;
            background: #eaf8ff;
        }
        .f9c2d-scale {
            margin-top: 3px;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 7px;
            min-width: 0;
            color: #758ba5;
            font-size: 10px;
            font-variant-numeric: tabular-nums;
        }
        .f9c2d-scale-now {
            color: #b8eaff;
            font-weight: 600;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .f9c2c-time-detail {
            min-height: 13px;
            margin-top: 4px;
            color: #9fb2cb;
            font-size: 10px;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        @media(max-width:490px) {
            .f9c2c-timeline-head { font-size: 9px; }
        }
    `;
    document.head.appendChild(style);

    function makeTimeline(card) {
        const panel = document.createElement("section");
        panel.className = "f9c2c-timeline";
        panel.hidden = true;
        panel.setAttribute("aria-label", "Verified saved cue and loop positions");

        const header = document.createElement("div");
        header.className = "f9c2c-timeline-head";
        const heading = document.createElement("span");
        heading.textContent = "SAVED CUES / LOOPS";
        const summary = document.createElement("span");
        summary.className = "f9c2c-timeline-summary";
        header.append(heading, summary);

        const bar = document.createElement("div");
        bar.className = "f9c2c-bar";
        bar.setAttribute("aria-label", "Saved track-time marker positions");

        const playhead = document.createElement("div");
        playhead.className = "f9c2d-playhead";
        playhead.setAttribute("aria-hidden", "true");

        const scale = document.createElement("div");
        scale.className = "f9c2d-scale";
        const scaleStart = document.createElement("span");
        const current = document.createElement("span");
        current.className = "f9c2d-scale-now";
        const scaleEnd = document.createElement("span");
        scale.append(scaleStart, current, scaleEnd);

        const detail = document.createElement("div");
        detail.className = "f9c2c-time-detail";
        detail.textContent = "Select a marker for its saved time";
        panel.append(header, bar, scale, detail);
        card.appendChild(panel);
        return {
            panel, summary, bar, detail, playhead, current,
            scaleStart, scaleEnd, key: null
        };
    }

    function makeDeck(deck) {
        const card = document.querySelector(`[data-deck="${deck}"]`);
        if (!card) return null;
        const panel = document.createElement("div");
        panel.className = "f9b8-media";
        const cover = document.createElement("div");
        cover.className = "f9b8-cover";
        cover.textContent = "♫";
        const meta = document.createElement("div");
        meta.className = "f9b8-meta";
        const label = document.createElement("div");
        label.className = "f9b8-label";
        label.textContent = "NOW LOADED";
        const title = document.createElement("div");
        title.className = "f9b8-title";
        title.textContent = "No track available";
        const artist = document.createElement("div");
        artist.className = "f9b8-artist";
        artist.textContent = "—";
        const hint = document.createElement("div");
        hint.className = "f9b8-hint";
        hint.textContent = "Waiting for live metadata";
        meta.append(label, title, artist, hint);
        panel.append(cover, meta);
        card.appendChild(panel);
        return {
            panel, cover, title, artist, hint, imageName: null,
            image: null, generation: 0, timeline: makeTimeline(card)
        };
    }
    for (const deck of ["A", "B", "C", "D"]) {
        const view = makeDeck(deck);
        if (view) views.set(deck, view);
    }
    function basename(value) {
        if (typeof value !== "string") return null;
        const parts = value.replace(/\\/g, "/").split("/");
        const last = parts[parts.length - 1];
        if (!last || last.length > 250) return null;
        return last.replace(/\.[^.]+$/, "") || null;
    }
    function setArtwork(view, url) {
        const next = typeof url === "string" &&
            /^\/api\/artwork\/[A-Za-z0-9_-]{27}\.jpg$/.test(url) ? url : null;
        if (next === view.imageName) return;
        view.imageName = next;
        view.generation++;
        const thisGeneration = view.generation;
        view.cover.replaceChildren();
        view.image = null;
        if (next === null) {
            view.cover.textContent = "♫";
            return;
        }
        const img = document.createElement("img");
        img.alt = "Album artwork";
        img.decoding = "async";
        img.loading = "lazy";
        img.onerror = () => {
            if (view.generation !== thisGeneration) return;
            view.cover.replaceChildren();
            view.cover.textContent = "♫";
        };
        img.src = next;
        view.image = img;
        view.cover.appendChild(img);
    }
    function show(deck, state, catalogStatus) {
        const view = views.get(deck.deck);
        if (!view) return;
        const loaded = state.mode === "live" && state.sourceStatus === "ready" &&
            Number.isSafeInteger(deck.presentationRevision) && deck.presentationRevision > 0 &&
            typeof deck.trackKey === "string" && deck.trackKey.length > 0;
        if (!loaded) {
            view.title.textContent = "No track available";
            view.title.title = "";
            view.artist.textContent = "—";
            view.hint.textContent = "Waiting for confirmed track identity";
            setArtwork(view, null);
            clearTimeline(view.timeline);
            return;
        }
        const display = deck.display || {};
        const verified = display.metadataStatus === "verified_sd_row";
        view.title.textContent = verified ? display.title :
            (basename(deck.trackKey) || "Track name unavailable");
        view.artist.textContent = verified ? display.artist :
            "Artist unavailable";
        view.hint.textContent = verified ?
            (display.album ? `SD metadata · ${display.album}` : "SD display metadata") :
            (catalogStatus === "loading" ? "Loading SD metadata…" :
                catalogStatus === "ready" ? "No exact SD metadata match" :
                    "SD metadata unavailable · filename fallback");
        // The original internal trackKey is still retained by the existing
        // dashboard and can be inspected by hovering over the title.
        view.title.title = deck.trackKey;
        setArtwork(view, verified ? display.artworkUrl : null);
        showTimeline(view.timeline, deck, state);
    }

    function formatTime(seconds) {
        if (typeof seconds !== "number" || !Number.isFinite(seconds) ||
            seconds < 0) return "—";
        const min = Math.floor(seconds / 60);
        return `${min}:${(seconds % 60).toFixed(3).padStart(6, "0")}`;
    }
    function markerColor(value) {
        return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value)
            ? value : "#90a9c4";
    }
    function validMarkers(values, duration, loop) {
        if (!Array.isArray(values) || values.length > 8) return false;
        const slots = new Set();
        for (const value of values) {
            if (!value || !Number.isInteger(value.slot) ||
                value.slot < 1 || value.slot > 8 || slots.has(value.slot) ||
                !Number.isFinite(value.startSeconds) ||
                value.startSeconds < 0 || value.startSeconds > duration ||
                (loop ? !Number.isFinite(value.endSeconds) ||
                    value.endSeconds <= value.startSeconds ||
                    value.endSeconds > duration : value.endSeconds !== null) ||
                (value.label !== null && typeof value.label !== "string")) {
                return false;
            }
            slots.add(value.slot);
        }
        return true;
    }
    function updateSourcePlayhead(timeline, deck, duration) {
        // A static timeline never authorizes timing. Do not freeze an old
        // position or reconstruct the saved markers when the clock is lost.
        const seconds = deck.positionSeconds;
        const available = deck.clockStatus === "fresh" && Number.isFinite(seconds) && seconds >= 0 && seconds <= duration;
        timeline.playhead.hidden = !available;
        timeline.playhead.style.left = available ? `${(100 * seconds / duration).toFixed(5)}%` : "";
        timeline.current.textContent = available ? `SOURCE ${formatTime(seconds)}` : "SOURCE —";
    }
    function clearTimeline(timeline) {
        if (!timeline || (timeline.panel.hidden && timeline.key === null)) return;
        timeline.panel.hidden = true;
        timeline.key = null;
        timeline.playhead.hidden = true;
        timeline.playhead.style.left = "";
        timeline.bar.replaceChildren();
        timeline.detail.textContent = "Select a marker for its saved time";
        timeline.summary.textContent = "";
        timeline.current.textContent = "";
        timeline.scaleStart.textContent = "";
        timeline.scaleEnd.textContent = "";
    }
    function showTimeline(view, deck, state) {
        if (!view) return;
        const timeline = deck.padBanks && deck.padBanks.timeline;
        if (state.sourceStatus !== "ready" ||
            typeof deck.trackKey !== "string" || !timeline ||
            !Number.isFinite(timeline.durationSeconds) ||
            timeline.durationSeconds <= 0 ||
            !validMarkers(timeline.cues, timeline.durationSeconds, false) ||
            !validMarkers(timeline.loops, timeline.durationSeconds, true)) {
            clearTimeline(view);
            return;
        }
        const key = JSON.stringify([
            state.sessionToken, deck.presentationRevision, deck.trackKey, timeline
        ]);
        if (view.key === key) {
            // Reuse marker buttons and preserve selected details across
            // temporary clock loss and reacquisition at the existing poll rate.
            updateSourcePlayhead(view, deck, timeline.durationSeconds);
            return;
        }

        view.bar.replaceChildren();
        const duration = timeline.durationSeconds;
        const add = (marker, bank) => {
            const element = document.createElement("button");
            element.type = "button";
            element.className = "f9c2c-marker";
            element.dataset.bank = bank;
            element.style.setProperty("--f9c2c-color", markerColor(marker.colorHex));
            element.style.left = `${100 * marker.startSeconds / duration}%`;
            if (bank === "loop") {
                element.style.width =
                    `${100 * (marker.endSeconds - marker.startSeconds) / duration}%`;
            }
            const label = typeof marker.label === "string" && marker.label.trim()
                ? ` “${marker.label.slice(0, 60)}”` : "";
            const location = bank === "cue"
                ? `${formatTime(marker.startSeconds)}`
                : `${formatTime(marker.startSeconds)} – ${formatTime(marker.endSeconds)}`;
            const description = `${bank === "cue" ? "C" : "L"}${marker.slot}` +
                `${label} · ${location}`;
            element.title = description;
            element.setAttribute("aria-label", description);
            element.addEventListener("click", () => {
                view.detail.textContent = description;
            });
            element.addEventListener("focus", () => {
                view.detail.textContent = description;
            });
            view.bar.appendChild(element);
        };
        for (const loop of timeline.loops) add(loop, "loop");
        for (const cue of timeline.cues) add(cue, "cue");
        // Append above markers; pointer-events:none preserves marker clicks.
        view.bar.appendChild(view.playhead);
        view.scaleStart.textContent = "0:00";
        view.scaleEnd.textContent = formatTime(duration);
        updateSourcePlayhead(view, deck, duration);
        const cueSummary =
            timeline.cueStatus === "missing" ||
                timeline.cueStatus === "refused"
                ? "Cues unavailable"
                : `${timeline.cues.length} cues`;

        const loopSummary =
            timeline.loopStatus === "missing" ||
                timeline.loopStatus === "refused"
                ? "Loops unavailable"
                : `${timeline.loops.length} loops`;

        view.summary.textContent =
            `${cueSummary} · ${loopSummary} · ${formatTime(duration)}`;
        view.detail.textContent = "Select a marker for its saved time · preview only";
        view.key = key;
        view.panel.hidden = false;
    }

    window.addEventListener("s3-artwork-state", event => {
        const state = event.detail;
        if (!state || !Array.isArray(state.decks)) return;
        const seen = new Set();
        for (const deck of state.decks) {
            if (deck && views.has(deck.deck)) {
                seen.add(deck.deck);
                show(deck, state, state.displayCatalogStatus);
            }
        }
        for (const [id, view] of views) {
            if (seen.has(id)) continue;
            view.title.textContent = "No track available";
            view.title.title = "";
            view.artist.textContent = "—";
            view.hint.textContent = "No deck data";
            setArtwork(view, null);
            clearTimeline(view.timeline);
        }
    });
})();
