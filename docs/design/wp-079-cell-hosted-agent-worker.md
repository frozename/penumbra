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
- The worker serves the ACP client capabilities `fs/read_text_file`, `fs/write_text_file` and `terminal/*` against the host worktree. `terminal/create` goes through `write-tools-executor.ts` to `spawnSandboxed` in `worker/sandbox-sp`

## Status

This draft ended early: the source text was truncated partway through the "Today (T0 reality)" section. The remaining sections (proposed design, decisions needed, rollout and tests) still need to be written before this note is complete.
