# Non-git project contexts and project registration (design note)

Date: 2026-12-23. Status: draft for owner review. Nothing described here is implemented.

This note is the design for WP-023 of the platform plan (release R3, tracked in #720): run a
session whose workspace is a directory of files with no repository, and register such projects
through the daemon API instead of only by editing `projects.yaml`. The decision it rests on is
recorded in [the workspace-context model ADR](decisions/workspace-context-model.md). WP-023 needs
WP-007, which is merged (#714 to #717). Section 11 lists the questions that need an owner
decision; everything else is a proposal that the implementation PRs can follow.

## 1. Summary

- A project gains a `kind`: `git` (the default, unchanged), `directory` (a source directory that
  is copied into a fresh directory for each attempt) or `scratch` (an empty directory for each
  attempt).
- A non-git dispatch always runs in its own attempt directory under one daemon-owned workspaces
  root. It never runs in the source directory, never shares a cwd with another attempt, and never
  invokes git, creates a branch, or touches GitHub.
- The stages that only make sense for a branch (rebase, PR, `dispatch_land`, plan stacking,
  worktree GC) refuse a non-git handoff with a typed error. They are not emulated.
- The reconciler gives a non-git attempt a files verdict: what changed against the seeded copy,
  whether the declared outputs exist, and optionally the project's own `verify` commands.
- `POST /projects` registers `directory` and `scratch` projects. Registrations live in a new
  daemon table and are composed with `projects.yaml`; the daemon never writes operator files.
- Everything ships behind `PENUMBRA_NON_GIT_PROJECTS` (`off` by default), and the table arrives
  through the gated schema migration (`PENUMBRA_ALLOW_MIGRATE`).
- The isolation label does not change: an attempt directory is a host directory, not isolated,
  until the Cell-hosted agent work (WP-079) exists.

## 2. The code as it is today

| Fact | Where |
| --- | --- |
| Projects come only from `projects.yaml`. `ProjectEntrySchema` has `project_id`, `root_path`, `gh_repo`/`remote`, `dreaming`, `reconcile`, `auto_rebase`, `package_manager`, `verify`. There is no kind and no git probe. | `packages/core/src/projects/schema.ts:36` |
| The file is read by a hand-written line parser. Any line it does not recognise fails the whole load, so a build that predates a new key cannot read a file that uses it (AGENTS.md says so for `verify`). | `packages/core/src/projects/registry.ts:266` |
| Four kinds of process read the file independently: the daemon (at start and on `daemon_reload_config`), each worker (at start, on the `agentchat_reload` control message, and again when it meets an unknown `project_id`), the MCP server (cwd to `project_id` resolution, cached by mtime) and several CLI commands (`worktree gc`, `worktree strip-node-modules`, `chain-work`, delivery policy). | `packages/cli/src/commands/start.ts:257`, `packages/agentchat/src/worker/project-registry.ts`, `packages/mcp/src/tools/registry.ts:339`, `packages/cli/src/commands/worktree-gc.ts:255` |
| `reconcileModeOf` returns the explicit `reconcile` value, else `full` when `verify` is declared, else `git-only`. Projects that rely on the built-in checks, rebase or PR creation must say `reconcile: full`. | `packages/core/src/projects/schema.ts:78`, AGENTS.md (project registry section) |
| A worktree is `git worktree add` under `<root_path>-worktrees/<handoff_id>`. | `packages/core/src/worktree/manager.ts:693` |
| With `use_worktree: false`, or an adapter that cannot take a cwd, the agent runs in the registered `root_path` itself: every such dispatch of the project shares one cwd. | `packages/agentchat/src/worker/worktree-integration.ts:100`, `:119` |
| The reconciler returns early when the handoff has no worktree, and when the project's mode is `off`. Every other stage reads branches and refs. | `packages/agentchat/src/worker/merge-reconciler.ts:3019`, `:3029` |
| `dispatch_land` runs git in the project's `root_path`, or in the daemon's own checkout when the project is unknown. | `packages/daemon/src/routes/dispatch-land.ts:485` |
| Worktree GC decides by probing whether the branch landed; the prompt routing guard runs `git cat-file` against `branch_base`. | `packages/daemon/src/sweepers/worktree-gc.ts:127`, `packages/core/src/services/dispatch-routing-guard.ts:128` |
| The daemon's fs, shell and `worktree_inspect` routes resolve a handoff's worktree and confine paths to it. A handoff without one gets `not_found`. | `packages/daemon/src/routes/worktree-resolve.ts:42`, `packages/daemon/src/routes/fs.ts` |
| With a non-empty registry, a start that names an unknown `project_id` is rejected with `unknown_project`, but an internal hop drops the id and continues without a project, in the default checkout. | `packages/daemon/src/routes/chains.ts:1089` |
| A seat with `allowed_project_ids` serves exactly those ids; a seat without it serves every project. | `packages/core/src/permissions/project.ts:1` |
| The task taxonomy is software-shaped (`plan_refine`, `implement_small`, ..., `unknown`) and drives stale thresholds, TTLs and routing. `task_type` columns are plain `TEXT`. | `packages/api-contract/src/agent-performance.ts:3`, `packages/core/src/db/schema.ts:383` |
| No test dispatches against a non-git root. | none found |

Mechanisms this design reuses rather than reinvents:

- the scratch dispatch path (`cwd_override`), where the daemon chooses a directory and the worker
  re-validates it as strictly as the daemon did
  (`packages/agentchat/src/worker/scratch-dispatch.ts:55`);
- the #713 must-block policy (`isolation_requirement`, `blocked_isolation`) and the job scopes and
  heavy-stage gate that every reconciler command already runs under;
- the `/health` `features` block and the tri-state flag shape of `PENUMBRA_START_IDEMPOTENCY`;
- the per-project `verify` commands, which already run without a shell.

## 3. What a non-git project context is

### 3.1 Kinds

| Kind | Source | Attempt directory | Typical use |
| --- | --- | --- | --- |
| `git` | A git checkout at `root_path` | A git worktree, as today | Engineering work. Unchanged. |
| `directory` | An existing host directory at `root_path`, treated as read-only input | A copy of the source, made before the agent starts | Analysis of supplied files, document work |
| `scratch` | None | An empty directory | Ask, research, drafting from nothing |

A YAML entry without `kind` is `git`. Existing entries are not edited and keep exactly their
current behaviour, including the `reconcile` defaulting above.

### 3.2 The workspace context

For a non-git handoff the daemon builds a workspace context when it creates the handoff (chain
start and every hop) and stores it with the handoff. It is the only description of the workspace
the worker acts on.

```json
{
  "v": 1,
  "kind": "directory",
  "project_id": "q4-timings",
  "source_root": "<canonical source directory>",
  "workspaces_root": "<canonical workspaces root>",
  "expected_outputs": ["summary.csv", "report.md"],
  "seed_limits": { "max_bytes": 1073741824, "max_files": 10000 }
}
```

`GET /handoffs/:id` presents it as `workspace_context` with three more fields that the daemon
derives itself: `attempt` (the current dispatch attempt), `attempt_dir` and `ready_at` (from the
latest `dispatch.workspace_ready` event, or null).

The layout under the workspaces root is fixed, so neither side ever takes a path from the other:

```text
<workspaces root>/<project_id>/<handoff_id>/attempt-<n>/   the agent's cwd
<workspaces root>/<project_id>/<handoff_id>/state-<n>/     seed listing, per-dispatch storage root
```

`project_id` matches `^[a-z][a-z0-9_-]*$` and handoff ids are daemon-minted, so neither can
traverse. The state directory sits beside the attempt directory, not inside it, so nothing the
worker writes for itself ends up in the agent's files or in an artifact manifest.

### 3.3 Invariants

1. A non-git dispatch never runs with the source directory as its cwd, and two attempts never
   share an attempt directory (a requeued handoff gets `attempt-2`, it does not adopt
   `attempt-1`).
2. No code path for a non-git handoff invokes git, creates `.git`, records a `branch_name`, or
   calls GitHub.
3. Attempt directories exist only under the workspaces root, which is outside the storage root,
   the operator config directory and every project root.
4. Git projects behave exactly as before. In particular `reconcileModeOf` is unchanged for every
   entry without `kind`.
5. Registration never writes `projects.yaml` or `agents.yaml` and never adds a project to any
   seat's `allowed_project_ids`.
6. The isolation label stays "host directory, not isolated".
7. Every refusal is a typed error. No refusal falls back to a git path, a shared cwd or host
   execution that the dispatch did not allow.

### 3.4 What is refused

At registration (section 7.1 describes how the checks run), with 400 or 409 and a specific
`error.code`:

- a `root_path` that does not resolve, is not a directory, or resolves (after symlinks) outside
  every root in `PENUMBRA_PROJECT_REGISTRATION_ROOTS`;
- `/`, the home directory itself, the storage root, the operator config directory and the
  workspaces root, or any path inside them or containing them;
- a root that overlaps another project's root or worktree base in either direction;
- a root that is inside a git work tree or has a `.git` entry (register the git project instead);
- `kind: git`, and the git-only fields `gh_repo`, `remote`, `auto_rebase`, `package_manager`,
  `reconcile` and `verify` (v1 API boundary, decision D4);
- a `project_id` already used by `projects.yaml` or by a registration with a different body.

At dispatch, on `POST /chains/start` and `POST /handoffs` for a non-git project:

- `use_worktree: false` (it would mean a shared cwd), `branch_base`, `isolated_install`,
  `open_pr_on_review` and `cwd_override` (400 `field_unsupported_for_kind`, naming the field).
  Omitting `use_worktree` or sending `true` is accepted: the attempt directory is the non-git
  counterpart of a worktree;
- `expected_outputs` on a git project (400 `field_unsupported_for_kind`);
- a project that is not dispatchable because the flag excludes its kind, it is disabled, its row
  is shadowed or its root is unavailable (409 `project_not_dispatchable`, with `reason`
  `flag_off`, `disabled`, `shadowed` or `root_unavailable`). Such an id stays known to the
  registry, so the internal-hop path that drops an unknown `project_id` and continues never
  applies to it: continuing without the project would run the hop in the default checkout.

Entry points that are git-shaped or not yet designed for files answer 409
`project_kind_unsupported` in v1: `POST /tasks` and the orchestrate and ad-hoc session routes,
`plan_start`, and follow-up turns (`POST /conversations/:id/turns`). `dispatch_land` answers
409 `land_unsupported_for_kind` (section 6.4). Decision D9 covers whether v1 should support
any of these.

## 4. Registration API

### 4.1 Flag

`PENUMBRA_NON_GIT_PROJECTS`, registered in `packages/config/src/env.ts`, read once at start as
`services.settings.nonGitProjects`. Any other value reads as `off` and logs `invalid
PENUMBRA_NON_GIT_PROJECTS=<value>, using default`.

| Value | Behaviour |
| --- | --- |
| `off` (default) | Nothing new is served. `/projects` routes answer 404. YAML entries with a non-git `kind` still load, so the file stays valid, but starting work on them answers 409 `project_not_dispatchable` (`flag_off`). Registered rows are kept and not used. The workspace GC does not run. |
| `yaml` | Non-git entries from `projects.yaml` are dispatchable. `GET /projects` is served; registration writes answer 409 `registration_disabled`. Registered rows stay undispatchable. |
| `on` | Registration writes are served and registered projects are dispatchable. |

`yaml` lets the runtime be proven on one operator-written entry before the API is opened. The
`/health` `features` block gains `non_git_projects` with the current value. In the contract
handshake (#752) the feature `non_git_projects` is listed only at `on`, following that change's
rule that only fully enabled features are advertised. Feature names use the underscore spelling
of the existing `features` keys, not the `non-git-projects` spelling in the plan catalogue.

Two companion settings, read at start:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PENUMBRA_WORKSPACES_ROOT` | unset | Absolute path of the daemon-owned workspaces root, set to the same value for the daemon and every worker. With it unset, or overlapping the storage root, config directory or a project root, the daemon logs one warning and behaves as `off` (decision D3). |
| `PENUMBRA_PROJECT_REGISTRATION_ROOTS` | unset | Colon-separated absolute directories that a registered `directory` project's root must resolve inside. Unset means only `scratch` projects can be registered (decision D5). |

### 4.2 Routes

All routes require the shared bearer. A worker token gets 403 `principal_forbidden`, the same
answer as `dispatch_land`. The daemon's routes use only `GET` and `POST`, with actions as
`POST /<resource>/:id/<verb>`; these follow that.

| Route | At `off` | At `yaml` | At `on` |
| --- | --- | --- | --- |
| `GET /projects` | 404 | 200 | 200 |
| `GET /projects/:project_id` | 404 | 200 or 404 | 200 or 404 |
| `POST /projects` | 404 | 409 `registration_disabled` | 201, or 200 with `"idempotent": true` |
| `POST /projects/:project_id/disable` | 404 | 409 `registration_disabled` | 200 |
| `POST /projects/:project_id/enable` | 404 | 409 `registration_disabled` | 200 |

`GET /projects` lists every project, git ones from `projects.yaml` included, so a client can
import the existing registry read-only. It accepts `?kind=` and `?source=` filters. There is no
delete route in v1: a registration is disabled, and the row is kept because handoffs refer to it.
YAML projects cannot be disabled through the API (409 `project_managed_by_file`).

No MCP tool is added. Registration is a control-plane action for the operator and the platform
adapter, not something a dispatched agent should reach through its tool list.

### 4.3 Schemas

New module `packages/api-contract/src/projects.ts`:

```ts
export const ProjectKindSchema = z.enum(["git", "directory", "scratch"]);
export const RegistrableProjectKindSchema = z.enum(["directory", "scratch"]);
export const RegistryProjectIdSchema = z
  .string()
  .max(64)
  .regex(/^[a-z][a-z0-9_-]*$/);

export const ProjectRegistrationRequestSchema = z
  .strictObject({
    project_id: RegistryProjectIdSchema,
    kind: RegistrableProjectKindSchema,
    root_path: z.string().min(1).max(1024).optional(), // directory only
    display_name: z.string().trim().min(1).max(120).optional(),
    eligible_agents: z.array(z.string().min(1).max(128)).min(1).max(32), // decision D6
    attribution: AttributionSchema.optional(), // same rules as the start routes
  })
  .superRefine(rootPathMatchesKind);

export const ProjectViewSchema = z
  .object({
    project_id: z.string(),
    kind: ProjectKindSchema,
    source: z.enum(["projects_yaml", "registered"]),
    root_path: z.string().nullable(),
    display_name: z.string().nullable(),
    reconcile: z.object({
      mode: z.enum(["off", "git-only", "full", "outputs"]),
      explicit: z.boolean(),
    }),
    verify_declared: z.boolean(),
    eligible_agents: z.array(z.string()).nullable(), // null: every seat the seat rules allow
    dispatchable: z.boolean(),
    not_dispatchable_reason: z
      .enum(["flag_off", "disabled", "shadowed", "root_unavailable"])
      .nullable(),
    disabled_at: z.string().nullable(),
    created_at: z.string().nullable(), // registered projects only
    attribution: AttributionSchema.nullable().optional(),
  })
  .loose();

export const WorkspaceContextSchema = z.strictObject({
  v: z.literal(1),
  kind: RegistrableProjectKindSchema,
  project_id: RegistryProjectIdSchema,
  source_root: z.string().nullable(),
  workspaces_root: z.string(),
  expected_outputs: z.array(RelativeOutputPathSchema).max(32),
  seed_limits: z.strictObject({
    max_bytes: z.number().int().positive(),
    max_files: z.number().int().positive(),
  }),
});
```

`RelativeOutputPathSchema` is a POSIX relative path of at most 256 characters with no empty,
`.` or `..` segment, no leading `/`, no backslash and no NUL. v1 takes exact paths, not globs.

`reconcile.explicit` is false when a git project's mode comes from the defaulting rule. A
client can then see a git project that silently runs `git-only`, which is the trap the operator
note about `reconcile: full` describes.

`ChainStartRequest` and the hop body gain `expected_outputs` (same schema). The chain start
response and every handoff read add `workspace_context` for non-git handoffs.

### 4.4 Semantics

- **Idempotent by id.** The daemon stores a SHA-256 of the canonical request body (keys sorted,
  `attribution` included). Registering the same `project_id` with the same body answers 200 with
  the stored view and `"idempotent": true`; with a different body, 409 `project_id_conflict`. No
  `Idempotency-Key` header is needed.
- **Validation order.** Schema, then flag, then caps (at most 256 registered projects), then path
  checks (section 7.1), then the insert. A refused request writes nothing.
- **`eligible_agents`.** Every name must be a seat in the live roster (400
  `unknown_agent`). It narrows, never widens: a seat that has `allowed_project_ids` must still
  list the project to serve it.
- **Composition with `projects.yaml`.** The daemon's registry is the YAML entries plus the enabled
  registered rows. A YAML entry always wins. If the operator later adds a YAML entry whose id a
  row already uses, the row is reported `shadowed` and the YAML entry is used; the load does not
  fail.
- **Effect.** A registration takes effect for the next start, without a reload. The daemon swaps
  its composed registry in the same request, and `daemon_reload_config` rebuilds the same
  composition from the file and the table. The composed registry lists every entry, each marked
  dispatchable or not with its reason; consumers that iterate it and run git filter on `kind`.
  Workers need no reload, because a non-git dispatch carries its workspace context (section 6.1).
- **Disable.** New starts and hops answer 409 `project_not_dispatchable` (`disabled`). Handoffs
  already created keep their stored context and still run; cancel them if they should not.
- **Audit.** Each registration, disable and enable is logged with the project id, kind and the
  caller's attribution, and the row keeps `created_at`, `updated_at` and `disabled_at`.

### 4.5 Registration and `reconcile: full`

Git projects stay YAML-only in v1, so the operator note that unset projects default to
`git-only` keeps applying exactly as now, and the regression test in section 9 pins it. If a
later change lets the API register git projects, that route must require `reconcile` explicitly
(400 `reconcile_required`), so no API-registered project can fall into `git-only` without saying
so. For non-git entries in `projects.yaml`, `git-only` has no meaning and fails the load; the
registration body does not take `reconcile` at all. Section 6.3 defines the three levels for
non-git kinds.

## 5. Storage and migration

### 5.1 Schema change

One gated bump: `SCHEMA_VERSION` 50 to 51, or the next free number if another bump (for example
WP-033) lands first. `packages/core/src/db/schema.ts` has a single writer, so the two must be
sequenced on the merge train. The DDL goes in a new module,
`packages/core/src/db/registered-projects.ts`, in the same shape as `attribution-columns.ts`.

```sql
CREATE TABLE IF NOT EXISTS registered_projects (
  project_id            TEXT PRIMARY KEY,
  kind                  TEXT NOT NULL,
  root_path             TEXT,
  canonical_root_path   TEXT,
  display_name          TEXT,
  eligible_agents_json  TEXT NOT NULL,
  attribution_json      TEXT,
  request_hash          TEXT NOT NULL,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  disabled_at           TEXT
);
```

`handoffs` gains `workspace_context_json TEXT` through `HANDOFFS_ADDITIVE_COLUMNS`. It is NULL on
every existing row and on every git handoff.

`kind` has no `CHECK` constraint on purpose: the zod schema validates it, and adding a kind later
must not need a table rebuild. The workspace context is a column rather than a creation-time
event in the style of `isolation_requirement`, because a bump is happening anyway and a column
does not add another kind to the retention exemption list.

`task_type` values (section 6.6) need no migration: the columns are plain `TEXT`.

### 5.2 Cutover

The bump follows the existing commit-gated path. A schema-51 build refuses a schema-50 store
until `PENUMBRA_ALLOW_MIGRATE` names its exact commit. The implementing PR adds a "Schema 50 to
51 cutover" section to `docs/operations/schema-49-cutover.md` with the same parts as the 49 to 50
section:

| Step | Where | Cost |
| --- | --- | --- |
| `registered_projects` | `applySchema`, `CREATE TABLE IF NOT EXISTS` | New empty table |
| `handoffs.workspace_context_json` | `HANDOFFS_ADDITIVE_COLUMNS` | Metadata-only `ALTER TABLE`; nothing is backfilled |
| `db_meta.schema_version = 51` | `migrate` | One-way |

The flag stays `off` through the cutover. Operator checklist, as for every Penumbra promotion:
take the daemon's backup, set the migrate variable to the build commit, promote in an idle window,
rebuild the scoped units from the daemon source (this change adds config keys), confirm `/health`,
leave the flag off, record the registrar transition, and remove the migrate variable afterwards.

### 5.3 `projects.yaml`

The parser learns one scalar key, `kind`. An unknown value fails the load, like `reconcile`. For
a non-git entry, `reconcile` accepts `off` or `full` and `git-only` fails the load; `root_path`
is required for `directory` and must be absent for `scratch`, which has no source. The schema
validation in `ProjectEntrySchema` enforces the pairing.

Builds from before this change reject the `kind` line. Rolling back past it therefore means
removing non-git entries from the file first. This is the same caveat AGENTS.md already gives for
`verify`, and the runbook repeats it.

## 6. Runtime behaviour

### 6.1 Worktree: the attempt directory

The worker branches on `workspace_context` before any worktree or cwd resolution, so a non-git
dispatch never reaches `WorktreeManager`, `resolveDispatchCwd` or the registry-reload-on-miss
path. New module `packages/agentchat/src/worker/workspace-context.ts`:

1. **Validate.** Parse the context with `WorkspaceContextSchema`. Its `workspaces_root` must equal
   the realpath of the worker's own `PENUMBRA_WORKSPACES_ROOT` (`workspace_root_mismatch`
   otherwise). For `directory`, the source's realpath must still equal the stored canonical path
   (`workspace_source_changed`). The worker computes the attempt and state paths from its own
   root, the project id, the handoff id and the attempt number; it never uses a path from the
   payload.
2. **Check the volume.** A missing or unreadable workspaces root fails with
   `workspace_root_unavailable` before the agent starts. Free space below the seed size plus a
   1 GiB margin fails with `workspace_disk_full`.
3. **Seed.** Create `attempt-<n>` and `state-<n>` with mode `0700`. For `directory`, walk the
   source with `lstat` and copy regular files and directories, using a copy-on-write clone where
   the file system offers one and a plain copy otherwise. Symlinks, sockets, devices and FIFOs are
   skipped, and so is any `.git` entry; none is followed. Setuid and setgid bits are dropped. The
   walk stops at the seed limits (`workspace_seed_too_large`). `ENOSPC` during the copy fails with
   `workspace_disk_full`. A `scratch` attempt starts empty.
4. **Record.** Write the seed listing (path, size, mtime, mode) to `state-<n>/seed.json` and emit
   `dispatch.workspace_ready` with the counts of seeded and skipped entries, the bytes and the
   duration. A failure emits `dispatch.workspace_failed` with its code and fails the handoff the
   same way a worktree creation failure does.
5. **Run.** The agent's `cwd` and `repoRoot`, and the write-tools executor root, are the attempt
   directory. A permission-profiled dispatch also denies the source root, the storage root, the
   config directory and every other directory under the workspaces root. Occurrences of the
   source path in the prompt are rewritten to the attempt path, and the guard text says the
   directory is not a git repository and there is no branch to commit to. The per-dispatch
   `PENUMBRA_STORAGE_ROOT` is `state-<n>`.
6. **Close.** When the agent ends, walk the attempt directory again, compare with the seed listing
   and emit `dispatch.workspace_closed` with the created, modified and deleted counts and the
   bytes written. These counts replace the git-based `worktreeChanged` for outcome capture and for
   the reliability classifier's `no_worktree_activity` rule.

Non-git dispatches do not use the ACP warm pool in v1. Its processes are keyed by repo root and
cwd and keep the environment of their first dispatch; each attempt directory is new, so the
dispatch starts its agent cold and the pool is never mixed with git sessions.

New sweeper `packages/daemon/src/sweepers/workspace-gc.ts` removes
`<workspaces root>/<project_id>/<handoff_id>` once the handoff has been terminal for
`PENUMBRA_WORKSPACE_GC_GRACE_MS` (proposed 72 hours, decision D10). It runs only while the flag is
not `off`, refuses to act if the workspaces root's realpath changed, removes entries by `lstat`
walk (a symlink is removed as a link, its target is untouched), never touches a source root, and
emits `workspace.gc`. WP-024 can hold a directory longer until its manifest has been fetched.

### 6.2 Gates

- **Lanes.** `lane_open` and `lane_close` do not read git and work unchanged for a non-git
  implementer handoff; the gate status is whatever the reviewer records.
- **Reviewers.** v1 gives a reviewer no automatic copy of an implementer's attempt directory
  (decision D9). Review of files happens over the WP-024 manifest in the platform, or through the
  daemon's fs routes on the attempt directory.
- **Commands.** Any `verify` command runs under the same job scope, memory admission and
  heavy-stage lock as the git reconciler's commands.
- **Must-block.** A `t1_required` handoff never runs a `verify` command on the host. Until Cell
  can take a files snapshot as a workspace source (WP-074), the reconcile ends
  `blocked_isolation`, exactly as #713 handles a refused sandbox. It is never converted to a host
  run.
- **Prompt routing guard.** It checks git projects only. It never suggests a non-git project and
  never inspects one with git.
- **Seat eligibility.** A start or hop to a seat outside the project's `eligible_agents` answers
  409 `agent_not_eligible_for_project`, and role routing only picks from that list.

### 6.3 Reconcile

New module `packages/agentchat/src/worker/files-reconciler.ts`. `merge-reconciler.ts` is on the
legacy large-file list and gains only the branch that hands non-git handoffs to it. It runs no
git.

| Level | YAML spelling | What it does |
| --- | --- | --- |
| `off` | `reconcile: off` | No verdict, as for git. |
| `outputs` | unset (default) | Change counts against the seed listing and the presence of each `expected_outputs` path. No command runs. |
| `full` | `reconcile: full` with `verify` | `outputs`, then the `verify` commands in the attempt directory: both stages in order, with their stage timeouts, as for git. Registered projects cannot declare `verify` in v1 (decision D4). |

The default produces a verdict, as the WP-023 acceptance asks, and runs nothing, so it is as safe
as `off`. This differs from the platform's API design note, which proposed `off` as the default
for non-git kinds (decision D7).

The verdict is a new t0 event type, `reconciler.files_verdict`, rather than a variant of
`reconciler.verdict`, whose readers (including the `dispatch_land` gate) expect branch and sha
fields:

```json
{
  "mode": "files",
  "handoff_id": "...",
  "conversation_id": "...",
  "workspace_kind": "directory",
  "attempt": 1,
  "files_created": 2,
  "files_modified": 0,
  "files_deleted": 0,
  "bytes_written": 18342,
  "outputs": { "expected": ["summary.csv", "report.md"], "missing": [] },
  "verify": "skipped",
  "verified_at": "...",
  "duration_ms": 41,
  "summary": "2 created, 0 modified, 0 deleted; all expected outputs present"
}
```

The progress `merge_result` status reuses existing values, so outcome capture and routing scores
need no new enum value:

| Condition | Status |
| --- | --- |
| A `verify` command failed in either stage, or an expected output is missing | `test_failed`; the verdict names the stage or the missing paths |
| A `verify` command could not run, or was killed for resources | `test_failed` with `verification_environment_error: true`, as the git `verify` stage reports it |
| `t1_required` with no isolating backend for files | The handoff ends with isolation state `blocked_isolation` (#713); no command runs on the host |
| Nothing created, modified or deleted, and no expected outputs | `no_changes` |
| Otherwise | `verified` |

A non-git reconcile never reports `merged`, `rebased`, `rebase_conflict`, `typecheck_failed`,
`pr_opened` or `pr_creation_failed`.

### 6.4 Land

`dispatch_land` checks the handoff's workspace context first, before the verdict gates and before
any git call, and answers 409 `land_unsupported_for_kind` with the kind and a hint that files are
delivered through the artifact manifest (WP-024). `force` does not override it. Without this check
the route would run git in the daemon's own checkout for a project it cannot resolve. Nothing
merges, pushes or opens a PR for a non-git handoff, so the reconciler sweep that closes orphaned
PRs has nothing to do for them.

### 6.5 Other consumers

| Consumer | Behaviour for non-git kinds |
| --- | --- |
| Daemon fs, shell and exec routes | Resolve the current attempt directory as the root (computed by the daemon) and confine paths with the existing `resolveInsideWorktree`; the #713 host-execution refusal applies unchanged. |
| `worktree_inspect` | 409 `not_a_git_workspace` with the workspace context and the latest workspace event counts. |
| Daemon worktree GC, `penumbra worktree gc`, `worktree strip-node-modules` | Skip non-git entries: they have no `-worktrees` base and must never be probed with git. |
| MCP cwd resolver | Unchanged: it reads `projects.yaml` for git checkouts. A registered project is never inferred from a cwd; pass `project_id`. |
| Claim affinity and prewarm | A non-git dispatch has no repo affinity and is never prewarmed. |
| Extra workers (`workers.yaml`) | A `project_id` may name a non-git project; `hard` isolation works by id as today. |
| Dreaming | Acts only on entries with a `dreaming` block; registered projects have none. |
| Memory recall at dispatch | Uses the handoff's `project_id`, unchanged. Events an agent's own hooks record from inside an attempt directory resolve to no project, because the directory has no git root and no marker file. Accepted for v1. |

### 6.6 Task types

`AgentTaskTypeSchema` gains `research`, `analysis`, `document` and `ask` in the last slice, with
their own stale thresholds and TTLs, so non-engineering work stops landing in the `unknown`
bucket. Proposed thresholds: `ask` 10 minutes, `document` 45, `analysis` 60, `research` 90.
`ask` joins `NON_MUTATING_TASK_TYPES`; the others produce files. They map to the existing routing
task types `research`, `analysis`, `writing` and `other`. New types start with no routing history,
so routing falls back to its defaults until outcomes accumulate. This slice is independent of the
rest and can be split into its own issue (decision D11).

## 7. Security

### 7.1 Path confinement

- **At registration.** The daemon resolves `root_path` with `realpath` and runs every check of
  section 3.4 on the resolved path, then stores both forms. `/`, the home directory, the storage
  root, the config directory and the workspaces root are refused even when a registration root
  contains them.
- **At seed time.** The worker resolves the source again and fails if it no longer matches the
  stored path, which covers a root that was replaced with a symlink after registration. The walk
  never follows a link. A hard link inside the source is copied by content; its content was
  already readable to whoever could write the source.
- **During the run.** Penumbra-mediated tools (the write-tools executor, the daemon fs and shell
  routes, permission-profile deny roots) are confined to the attempt directory. A CLI agent's own
  shell runs as the operator's user with host access, as in a git worktree today. This is why the
  label stays "host directory, not isolated".
- **At cleanup.** The workspace GC only removes directories it can derive from a terminal handoff
  row, under the unchanged workspaces root.

### 7.2 Who may register

- Only the shared-bearer principal. Worker tokens get 403.
- No MCP tool registers or disables a project, so no seat or long-lived agent reaches it through
  its tool allowlist.
- Without `PENUMBRA_PROJECT_REGISTRATION_ROOTS`, the API cannot point a project at any existing
  host directory at all; it can only create `scratch` projects.
- A dispatched agent that runs a shell on the host can already read the bearer token and edit
  `projects.yaml`. The API does not add a capability such an agent lacks; the controls above keep
  it from becoming the easy path, and real containment comes with the Cell-hosted agent work.

### 7.3 Data boundary

Inputs of a files project are usually private. A seat without `allowed_project_ids` serves every
project today, so a newly registered project would be open to every such seat, including ones on
external providers. `eligible_agents` (decision D6) makes the set explicit at registration and is
enforced by the daemon at start, on hops and in role routing. It never adds a project to a seat's
allowlist.

### 7.4 Other controls

- Inputs are not scanned when they are seeded; R3 starts with operator-approved inputs. WP-024
  applies the credential-shaped-content scan before it serves any blob.
- Caps: 256 registered projects, 32 eligible agents, 32 expected outputs, the seed limits, and a
  16 KiB limit on the registration body.
- Logged paths go through the same sanitising as the registry's warnings; file contents are never
  logged.

## 8. Rollout and rollback

### 8.1 Slices

Each slice is its own draft PR on the merge train, paired with a registrar event, with fixtures
for any contract change in the same PR.

1. This design note and the ADR.
2. Contract and registry: `projects.ts` contract types, the `kind` key in the YAML parser, the
   composed registry interface, the non-git skips in GC and CLI consumers, and the
   `reconcileModeOf` regression tests. No schema change; with the flag `off` nothing is
   dispatchable.
3. Schema 51 (`registered_projects`, `handoffs.workspace_context_json`) with its cutover section,
   the `/projects` routes, the flag, and the `/health` feature.
4. Worker workspace contexts: validation, seeding, attempt and state directories, workspace
   events, start and hop validation and refusals, fs route resolution, and the workspace GC.
5. Files reconcile, the `dispatch_land` refusal, outcome capture and the reliability classifier.
6. Task types and thresholds (separable).
7. The runbook `docs/operations/non-git-projects.md`, the `non_git_projects` handshake feature,
   and the end-to-end acceptance test.

New logic lives in new modules:
`packages/core/src/projects/{kind,composed-registry,registration-checks}.ts`,
`packages/core/src/db/registered-projects.ts`, `packages/api-contract/src/projects.ts`,
`packages/daemon/src/routes/projects.ts`, `packages/daemon/src/sweepers/workspace-gc.ts`,
`packages/agentchat/src/worker/{workspace-context,workspace-seed,files-reconciler}.ts`. Files on
the legacy large-file list (`serve.ts`, `chains.ts`, `merge-reconciler.ts`, `agentchat-worker.ts`,
`env.ts`) gain call sites only, and each PR records their line counts before and after.

### 8.2 Activation

Activation on a deployed daemon is a separate, approved operator step. Merging activates nothing,
but once slice 3 is on `main`, the next restart of a service that runs from `main` needs the
schema 51 cutover first.

1. Run the schema 50 to 51 cutover in an approved idle window, with the flag `off`.
2. Create a dedicated workspaces directory on a volume with room for the expected inputs, set
   `PENUMBRA_WORKSPACES_ROOT` for the daemon and every worker, rebuild the scoped units from the
   daemon source, and restart in the window.
3. Set `PENUMBRA_NON_GIT_PROJECTS=yaml`. Add one `kind: scratch` entry to `projects.yaml`,
   reload, and run one chain on a local seat. Check: `/health` shows `non_git_projects: "yaml"`,
   the handoff has a `workspace_context`, `dispatch.workspace_ready` and a
   `reconciler.files_verdict` were recorded, the attempt directory has no `.git`, no branch was
   recorded, and `dispatch_land` answers 409.
4. Set `PENUMBRA_PROJECT_REGISTRATION_ROOTS` and `PENUMBRA_NON_GIT_PROJECTS=on`, register one
   `directory` project through `POST /projects`, and repeat the check. The platform's project
   work (WP-031) can then register through the API.

### 8.3 Rollback

1. `on` to `yaml`: registration writes answer 409 and registered projects become undispatchable.
   Rows and attempt directories stay.
2. To `off`: every non-git project is undispatchable. A non-git handoff that is still queued is
   failed at claim with `project_not_dispatchable` (`flag_off`) instead of waiting forever. YAML
   entries still parse, rows stay, attempt directories stay, and the workspace GC stops, so no
   data is removed.
3. Back to a schema-50 build: remove non-git `kind` entries from `projects.yaml` first, then
   restore the backup taken before the cutover (the standard Penumbra release rollback; a
   schema-50 build refuses a schema-51 store). Registrations exist only in the database, so they
   are lost with it and are registered again after the next upgrade. Attempt directories remain on
   disk and can be removed by hand.
4. Rehearse steps 1 to 3 on a throwaway storage root before activation, as WP-007 did. The
   rehearsal is recorded in the implementing PR.

## 9. Test plan

Every test uses temp directories, port-0 fixture servers and the fixture ACP agents under
`packages/agentchat/test/fixtures/`; none calls a model or a paid service.

| Area | Tests |
| --- | --- |
| Registry | `kind` parses; an unknown kind and `git-only` on a non-git entry fail the load; `root_path` pairing per kind. **Regression:** for entries without `kind`, `reconcileModeOf` returns `git-only` without `verify`, `full` with it, and the explicit value when set, exactly as before. |
| Composition | YAML wins on an id clash and the row reads `shadowed`; disabled rows are excluded; the flag value controls which entries are dispatchable. |
| Registration checks | Refused: outside the registration roots, through a symlink that escapes them, `/`, the home directory, the storage root, the config directory, the workspaces root, overlap with another root in either direction, inside a git work tree, a `.git` entry, not a directory, missing; `scratch` with a `root_path`. Accepted: a plain directory inside a registration root. |
| Routes | 404 at `off`; writes 409 at `yaml`; 201, idempotent 200 and 409 conflict at `on`; worker token 403; unknown agent in `eligible_agents` 400; disable then start 409; YAML project disable 409. |
| Schema | A schema-50 store gains the table and column only through the migrate gate; applying twice is a no-op; a fresh store has both; the schema snapshot fixture is updated in the same PR. |
| Start and hop | Each refused field returns 400 with its name; `expected_outputs` on a git project 400; seat outside `eligible_agents` 409; an internal hop naming a disabled non-git project is refused, not dropped to the default checkout; the start response and `GET /handoffs/:id` carry `workspace_context`. |
| Worker | Seeding copies regular files and skips symlinks, special files and `.git`; the seed limits stop the copy; simulated `ENOSPC` and a missing root fail before the agent starts with their codes; a source swapped for a symlink fails; a mismatched workspaces root fails; paths in the payload are ignored. |
| Concurrency | Two handoffs of one project run at once and each sees only its own files; a requeued handoff runs in `attempt-2` and never in `attempt-1`. |
| No git | The non-git dispatch, reconcile, land refusal and GC run with a `git` shim first on `PATH` that records any call and exits 1, and a `gh` shim likewise. Assert zero calls, no `.git` anywhere under the workspaces root or the source, no `branch_name` on the handoff. |
| Files verdict | Created, modified and deleted counts; a missing expected output gives `test_failed`; `verify` pass and fail on a YAML project; `t1_required` ends `blocked_isolation` and runs nothing on the host. |
| Land | `dispatch_land` answers 409 before any git call (the route's git runner is a spy that must not be called), with and without `force`. |
| Other routes | fs read of `../` from the attempt directory is refused; `worktree_inspect` answers 409; turns, tasks and plans answer 409 `project_kind_unsupported`. |
| GC | Reaps only terminal handoffs past the grace; a symlink planted under the workspaces root is removed as a link and its target survives; does nothing while the flag is `off`. |
| End to end | With the e2e sandbox daemon: register a `scratch` project, start a chain on a fixture agent that writes `report.md`, and check the WP-023 acceptance: the attempt completes with a status and a verdict and creates no `.git`, branch or GitHub object. |
| Unchanged | With the flag at its default, the existing chains, handoffs, worktree, reconciler and land suites pass unedited; the MCP registered-tool set test passes unchanged; no source file exceeds 700 lines. |

Gates for each implementing PR: `bun run typecheck`, `bun run lint:strict`, `bun run check:ci`,
and the daemon, core and agentchat CLI merge-gate slices, run from a clean worktree with Bun 1.4.3.

## 10. How WP-024 builds on this

WP-024 (artifact manifest emission) depends on WP-007 and on this package. What it takes from
here:

- **Where the outputs are.** For a non-git handoff the manifest is computed from the attempt
  directory, not a worktree diff. `workspace_ref` is the handoff id and the attempt number; the
  daemon resolves the directory from its own settings, so no path in a manifest is trusted.
- **What was produced.** The seed listing in `state-<n>/seed.json` lets the manifest separate
  created and modified files from unchanged inputs without git. Unchanged inputs are left out;
  deleted inputs are listed separately.
- **What was declared.** `expected_outputs` gives the manifest its declared entries, and the files
  verdict has already recorded which are missing, so a missing output is shown as missing, never
  invented.
- **Confinement.** The blob route serves only paths listed in the manifest, resolved inside the
  attempt directory with the same helper as the fs routes, skipping symlinks, and re-checks the
  digest on read.
- **Retention.** The workspace GC is where WP-024 holds a directory until its manifest has been
  fetched, so that Penumbra still keeps no long-term copy.
- **Flags.** `PENUMBRA_ARTIFACT_MANIFEST` stays independent. Git handoffs get manifests whatever
  this flag says; non-git handoffs need both flags on.

## 11. Open decisions for the owner

Each item states a proposal. None is decided.

| # | Question | Proposal |
| --- | --- | --- |
| D1 | Kind names. The plan catalogue says `files`; the platform API design says `directory` and `scratch`. Penumbra already uses "scratch" for workflow scratch worktrees. | Use `git`, `directory` and `scratch`, as the platform API design does, and keep the internal module names (`workspace-context`) apart from the scratch-worktree code. |
| D2 | One flag or two. | One tri-state flag, `PENUMBRA_NON_GIT_PROJECTS` with `off`, `yaml` and `on`, in the shape of `PENUMBRA_START_IDEMPOTENCY`. |
| D3 | Where attempt directories live. | No default: `PENUMBRA_WORKSPACES_ROOT` must be set, outside the storage root (which holds the bearer token and the database), the config directory and every project. The alternative is a default under the storage root. |
| D4 | What the API may register in v1. | Only `directory` and `scratch`, with no `reconcile` or `verify`. Git projects, and any project that runs commands, stay operator-written in `projects.yaml`. A later git registration route must require `reconcile` explicitly. |
| D5 | Which host directories the API may point at. | Only inside `PENUMBRA_PROJECT_REGISTRATION_ROOTS`; unset means `scratch` only. |
| D6 | Seat exposure of a registered project. | Require a non-empty `eligible_agents` on registration, enforced at start, on hops and in role routing. Required now can become optional later without breaking a client; the reverse cannot. |
| D7 | Default reconcile level for non-git kinds. | `outputs`: a verdict with no commands. The platform API design proposed `off`. |
| D8 | Statuses for files verdicts. | Reuse `verified`, `test_failed` and `no_changes`. The alternative is a new `outputs_missing` status, which touches outcome capture and routing. |
| D9 | Entry points in v1. | `POST /chains/start` and hops only. Follow-up turns, board tasks and orchestrate sessions, plans and reviewer seeding answer 409 until a later slice adds `seed_from_handoff`, the files counterpart of `branch_base`. |
| D10 | Attempt directory retention. | 72 hours after the handoff is terminal, configurable, with the GC stopped while the flag is `off`. |
| D11 | Task types. | Add `research`, `analysis`, `document` and `ask` with the thresholds in section 6.6, as the last slice of this package; or move them to their own issue if the owner prefers. |
| D12 | Seed limits. | 1 GiB and 10,000 files per attempt, with symlinks, special files and `.git` entries skipped and counted. |

## 12. Out of scope

- Running the agent or its commands in a sandbox lease (WP-074 files snapshot source, WP-079
  Cell-hosted agent). Until then a non-git attempt is a host directory.
- An input upload route. The platform places inputs in a directory under a registration root;
  Penumbra reads it.
- Deleting projects, API registration of git projects, per-user permissions, and per-project
  quotas beyond the seed limits.
- Follow-up turns, plans and orchestrate sessions on non-git projects (decision D9).
- Console changes beyond showing the kind.
