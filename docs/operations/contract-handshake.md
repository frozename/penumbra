# Contract handshake and platform subset

Runbook for the `/health` contract block (`PENUMBRA_CONTRACT_HANDSHAKE`) and
the platform subset fixtures published with it. A client reads the block to
learn which API contract version the daemon serves and which contract features
are on, before it relies on any other route.

## What it does

With the flag on, `GET /health` adds one block:

```json
{
  "contract": {
    "version": "0.12.0",
    "features": [
      "attribution",
      "start_idempotency",
      "chain_continue",
      "expiring_credit_withhold",
      "isolation_requirement",
      "on_demand_review",
      "on_demand_review_isolation",
      "inference_scope",
      "sandbox_lease_events",
      "artifact_manifest",
      "content_review"
    ]
  }
}
```

- `version` is `API_CONTRACT_VERSION` from `packages/api-contract/src/index.ts`.
- `features` lists the contract features the daemon has fully enabled, in a
  fixed order. The names are the keys of the `/health` `features` block:

  | Name | Listed while |
  | --- | --- |
  | `attribution` | `PENUMBRA_START_ATTRIBUTION=1` |
  | `start_idempotency` | `PENUMBRA_START_IDEMPOTENCY=on` (not `shadow`: shadow stores keys but never replays) |
  | `chain_continue` | `PENUMBRA_CHAIN_CONTINUE_ENABLED=1` (`POST /conversations/:id/turns`, `docs/operations/conversation-turns.md`) |
  | `expiring_credit_withhold` | Always: starts and orchestrate task filings accept `expiring_credit: "withhold"` (`docs/router/prefer-expiring-credit.md`) |
  | `isolation_requirement` | Always: `POST /chains/start` honours `isolation_requirement: "none" \| "t1_required"` and `POST /tasks` its raise-only `isolation_requirement_raise` (copied to every hop and child, never lowered) |
  | `on_demand_review` | `PENUMBRA_ON_DEMAND_REVIEW=1` (`POST /reviews`, `docs/operations/on-demand-review.md`) |
  | `on_demand_review_isolation` | `PENUMBRA_ON_DEMAND_REVIEW=1`: `POST /reviews` honours `isolation_requirement` with the `POST /chains/start` rules |
  | `inference_scope` | Always: `POST /chains/start`, `POST /tasks` and `POST /reviews` honour `inference_scope: "local_only"` (`docs/operations/inference-scope.md`) |
  | `sandbox_lease_events` | Always: `POST /dispatch/events` accepts `sandbox.lease_acquired` and `sandbox.lease_released` from the worker holding the handoff, with strict payloads (`docs/operations/remote-heavy-jobs.md`, "Lease identity events") |
  | `artifact_manifest` | `PENUMBRA_ARTIFACT_MANIFEST=1` (`GET /handoffs/:id/artifact-manifest` and `GET /handoffs/:id/artifact-blob`, `docs/operations/artifact-manifest.md`) |
  | `content_review` | `PENUMBRA_CONTENT_REVIEW=1` with `PENUMBRA_ON_DEMAND_REVIEW=1` and `PENUMBRA_ARTIFACT_MANIFEST=1`: `POST /reviews` takes a content target (`docs/operations/on-demand-review.md`, "Content target") |

  The list is open. A client ignores names it does not know, and treats a
  name that is missing as off.
- A daemon whose `/health` has no `contract` block (an older build, or this
  flag off) has an unknown contract version. A client then uses only the read
  routes it already relied on before the handshake existed.
- `/health` stays unauthenticated. The block carries the version and feature
  names only, never a setting value, path or credential.
- The schemas are `HealthContractSchema`, `ContractFeatureSchema` and
  `CONTRACT_FEATURES` in `packages/api-contract/src/health.ts`. The daemon
  side is `packages/daemon/src/routes/contract-handshake.ts`.

There is no schema migration and nothing is stored.

## Flag

| Value | Behaviour |
| --- | --- |
| `0` or unset (default) | `/health` is unchanged: no `contract` block. |
| `1` | `/health` adds the `contract` block. |

Use exactly `0` or `1`. The daemon setting reads anything else as off and logs
`invalid PENUMBRA_CONTRACT_HANDSHAKE=<value>, using default` when it starts.
The daemon reads the flag when it starts
(`services.settings.contractHandshake`), so a change needs a daemon restart.

## Platform subset

`packages/api-contract/src/platform-subset.ts` (`PLATFORM_SUBSET`) lists the
routes the platform adapter depends on: `/health`, `POST /chains/start`,
`POST /conversations/:id/turns`, `POST /tasks` and
`POST /maestro/sessions/adhoc` and `POST /reviews` with their
`Idempotency-Key` replays,
`GET /chains?attribution.session=`, `GET /handoffs/:id`,
`GET /handoffs/:id/artifact-manifest` and `GET /tasks/:id`, and the content
target of `POST /reviews`.
For each it names the response fields the adapter reads and the contract
features the response needs. `packages/api-contract/fixtures/platform/`
holds one example response per route and `manifest.json`, the same subset as
JSON Schema, for clients that vendor the fixtures; its `README.md` explains
the layout.

CI keeps the three in step:

- `packages/api-contract/test/platform-subset.test.ts`: each fixture parses
  through its subset schema unchanged and shows every subset field and nothing
  else; every subset field is required; the manifest matches the subset and
  `API_CONTRACT_VERSION`.
- `packages/daemon/test/routes/platform-subset.test.ts`: the real route
  handlers answer every subset route with its status and shape, so removing or
  retyping a subset field in the daemon fails CI. The two chain start replays
  are checked again after a restart that lost the stored response, when the
  daemon rebuilds them from the handoff.

The subset is first published at `0.4.0`, the version that added
`POST /conversations/:id/turns` and `chain_continue`; no daemon advertised a
version before the handshake, so `0.4.0` is the first one a client can see.
`0.5.0` adds `expiring_credit_withhold`: `features.expiring_credit_withhold`
on `/health` and the stored `expiring_credit` on `GET /handoffs/:id`.
`0.6.0` adds `isolation_requirement`: `features.isolation_requirement` on
`/health`, and `POST /chains/start` lists it among the features it needs.
`0.7.0` adds `on_demand_review` and `on_demand_review_isolation`: both
`/health` features, and `POST /reviews` with its replay.
`0.8.0` adds `inference_scope`: `features.inference_scope` on `/health`,
the stored `inference_scope` on `GET /handoffs/:id`, and `POST /chains/start`,
`POST /tasks` and `POST /reviews` list it among the features they need.
`0.9.0` adds `sandbox_lease_events`: `features.sandbox_lease_events` on
`/health`, and `POST /chains/start` lists it among the features it needs, so
a client knows the dispatches it starts may report their sandbox leases.
`0.10.0` adds `artifact_manifest`: `features.artifact_manifest` on `/health`
and `GET /handoffs/:id/artifact-manifest`, which needs it. The blob route
answers bytes, not JSON, and is not in the subset.
`0.11.0` adds `content_review`: `features.content_review` on `/health` and
`POST /reviews` with a content target (route id `reviews.create.content`),
which needs it, the on-demand review features, `inference_scope` and
`artifact_manifest`. The answer is the patch target's.
`0.12.0` adds the project and workspace-context types in
`packages/api-contract/src/projects.ts` (docs/non-git-project-contexts.md).
No route serves them yet, no feature is added, and the subset routes and
schemas are unchanged; only `contract_version` moves in
`fixtures/platform/manifest.json` and `contract.version` in
`fixtures/platform/health.json`.
To change the subset on purpose, bump `API_CONTRACT_VERSION`, update the
fixtures, and regenerate the manifest:

```bash
bun packages/api-contract/bin/write-platform-manifest.ts
```

## Activation

Activation on a deployed daemon is a separate, approved step; merging does
not activate it. The flag is independent of the schema 50 cutover, but the
features it lists are only on after their own activation
(`docs/operations/attribution-idempotency-events.md`).

1. Set `PENUMBRA_CONTRACT_HANDSHAKE=1` in the daemon environment.
2. A new config key means the scoped worker units are rebuilt from the daemon
   source before they are switched (operator note for each promotion).
3. Restart the daemon in the approved window.

## How to see it is live

```bash
export ROOT="${PENUMBRA_STORAGE_ROOT:?set the storage root}"
PORT=$(cat "$ROOT/port")
curl -fsS "http://localhost:$PORT/health" | jq '{features, contract}'
# {"features": {"attribution": false, "start_idempotency": "off", "chain_continue": false,
#               "expiring_credit_withhold": true, "isolation_requirement": true,
#               "on_demand_review": false, "on_demand_review_isolation": false,
#               "inference_scope": true, "sandbox_lease_events": true,
#               "artifact_manifest": false, "content_review": false},
#  "contract": {"version": "0.12.0",
#               "features": ["expiring_credit_withhold", "isolation_requirement",
#                            "inference_scope", "sandbox_lease_events"]}}
```

`contract.features` lists `attribution` only while `features.attribution` is
`true`, `start_idempotency` only while `features.start_idempotency` is
`"on"`, `chain_continue` only while `features.chain_continue` is `true`, and
`on_demand_review` and `on_demand_review_isolation` only while both
`features` keys are `true`, `artifact_manifest` only while
`features.artifact_manifest` is `true`, and `content_review` only while
`features.content_review` is `true`, which needs all three of its flags.
`expiring_credit_withhold`, `isolation_requirement`, `inference_scope` and
`sandbox_lease_events` are always listed.
With the flag at `0` the `contract` key is absent.

## Rollback

Set `PENUMBRA_CONTRACT_HANDSHAKE=0` (or remove it) and restart the daemon.
`/health` loses the `contract` block and clients fall back to treating the
contract as unknown. Nothing is stored, so there is nothing to clean up.
`packages/daemon/test/routes/health-contract.test.ts` exercises the flag unset,
`0` and `1` on throwaway storage roots.
