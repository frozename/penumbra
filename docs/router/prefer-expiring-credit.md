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

Penumbra makes no network calls for this policy and holds no credit gateway credential. It reads a snapshot file that a separate status publisher writes to `status_path`, ideally with an atomic same-directory rename. The file must be a regular file of at most 64 KiB.

No publisher ships with Penumbra yet. The intended publisher reads the gateway's included status through llamactl, which already holds the status credential and derives each pool's admission cutoff, and writes this file. Until a publisher runs, the snapshot is missing, every pool reads as unknown and the policy boosts nothing.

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

Penumbra treats the snapshot as unknown when it is missing, unreadable, invalid, older than `max_age_seconds`, or dated more than 60 seconds in the future. A configured pool that a fresh snapshot does not report is also unknown, with the cause `pool_not_reported`. Unknown credit never produces a boost.

## How the boost is derived

For each configured pool, Penumbra uses the earlier of `admission_cutoff_at` and `expires_at` as the cutoff. It projects the unspent credit at the cutoff as usable minus held minus the burn rate multiplied by the time remaining, floored at zero. Without a reported burn rate the projection is usable minus held, and the pool reports the basis `no_burn_rate_reported`.

A pool produces no boost when it has held credit, when it is unavailable, when it has no usable balance, once the cutoff has passed, or when nothing is projected to remain unspent. The gateway reports a pool with an attempt in flight as unavailable with zero usable credit, so Penumbra checks the hold first and reports `pool_held` rather than an outage. Withholding the boost while an attempt is in flight keeps new work from queuing behind it. Otherwise the boost is `1 + (max_boost - 1) × projected / usable`, capped at `max_boost`. The boost expires at the cutoff.

A seat in an eligible pool is boosted only when all of the following hold:

- it is priced as a subscription seat (`pricing_mode: subscription`);
- it holds the requested role;
- it is among the candidates the route admitted after project scope and closed-role filtering;
- for an editing route (role `executor` or `implementer`, or task type `implement_small`, `implement_substantial`, `docs_mechanical`, `debug_diagnose` or `smoke_test`), it can write files: `options.fsWriteTextFile` is `true` and its adapter is not text-only;
- the request is not local-only;
- the request is not a retry under a parent handoff that the provider's classifier declined;
- the caller did not withhold the preference for the chain (see below);
- new work would not queue behind work already running (see below).

The boost reaches the scorer as an agent boost bias, the same mechanism as `routing_bias_set`. Scores remain clamped to the usual range. Like a manual boost, it only changes the order of seats that already have ranked local history.

### Work already running or queued

The snapshot shows a hold only after the publisher next runs, so several routes made within seconds of each other would all read the same unheld pool. Penumbra therefore also counts its own work, the same way the claim gate counts it: dispatched handoffs and live-terminal handoffs, plus handoffs already approved or redirected to a seat but not yet claimed.

A chain start writes its handoff a short while after it routes. So that chain starts issued in parallel, such as a fan-out, still see each other, each one holds an in-process reservation on its routed seat from routing until the start returns, whether it succeeds or is refused. Reservations count like queued handoffs. A reservation that is never released lapses after five minutes, and a daemon restart clears them all. A parallel fan-out therefore sends at most one start to a boosted seat.

A boost is withheld when:

- any seat of the pool has such work, which Penumbra treats like a reported hold; or
- a concurrency cap over the seat (its `capacity_group`, its own `max_in_flight`, or its provider's `max_in_flight` in quotas) is already full, counting queued and starting work, even when a seat outside the pool fills it.

A withheld boost is not an exclusion. The seat is still ranked on its own history; it simply gets no credit preference until the work ends.

### Withheld by the caller

A caller can withhold the preference for one chain by sending `expiring_credit: "withhold"` on `POST /chains/start` (also the MCP `chain_start` tool) or on a `POST /tasks` filing. A task filing of any kind accepts and stores the field, but only an orchestrate task's dispatch routes through the policy, so it is the only kind it changes. That chain's role routes then rank as with the policy off: every boost the route would have applied is withheld, and a recorded routing decision carries a `<seat>.expiring_credit_withheld` factor with the reason `caller withheld: project policy`. `"withhold"` is the only value. Any other value is refused with 400, so the field can only withhold; it never adds a seat, a pool, a boost or a role. A request without it routes exactly as before.

The withhold is stored on the handoff (the `expiring_credit` column, presented on `GET /handoffs/:id`), on the task and on a plan, and every later hop keeps it:

- a chain hop (`POST /handoffs`) under a withheld parent, or in a conversation where any hop is withheld;
- a chain start with a withheld `parent_handoff_id` (a retry or a child dispatch), or a later start in the same `conversation_id`;
- a dispatch made from inside a withheld dispatch, named by the ambient `x-penumbra-handoff-id` header the MCP server sends: a `POST /chains/start`, a `POST /tasks` filing, every chain a `workflow_run` workflow starts, an ad-hoc maestro session's task and chain, and every task a `plan_start` plan fires (the plan row stores the withhold until the sweeper files them);
- the chain an orchestrate task starts, on every dispatch or re-dispatch of the task, and a child task filed under it.

No request can clear it. `GET /health` reports `features.expiring_credit_withhold: true`, and the contract handshake lists `expiring_credit_withhold`, on every daemon that accepts the field.

## Turning it on

1. Make sure a status publisher writes a fresh snapshot to `status_path`. Without one the policy does nothing.
2. Set `mode: capable_roles` and list the pools and seats.
3. Run `daemon_reload_config`.
4. Call `GET /routing/credit-policy`. Continue only when `status.state` is `fresh` and each pool shows a reason other than `credit_status_unknown`.
5. Save the hand-set boosts before you clear them. For each entry under `hand_set_boosts`, record its `agent`, `weight` and `expires_at`, and keep the matching `routing_bias_list` entry for its `reason`. Rollback needs this record.
6. Clear those biases with `routing_bias_clear`, by `bias_id`. While both exist they multiply on the same seat, and a hand-set boost does not end at the admission cutoff.

Keep the hand-set biases until step 4 passes. While the status is unknown the policy adds no boost, so clearing them earlier removes the only preference in place. If the publisher later stops, the policy goes quiet again and the hand-set biases are not restored; recreate them from the step 5 record as in Rollback.

A new `routing.yaml` key needs a daemon built from a source revision that knows it. Rebuild scoped daemons from the same revision before enabling the block there.

## Checking that it is live

`GET /routing/credit-policy` returns the evaluated view. It reports `mode`, whether the policy is `active`, the snapshot freshness and, for each pool, the reason, boost, cutoff, projection and per-seat eligibility. Seats that cannot be boosted carry `excluded_reason` `unknown_seat`, `paid_seat` or `no_capable_role`. `hand_set_boosts` lists active agent-scoped boost biases on pool seats, each with its pool, weight and expiry. Provider-scoped biases are not listed. The route returns `mode: off`, no pools and no hand-set boosts when the policy is disabled. The view is per pool; it does not show per-route withholding for running work.

When the task router records a routing decision, a boosted route adds a `<seat>.expiring_credit` factor, a reason on each boosted alternative and an explanation naming the pool, boost and cutoff. A withheld boost adds a `<seat>.expiring_credit_withheld` factor and alternative reason that name the pool and why: the count of running, queued or starting work, the full cap, a classifier-declined parent, or the caller's withhold. When a pool's credit is unknown and one of its seats could have been boosted on this route, the decision carries a `credit_status_unknown` factor naming the cause (`missing`, `invalid`, `stale`, `future_dated` or `pool_not_reported`) and those pools. Routes that no pool seat could take carry no credit factors. With the task router off, no routing decision row is written. Use `GET /routing/credit-policy` instead.

## Limitations

- Seats without ranked local history for the role gain nothing from the boost.
- Chain-start fallback selection after a failed first attempt is not boosted. The fallback still never picks a seat outside its project allowlist.
- A retry under a parent the provider's classifier declined is routed without any boost, exactly as with the policy off. Otherwise a boost could put it on a project-scoped seat that the decline fallback must then leave, and chain start would refuse it with `scoped_fallback_denied`. An exact dispatch to a scoped seat is still refused that way, with the policy on or off.
- A withheld chain start still reserves a slot on the seat it routes to. A withheld dispatch that lands on a pool seat by its own ranking therefore counts in that pool's queue view, as a classifier-declined retry does, which only makes other routes more conservative.
- The caller's withhold follows the ambient `x-penumbra-handoff-id` header and the stored lineage (parent handoff, conversation, parent task, plan). A worker token that sends no header is not matched to the dispatches it holds, unlike the isolation requirement.
- Slot reservations live in the daemon process and cover chain starts only. A handoff created as a chain hop is written in the same step as its route, so it needs none; it counts once it is approved.
- The policy does not write the snapshot, and no publisher ships yet. A stale or missing snapshot turns the policy into a no-op.
- The policy does not clear hand-set biases itself. It lists them under `hand_set_boosts`.

## Rollback

1. Set `mode: off` or remove the `prefer_expiring_credit` block, then run `daemon_reload_config`. The policy stops adding boosts immediately.
2. If you cleared hand-set boosts in step 6 of "Turning it on", recreate them from the step 5 record. For each one, call `routing_bias_set` with `scope: agent`, `value` set to the recorded agent, `mode: boost`, the recorded `weight` and `reason`, and the recorded `expires_at` if it is still in the future (otherwise a new expiry or `ttl_seconds`). Until you do, the included seats have no preference at all.

The policy writes no stored state, so nothing else needs cleanup.
