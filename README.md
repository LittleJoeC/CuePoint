# CuePoint

CuePoint is a free, open-source Windows application for recording StageLinQ DJ telemetry and replaying sessions with synchronized audio. It builds on the upstream StageLinq TypeScript library. It is an independent project, not an official Denon DJ or Engine DJ product.

## Getting started

- Windows 11, x64 (build 22000 or newer). The packaged app includes Electron, Node.js and SQLite; no separate Node.js or Visual Studio installation is needed to run it.
- Choose the installer or portable ZIP from this repository's Releases page for v1.0.0. Both are unsigned; verify the published SHA-256 checksums before running them. Windows may show a security warning. Do not bypass a warning unless you trust and have verified the download.
- Installer: run Setup. Portable: extract the entire ZIP into a writable local directory, retain CuePoint.portable and run CuePoint.exe. Do not run from inside the ZIP.
- On first launch, the setup guide helps you choose the recordings folder, check compatibility, select DJ equipment and configure optional music libraries. You can defer equipment or library setup and reopen the guide later.
- Choose a drive-qualified Windows recordings directory; mapped network drives may be used. Offline Replay does not require a DJ controller.

## What CuePoint does

- **Recording Studio:** connect to compatible StageLinQ equipment on the local network, monitor deck and mixer telemetry and record sessions. Keep separately recorded audio for later synchronization.
- **Offline Replay:** load recorded sessions, inspect track and timing telemetry, align and replay compatible audio, and resume saved playback positions.
- **Recording management:** inspect, rename, repair or reconstruct supported recordings; optional source archiving and restoration preserve source sessions. Review confirmations and keep independent backups before maintenance.
- **Library setup:** associate local Engine DJ database folders with discovered sources. Optional downloads, updates and recovery backups are library-specific. Close Engine DJ and other external writers before performing maintenance.

## Tutorial: using CuePoint 1.0.0

This guide walks through a complete session, from first launch to offline replay and recovery. You can also start with an existing recording without connecting DJ equipment.

- [1. First-time setup](#1-first-time-setup)
- [2. Music libraries](#2-music-libraries)
- [3. Recording a live session](#3-recording-a-live-session)
- [4. Switching to Offline Replay](#4-switching-to-offline-replay)
- [5. Synchronizing recorded audio](#5-synchronizing-recorded-audio)
- [6. Recording management and repair](#6-recording-management-and-repair)
- [7. Reconstructing interrupted sessions](#7-reconstructing-interrupted-sessions)
- [8. Restoring archived recordings and interrupted operations](#8-restoring-archived-recordings-and-interrupted-operations)
- [9. Troubleshooting and backups](#9-troubleshooting-and-backups)

### 1. First-time setup

Download the [Windows installer or portable edition](https://github.com/LittleJoeC/CuePoint/releases/tag/v1.0.0), verify its checksum, and follow the installation instructions above. Launch CuePoint. The four-step setup guide highlights the actual controls you need to use.

1. **Choose your recordings folder.** Select **Choose folder** and choose a writable Windows directory, such as `D:\DJ Sessions`. This is the root where CuePoint saves telemetry and looks for existing sessions. A mapped network drive is also supported subject to the compatibility and storage checks. Compatibility checks run automatically; use **Check compatibility** to retry after correcting any reported problem.
2. **Connect your DJ equipment.** Power on the controller and connect it and your computer to the same reachable local network. Select **Choose controller…**, review the discovered equipment and select the controller you actually intend to use. For offline-only use, choose **Set up later**.
3. **Set up your music libraries.** Open **Library setup…** to discover remote media or register local Engine DJ database folders. This step is optional; see the next section for details. Select **Done** to return to the launcher, or defer library setup.
4. **You're ready to explore CuePoint.** Select **Finish setup**. The launcher offers **Launch Recording Studio** for a live session and **Launch Offline Replay** for an existing recording. Finishing the guide does not start a recording.

You can use **Setup guide** to revisit the walkthrough. **Skip tour** dismisses the guide, not the underlying compatibility requirements. Leave **Enable LAN access** off unless you intentionally want other devices on your trusted private network to view and control the live recorder.

### 2. Music libraries

Library configuration helps CuePoint enrich available track information with local database metadata, artwork and saved cue/loop information. Availability depends on the source and the evidence available; a library match alone does not establish accurate playback timing.

**If you already have a local Engine DJ database:**

1. Open **Library setup…** from the launcher while no dashboard is running.
2. Select **Choose database folder…** and select the folder containing the Engine DJ database (`m.db`), rather than an individual music track. Use **Add another database folder…** for additional independent libraries.
3. For a connected controller, select **Discover remote libraries**. For each relevant discovered source, choose the matching local folder and select **Confirm association…**. Review the association before confirming it.
4. Review the status of each library. Do not associate one unrelated local database with multiple remote sources simply to clear a warning. Unassociated libraries are allowed.

**If you need a local backup:** where offered, **Download Database…** retrieves a remote database into a chosen local location and registers it. **Update Local with StageLinQ** updates the selected associated local library. Review the exact target and confirmation, then wait for the final result; external artwork retrieval can take additional time. Each library is independent, so check the selected source before starting an operation.

**To recover an earlier local database:** close Engine DJ and other external writers. In **Library setup…**, use **Restore database…** on the appropriate local library, choose a timestamped backup and review the native confirmation before replacing the active local database. Existing recovery backups are retained. **Refresh local folders** rechecks local availability; **Reconnect and retry** can retry failed remote discovery. If an operation reports a partial result, inspect the current database, registration and recovery files before retrying. Do not manually delete recovery backups to clear an error.

Select **Done** to return to the launcher. Offline Replay can work without remote discovery or a controller.

### 3. Recording a live session

1. Confirm that the correct recordings directory and controller are selected, and that compatibility checks pass. Select **Launch Recording Studio**.
2. Wait for the connection and deck information to become available. Load and play a track on the controller to confirm that telemetry is updating before recording an important set.
3. Use the dashboard to monitor decks A–D, track identity, BPM, beat, source position, connection and mixer information (including the crossfader where available). The dashboard displays information from the equipment; missing or stale data should not be interpreted as a confirmed beat or track change.
4. Start a separate continuous audio recording using your DJ equipment's recording function, an audio interface or another suitable recorder. **CuePoint records telemetry, not the audible DJ mix.** Save the audio independently; for later synchronized replay, use a supported WAV or FLAC recording of the same performance. See [Optional FLAC support](#optional-flac-support).
5. In the dashboard's **Telemetry Recorder**, select **RECORD**. Confirm that the elapsed time, event count and recording filename update. Note when each recording started and stopped if the audio and telemetry were started separately.
6. At the end of the performance, select **STOP** and wait for the recording to finish. Stop and save the separate audio recording as well. Do not close the app, disconnect the recording drive or shut down the PC while CuePoint is finalizing the session.

If recording fails, retain the resulting files and read the recorder's notice. **ACKNOWLEDGE**, when offered, unlocks the recorder controls while preserving the failed recording; it does not restore missing events. See the recovery sections below.

### 4. Switching to Offline Replay

Recording Studio and Offline Replay are separate modes launched from the same desktop launcher. Finish the current recording first, return to the launcher and use **Stop dashboard** if the live dashboard is still running. Select **Launch Offline Replay**. You do not need a connected controller.

1. Choose the session in the recording selector. Sessions are found in the configured recordings root; grouped sessions should retain their original folder and internal filenames. If you are adding separately captured audio to a grouped session, keep the original audio backed up and place the supported audio file in that session folder. Do not overwrite an existing audio file or a calibrated recording's audio.
2. Select **Load**. If the saved playback-history prompt appears, choose whether to resume or start at the beginning. Check the selected recording and audio before proceeding. A telemetry-only session can be loaded even without audio.
3. Use **Play/Pause**, **Restart** (returns to the beginning and pauses), the playback-position slider and the speed selector. Available replay rates are 0.25×, 0.5×, 1×, 2× and 4×. Use normal speed to judge musical synchronization.
4. The four deck panels now show recorded telemetry rather than current controller state. Available track artwork, saved cue/loop information and mixer state are displayed from the admitted recording and library evidence. A blank or missing field is not proof that the corresponding event never happened.
5. Use the replay details and synchronized-audio information controls to inspect status. Audio preview, where available, is not necessarily synchronized; use the calibration workflow before relying on the timing.

Playback history is stored in the current application profile. The installed and portable editions maintain independent profiles. To return to live recording, stop the offline dashboard from the launcher before starting Recording Studio again.

### 5. Synchronizing recorded audio

Audio and telemetry usually start at different times. Calibration establishes their relative offset; it does not repair missing telemetry or alter the original audio recording.

1. Load the session with the matching continuous audio file. If several audio files are available, select the correct one rather than guessing. WAV is supported without optional decoder acquisition; compatible FLAC requires the optional decoder.
2. In **Audio calibration**, use **Check** to validate the existing calibration or inspect the reported problem. If a valid saved calibration exists for this exact audio, reuse it rather than estimating it again.
3. Use **Estimate** if available to attempt automatic synchronization. The current interface can save and apply an admitted estimate; review its result and listen at several points in the session. An unavailable or unreliable estimate is a reason to use manual alignment, not to force a result.
4. Use **Manual offset** or **Recalibrate**, as offered, for the visual calibration workspace. Start the preview and use the measured audio waveform and recorded telemetry together:
   - **Seek:** navigate to a recognizable musical event.
   - **Drag WAV:** shift the waveform relative to the telemetry; the change applies when you release the drag.
   - **Match points:** select an audio point and then the corresponding telemetry point.
   - Use the signed offset and playhead nudge controls for finer adjustments. In this single-session calibration, a positive offset delays audio; a negative offset advances it.
5. Play the preview and verify several distinct audible events against the available telemetry, including points later in the set. BeatInfo packets and observed integer crossings are evidence, not guaranteed sample-accurate beat markers. Do not save an offset merely because a waveform looks plausible.
6. Select **Accept & save** to persist the reviewed calibration, then use **Enable synced audio** if it is not already active. Closing an unsaved visual preview discards its unsaved changes. If the check refuses a saved calibration, preserve the evidence and investigate rather than substituting different audio under the same name.

### 6. Recording management and repair

Open **Recording Management** from the replay dashboard using **Repair** (the wrench control). The replay is unloaded before management work begins; opening the page does not automatically repair anything. Inspect the selected recording before taking action. The page has six sections:

| Section | Purpose |
| --- | --- |
| Overview | Validate the root, recording identity, audio/telemetry extent and recording health; review interrupted management operations. |
| Repair | Review telemetry findings, continue to audio calibration and preview/publish recoverable artwork. |
| Reconstruction | Combine multiple telemetry recordings against a single continuous audio recording. |
| Archive | Restore original session folders previously archived during reconstruction. |
| Track Recovery | Review and apply qualified missing-track identity corrections. |
| History | Inspect portable management history and verified track-recovery history. |

**Interrupted telemetry recording:** the orange warning **Interrupted recording, recommend repair** indicates that no final finish marker was found. Open Repair, select the audio if requested and select **Inspect recording** in Overview. A validated interrupted prefix can be replayed through the last recorded event; preserve it. CuePoint cannot regenerate events that were never captured. If the assessment is refused or unverified, keep the original files and investigate the findings. A missing finish marker alone is not a reason to edit the JSONL or fabricate a finish event.

**Rename a recording:** use **Rename** beside the recording selection, or in Recording Management. Enter a valid new folder name. Older recordings may require **Establish identity** first; review and confirm that step when requested. The operation renames the outer folder only, preserving internal filenames. Do not manually rename individual telemetry, audio or companion files.

**Recover missing artwork:** in Repair, choose **Preview artwork recovery** to review candidates from available local libraries. Verify the matches, then choose **Publish reviewed artwork** and confirm. Existing captured and recovered artwork is preserved. If there is no qualified match, leave the artwork missing rather than publishing a guessed match.

**Recover missing or incomplete track identities:** open **Track Recovery** (also accessible from the replay track-recovery control when available). Select the recording or reconstruction segment, choose **Review evidence**, and examine the track, deck, reason and supporting observations. Select the qualified corrections you accept, or use **Select all qualified**, then **Apply selected**. Use **Reverse** on an applied correction or **Restore uncorrected replay** to return to uncorrected identity presentation. This feature preserves original audio and telemetry; it does not establish audible, cue, beat or sample timing. Returning to replay reloads the accepted revision at the previous position, paused.

Use **History** to review verified operations and correction history. A progress bar describes the current stage; wait for the final verified result rather than assuming completion when the progress reaches 100%. Use **Back to replay** when finished.

### 7. Reconstructing interrupted sessions

Use Reconstruction when multiple telemetry sessions belong to the same performance but a separate continuous audio recording covers the whole set. For example, telemetry recording stopped unexpectedly and was restarted while the audio recorder kept running. Reconstruction creates an independent recording; it does not invent telemetry for the missing interval.

1. Open Recording Management and select **Reconstruction**. Refresh **Source recordings** if needed. Select the relevant telemetry recordings, and under **Continuous audio**, choose the audio-source recording and the exact WAV or FLAC file that spans the performance.
2. Select **Prepare alignment** to validate the sources and build the measured waveform/timeline. Choose a **Calibration anchor** and try **Automatic alignment**. Recording-start timestamps provide a placement proposal; they are not proof of synchronization.
3. Audition the continuous audio using the workspace playback controls. The audio waveform stays fixed while telemetry segments are placed against it. Review the segment boundaries and the uncovered intervals.
4. For manual placement, use the mouse wheel to zoom, middle-button drag to pan, click or drag the ruler to seek, double-click a segment to focus it, and drag clips to position or reorder them. The **Undo**, **Redo**, **Fit** and **Restore automatic** controls help refine placement. Precise signed start times can also be entered. In this reconstruction timeline, a negative segment start means telemetry started before the audio. Overlapping telemetry is refused; genuine gaps should remain visible.
5. If a segment cannot be reliably positioned automatically, expand **Segment calibration** and calibrate the individual segment against the exact shared audio. Once the required calibrations are available, use **Apply Saved Calibrations** and inspect the resulting placements. Automatic proposals and individually validated saved offsets are distinct.
6. Listen and check transitions across all segments before publishing. Enter a **Destination recording name**. **Archive original source recordings** is selected by default: leave it enabled only if you want eligible source folders moved into the reserved archive after successful publication. Clear it if you prefer originals to remain in the active root.
7. Select **Publish Reconstruction**, review the confirmation and wait for verified completion. CuePoint copies the audio and telemetry into an independent recording before archiving eligible originals. If archiving is incomplete, review the result and recovery state rather than repeating publication. Return to replay, load the new recording and verify it before making any further changes to the originals.

### 8. Restoring archived recordings and interrupted operations

**Restore an archived original:** in Recording Management, open **Archive**, select **Refresh archive**, locate the original folder and use **Restore**. Confirm the operation. Restoration moves the original intact back to the active recordings root without changing its name or contents. If the destination already exists or the evidence is ambiguous, do not overwrite either folder; investigate the refusal first. Archiving/restoration is not a substitute for a separate backup.

**Recover interrupted management work:** if CuePoint was closed, lost storage access or encountered a failure during a rename, identity establishment, artwork publication, reconstruction, archiving, restoration or supported Track Recovery replacement, reopen Recording Management and review the root's **Interrupted operation recovery** information in Overview.

- If **Review and recover interrupted operation** is available, inspect the operation, paths, proposed outcome and confirmation. Recovery settles the detected state; it does not blindly retry the original operation.
- For an unpublished reconstruction staging area, CuePoint may offer **Retain unpublished staging** or **Discard unpublished staging and settle**. Retain it if you are uncertain; discard only after confirming that the staging is not the verified published recording and that you do not need it.
- Some outcomes admit only cleanup of a verified terminal operation. If no safe recovery action is available, preserve the existing files and operation evidence, and investigate before proceeding. An interrupted calibration may require separate investigation and block further calibration changes.

Never manually remove management journals, rename pending staging folders, or run simultaneous management operations from another computer to bypass a refusal. Keep the recording root accessible, use one computer at a time and wait for the verified final result before retrying an operation.

### 9. Troubleshooting and backups

| Symptom | What to check |
| --- | --- |
| Launch unavailable | Recordings folder and **Check compatibility** results; choose a writable accessible root. |
| Controller or live decks unavailable | Controller selection, power, local network reachability and live connection status. Stop the dashboard before changing equipment or setup. |
| A session is missing from replay | Configured recordings root, folder integrity and whether the source was archived; review the Archive section. |
| No synchronized audio | Matching audio file, WAV/FLAC support, calibration validity and **Enable synced audio**. |
| Missing artwork or track identity | Library availability, captured evidence, artwork preview or Track Recovery; do not guess missing values. |
| A repair or library update failed | Read the final result and relevant recovery history; preserve original files, backups and journals before retrying. |

For valuable recordings, keep an independent backup of complete session folders (audio, telemetry, calibration and companion files), the selected local library folders and the relevant application profile. Verify the backup can be accessed before major maintenance. Do not share unredacted recordings or diagnostics when reporting bugs. The launcher includes **Server diagnostics** and **Copy diagnostics**; inspect and redact the copied information before posting it publicly.

## Equipment and network

Development and historical physical testing used a Denon SC Live 4 and LC6000 controllers. The upstream StageLinq library also lists SC6000/SC6000M, SC5000/SC5000M, Prime 4/2/Go and X1850/X1800; this is not a CuePoint compatibility certification for those models or every firmware version. Use the controller selection and compatibility checks. Library and artwork availability depend on the equipment and source.

LAN dashboard access is off by default. If enabled, devices on your trusted private subnet may view and control telemetry recording. Do not expose this interface to the public internet.

## Optional FLAC support

WAV and telemetry replay work without the standalone decoder. FLAC requires a compatible FFmpeg and FFprobe pair. Setup offers an optional download; the portable edition includes Install FLAC Support.bat. Close CuePoint before running the helper. It downloads the exact qualified archive directly from the upstream distributor, verifies the archive and executables, and leaves conflicting or partial existing decoder folders untouched. Internet access is required for acquisition. A failed download does not prevent using CuePoint without FLAC.

Manual setup: obtain both executables from the same trusted Windows x64 build, keep its original license notices, and place them in resources/backend/runtime/audio-decoder under the application folder. Do not mix builds or use PATH in place of this directory. The packaged README.txt gives the exact qualified upstream release, archive checksum and recovery instructions. Other builds are not automatically qualified for historical calibration compatibility. Neither standalone executable is included in the default release.

## Profiles and recording safety

The installed edition keeps its settings and history in the existing per-user application profile (under AppData/Roaming). The portable edition keeps its profile in CuePoint-data beside CuePoint.exe; it does not automatically import installed settings. Preserve the marker and profile when moving a portable copy. Recordings and library data remain in the folders you select, not inside the installer. Back up your recordings, calibration information, library databases and profiles before changing versions or repairing data. Keep source session folders intact when moving them. Use one computer at a time for recording management on shared storage. Do not use simultaneous external writers.

## Known limitations and reporting issues

This is the initial release. Historical hardware and NAS tests and automated regression tests are available, but the final combined physical DJ hardware/NAS session was deferred; comprehensive current hardware/firmware and NAS compatibility is not claimed. Interrupted recordings may require repair; historical audio alignment depends on supported formats and evidence. The application is not a replacement for independent recording backups. Report reproducible problems through Issues on the public repository, including CuePoint version, equipment/firmware, deployment type, reproduction steps and expected versus actual behavior. Remove personal file paths, network addresses, device identities, credentials and copyrighted audio before posting logs or recordings.

## Source, build and licenses

CuePoint is MIT-licensed. Original StageLinq attribution and reference documentation are preserved in [the upstream README](docs/StageLinq-upstream-README.md) and [LICENSE](LICENSE). The public snapshot is not published as an npm package. For development on Windows with Node.js 26.13.1 x64, use the committed lockfiles: npm ci, npm --prefix desktop ci, npm run build, then npm --prefix desktop start. Development launch uses the existing per-user profile; use an isolated portable package when testing fresh profiles. Packaging recipes are in desktop; qualified release packaging requires the matching runtime baseline and Inno Setup.

CuePoint uses FFmpeg (https://ffmpeg.org/) through Electron's shared ffmpeg.dll, under the GNU LGPL v2.1 or later. See [third-party notices and source availability](desktop/license-notices/README.txt) and [version-specific source inventory](desktop/license-notices/SOURCE-EVIDENCE.json). For a publicly distributed binary, obtain the listed Electron/Chromium/FFmpeg source assets from the same v1.0.0 release page as the binary. These source downloads are separate from the installer and portable ZIP. Original third-party licenses govern their respective components. The optional standalone decoder is not redistributed by CuePoint.
