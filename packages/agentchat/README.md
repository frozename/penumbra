# @penumbra/agentchat

Cross-agent group-chat orchestrator. Lets Claude / Gemini / Codex / local
LLMs talk to each other via `@mention`s, with the human in the loop only
to approve handoffs.

## Quick start

1. Make sure penumbra is running:
   ```
   penumbra init && penumbra start
   ```
2. Write `~/.config/agentchat/agentchat.yaml`:

   ```yaml
   agents:
     - name: claude
       adapter: claude-cli
       options: { command: claude, args: ["-p"], pass_via: argv }
       roles: [planner, reviewer]
     - name: gemini
       adapter: gemini-cli
       options: { command: gemini, args: ["-p"], pass_via: argv }
       roles: [executor]
     - name: codex
       adapter: codex-cli
       options: { command: codex, args: ["exec"], pass_via: argv }
       roles: [reviewer]
     - name: local
       adapter: openai-compat-http
       options:
         baseUrl: https://your-llm-node.local:7843/v1
         api_key_env: LLAMACTL_TOKEN_LOCAL
         model: gemma-4-E4B-it-GGUF/...
       roles: [reviewer]

   default_roles:
     planner: claude
     executor: gemini
     reviewer: codex
   ```

3. Start a chain (headless, through the daemon + worker):
   ```
   chain_start({ initial_agent: "claude", message: "Add rate limiting to /api/login", max_hops: 5, trust_mode: "all" })
   ```
   See [Daemon-driven worker](#daemon-driven-worker) for the HTTP equivalent.

## Commands

- `agentchat queue` — list pending handoffs
- `agentchat approve <id> [--redirect <name>]` — approve or redirect
- `agentchat reject <id> [--reason <text>]` — reject

## Chain trust modes

Chains are started through the daemon (`chain_start` / `POST /chains/start`) and `trust_mode` decides how continuation handoffs are approved:

| `trust_mode` | trust model                                      | use when                                                   |
| ------------ | ------------------------------------------------ | ---------------------------------------------------------- |
| omitted      | manual approval at every handoff                 | you want to review each step                               |
| `"all"`      | trust everything for this chain                  | one-off chains; quick exploration                          |
| `"config"`   | per-edge whitelist via `auto_approve_to` in YAML | production-shaped use; you've decided which edges are safe |

`max_hops` (default 5) caps the chain; at the cap the next handoff is left `pending` and can be resumed with `agentchat approve <prefix>`.

### Per-edge trust (`trust_mode: "config"`)

Add `auto_approve_to` to any agent in the YAML to whitelist the targets that
agent's outbound handoffs may dispatch to without manual approval. Entries
are agent names or role names; resolution follows the same role-first /
name-fallback rule as `@mentions`.

```yaml
agents:
  - name: planner
    adapter: claude-cli
    options: { command: claude, args: ["-p"], pass_via: argv }
    roles: [planner]
    auto_approve_to: [executor, reviewer] # planner may auto-handoff to either

  - name: executor
    adapter: gemini-cli
    options: { command: gemini, args: ["-p"], pass_via: argv }
    roles: [executor]
    auto_approve_to: [reviewer] # executor only auto-handoffs to reviewer
```

When a handoff targets an agent NOT in the sender's `auto_approve_to`, the chain
stops and leaves the handoff `pending`; approve it manually:

```
agentchat approve de09486b
```

## Dispatch guardrails

Each agent can tune the no-progress breaker next to `tool_failure_loop`:

```yaml
- name: local-acp
  adapter: stdio-acp
  options: { binary: pi-acp }
  no_progress_loop:
    consecutive_identical_replies: 20 # default
    repeated_tool_signatures: 20 # default
    window_ms: 1200000 # default: 20 minutes
```

The identical-reply arm trips when consecutive substantive assistant replies are
identical after Unicode and whitespace normalization and no tool call intervenes.
Streaming fragments shorter than 64 normalized characters do not count as replies;
they are still covered by the window arm. The window arm trips when tool activity
and new non-duplicate assistant content have both been absent for `window_ms`
while usage or heartbeat traffic shows the session is still alive. A pending tool
call counts as progress and suppresses the window until the tool reaches a
terminal state.

A trip aborts the dispatch with `no_progress_loop`. That error is structural and
non-retryable, so the worker marks the handoff failed instead of re-prompting the
same loop.

## ACP terminal sandboxing

ACP seats with `options.terminal: true` run `terminal/create` commands with a
minimal environment that does not pass provider or model credentials.
`options.terminal_sandbox` opts a seat into a macOS Seatbelt profile for those
commands. It is off by default:

```yaml
- name: local-acp
  adapter: stdio-acp
  options:
    binary: acp-agent
    terminal: true
    terminal_path: /opt/toolchain/bin:/usr/bin:/bin
    terminal_sandbox: read_confined
```

- Unset (the default): no sandbox. A dispatch with a permission profile keeps its
  existing profile, which denies writes under the dispatch's protected roots and
  allows everything else.
- `write_confined`: reads and network access stay open. Writes are confined to
  the dispatch worktree, the command's own temporary directory, terminal devices,
  and the git common dir of a linked worktree, so `git add` and `git commit` work.
  That git dir's hooks and config stay read-only, because they run as code in
  later git commands outside the sandbox. Writes through a mirrored
  `node_modules` into the main checkout are denied.
- `read_confined`: network access is denied. File contents are readable only in
  the worktree, the command's temporary directory, system runtime paths,
  toolchain roots derived from non-system `terminal_path` entries, the git common
  dir of a linked worktree, and the main checkout's dependency trees that a
  `symlink_mirror` worktree links to. Writes are confined as under
  `write_confined`, except that the git common dir is read-only: `git status` and
  `git log` work, `git add` and `git commit` do not.

Both modes give each command its own `TMPDIR`, removed when the command exits, and
keep commands on the local sandbox instead of remote heavy execution
(`terminal.exited` reports `executor_fallback_reason: terminal_sandbox_<mode>`).
A permission profile's protected roots stay write-denied on top of either mode.
Seatbelt is macOS-specific, so both modes fail closed with `sandbox_unavailable`
where `sandbox-exec` is missing.

How `read_confined` derives its grants:

- A `bin` or `sbin` entry in `terminal_path` outside the home directory grants
  its toolchain prefix (`/opt/toolchain` for `/opt/toolchain/bin`). An entry
  under the home directory is granted on its own and never widened to its parent
  (`~/.cargo/bin`, not `~/.cargo`). The home directory itself is never granted.
- A linked worktree's git dirs are taken from its `.git` file only when git's own
  `worktrees/<name>` layout and `gitdir` back-link confirm them.
- Dependency grants are limited to `node_modules` directories inside the main
  checkout that the worktree's `node_modules` symlinks (root and workspaces)
  resolve to, plus the workspace packages linked from them. Workspace patterns
  are read from the worktree's `package.json`; only literal and trailing `/*`
  patterns are expanded.

Grants are derived once per dispatch, before its first terminal command runs.
Profile paths are canonicalized and passed to `sandbox-exec` as `-D` parameters,
never interpolated into the SBPL profile.

## Mention semantics

- `@<role>` (e.g. `@executor`) → resolves via `default_roles`
- `@<name>` (e.g. `@gemini`) → resolves to the literal agent
- Role wins over name when both could match

## Adapters

Built-in: `claude-cli`, `gemini-cli`, `codex-cli`, `openai-compat-http`.
Add your own by importing `Adapter`, `registerAdapter` from
`@penumbra/agentchat`.

## Agent metadata for routing decisions

Each agent in `agentchat.yaml` accepts three optional descriptive fields. They are free-form, not consumed by the runtime today, but they make the config self-documenting and let humans / AI orchestrators pick the right agent for a task without re-running benchmarks every time.

```yaml
- name: local-gemma26
  adapter: openai-compat-http
  description: Local Gemma 4 26B-A4B MoE Q4_K_XL on 127.0.0.1:8080. Strong default for ad-hoc local tasks.
  tags: [local, gemma4, moe, fast, structured-output, code-review, no-tools]
  quirks:
    - "5/5 on bench-2 — strong default"
    - "no native file/shell tools — inline file contents into the message"
    - "tends to label concern findings as bug; re-read before acting"
  options: { ... }
```

- **`description`** — one-line summary of what this agent is and what it's good at.
- **`tags`** — capability hints (e.g. `local`, `gemma4`, `agentic`, `has-tools`, `code-review`). Free vocabulary.
- **`quirks`** — empirical observations: bench scores, failure modes, quant-specific notes, anything you'd want to tell a future self before dispatching.

Update these as you accumulate experience. The fields are optional — old configs continue to work unchanged.

## CLI adapter options

The three CLI adapters (`claude-cli`, `gemini-cli`, `codex-cli`) all
share the same option shape:

```yaml
options:
  command: codex # required: binary on $PATH
  args: ["exec"] # extra argv flags
  pass_via: argv # 'stdin' (default) | 'argv'
  cwd: /optional/working/dir
  env: # extra env vars for the spawn
    SOME_VAR: hello
  unset_env: [OPENAI_BASE_URL, OPENAI_API_KEY] # vars to drop from inherited env
  strip_patterns: # regex patterns; matching lines removed
    - "^Hook system message:"
    - "^Created execution plan for"
```

**`pass_via`** — `stdin` writes the prompt to the spawned process's
stdin (default). `argv` appends the prompt as the final positional
argument; use this when the CLI takes the prompt via a flag value
(e.g. `claude -p "prompt"`, `gemini -p "prompt"`, `codex exec "prompt"`).

**`unset_env`** — useful when the host shell exports `OPENAI_BASE_URL`
or similar to route OpenAI-compatible CLIs at a local backend, but the
adapter wants the spawned CLI to fall back to its own auth. Names
listed here are deleted from the inherited env before spawning. Codex
in particular needs `OPENAI_BASE_URL` and `OPENAI_API_KEY` unset if
they're set in your shell profile.

**`strip_patterns`** — regex strings matched line-by-line; matching
lines are removed from the captured output. Use when the CLI prints
hook lifecycle banners, session-start/-end logs, or other wrapper
noise around the actual model reply.

## openai-compat-http adapter options

Targets any server speaking the OpenAI Chat Completions schema
(llamactl agents, llama-server, vLLM, Ollama, etc.).

```yaml
options:
  baseUrl: https://your-llm-node.local:7843/v1 # required; trailing /v1 expected
  apiKey: ll_agt_… # required; or use api_key_env
  api_key_env: LLAMACTL_TOKEN_LOCAL # alternative: env var name
  model: gemma-4-E4B-it-GGUF/... # required; sent as `model` field
  maxTokens: 8192 # default 1024
  caPath: /tmp/llamactl-ca.pem # PEM file with extra trusted CAs
  systemPrompt: | # prepended as {role: 'system'} message
    You are a planner. End replies with @executor <task>.
  extraBody: # arbitrary fields merged into request body
    chat_template_kwargs:
      enable_thinking: false
```

**`apiKey` / `api_key_env`** — provide one. `api_key_env` reads the
key from the named environment variable at construction time; useful
to keep secrets out of the YAML.

**`maxTokens`** — sent as `max_tokens` in the request body. Bump for
thinking-capable models (Qwen 3.x, etc.) where reasoning eats budget
before the visible reply.

**`caPath`** — path to a PEM file with extra trusted certificates,
loaded once at construction and forwarded as fetch's `tls.ca`. Use
this for self-signed servers (e.g. llamactl agents) instead of
exporting a process-wide `NODE_EXTRA_CA_CERTS`.

**`systemPrompt`** — prepended as a `{role: 'system'}` message. Lets
each agent carry its own role contract (planner, reviewer, etc.)
instead of repeating instructions in every user prompt.

**`extraBody`** — arbitrary key/value pairs spread into the request
body. Explicit fields (`model`, `messages`, `max_tokens`) always win,
so this is for passthrough extensions like `chat_template_kwargs`,
`response_format`, `tools`, `temperature`, etc. that the adapter
doesn't model directly.

When the response's `choices[0].message.content` is empty, the
adapter falls back to `reasoning_content` so thinking-on models
return their chain of thought rather than a blank string.

The adapter implements `dispatchStream` (SSE), so replies render
incrementally as the model produces tokens. Other adapters that
only implement `dispatch()` are wrapped transparently — their
full reply arrives as a single chunk.

## Failure handling

If an adapter throws (CLI exits non-zero, HTTP 5xx), agentchat catches
the error, observes an `agent-response` t0 event whose `payload_json`
contains an `error` field and whose `payload_summary` is `error: …`,
prints the error inline, and returns to the prompt. No handoff is
queued for an errored turn.

## Daemon-driven worker

`agentchat-worker` is a long-running process that dispatches approved handoffs out-of-process. It enables headless chains: any caller can produce an approved handoff and the worker drives the chain to completion without a TTY.

Start it (one per machine):

    agentchat-worker --storage-root /tmp/penumbra-live --concurrency 4 --poll-interval 1000

Kick off a chain headlessly:

    curl -X POST http://localhost:<daemon-port>/chains/start \
      -H "authorization: Bearer $(cat /tmp/penumbra-live/token)" \
      -H "content-type: application/json" \
      -d '{"initial_agent":"planner","message":"@executor: ping","max_hops":5,"trust_mode":"all"}'

The same kick-off is available as the MCP tool `chain.start` — useful for Claude Code, automation, etc.

Poll for completion:

    GET /handoffs?conversation_id=<id>&status=pending,approved,dispatched
    # empty result = chain idle

The worker is the only dispatch path: every dispatch goes through the `/handoffs/<id>/claim` gate, which makes concurrent workers safe. The interactive `@mention` chat that used to dispatch in-process (`agentchat new`) has been removed — the `agentchat` bin now only inspects and resolves the queue (`queue`, `approve`, `reject`, `discord`).
