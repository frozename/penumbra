# Start attribution, idempotency and conversation events

Runbook for the start-route features that callers outside Penumbra rely on.
Each feature ships behind its own flag, off by default. This page covers caller
attribution (#714). The `Idempotency-Key` (#715) and resumable conversation
event (#716, #717) sections are added by the changes that ship them.

## Caller attribution (`PENUMBRA_START_ATTRIBUTION`)

### What it does

`POST /chains/start`, `POST /tasks` and `POST /maestro/sessions/adhoc` accept an
optional `attribution` field: an opaque envelope that names the caller's own
workspace, session and (optionally) project, run, task and attempt.

```json
{
  "v": 1,
  "workspace": "wsp_1",
  "project": "prj_1",
  "session": "ses_1",
  "run": "run_1",
  "task": "tsk_1",
  "attempt": "att_1"
}
```

- The envelope is strict (`AttributionSchema` in
  `packages/api-contract/src/attribution.ts`): `v` is `1`, `workspace` and
  `session` are required, unknown keys are rejected, every id matches
  `[A-Za-z0-9_.:-]{1,64}`, and the serialized envelope is at most 512 bytes.
- Penumbra validates shape and size only. It never reads the envelope for
  authorization, scheduling or routing.
- Only the shared-token principal may set an envelope. A worker-token caller's
  field is ignored, the same as an unknown key.
- Storage: the `handoffs` and `tasks` columns `attribution_json`,
  `attribution_session` and `attribution_run`, with partial indexes on
  `attribution_session` and on `attribution_run`. They arrive with the schema
  50 cutover.
- Inheritance, so a caller can follow its work down a chain:
  - A handoff created through `POST /handoffs` or a chain start copies its
    parent handoff's envelope, or else the conversation root's, with `attempt`
    cleared. A hop never sets its own: an envelope supplied for a follow-on
    hop is ignored when the lineage already has one.
  - A child task (`parent_task_id`) copies its parent task's envelope with
    `task` cleared. That includes the review task the board files when a
    `requires_review` task completes, and the review it refiles after a failed
    one.
  - A chain started for a board task (the orchestrate path, including the
    ad-hoc session route) copies the task's envelope.
- Reads: `GET /handoffs`, `GET /handoffs/:id`, `GET /handoffs/latest`, the
  handoff SSE stream, `GET /tasks`, `GET /tasks/:id` and `GET /chains` return
  the stored envelope as `attribution` (absent when there is none). The chain
  start response returns it too.
- List filters: `?attribution.session=<id>` and `?attribution.run=<id>` on
  `GET /handoffs` (including the `status=completed&since=` count),
  `GET /tasks` and `GET /chains`. A malformed id returns 400 in the route's
  usual query-error shape: `error.code` `validation_error` on `GET /handoffs`,
  `error` `invalid_input` on `GET /tasks`, `error.code` `invalid_input` on
  `GET /chains`.
- Agent environment: the stdio ACP adapter exports the handoff's envelope as
  `PENUMBRA_ATTRIBUTION` (JSON) beside `PENUMBRA_HANDOFF_ID` in the penumbra MCP
  server environment. It is absent for an unattributed handoff.

### Flag

| Value | Behaviour |
| --- | --- |
| `0` or unset (default) | The field is accepted and ignored, even when malformed. Nothing new is stored or inherited. Envelopes stored earlier are still returned and filterable. |
| `1` | A shared-token caller's envelope is validated and stored. A malformed envelope returns 400 with `error.code` `invalid_attribution` and nothing is written. Hops, child tasks and orchestrate chains inherit. |

Use exactly `0` or `1`. The env registry rejects any other value wherever a
process parses its environment through it. The daemon setting reads anything
else as off and logs `invalid PENUMBRA_START_ATTRIBUTION=<value>, using
default` when it starts. The daemon reads the flag when it starts
(`services.settings.startAttribution`), so a change needs a daemon restart.

### Activation

Activation on a deployed daemon is a separate, approved step. It waits for the
platform activation gate recorded on #714; merging this change does not
activate it. Merging does make `main` a schema-50 build, so the next restart
of a service that runs from `main` needs the gated cutover in step 1 first.

1. Cut the store over to schema 50 first, in an approved idle window, with
   `docs/operations/schema-49-cutover.md` ("Schema 49 to 50 cutover"). A
   schema-50 build refuses a schema-49 store until `PENUMBRA_ALLOW_MIGRATE`
   names its exact commit. The cutover also creates `shadow_pairs`, which
   turns on shadow-pair ingestion for workers whose `heavy_jobs.remote` config
   sets `backend: shadow` or enables `shard_pilot`; that section says how to
   decide and how to keep it off.
2. Set `PENUMBRA_START_ATTRIBUTION=1` in the daemon environment.
3. A new config key means the scoped worker units are rebuilt from the daemon
   source before they are switched (operator note for each promotion).
4. Restart the daemon in the approved window.

### How to see it is live

```bash
export ROOT="${PENUMBRA_STORAGE_ROOT:?set the storage root}"
PORT=$(cat "$ROOT/port")
curl -fsS "http://localhost:$PORT/health" | jq .features
# {"attribution": true}
```

`features.attribution` mirrors the flag the daemon started with. Then start one
chain with an envelope and read it back. `curl` takes the bearer header on
stdin, so the token never appears in the process list:

```bash
auth() { printf 'Authorization: Bearer %s\n' "$(tr -d '[:space:]' < "$ROOT/token")"; }
auth | curl -fsS -H @- -H 'content-type: application/json' \
  -d '{"initial_agent":"<agent>","message":"attribution check","attribution":{"v":1,"workspace":"ops","session":"ops_check"}}' \
  "http://localhost:$PORT/chains/start" | jq '{handoff_id, attribution}'
auth | curl -fsS -H @- "http://localhost:$PORT/handoffs?status=approved&attribution.session=ops_check" \
  | jq '.handoffs[] | {handoff_id, attribution}'
```

The start response and the list both carry the envelope. With the flag at `0`
the start response has no `attribution` and the list is empty.

### Rollback

1. Set `PENUMBRA_START_ATTRIBUTION=0` (or remove it) and restart the daemon.
   The field is ignored again: new starts, hops and child tasks store nothing,
   and `features.attribution` reads `false`. Envelopes stored while the flag was
   on stay in their rows and are still returned and filterable. The columns and
   indexes stay; they cost nothing while unused.
2. The schema 50 bump is not undone by the flag. A schema-49 build refuses a
   schema-50 store (`schema_version 50 is newer than this build supports`).
   Going back to a schema-49 build is the standard Penumbra release rollback:
   restore the backup taken before the cutover.
3. Rehearse on a throwaway storage root, never on the production store. The
   rehearsal for this change ran these steps against a temporary store: a
   schema-49 build created the store and a backup was taken; the schema-50
   build refused the ungated boot and then cut over with the gate; with the
   flag on, a chain start stored and returned the envelope and a malformed one
   got 400 `invalid_attribution`; after restarting with the flag off, a new
   start stored nothing, the earlier envelope still read back and filtered,
   and the malformed envelope was ignored; the schema-49 build refused the
   schema-50 store; restoring the backup let the schema-49 build open it again.
