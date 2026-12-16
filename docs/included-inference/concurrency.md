# Can one included seat run concurrent sessions?

**Finding: no.** With the current seat layout a seat serves exactly one
session at a time, and `max_in_flight: 1` stays correct. Scale a provider by
adding sibling seats, each with its own home, not concurrent sessions on one
seat; see [Scaling an included provider](#scaling-an-included-provider).

## Every file one session touches in the seat HOME or workdir

Paths below are relative to the seat home (`@HOME@` in `seat.json`). The
adapter itself (`packages/agentchat/src/adapters/stdio-acp.ts`) writes no
files in the seat home; all seat-home writes come from the child process
chain (`launch.sh` / `scoped-launch.sh` -> Pi) and the preload gate.

Seat-home inputs, read-only at dispatch time:

| File                                | Reader                            |
| ----------------------------------- | --------------------------------- |
| `$HOME/token`                       | launcher (once, at startup)       |
| `$HOME/launch.sh`, `scoped-launch.sh` | `/bin/sh` (the seat binary)    |
| `$HOME/profile/settings.json`, `profile/models.json` | Pi (`--agent-dir`) |
| `$HOME/profile/extensions/work.ts`  | Pi extension host (scoped mode)   |
| `$HOME/loopback.ts`, `work-session.ts` | Bun preload (scoped mode)      |
| `$HOME/projects.json`               | preload (scoped mode)             |

Seat-home outputs, mutable during a session:

| Path                                             | Writer                              | Granularity            |
| ------------------------------------------------ | ----------------------------------- | ---------------------- |
| `$HOME/profile/**`                               | Pi agent dir: settings state, auth, caches, `pi-debug.log` | shared by every session of the seat |
| `$HOME/sessions/**`                              | Pi session dir (`--session-dir`): session-state entries | per-session ids, one shared directory |
| anything the agent writes under the child cwd    | the agent                           | shared: the child cwd is `$HOME/work` in both modes; the scoped launcher records the registered checkout in `PENUMBRA_LAUNCH_ROOT`, then changes to `$HOME/work` |
| `$HOME/jobs/<dispatch-uuid>/claim-<n>`           | preload gate, `O_EXCL` create       | per dispatch           |
| `$HOME/jobs/<dispatch-uuid>/answer-<n>.tmp` -> `answer-<n>` | preload gate (`work-session.ts`), temp + rename | per dispatch, per turn |
| `$HOME/jobs/<dispatch-uuid>/permit-<n>`, `stop`  | host coordinator, not the child     | per dispatch           |

State and paths that are not plain seat-home files:

- **The scoped jobs directory is shared.** In scoped mode `$HOME/jobs` is a
  link to the worker host's shared scoped-jobs directory — the private
  directory that `sessionDirectory()` in
  `packages/cli/src/commands/chain-work.ts` resolves — so the `jobs` rows
  above are the only mutable paths that leave the seat home. Each dispatch
  still owns its own UUID-named subdirectory and the CLI removes it on
  ordinary exit, so sibling seats never write the same files; the directory
  itself is shared state.
- **Preload nonce state is per process.** The scoped preload
  (`loopback.ts`) installs `__penumbraWorkGate` and a one-shot `sent` flag as
  in-memory closure state in the child; the dispatch nonce arrives in the
  prompt token (`PENUMBRA_WORK_<uuid>`). No nonce store is shared between
  processes, but each process gates exactly one nonce, so a reused or pooled
  process could never host a second session even if the files were isolated.
- **Pi log file.** Pi's debug log path is `<agent-dir>/pi-debug.log`, and the
  launchers pass `--agent-dir "$HOME/profile"`, so the log appends into the
  shared profile directory. Same for auth and settings state Pi rewrites
  there.
- **Lock files.** No lock files exist in the seat home. The only mutual
  exclusion is the `O_EXCL` `claim-<n>` create inside each dispatch's own
  jobs directory. Pi's package-manager lock (`<managed>/update`) belongs to
  the managed-package updater, which these seats never reach (`--no-install`).
- **SQLite.** Nothing inside the seat home opens a database. The worker and
  daemon databases (handoffs and `jobs.sqlite`) live on the host under the
  daemon storage root, outside the seat home, and are serialized by their own
  locks, keyed by handoff id.
- **Paths outside HOME from the seat env.** `seat.json` renders its args as
  `env -i HOME=@HOME@ PATH=/usr/bin:/bin PI_OFFLINE=1 PI_SKIP_VERSION_CHECK=1`,
  so the child sees exactly those variables: no `XDG_CACHE_HOME`,
  `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, no `TMPDIR`. Any tool
  that follows the XDG spec falls back to `$HOME`-relative defaults
  (`$HOME/.cache`, `$HOME/.config`, ...), which are further shared seat-home
  state. If a future rendering exports `XDG_*` or other path variables, they
  point somewhere new and must be provisioned per seat and counted here. The
  scoped launcher additionally exports `PENUMBRA_LAUNCH_ROOT` (the registered
  worktree) and runs read-only `git worktree list` with
  `GIT_OPTIONAL_LOCKS=0`, which writes no locks in the checkout.

Written outside the seat home by the worker process (not shared files):
thought-capture rows and dispatch events in the worker database, keyed by
handoff id; the in-memory session registry, keyed by handoff id; the
in-memory warm pool (disabled for these seats, `warm_pool: false`); the
in-memory child-stderr tail buffer.

## Collision analysis for two concurrent sessions on one seat

- **No collision:** the job gate. Each dispatch owns
  `$HOME/jobs/<dispatch-uuid>/`; permit claims are exclusive creates and
  answer files are per-dispatch, per-turn. The gate's in-memory nonce state
  is process-local to each child.
- **Collision (shared mutable state):** `$HOME/profile` (including
  `pi-debug.log`, auth and settings rewrites), `$HOME/sessions` and the child
  cwd. Both Pi processes would run against the same agent directory and the
  same session directory, and the same working directory. Pi's per-session
  file naming inside `--session-dir` and whatever it caches in `--agent-dir`
  are not part of any reviewed contract here, so both directories must be
  treated as shared mutable state. Two writers in one directory with no
  locking contract is exactly what `max_in_flight: 1` exists to prevent.
- **Read-only, safe:** the token, projects map, profiles and launcher
  scripts.

Conclusion: the seat home is not safe for two concurrent sessions. The
dispatch-unique job gate and the per-process nonce state are necessary but
not sufficient. `max_in_flight` stays 1 per seat.

Tests: `packages/agentchat/test/adapters/stdio-acp-seat-concurrency.test.ts`
spawns fake ACP children over the real stdio wire and proves both halves —
two concurrent sessions on one seat write the same shared seat-home files,
while two sibling seats with distinct homes running concurrently share no
writable directory under their homes except the scoped-jobs link.

## Scaling an included provider

Concurrency scales by seats, not by sessions. Add sibling seat entries — for
example `included-openai-2-executor-acp` next to
`included-openai-executor-acp` — where each sibling:

- has its own seat home: its own `@HOME@` rendering of `seat.json`, its own
  `token`, `profile/` (settings, models, extensions), `sessions/`, `work/`
  and launcher/preload copies;
- is registered with its own name, `max_in_flight: 1` and the provider's
  `capacity_group.id`;
- passes the same qualification as the first seat (profile content, request
  body approval, health gate).

Except for the shared scoped-jobs link, every mutable path above lives
inside the seat home, and the gate writes there only inside each dispatch's
own UUID-named subdirectory, so N sibling homes give N isolated sessions.

Scoped delivery follows the same grammar. The delivery evidence gate accepts
every seat name the shared parser resolves to an `executor` role on a
delivery provider (`openai` or `anthropic`), and requires the queued job to
sit on that provider's lane — `included-openai` for both
`included-openai-executor-acp` and `included-openai-2-executor-acp`. A
sibling executor is reviewed by the opposite provider's sibling reviewer of
the same index — `included-openai-2-executor-acp` is reviewed by
`included-anthropic-2-reviewer-acp` — when that seat is registered in the
agents config; otherwise it falls back to the opposite provider's primary
reviewer (`included-anthropic-reviewer-acp`), exactly as the primary
executor seat is reviewed today. Selection lives in `reviewSeat()` in
`packages/cli/src/commands/delivery-tree.ts`. While the agents config is
unreadable, a sibling delivery waits in the restartable `awaiting-review`
state and picks its reviewer again on a later tick once the config reads.

What sibling seats buy depends on the dispatch path. Direct `chain_start`
scales with the group: the daemon admits in-flight handoffs per capacity
group up to its `max_in_flight`, so N sibling seats run N concurrent text
tasks once the group cap matches the seat count. The scoped work queue
scales with the group only after the capacity-group queue change (PR #732)
lands; this section assumes it has. Until then scoped chain-queue drain and
delivery serialize per capacity-group lane:
`packages/cli/src/commands/chain-queue.ts` rejects every queue operation
unless the seat's `capacity_group.max_in_flight` is exactly 1 ("Expected one
authorized scoped seat with a shared capacity limit"), and a partial unique
index on `jobs(lane)` allows one running job per lane, so each drain claims
at most one job per group. Keep such groups at 1 until #732 lands; raising
`max_in_flight` above 1 breaks `chain submit` and `chain drain`.

The defer probe is implemented by PR #732 as a count-based pool-busy check:
each drain claims up to the group's `max_in_flight` minus the group's
current in-flight count, so the group cap governs drain concurrency. This
section assumes #732 has landed. With `PENUMBRA_SCOPED_POOL_DEFER=1`
the probe counts the group's scoped-queue claims plus the daemon's
in-flight handoffs for the group's seats, so handoffs submitted directly
via `chain_start` outside the scoped queue consume the same claim budget.
Raise the group cap to the seat count once #732 has landed, and still keep
every seat at `max_in_flight: 1`. When you do raise the group cap, match
the Sirius pool `maxActive` for the provider: raising the group past the
pool only queues extra dispatches for gateway refusal, and a group cap
above the seat count exceeds real capacity.

Owner steps per new seat:

1. Create the private directory (mode 0700, isolated user) with empty
   `work/`, `profile/` and `sessions/` subdirectories. For a scoped seat,
   name the directory exactly after the agent name you will register:
   `scoped-preload.ts` passes `basename(import.meta.dir)` — the seat home —
   as the seat identity, and the gate in `work-session.ts` refuses every
   permit whose `seat` field (written as `job.agent` by
   `packages/cli/src/commands/chain-work.ts`) does not match, so a
   differently named directory fails every scoped dispatch. The agent name
   itself must satisfy the scoped-work seat grammar the shared parser in
   `packages/cli/src/commands/scoped-seat.ts` enforces — `parseWork` in
   `packages/cli/src/commands/chain-work.ts` uses it, and scoped delivery
   validates through it too: the role
   token sits directly before `-acp`, and a sibling ordinal is accepted only
   for a delivery provider and only from 2 up (so `included-openai-2-executor-acp`
   is a valid sibling name, `included-openai-1-executor-acp` is rejected, and
   a suffix after the role is not).
2. Copy `launch.sh` (or, for a scoped seat, `scoped-launch.sh` with
   `work-session.ts` and `projects.json`, and install `scoped-preload.ts`
   under the name `loopback.ts` next to it, since that is the file
   `scoped-launch.sh` preloads) and put `settings.json` plus the one
   approved model file in `profile/`. For a
   scoped seat also install `work-extension.ts` as
   `profile/extensions/work.ts`: `scoped-launch.sh` passes
   `--agent-dir "$HOME/profile"`, and that extension is the only code that
   opens the gate and submits answers, so without it no permit is ever
   claimed and the host dispatch in `packages/cli/src/commands/chain-work.ts`
   fails at its work deadline.
3. Provision a dedicated short-lived included token as one
   newline-terminated line in `token`, mode 0600. Never reuse another
   seat's token.
4. Render `seat.json` substituting that seat's own `@HOME@` (and `@BUN@`,
   `@PI@`, `@PI_PACKAGE@`) with absolute paths and `@ALIAS@` with the model
   alias. The template's `name` renders as `included-@ALIAS@`; replace it
   with the seat's registered agent name — for a sibling, the sibling name,
   which must equal the home-directory basename from step 1 — while
   `@ALIAS@` stays the model alias in `subscription_model` and the launcher
   argument. A scoped seat's rendering passes `$HOME/scoped-launch.sh` in
   place of the `launch.sh` argument.
5. If the seat uses the health gate, provision a dedicated discovery-only
   bearer/probe file for its `health.bearer_file`.
6. Register the seat in the agents config under its own name — matching the
   step-1 pattern, role directly before `-acp`, so scoped handoffs naming it
   pass `parseWork` — with the shared `capacity_group`, the seat's
   `allowed_project_ids` and `roles`. Keep the group's `max_in_flight` at 1
   while scoped seats drain it (see above); the capacity-group queue change
   must land before it goes higher.
7. For a scoped seat, link `jobs` under the seat home to the host's shared
   scoped-jobs directory (mode 0700, one per worker user): the CLI creates
   each dispatch directory under `sessionDirectory()` in
   `packages/cli/src/commands/chain-work.ts`, while the child gate
   (`scoped-preload.ts`) reads `$HOME/jobs`. Both must resolve to the same
   directory or no permit is ever claimed.

Even with sibling seats, treat each seat as one session: gateway admission,
per-seat `max_in_flight`, capacity groups and the approval process in
`README.md` all still assume one session per seat.