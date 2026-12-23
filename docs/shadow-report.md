# Strict heavy-jobs shadow report

```sh
penumbra heavy-jobs shadow-report --strict --repo app --repo worker \
  --since 2026-09-14T00:00:00Z --until 2026-09-15T00:00:00Z \
  --gufo-json ./decode-evidence.json --json
```

Repeat `--repo NAME` for each required repository. Names are exact and must be
unique. Supply each flag and its value as separate arguments. The timestamps
must be valid UTC ISO-8601 instants ending in `Z`, with optional fractional
seconds. The report includes rows at `--since` and excludes rows at `--until`.
It reads the full window in one SQLite read snapshot. Omit `--json` for a human
report. Strict mode uses fixed thresholds and accepts only the options shown.
Exit status is 0 for PASS, 1 for a failed gate or insufficient evidence, and 2
for invalid usage.

Each requested repo needs at least 300 comparable pairs. A pair is comparable
when both sides ran, including timeouts, and both have integer return codes.
Within a repo, at least 99% of comparable pairs must agree on the return code.
The nearest-rank p50 and p90 of the paired differences
(`sandbox.durationMs - testhost.durationMs`) must be at most 1,000 ms and
2,100 ms respectively. At least 99% of comparable pairs must have a sandbox
cache hit, with known cache evidence for every comparable pair. At most 2% of
testhost-ran rows may have a sandbox skip or deferral. Any return code 133
on either side in the selected rows fails the repo. Missing required repo,
outcome, return code, duration, or cache evidence blocks PASS.

Supply a local JSON file with the operator's completeness attestation and
matched decode observations for the same window. The CLI validates the
supplied evidence. It reads no telemetry from a service.

```json
{
  "since": "2026-09-14T00:00:00.000Z",
  "until": "2026-09-15T00:00:00.000Z",
  "complete": true,
  "baseline": [
    { "workload": "heavy-tests", "model": "example-model", "slots": 2, "tps": 100 },
    { "workload": "typecheck", "model": "example-model", "slots": 4, "tps": 80 }
  ],
  "measured": [
    { "workload": "heavy-tests", "model": "example-model", "slots": 2, "tps": 90 },
    { "workload": "typecheck", "model": "example-model", "slots": 4, "tps": 88 }
  ]
}
```

The baseline and measured arrays must contain the same nonempty set of unique
`(workload, model, slots)` groups. Use nonempty workload and model names, a
positive integer active-slot count, and positive finite tokens per second (TPS)
on both sides. For every group, measured divided by baseline TPS must be within
`[0.90, 1.10]` inclusive. The file contains only the fields in the example.
The comparison uses the canonical decimal representations of the parsed TPS
numbers. The reported `decode_ratio` is an approximate numeric display; use
the group status for the verdict. It is null when a finite ratio rounds inside
the bounds despite failing the exact comparison, or when division overflows.
