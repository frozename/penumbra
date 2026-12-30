# Inference scope

A start can ask that all of its inference stays on local seats. The request
field is `inference_scope: "local_only"`. Leaving it out means unrestricted,
and the daemon routes the start exactly as it did before the field existed.

## Where it is accepted

| Route | Field | Notes |
| --- | --- | --- |
| `POST /chains/start` | `inference_scope` | The chain, every hop and every child start inherit it. |
| `POST /tasks` | `inference_scope` | The scope is stored with the task. An orchestrate task starts its chain local_only. |
| `POST /reviews` | `inference_scope` | It applies to the reviewer seat. A review of a local_only implementer inherits it. |

The schema is `InferenceScopeSchema` in
`packages/api-contract/src/inference-scope.ts`. The daemon side is
`packages/daemon/src/routes/inference-scope.ts`.

## How it is carried

The handoffs table has no column for the scope. The carrier is a creation-time
`dispatch.inference_scope` dispatch event, the same shape the isolation
requirement uses. Each hop and child start copies it forward.
`GET /handoffs/:id` and the chain read routes attach it to the row as
`inference_scope`. Retention never prunes the event. `POST /dispatch-events`
refuses the kind with 403 `inference_scope_forbidden`, so only the daemon
writes it.

A scope is never lowered. The daemon combines every source of a scope with
"the stricter applies": the request field, the parent handoff, the
conversation and the starter's own dispatch. If an explicit `"unrestricted"`
meets a local_only inheritance, the daemon answers 400
`inference_scope_lowering` with `parent_handoff_id` and
`parent_inference_scope`. That includes a `POST /chains/start` that declares a
local_only dispatch as its ambient handoff and names `"unrestricted"`.

Starts made on a caller's behalf inherit the caller's ambient scope the same
way the isolation requirement does:

- `maestro_session_start_adhoc` records it on the filed task and its chain. A
  non-local `agent_id` is refused 422 `inference_scope_refused` and nothing is
  filed.
- `plan_start` records it on the plan id. The plan-runtime sweeper copies it
  onto each task it fires.
- every chain a workflow run or trigger starts through its context is
  local_only. An explicit `"unrestricted"` there is raised, not honoured.

## Routing

A local_only dispatch considers only seats whose pricing_kind is `local`. It
never routes to another seat.

| Case | Answer |
| --- | --- |
| The exact named seat is not local | 422 `inference_scope_refused` with the `agent` |
| A role has no eligible local seat | 503 `no_local_seat` with the `role` and a `reason` |

Every re-pick path keeps the scope:

- the classifier-decline fallback (reason `classifier_decline_no_local_fallback`)
- the sub-dispatch pressure fallback (reason `pressure_fallback_no_local_seat`).
  The pressure caps themselves read the parent and target seats from the full
  config, so a local_only child meets the same caps as one without the field.
- the silent-failure retry in the worker. It picks only a local alternate. With
  none, it logs `no_local_seat` and does not retry.
- hop and child starts
- the orchestrate reactor. A task with no local eligible seat fails with
  `no_local_seat` and starts nothing.

## Contract

`features.inference_scope` on `/health` is always `true`. The handshake always
lists `inference_scope`. It first appears in contract `0.8.0`
(`docs/operations/contract-handshake.md`).

## Rollback

Revert the change. Stored `dispatch.inference_scope` events are inert to a
daemon that does not know the kind. After a revert the three starts differ.
`POST /chains/start` has a non-strict schema, so it drops the field and the
chain routes unrestricted. `POST /tasks` and `POST /reviews` have strict
schemas, so they refuse a body that carries the field with 400 (`invalid_input`
and `validation_error`). Any caller that relies on local_only should first
check `features.inference_scope`.
