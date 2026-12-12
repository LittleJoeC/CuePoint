# Optional private V1 recording compatibility

CuePoint's original V1 metadata and artwork companions were scoped to one
historical controller and library. Current V2 recordings do not use this
configuration. Telemetry and independently validated audio remain usable even
when optional V1 metadata cannot be admitted.

To enable the original V1 identity checks for your own historical recordings,
close CuePoint and manually create `studio-legacy-compatibility.json` in its
active application profile. Installed CuePoint uses its existing Electron
user-data directory (the Windows package retains the
`stagelinq-research-studio-desktop` profile name). Portable CuePoint uses only
`CuePoint-data` beside its executable. Neither profile searches the other.

Fictional example (replace both identity fields with your independently known
historical values; do not enroll an identity simply because it is asserted by
an untrusted recording):

```json
{
  "version": 1,
  "deviceToken": "12345678-1234-4567-89ab-123456789abc",
  "sourceName": "Fixture Library (SD)"
}
```

Use a lowercase canonical UUID and the exact historical library spelling. The
file must be a regular UTF-8 JSON file no larger than 4096 bytes, with exactly
these three fields. There is no wildcard, auto-enrollment or renderer editor.
The offline backend receives one validated launch snapshot; changing the file
requires stopping and relaunching the replay dashboard. A missing or invalid
file refuses identity-dependent V1 companion admission rather than preventing
application startup or affecting V2 recordings. The configured identity is an
expected scope, not evidence of authenticity: original receipt, session, hash,
track and artwork validation still applies.

Keep populated configurations and backup copies private and outside any source
or distributable package. Do not change old recording files to enable replay.
No populated configuration is provided by the installer or portable archive.
