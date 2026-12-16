# WP-079: Cell-hosted agent worker (design note)

Date: set on merge. Status: Draft design note, not an ADR. Everything ships default-off. The follow-up ADR goes in `docs/decisions/`.

This note lives at `docs/design/wp-079-cell-hosted-agent-worker.md`. The `docs/design/` directory does not exist yet, so this document creates it. Penumbra has no ADR directory. `docs/plans/`, `docs/notes/` and `docs/quality/` are gitignored, so a document placed there never reaches git. The repo's only decision record is `docs/decisions/system-one-judge-recommendation.md`, so the follow-up ADR belongs in `docs/decisions/`.

## Problem

Penumbra #725 (Cell track stage C3, interactive workspace) tracks the work. Agentic included seats currently run as host processes in a host worktree labelled "not isolated" (T0). Under platform ruling R21, "Agents (ACP processes) run INSIDE the lease; Penumbra's worker becomes the client of a Cell-hosted agent." Until that is true, included seats cannot be read-confined.

The isolation tiers are:

- **T0**: host worktree, not isolated (today).
- **T1**: Cell lease for check or build commands, no network.
- **T2**: Cell agent or terminal workspace (not built).
- **T3**: cloud node.

This note covers the T2 dispatch path for one attempt, which maps to one Penumbra handoff. A seat is the logical agent identity. An attempt is a handoff.

Dependencies come first. WP-105 (adopt `@novaproto/exec-primitives` or retire it, TD-06) must close before WP-079 dispatches. WP-079 also needs WP-016 (ACP session continue, which adds columns and therefore a migration), WP-023 (non-git project contexts), WP-028 (isolation policy, must-block, #713), and the llamactl T2 seam WP-078 (#1672). WP-078 depends on Cell #169 (C3, Cell side) and WP-016.

## Today (T0 reality)

- The ACP agent is a local child process started through `startServer` in `packages/agentchat/src/adapters/stdio-acp-server.ts` and driven by `StdioAcpAdapter` in `stdio-acp.ts`. It runs on the orchestrator host, under launchd.
- The worker serves the ACP client capabilities `fs/read_text_file`, `fs/write_text_file` and `terminal/*` against the host worktree. `terminal/create` goes through `write-tools-executor.ts` to `spawnSandboxed` in `worker/sandbox-spawn.ts` (`routeRemoteHeavy` and `runRemoteHeavySpawn`). Heavy commands route to a T1 `check` lease through the llamactl backend, or run locally under the host `HeavyJobGate` (penumbra#250). The ACP child process itself is not sandboxed. Its `sandboxProfile` option does not confine the agent to a lease.
- Warm pooling keys on (agent, repoRoot). A seat with `placement: cell` cannot use the warm pool, so it pays full start-up cost on every dispatch until a lease-aware pool exists.
- `fleetReceiptBroker` replaces the inherited environment with `launchEnv`. The constructor throws if it is combined with `warmPool` or a model warmup, so a lease-hosted seat must use the same non-pooled path.
- The `mcpServers` list is passed per session. Inside a brokered lease the MCP endpoints are unreachable until C4, so MCP-dependent seats cannot run there yet.
- Cell side, the node implements `hello`, `version`, `probe`, `sync-plan`, `sync-apply`, `exec`, `run`, `prepare` and `gc`. `attach`, `fs`, `git-in`, `signal` and `sync-out` all return `reject` in `cell/packages/node/src/data-plane/arguments.ts`. The `agent` kind is refused with `KindNotOffered` in v1 (`isOfferedKind` returns false for any kind whose runtime is not `none`).
- llamactl side, `llamactl/packages/remote/src/sandbox/catalogue.ts` offers only `check-standard`. There is no attach, fs, signal or agent channel procedure in `procedures.ts`.
- Penumbra side, `HandoffStatusSchema` is pending, approved, redirected, rejected, dispatched, completed, failed and expired. `isolation_requirement` does not exist, and `worker/isolation-policy.ts` has not been written (WP-028, #713, must-block). Seat config (`AgentConfigSchema` in `packages/config/src/files/agents.ts`) has no placement field.
- Net effect: no T2 path exists. An included agentic seat can only run as a T0 host process, and nothing in the current code prevents a fallback to local placement once a remote route refuses. WP-028 closes that gap for T1, and WP-079 must not reopen it for T2.

## Goal and non-goals

Goal:

- Let one penumbra dispatch (one attempt, one handoff) run its ACP agent inside a Cell `agent` lease. The worker acquires the lease, imports the base with `git-in`, bridges ACP over `attach`, collects committed changes with `sync-out`, and applies the result to the handoff branch.
- Make placement a per-seat opt-in (`placement: cell`, naming open, see Open decisions). The default stays local, so no seat changes behaviour until it is opted in.
- Under `t2_required`, never start a local agent for the attempt. Refusals block with `blocked_isolation`.
- Close the C3 gate with an engineering session that runs end to end with no host-side agent process.

Non-goals:

- Not the ADR. The ADR follows this note in `docs/decisions/` once the open decisions are resolved.
- No brokered network beyond lease-scoped inference. MCP servers, package registry fetches and provider keys are C4 work.
- No reattach after an SSH transport drop (needs contract v2, cell #128).
- No in-lease ACP `fs/*` or `terminal/*` delegation back to the worker while attach is live (see Design, ACP over attach).
- No change to the merge train beyond what each merge already requires: a registrar event paired with each merge.
- No cloud node (T3).
- No warm pool for lease-hosted seats in this package.

Placement of this document: `docs/design/` is created by this note. Penumbra has no ADR directory. `docs/plans/`, `docs/notes/` and `docs/quality/` are gitignored, so a document there would never reach git. The follow-up ADR goes in `docs/decisions/`, beside `docs/decisions/system-one-judge-recommendation.md`, the repo's only existing decision record.

## Dependencies

Hard dependencies, with status as of this draft:

| Dependency | Owner | Needed for | Status |
|---|---|---|---|
| WP-105: adopt `@novaproto/exec-primitives` or retire it (TD-06) | penumbra | One supervision and ACP plumbing stack in the T2 worker rewrite | Must close before WP-079 dispatches |
| WP-016: ACP session continue (adds columns, a migration) | penumbra (#719) | Resuming an agent session across attempts | Not started. Migration requires `PENUMBRA_ALLOW_MIGRATE` set to the build commit |
| WP-022: contract version handshake | penumbra (#719) | Pinning the Cell contract version; `/health` advertises no version today | Not started |
| WP-023: non-git project contexts and project registration API (XL) | penumbra (#720) | Dispatching into a non-git project | Design note first |
| WP-028: isolation policy, `isolation_requirement` (must-block) | penumbra (#713) | `t2_required` semantics, refusal handling, grep invariant | Not implemented |
| WP-078: llamactl T2 seam (`sandbox.attach`, `sandbox.fs*`, `sandbox.signal`, `sandbox.agentChannel`, `sandbox.snapshot`, `sandbox.resume`), `agent-standard` class, lease-scoped inference bearer | llamactl (#1672) | Lease-hosted agent channel and attach | Not started. Needs the Cell re-vendor and export, Cell #169 and penumbra WP-016 |
| WP-075 / WP-076 / WP-077: Cell terminal and scratch kinds, lease survival across restart (`suspended`, snapshot, resume), `agent` kind | cell (#169) | Attach, fs and signal; restart and resume; the agent lease itself | Not started. Attach v1 has no reattach (#127). Attach v2 adds framed mux, resize and replay (#128). Agent kind is refused in v1 |
| WP-077 design: cell ADR #129 | cell | The agent kind contract | Draft, not accepted |
| Security review addendum for interactive kinds | cell | Required before any node offers a new interactive kind | Not written |
| `git-in` hardening (cell #122) | cell | Safe base import into the lease | Open |
| WP-080: `project_policies.isolation` gains `t2_required`, terminal and files panes | penumbra (platform) | Project-level opt-in | Consumes WP-079; not started |

Hard constraints from these rows:

- The worktree of record stays on the orchestrator host. Git and gh credentials, penumbra tokens and SSH keys never enter a lease.
- Cell ADR #129 and the security addendum must be accepted before the first `agent` lease is offered.
- Penumbra pins one exact Cell contract version (`sandbox-v1` while draft) and runs its fixtures. Any later contract change is a new `sandbox-vN.md` with fixtures and conformance in the same PR.

## Design

### Placement config

- Seat config gains one key. Naming is open (see Open decisions). The default is local, so existing seats are unchanged.
- Adding the key is a schema change in `packages/config/src/files/agents.ts`. Scoped launchd units must be rebuilt from daemon source after it lands.
- `AgentConfigSchema` is a strict zod object, so the key must be added to the schema before any seat uses it.
- Seats that cannot run in a lease (Devin, remote subscription agents) carry their real tier label and are not selectable under `t2_required`.
- The first candidates are included Pi ACP seats. Decision needed: which seats qualify and how the agent image is pinned and attested (Open decisions, item 8).

### Lease lifecycle

1. Dispatch requires `isolation_requirement: t2_required` (set only by the dispatcher, WP-028). `placement: cell` alone does not bypass the local route.
2. The worker calls `sandbox.offer`, then `sandbox.acquire` with kind `agent`, flavour `linux-container`, class `agent-standard` and `ttlS` at most 900 s.
3. On refusal, the worker emits `sandbox.refused { reason, retry_after? }` and retries within the wall-clock budget. When retries run out, the handoff enters `blocked_isolation` (or `blocked_isolation_timeout`). It never falls back to a local agent.
4. On acquire, the worker emits `sandbox.workspace_ready` after `git-in` succeeds, then `sandbox.agent_started` after `attach` opens. The handoff records lease id, node and image digest.
5. The worker renews the exec token when less than `ttlS/3` remains before the earlier of lease expiry and token `exp` (`exp = min(lease expiresAt, iat+900)`). Renewal stops at `createdAt + maxTtlS` (3600 s). No single dispatch outlives one lease. Longer work needs snapshot and resume (WP-076), or it fails.
6. `max_wall_clock_ms` for a `placement: cell` seat must fit inside 3600 s with margin for `git-in` and `sync-out`, or rely on WP-076.
7. Release is idempotent. On success or failure the worker calls `sandbox.release` with the outcome (`rc`, `secs`, `stage`).

### git-in

- The worker bundles the handoff base at `dispatchBaseline.baseSha` and sends `git-in { head, bytes }`. The reply is `{ head }`, which must equal the requested head.
- The node ignores repo config, hooks and filters. Submodules are unsupported, so a base with submodules is refused before import.
- Decision needed: whether the lease needs a WIP commit built with a temporary index. The ref name is deferred by the contract.

### ACP over attach

- The ACP channel uses `startServer`/`StdioAcpHandle`. A cell transport returns a handle whose `stdin` and `stdout` are the attach stream, under the same adapter contract as the local process. The new transport goes in `packages/agentchat/src/adapters/cell-acp.ts`, not in `stdio-acp.ts`, which is already over the 700-line gate.
- Attach runs in stdio mode. Bytes after the header LF go to child stdin. stdout is raw ACP. stderr is separate. There is no resize or detach in v1.
- Constraints: at most one live `exec`, `run` or `attach` per lease. Mutating verbs take exclusive workspace access. While attach is live the worker cannot call `fs`, `sync-out` or `exec` on that lease.
- An SSH disconnect kills the invocation's process group. There is no reattach in v1. The attempt fails and is handled per Failure and recovery.
- `StdioAcpOptions` advertises `fs/*` and `terminal/*` to the agent. Those are served by the worker against the host worktree, which cannot happen while attach is live. Proposed default: the agent uses its own in-lease tools, and the client capabilities are turned off for lease-hosted seats.
- Decision needed: in-lease tools (proposed) versus worker delegation, which needs a contract change (non-exclusive `fs`, or v2 multiplexing via cell #128).
- Warm pooling keys on (agent, repoRoot). Lease-hosted seats bypass the warm pool and `fleetReceiptBroker`'s `warmPool` combination (the constructor throws on it). They use the non-pooled path.
- Inside the brokered lease, `mcpServers` endpoints are unreachable until C4. MCP-dependent seats are not selectable under `t2_required` until then.

### Commit and sync-out

- `sync-out` for agents returns committed changes only, as a single-tip git bundle relative to the base. The patch format is scratch-only.
- Something must commit inside the lease after the agent's attach ends, because `attach` and `sync-out` are exclusive. The options are the agent committing itself, or an in-lease `exec` that commits after attach ends. Either way, `autocommitOnChainEnd`'s deny filter does not apply inside the lease. The equivalent check moves into the sync-out path (below).
- Decision needed: who commits and which deny filter runs in the lease.
- `sync-out` returns `refused` with reasons `denied-path`, `unsafe-entry` or `secret-content`. If any path fails policy, the whole write-back is refused.
- The worker validates the full reply before applying anything. It rechecks paths and content. Under `t2_required`, a lease refusal or a failed write-back never falls back to a local agent. The worker applies nothing until the full `sync-out` reply is validated.

- Bodies are capped at 512 MiB. A larger body fails the attempt.
- The worker checks that the bundle's `base` equals `dispatchBaseline.baseSha` before any import into the host repo.
- If the bytes received do not match the reply's declared size or digest, the attempt fails and nothing lands.

### Apply to the handoff branch

- Fetch the bundle into the host repo's object store. Do not check it out.
- Verify that `base` equals `dispatchBaseline.baseSha` and that `head` descends from it.
- Fast-forward the handoff branch (name from `resolveHandoffBranchName`) with hooks disabled. Never force-update.
- If the host branch or worktree moved since dispatch, the apply fails and the handoff moves to a blocked state. Nothing is overwritten.
- Apply does not merge. Landing stays with `dispatch_land`.
- Decision needed: the exact behaviour when the host worktree has moved (see Open decisions, item 5).

### Events and handoff fields

- Events (existing or proposed in WP-028 and WP-079):
  - `sandbox.refused { reason, retry_after? }`
  - `sandbox.blocked`
  - `sandbox.workspace_ready` (after `git-in` succeeds)
  - `sandbox.agent_started` (after `attach` opens)
  - Proposed: `sandbox.synced_out` and `sandbox.released`, each carrying the outcome.
- Handoff fields: `lease_id`, `node`, `image_digest`. These are recorded on the handoff and are not secrets.
- Status: `blocked_isolation` and `blocked_isolation_timeout` are sub-states. Whether they become `HandoffStatusSchema` values, and whether that bumps `API_CONTRACT_VERSION`, is open (Open decisions, item 7).

## Heavy-job interaction

- **Today:** agent terminal commands go through `spawnSandboxed`. They route to a T1 `check` lease on the llamactl backend, or run locally under the host `HeavyJobGate`.
- **Under `placement: cell`:** the agent's commands run inside its own agent lease, bounded by agent-class limits (6–8 GiB, 200 cpuPct). They are already confined. `routeRemoteHeavy` and `HeavyJobGate` are not used for these commands.
- **Labels:** `executor` and `executorFallbackReason` need either a new value (for example `in-lease`) or an explicit record that the command ran in the lease.
- **Pool contention on the Linux node:** agent leases and T1 check leases share pool memory, slots and CPU quota. Refusals include `ConcurrencyCap` and `PoolMemoryExhausted`.
- **Inference guard:** `InferenceGuardClosed` and decode-guard preemption can affect the agent's brokered inference. Preemption of the agent lease is possible.
- **Merge reconciler:** heavy stages (tests, typecheck) run after apply, on the host or T1, as today (`reconcilerRunner`).
- **`t2_required`:** a refusal blocks (WP-028 semantics) and never runs a local agent.

## Failure and recovery

| Case | Behaviour | Notes |
|---|---|---|
| Acquire refused | Emit `sandbox.refused`, retry within budget, then `blocked_isolation` | Never a local fallback under `t2_required` |
| ContractMismatch or `KindNotOffered` | Block, with reason | Never silent fallback |
| `git-in` rejected (unsafe entry, secret content, >512 MiB, submodules) | Fail attempt | Refused before the agent starts |
| Attach transport drops | SSH disconnect kills the process group; attempt fails | No reattach in v1 (needs cell #128) |
| Lease expiry, preemption or OOM mid-turn | Fail attempt; uncommitted work is lost | Snapshot via WP-076 if available |
| Worker crash or restart | Sweep orphans with `sandbox.list`, then release | Adoption via `reusePriorAttempt` / `priorAttemptDead` |
| `sync-out` refused (denied-path, secret-content) | Fail attempt; nothing lands | Whole write-back refused |
| Base or digest mismatch | Fail attempt; nothing lands | |
| Release failure | Idempotent retry; GC reaps | |
| Node drain mid-attempt | Active leases continue; new acquires refused | Refusal reason `Draining` |
| Inference route down | Typed upstream error; lease stays intact | |
| Host branch moved since dispatch | Apply fails, handoff blocked | No force update |

## Security

- Git and gh credentials, penumbra tokens, SSH keys and operator HOME never enter the lease.
- The branch push and land stay in the worker.
- Write-back goes only through the client, with validation before apply.
- Lease-scoped inference is the only egress. No MCP servers, package registry fetches or provider keys until C4.
- The contract's filename deny-list and content-scan regexes apply to `sync-out`. The worker rechecks them.
- Cell ADR #129 and the security review addendum must be accepted before the first `agent` lease is offered.
- Sandbox auth-matrix changes (llamactl #1672) need extra review.
- Under `t2_required`, no code path starts a local agent. A grep-level invariant enforces this.

## Open decisions

1. **Config naming and shape.** Options are `placement: cell` (this note's name) or `host | lease` (the catalogue's name). Also: the default, and whether a project policy or `t2_required` can force it.
   Decision needed: pick the name, default and forcing rules.
2. **Transport.** Options are direct SSH data plane, the llamactl `sandbox.agentChannel` / `attach` subscription (WP-078), or a `llamactl sandbox attach` CLI wrapping the existing `sandbox_command`.
   Decision needed: which transport to build first.
3. **ACP `fs/*` and `terminal/*`.** Options are in-lease agent tools (proposed, with client capabilities off for lease seats) or worker delegation (needs a contract change).
   Decision needed: in-lease tools or delegation.
4. **Commit inside the lease.** Options are the agent commits itself, or an in-lease `exec` commits after attach ends. The deny filter must be redefined for the lease path.
   Decision needed: who commits, and which filter runs.
5. **Apply mechanics.** Fetch, verify base, fast-forward without hooks. What happens when the host worktree changed meanwhile.
   Decision needed: block, rebase, or fail.
6. **Dispatches beyond 3600 s.** Renew to the cap, then snapshot and resume (WP-076), or fail.
   Decision needed: which of the two.
7. **Status and contract.** Whether `isolation_requirement` gains `t2_required` and how it is stored. Whether `blocked_isolation` becomes a `HandoffStatusSchema` value, and whether that bumps `API_CONTRACT_VERSION`. Also which handoff fields are added.
   Decision needed: storage, status shape, version bump.
8. **Agent image and seats.** Image provenance and digest pinning. Devin is not placeable. Pi ACP included seats are the first candidates.
   Decision needed: which seats qualify and how images are attested.
9. **Agent-lease priority and preemptibility.** Pool share against T1 checks, and whether agent leases can be preempted by the decode guard.
   Decision needed: priority values and preemptibility.
10. **WP-105 outcome.** Adopt `@novaproto/exec-primitives` or retire it. Decision: pending (WP-105). It must close before WP-079 dispatches. The aim is that the T2 worker rewrite does not carry two implementations of process supervision and ACP plumbing. The transport file `packages/agentchat/src/adapters/cell-acp.ts` must not be written until this is settled.
   Decision needed: adopt `@novaproto/exec-primitives` in the worker, or retire it and use the existing `stdio-acp` supervision, and record the outcome in the WP-105 entry.
11. **MCP and recall inside the lease before C4.** Today the lease network is brokered to the node's inference route only. Agent `mcpServers` endpoints are unreachable, and recall or other tools that need network access are unavailable. C4 adds the egress allowlist proxy that would change this. Options:
    - (a) Run the agent with no MCP servers and no recall. Its tools are in-lease only (`exec`, `fs`, `attach`). This is the default for the first `placement: cell` seats.
    - (b) Provide a read-only recall snapshot inside the workspace at `git-in` time. This adds no egress, but it puts data into the lease, so it needs its own review and a sync-out exclusion.
    - (c) Wait for C4.

    Whatever is chosen, `mcpServers` for a lease seat is set to empty, and the worker logs the reason.

    Decision needed: pick (a), (b) or (c) for the first cell seats, and confirm that lease seats never receive `mcpServers` until C4.

## Rollout and rollback

Each merge is paired with a registrar event. Nothing ships on by default.

1. Write the ADR in `docs/decisions/` (follow-up to this note). Cell #129 must be accepted first, along with the security review addendum for the `agent` kind. Registrar event: ADR merged.
2. Pin the Cell contract version `v1` in penumbra. Add the fixture runner and a simulator transport behind the default-off `t2-dispatch` flag. Registrar event: contract pin merged.
3. Add the `placement` config key and schema, default `host`. Rebuild the scoped launchd units from daemon source. Registrar event: config merged, units rebuilt.
4. Add `isolation_requirement: t2_required` (storage and version bump per Open decisions, item 7) and the grep invariant. Registrar event: WP-028 semantics merged.
5. Dry runs on the Linux node with one included seat. Simulator first, then real leases, with no host-side agent process in the path. Registrar event: dry-run record.
6. Opt in one seat by config (`placement: cell`). Registrar event: seat opt-in recorded.
7. Project policy opt-in through the platform (WP-080, `project_policies.isolation`). Registrar event: platform change merged.

**Rollback:**
- Revert the seat to `placement: host`. This is the config revert. It takes effect after the scoped units are rebuilt.
- Kill switches: a `t2-dispatch` flag set off, and a disabled-flag file that is defined in the ops doc. Setting either stops new leases and routes new dispatches to host placement, unless `t2_required` is set, in which case they block.
- Orphaned leases: run `sandbox.list`, then release each lease that belongs to this client.
- Do not roll back the contract pin or the schema field. They are inert when the flag is off.

## Tests and acceptance

- **Grep invariant:** with `t2_required`, no code path starts a local agent. The check fails the build if the local agent executor is reachable from that path.
- **Patch equality:** the patch produced by `sync-out` in the lease equals the patch applied to the handoff branch.
- **Refusal:** a lease refusal (including `KindNotOffered` and `ContractMismatch`) gives `blocked_isolation`, and no local agent starts.
- **Restart:** a node restart follows WP-076 (`suspended`, snapshot, resume).
- **Digest mismatch:** a `sync-out` digest mismatch fails the attempt, and nothing lands.
- **Refused write-back:** `sync-out` with `refused` entries fails the attempt, and nothing lands.
- **Base moved:** if the host branch moved since `dispatchBaseline.baseSha`, apply fails and the handoff is blocked. No force update.
- **Credentials:** no git, gh, penumbra or SSH material is present in the workspace, argv, env or logs.
- **Duration:** `max_wall_clock_ms` for a cell seat fits within 3600 s with margin for `git-in` and `sync-out`, or uses snapshot and resume.
- **C3 gate:** the engineering session runs end to end with no host-side agent process.
- **Size gate:** `sandbox-spawn.ts` and `stdio-acp.ts` do not grow beyond call sites. New code is in new modules, and no file exceeds the 700-line limit.
- **Offline:** tests run with no paid provider calls.
- **Review:** worker and stdio ACP adapter changes get reviewers with that expertise. Sandbox auth-matrix changes get extra review.

## References

- #725 (penumbra, C3 tracking)
- #719 (penumbra, R2)
- #720 (penumbra, R3)
- #713 (penumbra, WP-028)
- #250 (penumbra, HeavyJobGate)
- #169 (cell, C3)
- #129 (cell, agent kind ADR)
- #126 (cell, read-only fs)
- #127 (cell, attach v1)
- #128 (cell, attach v2)
- #122 (cell, hardened git-in)
- #1672 (llamactl, WP-078)
