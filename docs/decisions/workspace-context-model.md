# Workspace-context model for non-git projects

Date: 2026-12-23. Status: accepted (2027-01-01). The owner accepted the design note's proposals
for all fourteen decisions, D1 to D14, listed under [Owner decisions](#owner-decisions). Records the decision WP-023 of the platform
plan (release R3, #720) needs before any code. The full design, with routes, schemas, migration,
tests and the open questions, is in [the design note](../non-git-project-contexts.md).

## Context

Every project Penumbra knows is a git checkout listed in `projects.yaml`. Nothing in the registry
says so, but everything above the handoff assumes it:

- a dispatch runs in a git worktree under `<root_path>-worktrees/<handoff_id>`, or, with
  `use_worktree: false`, directly in `root_path`, where concurrent dispatches share one cwd
  (`packages/agentchat/src/worker/worktree-integration.ts`);
- the merge reconciler, `dispatch_land`, worktree GC, plan stacking and the prompt routing guard
  read branches and refs, and `dispatch_land` falls back to the daemon's own checkout for a project
  it cannot resolve (`packages/agentchat/src/worker/merge-reconciler.ts`,
  `packages/daemon/src/routes/dispatch-land.ts`);
- the registry is read from the operator's file by four kinds of process, through a line parser
  that rejects any key it does not know (`packages/core/src/projects/registry.ts`);
- a seat without `allowed_project_ids` serves every project
  (`packages/core/src/permissions/project.ts`).

Release R3 needs research and analysis sessions whose workspace is a directory of files, with no
repository, branch or pull request fabricated for them, and a way for the platform to register
such a project without editing an operator file.

## Decision

1. **A project has a kind.** `git` is the default and covers every existing entry, whose behaviour,
   including the `reconcile` defaulting rule, does not change. `directory` names an existing host
   directory that is the read-only source of each attempt. `scratch` has no source.
2. **A non-git dispatch runs in its own attempt directory.** Each dispatch attempt gets a new
   directory, `<workspaces root>/<project_id>/<handoff_id>/attempt-<n>`, seeded by copying the
   source (`directory`) or empty (`scratch`). The workspaces root is one daemon-owned directory
   outside the storage root, the config directory and every project. The agent never runs in the
   source, two attempts never share a directory, and no step for a non-git handoff invokes git.
3. **The daemon decides the context and the worker re-checks it.** The daemon builds a workspace
   context when it creates the handoff and stores it on the handoff row. The context includes the
   reconcile level and a digest of the project's `verify` commands, never the commands. The worker
   validates the context against its own configuration and computes every path itself, as it
   already does for scratch dispatches. It runs `verify` commands only from its own registry, and
   only when their digest matches. No path travels from a worker or an agent to the daemon as an
   authority.
4. **Only a capable worker claims a non-git handoff.** A worker declares the context version it
   implements and a digest of its workspaces root in its registration metadata. The claim gate
   leaves a non-git handoff unclaimed for any other worker, as it already does for scratch and
   permission-profiled handoffs. A start answers 503 when no fresh worker is capable.
5. **A chain started inside a non-git attempt stays in its project.** If the parent handoff or the
   declared ambient handoff has a workspace context, a start that names no project inherits that
   project, and a start that passes `project_id: null` is refused. A start from inside an attempt
   can therefore never fall through to the default checkout. V1 also refuses a start that names
   another project (decision D13).
6. **Git-shaped stages refuse non-git handoffs.** Rebase, pull request creation, `dispatch_land`,
   plan stacking and worktree GC answer with typed errors. They are never emulated, for example
   with a throwaway repository.
7. **Non-git projects get a files verdict.** The reconciler compares the attempt directory with
   the listing taken when it was seeded, checks the outputs the dispatch declared, and optionally
   runs the project's `verify` commands under the existing job scopes and must-block policy. It
   reuses the existing result statuses and never reports a merge.
8. **Registrations live in the daemon's database.** `POST /projects` writes a
   `registered_projects` row; the daemon composes those rows with `projects.yaml`, where a YAML
   entry always wins. The daemon never writes `projects.yaml` or `agents.yaml`, and registration
   never adds a project to any seat's allowlist.
9. **Off by default.** Everything is behind `PENUMBRA_NON_GIT_PROJECTS` (default `off`), and the
   new table and handoff column arrive through the commit-gated schema migration
   (`PENUMBRA_ALLOW_MIGRATE`). The variable is read only once every guard and the files
   reconcile are on `main`. Until then the setting stays `off` whatever the environment says.
10. **The isolation label does not change.** An attempt directory is a host directory, not
    isolated, until agents run inside sandbox leases (WP-079).

## Consequences

- Research, analysis and document sessions can run without a repository, and concurrent attempts
  are isolated from each other at the directory level.
- WP-024 can build artifact manifests for non-git handoffs from the attempt directory and the seed
  listing, without git.
- Each non-git attempt costs a full copy of its inputs. The copy is read from descriptors checked
  against the walk, so v1 does not use copy-on-write clones. The seed limits and a free-space
  check bound the cost, and a workspace GC reclaims the space.
- Non-git work needs at least one worker that declares support. Other workers in a mixed fleet
  keep running git work and never claim a non-git handoff.
- A non-git dispatch starts its agent cold: the ACP warm pool is not used for attempt directories.
- Files cannot be landed. Delivery is through the artifact manifest and the platform.
- Rolling back past the schema change means restoring the pre-cutover backup, which drops the
  registrations; rolling back past the parser change means removing non-git entries from
  `projects.yaml` first.
- The surfaces that iterate the registry and run git (GC, CLI cleanup, the routing guard) must
  skip non-git entries, and each gains a test for it.

## Alternatives considered

- **Run in `root_path` with `use_worktree: false`.** This is what is possible today. Concurrent
  attempts share a cwd and write into the source. Rejected.
- **Give each attempt a throwaway git repository**, so the existing pipeline works unchanged. It
  fabricates git objects, which the WP-023 acceptance forbids, and every git-shaped stage would
  report results about a repository nobody asked for. Rejected.
- **Let the daemon write registrations into `projects.yaml`.** The file is the operator's, it is
  read by processes that do not reload together, and an older build fails to parse a key it does
  not know. Rejected.
- **A second registrations file read by every process.** Avoids the schema change, but the daemon
  would again write into the operator's config directory, and the registrations would sit outside
  the database backups and the gated migration path. Rejected.
- **Workers fetch registered projects from the daemon.** It keeps the worker's registry complete,
  but a start made right after a registration races the worker's refresh. Carrying the context on
  the handoff has no such race. Rejected.
- **One directory per handoff, adopted by a requeued attempt.** Mirrors worktree adoption, but needs
  the prior-attempt liveness proof to avoid two agents in one directory. A new directory per
  attempt needs no proof. Rejected for v1.
- **Rely on the agent's environment to name the project**, so the MCP server always sends it. A
  caller that ignores the environment would still reach the default checkout. The MCP tool does
  use the ambient handoff to name the project, but the daemon's lineage rule is the enforcement.
  Rejected as the only control.
- **Carry the `verify` commands in the context**, so a worker never needs its registry. Commands
  would then travel on the wire and run on whatever the handoff row says. Rejected: the worker
  runs only its own registry's commands, matched by digest.
- **Carry the context on a creation-time event, as `isolation_requirement` does.** Avoids a column,
  but the package needs a schema change anyway, and an event carrier would add another kind to the
  retention exemption list. Rejected.

## Owner decisions

The owner accepted the proposal for every decision in section 11 of the design note. The design
note records each answer with its reasoning; in brief:

- **D1, kind names.** `git`, `directory` and `scratch`; the internal module names
  (`workspace-context`) stay apart from the scratch-worktree code.
- **D2, flag shape.** One tri-state flag, `PENUMBRA_NON_GIT_PROJECTS`, with `off`, `yaml` and `on`.
- **D3, workspaces root.** No default: `PENUMBRA_WORKSPACES_ROOT` must be set, outside the storage
  root, the config directory and every project.
- **D4, what the API may register.** Only `directory` and `scratch`, with no `reconcile` or
  `verify`; git projects and projects that run commands stay in `projects.yaml`.
- **D5, host directories.** Only inside `PENUMBRA_PROJECT_REGISTRATION_ROOTS`; unset means
  `scratch` only.
- **D6, seat exposure.** A non-empty `eligible_agents` is required on registration and enforced at
  start, on hops and in role routing.
- **D7, default reconcile level.** `outputs`, a verdict with no commands.
- **D8, verdict statuses.** Reuse `verified`, `test_failed` and `no_changes`.
- **D9, entry points.** `POST /chains/start` and hops only. Follow-up turns, board tasks,
  orchestrate sessions, workflow runs, plans and reviewer seeding answer 409, both for a non-git
  project and from inside a non-git attempt.
- **D10, retention.** 72 hours after the handoff is terminal, configurable, with the GC stopped
  while the flag is `off`.
- **D11, task types.** Add `research`, `analysis`, `document` and `ask` as the last slice of this
  package.
- **D12, seed limits and walk.** 1 GiB and 10,000 files per attempt, the listed skips, copies from
  descriptors checked against the walk, and an `openat` walk before inputs come from anyone other
  than the operator.
- **D13, cross-project starts from an attempt.** Refused in v1 with 400
  `workspace_lineage_project_mismatch`.
- **D14, registration retry match.** `kind`, the canonical root path and the set of
  `eligible_agents`; the first caller's `attribution` and `display_name` are kept.

## References

- WP-023 and WP-024 in the platform plan; release R3 tracking issue #720.
- WP-007 (#714 to #717): attribution envelope, start idempotency and resumable event reads, which
  registration and the files verdict reuse.
- #713: must-block isolation, which governs `verify` commands on isolation-required handoffs.
- #752 (open): contract handshake, which advertises the `non_git_projects` feature once it lands.
