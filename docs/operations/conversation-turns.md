# Follow-up turns (`PENUMBRA_CHAIN_CONTINUE_ENABLED`)

Runbook for `POST /conversations/:id/turns`: a follow-up turn on a
conversation whose handoffs have all finished. The turn resumes the prior ACP
agent session when the agent supports `session/load`, and otherwise starts a
fresh session with the earlier turns replayed into its prompt. It ships behind
its own flag, off by default, and needs no schema change.

## What it does

```http
POST /conversations/<conversation_id>/turns
Idempotency-Key: <optional, see PENUMBRA_START_IDEMPOTENCY>
{ "message": "Now add the tests.", "resume": "prefer", "attribution": { ... } }
```

- The body is strict (`ConversationTurnRequestSchema` in
  `packages/api-contract/src/conversation-turns.ts`). `message` is 1 to
  100,000 characters after trimming. `resume` is `require`, `prefer`
  (the default) or `never`. `attribution` follows the start-route rules: it is
  read only from the shared token and only while `PENUMBRA_START_ATTRIBUTION`
  is on, and the conversation root's envelope still wins.
- Everything else comes from the conversation's latest handoff, so the body
  cannot redirect the turn: the agent (`to_agent`), project, trust mode, task
  type, hop cap, `use_worktree`, `isolated_install`, `open_pr_on_review`,
  permission profile, caller cwd, isolation requirement and the task class of
  the conversation's latest lane.
- The turn gets a new worktree. When the prior turn used one and its branch
  still exists in the daemon's checkout, the new worktree is cut from that
  branch (`branch_base`). Any probe failure other than git reporting the
  branch missing keeps the prior branch, because the worker that builds the
  worktree may see a different checkout. When git reports the branch missing:
  - the project's default base is used if that base already holds the prior
    work: `dispatch_land` recorded a `dispatch.landed` event for the prior
    handoff or its branch, or worktree-gc reaped the branch as landed (both
    delete a branch only once its commits are in the base);
  - the default base is also used if the prior turn never started
    (`last_dispatch_started_at` is unset), since it built nothing;
  - otherwise the turn is refused with `409 prior_branch_missing`, because
    the conversation's work went with the branch. Start a new chain in the
    conversation (`POST /chains/start` with its `conversation_id`) to go on
    without it.
- The answer is `201` with the chain start body plus a `continuation`
  summary:

  ```json
  {
    "conversation_id": "...",
    "handoff_id": "...",
    "continuation": {
      "continues_handoff_id": "...",
      "resume": "prefer",
      "planned": "resume",
      "agent_session_id": "...",
      "reason": null,
      "branch_base": "..."
    }
  }
  ```

  `planned` is what the daemon planned. What actually happened is reported by
  the worker as an `acp.session.continue` dispatch event (below).
- Refusals:

  | Status | `error.code` | When |
  | --- | --- | --- |
  | 400 | `invalid_json`, `validation_error` | The body is not JSON or fails the schema. |
  | 403 | `shared_token_required` | A worker credential called the route. |
  | 404 | `not_found` | The conversation has no handoffs. |
  | 409 | `conversation_active` | A handoff in the conversation is pending, approved, redirected or dispatched (`active_handoff_id` names it). Steer that turn instead. |
  | 409 | `conversation_not_continuable` | The latest handoff is a long-lived tick, workflow, analyzer or orchestrate dispatch. |
  | 409 | `resume_unsupported` | `resume` is `require` and the prior session cannot be resumed (`reason` says why). |
  | 409 | `prior_branch_missing` | The prior turn's branch is gone and its work never landed (`branch_name` names it). |

  The chain start's own refusals (seat gates, routing, budget, live worker)
  apply unchanged. One turn per conversation is admitted at a time in a daemon,
  so two concurrent follow-ups cannot both start.
- `Idempotency-Key` is honoured under `PENUMBRA_START_IDEMPOTENCY` in the
  chain start key namespace. The request hash covers the conversation id as
  well as the body. A replay answers `200` with the original body and
  `"idempotent": true`. The same key on `POST /chains/start`, or on this route
  for another conversation, answers `409 idempotency_key_reuse`. When the
  daemon stopped before it stored the response, the replay is rebuilt from
  the new handoff: its `continuation` from the turn's `dispatch.continuation`
  event and the handoff's `branch_base`. Dispatch-events retention never
  prunes that event, so the rebuild is complete for as long as the key
  exists. Only a turn whose event was pruned before that exemption (by an
  older daemon) is rebuilt without `continuation`; the daemon then logs
  `start_idempotency.replay_without_continuation`.

### The plan

The daemon looks up the prior handoff's newest `acp.session.start` dispatch
event, counted only when the worker that held the handoff posted it.

| `resume` | Prior session | `planned` | `reason` |
| --- | --- | --- | --- |
| `never` | any | `replay` | `resume_not_requested` |
| `prefer`, `require` | none recorded | `replay` | `no_agent_session` |
| `prefer`, `require` | `load_session` false | `replay` | `agent_without_session_load` |
| `prefer`, `require` | `load_session` true | `resume` | `null` |

`require` with a `replay` plan is refused with 409. When routing picks a
different seat than the prior agent, a `resume` plan becomes a `replay` with
`agent_changed` (or 409 under `require`).

The plan is the daemon-only `dispatch.continuation` event, written in the same
transaction as the new handoff. Every handoff read surface (`GET /handoffs`,
`GET /handoffs/:id`, `GET /handoffs/latest`, the handoff SSE stream) presents
it as `continuation` on that row. `POST /dispatch/events` refuses the kind from
every principal with `403 continuation_event_forbidden`.

The guard on the session a turn resumes is the read side: the plan counts only
an `acp.session.start` event whose `worker_id` is the worker that held the
prior handoff. Workers post dispatch events with the shared token, so that is
the path that matters. As defence in depth, while the flag is on, an
`acp.session.start` event posted with a per-worker token must be for a handoff
that worker holds, under its own `worker_id`. Each event that is not is left
out on its own: the rest of the batch is recorded, the answer is `200` with
`refused: [{ "index": <n>, "code": "session_event_forbidden" }]`, and the
daemon logs `dispatch_events.session_start_refused`.

Dispatch events are pruned after `PENUMBRA_DISPATCH_EVENTS_RETENTION_DAYS`
(14 by default). The `dispatch.continuation` plan is exempt: the daemon writes
one per follow-up turn and the worker reads it off the handoff whenever the
turn is claimed. A conversation whose last turn is older than the window has no
recorded session and replays (`no_agent_session`). The landing evidence ages
out too: worktree-gc's `worktree.gc` event with the dispatch events, and the
`dispatch.landed` event with the t0 events of an ended session
(`PENUMBRA_T0_RETENTION_DAYS`, 30 by default). Past both, a missing branch is
refused with `prior_branch_missing` like one that never landed.

### What the worker does

The claiming worker builds the replay from the conversation: the user's
messages as sent (the `user-prompt` events) and every agent response, oldest
first, the turn itself excluded. Each earlier turn first passes the recall
prompt-injection scan (the same rules the recall enricher applies); a turn
that trips a rule, or that the scan cannot read, is left out whole and
counted. The newest remaining turns are kept within 24,000 characters (one
turn is clipped at 8,000), and the count of the turns left out is passed on.
A follow-up turn takes no transcript of earlier handoffs. A scoped seat
(`allowed_project_ids`) gets no earlier turns, only their count.

If the earlier turns cannot be read (`/chains/messages` or `/chains/responses`
fails), a turn planned to `resume`, and a scoped seat, run on with the replay
marked unavailable; should such a turn end up replaying, the fresh session is
told its earlier turns could not be read. A turn planned to `replay` fails
instead of running without them.

- stdio ACP agents: when the plan is `resume` and the agent advertised
  `agentCapabilities.loadSession` at `initialize`, the adapter sends
  `session/load` for the prior session and then the new message unchanged.
  Otherwise, or when `session/load` fails, it opens a fresh session and
  prepends the earlier turns to the prompt as JSON between
  `BEGIN_EARLIER_TURNS` and `END_EARLIER_TURNS`, framed as a record rather than
  instructions.
- Other adapters always replay, with `reason`
  `adapter_without_session_load` for a `resume` plan.
- Each outcome is an `acp.session.continue` event: `resumed` (with
  `session_id`), `replayed` (with `reason`, `replayed_turns`,
  `omitted_turns`, `scanned_out_turns`, and `replay_unavailable: true` when
  the earlier turns could not be read) or `refused`. Under `require`, a turn
  that cannot resume fails with a `resume_unsupported:` error and is not
  retried.
- Every `acp.session.start` event now carries `load_session`, which is what a
  later turn reads.
- The new worktree is a different directory from the prior turn's. An agent
  that keys stored sessions by directory may fail `session/load`; the turn then
  replays and reports `session_load_failed`.

## Flag

| Value | Behaviour |
| --- | --- |
| `0` or unset (default) | The route answers `404` like an unknown route. Nothing is recorded, and `acp.session.start` posts are not bound to the holding worker. Rows created while the flag was on still present their `continuation`, and workers still honour it. |
| `1` | The route, the session-start binding and `features.chain_continue: true`; with `PENUMBRA_CONTRACT_HANDSHAKE=1`, `/health` also lists `chain_continue` in `contract.features` (`docs/operations/contract-handshake.md`). |

Use exactly `0` or `1`. The env registry rejects any other value wherever a
process parses its environment through it. The daemon setting reads anything
else as off and logs `invalid PENUMBRA_CHAIN_CONTINUE_ENABLED=<value>, using
default` when it starts. The daemon reads the flag when it starts
(`services.settings.chainContinue`), so a change needs a daemon restart.

Workers need no flag: they act on a `continuation` only when a row carries one.
A worker built before this change ignores the field and runs the turn as an
ordinary chain start in the same conversation.

## Activation

Activation on a deployed daemon is a separate, approved step. It waits for
stage C1 of the Cell track, as recorded on the tracking issue; merging this
change does not activate it.

1. Deploy workers built from a commit that includes this change, so a claimed
   follow-up turn resumes or replays instead of running cold.
2. Set `PENUMBRA_CHAIN_CONTINUE_ENABLED=1` in the daemon environment. A new
   config key means the scoped worker units are rebuilt from the daemon source
   before they are switched.
3. Restart the daemon in the approved window.

## How to see it is live

```bash
export ROOT="${PENUMBRA_STORAGE_ROOT:?set the storage root}"
export DB="$ROOT/db.sqlite"
PORT=$(cat "$ROOT/port")
curl -fsS "http://localhost:$PORT/health" | jq .features.chain_continue
# true
```

Then send a follow-up to a finished conversation and read the outcome.
`curl` takes the bearer header on stdin, so the token never appears in the
process list:

```bash
auth() { printf 'Authorization: Bearer %s\n' "$(tr -d '[:space:]' < "$ROOT/token")"; }
CONV="<a conversation whose handoffs have all finished>"
auth | curl -sS -H @- -H 'content-type: application/json' \
  -d '{"message":"follow-up check: reply with one word"}' \
  "http://localhost:$PORT/conversations/$CONV/turns" | jq '{handoff_id, continuation}'
```

Once a worker has claimed the turn:

```bash
sqlite3 "file:$DB?mode=ro" "
SELECT handoff_id, json_extract(meta_json, '\$.outcome'),
       json_extract(meta_json, '\$.reason'),
       json_extract(meta_json, '\$.scanned_out_turns'), ts
FROM dispatch_events
WHERE kind = 'acp.session.continue'
ORDER BY ts DESC LIMIT 10;"
```

With the flag at `0` the route answers `404 not found`.

## Rollback

1. Set `PENUMBRA_CHAIN_CONTINUE_ENABLED=0` (or remove it) and restart the
   daemon. The route answers 404 again, and `features.chain_continue` reads
   `false`. Turns already created keep their `dispatch.continuation` event
   and are still honoured by the workers that claim them.
2. There is no schema change and no column to drop. The continuation events
   age out with the other dispatch events.
3. A follow-up can still be sent the old way: `POST /chains/start` with the
   conversation's `conversation_id`, which starts a fresh session.
