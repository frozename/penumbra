# Start attribution, idempotency and conversation events

Runbook for the start-route features that callers outside Penumbra rely on.
Each feature ships behind its own flag, off by default. This page covers caller
attribution (#714) and the start `Idempotency-Key` (#715). The resumable
conversation event (#716, #717) sections are added by the changes that ship
them.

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
# {"attribution": true, "start_idempotency": "off"}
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

## Start `Idempotency-Key` (`PENUMBRA_START_IDEMPOTENCY`)

### What it does

`POST /chains/start`, `POST /tasks` and `POST /maestro/sessions/adhoc` accept an
optional `Idempotency-Key` request header, so a caller that retries a start
after a timeout or a dropped connection does not start the work twice.

- The key is 16 to 128 characters of `A-Z`, `a-z`, `0-9`, `_` or `-`
  (`IdempotencyKeySchema` in `packages/api-contract/src/attribution.ts`).
- The request is identified by the key and a SHA-256 hash of the route name
  and the JSON body as sent (including `attribution`), with object keys
  sorted. Whitespace and key order do not matter; any other difference in the
  body does, including fields the route ignores.
- First use: the request runs as usual and the key is stored with the row it
  creates, in the same insert or transaction. A request refused before it
  creates anything (a validation error, or a start guard such as no registered
  worker, an unknown project or a pressure cap) stores nothing, so a retry
  with the same key runs.
- The same key with the same body: the route answers 200 with the original
  response body plus `"idempotent": true`. No guard is evaluated again and no
  handoff, lane, task, routing decision or event is created.
  - `POST /chains/start` replays the stored response (capped at 8 KiB; past
    that, the optional advisory fields are dropped first, then everything
    but the ids). A row with no stored response is rebuilt from the handoff;
    a follow-up turn's `continuation` is rebuilt from its
    `dispatch.continuation` event (see `conversation-turns.md`).
  - `POST /tasks` replays `task_id` and the task's current `gh_create_status`
    and `gh_create_error`.
  - `POST /maestro/sessions/adhoc` replays the session's current state and
    its chain. The key is kept on the task the route files; when the route
    answers with an error after filing it, the key is released so a retry can
    run.
- The same key with a different body: 409 with `error.code`
  `idempotency_key_reuse`. Nothing runs. Keys have two namespaces:
  `POST /chains/start` keys handoffs, and `POST /tasks` and the ad-hoc route
  both key tasks. A key used on one of the two task routes gets this 409 on
  the other.
- A key whose first request has not finished (the ad-hoc route filed its task
  but has not bound the chain yet): 409 with `error.code`
  `idempotency_key_in_progress`. Retry later.
- A malformed key: 400 with `error.code` `invalid_idempotency_key` on all three
  routes. Nothing runs.
- Requests with the same key are handled one at a time inside the daemon. The
  unique indexes back that up: a duplicate insert that loses the race is
  answered from the row that won.
- Storage: `handoffs.idempotency_key`, `handoffs.idempotency_request_hash`,
  `handoffs.idempotency_response_json`, `tasks.idempotency_key` and
  `tasks.idempotency_request_hash`, with the unique partial indexes
  `handoffs_idempotency_key` and `tasks_idempotency_key`
  (`WHERE idempotency_key IS NOT NULL`). They arrive with the schema 50
  cutover. The handoff and task read routes do not return these columns.
- Keys do not expire. A key stays bound to its row for the row's lifetime.
- Clients: the typed daemon client in `packages/mcp/src/daemon-client.ts`
  takes an `idempotencyKey` option on `startChain`, `taskFile` and
  `maestroSessionStartAdhoc`. The MCP tools do not expose it.

### Flag

| Value | Behaviour |
| --- | --- |
| `off` or unset (default) | The header is ignored. Nothing is stored, nothing is replayed, and an invalid key is not refused. Keys stored earlier stay in their rows. |
| `shadow` | Keys are validated and stored the same as `on`, but every response is the one the request gets without a key. A reused key records a `start.idempotency_shadow` row in `dispatch_events` and the request runs. A malformed key is logged and the request runs. |
| `on` | The behaviour described above: replays, 409s and 400s. |

The daemon setting reads any other value as `off` and logs `invalid
PENUMBRA_START_IDEMPOTENCY=<value>, using default` when it starts; the env
registry rejects it wherever a process parses its environment through it. The
daemon reads the flag when it starts (`services.settings.startIdempotency`),
so a change needs a daemon restart.

A shadow row carries `handoff_id` = the handoff or task that first used the
key, and `meta_json` = `{"route", "decision", "original_kind"}`. `decision` is
what `on` would have answered: `replay`, `reuse_conflict` or `in_progress`.
`original_kind` is `handoff` or `task`. The key itself is never recorded.

### Activation

Activation on a deployed daemon is a separate, approved step. It waits for the
platform activation gate recorded on #715, and it follows the schema 50
cutover in `docs/operations/schema-49-cutover.md`. Merging does not activate
it.

1. Cut the store over to schema 50 (the attribution activation step 1). The
   idempotency columns and indexes are part of the same cutover.
2. Set `PENUMBRA_START_IDEMPOTENCY=shadow` in the daemon environment, rebuild
   the scoped worker units from the daemon source (a new config key), and
   restart the daemon in the approved window.
3. Run in shadow while callers that send the header retry. Read the shadow
   rows (below). `reuse_conflict` rows mean a caller reuses keys across
   different requests; fix the caller before going on. `replay` rows are the
   duplicate starts `on` will suppress.
4. Set `PENUMBRA_START_IDEMPOTENCY=on` and restart the daemon in an approved
   window. Keys stored during shadow replay from the first request after the
   restart.

### How to see it is live

```bash
export ROOT="${PENUMBRA_STORAGE_ROOT:?set the storage root}"
export DB="$ROOT/db.sqlite"
PORT=$(cat "$ROOT/port")
curl -fsS "http://localhost:$PORT/health" | jq .features.start_idempotency
# "off", "shadow" or "on": the mode the daemon started with
```

In shadow, list the recorded decisions:

```bash
sqlite3 "file:$DB?mode=ro" "
SELECT json_extract(meta_json, '\$.route') AS route,
       json_extract(meta_json, '\$.decision') AS decision,
       COUNT(*), MAX(ts)
FROM dispatch_events
WHERE kind = 'start.idempotency_shadow'
GROUP BY 1, 2;"
```

With `on`, file the same task twice with one key, then once more with a
different prompt. The first request files a real task. The second answer has
the same `task_id` and `"idempotent": true`, and the third gets 409:

```bash
auth() { printf 'Authorization: Bearer %s\n' "$(tr -d '[:space:]' < "$ROOT/token")"; }
KEY="ops-check-$(date +%s)-$RANDOM"
REQ=$(mktemp)
for prompt in "idempotency check" "idempotency check" "idempotency check 2"; do
  jq -nc --arg p "$prompt" '{prompt: $p, created_by_kind: "human", created_by_id: "ops"}' \
    > "$REQ"
  auth | curl -sS -H @- -H 'content-type: application/json' -H "Idempotency-Key: $KEY" \
    --data-binary "@$REQ" "http://localhost:$PORT/tasks" | jq -c .
done
rm "$REQ"
# {"task_id":"..."}
# {"task_id":"...","idempotent":true}
# {"error":{"code":"idempotency_key_reuse","message":"..."}}
```

Cancel the check task afterwards. With `shadow` or `off` each of the three
requests files its own task.

### Rollback

1. Set `PENUMBRA_START_IDEMPOTENCY=off` (or remove it) and restart the daemon.
   The header is ignored again: retries start new work, nothing is stored, and
   `features.start_idempotency` reads `off`. Keys stored while it was on stay
   in their rows and are replayed again if the flag returns to `shadow` or
   `on`. The columns and indexes stay; they cost nothing while unused.
2. Going back from `on` to `shadow` keeps storing keys without changing any
   response.
3. The schema 50 bump is not undone by the flag; see the attribution rollback
   step 2.
