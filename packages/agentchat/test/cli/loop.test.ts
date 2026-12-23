import { recentCost } from "@penumbra/core";
import { Database } from "bun:sqlite";
import { expect, mock, test } from "bun:test";

import { registerAdapter } from "@src/adapters/registry.js";
import { resolveCaptureAttribution, runChatTurn } from "@src/cli/loop.js";
import type { AgentChatConfig } from "@src/config/types.js";
import { PenumbraHttpError } from "@src/penumbra-client.js";
import type { Adapter, DispatchEvent, DispatchInput } from "@src/sdk/adapter.js";
import { createDispatchGuard } from "@src/worker/dispatch-guard.js";
import type { WriteToolsExecutor } from "@src/worker/write-tools-executor.js";

interface ObservedEvent {
  ts?: string;
  event_type?: string;
  lane?: string;
  provider?: string | null;
  model?: string | null;
  session_id?: string;
  source_detail?: string;
  cost_usd?: number | null;
  triggered_by_event_id?: string;
  payload_json?: {
    agent?: string;
    prompt?: string;
    response?: string;
    error?: string;
    handoff_id?: string | null;
    provider?: string;
    model?: string;
    source_kind?: string;
    tokens_cache_read?: number;
    tokens_cache_write?: number;
    tokens_input?: number;
    used?: number;
    window_label?: string;
    used_pct?: number;
    resets_at?: number | null;
  };
}

interface AdapterOptions {
  mcpServers?: { name: string; command: string; args?: string[]; env?: unknown[] }[];
  claudeCodeAllowedTools?: string[];
  [key: string]: unknown;
}

function asyncIterableOf<T>(items: T[]): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<T> {
      let i = 0;
      return {
        next(): Promise<IteratorResult<T, undefined>> {
          if (i < items.length) {
            return Promise.resolve({ value: items[i++]!, done: false });
          }
          return Promise.resolve({ value: undefined, done: true });
        },
      };
    },
  };
}

const cfg: AgentChatConfig = {
  agents: [{ name: "echo", adapter: "mock-echo", options: {}, roles: ["planner", "executor"] }],
  default_roles: { planner: "echo", executor: "echo" },
};

let eventCounter = 0;
const fakeObserve = (_event: unknown): Promise<{ event_id: string }> => {
  eventCounter++;
  return Promise.resolve({ event_id: `evt-${String(eventCounter)}` });
};

type MockFetchInput = string | URL;
const asFetchFn = (m: ReturnType<typeof mock>): typeof fetch => m as unknown as typeof fetch;

function makeCostDb(): Database {
  const db = new Database(":memory:");
  db.run(`
    CREATE TABLE t0_events (
      event_id TEXT PRIMARY KEY,
      ts TEXT NOT NULL,
      ingest_ts TEXT NOT NULL,
      source TEXT NOT NULL,
      source_detail TEXT,
      project_id TEXT,
      user_id TEXT NOT NULL,
      machine_id TEXT NOT NULL,
      session_id TEXT,
      event_type TEXT NOT NULL,
      lane TEXT NOT NULL,
      provider TEXT,
      model TEXT,
      tokens_in INTEGER,
      tokens_out INTEGER,
      cost_usd REAL,
      latency_ms INTEGER,
      request_id TEXT,
      payload_json TEXT NOT NULL,
      payload_summary TEXT
    );
  `);
  return db;
}

function insertObservedUsage(db: Database, event: ObservedEvent): void {
  db.prepare(
    `
    INSERT INTO t0_events (event_id, ts, ingest_ts, source, user_id, machine_id, event_type, lane, provider, model, cost_usd, payload_json)
    VALUES ('usage-1', ?, ?, 'agentchat', 'u', 'm', 'usage-update', ?, ?, ?, ?, ?)
  `,
  ).run(
    event.ts ?? "2026-06-23T00:00:00.000Z",
    event.ts ?? "2026-06-23T00:00:00.000Z",
    event.lane ?? "cli-subscription",
    event.provider ?? null,
    event.model ?? null,
    event.cost_usd ?? null,
    JSON.stringify(event.payload_json ?? {}),
  );
}

test("runChatTurn dispatches the planner, observes prompt/response, and returns text + event_ids", async () => {
  registerAdapter("mock-echo", () => ({
    kind: "mock-echo",
    dispatch({ prompt }): Promise<{ text: string }> {
      return Promise.resolve({ text: `echo: ${prompt}` });
    },
  }));

  const observed: ObservedEvent[] = [];
  const trackingObserve = (event: unknown): Promise<{ event_id: string }> => {
    observed.push(event as ObservedEvent);
    return Promise.resolve({ event_id: `e-${String(observed.length)}` });
  };

  const result = await runChatTurn({
    config: cfg,
    initialAgent: "echo",
    userMessage: "hello world",
    conversation: { id: "c-1", project_id: "p-1" },
    observe: trackingObserve,
  });

  expect(result.text).toBe("echo: hello world");
  expect(result.next_mention).toBeNull();
  expect(result.prompt_event_id).toBe("e-1");
  expect(result.response_event_id).toBe("e-2");

  expect(observed.length).toBe(2);
  expect(observed[0]!.event_type).toBe("agent-prompt");
  expect(observed[0]!.payload_json?.prompt).toBe("hello world");
  expect(observed[1]!.event_type).toBe("agent-response");
  expect(observed[1]!.source_detail).toBe("echo");
  expect(observed[1]!.payload_json?.agent).toBe("echo");
  expect(observed[1]!.payload_json?.response).toBe("echo: hello world");
  expect(observed[1]!.triggered_by_event_id).toBe("e-1");
});

test("runChatTurn records openai-compatible prompt-cache usage for cost cache-hit reporting", async () => {
  const originalFetch = global.fetch;
  try {
    global.fetch = asFetchFn(
      mock((_url: MockFetchInput) =>
        Promise.resolve(
          new Response(
            [
              'data: {"choices":[{"delta":{"content":"cached answer"}}]}\n\n',
              'data: {"choices":[],"model":"gpt-cache","usage":{"prompt_tokens":100,"completion_tokens":4,"prompt_tokens_details":{"cached_tokens":25}}}\n\n',
              "data: [DONE]\n\n",
            ].join(""),
            { headers: { "content-type": "text/event-stream" } },
          ),
        ),
      ),
    );

    const openAiCfg: AgentChatConfig = {
      agents: [
        {
          name: "wire-seat",
          adapter: "openai-compat-http",
          options: { baseUrl: "http://example/v1", apiKey: "tk", model: "gpt-cache" },
          subscription_provider: "openai",
          subscription_model: "gpt-cache",
          roles: ["planner"],
        },
      ],
      default_roles: { planner: "wire-seat" },
    };
    const observed: ObservedEvent[] = [];
    const result = await runChatTurn({
      config: openAiCfg,
      initialAgent: "wire-seat",
      userMessage: "use cache",
      conversation: { id: "c-cache", project_id: null },
      observe: (event: unknown): Promise<{ event_id: string }> => {
        observed.push(event as ObservedEvent);
        return Promise.resolve({ event_id: `e-${String(observed.length)}` });
      },
      handoff_id: "h-cache",
    });

    expect(result.text).toBe("cached answer");
    const usage = observed.find((event) => event.event_type === "usage-update");
    expect(usage).toBeDefined();
    expect(usage!.payload_json).toMatchObject({
      handoff_id: "h-cache",
      used: 104,
      tokens_cache_read: 25,
      tokens_cache_write: 0,
      tokens_input: 75,
      source_kind: "acp-wire",
    });

    const db = makeCostDb();
    try {
      insertObservedUsage(db, usage!);
      const cost = recentCost(db, { since: "2026-06-23T00:00:00.000Z" }, () => new Date());
      const row = cost.by_provider_model.find(
        (item) => item.provider === "openai" && item.model === "gpt-cache",
      );
      expect(row).toMatchObject({
        tokens_cache_read: 25,
        tokens_cache_write: 0,
        cache_read_pct: 0.25,
      });
    } finally {
      db.close();
    }
  } finally {
    global.fetch = originalFetch;
  }
});

test("runChatTurn captures an adapter throw as an agent-response error event and returns a turn with .error set", async () => {
  registerAdapter("mock-echo", () => ({
    kind: "mock-echo",
    dispatch(): Promise<{ text: string }> {
      throw new Error("adapter blew up");
    },
  }));

  const observed: ObservedEvent[] = [];
  const trackingObserve = (event: unknown): Promise<{ event_id: string }> => {
    observed.push(event as ObservedEvent);
    return Promise.resolve({ event_id: `e-${String(observed.length)}` });
  };

  const result = await runChatTurn({
    config: cfg,
    initialAgent: "echo",
    userMessage: "go",
    conversation: { id: "c-err", project_id: null },
    observe: trackingObserve,
  });

  expect(result.error?.message).toMatch(/adapter blew up/);
  expect(result.next_mention).toBeNull();

  expect(observed.length).toBe(2);
  expect(observed[0]!.event_type).toBe("agent-prompt");
  expect(observed[1]!.event_type).toBe("agent-response");
  expect(observed[1]!.payload_json?.agent).toBe("echo");
  expect(observed[1]!.payload_json?.error).toMatch(/adapter blew up/);
  expect(observed[1]!.triggered_by_event_id).toBe("e-1");
  expect(result.response_event_id).toBe("e-2");
});

test("runChatTurn classifies a 503 execution_group_fenced response as model_group_fenced", async () => {
  const originalFetch = global.fetch;
  try {
    global.fetch = asFetchFn(
      mock(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              error: {
                type: "model_unavailable",
                code: "execution_group_fenced",
                message: "Engine completion could not be confirmed.",
              },
            }),
            { status: 503 },
          ),
        ),
      ),
    );

    const fencedCfg: AgentChatConfig = {
      agents: [
        {
          name: "echo",
          adapter: "openai-compat-http",
          options: { baseUrl: "http://example/v1", apiKey: "tk", model: "m" },
          roles: ["planner"],
        },
      ],
      default_roles: { planner: "echo" },
    };

    const result = await runChatTurn({
      config: fencedCfg,
      initialAgent: "echo",
      userMessage: "go",
      conversation: { id: "c-fenced", project_id: null },
      observe: fakeObserve,
    });

    expect(result.error?.message).toContain("model_group_fenced");
  } finally {
    global.fetch = originalFetch;
  }
});

test("runChatTurn extracts the first @mention from the response", async () => {
  registerAdapter("mock-echo", () => ({
    kind: "mock-echo",
    dispatch(): Promise<{ text: string }> {
      return Promise.resolve({ text: "Plan ready. @executor please run it." });
    },
  }));

  const result = await runChatTurn({
    config: cfg,
    initialAgent: "echo",
    userMessage: "go",
    conversation: { id: "c-1", project_id: null },
    observe: fakeObserve,
  });
  expect(result.next_mention?.target).toBe("executor");
});
test("runChatTurn streams text deltas to onChunk and accumulates the final text", async () => {
  const streamEvents: DispatchEvent[] = [
    { type: "delta", text: "hel" },
    { type: "delta", text: "lo " },
    { type: "delta", text: "world" },
    {
      type: "done",
      result: { text: "hello world", meta: { model: "m1", tokens_in: 1, tokens_out: 3 } },
    },
  ];
  registerAdapter("mock-echo", () => ({
    kind: "mock-echo",
    dispatch(): Promise<{ text: string }> {
      return Promise.resolve({ text: "should-not-be-called" });
    },
    dispatchStream(): AsyncIterable<DispatchEvent> {
      return asyncIterableOf(streamEvents);
    },
  }));

  const chunks: string[] = [];
  const result = await runChatTurn({
    config: cfg,
    initialAgent: "echo",
    userMessage: "hi",
    conversation: { id: "c-1", project_id: null },
    observe: fakeObserve,
    onChunk: (s) => chunks.push(s),
  });

  expect(chunks).toEqual(["hel", "lo ", "world"]);
  expect(result.text).toBe("hello world");
});

test("runChatTurn falls back to dispatch() and emits a single chunk for non-streaming adapters", async () => {
  registerAdapter("mock-echo", () => ({
    kind: "mock-echo",
    dispatch({ prompt }): Promise<{ text: string }> {
      return Promise.resolve({ text: `oneshot: ${prompt}` });
    },
  }));

  const chunks: string[] = [];
  const result = await runChatTurn({
    config: cfg,
    initialAgent: "echo",
    userMessage: "x",
    conversation: { id: "c-1", project_id: null },
    observe: fakeObserve,
    onChunk: (s) => chunks.push(s),
  });

  expect(chunks).toEqual(["oneshot: x"]);
  expect(result.text).toBe("oneshot: x");
});

test("runChatTurn threads executor through to adapter.dispatch input", async () => {
  const executor = { id: "exec-stub" } as unknown as WriteToolsExecutor;
  let seenInput: DispatchInput | null = null;

  registerAdapter("mock-executor", () => ({
    kind: "mock-executor",
    dispatch(input): Promise<{ text: string }> {
      seenInput = input;
      return Promise.resolve({ text: "ok" });
    },
  }));

  const cfgWithExecutor: AgentChatConfig = {
    agents: [{ name: "echo", adapter: "mock-executor", options: {}, roles: ["planner"] }],
    default_roles: { planner: "echo" },
  };

  await runChatTurn({
    config: cfgWithExecutor,
    initialAgent: "echo",
    userMessage: "hello",
    conversation: { id: "c-exec", project_id: null },
    observe: fakeObserve,
    executor,
  });

  expect(seenInput!.executor).toBe(executor);
});

test("runChatTurn propagates a caller abort to the adapter dispatch signal", async () => {
  const controller = new AbortController();
  let seenInput: DispatchInput | null = null;

  registerAdapter("mock-signal", () => ({
    kind: "mock-signal",
    dispatch(input): Promise<{ text: string }> {
      seenInput = input;
      return new Promise((resolve) => {
        input.signal.addEventListener("abort", () => {
          resolve({ text: "aborted" });
        });
      });
    },
  }));

  const cfgWithSignal: AgentChatConfig = {
    agents: [{ name: "echo", adapter: "mock-signal", options: {}, roles: ["planner"] }],
    default_roles: { planner: "echo" },
  };

  const turnPromise = runChatTurn({
    config: cfgWithSignal,
    initialAgent: "echo",
    userMessage: "hello",
    conversation: { id: "c-signal", project_id: null },
    observe: fakeObserve,
    signal: controller.signal,
  });
  const currentSeenInput = (): DispatchInput | null => seenInput;
  for (let i = 0; i < 10 && currentSeenInput() === null; i += 1) {
    await Promise.resolve();
  }
  expect(seenInput).not.toBeNull();

  controller.abort(new Error("cancel"));
  const result = await turnPromise;

  expect(seenInput!.signal).not.toBe(controller.signal);
  expect(seenInput!.signal.aborted).toBe(true);
  expect(result.text).toBe("aborted");
});

test("runChatTurn ends a dispatch on repeated identical tool failures", async () => {
  registerAdapter("mock-looping-tools", (opts) => ({
    kind: "mock-looping-tools",
    async dispatch(): Promise<{ text: string }> {
      const capturePort = opts.capturePort as import("@src/worker/capture-port.js").CapturePort;
      for (let i = 0; i < 3; i++) {
        capturePort.emit({
          kind: "tool_call",
          toolCallId: `tc-${String(i)}`,
          toolName: "terminal/create",
          status: "pending",
          input: { command: "echo hi" },
        });
        capturePort.emit({
          kind: "tool_call_update",
          toolCallId: `tc-${String(i)}`,
          toolName: "terminal/create",
          status: "failed",
          output: { error: { code: -32099 } },
        });
        await Promise.resolve();
      }
      return await new Promise<{ text: string }>(() => {
        /* the adapter ignores cancellation; the guard must still end the turn */
      });
    },
  }));

  const loopCfg: AgentChatConfig = {
    agents: [
      {
        name: "echo",
        adapter: "mock-looping-tools",
        options: {},
        roles: ["planner"],
        tool_failure_loop: { consecutive_identical: 3, window_failures: 100, window_ms: 600_000 },
      },
    ],
    default_roles: { planner: "echo" },
  };

  const result = await runChatTurn({
    config: loopCfg,
    initialAgent: "echo",
    userMessage: "go",
    conversation: { id: "c-loop", project_id: null },
    observe: fakeObserve,
  });

  expect(result.error?.message).toContain("tool_failure_loop");
});

test("runChatTurn ends a dispatch on repeated identical replies with no tool use", async () => {
  registerAdapter("mock-no-progress-loop", (opts) => ({
    kind: "mock-no-progress-loop",
    async dispatch(): Promise<{ text: string }> {
      const capturePort = opts.capturePort as import("@src/worker/capture-port.js").CapturePort;
      const repeated = "same model reply ".repeat(12);
      for (let i = 0; i < 3; i++) {
        capturePort.emit({ kind: "agent_message_chunk", content: repeated });
        capturePort.emit({ kind: "usage_update", used: 100, size: 200 });
        await Promise.resolve();
      }
      return { text: "completed anyway" };
    },
  }));

  const noProgressCfg: AgentChatConfig = {
    agents: [
      {
        name: "echo",
        adapter: "mock-no-progress-loop",
        options: {},
        roles: ["planner"],
        no_progress_loop: { consecutive_identical_replies: 3, window_ms: 1_200_000 },
      },
    ],
    default_roles: { planner: "echo" },
  };

  const result = await runChatTurn({
    config: noProgressCfg,
    initialAgent: "echo",
    userMessage: "go",
    conversation: { id: "c-no-progress-loop", project_id: null },
    observe: fakeObserve,
  });

  expect(result.error?.message).toContain("no_progress_loop");
});

test("runChatTurn ends a guard_refusal_loop failure even when the adapter later completes", async () => {
  registerAdapter("mock-guard-refusal-loop", (opts) => ({
    kind: "mock-guard-refusal-loop",
    async dispatch(): Promise<{ text: string }> {
      const capturePort = opts.capturePort as import("@src/worker/capture-port.js").CapturePort;
      capturePort.emit({
        kind: "tool_call",
        toolCallId: "tc-refusal",
        toolName: "terminal/create",
        status: "pending",
        input: { command: "echo hi" },
      });
      capturePort.emit({
        kind: "tool_call_update",
        toolCallId: "tc-refusal",
        toolName: "terminal/create",
        status: "failed",
        output: [{ type: "text", text: "guard_refusal_loop: repeated refusal loop" }],
      });
      await Promise.resolve();
      return { text: "completed anyway" };
    },
  }));

  const refusalCfg: AgentChatConfig = {
    agents: [
      {
        name: "echo",
        adapter: "mock-guard-refusal-loop",
        options: {},
        roles: ["planner"],
      },
    ],
    default_roles: { planner: "echo" },
  };

  const result = await runChatTurn({
    config: refusalCfg,
    initialAgent: "echo",
    userMessage: "go",
    conversation: { id: "c-refusal-loop", project_id: null },
    observe: fakeObserve,
  });

  expect(result.error?.message).toBe("guard_refusal_loop: repeated refusal loop");
});

test("runChatTurn does not retain streamed events behind an untripped guard", async () => {
  const refs: WeakRef<object>[] = [];
  registerAdapter("mock-stream-retention", () => ({
    kind: "mock-stream-retention",
    dispatch(): Promise<{ text: string }> {
      return Promise.reject(new Error("dispatchStream fixture"));
    },
    async *dispatchStream(): AsyncIterable<DispatchEvent> {
      await Promise.resolve();
      for (let index = 0; index < 100; index++) {
        const event: DispatchEvent = { type: "delta", text: "x" };
        refs.push(new WeakRef<object>(event));
        yield event;
      }
      yield { type: "done", result: { text: "done" } };
    },
  }));

  const streamCfg: AgentChatConfig = {
    agents: [{ name: "echo", adapter: "mock-stream-retention", options: {}, roles: ["planner"] }],
    default_roles: { planner: "echo" },
  };
  const guard = createDispatchGuard(new AbortController().signal, {});
  try {
    const result = await runChatTurn({
      config: streamCfg,
      initialAgent: "echo",
      userMessage: "go",
      conversation: { id: "c-stream-retention", project_id: null },
      observe: fakeObserve,
      dispatchGuard: guard,
    });
    expect(result.text).toBe("done");
    expect(refs).toHaveLength(100);

    await Bun.sleep(0);
    Bun.gc(true);
    await Bun.sleep(0);
    Bun.gc(true);

    // JSC can conservatively retain the last loop temporaries after a full collection.
    expect(refs.filter((ref) => ref.deref() !== undefined).length).toBeLessThanOrEqual(2);
  } finally {
    guard.dispose();
  }
});

test("runChatTurn enforces max_tokens when usage reaches the configured bound", async () => {
  registerAdapter("mock-token-bound", (opts) => ({
    kind: "mock-token-bound",
    async dispatch(): Promise<{ text: string }> {
      const capturePort = opts.capturePort as import("@src/worker/capture-port.js").CapturePort;
      capturePort.emit({ kind: "usage_update", used: 11, size: 100 });
      return await new Promise<{ text: string }>(() => {
        /* bounded by the dispatch guard */
      });
    },
  }));

  const tokenCfg: AgentChatConfig = {
    agents: [
      {
        name: "echo",
        adapter: "mock-token-bound",
        options: {},
        roles: ["planner"],
        max_tokens: 10,
      },
    ],
    default_roles: { planner: "echo" },
  };

  const result = await runChatTurn({
    config: tokenCfg,
    initialAgent: "echo",
    userMessage: "go",
    conversation: { id: "c-tokens", project_id: null },
    observe: fakeObserve,
  });

  expect(result.error?.message).toContain("max_tokens_exceeded");
});

test("runChatTurn enforces max_wall_clock_ms even when the adapter never settles", async () => {
  registerAdapter("mock-wall-clock-bound", () => ({
    kind: "mock-wall-clock-bound",
    async dispatch(): Promise<{ text: string }> {
      return await new Promise<{ text: string }>(() => {
        /* bounded by the dispatch guard */
      });
    },
  }));

  const wallCfg: AgentChatConfig = {
    agents: [
      {
        name: "echo",
        adapter: "mock-wall-clock-bound",
        options: {},
        roles: ["planner"],
        max_wall_clock_ms: 5,
      },
    ],
    default_roles: { planner: "echo" },
  };

  const result = await runChatTurn({
    config: wallCfg,
    initialAgent: "echo",
    userMessage: "go",
    conversation: { id: "c-wall", project_id: null },
    observe: fakeObserve,
  });

  expect(result.error?.message).toContain("max_wall_clock_exceeded");
});

function makeOptionsCaptureAdapter(
  observedOptions: AdapterOptions[],
): (kind: string, opts: Record<string, unknown>) => Adapter {
  return (_kind, opts): Adapter => {
    observedOptions.push(opts);
    return {
      kind: "mock-hosted",
      dispatch(): Promise<{ text: string }> {
        return Promise.resolve({ text: "ok" });
      },
    };
  };
}

test("runChatTurn passes hosted_mcp_servers as mcpServers to buildAdapter", async () => {
  const observedOptions: AdapterOptions[] = [];
  const cfgWithHosted: AgentChatConfig = {
    agents: [
      {
        name: "echo",
        adapter: "mock-hosted",
        options: {},
        roles: ["planner"],
        long_lived: true,
        long_lived_config: {
          bounds: { wall_clock_ms: 120000, cost_cents: 10, max_sub_dispatches: 1 },
          hosted_mcp_servers: [
            {
              name: "ha",
              command: "uvx",
              args: ["ha-mcp"],
              env: [{ name: "HA_URL", value: "http://localhost:8123" }],
            },
          ],
          mcp_allowlist: [],
          standing_brief: "brief",
        },
      },
    ],
    default_roles: { planner: "echo" },
  };

  await runChatTurn({
    config: cfgWithHosted,
    initialAgent: "echo",
    userMessage: "hello",
    conversation: { id: "c-hosted", project_id: null },
    observe: fakeObserve,
    buildAdapterOverride: makeOptionsCaptureAdapter(observedOptions),
  });

  expect(observedOptions[0]!.mcpServers).toEqual([
    {
      name: "ha",
      command: "uvx",
      args: ["ha-mcp"],
      env: [{ name: "HA_URL", value: "http://localhost:8123" }],
    },
  ]);
});

test("runChatTurn: yaml options.mcpServers take precedence on name conflict", async () => {
  const observedOptions: AdapterOptions[] = [];
  const cfgWithConflict: AgentChatConfig = {
    agents: [
      {
        name: "echo",
        adapter: "mock-hosted",
        options: {
          mcpServers: [{ name: "ha", command: "custom-binary" }],
        },
        roles: ["planner"],
        long_lived: true,
        long_lived_config: {
          bounds: { wall_clock_ms: 120000, cost_cents: 10, max_sub_dispatches: 1 },
          hosted_mcp_servers: [
            {
              name: "ha",
              command: "uvx",
              args: ["ha-mcp"],
              env: [{ name: "HA_URL", value: "http://localhost:8123" }],
            },
          ],
          mcp_allowlist: [],
          standing_brief: "brief",
        },
      },
    ],
    default_roles: { planner: "echo" },
  };

  await runChatTurn({
    config: cfgWithConflict,
    initialAgent: "echo",
    userMessage: "hello",
    conversation: { id: "c-conflict", project_id: null },
    observe: fakeObserve,
    buildAdapterOverride: makeOptionsCaptureAdapter(observedOptions),
  });

  expect(observedOptions[0]!.mcpServers).toEqual([{ name: "ha", command: "custom-binary" }]);
});

test("runChatTurn: no hosted_mcp_servers leaves mcpServers from options only", async () => {
  const observedOptions: AdapterOptions[] = [];
  const cfgNoHosted: AgentChatConfig = {
    agents: [
      {
        name: "echo",
        adapter: "mock-hosted",
        options: {
          mcpServers: [{ name: "penumbra", command: "custom-binary" }],
        },
        roles: ["planner"],
        long_lived: true,
        long_lived_config: {
          bounds: { wall_clock_ms: 120000, cost_cents: 10, max_sub_dispatches: 1 },
          hosted_mcp_servers: [],
          mcp_allowlist: [],
          standing_brief: "brief",
        },
      },
    ],
    default_roles: { planner: "echo" },
  };

  await runChatTurn({
    config: cfgNoHosted,
    initialAgent: "echo",
    userMessage: "hello",
    conversation: { id: "c-no-hosted", project_id: null },
    observe: fakeObserve,
    buildAdapterOverride: makeOptionsCaptureAdapter(observedOptions),
  });

  expect(observedOptions[0]!.mcpServers).toEqual([{ name: "penumbra", command: "custom-binary" }]);
});

test("auto-derives claudeCodeAllowedTools from mcp_allowlist when not already set", async () => {
  const observedOptions: AdapterOptions[] = [];
  const cfgWithHosted: AgentChatConfig = {
    agents: [
      {
        name: "echo",
        adapter: "mock-hosted",
        options: {},
        roles: ["planner"],
        long_lived: true,
        long_lived_config: {
          bounds: { wall_clock_ms: 120000, cost_cents: 10, max_sub_dispatches: 1 },
          hosted_mcp_servers: [
            {
              name: "ha",
              command: "uvx",
              args: ["ha-mcp"],
              env: [{ name: "HA_URL", value: "http://localhost:8123" }],
            },
          ],
          mcp_allowlist: ["ha:ha_pulse", "ha:ha_get_state", "ha:ha_call_service"],
          standing_brief: "brief",
        },
      },
    ],
    default_roles: { planner: "echo" },
  };

  await runChatTurn({
    config: cfgWithHosted,
    initialAgent: "echo",
    userMessage: "hello",
    conversation: { id: "c-derive-tools", project_id: null },
    observe: fakeObserve,
    buildAdapterOverride: makeOptionsCaptureAdapter(observedOptions),
  });

  expect(observedOptions[0]!.claudeCodeAllowedTools).toEqual([
    "mcp__ha__ha_pulse",
    "mcp__ha__ha_get_state",
    "mcp__ha__ha_call_service",
  ]);
});

test("does NOT override claudeCodeAllowedTools when already set in options", async () => {
  const observedOptions: AdapterOptions[] = [];
  const cfgWithHosted: AgentChatConfig = {
    agents: [
      {
        name: "echo",
        adapter: "mock-hosted",
        options: {
          claudeCodeAllowedTools: ["mcp__ha__ha_pulse"],
        },
        roles: ["planner"],
        long_lived: true,
        long_lived_config: {
          bounds: { wall_clock_ms: 120000, cost_cents: 10, max_sub_dispatches: 1 },
          hosted_mcp_servers: [
            {
              name: "ha",
              command: "uvx",
              args: ["ha-mcp"],
              env: [{ name: "HA_URL", value: "http://localhost:8123" }],
            },
          ],
          mcp_allowlist: ["ha:ha_pulse", "ha:ha_get_state", "ha:ha_call_service"],
          standing_brief: "brief",
        },
      },
    ],
    default_roles: { planner: "echo" },
  };

  await runChatTurn({
    config: cfgWithHosted,
    initialAgent: "echo",
    userMessage: "hello",
    conversation: { id: "c-no-override", project_id: null },
    observe: fakeObserve,
    buildAdapterOverride: makeOptionsCaptureAdapter(observedOptions),
  });

  expect(observedOptions[0]!.claudeCodeAllowedTools).toEqual(["mcp__ha__ha_pulse"]);
});

test("empty mcp_allowlist leaves claudeCodeAllowedTools unset", async () => {
  const observedOptions: AdapterOptions[] = [];
  const cfgWithHosted: AgentChatConfig = {
    agents: [
      {
        name: "echo",
        adapter: "mock-hosted",
        options: {},
        roles: ["planner"],
        long_lived: true,
        long_lived_config: {
          bounds: { wall_clock_ms: 120000, cost_cents: 10, max_sub_dispatches: 1 },
          hosted_mcp_servers: [
            {
              name: "ha",
              command: "uvx",
              args: ["ha-mcp"],
              env: [{ name: "HA_URL", value: "http://localhost:8123" }],
            },
          ],
          mcp_allowlist: [],
          standing_brief: "brief",
        },
      },
    ],
    default_roles: { planner: "echo" },
  };

  await runChatTurn({
    config: cfgWithHosted,
    initialAgent: "echo",
    userMessage: "hello",
    conversation: { id: "c-empty-allowlist", project_id: null },
    observe: fakeObserve,
    buildAdapterOverride: makeOptionsCaptureAdapter(observedOptions),
  });

  expect(observedOptions[0]!.claudeCodeAllowedTools).toBeUndefined();
});

test("runChatTurn: agent without long_lived_config does not inject mcpServers", async () => {
  const observedOptions: AdapterOptions[] = [];
  const cfgStandard: AgentChatConfig = {
    agents: [
      {
        name: "echo",
        adapter: "mock-hosted",
        options: {},
        roles: ["planner"],
      },
    ],
    default_roles: { planner: "echo" },
  };

  await runChatTurn({
    config: cfgStandard,
    initialAgent: "echo",
    userMessage: "hello",
    conversation: { id: "c-standard", project_id: null },
    observe: fakeObserve,
    buildAdapterOverride: makeOptionsCaptureAdapter(observedOptions),
  });

  expect(observedOptions[0]!.mcpServers).toBeUndefined();
});

test("runChatTurn observes provider-capacity-error emitted by cli-spawn adapters", async () => {
  const capacityCfg: AgentChatConfig = {
    agents: [
      {
        name: "gemini-capacity",
        adapter: "gemini-cli",
        options: {
          command: "sh",
          args: [
            "-c",
            'echo "No capacity available for model gemini-3.1-pro-preview" 1>&2; echo OK',
          ],
          pass_via: "argv",
          provider: "google",
          model: "gemini-3.1-pro-preview",
        },
        roles: ["planner"],
      },
    ],
    default_roles: { planner: "gemini-capacity" },
  };

  const observed: ObservedEvent[] = [];
  const result = await runChatTurn({
    config: capacityCfg,
    initialAgent: "gemini-capacity",
    userMessage: "go",
    conversation: { id: "conv-capacity", project_id: "project-1" },
    observe: (event: unknown): Promise<{ event_id: string }> => {
      observed.push(event as ObservedEvent);
      return Promise.resolve({ event_id: `event-${String(observed.length)}` });
    },
    handoff_id: "h-capacity",
  });

  expect(result.text.trim()).toBe("OK");
  const capacityEvent = observed.find((event) => event.event_type === "provider-capacity-error");
  expect(capacityEvent).toBeDefined();
  expect(capacityEvent!.provider).toBe("google");
  expect(capacityEvent!.model).toBe("gemini-3.1-pro-preview");
  expect(capacityEvent!.session_id).toBe("conv-capacity");
  expect(capacityEvent!.payload_json).toMatchObject({
    handoff_id: "h-capacity",
    provider: "google",
    model: "gemini-3.1-pro-preview",
    source_kind: "cli-spawn-stderr",
  });
});

test("runChatTurn observes a cooldown rate-limit snapshot for an agy RESOURCE_EXHAUSTED exit", async () => {
  const script = [
    "cat >&2 <<'EOF'",
    "error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h0m0s.",
    'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"retryable":true}',
    "EOF",
    "exit 3",
  ].join("\n");
  const quotaCfg: AgentChatConfig = {
    agents: [
      {
        name: "agy-quota",
        adapter: "agy-cli",
        options: {
          command: "sh",
          args: ["-c", script],
          pass_via: "argv",
          provider: "google",
          model: "gemini-3-flash",
        },
        roles: ["planner"],
      },
    ],
    default_roles: { planner: "agy-quota" },
  };

  const observed: ObservedEvent[] = [];
  const before = Math.floor(Date.now() / 1000);
  await runChatTurn({
    config: quotaCfg,
    initialAgent: "agy-quota",
    userMessage: "go",
    conversation: { id: "conv-quota", project_id: "project-1" },
    observe: (event: unknown): Promise<{ event_id: string }> => {
      observed.push(event as ObservedEvent);
      return Promise.resolve({ event_id: `event-${String(observed.length)}` });
    },
    handoff_id: "h-quota",
  }).catch(() => undefined);
  const after = Math.floor(Date.now() / 1000);

  const quotaEvent = observed.find((event) => event.event_type === "rate-limit-snapshot");
  expect(quotaEvent).toBeDefined();
  expect(quotaEvent!.provider).toBe("google");
  expect(quotaEvent!.payload_json).toMatchObject({
    used_pct: 100,
    source_kind: "cooldown",
    window_label: "quota",
    handoff_id: "h-quota",
  });
  const resetsAt = quotaEvent!.payload_json?.resets_at;
  expect(typeof resetsAt).toBe("number");
  const resetsAtSeconds = Number(resetsAt);
  expect(resetsAtSeconds).toBeGreaterThanOrEqual(before + 7200 - 1);
  expect(resetsAtSeconds).toBeLessThanOrEqual(after + 7200 + 1);
});

test("resolveCaptureAttribution prefers subscription_provider and subscription_model", () => {
  expect(
    resolveCaptureAttribution({
      subscription_provider: "anthropic",
      subscription_model: "claude-sonnet-4",
      options: {},
    }),
  ).toEqual({
    provider: "anthropic",
    model: "claude-sonnet-4",
  });
});

test("resolveCaptureAttribution falls back to adapter options when subscription fields are absent", () => {
  expect(
    resolveCaptureAttribution({
      options: { provider: "openai-compat", model: "gpt-4.1" },
    }),
  ).toEqual({
    provider: "openai-compat",
    model: "gpt-4.1",
  });
});

test("resolveCaptureAttribution uses deepseek api_provider for api-mode usage rows", () => {
  expect(
    resolveCaptureAttribution({
      api_provider: "deepseek",
      options: { model: "deepseek-v4-flash" },
    }),
  ).toEqual({
    provider: "deepseek",
    model: "deepseek-v4-flash",
  });
});

test("resolveCaptureAttribution keeps Sakana openai-compatible seats in the sakana bucket", () => {
  expect(
    resolveCaptureAttribution({
      subscription_provider: "sakana",
      subscription_model: "fugu-ultra-20260615",
      options: { provider: "openai", model: "fugu-ultra" },
    }),
  ).toEqual({
    provider: "sakana",
    model: "fugu-ultra-20260615",
  });
});

test("resolveCaptureAttribution lets subscription fields win over adapter options", () => {
  expect(
    resolveCaptureAttribution({
      subscription_provider: "anthropic",
      subscription_model: "claude-sonnet-4",
      options: { provider: "foo", model: "bar" },
    }),
  ).toEqual({
    provider: "anthropic",
    model: "claude-sonnet-4",
  });
});

test("resolveCaptureAttribution returns nulls when neither source is present", () => {
  expect(
    resolveCaptureAttribution({
      options: {},
    }),
  ).toEqual({
    provider: null,
    model: null,
  });
});

function makePendingObsHarness(opts: { failOn: (event: ObservedEvent) => Error | null }): {
  calls: ObservedEvent[];
  builds: string[];
  dispatches: number;
  cfg: AgentChatConfig;
  observe: (event: unknown) => Promise<{ event_id: string }>;
} {
  const calls: ObservedEvent[] = [];
  const builds: string[] = [];
  const harness = {
    calls,
    builds,
    dispatches: 0,
    cfg: {
      agents: [{ name: "echo-p10", adapter: "mock-p10-echo", options: {}, roles: ["planner"] }],
      default_roles: { planner: "echo-p10" },
    } as AgentChatConfig,
    observe: (event: unknown): Promise<{ event_id: string }> => {
      calls.push(event as ObservedEvent);
      const err = opts.failOn(event as ObservedEvent);
      if (err) return Promise.reject(err);
      return Promise.resolve({ event_id: `e-${String(calls.length)}` });
    },
  };
  registerAdapter("mock-p10-echo", () => {
    builds.push("mock-p10-echo");
    return {
      kind: "mock-p10-echo",
      dispatch({ prompt }: { prompt: string }): Promise<{ text: string }> {
        harness.dispatches++;
        return Promise.resolve({ text: `echo: ${prompt}` });
      },
    };
  });
  return harness;
}

test("runChatTurn surfaces pendingObservations when the agent-response observe fails transiently", async () => {
  const h = makePendingObsHarness({
    failOn: (event) =>
      event.event_type === "agent-response"
        ? new TypeError("The socket connection was closed unexpectedly")
        : null,
  });

  const result = await runChatTurn({
    config: h.cfg,
    initialAgent: "echo-p10",
    userMessage: "hello",
    conversation: { id: "c-p10", project_id: null },
    observe: h.observe,
    handoff_id: "h-p10",
  });

  // The adapter ran exactly once and the finished turn is NOT re-run or thrown
  // away just because the daemon call that reports it failed.
  expect(h.builds).toHaveLength(1);
  expect(h.dispatches).toBe(1);
  expect(result.text).toBe("echo: hello");
  expect(result.error).toBeUndefined();

  expect(result.pendingObservations).toHaveLength(1);
  const pending = result.pendingObservations![0]!;
  expect(pending.event_type).toBe("agent-response");
  expect(typeof pending.event_id).toBe("string");
  expect((pending.event_id as string).length).toBeGreaterThan(0);
  // The result's response_event_id is the pre-generated id — the observe never
  // returned a server id — and it matches the replayable envelope.
  expect(result.response_event_id).toBe(pending.event_id as string);
  expect((pending.payload_json as { response?: string }).response).toBe("echo: hello");
});

test("runChatTurn stamps a pre-generated event_id on every post-adapter observe envelope", async () => {
  const h = makePendingObsHarness({ failOn: () => null });

  const result = await runChatTurn({
    config: h.cfg,
    initialAgent: "echo-p10",
    userMessage: "hello",
    conversation: { id: "c-p10-ids", project_id: null },
    observe: h.observe,
    handoff_id: "h-p10-ids",
  });

  const responseCall = h.calls.find((call) => call.event_type === "agent-response");
  expect(responseCall).toBeDefined();
  const envelopeId = (responseCall as unknown as { event_id?: string }).event_id;
  expect(typeof envelopeId).toBe("string");
  // The sent envelope carried the id; the fake observe still assigns its own
  // returned id which the result reports on success.
  expect(result.response_event_id).toBe(`e-${String(h.calls.length)}`);
  expect(result.pendingObservations).toBeUndefined();
});

test("runChatTurn still surfaces the turn when the agent-response observe gets a daemon 400", async () => {
  const h = makePendingObsHarness({
    failOn: (event) =>
      event.event_type === "agent-response"
        ? new PenumbraHttpError("penumbra /observations: HTTP 400", 400, {
            error: { code: "validation_error" },
          })
        : null,
  });

  const result = await runChatTurn({
    config: h.cfg,
    initialAgent: "echo-p10",
    userMessage: "hello",
    conversation: { id: "c-p10-400", project_id: null },
    observe: h.observe,
  });

  // A terminal-class failure must not re-run the finished model turn either —
  // transient-vs-terminal only decides whether the outbox keeps the envelope.
  expect(h.dispatches).toBe(1);
  expect(result.text).toBe("echo: hello");
  expect(result.pendingObservations).toHaveLength(1);
  expect(result.pendingObservations![0]!.event_type).toBe("agent-response");
});

test("runChatTurn keeps envelopes ordered: a failed redaction observe leaves the agent-response pending too", async () => {
  registerAdapter("mock-p10-blocked", () => ({
    kind: "mock-p10-blocked",
    dispatch(): Promise<{ text: string }> {
      return Promise.resolve({ text: "rm -rf /Volumes/WorkSSD --no-preserve-root" });
    },
  }));
  const blockedCfg: AgentChatConfig = {
    agents: [{ name: "blocky", adapter: "mock-p10-blocked", options: {}, roles: ["planner"] }],
    default_roles: { planner: "blocky" },
  };
  const calls: ObservedEvent[] = [];
  const observe = (event: unknown): Promise<{ event_id: string }> => {
    calls.push(event as ObservedEvent);
    const typed = event as ObservedEvent;
    if (typed.event_type === "agent-response-blocked" || typed.event_type === "agent-response") {
      return Promise.reject(new TypeError("The socket connection was closed unexpectedly"));
    }
    return Promise.resolve({ event_id: `e-${String(calls.length)}` });
  };

  const result = await runChatTurn({
    config: blockedCfg,
    initialAgent: "blocky",
    userMessage: "please respond",
    conversation: { id: "c-p10-blocked", project_id: null },
    observe,
    handoff_id: "h-p10-blocked",
  });

  expect(result.text).toBe("[maestro response withheld by output policy]");
  const types = (result.pendingObservations ?? []).map((e) => e.event_type);
  expect(types).toEqual(["agent-response-blocked", "agent-response"]);
  const ids = (result.pendingObservations ?? []).map((e) => e.event_id);
  expect(new Set(ids).size).toBe(2);
  // The failed envelope itself is the first pending entry.
  expect(calls.at(-1)?.event_type).toBe("agent-response-blocked");
});

test("runChatTurn still throws when the PRE-adapter observe fails (the turn never ran)", async () => {
  const h = makePendingObsHarness({
    failOn: (event) =>
      event.event_type === "agent-prompt" ? new TypeError("socket closed") : null,
  });

  let thrown: unknown;
  try {
    await runChatTurn({
      config: h.cfg,
      initialAgent: "echo-p10",
      userMessage: "hello",
      conversation: { id: "c-p10-prompt", project_id: null },
      observe: h.observe,
    });
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBeInstanceOf(Error);
  expect((thrown as Error).message).toContain("socket closed");
  // Re-running is safe: the adapter was never built or dispatched.
  expect(h.builds).toHaveLength(0);
  expect(h.dispatches).toBe(0);
});

test("runChatTurn threads permission_profile through to adapter.dispatch input", async () => {
  let seenInput: DispatchInput | null = null;

  registerAdapter("mock-profile", () => ({
    kind: "mock-profile",
    dispatch(input): Promise<{ text: string }> {
      seenInput = input;
      return Promise.resolve({ text: "ok" });
    },
  }));

  const cfgWithProfile: AgentChatConfig = {
    agents: [{ name: "echo", adapter: "mock-profile", options: {}, roles: ["planner"] }],
    default_roles: { planner: "echo" },
  };

  await runChatTurn({
    config: cfgWithProfile,
    initialAgent: "echo",
    userMessage: "hello",
    conversation: { id: "c-profile", project_id: null },
    observe: fakeObserve,
    permission_profile: "review_readonly",
  });

  expect(seenInput!.permission_profile).toBe("review_readonly");
});

test("runChatTurn leaves permission_profile unset for unprofiled turns", async () => {
  let seenInput: DispatchInput | null = null;

  registerAdapter("mock-profile-none", () => ({
    kind: "mock-profile-none",
    dispatch(input): Promise<{ text: string }> {
      seenInput = input;
      return Promise.resolve({ text: "ok" });
    },
  }));

  const cfgNoProfile: AgentChatConfig = {
    agents: [{ name: "echo", adapter: "mock-profile-none", options: {}, roles: ["planner"] }],
    default_roles: { planner: "echo" },
  };

  await runChatTurn({
    config: cfgNoProfile,
    initialAgent: "echo",
    userMessage: "hello",
    conversation: { id: "c-no-profile", project_id: null },
    observe: fakeObserve,
  });

  expect(seenInput!.permission_profile).toBeUndefined();
});

test("runChatTurn threads attribution through to adapter.dispatch input", async () => {
  let seenInput: DispatchInput | null = null;

  registerAdapter("mock-attribution", () => ({
    kind: "mock-attribution",
    dispatch(input): Promise<{ text: string }> {
      seenInput = input;
      return Promise.resolve({ text: "ok" });
    },
  }));

  const attribution = { v: 1 as const, workspace: "wsp_1", session: "ses_1" };
  await runChatTurn({
    config: {
      agents: [{ name: "echo", adapter: "mock-attribution", options: {}, roles: ["planner"] }],
      default_roles: { planner: "echo" },
    },
    initialAgent: "echo",
    userMessage: "hello",
    conversation: { id: "c-attribution", project_id: null },
    observe: fakeObserve,
    handoff_id: "h-attribution",
    attribution,
  });

  expect(seenInput!.attribution).toEqual(attribution);
});

test("runChatTurn ends the recorded repeated successful-tool stream as no_progress_loop", async () => {
  registerAdapter("mock-recorded-tool-loop", (opts) => ({
    kind: "mock-recorded-tool-loop",
    async dispatch(): Promise<{ text: string }> {
      const capturePort = opts.capturePort as import("@src/worker/capture-port.js").CapturePort;
      const input = {
        command:
          'cd /repo && grep -n "^import" packages/remote/src/workload/noderun-reconciler.ts; grep -rn "reconcileLoopMod" packages/remote/src/router.ts | head -3',
      };
      const output = {
        content: [
          {
            type: "text",
            text: '1:import type { NodeRun } from "./noderun-schema.js";\n733:  reconcileLoopMod,',
          },
        ],
      };
      let used = 18_000;
      for (let i = 0; i < 21; i += 1) {
        capturePort.emit({
          kind: "tool_call",
          toolCallId: `tc-${String(i)}`,
          toolName: "bash",
          status: "pending",
          input,
        });
        capturePort.emit({
          kind: "tool_call_update",
          toolCallId: `tc-${String(i)}`,
          toolName: "bash",
          status: "completed",
          input,
          output,
        });
        capturePort.emit({ kind: "agent_message_chunk", content: "" });
        await Promise.resolve();
        used += 441;
        capturePort.emit({ kind: "usage_update", used, size: 131_072 });
      }
      return { text: "completed anyway" };
    },
  }));

  const incidentCfg: AgentChatConfig = {
    agents: [{ name: "echo", adapter: "mock-recorded-tool-loop", options: {}, roles: ["planner"] }],
    default_roles: { planner: "echo" },
  };

  const result = await runChatTurn({
    config: incidentCfg,
    initialAgent: "echo",
    userMessage: "go",
    conversation: { id: "c-recorded-tool-loop", project_id: null },
    observe: fakeObserve,
  });

  expect(result.error?.message).toContain("no_progress_loop");
});

test("runChatTurn does not discard a usage-only completion that outlasts the progress window", async () => {
  registerAdapter("mock-usage-only-slow", (opts) => ({
    kind: "mock-usage-only-slow",
    async dispatch(): Promise<{ text: string }> {
      const capturePort = opts.capturePort as import("@src/worker/capture-port.js").CapturePort;
      const pause = async (ms: number): Promise<void> => {
        await new Promise<void>((resolve) => setTimeout(resolve, ms));
      };
      let used = 500;
      await pause(250);
      capturePort.emit({ kind: "usage_update", used, size: 1_000 });
      for (let i = 0; i < 8; i += 1) {
        await pause(25);
        used += 100;
        capturePort.emit({ kind: "usage_update", used, size: 1_000 });
      }
      return { text: "slow but correct" };
    },
  }));

  const usageOnlyCfg: AgentChatConfig = {
    agents: [
      {
        name: "echo",
        adapter: "mock-usage-only-slow",
        options: {},
        roles: ["planner"],
        no_progress_loop: { consecutive_identical_replies: 20, window_ms: 120 },
      },
    ],
    default_roles: { planner: "echo" },
  };

  const result = await runChatTurn({
    config: usageOnlyCfg,
    initialAgent: "echo",
    userMessage: "go",
    conversation: { id: "c-usage-only-slow", project_id: null },
    observe: fakeObserve,
  });

  expect(result.error).toBeUndefined();
  expect(result.text).toBe("slow but correct");
});

test("runChatTurn finalizes a repeated trailing reply at endTurn", async () => {
  registerAdapter("mock-repeated-final-replies", (opts) => ({
    kind: "mock-repeated-final-replies",
    async dispatch(): Promise<{ text: string }> {
      const capturePort = opts.capturePort as import("@src/worker/capture-port.js").CapturePort;
      const repeated = "the same final answer repeats without any trailing usage update ".repeat(2);
      for (let i = 0; i < 2; i += 1) {
        capturePort.emit({ kind: "agent_message_chunk", content: repeated });
        capturePort.emit({ kind: "agent_thought_chunk", content: "" });
        await Promise.resolve();
      }
      capturePort.emit({ kind: "agent_message_chunk", content: repeated });
      return { text: "completed anyway" };
    },
  }));

  const repeatedCfg: AgentChatConfig = {
    agents: [
      {
        name: "echo",
        adapter: "mock-repeated-final-replies",
        options: {},
        roles: ["planner"],
        no_progress_loop: { consecutive_identical_replies: 3, window_ms: 1_200_000 },
      },
    ],
    default_roles: { planner: "echo" },
  };

  const result = await runChatTurn({
    config: repeatedCfg,
    initialAgent: "echo",
    userMessage: "go",
    conversation: { id: "c-repeated-final-replies", project_id: null },
    observe: fakeObserve,
  });

  expect(result.error?.message).toContain("no_progress_loop");
  expect(result.error?.message).toContain("identical model replies");
});
