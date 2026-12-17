# Included inference through the llamactl agent

**Disabled example.** These templates live outside the agent registry. Leave them there. Empty roles limit automatic selection but do not prevent explicit dispatch if a seat is registered. This proof exercises one synthetic turn directly through Penumbra's stdio ACP adapter and Pi. It changes no worker, routing policy, user profile or service.

Pi talks only to the llamactl agent. Only the agent may relay to Sirius. Never configure a Sirius or provider URL in Penumbra or Pi. Each model file represents a separate Pi profile with one example alias. Confirm the alias at the agent before use.

| Profile               | Pi base path on the agent | Native request                | Scoped llamactl token |
| --------------------- | ------------------------- | ----------------------------- | --------------------- |
| `openai-fast.json`    | `/included/v1`            | `POST /included/v1/responses` | Bearer                |
| `anthropic-fast.json` | `/included`               | `POST /included/v1/messages`  | `x-api-key`           |

Pi appends `/v1/messages` itself. The `apiKey` field references an environment variable and both headers carry only the scoped agent token. Subscription metadata in the seat describes routing and cannot establish entitlement or rule out charges.

## Reproduce offline

Use an installed Penumbra checkout and a trusted, already built pi-acp checkout with its Pi package installed. Tested with Bun 1.4.3 and pi-acp commit `88cedfdd48310d5852addd206f7db4edad60b9a0`. Run from the Penumbra root in a clean environment.

```sh
PENUMBRA_TEST_PI_ACP=/absolute/path/to/pi-acp \
  bun test packages/agentchat/test/adapters/included-inference.test.ts
```

Without that variable all six cases skip. For a split installation, also set `PENUMBRA_TEST_PI_PACKAGE` to the absolute directory of the installed `@earendil-works/pi-coding-agent` package. The test creates a private temporary home, empty working directory, synthetic token and loopback server per case. A test-only Bun preload restricts fetch to that origin and refuses redirects. This guard covers fetch only. The test validates the rendered seat, exercises the real adapter and Pi, checks a single native request with no tools, and consumes a mock SSE reply. The cancellation cases abort before any model text, verify disconnection and observe empty output. Treat an aborted signal as cancellation even when the dispatch promise resolves. This test cannot certify an actual gateway or subscription.

## Private one-turn profile for later review

Keep live use on hold until the agent endpoint and TLS identity are certified, the included-only route is verified to fail closed without paid fallback, and the operator explicitly approves the exact serialized request body hash, destination, alias and scope. Pi can add system content, paths and a changing prompt cache key. Review the full body and use the Sirius offline admin body command. It parses JSON, validates and removes only the optional top-level Pi UUID in `prompt_cache_key`, then hashes UTF-8 `JSON.stringify` in parsed order. Sirius omits that hint upstream. If the approved content changes or cannot be reviewed before release, stop. A prompt hash alone is insufficient.

1. Use an isolated user and a fresh private directory with mode 0700, outside projects and any parent tree containing instructions or Pi configuration. Under it create empty `work`, `profile` and `sessions` directories with the same permissions. Restrict outbound traffic to the certified agent. Start with no inherited credentials, project settings, extensions, auth files, shell startup customizations or proxy settings.
2. Copy `launch.sh` to the private directory and `settings.json` to `profile/settings.json`. Copy just one model file to `profile/models.json`. Replace only the invalid origin with the certified HTTPS llamactl agent origin. Keep certificate validation enabled. Retain the settings that disable built-in tools, retries and bundled extensions. Disabling ACP filesystem and terminal capabilities alone leaves Pi's own shell and file tools available.
3. Render a private copy of `seat.json` by substituting `@HOME@` with the private directory, `@PI@` with the trusted pi-acp bridge directory containing dist/bin.js, `@PI_PACKAGE@` with the installed @earendil-works/pi-coding-agent directory (on a split fleet install use runtime/node_modules/@earendil-works/pi-coding-agent), `@BUN@` with the absolute Bun executable, and `@ALIAS@` with the chosen model ID. Use absolute paths throughout. Keep the rendered seat outside normal configuration. Validate using `AgentConfigSchema` and use the isolated adapter invocation in the test as the reference. Allow only a public synthetic prompt, no project, recall, MCP servers or worker overrides.
4. Only after approval, provision a dedicated short-lived, narrowly scoped llamactl included token as one newline-terminated line in the private directory's `token` file, owned by the isolated user with mode 0600. Never reuse an agent administrator token, provider key or host login. The seat clears the environment before invoking the launcher, which reads this file and exports the value only to Pi. Keep the value out of YAML, JSON, arguments, traces and logs.
5. Stop on refusal, cancellation, unexpected output or any route mismatch. Do not retry via another seat. Revoke the token and remove the private profile and sessions after the attempt.

## Split installation and timing

The bridge and Pi SDK resolve independently. For a checkout, the SDK is normally under the bridge's node_modules. For the mini fleet layout, use separate bridge and runtime directories as above. No package installation is attempted. The seat permits 110 seconds of wire inactivity, above the 90-second Sirius and 100-second relay deadlines. The independent 660-second dispatch wall limit includes startup and stays above the 600-second scoped permit horizon plus a 30-second margin. The synthetic test keeps its own 16-second watchdog. No long live response has been qualified.

Before registering either seat, test the rendered entries against both AgentChat AgentConfigSchema and the complete AgentsConfigSchema including all existing names and capacity groups. Use the isolated single-turn public flow only. Disable project context, worktree overrides, automatic retries, fallback and recall for that dispatch. Validate the actual request body before granting it access. Neither the local adapter tests nor the mini launcher test submits a production handoff. The worker may augment its prompt or options, invalidating an approval.

## Output budget and terminal state

The tool-free review profiles request up to 4,096 output tokens. Both protocols count reasoning against the output budget. Keep the gateway maximum aligned with the reviewed profile and reapprove the exact request body when changing it. Treat this as a ceiling, never a target. Wire tests cover complete, cancelled and length-limited responses with streaming text. The adapter rejects max_tokens and cancelled partial output. Record partial evidence separately and never infer verification from nonempty text. A higher budget alone does not qualify a model for a role.

## Scope an ACP seat to registered projects

Upgrade every worker and the daemon before adding scoped seats. Older strict configuration readers reject the new field. Drain affected handoffs before removing or changing the scope. To disable a scoped seat, retain the field with an empty array and remove its roles. Omitting the field restores unrestricted legacy project selection.

```yaml
allowed_project_ids: [example-project]
roles: [planner]
max_in_flight: 1
capacity_group:
  id: included-pool-a
  max_in_flight: 1
```

Use the same capacity group on every role consuming the same pool. Role selection filters projects before scoring. Exact dispatch, handoff creation, claim and worker dispatch recheck project eligibility. A missing project cannot use a scoped seat. The daemon omits automatic memory injection at chain start and the worker excludes prior transcript text, project context and recall enrichment. The worker still counts prior hops for loop limits.

For included-agentic seats, declare `read_policy: deny_sensitive` explicitly rather than relying on `allowed_project_ids` to imply the gate. It is an enforcement-capability declaration: dispatch is refused unless the seat's adapter implements the delegated read/write gates and the worker build declared `agentic_enforcement` at registration. A seat carrying the policy never runs under `trust_mode=all` and only accepts worktree dispatches; its writes to git metadata and hook automation are refused with `git_metadata_denied`. The fence covers git metadata (`.git*`, `.githooks`, `.gitattributes`), pre-commit config, and every hook-runner config name: all lefthook spellings (`lefthook`, `.lefthook`, `lefthook-local`, `.lefthook-local` each with `.yml`/`.yaml`/`.json`/`.jsonc`/`.toml`, plus `.config/lefthook*` and the `.lefthook/` directory), husky (`.husky/`, `.huskyrc*`, `husky.config.*`), simple-git-hooks (`.simple-git-hooks*`, `simple-git-hooks.js`/`.cjs`/`.mjs`/`.json`/`.jsonc`/`.yaml`/`.yml`/`.toml`) and lint-staged (`.lintstagedrc*`, `lint-staged.config.*`). Names match case-insensitively, and a write resolving into the repository's configured `core.hooksPath` directory is refused too. Because hook configs embedded in `package.json` cannot be fenced by path, penumbra's own host-side git never runs repository hooks: every host-side git invocation (worktree and staging creation, dispatch landing, the autocommit at chain end, merge reconciliation, dispatch PR pushes and the operator CLI) goes through the shared hookless helper, which fences `core.hooksPath=/dev/null`. An agentic branch's own git operations — the autocommit at chain end, dispatch landing (squash and fast-forward merges and the landing commit) and plan-runtime fan-in merge staging — additionally pass `--no-verify` with an explicit `-c core.hooksPath=/dev/null` argv prefix when the branch's seat carries the policy. Landing is hookless for plain seats as well: the dispatch-landing runner fences every landing through the shared helper, agentic or plain alike, and the agentic argv prefix and `--no-verify` remain defense in depth. Because repository hooks are never an execution point in the landing or reconcile flow, CI checks and the reconcile typecheck/test gates remain the enforcement point for what those hooks would have verified. The claim response states the seat's required policy as `seat_read_policy`, and a worker that does not declare the policy fails the dispatch closed instead of running the seat un-fenced. Apply the same upgrade-everything-before-staging rule as for `allowed_project_ids`: older strict configuration readers reject the field.

These controls govern scheduling. The explicit task can still contain sensitive text. Require a trusted project binding, authorized task content, and a separate admission decision at the gateway. The tool-free example cannot execute repository edits. Leave it out of executor routing until isolated worktrees, tool output filtering, request authorization and cancellation have passed qualification. A seat name or project ID alone proves none of those conditions. See the [agentic qualification checklist](agentic-qualification.md) for the named checks, the routing-enablement procedure and the fixed credit-gateway hold property.

For a scoped seat with a health target, enable the existing local seat health gate and configure the model alias on the llamactl agent. Example configuration for a single seat follows.

```yaml
health:
  url: http://127.0.0.1:7947/included/v1
  expect_model: openai-fast
  bearer_file: /absolute/private/path/discovery-token
```

Use a dedicated discovery-only relay binding with the corresponding consumer scope. The existing health service appends `/models` and caches results for 20 seconds. The daemon rejects explicit chain starts, hops and claims when the probe is absent, stale or unhealthy. An approval can disappear before the next probe. A positive result cannot guarantee that a particular request is eligible. Preserve transaction-level enforcement and prevent automatic paid fallback.

The [scoped profile](production.md) describes the separate seven-project deployment, its single-turn limitations, and the tool-using agentic profile whose sources here are prefixed `agentic-`. The [agentic qualification checklist](agentic-qualification.md) maps the executor-routing gates to named checks in this repository.
