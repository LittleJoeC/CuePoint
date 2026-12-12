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
