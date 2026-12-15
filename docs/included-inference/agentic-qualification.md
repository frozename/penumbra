# Agentic qualification for included inference

This checklist covers what must pass before an included-inference seat may enter
executor routing, how to enable a seat once qualified, and which properties are
fixed facts rather than gates. It names checks on this branch. It does not carry
qualification results, decisions or account details; those live in a private
record (see below).

## Gates

The [README](README.md) keeps tool-free included seats out of executor routing
until four gates pass qualification: isolated worktrees, tool output filtering,
request authorization and cancellation. A seat name or project ID alone proves
none of these conditions. Each gate maps to a named check on this branch:

| Gate                   | Evidence on this branch                                                                                                                                                                                                                                                    | Check command                                                                                                                                       |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Isolated worktrees     | `packages/core/test/worktree/manager-isolated.test.ts` covers isolated install mode, workspace-local links and links that escape the worktree. `packages/agentchat/test/worker/worktree-manager.test.ts` covers the worker-side manager.                                   | `bun test packages/core/test/worktree/manager-isolated.test.ts packages/agentchat/test/worker/worktree-manager.test.ts`                              |
| Tool output filtering  | `packages/agentchat/test/worker/maestro-output-redactor.test.ts` and `packages/agentchat/test/worker/maestro-output-rules.test.ts` cover static and dynamic rule filtering, fail-closed blocks, rewriting and latency of orchestrator and tool output.                     | `bun test packages/agentchat/test/worker/maestro-output-redactor.test.ts packages/agentchat/test/worker/maestro-output-rules.test.ts`                 |
| Request authorization  | `docs/included-inference/work-session.test.ts` covers prompt permits bound to project, seat and exact prompt, with replay refusal. `docs/included-inference/scoped-preload.test.ts` covers the scoped launcher admitting registered worktrees and only one local inference POST. | `bun test docs/included-inference/work-session.test.ts docs/included-inference/scoped-preload.test.ts`                                               |
| Cancellation           | `packages/agentchat/test/adapters/included-inference.test.ts` exercises the gated adapter with a `cancels` mode that aborts before any model text and verifies disconnection and empty output. `packages/agentchat/test/adapters/dispatch-abort.test.ts` pins abort-signal semantics. | `bun test packages/agentchat/test/adapters/dispatch-abort.test.ts`, then the gated adapter test below with the test environment variables set.      |

The gated adapter test is
`packages/agentchat/test/adapters/included-inference.test.ts`. Set
`PENUMBRA_TEST_PI_ACP` to the absolute path of a trusted, already built pi-acp
checkout and `PENUMBRA_TEST_PI_PACKAGE` to the absolute directory of the
installed pi-coding-agent package on a split installation; without the first
variable all cases skip. The test creates a private temporary home, an empty
working directory, a synthetic token and a loopback server per case, and its
test-only preload restricts fetch to that origin and refuses redirects.

The adapter tests evidence the Penumbra side of request authorization. The
separate admission decision at the gateway itself is evidenced by the credit
gateway's offline tests, which live outside this repository.

## Enablement procedure

Moving a seat into executor routing is an explicit operator registry change:

1. Confirm all four gates above pass on the current revision, then edit the
   operator agent registry to add the executor role to the named seat only.
2. Keep the change minimal: no allowlist changes as a side effect. The role
   addition must not touch `allowed_project_ids`, capacity groups, health
   settings or any entry for another seat. Limit dispatch to named projects by
   listing them in the seat's project allowlist as a separate, deliberate edit.
3. Validate the rendered registry against both the AgentChat AgentConfigSchema
   and the complete AgentsConfigSchema, including all existing names and
   capacity groups, before reloading. Drain affected handoffs before changing
   or removing scope on a seat in service.
4. Reload the daemon config so workers receive the reload event.

Enablement is reversible: remove the executor role from the seat (retaining the
project allowlist field with an empty array if the seat is being stood down, per
the README) and reload. No seat enters or leaves executor routing without these
explicit registry steps.

## Shell stays off

Shell access remains off for included seats until a read-confining mechanism —
the sandbox lease — is qualified. Disabling ACP filesystem and terminal
capabilities alone leaves the model's own shell and file tools available, so
those settings must stay disabled as well. No included seat receives a shell or
equivalent execution channel before the lease mechanism passes its own
qualification.

## Credit gateway hold property

The credit gateway keeps a durable hold on a reservation after a provider error;
there is no automatic release. This is a fixed property of the gateway that the
operator weighs when assessing exposure, not a qualification gate. A local
timeout, retry or dispatch failure does not clear the reservation, and nothing
in Penumbra should attempt to.

## Where evidence lives

Per-seat qualification evidence, the owner's exposure decision and any approval
records are kept in a private record, not in this repository. This document
names the checks and the procedure; it intentionally contains no results,
balances, ledgers, hostnames or account identifiers.