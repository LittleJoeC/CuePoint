
"use strict";

// Stage S3-F9C4A2: local, opt-in, read-only telemetry recording controls.
// Layout revision: independent panel beside Active Source.
// This script does not open StageLinQ, control decks, capture audio,
// or write to the SC Live 4.

(() => {
    const sourceBox = document.querySelector("header .source-box");
    if (!sourceBox || !sourceBox.parentElement) return;

    const style = document.createElement("style");

    style.textContent = `
        /* Group the recorder and Active Source in the header. */
        .s3-header-controls {
            display: flex;
            align-items: stretch;
            justify-content: flex-end;
            gap: 12px;
            min-width: 0;
            flex: 0 1 auto;
        }

        .s3-header-controls > .source-box {
            margin: 0;
            flex: 0 0 auto;
        }

        /* Independent recording panel. */
        .s3-recorder {
            box-sizing: border-box;
            margin: 0;
            padding: 10px 12px;
            min-width: 225px;
            max-width: 250px;
            border: 1px solid #2a3a50;
            border-radius: 12px;
            background: #121c2b;
            display: grid;
            align-content: center;
            gap: 5px;
        }

        .s3-recorder-label {
            color: #8495ad;
            font-size: 10px;
            font-weight: 650;
            letter-spacing: 1.5px;
            text-transform: uppercase;
        }

        .s3-recorder-controls {
            display: flex;
            align-items: center;
            gap: 6px;
            flex-wrap: wrap;
        }

        .s3-recorder-button {
            border: 1px solid #536881;
            background: #23354a;
            color: #e9f0fb;
            border-radius: 5px;
            font-size: 11px;
            font-weight: 700;
            letter-spacing: .04em;
            padding: 6px 8px;
            cursor: pointer;
        }

        .s3-recorder-start:not(:disabled) {
            border-color: #c85664;
        }

        .s3-recorder-start:not(:disabled):hover {
            background: #6b2636;
        }

        .s3-recorder-stop:not(:disabled):hover {
            background: #344b65;
        }

        .s3-recorder-button:disabled {
            opacity: .35;
            cursor: not-allowed;
        }

        .s3-recorder-time {
            color: #d1dded;
            font-size: 11px;
            font-variant-numeric: tabular-nums;
            white-space: nowrap;
        }

        .s3-recorder-count,
        .s3-recorder-file {
            color: #92a8c4;
            font-size: 10px;
            line-height: 1.35;
        }

        .s3-recorder-file {
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            min-width: 0;
        }

        .s3-recorder[data-state="recording"]
        .s3-recorder-time {
            color: #ffa2a8;
        }

        .s3-recorder[data-state="recording"] {
            border-color: #914453;
        }

        .s3-recorder[data-state="error"]
        .s3-recorder-count {
            color: #ffb8b8;
        }

        .s3-recorder-notice {
            color: #ffd28a;
            font-size: 10px;
            line-height: 1.35;
            overflow-wrap: anywhere;
        }

        .s3-recorder-notice:empty { display: none; }
        .s3-recorder[data-state="error"] .s3-recorder-notice { color: #ffb8b8; }

        /* Allow header controls to wrap on narrower displays. */
        @media (max-width: 980px) {
            header {
                flex-wrap: wrap;
            }

            .s3-header-controls {
                margin-left: auto;
            }
        }

        @media (max-width: 760px) {
            .s3-header-controls {
                width: 100%;
                margin-left: 0;
                flex-wrap: wrap;
                justify-content: flex-start;
            }

            .s3-recorder {
                flex: 1 1 225px;
                max-width: none;
            }

            .s3-header-controls > .source-box {
                flex: 1 1 190px;
            }
        }
    `;

    document.head.appendChild(style);

    // Preserve the existing Active Source box and its IDs.
    // Both panels become children of one right-aligned header group.
    const headerControls = document.createElement("div");
    headerControls.className = "s3-header-controls";

    sourceBox.before(headerControls);

    const panel = document.createElement("section");
    panel.className = "s3-recorder";
    panel.dataset.state = "idle";
    panel.setAttribute(
        "aria-label",
        "Local StageLinQ telemetry recorder"
    );

    const label = document.createElement("div");
    label.className = "s3-recorder-label";
    label.textContent = "Telemetry Recorder";

    const controls = document.createElement("div");
    controls.className = "s3-recorder-controls";

    const start = document.createElement("button");
    start.type = "button";
    start.className = "s3-recorder-button s3-recorder-start";
    start.textContent = "● RECORD";
    start.disabled = true;

    const stop = document.createElement("button");
    stop.type = "button";
    stop.className = "s3-recorder-button s3-recorder-stop";
    stop.textContent = "■ STOP";
    stop.disabled = true;

    const time = document.createElement("span");
    time.className = "s3-recorder-time";
    time.textContent = "00:00:00";

    const acknowledge = document.createElement("button");
    acknowledge.type = "button";
    acknowledge.className = "s3-recorder-button";
    acknowledge.textContent = "ACKNOWLEDGE";
    acknowledge.title = "Keep the failed recording and unlock recording controls";
    acknowledge.hidden = true;
    acknowledge.disabled = true;

    controls.append(start, stop, time, acknowledge);

    const count = document.createElement("div");
    count.className = "s3-recorder-count";
    count.textContent = "Local telemetry · audio not included";

    const filename = document.createElement("div");
    filename.className = "s3-recorder-file";
    filename.textContent = "Recordings/ · awaiting source";
    filename.title = filename.textContent;
    filename.setAttribute("aria-live", "polite");

    const notice = document.createElement("div");
    notice.className = "s3-recorder-notice";
    notice.setAttribute("aria-live", "polite");
    panel.append(label, controls, count, filename, notice);

    // Recorder appears to the LEFT of Active Source.
    headerControls.append(panel, sourceBox);

    let busy = false;
    let last = null;
    let polling = false;
    let revision = 0;
    let commandError = "";

    function elapsed(seconds) {
        if (!Number.isFinite(seconds) || seconds < 0) {
            return "00:00:00";
        }

        const value = Math.floor(seconds);
        const h = Math.floor(value / 3600);
        const m = Math.floor((value % 3600) / 60);
        const s = value % 60;

        return `${String(h).padStart(2, "0")}:` +
            `${String(m).padStart(2, "0")}:` +
            `${String(s).padStart(2, "0")}`;
    }

    function render(status) {
        last = status;

        const state = [
            "idle",
            "recording",
            "stopping",
            "error"
        ].includes(status?.state)
            ? status.state
            : "error";

        panel.dataset.state = state;

        start.disabled =
            busy ||
            state !== "idle" ||
            status.sourceReady !== true;

        stop.disabled =
            busy ||
            state !== "recording";

        acknowledge.hidden = state !== "error" || status.canAcknowledgeFailure !== true;
        acknowledge.disabled = busy || acknowledge.hidden;
        time.textContent = elapsed(status.elapsedSeconds);

        const events = Number.isSafeInteger(status.records)
            ? status.records
            : 0;

        const mib = Number.isFinite(status.bytes) ? (status.bytes / 1048576).toFixed(1) : "0.0";
        const completion = status.completion;
        const displayState = state === "idle" && completion === "capacity_limited" ? "LIMIT REACHED" :
            state === "idle" && completion === "completed" ? "SAVED" :
            state === "idle" && completion === "failed" ? "FAILED (ACKNOWLEDGED)" : state.toUpperCase();
        count.textContent = `${events.toLocaleString()} events · ${mib} MiB · ${displayState} · no audio`;
        const messages = [];
        if (state === "error" || completion === "failed") {
            messages.push(status.message || "Local recording error");
            if (completion === "failed") messages.push("Partial recording retained; counts are accepted writes.");
        } else if (completion === "capacity_limited" || state === "stopping") {
            if (status.message) messages.push(status.message);
            if (state === "stopping") messages.push("Finalizing recording and artwork…");
        }
        const capacity = status.capacity;
        if (state === "recording" && Array.isArray(capacity?.warnings)) {
            const labels = { duration: "Duration", bytes: "File size", events: "Event count" };
            for (const key of capacity.warnings) {
                const fraction = capacity.fractions?.[key];
                if (labels[key] && Number.isFinite(fraction))
                    messages.push(`${labels[key]} limit: ${Math.min(100, Math.floor(fraction * 100))}% used`);
            }
        }
        if (commandError) messages.push(commandError);
        notice.textContent = messages.join(" · ");

        filename.textContent =
            typeof status.filename === "string"
                ? `Recordings/${status.filename}`
                : "Recordings/ · awaiting source";

        // Full filename remains available on hover.
        filename.title = filename.textContent;
    }

    async function refresh() {
        if (polling || busy) return;

        polling = true;
        const requestedRevision = revision;

        try {
            const response = await fetch(
                "/api/recording/status",
                { cache: "no-store" }
            );

            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }

            const status = await response.json();
            if (requestedRevision === revision && !busy) render(status);
        } catch {
            if (requestedRevision === revision && !busy) render({
                ...last,
                state: "error",
                sourceReady: false,
                canAcknowledgeFailure: false,
                message: "Recorder server unavailable"
            });
        } finally {
            polling = false;
        }
    }

    async function command(action) {
        if (busy) return;

        busy = true;
        revision++;
        commandError = "";
        start.disabled = true;
        stop.disabled = true;
        acknowledge.disabled = true;

        try {
            const response = await fetch(
                `/api/recording/${action}`,
                {
                    method: "POST",
                    headers: {
                        "X-S3-Recording-Control": "1",
                        ...(action === "acknowledge" ? { "X-S3-Recording-Filename": last?.filename || "" } : {})
                    },
                    cache: "no-store"
                }
            );

            if (!response.ok) {
                const text = await response.text();

                throw new Error(
                    text || `HTTP ${response.status}`
                );
            }

            render(await response.json());
        } catch (error) {
            commandError = `${action.toUpperCase()} refused: ${String(error)}`;
            notice.textContent = commandError;
        } finally {
            busy = false;

            // Refresh from the server rather than
            // inventing a successful recording action.
            await refresh();
        }
    }

    start.addEventListener("click", () => {
        void command("start");
    });

    stop.addEventListener("click", () => {
        void command("stop");
    });

    acknowledge.addEventListener("click", () => {
        void command("acknowledge");
    });

    void refresh();

    setInterval(() => {
        void refresh();
    }, 500);
})();
