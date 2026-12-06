# Remote heavy jobs

Penumbra can delegate eligible read-only heavy checks to the `testhost-run` executor instead of running them under the host-wide local heavy-job gate. The feature is off by default.

## Configuration

Add the optional `heavy_jobs.remote` block to `agents.yaml`:

```yaml
heavy_jobs:
  remote:
    enabled: true
    command: ["/usr/bin/python3", "-I", "/Volumes/AI-DATA/maestro/scripts/testhost/testhost-run"]
    terminals: true
    reconciler: true
    deadline_slack_s: 420
```

Defaults: `enabled: false`, `terminals: true`, `reconciler: true`, and `deadline_slack_s: 420`. `command` is required when `enabled` is true. `deadline_slack_s` must be an integer from 0 through 3600 and covers remote slot waiting, sync, and prepare time outside the check's own timeout. The worker reads the config through its normal reload path, so a daemon config reload applies changes without editing the running worker.

## What routes remotely

Terminal commands route only when they are a single safe `test`, `typecheck`, or `lint` command, are not backgrounded, run inside the worktree, require no unforwarded environment override, and `bun` resolves in the sandbox environment. Shell strings are eligible only when they contain no shell expansion, quoting, redirection, globbing, or control operators.

For heavy-command classification, `bun` or `npm` followed directly by `tsc`, `eslint`, `vitest`, `jest`, or `vue-tsc` is treated the same as invoking that tool directly. This intentional broadening is part of the remote-heavy integration: it lets the reconciler's `bun tsc -b` reach the testhost runner first (where it correctly defers because build mode emits) and otherwise keeps those forms inside the local heavy-job gate.

The merge reconciler routes branch-scoped `bun test` commands in the tests stage. The typecheck stage still runs locally in practice because its `bun tsc -b` invocation is a build-mode command and `testhost-run` correctly defers `tsc_build_emits`; do not add `--noEmit` to that invocation. The merge-base baseline, isolated install, root test-shard gate script, git operations, rebase, and PR stages stay local.

## Fallback and final results

Penumbra always invokes `testhost-run` with `--local defer --shadow never`. Only when the client did not run the check — any exit 75, any usage exit 64, a missing/unspawnable client, a Python client startup failure (including a macOS TCC `[Errno 1] Operation not permitted` while the interpreter starts), a client traceback, a client killed by an outside signal, a heavy-job lock refusal, or an exit code outside the documented set for the check class — does Penumbra discard the client output and use the pre-existing local path (`HeavyJobGate.enter` plus the unchanged local spawn). A client traceback is one whose outermost frame is the `testhost-run` script (or an interpreter bootstrap traceback with only `<frozen ...>` frames at the start of the output); a traceback emitted by the remote check itself, or one followed by further check output (such as a `bun test` summary after a nested `testhost-run` child crashed), remains part of the check result. ANSI color codes (Python 3.13+ colors tracebacks under the forwarded `FORCE_COLOR`) are stripped before classification. If the client leader exits while a descendant still holds its output pipes, the outer deadline or cancellation kills the process group and stops waiting on those pipes; once the process group is gone, pipes still held by a process that left the group are read for a two-second grace and then cancelled.

A non-zero remote check exit is the check's real verdict only when it is documented for that check (`bun test` 0/1; `tsc` and `eslint` 0/1/2). A remote timeout (exit 124 with the `testhost-exec` timeout line, or the outer client deadline) is also final. Neither is retried locally.

## Containment model

The `testhost-run` client is intentionally not wrapped in `sandbox-exec` or the Linux resource scope. It is a lightweight client that must write its lock files under `~/.penumbra/locks` and its metrics under the testhost var directory. The remote command is contained by the remote forced-command key and per-job remote directory. Nothing is written back into the worktree by the remote path, so the terminal write-deny guarantee for the worktree is unchanged.

## Backgrounded commands

`nohup` and background `&` heavy commands are never routed remotely. Without `setsid`, Penumbra keeps the local heavy gate held after the shell exits until the background process group is empty, bounded by the terminal timeout. A `setsid` heavy command is refused before spawning because it escapes process-group tracking and therefore the heavy-job gate.

## Observability and rollback

Remote jobs are tagged in `jobs.jsonl` as `penumbra:terminal:<handoff>` or `penumbra:reconcile:<handoff>:<stage>`. The worker also logs one `testhost remote heavy execution` line per runner call with the tag, verdict, exit code/timeout state or fallback reason, and duration.

Instant kill switches:

- create `~/.penumbra/remote-heavy.disabled` or `/Volumes/AI-DATA/maestro/scripts/testhost/DISABLED`;
- set `PENUMBRA_REMOTE_HEAVY=0` or `TESTHOST_DISABLE=1` in the worker environment.

All cause testhost-run to defer and Penumbra to fall back locally. For a configuration rollback, set `heavy_jobs.remote.enabled: false` and reload the daemon config so the worker receives `agentchat_reload`.

Local fallback relies on `HeavyJobLock` finding `flock(1)`. On the mini it is `/opt/homebrew/bin/flock`; the worker PATH must include `/opt/homebrew/bin`. Otherwise Penumbra can fall back to the SQLite lease, which does not exclude testhost-run's `fcntl` lock on the same `heavy-job.lock`.
