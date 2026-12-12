CuePoint 1.0.0 — third-party notices and source availability

CuePoint's original contributions: Copyright (c) 2026 Joe C., MIT.
Original StageLinQ: Copyright (c) 2026 Chris Le, MIT.
See CuePoint-MIT.txt in binary packages (or LICENSE in the source tree).
Third-party software is licensed separately; the application license does
not supersede its terms.

Existing Electron LICENSE and LICENSES.chromium.html are at the application
root. The backend LICENSE, runtime npm licenses and removed-installation
notices remain in resources/backend. Additional original notices are in
original-notices/, including both version-specific Node.js licenses.
SQLite-embedded-comment-extract.txt is a supplementary review extract.
Some original notices cover upstream build/test-only components; inclusion
is not a statement that every component is linked into a shipped binary.

This software uses code of FFmpeg (https://ffmpeg.org/) under LGPL v2.1 or
later (see original-notices/Chromium-FFmpeg/COPYING.LGPLv2.1). The official
Electron 45.5.0 Windows x64 runtime contains the separate shared ffmpeg.dll.
CuePoint does not change that DLL. Applicable original license terms and
notices govern modification, replacement and reverse engineering to debug
such modifications. Close CuePoint before substituting an interface-
compatible modified DLL; retain the original separately. CuePoint's MIT
license does not restrict these rights. Official release fingerprints
identify the original distributed files, not a restriction on modification.

Source availability for public binary distributions of version 1.0.0:
Obtain these version-specific source files from the same GitHub release
page as the installer and portable ZIP, without charge. They are separate
release assets, not files installed with CuePoint. SOURCE-EVIDENCE.json
lists the exact revisions, sizes, SHA-256 values and upstream references.
If an asset is unavailable, report it using the repository's issue tracker.

Electron-45.5.0.tar.gz
  Bytes: 20960488
  SHA-256: ba4375485a2c259836807f4347420892afd4952ad45698269c2c733dc1d10a53

Chromium-FFmpeg.tar
  Bytes: 109158400
  SHA-256: 43cbf535875081823f239a1847fb8a83118544c8c89abce123750ffa4b043672

Chromium-156.0.8078.109-DEPS.txt
  Bytes: 192396
  SHA-256: 98ba521ad9897fd9c6e48af14fe7e32c80f4285fac6382c9333514f9e9d78606

Chromium-f8ec2e9b4054b80e455132faba2ce1a3548be61b.tar.gz
  Bytes: 1463609008
  SHA-256: fef97503b5c07ae68a9e5736afe2df08633f1ef0da57dcf397e59a99faa789ed

Source layout and upstream build instructions:
  Electron: 432a0b266147fa71bca3bbc1300746c9ace2340b
  Chromium: f8ec2e9b4054b80e455132faba2ce1a3548be61b
  Chromium FFmpeg: 9db86ce5b5b454dfc96c435f9f0723012980c37f

The source archives are base snapshots, not an already patched working
checkout. The Chromium base archive includes the bundled Opus sources,
GN build files and Windows stub-generation scripts. The FFmpeg archive
supplies the separate third_party/ffmpeg tree. Electron supplies its
patches and build configuration. Use the pinned upstream Electron build
instructions, with Chromium under src, Electron under src/electron and
FFmpeg under src/third_party/ffmpeg. Consult Electron DEPS and Chromium
DEPS for pinned dependencies and hooks, including the patch application
mechanism (patches/config.json and script/apply_all_patches.py). Apply the
ordered patch series, including patches/ffmpeg/.patches, to the matching
base revisions, using the upstream checkout/patch procedure. The relevant
release configuration is build/args/release.gn and build/args/all.gn:
shared FFmpeg, Windows x64, Chrome branding and proprietary codecs enabled.
See the upstream Windows instructions for toolchain and build prerequisites.
The exact pinned upstream documents are:
https://github.com/electron/electron/blob/432a0b266147fa71bca3bbc1300746c9ace2340b/docs/development/build-instructions-gn.md
https://github.com/electron/electron/blob/432a0b266147fa71bca3bbc1300746c9ace2340b/docs/development/build-instructions-windows.md
https://github.com/electron/electron/blob/432a0b266147fa71bca3bbc1300746c9ace2340b/DEPS
These materials document the official runtime's source and build inputs;
no independent rebuild or modified-library execution is claimed. They are
not a promise of an offline, bit-for-bit reproducible build environment.

The default CuePoint distribution excludes standalone ffmpeg.exe and
ffprobe.exe. Optional FLAC acquisition downloads a separate matched pair
from its upstream distributor with user authorization. See packaged
README.txt for the pinned release and manual instructions. An explicit
private bundled build is for private use only; do not redistribute it.
The additional standalone decoder license notices are retained for
attribution; they do not imply that those binaries are in the public
payload or that redistribution of a private bundled build is authorized.

Installer generated with Inno Setup (https://jrsoftware.org/inno-setup/),
Copyright (C) 1997-2026 Jordan Russell; portions by Martijn Laan.
The original Inno Setup license is in original-notices/Inno-Setup/license.txt.
Original notices retain additional third-party copyright and license texts.
