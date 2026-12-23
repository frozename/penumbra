# Prefer expiring credit

Penumbra can prefer included seats whose prepaid credit pool would otherwise expire unspent. The policy only raises the score of seats that a role route already admits. It never widens a project allowlist, never admits a seat that another filter removed, never selects a paid seat and never replaces admission by the credit gateway. The gateway still decides whether each request may spend credit.

The policy is off by default. Omit `prefer_expiring_credit` from `routing.yaml`, or set `mode: off`, and routing is unchanged. Penumbra does not read the status file and adds no factors.

## Configuration

Add a `prefer_expiring_credit` block to `routing.yaml`.

```yaml
prefer_expiring_credit:
  mode: capable_roles
  status_path: /absolute/path/to/credit-status.json
  max_age_seconds: 300
  max_boost: 2
  pools:
    example-pool: [included-review-seat, included-coding-seat]
```

- `mode` is `off` (default) or `capable_roles`.
- `status_path` is the absolute path of the credit status snapshot. It is required when the mode is not `off`.
- `max_age_seconds` is how old the snapshot may be before Penumbra ignores it. The default is 300 and the maximum is 3600.
- `max_boost` caps the score multiplier. It must be greater than 1 and at most 2, the same ceiling as a manual routing bias. The default is 2.
- `pools` maps each pool id to the seats that spend from it. At least one pool is required when the mode is not `off`. A seat can belong to only one pool.

## Status snapshot

Penumbra makes no network calls for this policy. An operator job publishes the snapshot from the credit gateway's status and writes it to `status_path`, ideally with an atomic same-directory rename. The file must be a regular file of at most 64 KiB.

```json
{
  "schema_version": 1,
  "observed_at": "2030-01-01T12:00:00Z",
  "pools": [
    {
      "pool_id": "example-pool",
      "available": true,
      "usable_nanos": "4000000000",
      "held_nanos": "0",
      "expires_at": "2030-01-08T00:00:00Z",
      "admission_cutoff_at": "2030-01-07T23:00:00Z",
      "burn_rate_nanos_per_day": "300000000"
    }
  ]
}
```

Amounts are non-negative integer strings in nanos. Timestamps are UTC with a `Z` suffix. `burn_rate_nanos_per_day` is optional: it is the pool's recent spend averaged over a trailing window. Unknown keys, duplicate pool ids or more than 100 pools make the snapshot invalid.

Penumbra treats the snapshot as unknown when it is missing, unreadable, invalid, older than `max_age_seconds`, or dated more than 60 seconds in the future. A configured pool that the snapshot does not report is also unknown. Unknown credit never produces a boost.

## How the boost is derived

For each configured pool, Penumbra uses the earlier of `admission_cutoff_at` and `expires_at` as the cutoff. It projects the unspent credit at the cutoff as usable minus held minus the burn rate multiplied by the time remaining, floored at zero. Without a reported burn rate the projection is usable minus held, and the pool reports the basis `no_burn_rate_reported`.

A pool produces no boost when it has held credit, when it is unavailable, when it has no usable balance, once the cutoff has passed, or when nothing is projected to remain unspent. The gateway reports a pool with an attempt in flight as unavailable with zero usable credit, so Penumbra checks the hold first and reports `pool_held` rather than an outage. Withholding the boost while an attempt is in flight keeps new work from queuing behind it. Otherwise the boost is `1 + (max_boost - 1) × projected / usable`, capped at `max_boost`. The boost expires at the cutoff.

A seat in an eligible pool is boosted only when all of the following hold:

- it is priced as a subscription seat (`pricing_mode: subscription`);
- it holds the requested role;
- it is among the candidates the route admitted after project scope and closed-role filtering;
- for an editing route (role `executor` or `implementer`, or task type `implement_small`, `implement_substantial`, `debug_diagnose` or `smoke_test`), it can write files: `options.fsWriteTextFile` is `true` and its adapter is not text-only;
- the request is not local-only.

The boost reaches the scorer as an agent boost bias, the same mechanism as `routing_bias_set`. Scores remain clamped to the usual range. Like a manual boost, it only changes the order of seats that already have ranked local history.

## Turning it on

1. Publish a fresh snapshot to `status_path`.
2. Set `mode: capable_roles` and list the pools and seats.
3. Clear any hand-set boost biases that steer toward the same seats, so the two do not overlap. Use `routing_bias_list` and `routing_bias_clear`.
4. Run `daemon_reload_config`.

A new `routing.yaml` key needs a daemon built from a source revision that knows it. Rebuild scoped daemons from the same revision before enabling the block there.

## Checking that it is live

`GET /routing/credit-policy` returns the evaluated view. It reports `mode`, whether the policy is `active`, the snapshot freshness and, for each pool, the reason, boost, cutoff, projection and per-seat eligibility. Seats that cannot be boosted carry `excluded_reason` `unknown_seat`, `paid_seat` or `no_capable_role`. The route returns `mode: off` when the policy is disabled.

When the task router records a routing decision, a boosted route adds a `<seat>.expiring_credit` factor, a reason on each boosted alternative and an explanation naming the pool, boost and cutoff. While any configured pool is unknown, each recorded decision carries a `credit_status_unknown` factor naming the snapshot state and those pools. With the task router off, no routing decision row is written. Use `GET /routing/credit-policy` instead.

## Limitations

- Seats without ranked local history for the role gain nothing from the boost.
- Chain-start fallback selection after a failed first attempt is not boosted.
- The policy does not write the snapshot. A stale or missing snapshot turns the policy into a no-op.

## Rollback

Set `mode: off` or remove the `prefer_expiring_credit` block, then run `daemon_reload_config`. Routing returns to its previous behaviour immediately. No stored state needs cleanup.
