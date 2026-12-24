# Shadow soak tooling

Two scripts support the shadow soak that comes before the cell cutover: a baseline comparison and an eligibility check. Both run offline. They read only the files you pass, print a report and set an exit status. They never contact a daemon, a node or any other service. Run them from the repository root. Sample inputs and their exact reports are in `scripts/shadow-soak/fixtures/`.

The inputs and reports describe a run on the target host. Keep them with the private soak record, not in this repository.

## Baseline comparison

```sh
bun scripts/shadow-soak/baseline-compare.ts --before before.json --during soak.json \
  --thresholds thresholds.json [--json]
```

`--before` is a benchmark result set taken before the cutover and `--during` is one taken during the soak. Each is a JSON file:

```json
{
  "schemaVersion": 1,
  "label": "before-cutover",
  "workloads": [
    {
      "workload": "check-standard/test",
      "runs": 400,
      "errors": 2,
      "windowSeconds": 3600,
      "latencyP50Ms": 1200,
      "latencyP90Ms": 2100
    }
  ]
}
```

`label` and `workload` are 1 to 128 printable ASCII characters without spaces. Workload names are unique, and both files must list the same set of workloads. `runs`, `windowSeconds` and both latencies are positive integers, `errors` is an integer from 0 to `runs`, and p90 is not below p50. Throughput is `runs` per hour of `windowSeconds`, and the error rate is `errors / runs` as a percentage.

The thresholds file states every tolerance. There are no defaults:

```json
{
  "schemaVersion": 1,
  "latencyP50MaxIncreasePct": 10,
  "latencyP90MaxIncreasePct": 15,
  "throughputMaxDecreasePct": 10,
  "errorRateMaxIncreasePoints": 0.5
}
```

Latency may rise and throughput may fall by at most the given percentage of the value before the cutover. The error rate may rise by at most the given number of percentage points. Values are non-negative, have at most two decimal places, and are at most 100 for throughput and error rate. A metric exactly at its limit passes. The comparison is exact. Displayed changes are rounded away from zero to two decimals, so a change shown equal to its limit is within it. Improvements always pass.

Exit status is 0 when every metric of every workload is within its limit, 1 when any metric is outside it, and 2 for invalid usage or an input file that does not match its format. `--json` prints the same report as JSON.

## Mismatch annotations and eligibility

```sh
bun scripts/shadow-soak/eligibility.ts --annotations soak.jsonl [--json]
```

The soak writes an annotation file as it runs, and the eligibility parser reads it. The file is JSON Lines, one record per line, appended in this order:

| Record | Written | Fields |
| --- | --- | --- |
| header | first, when the soak starts | `format` (`penumbra.shadow-soak.annotations`), `version` (`1`), `since` |
| `mismatch` | for each shadow lease whose exit status or result digest differs from host execution | `leaseId`, `at`, `host` and `shadow` (each `{ exitStatus, resultDigest }`), `explained`, optional `explanation` |
| `retirement` | for each lease retirement | `leaseId`, `at`, `reason`, `explained`, optional `explanation` |
| `containment_failure` | for each containment failure | `leaseId`, `at`, `detail` |
| `summary` | last, when the soak closes | `until`, `shadowLeases` |

Every record except the header carries a `type` field naming its kind. `shadowLeases` is the number of shadow leases compared with host execution in the window, matching or not. `exitStatus` is an integer from 0 to 255, and `resultDigest` is the lowercase SHA-256 hex digest of the side's normalized result. Hash both sides the same way. Either is `null` when that side produced none, for example a lease that timed out. Set `explained: true` only with an `explanation`. An `explanation` on an unexplained record is kept as a note. Timestamps are UTC, such as `2026-01-05T00:00:00Z`, with at most millisecond precision. `formatHeaderLine`, `formatAnnotationLine` and `formatSummaryLine` in `scripts/shadow-soak/annotations.ts` write validated lines in canonical form.

The parser fails closed. It refuses a file without the header or the summary (a soak that has not closed, or a truncated file), any record after the summary, blank lines, unknown record types or fields, a record outside the half-open window from `since` to `until`, a mismatch whose sides agree, a second mismatch or retirement record for the same lease, and more mismatch records than `shadowLeases`.

The soak is eligible for owner sign-off when all four criteria hold:

- the window from `since` to `until` is at least 7 days;
- there are no containment failures;
- there are no unexplained lease retirements;
- at least 99% of the compared shadow leases match host execution, that is, `shadowLeases` minus the mismatch records is at least 99% of `shadowLeases`.

An explained mismatch still counts as a lease that does not match. The report lists every mismatch, retirement and containment failure with its explanation, for the owner's review. A soak that compared no shadow leases is not eligible.

Exit status is 0 for `ELIGIBLE for owner sign-off`, 1 for `NOT ELIGIBLE`, and 2 for invalid usage or a file the parser refuses. `--json` prints the evaluation as JSON. Eligibility is not acceptance: the owner signs the soak off.

Once both scripts pass and the owner has signed the soak off, follow [Cutover to the cell executor](operations/remote-heavy-jobs.md#cutover-to-the-cell-executor).
