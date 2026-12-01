# Experimental fleet routing

Penumbra can compare resident-first and quality-adjusted ordering inside its existing automatic executor route. Omit `experimental_fleet` or set its mode to `off` to preserve the current route and skip evidence reads. An isolated daemon can set `mode: shadow` to record proposed decisions alongside the existing selection, or `mode: apply` to use the experimental ordering.

The experiment considers local seats already admitted by the current coding preferences, hard eligibility, bias, pressure and shared-runtime filters. It runs on generic executor dispatches. In shadow mode, a native workflow that dispatches to the generic executor also records a proposal for the eligible coding cohort. The workflow keeps its regular route and fallback order. Explicit pins, permission-profile dispatches, tool-free requests and non-executor roles retain their existing routes. The current owner retains responsibility for lifecycle, retries, generation, leases and physical capacity at dispatch. A fresh complete snapshot with no admissible local candidate returns the existing hard-constraint refusal with per-seat reasons. The offline policy can model waiting and explicitly authorized Devin escalation. Live Devin routing uses the existing eligibility, quota and budget mechanisms.

## Isolated setup

Add an `experimental_fleet` object to the isolated daemon's `router.yaml`.

```yaml
experimental_fleet:
  mode: shadow
  policy: resident_first
  snapshot_path: /absolute/path/to/fleet-evidence.json
  max_age_seconds: 30
  seat_bindings:
    isolated-pi-acp:
      dispatch_model: isolated-owner/fixture.gguf
      owner: isolated-owner
      model: fixture.gguf
      runtime_revision: verified-runtime-commit
      profile_digest: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
```

Use `quality_adjusted` for P2. The top-level router mode must be `auto` for the existing coding preference path to run. Keep the snapshot and both input files in a private local directory controlled by the isolated operator. The publisher joins trusted retained evidence and makes no network calls. Keep the owner responsible for model lifecycle and actual admission.

For an ACP seat, configure an exact `seat_bindings` entry. Replace the example values with the owner observation and the seat's current ACP `options.model`. `dispatch_model` is the configured ACP model selector and `model` is the serving alias. The exact owner, runtime revision, and launch digest must match the snapshot. A changed dispatch selector leaves the baseline in force.

For an isolated managed Llamactl owner that supports native generation capture, collect read-only evidence with `llamactl residency status --node <owner> --json --include-generations`. Use `bun scripts/fleet-owner-feed.ts capture.json` to project owner status with verified runtime bindings and a separate same-generation inference receipt. Use `bun scripts/fleet-evidence-calibrate.ts observations.json` for independently graded workload data. The scripts validate the input shapes and emit the publisher's input documents to stdout.

```sh
bun scripts/publish-fleet-evidence.ts \
  --owner /absolute/path/to/owner.json \
  --measurements /absolute/path/to/measurements.json \
  --output /absolute/path/to/fleet-evidence.json \
  --max-age-seconds 30
```

Use the exported `FleetOwnerFeedSchema` and `FleetMeasurementFeedSchema` to validate inputs. Both files use `schemaVersion: 1`. Every row binds the exact registered `seat`, authenticated `owner`, exact served `model`, `runtimeRevision`, and SHA-256 `profileDigest`. The owner feed has a top-level `candidates` array. Each row includes `resourceGroup`, `residency` (`resident` or `cold`), `observedAtMs` in Unix epoch milliseconds, `admission` (`available`, `blocked`, or `unknown`), `contextWindowTokens`, `maxOutputTokens`, `capabilities`, and an `artifact` identifying the captured owner observation. Include `tool_use` only with known tool support. Direct HTTP ordering checks the exact model declared in `options.model`. An ACP seat needs its exact dispatch selector and its owner, serving alias, runtime revision and launch digest in `seat_bindings`. A catalog health check supplies no dispatch identity. Apply retains baseline ordering for a missing or mismatched binding. Shadow excludes the affected candidate from its proposal.

A resident requires an exact `generationId` and a recent `generation` receipt containing `owner`, `model`, `runtimeRevision`, `profileDigest`, `generationId`, `observedAtMs`, `outcome`, and `artifact`. Use `outcome: passed` only after the same incarnation returned a successful generation with verified identity. A listening port, catalog entry, or process status cannot supply that receipt. A cold profile requires explicit recent `qualification` with the same fields except `generationId`. It also requires an exact owner observation proving that a cold attempt is admissible now. If the available owner API shows only status or a catalog, leave admission as `unknown` and omit the proof. The publisher does not acquire a lease, wake a model, or run a generation probe.

The measurement feed has a `workloads` object keyed by the existing task types. Each workload has `candidates` and an optional `deadlineMs`. Candidate rows include the same identity fields plus `queueMs`, `switchMs`, `prefillMs`, `executionMs`, `validationMs`, `retryMs`, an `artifact` pointing to retained measured work, and optional `quality` with `accepted` and `attempted` counts. Supply matched, independently graded quality data and omit `quality` where evidence is missing. Use `queueMs: 0` for an immediately available candidate when a historical delay cannot describe its current queue. Positive queue delay excludes the candidate from live ordering because immediate dispatch has no future slot reservation. Resident rows carry zero switch cost. A known cold profile requires a measured positive switch duration to remain admissible in the experiment.

The command accepts regular input files up to 2 MiB each and writes one private snapshot up to 256 KiB using an atomic same-directory rename. It records the oldest admitted source timestamp and per-seat provenance. It reports rejected or unverified rows in its JSON summary. Malformed inputs leave the previous snapshot in place without extending its freshness. Valid inputs with missing, stale, or mismatched owner observations omit those rows and can produce an incomplete or empty snapshot. Shadow lists missing seats as `experimental_fleet_missing_seat` and can propose a seat with complete evidence from the remaining cohort. Unknown owner admission or unverified generation preserves the baseline in apply mode. A freshly verified generation failure excludes that candidate. The router preserves its baseline on missing, malformed, incomplete, stale or future-dated evidence. The owner checks readiness and reservation state even for a fresh positive sample.

P1 chooses resident local work first, orders by predicted completion time within that tier and retains baseline order for ties. P2 estimates acceptance using a Beta(4,4) prior and sums queue, switch, prefill, execution, validation and retry time. It changes an eligible measured baseline only for a predicted gain of at least 10 percent. Missing comparable quality retains the eligible baseline or resident-first order if no baseline is available. These thresholds are experimental and should be checked in replay.

## Check the native workflow route

In an isolated project with an authorized executor, invoke `workflow.run` for `penumbra-fanout` with one generic `executor` task and a task type covered by the snapshot. Keep existing trust and project requirements. The workflow result supplies the handoff ID for the routing decision row. Compare the row's `selected_agent` with its `experimental_fleet_proposed` factor and the actual handoff target. The `experimental_fleet_candidate` factors carry structured reasons and estimates for each scored seat.

Use a current generation receipt from an already-resident isolated owner. Capture native generation status before and after the checked inference, and confirm the workload, launch digest and generation ID agree on both captures. Use the later capture for publication. Keep raw receipts, owner status and the evidence snapshot in the isolated private directory.

Set `mode: off` or remove `experimental_fleet`, then reload the isolated daemon. A subsequent workflow run should retain its existing route and produce zero experimental fleet factors.
