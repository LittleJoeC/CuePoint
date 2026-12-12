# Explicit inputs for older clock research

Current CuePoint live capture and the Replay Dashboard do not use the original
S2 per-track calibration table. The older S2/S3 research replay adapter accepts
only an explicit map of previously calibrated track paths, sample rates and
source BPM. Unlisted tracks remain uncalibrated; there is no rate guessing or
implicit personal filesystem lookup. This is not a CuePoint recording format
or a setting of the desktop application.

For research diagnostics, keep a reference JSON file outside the repository
and release directories. A fictional example is:

```json
[
  { "trackPath": "Music/Fixture Artist/Fixture Track.flac", "sampleRate": 44100, "sourceBpm": 128 }
]
```

Use exact track paths and independently measured values for actual research.
The older recorded-hardware regressions retain their original counts and
thresholds; their recording inputs must be explicitly supplied. Invoke the
compiled scripts directly after `npm run build`:

- `node dist/research/s2/s2-recorded-observation-adapter.js <reference-json> <dynamic-recording> <recovery-recording>`
- `node dist/research/s2/s2-clock-pipeline.js <reference-json> <dynamic-recording> <backspin-recording> <recovery-recording>`
- `node dist/research/s2/s2-motion-classifier.js <backspin-recording> <hot-cue-recording>`
- `node dist/research/s3/s3-recorded-adapter.js <reference-json> <dynamic-recording>`
- `node dist/research/s3/s3-live-clock-normalizer.js <recording>`

The adapter, clock pipeline and live normalizer also accept `--synthetic-only`
for their independent hardware-free regression checks. Historical research-only
programs and private input data are not required to build or run CuePoint.
