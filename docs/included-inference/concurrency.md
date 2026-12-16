# Can one included seat run concurrent sessions?

**Finding: no.** With the current seat layout a seat serves exactly one
session at a time, and `max_in_flight: 1` stays correct. An opt-in
`per_dispatch_home` seat setting now exists for operators who want to
evaluate concurrency anyway; it is off by default and changes nothing when
omitted.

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
| `$HOME/profile/**`                               | Pi agent dir: settings state, auth, caches | shared by every session of the seat |
| `$HOME/sessions/**`                              | Pi session dir (`--session-dir`): session-state entries | per-session ids, one shared directory |
| anything the agent writes under the child cwd    | the agent                           | shared: cwd is `$HOME/work` (offline seat) or the registered worktree (scoped production) |
| `$HOME/jobs/<dispatch-uuid>/claim-<n>`           | preload gate, `O_EXCL` create       | per dispatch           |
| `$HOME/jobs/<dispatch-uuid>/answer-<n>.tmp` -> `answer-<n>` | preload gate (`work-session.ts`), temp + rename | per dispatch, per turn |
| `$HOME/jobs/<dispatch-uuid>/permit-<n>`, `stop`  | host coordinator, not the child     | per dispatch           |

Written outside the seat home by the worker process (not shared files):
thought-capture rows and dispatch events in the worker database, keyed by
handoff id; the in-memory session registry, keyed by handoff id; the
in-memory warm pool (disabled for these seats, `warm_pool: false`); the
in-memory child-stderr tail buffer.

## Collision analysis for two concurrent sessions on one seat

- **No collision:** the job gate. Each dispatch owns
  `$HOME/jobs/<dispatch-uuid>/`; permit claims are exclusive creates and
  answer files are per-dispatch, per-turn. The gate state itself is
  process-local to each child.
- **Collision (shared mutable state):** `$HOME/profile`, `$HOME/sessions`
  and the child cwd. Both Pi processes would run against the same agent
  directory and the same session directory, and the same working directory.
  Pi's per-session file naming inside `--session-dir` and whatever it caches
  in `--agent-dir` are not part of any reviewed contract here, so both
  directories must be treated as shared mutable state. Two writers in one
  directory with no locking contract is exactly what `max_in_flight: 1`
  exists to prevent.
- **Read-only, safe:** the token, projects map, profiles and launcher
  scripts.

Conclusion: the seat home is not safe for two concurrent sessions. The
dispatch-unique job gate is necessary but not sufficient.

## Opt-in `per_dispatch_home`

`options.per_dispatch_home: true` on a `stdio-acp` seat (default `false`;
omitting it is byte-identical to today) makes the adapter give each dispatch
its own home:

- a unique `dispatch-home-*` subdirectory of the seat home root (the parent
  of `options.cwd`) is created per dispatch and provisioned with empty
  `work/`, `profile/` and `sessions/` directories;
- the child spawns with that directory's `work/` as its cwd and `HOME`
  pointed at the dispatch home;
- the directory is removed when the dispatch ends, success or failure;
- the warm pool is bypassed while the setting is on: a pooled process would
  freeze the first dispatch's home for every later dispatch.

What this isolates: the child cwd, `$HOME/sessions` and `$HOME/profile` —
the three collision sources above. What it does not do:

- The shipped `seat.json` and launchers bake absolute seat-home paths into
  the seat args (`env -i HOME=@HOME@ ... $HOME/launch.sh`), so a rendered
  seat ignores the adapter's `HOME`. A `per_dispatch_home` rendering must
  let `HOME` reach the launcher from the inherited environment and resolve
  every path from `$HOME` at runtime.
- `token` and the profile content (`settings.json`, `models.json`,
  extensions) live in the original seat home and must be provisioned into
  each dispatch home by the launcher. Symlinking `profile` re-shares the
  state this setting exists to isolate; a token file may be symlinked
  read-only, profile content should be copied.
- The scoped preload's jobs root is `loopback.ts`'s own directory, which
  stays in the original seat home. That remains safe: job directories are
  dispatch-unique there too.

Tests: `packages/agentchat/test/adapters/stdio-acp-per-dispatch-home.test.ts`
spawns a fake ACP child over the real stdio wire and proves both halves —
with the setting off, two concurrent sessions write the same shared seat-home
files; with it on, every child write lands in a distinct per-dispatch home
that is removed afterwards.

Even with `per_dispatch_home` on, treat concurrency as unqualified until a
real Pi run passes: gateway admission, per-seat `max_in_flight`, capacity
groups and the approval process in `README.md` all still assume one session
per seat.