
"use strict";

let fetching = false;

const PAD_SLOT_COLORS = [
    "#facc15", // 1 Yellow
    "#fb923c", // 2 Orange
    "#a855f7", // 3 Purple
    "#ef4444", // 4 Red
    "#a3e635", // 5 Lime Green
    "#22c55e", // 6 Green
    "#38bdf8", // 7 Light Blue
    "#3b82f6"  // 8 Blue
];

const PAD_UNASSIGNED_COLOR = "#6b7280";

const padViews = new Map();
const faderViews = new Map();

/**
 * @param {number | null | undefined} seconds
 * @returns {string}
 */
function formatPosition(seconds) {
    if (
        typeof seconds !== "number" ||
        !Number.isFinite(seconds)
    ) {
        return "--:--.---";
    }

    const minutes = Math.floor(seconds / 60);

    const remaining = (seconds % 60)
        .toFixed(3)
        .padStart(6, "0");

    return `${minutes}:${remaining}`;
}

/**
 * @param {number | null | undefined} value
 * @param {number} decimals
 * @returns {string}
 */
function formatNumber(value, decimals) {
    if (
        typeof value !== "number" ||
        !Number.isFinite(value)
    ) {
        return "—";
    }

    return value.toFixed(decimals);
}

/**
 * @param {string} id
 * @param {string} value
 * @returns {void}
 */
function setTextById(id, value) {
    const element = document.getElementById(id);

    if (element !== null) {
        element.textContent = value;
    }
}

/**
 * @param {Element} card
 * @param {string} name
 * @param {string} value
 * @returns {void}
 */
function setDeckText(card, name, value) {
    const element = card.querySelector(
        `[data-field="${name}"]`
    );

    if (element !== null) {
        element.textContent = value;
    }
}

/**
 * @param {Element} card
 * @param {string} value
 * @returns {void}
 */
function setDeckStatus(card, value) {
    const element = card.querySelector(
        '[data-field="status"]'
    );

    if (element === null) {
        return;
    }

    element.textContent = value;

    element.setAttribute(
        "data-status",
        value
    );
}

/**
 * @param {any} view
 * @returns {void}
 */
function renderCompactPadBank(view) {
    const deck = view.latestDeck;

    let identityChanged = false;

    // A source-session change invalidates
    // the previous bank and event history.
    if (
        view.sessionToken !==
        view.latestSessionToken
    ) {
        view.sessionToken =
            view.latestSessionToken;

        view.trackKey = null;
        view.bank = "cue";
        view.lastEventId = null;

        identityChanged = true;
    }

    // A track change also resets the
    // previously selected bank.
    if (
        deck !== null &&
        deck.trackKey !== view.trackKey
    ) {
        view.trackKey = deck.trackKey;
        view.bank = "cue";
        view.lastEventId = null;

        identityChanged = true;
    }

    // On initial synchronization, restore
    // LOOP if a saved loop is already active.
    //
    // This runs only after a session or
    // track change. Normal polling must
    // never override a manual selection.
    if (
        identityChanged &&
        deck !== null &&
        deck.clockStatus === "fresh" &&
        Array.isArray(deck.padBanks?.loop)
    ) {
        const activeSavedLoop =
            deck.padBanks.loop.some(
                pad =>
                    pad.saved === true &&
                    pad.activeLoopMatch === true
            );

        if (activeSavedLoop) {
            view.bank = "loop";
        }
    }

    // Process only new, uniquely identified
    // events. Repeated API responses must
    // not repeatedly change the bank.
    const event =
        deck !== null
            ? deck.padEvent
            : null;

    if (
        event !== null &&
        event !== undefined &&
        typeof event.id === "string" &&
        event.id !== view.lastEventId &&
        (
            event.bank === "cue" ||
            event.bank === "loop"
        )
    ) {
        view.lastEventId = event.id;
        view.bank = event.bank;
    }

    const bankStatus = view.bank === "cue"
        ? deck?.padBanks?.cueStatus
        : deck?.padBanks?.loopStatus;

    view.heading.textContent =
        `${view.bank.toUpperCase()} PADS` +
        (bankStatus === "missing" || bankStatus === "refused"
            ? " — UNAVAILABLE"
            : "");

    for (const item of view.buttons) {
        item.button.setAttribute(
            "aria-pressed",
            item.bank === view.bank
                ? "true"
                : "false"
        );
    }

    const entries =
        deck !== null &&
            deck.padBanks !== null &&
            deck.padBanks !== undefined
            ? deck.padBanks[view.bank]
            : null;

    for (
        let i = 0;
        i < view.cells.length;
        i++
    ) {
        const item = view.cells[i];

        const pad = Array.isArray(entries)
            ? entries.find(
                value => value.slot === i + 1
            )
            : null;

        const saved =
            pad !== null &&
            pad !== undefined &&
            pad.saved === true;

        const liveColor = deck?.padBanks?.timeline &&
            typeof pad?.colorHex === "string" &&
            /^#[0-9a-f]{6}$/i.test(pad.colorHex)
            ? pad.colorHex
            : null;

        const color = saved
            ? (liveColor ?? PAD_SLOT_COLORS[i])
            : PAD_UNASSIGNED_COLOR;

        item.cell.style.setProperty(
            "--pad-color",
            color
        );

        item.cell.setAttribute(
            "data-saved",
            String(saved)
        );

        item.cell.setAttribute(
            "data-overlap",
            String(
                saved &&
                pad.playheadOverlap === true
            )
        );

        item.cell.setAttribute(
            "data-trigger",
            String(
                saved &&
                pad.probableCueTrigger === true
            )
        );

        item.cell.setAttribute(
            "data-active",
            String(
                saved &&
                pad.activeLoopMatch === true
            )
        );

        item.label.textContent =
            saved
                ? pad.label ?? ""
                : "—";
    }
}

/**
 * @returns {void}
 */
function initializeCompactPadBanks() {
    for (
        const card of
        document.querySelectorAll(".deck")
    ) {
        const section =
            document.createElement("section");

        section.className = "pad-section";

        const toolbar =
            document.createElement("div");

        toolbar.className = "pad-toolbar";

        const heading =
            document.createElement("span");

        heading.className = "pad-heading";

        const tabs =
            document.createElement("div");

        tabs.className = "pad-tabs";

        const grid =
            document.createElement("div");

        grid.className = "pad-grid";

        const view = {
            bank: "cue",
            trackKey: null,
            sessionToken: null,
            latestSessionToken: null,
            lastEventId: null,
            latestDeck: null,
            heading,
            buttons: [],
            cells: []
        };

        for (const bank of ["cue", "loop"]) {
            const button =
                document.createElement("button");

            button.type = "button";
            button.className = "pad-tab";
            button.textContent =
                bank.toUpperCase();

            button.addEventListener(
                "click",
                () => {
                    view.bank = bank;

                    renderCompactPadBank(view);
                }
            );

            tabs.appendChild(button);

            view.buttons.push({
                bank,
                button
            });
        }

        for (
            let slot = 1;
            slot <= 8;
            slot++
        ) {
            const cell =
                document.createElement("div");

            cell.className = "pad-cell";

            const number =
                document.createElement("span");

            number.className = "pad-slot";
            number.textContent =
                String(slot);

            const label =
                document.createElement("span");

            label.className = "pad-label";
            label.textContent = "—";

            cell.appendChild(number);
            cell.appendChild(label);
            grid.appendChild(cell);

            view.cells.push({
                cell,
                label
            });
        }

        toolbar.appendChild(heading);
        toolbar.appendChild(tabs);

        section.appendChild(toolbar);
        section.appendChild(grid);

        card.appendChild(section);

        const deckName =
            card.getAttribute("data-deck");

        if (deckName !== null) {
            padViews.set(deckName, view);
        }

        renderCompactPadBank(view);
    }
}

/**
 * Create one read-only fader rail per deck.
 *
 * @returns {void}
 */
function initializeFaderRails() {
    for (
        const card of
        document.querySelectorAll(".deck")
    ) {
        const deckName =
            card.getAttribute("data-deck");

        if (deckName === null) {
            continue;
        }

        const rail =
            document.createElement("aside");

        rail.className = "fader-rail";
        rail.setAttribute(
            "data-available",
            "false"
        );

        const heading =
            document.createElement("span");

        heading.className = "fader-heading";
        heading.textContent = "FADER";

        const track =
            document.createElement("div");

        track.className = "fader-track";

        track.setAttribute("role", "meter");
        track.setAttribute(
            "aria-label",
            `Deck ${deckName} channel fader`
        );
        track.setAttribute("aria-valuemin", "0");
        track.setAttribute("aria-valuemax", "100");
        track.setAttribute(
            "aria-valuetext",
            "Unavailable"
        );

        const fill =
            document.createElement("div");

        fill.className = "fader-fill";

        const thumb =
            document.createElement("div");

        thumb.className = "fader-thumb";

        // Read-only visual indicator.
        track.appendChild(fill);
        track.appendChild(thumb);

        const value =
            document.createElement("span");

        value.className = "fader-value";
        value.textContent = "—";

        rail.appendChild(heading);
        rail.appendChild(track);
        rail.appendChild(value);

        card.appendChild(rail);

        faderViews.set(deckName, {
            rail,
            track,
            fill,
            thumb,
            value
        });
    }
}

/**
 * @param {any} view
 * @param {number | null | undefined} position
 * @returns {void}
 */
function renderFaderRail(view, position) {
    const available =
        typeof position === "number" &&
        Number.isFinite(position) &&
        position >= 0 &&
        position <= 1;

    view.rail.setAttribute(
        "data-available",
        String(available)
    );

    if (!available) {
        view.thumb.style.bottom = "50%";
        view.fill.style.height = "0%";
        view.value.textContent = "—";

        view.track.removeAttribute(
            "aria-valuenow"
        );

        view.track.setAttribute(
            "aria-valuetext",
            "Unavailable"
        );

        return;
    }

    const percent = position * 100;

    view.thumb.style.bottom =
        `${percent}%`;

    view.fill.style.height =
        `${percent}%`;

    view.value.textContent =
        `${Math.round(percent)}%`;

    view.track.setAttribute(
        "aria-valuenow",
        String(Math.round(percent))
    );

    view.track.setAttribute(
        "aria-valuetext",
        `${Math.round(percent)} percent`
    );
}

/**
 * Initialize the shared crossfader display.
 *
 * It is a read-only meter, not an input
 * control or a hardware command.
 *
 * @returns {{track: Element, thumb: Element, value: Element} | null}
 */
function initializeCrossfader() {
    const track = document.querySelector(
        ".crossfader-track"
    );

    const thumb = document.querySelector(
        ".crossfader-thumb"
    );

    const value = document.querySelector(
        ".crossfader-value"
    );

    if (
        track === null ||
        thumb === null ||
        value === null
    ) {
        return null;
    }

    track.setAttribute("role", "meter");
    track.setAttribute("aria-valuemin", "0");
    track.setAttribute("aria-valuemax", "100");

    return {
        track,
        thumb,
        value
    };
}

/**
 * Display a verified shared crossfader
 * position from the dashboard API.
 *
 * 0   = left / A
 * 0.5 = center
 * 1   = right / B
 *
 * Unavailable data returns the handle
 * to its dimmed neutral center position.
 *
 * @param {{track: Element, thumb: Element, value: Element} | null} view
 * @param {number | null | undefined} position
 * @returns {void}
 */
function renderCrossfader(view, position) {
    if (view === null) {
        return;
    }

    const available =
        typeof position === "number" &&
        Number.isFinite(position) &&
        position >= 0 &&
        position <= 1;

    if (!available) {
        view.thumb.style.left = "50%";
        view.thumb.classList.add(
            "is-unavailable"
        );

        view.value.textContent =
            "Position unavailable";

        view.track.setAttribute(
            "aria-label",
            "Crossfader position unavailable"
        );

        view.track.removeAttribute(
            "aria-valuenow"
        );

        view.track.setAttribute(
            "aria-valuetext",
            "Unavailable"
        );

        return;
    }

    const percent = position * 100;
    const rounded = Math.round(percent);

    view.thumb.style.left =
        `${percent}%`;

    view.thumb.classList.remove(
        "is-unavailable"
    );

    view.value.textContent =
        `${rounded}%`;

    view.track.setAttribute(
        "aria-label",
        "Crossfader position"
    );

    view.track.setAttribute(
        "aria-valuenow",
        String(rounded)
    );

    view.track.setAttribute(
        "aria-valuetext",
        `${rounded} percent toward B`
    );
}

const crossfaderView =
    initializeCrossfader();

async function refresh() {
    if (fetching) {
        return;
    }

    fetching = true;

    try {
        const response = await fetch(
            "/api/state",
            { cache: "no-store" }
        );

        if (!response.ok) {
            throw new Error(
                `HTTP ${response.status}`
            );
        }

        const state = await response.json();

        setTextById(
            "source",
            String(
                state.mode ?? "None"
            ).toUpperCase()
        );

        setTextById(
            "source-status",
            `${state.sourceStatus} · ` +
            `session ${state.sessionToken}`
        );

        setTextById(
            "connection",
            "Connected to local dashboard server"
        );

        // A crossfader reading is valid only
        // while its source is ready.
        renderCrossfader(
            crossfaderView,
            state.sourceStatus === "ready"
                ? state.crossfaderPosition
                : null
        );

        for (const deck of state.decks) {
            const card = document.querySelector(
                `[data-deck="${deck.deck}"]`
            );

            if (card === null) {
                continue;
            }

            setDeckStatus(
                card,
                deck.clockStatus
            );

            setDeckText(
                card,
                "position",
                formatPosition(
                    deck.positionSeconds
                )
            );

            setDeckText(
                card,
                "age",
                deck.ageMs === null
                    ? "—"
                    : `${formatNumber(
                        deck.ageMs,
                        1
                    )} ms`
            );

            setDeckText(
                card,
                "bpm",
                formatNumber(
                    deck.bpm,
                    2
                )
            );

            setDeckText(
                card,
                "beat",
                formatNumber(
                    deck.beat,
                    2
                )
            );

            setDeckText(
                card,
                "track",
                deck.trackKey ??
                "No track available"
            );

            const padView =
                padViews.get(deck.deck);

            if (padView !== undefined) {
                padView.latestDeck = deck;
                padView.latestSessionToken =
                    state.sessionToken;

                renderCompactPadBank(
                    padView
                );
            }

            const faderView =
                faderViews.get(deck.deck);

            if (faderView !== undefined) {
                renderFaderRail(
                    faderView,
                    deck.faderPosition
                );
            }
        }
    } catch (error) {
        setTextById(
            "connection",
            "Dashboard connection unavailable"
        );

        // Do not retain old mixer positions
        // when the server connection fails.
        for (const view of faderViews.values()) {
            renderFaderRail(view, null);
        }

        renderCrossfader(
            crossfaderView,
            null
        );
    } finally {
        fetching = false;
    }
}

// Create browser elements before
// requesting the first dashboard state.
initializeCompactPadBanks();
initializeFaderRails();

renderCrossfader(
    crossfaderView,
    null
);

void refresh();

setInterval(() => {
    void refresh();
}, 100);
