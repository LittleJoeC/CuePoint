# CuePoint 1.0.0 — release notes

Initial Windows x64 release of CuePoint.

- Recording Studio and Offline Replay for StageLinQ sessions, with track and mixer telemetry, compatible audio alignment, waveform navigation and playback history.
- Recording management, interrupted-session repair, reconstruction, optional source archiving and restoration.
- Independent local library configuration and optional remote library acquisition and maintenance.
- Per-user installer and isolated portable edition, with a four-step first-time setup guide.
- Optional verified upstream FLAC decoder acquisition; no standalone decoder bundled.

## Downloads

Choose CuePoint-1.0.0-win-x64-Setup.exe or CuePoint-1.0.0-win-x64-Portable.zip. Both are unsigned. Verify SHA256SUMS.txt before running. Windows 11 x64 is required. See README for installation, profiles, optional FLAC and issue reporting. Back up your data before maintenance or upgrades.

## Acceptance scope

Automated and historical hardware/NAS acceptance and targeted installer, portable, guided setup and privacy qualification were completed. The final combined physical DJ controller and NAS session was deferred; the latest release has not been comprehensively tested with all physical DJ hardware, firmware or NAS configurations. Subsequent reproducible defects may be addressed in maintenance releases. No legal or security certification is claimed.

## Licenses and source downloads

CuePoint and the upstream StageLinq application code use the MIT license. Electron includes a shared FFmpeg library under LGPL v2.1 or later. The exact source assets listed in desktop/license-notices/SOURCE-EVIDENCE.json accompany the public binary downloads on this release page. See the third-party notices for source assembly and modification rights. The standalone FFmpeg/FFprobe pair is acquired directly from its separate upstream distributor only at the user's request.
