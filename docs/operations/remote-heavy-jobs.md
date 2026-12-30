# Remote heavy jobs

Penumbra can delegate eligible read-only heavy checks to a remote executor instead of running them under the host-wide local heavy-job gate. The feature is off by default.

## Configuration

Add the optional `heavy_jobs.remote` block to `agents.yaml`:

```yaml
heavy_jobs:
  remote:
    enabled: true
    backend: testhost
    command: ["/usr/bin/python3", "-I", "<operator scripts dir>/testhost/testhost-run"]
    terminals: true
    reconciler: true
    deadline_slack_s: 420
```

Defaults: `enabled: false`, `backend: testhost`, `terminals: true`, `reconciler: true`, and `deadline_slack_s: 420`. `command` is required when `enabled` is true for the default `testhost` backend. `deadline_slack_s` must be an integer from 0 through 3600 and covers remote slot waiting, sync, and prepare time outside the check's own timeout. The worker reads the config through its normal reload path, so a daemon config reload applies changes without editing the running worker.

`backend: llamactl` prepares the runner for the sandbox-contract client. It does not use `command`; set `sandbox_command` instead, for example `sandbox_command: ["/usr/local/bin/llamactl", "sandbox"]`, so Penumbra invokes `<sandbox_command> run ...` with the same arguments it passes to `testhost-run`. A config that selects `llamactl` without `sandbox_command` is rejected. `backend: shadow` requires both `command` and `sandbox_command`. The testhost `command` remains authoritative. The worker samples eligible remote attempts at `shadow_rate` (0 through 1, default 1) and runs at most `shadow_max_concurrent` comparisons at a time (positive integer, default 2), shared across terminals and reconciliation. Excess comparisons are counted and skipped rather than queued. Reloading applies these settings to new checks.

## What routes remotely

Terminal commands route only when they are a single safe `test`, `typecheck`, or `lint` command, are not backgrounded, run inside the worktree, require no unforwarded environment override, and `bun` resolves in the sandbox environment. Shell strings are eligible only when they contain no shell expansion, quoting, redirection, globbing, or control operators.

Decision DEC-6 scopes terminal routing by backend: with `backend: llamactl` a terminal's project-build typecheck (`tsc -b` / `tsc --build`, including `bun tsc -b` and shell-wrapped forms) stays on the local heavy path with fallback reason `tsc_build_local` — only typecheck-without-emit, test and lint route to the cell client. The `testhost` backend still sends `bun tsc -b` to the runner first, where it correctly defers (`tsc_build_emits`). The merge reconciler's remote path applies the same guard: under `llamactl` its typecheck-stage `bun tsc -b` (shell-wrapped forms included) stays on the local heavy path and logs fallback reason `tsc_build_local`, while its tests stage still routes to the cell client. The reconciler guard fails closed: a reconciler runner sends project builds remotely only under `testhost` or `shadow`, so a runner with any other or missing backend keeps them local.

For heavy-command classification, `bun` or `npm` followed directly by `tsc`, `eslint`, `vitest`, `jest`, or `vue-tsc` is treated the same as invoking that tool directly. This intentional broadening is part of the remote-heavy integration: it lets the reconciler's `bun tsc -b` reach the testhost runner first (where it correctly defers because build mode emits) and otherwise keeps those forms inside the local heavy-job gate.

The merge reconciler routes branch-scoped `bun test` commands in the tests stage. With the `testhost` and `shadow` backends, the typecheck stage still runs locally in practice because its `bun tsc -b` invocation is a build-mode command and `testhost-run` correctly defers `tsc_build_emits`; do not add `--noEmit` to that invocation. Under `llamactl` the `tsc_build_local` guard keeps that stage local instead (see above), and the tests stage still routes remotely. The merge-base baseline, isolated install, root test-shard gate script, git operations, rebase, and PR stages stay local.

## Fallback and final results

Penumbra always invokes the configured remote client with `--local defer --shadow never`. Only when the client did not run the check — any exit 75, any usage exit 64, a missing/unspawnable client, a Python client startup failure (including a macOS TCC `[Errno 1] Operation not permitted` while the interpreter starts), a client traceback, a client killed by an outside signal, a heavy-job lock refusal, or an exit code outside the documented set for the check class — does Penumbra discard the client output and use the pre-existing local path (`HeavyJobGate.enter` plus the unchanged local spawn). A client traceback is one whose outermost frame is the `testhost-run` script (or an interpreter bootstrap traceback with only `<frozen ...>` frames at the start of the output); a traceback emitted by the remote check itself, or one followed by further check output (such as a `bun test` summary after a nested `testhost-run` child crashed), remains part of the check result. ANSI color codes (Python 3.13+ colors tracebacks under the forwarded `FORCE_COLOR`) are stripped before classification. If the client leader exits while a descendant still holds its output pipes, the outer deadline or cancellation kills the process group and stops waiting on those pipes; once the process group is gone, pipes still held by a process that left the group are read for a two-second grace and then cancelled.

A non-zero remote check exit is the check's real verdict only when it is documented for that check (`bun test` 0/1; `tsc` and `eslint` 0/1/2). A remote timeout (exit 124 with the `testhost-exec` or `sandbox-exec` timeout line, or the outer client deadline) is also final. Neither is retried locally.

The sandbox-contract v1 markers are accepted alongside the testhost markers. Marker lines count only on stderr on both the reconciler and terminal paths, at column 0, and only with their contracted exit code: `llamactl sandbox: DEFER <reason>` with exit 75 means the check did not run and Penumbra falls back with reason `defer:<reason>`; `sandbox-exec: <argv0> timed out after <s>s` with exit 124 means the check ran and timed out. Exit 75 is never a check result, even without a DEFER line. Exit 124 without a timeout marker is `unexpected_exit:124` and falls back locally. Cancellation of a reconcile aborts the client process group rather than starting a second local copy of the check.

## Containment model

The `testhost-run` client is intentionally not wrapped in `sandbox-exec` or the Linux resource scope. It is a lightweight client that must write its lock files under `~/.penumbra/locks` and its metrics under the testhost var directory. The remote command is contained by the remote forced-command key and per-job remote directory. Nothing is written back into the worktree by the remote path, so the terminal write-deny guarantee for the worktree is unchanged.

Shadow comparisons never enter the local heavy-job gate or fall back locally. The worker fingerprints tracked and non-ignored untracked inputs during normal terminal or reconciler preparation, then launches the primary without waiting. If no fingerprint is ready it records `budget_preflight`. Otherwise it builds a private file snapshot without Git metadata, then rechecks the fingerprint. Changed input yields `input_changed`; an unfinished snapshot is cancelled when the primary releases the worktree. Worker shutdown cancels any secondary still running and drains accepted pair writes.

Set `shadow_snapshot_max_bytes` (default 536870912), `shadow_snapshot_max_files` (default 50000), or `shadow_snapshot_timeout_ms` (default 10000) under `heavy_jobs.remote` to adjust the snapshot budgets. A comparison that exceeds a budget or cannot represent the input is recorded as skipped. Project-build typechecks are not sent to the shadow cell.

`shadow_fingerprint_wait_ms` (default 250, range 0–5000) bounds how long shadow preparation waits for the early input fingerprint after starting the primary check.

Known limitations: one unrepresentable entry (a gitlink, special file, escaping symlink, or non-UTF-8 name) fails the entire comparison closed with a named reason, so repositories with submodules are not shadowed. `backend: shadow` remains the configuration value for this comparison mode; individual logs identify the primary and shadow legs.

## Isolation requirements (t1)

A dispatch can require that its heavy commands never run unconfined. The dispatcher sets `isolation_requirement: "t1_required"` on `chain_start` (MCP or daemon); the requirement rides on the handoff and the dispatch event stream, and every follow-on hop, child task, workflow, plan, long-lived tick and task draft started from inside that dispatch inherits it strongest-wins. Nothing downstream — hop bodies, agent output, or a worker-token principal — can lower it.

When a handoff carries the requirement:

- Heavy commands never run unconfined. A sandbox refusal, a DEFER, a did-not-run exit, a kill switch (`PENUMBRA_REMOTE_HEAVY=0`, `TESTHOST_DISABLE=1`, the disable file), `heavy_jobs.remote.enabled: false`, or unset `heavy_jobs.remote.terminals` all end as `sandbox.blocked` instead of falling back to the local runner. Only `not_heavy` commands stay local.
- Only `backend: llamactl` leases satisfy the requirement; `testhost` and `shadow` block with `no_t1_backend`.
- Build-class commands, including `tsc -b`, block with `no_build_class_offered` until the sandbox offers a build class.
- Refusals carrying `retry_after` retry inside the attempt's wall-clock budget. When the budget runs out, the handoff reports `isolation_state: "blocked_isolation_timeout"`.
- Host-spawning routes (`shell_run`, `fs_exec` and the host-exec handoff routes) refuse a t1 caller or a t1 target with 409 `isolation_required`.
- `dispatch_land` refuses a t1 **caller** only, with 409 `isolation_required`. A t1 target is landable by design: an operator or the t0 maestro (a caller with no t1 ambient) lands t1 work on its behalf. The MCP client sends the ambient header on every daemon request, `dispatch_land` and its status poll included.
- A t1 caller also gets 409 `isolation_required` from a leaseless `POST /tasks/:id/complete`, from `maestro_session_start`, and from a `chain_start` that names an existing `conversation_id` holding any dispatch without `t1_required`.

### Seeing that enforcement happens

Three dispatch-event kinds record it. Query one handoff's stream with `GET /dispatch/audit?handoff_id=<id>`, or read the `dispatch_events` table directly:

- `dispatch.isolation_requirement` — the requirement recorded on a handoff, draft or session (`meta` carries `requirement`). These records are exempt from dispatch-events retention.
- `sandbox.refused` — a sandbox refusal inside a t1 attempt, with the refusal reason and any `retry_after`.
- `sandbox.blocked` — the command ended blocked without a local fallback, with the block reason (`no_t1_backend`, `no_build_class_offered`, kill switch, and so on).

Two more records come from the same kind and are easy to miss:

- **Worker-held requirement.** A worker credential that served a t1 handoff keeps raising the chain starts and hops it makes to `t1_required`, and keeps getting 409 from the host-exec routes on its other dispatches, while it holds that handoff and for a window after the handoff resolves. The window is the daemon setting `workerHeldCooldownMinutes` (`PENUMBRA_WORKER_HELD_COOLDOWN_MINUTES`, default 15 minutes), measured on the daemon clock. A longer window closes more of the gap between a t1 dispatch ending and its worker opening an unconstrained sibling; a shorter one returns the worker to unconstrained work sooner. `0` keeps only the hold on dispatched rows, which always applies. A terminal row with no `resolved_at` holds indefinitely. Workers use the shared token for hops in normal operation, so the hold mainly affects callers that present the worker token directly.
- **Session provenance stamp.** Any write naming a session or conversation from a t1 context records `dispatch.isolation_requirement` under `session:<id>`: an observation made under a t1 ambient, a t1 `chain_start` or hop (the conversation id), and `chain_send_message` into or from a t1 chain. Hooks running inside a dispatch declare the ambient handoff, so their writes count too. The session-summarize filer merges that stamp, and the requirement of every handoff whose `conversation_id` is the session, strongest-wins onto the drafts it files. This fails closed: any t1 write naming a session escalates that session's summary drafts to `t1_required` for good, including a session the caller does not own. That is an accepted denial of service on the operator's drafts; it can escalate a draft, never launder one. The stamp is written once per session and in the same transaction as the content it covers, so a failed stamp fails the write.

### Fleet-wide switch: `heavy_jobs.remote.on_refusal`

- `local` (the default, and the value when unset): a refusal falls back to the local heavy path as today, unless the handoff itself carries the requirement.
- `block`: a refusal never falls back to the host for any handoff. Handoffs without `t1_required` can still use a non-T1 remote backend.

`block` is broader than refusals. It turns on must-block enforcement for every handoff, so every heavy command that would otherwise stay local blocks fleet-wide, whether or not a refusal happened: build-class commands and `tsc -b` (`no_build_class_offered`), and the `env_not_forwarded`, `argv_not_remote_safe`, `cwd_outside_worktree`, `bun_unavailable` and kill-switch reasons. Only `not_heavy` commands stay local. `on_refusal` is read only while `heavy_jobs.remote.enabled` is `true`; with remote heavy jobs disabled, `block` has no effect.

To roll back the fleet-wide switch, remove `on_refusal: block` and reload the daemon config. Requirements already recorded on in-flight handoffs keep applying to those handoffs.

### Behaviour changes that apply to every caller

Two hardening changes are not gated on the requirement:

- Task draft ids are stored and looked up in canonical lowercase.
- The stuck-refining sweeper and the session-summarize stumble window decide on the server-side ingest time (`t0_events.ingest_ts`) instead of the caller-supplied `ts`.

### Rollback

The feature is additive and off by default. With default config and no requirement set, heavy-command routing behaves exactly as before. To revert behaviour without reverting code, leave `isolation_requirement` unset and `on_refusal` at `local`. Reverting the feature's commits is safe: no schema migration was added, and older daemons ignore the extra dispatch-event kinds (`sandbox.refused`, `sandbox.blocked`, `dispatch.isolation_requirement`) left in storage. One exception: the offline evals ingest script parses dispatch-event kinds strictly and rejects those rows after a code rollback, as it already does for some existing source values. Exclude those kinds from its query before running it on a rolled-back install.

## Lease identity events

Under `backend: llamactl`, the worker reports which sandbox lease each heavy command used. It does this for agent terminal commands and for the merge reconciler's remote runs. Nothing changes under `testhost` or `shadow`, and the shadow leg's cell run is not covered.

- Each `<sandbox_command> run` gets `--lease-record <file>`, placed right after `run`. The file is a fresh `<uuid>.json` in `<storage root>/sandbox-lease-records/<worker id>/` (mode `0700`), so it is never inside a dispatch worktree. If that directory resolves inside the worktree, or cannot be created, the command runs without the option.
- After the command exits, the worker reads the file once, removes it, and posts the record's events in one batch. Each lease posts `sandbox.lease_acquired` (`lease_id`, `node`, `class`, `flavour`, `expires_at` in epoch seconds) and then `sandbox.lease_released` (`lease_id`, `outcome`: `released`, `expired` or `preempted`, and `rc` when llamactl reported one).
- Nothing is ever taken from the command's stdout or stderr. Those carry the child's own output, so a `LEASE` line printed by the child produces no event. Posts nothing, and leaves the command's own result unchanged: a missing or unreadable record, one that is not a regular file, one over 64 KiB, one that is not JSON, or one that is not exactly `{v: 1, leases: [...]}` with 1 to 16 strict entries. A platform then reads that attempt's lease as unknown.
- The daemon accepts the two kinds only from the credential of the worker holding the handoff, as it does for the other `sandbox.*` events, and refuses a batch whose lease payload has a missing, extra, overlong or mistyped field (`400 invalid_payload`). `/health` reports `features.sandbox_lease_events: true`, and the contract handshake lists `sandbox_lease_events`.
- **Older llamactl.** Before it passes the option, the worker runs `<sandbox_command> --help` once per configured command and `PATH`, and passes the option only if the `sandbox run` usage names `--lease-record`. An older llamactl's usage does not, so its commands run exactly as before and post no lease events. The answer is kept for the worker's lifetime. A probe that fails to start or times out (10 s) is not kept. After upgrading llamactl, restart the worker so it asks again.
- Rollback: revert the commits. The option is not configurable. Lease events already stored stay readable as ordinary dispatch events. An older daemon refuses the whole batch that carries them (`400 invalid_payload`, unknown kind); the worker logs `sandbox_lease.event_post_failed` and the command's result is unaffected.

## Backgrounded commands

`nohup` and background `&` heavy commands are never routed remotely. Without `setsid`, Penumbra keeps the local heavy gate held after the shell exits until the background process group is empty, bounded by the terminal timeout. A `setsid` heavy command is refused before spawning because it escapes process-group tracking and therefore the heavy-job gate.

## Observability and rollback

Remote jobs are tagged in `jobs.jsonl` as `penumbra:terminal:<handoff>` or `penumbra:reconcile:<handoff>:<stage>`. The worker also logs one `remote heavy execution (mode=<mode>, executor=<executor>)` line per runner call, with the tag, verdict, exit code/timeout state or fallback reason, and duration. The line keeps two terms apart: the **mode** is the configured remote backend (`remote.backend`: `testhost`, `llamactl`, or `shadow`; also logged as the structured summary's `backend` field), and the **executor** is where the check actually ran — `testhost` for the testhost-run client (including `shadow` mode, whose testhost `command` stays authoritative) or `cell` for the cell sandbox client. A disabled remote (`mode=none, executor=none`) never names a backend. Terminal spawns carry the same executor vocabulary into the audit record: `terminal.exited` includes `executor` (`testhost`, `cell`, or `local`) and `executor_fallback_reason` when the check ran on the local path — a remote verdict reason such as `defer:saturated`, `cancelled` for an aborted remote attempt, or a local routing reason such as `remote_disabled`. When a remote check does not run and the reconciler falls back locally, the fallback log includes `gate_wait_ms`, the time spent waiting for admission to the local heavy-job gate.

The worker sends pair evidence over authenticated worker telemetry. Only the daemon writes `shadow_pairs`, using its existing SQLite connection. Workers start secondary work only after the daemon confirms the gated schema 49-to-50 migration. The capability is rechecked on reload and healthy heartbeats. Shadow audit tags append `:shadow` and retain `mode=shadow` with `executor=cell`. Pairs use the project ID as their repo label, or `unassigned` if no ID is set.

Pair rows distinguish local skip reasons from protocol deferrals and flag truncated output. Cache-hit evidence requires a column-zero stderr line of the form `testhost-run: CACHE_HIT 0|1` or `llamactl sandbox: CACHE_HIT 0|1`. If bounded retries cannot deliver a pair, the worker counts and logs the drop. The daemon prunes pairs older than `PENUMBRA_SHADOW_PAIRS_RETENTION_DAYS` (default 30).

The offline baseline comparison and the eligibility check for the shadow soak before the cell cutover are described in [shadow-soak.md](../shadow-soak.md). The cutover itself is described in [Cutover to the cell executor](#cutover-to-the-cell-executor).

Instant kill switches:

- create `~/.penumbra/remote-heavy.disabled` or `<operator scripts dir>/testhost/DISABLED`;
- set `PENUMBRA_REMOTE_HEAVY=0` or `TESTHOST_DISABLE=1` in the worker environment.

All cause testhost-run to defer and Penumbra to fall back locally. For a configuration rollback, set `heavy_jobs.remote.enabled: false` and reload the daemon config so the worker receives `agentchat_reload`.

Local fallback relies on `HeavyJobLock` finding `flock(1)`. On the mini it is `/opt/homebrew/bin/flock`; the worker PATH must include `/opt/homebrew/bin`. Otherwise Penumbra can fall back to the SQLite lease, which does not exclude testhost-run's `fcntl` lock on the same `heavy-job.lock`.

## Cutover to the cell executor

The cutover moves remote heavy checks from the testhost runner to the cell sandbox client. It is a configuration change on the operator host: `heavy_jobs.remote.backend` goes from `shadow` to `llamactl`. Terminal test, lint and typecheck-without-emit checks and the merge reconciler's tests stage move to the cell; project-build typechecks, including the reconciler's typecheck stage, stay local with `tsc_build_local`. The worker must run a build that includes the reconciler `tsc_build_local` guard (#769); on an older build, also set `heavy_jobs.remote.reconciler: false` so merge reconciles stay local. No other code changes are needed, and merging this page changes nothing. Run it only in a scheduled maintenance window, after the shadow soak has closed and the owner has signed it off.

### Preconditions

All of these must hold for the same soak window:

1. The schema 49 to 50 cutover in [schema-49-cutover.md](schema-49-cutover.md#schema-49-to-50-cutover) is complete, so the daemon has stored shadow pairs for the whole window.
2. `penumbra heavy-jobs shadow-report --strict --repo NAME [--repo NAME ...] --since UTC --until UTC --gufo-json FILE` exits 0 for every required repository. See [shadow-report.md](../shadow-report.md).
3. `bun scripts/shadow-soak/baseline-compare.ts --before before.json --during soak.json --thresholds thresholds.json` exits 0. See [shadow-soak.md](../shadow-soak.md).
4. `bun scripts/shadow-soak/eligibility.ts --annotations soak.jsonl` exits 0 (`ELIGIBLE for owner sign-off`), and the owner has signed the soak off. Eligibility alone is not acceptance.

If any of these fails, do not cut over. Keep `backend: shadow` and record the result with the private soak record.

### Switch

1. Back up `agents.yaml`.
2. In `heavy_jobs.remote`, change `backend: shadow` to `backend: llamactl`. Keep `sandbox_command` as it was during the soak. The `command` and `shadow_*` keys are ignored under `llamactl`; leaving them in place makes rollback a one-line change.

   Leave `reconciler` as it was during the soak (the default is `true`). Under `llamactl` the reconciler's tests stage runs on the cell, and its typecheck stage keeps `bun tsc -b <packages>` on the local heavy path with fallback reason `tsc_build_local`, as terminal project builds do. DEC-6 keeps project builds local at the first cutover. The soak never exercised this command class on the cell either: the shadow leg skips it with `tsc_build_local`. `shard_pilot` does not resolve under `llamactl`, so the tests stage runs unsharded. To keep every reconcile stage local instead, tests included, set `reconciler: false`; that is required on a worker build without the reconciler guard.

   ```yaml
   heavy_jobs:
     remote:
       enabled: true
       backend: llamactl
       command: ["/usr/bin/python3", "-I", "<operator scripts dir>/testhost/testhost-run"]
       sandbox_command: ["/usr/local/bin/llamactl", "sandbox"]
       terminals: true
       reconciler: true
   ```

3. Leave `on_refusal` unset (`local`), so a refusal or deferral still falls back to the local heavy path. The exception is handoffs with `isolation_requirement: t1_required`: they never fall back to the host, and they block with `sandbox.blocked` when no T1 lease is available. After the switch a `llamactl` lease can satisfy them. See [Isolation requirements (t1)](#isolation-requirements-t1).
4. Reload the daemon config. The worker picks the change up on its normal reload path and applies it to new checks. Checks already running finish on the backend they started with.

### Verify

- Each remote check logs `remote heavy execution (mode=llamactl, executor=cell)`, and `terminal.exited` records carry `executor: cell`.
- Terminal project-build typechecks (`tsc -b`) stay local with fallback reason `tsc_build_local`, except for `t1_required` handoffs, which block with `no_build_class_offered` (see the t1 section). Terminal test, lint and typecheck without emit run on the cell.
- A merge reconcile's typecheck stage runs `bun tsc -b` locally and logs `remote heavy check did not run; falling back to local execution` with `stage: typecheck` and reason `tsc_build_local`. No remote execution carries a `penumbra:reconcile:<id>:typecheck` tag; if one appears, the worker build lacks the reconciler guard: roll back, or set `reconciler: false` and reload. The tests stage runs on the cell under `penumbra:reconcile:<id>:tests`. With `reconciler: false`, no remote execution carries any `penumbra:reconcile:` tag.
- `t1_required` handoffs behave as described in [Isolation requirements (t1)](#isolation-requirements-t1): a `llamactl` lease now satisfies them, so their terminal heavy commands stop blocking with `no_t1_backend`, and they still never fall back to the host.
- No new `:shadow` audit tags or `shadow_pairs` rows appear, because shadow comparisons run only under `backend: shadow`.
- Deferrals fall back locally with a `defer:<reason>` fallback reason. A sustained rise in deferrals or local fallbacks is a reason to roll back.

### Rollback

Set `backend: shadow` again (testhost stays authoritative and comparisons resume) or `backend: testhost`, restore the `reconciler` value from before the cutover if you changed it (the `agents.yaml` backup from the Switch step holds it), and reload the daemon config. Under `testhost` or `shadow` the reconciler's typecheck stage goes back to the runner, where `bun tsc -b` defers `tsc_build_emits`, and its tests stage goes back to the testhost client. Note that `reconciler: true` with a backend other than `llamactl` also re-enables `shard_pilot` resolution. For a full stop, set `heavy_jobs.remote.enabled: false` and reload. These changes apply to new checks without a restart. No schema or stored state changes with the cutover, so nothing else needs undoing.
