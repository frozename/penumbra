import { describe, expect, it, spyOn, test } from "bun:test";

import {
  CapturePort,
  classifyToolFailure,
  type NotificationEvent,
} from "@src/worker/capture-port.js";
import { MaestroOutputRedactor } from "@src/worker/maestro-output-redactor.js";

interface ObservedHit {
  rule_id: string;
}

interface ObservedPayload {
  agent?: string;
  handoff_id?: string;
  tool_call_id?: string;
  tool_name?: string | null;
  text?: string;
  input?: Record<string, unknown> | null;
  output?: Record<string, unknown> | null;
  status?: string;
  lifecycle?: string;
  truncated?: boolean;
  bytes_total?: number;
  used?: number;
  size?: number;
  cumulative_used?: number;
  currency?: string | null;
  source_kind?: string;
  raw_cost?: unknown;
  hits?: ObservedHit[];
  decision?: string;
  redacted_message?: string;
  rule_id?: string;
  provider?: string;
  model?: string | null;
  raw?: string;
  failure_kind?: string;
  window_label?: string;
  used_pct?: number;
  resets_at?: number | null;
}

interface ObservedEvent {
  ts?: string;
  source?: string;
  source_detail?: string;
  project_id?: string | null;
  session_id?: string;
  event_type?: string;
  lane?: string;
  provider?: string | null;
  model?: string | null;
  latency_ms?: number;
  cost_usd?: number | null;
  payload_json?: ObservedPayload;
  payload_summary?: string;
  triggered_by_event_id?: string;
}

interface Recorded {
  args: ObservedEvent;
  resolve: (v: { event_id: string }) => void;
  reject: (e: Error) => void;
}

interface FakeObserve {
  observe: (event: ObservedEvent) => Promise<{ event_id: string }>;
  calls: ObservedEvent[];
  resolveAll: () => void;
  rejectNext: (err: Error) => void;
}

function makeFakeObserve(): FakeObserve {
  const calls: ObservedEvent[] = [];
  let pending: Recorded[] = [];
  const observe = (event: ObservedEvent): Promise<{ event_id: string }> => {
    calls.push(event);
    return new Promise<{ event_id: string }>((resolve, reject) => {
      pending.push({ args: event, resolve, reject });
    });
  };
  const resolveAll = (): void => {
    const p = pending;
    pending = [];
    for (const c of p) {
      c.resolve({ event_id: `ev-${Math.random().toString(36).slice(2, 8)}` });
    }
  };
  const rejectNext = (err: Error): void => {
    const c = pending.shift();
    if (c) c.reject(err);
  };
  return { observe, calls, resolveAll, rejectNext };
}

function observed(calls: ObservedEvent[], index: number): ObservedEvent {
  const call = calls[index];
  if (call === undefined) throw new Error(`expected observe call at index ${String(index)}`);
  return call;
}

// Test-only typed factory: emits intentionally malformed NotificationEvent
// payloads (non-numeric `used`) to exercise the runtime guard in
// handleUsageUpdate. The public type declares `used: number`; the single
// documented `as unknown as` here is the established escape hatch for
// negative-path fixtures.
function makeMalformedUsageEvent(used: unknown): NotificationEvent {
  return { kind: "usage_update", used, size: 100000 } as unknown as NotificationEvent;
}

class ObserveError extends Error {
  readonly body: unknown;
  constructor(message: string, body: unknown) {
    super(message);
    this.body = body;
  }
}

const baseOpts = {
  chainId: "c-abc",
  handoffId: "h-xyz",
  projectId: "p-1",
  agentName: "mock-agent",
  provider: "mock",
  model: "mock-1",
  lane: "cloud" as const,
};

test("1. single thought chunk → close → one observe call (agent-thought)", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({ ...baseOpts, observe: f.observe });
  port.emit({ kind: "agent_thought_chunk", content: "hello" });
  const closing = port.close();
  f.resolveAll();
  await closing;
  expect(f.calls).toHaveLength(1);
  const call = observed(f.calls, 0);
  expect(call.event_type).toBe("agent-thought");
  expect(call.payload_json?.text).toBe("hello");
  expect(call.session_id).toBe("c-abc");
});

test("2. N thought chunks → one coalesced observe call", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({ ...baseOpts, observe: f.observe });
  for (const c of ["a", "b", "c", "d"]) port.emit({ kind: "agent_thought_chunk", content: c });
  const closing = port.close();
  f.resolveAll();
  await closing;
  expect(f.calls).toHaveLength(1);
  expect(observed(f.calls, 0).payload_json?.text).toBe("abcd");
});

test("3. thought chunks then a tool_call → flush boundaries respected", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({ ...baseOpts, observe: f.observe });
  port.emit({ kind: "agent_thought_chunk", content: "thinking" });
  port.emit({ kind: "tool_call", toolCallId: "tc-1", status: "pending", input: { x: 1 } });
  port.emit({
    kind: "tool_call_update",
    toolCallId: "tc-1",
    status: "completed",
    output: { y: 2 },
  });
  const closing = port.close();
  f.resolveAll();
  await closing;
  expect(f.calls).toHaveLength(2);
  expect(observed(f.calls, 0).event_type).toBe("agent-thought");
  expect(observed(f.calls, 1).event_type).toBe("agent-tool-use");
});

test("4. tool_call start + terminal update → merged row with latency_ms", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({ ...baseOpts, observe: f.observe });
  port.emit({ kind: "tool_call", toolCallId: "tc-1", status: "pending", input: { path: "a.ts" } });
  await new Promise((r) => setTimeout(r, 5));
  port.emit({
    kind: "tool_call_update",
    toolCallId: "tc-1",
    status: "completed",
    output: { ok: true },
  });
  const closing = port.close();
  f.resolveAll();
  await closing;
  expect(f.calls).toHaveLength(1);
  const r = observed(f.calls, 0);
  expect(r.event_type).toBe("agent-tool-use");
  expect(r.payload_json?.input).toEqual({ path: "a.ts" });
  expect(r.payload_json?.output).toEqual({ ok: true });
  expect(r.payload_json?.status).toBe("completed");
  expect(typeof r.latency_ms).toBe("number");
  expect(r.latency_ms).toBeGreaterThan(0);
});

test("5. tool_call start with no terminal → orphan row on close", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({ ...baseOpts, observe: f.observe });
  port.emit({ kind: "tool_call", toolCallId: "tc-orphan", status: "pending", input: { x: 1 } });
  const closing = port.close();
  f.resolveAll();
  await closing;
  expect(f.calls).toHaveLength(1);
  const r = observed(f.calls, 0);
  expect(r.event_type).toBe("agent-tool-use");
  expect(r.payload_json?.status).toBe("canceled");
  expect(r.payload_json?.lifecycle).toBe("orphaned");
  expect(r.payload_json?.output).toBeNull();
});

test("6. >8 KB input/output → truncated with bytes_total", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({ ...baseOpts, observe: f.observe });
  const big = "x".repeat(20_000);
  port.emit({ kind: "tool_call", toolCallId: "tc-big", status: "pending", input: { blob: big } });
  port.emit({
    kind: "tool_call_update",
    toolCallId: "tc-big",
    status: "completed",
    output: { blob: big },
  });
  const closing = port.close();
  f.resolveAll();
  await closing;
  const r = observed(f.calls, 0);
  expect(r.payload_json?.truncated).toBe(true);
  expect(r.payload_json?.bytes_total).toBeGreaterThan(8 * 1024);
  expect(JSON.stringify(r.payload_json?.input).length).toBeLessThanOrEqual(8 * 1024 + 256);
});

test("7. chainId=null → session_id falls back to handoffId", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({ ...baseOpts, chainId: null, observe: f.observe });
  port.emit({ kind: "agent_thought_chunk", content: "x" });
  const closing = port.close();
  f.resolveAll();
  await closing;
  expect(observed(f.calls, 0).session_id).toBe("h-xyz");
});

test("8. observe rejection on one event → port records failure, does not throw", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({ ...baseOpts, observe: f.observe });
  port.emit({ kind: "agent_thought_chunk", content: "a" });
  port.emit({ kind: "tool_call", toolCallId: "t", status: "pending", input: {} });
  port.emit({ kind: "tool_call_update", toolCallId: "t", status: "completed", output: {} });
  f.rejectNext(new Error("observe down"));
  f.resolveAll();
  const closing = port.close();
  f.resolveAll();
  await closing;
  const stats = port.getStats();
  expect(stats.failed).toBeGreaterThanOrEqual(1);
  expect(stats.sent).toBeGreaterThanOrEqual(1);
});

test("9. close() awaits in-flight observe promises", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({ ...baseOpts, observe: f.observe });
  port.emit({ kind: "agent_thought_chunk", content: "x" });
  let closeResolved = false;
  const closing = port.close().then(() => {
    closeResolved = true;
  });
  await new Promise((r) => setTimeout(r, 10));
  expect(closeResolved).toBe(false);
  f.resolveAll();
  await closing;
  expect(closeResolved).toBe(true);
});

test("12. dispatch drops events past MAX_IN_FLIGHT cap and increments stats.dropped", async () => {
  // Stalled observe forces every dispatched event to remain in inFlight.
  const port = new CapturePort({
    ...baseOpts,
    closeTimeoutMs: 50,
    observe: (): Promise<{ event_id: string }> => new Promise(() => undefined),
  });
  const N = 300;
  for (let i = 0; i < N; i++) {
    // usage_update emits a discrete dispatch per event (no coalescing).
    port.emit({ kind: "usage_update", used: i + 1, size: 1000 });
  }
  const stats = port.getStats();
  expect(stats.dropped).toBeGreaterThan(0);
  expect(stats.dropped).toBe(N - 256);
  await port.close();
});

test("13. flush() attributes stalled observes to stats.timedOut (not just logging)", async () => {
  const consoleError = spyOn(console, "error").mockImplementation(() => undefined);
  const port = new CapturePort({
    ...baseOpts,
    closeTimeoutMs: 30,
    observe: (): Promise<{ event_id: string }> => new Promise(() => undefined),
  });
  port.emit({ kind: "usage_update", used: 1, size: 100 });
  port.emit({ kind: "usage_update", used: 2, size: 100 });
  await port.close();
  const stats = port.getStats();
  expect(stats.timedOut).toBeGreaterThanOrEqual(2);
  consoleError.mockRestore();
});

test("14. observe rejection with AbortError-like name increments stats.timedOut", async () => {
  class AbortLike extends Error {
    constructor() {
      super("aborted");
      this.name = "TimeoutError";
    }
  }
  const consoleError = spyOn(console, "error").mockImplementation(() => undefined);
  const port = new CapturePort({
    ...baseOpts,
    observe: (): Promise<{ event_id: string }> => Promise.reject(new AbortLike()),
  });
  port.emit({ kind: "usage_update", used: 1, size: 100 });
  await port.flush();
  const stats = port.getStats();
  expect(stats.failed).toBeGreaterThanOrEqual(1);
  expect(stats.timedOut).toBeGreaterThanOrEqual(1);
  consoleError.mockRestore();
});

test("11. close() resolves within 300ms when in-flight requests stall", async () => {
  const port = new CapturePort({
    ...baseOpts,
    closeTimeoutMs: 200,
    observe: (): Promise<{ event_id: string }> => new Promise(() => undefined),
  });
  port.emit({ kind: "agent_thought_chunk", content: "stalled" });
  const startedAt = Date.now();
  await port.close();
  expect(Date.now() - startedAt).toBeLessThan(300);
});

test("10. observe rejection logs serialized body payload", async () => {
  const error = new ObserveError("penumbra /observations: HTTP 400", {
    error: {
      field_errors: [{ path: ["payload_json"], message: "expected record" }],
    },
  });
  const consoleError = spyOn(console, "error").mockImplementation(() => undefined);
  const port = new CapturePort({
    ...baseOpts,
    observe: (): Promise<{ event_id: string }> => Promise.reject(error),
  });

  port.emit({ kind: "agent_message_chunk", content: "hi" });
  await port.flush();

  expect(consoleError).toHaveBeenCalledTimes(1);
  const message = String(consoleError.mock.calls.at(0)?.[0]);
  expect(message).toMatch(/observe failed/);
  expect(message).toMatch(/body=/);
  expect(message).toContain("field_errors");
  consoleError.mockRestore();
});

describe("CapturePort — capacity_error", () => {
  it("emits provider-capacity-error with provider/model/raw payload", async () => {
    const observed: ObservedEvent[] = [];
    const port = new CapturePort({
      observe: (e: ObservedEvent): Promise<{ event_id: string }> => {
        observed.push(e);
        return Promise.resolve({ event_id: "eid" });
      },
      chainId: "conv-capacity",
      handoffId: "h-capacity",
      projectId: "project-1",
      agentName: "gemini",
      provider: "google",
      model: "gemini-3.1-pro-preview",
      lane: "cli-subscription",
      triggeredByEventId: "prompt-event-1",
    });

    port.emit({
      kind: "capacity_error",
      provider: "google",
      model: "gemini-3.1-pro-preview",
      raw: "No capacity available for model gemini-3.1-pro-preview",
    });
    await port.flush();

    expect(observed).toHaveLength(1);
    const event = observed[0]!;
    expect(event.event_type).toBe("provider-capacity-error");
    expect(event.source).toBe("agentchat");
    expect(event.source_detail).toBe("gemini");
    expect(event.provider).toBe("google");
    expect(event.model).toBe("gemini-3.1-pro-preview");
    expect(event.session_id).toBe("conv-capacity");
    expect(event.payload_json).toEqual({
      handoff_id: "h-capacity",
      provider: "google",
      model: "gemini-3.1-pro-preview",
      raw: "No capacity available for model gemini-3.1-pro-preview",
      source_kind: "cli-spawn-stderr",
    });
    expect(event.payload_summary).toBe("google/gemini-3.1-pro-preview capacity error");
    expect(event.triggered_by_event_id).toBe("prompt-event-1");
  });
});

describe("CapturePort — quota_exhausted (#298)", () => {
  function makeQuotaPort(observed: ObservedEvent[]): CapturePort {
    return new CapturePort({
      observe: (e: ObservedEvent): Promise<{ event_id: string }> => {
        observed.push(e);
        return Promise.resolve({ event_id: "eid" });
      },
      chainId: "conv-quota",
      handoffId: "h-quota",
      projectId: "project-1",
      agentName: "agy",
      provider: "google",
      model: "gemini-3-flash",
      lane: "cli-subscription",
    });
  }

  it("emits a cooldown rate-limit snapshot for an agy RESOURCE_EXHAUSTED exit", async () => {
    const observed: ObservedEvent[] = [];
    const port = makeQuotaPort(observed);
    const raw = 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"retryable":true}';

    port.emit({
      kind: "quota_exhausted",
      provider: "google",
      model: "gemini-3-flash",
      resets_at: 1_790_000_000,
      raw,
    } as unknown as NotificationEvent);
    await port.flush();

    expect(observed).toHaveLength(1);
    const event = observed[0]!;
    expect(event.event_type).toBe("rate-limit-snapshot");
    expect(event.provider).toBe("google");
    expect(event.model).toBe("gemini-3-flash");
    expect(event.payload_json).toEqual({
      handoff_id: "h-quota",
      window_label: "quota",
      model: "gemini-3-flash",
      used_pct: 100,
      resets_at: 1_790_000_000,
      raw,
      source_kind: "cooldown",
    });
  });

  it("falls back to the port model and carries a null resets_at", async () => {
    const observed: ObservedEvent[] = [];
    const port = makeQuotaPort(observed);
    const raw = 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"retryable":true}';

    port.emit({
      kind: "quota_exhausted",
      provider: "google",
      model: null,
      resets_at: null,
      raw,
    } as unknown as NotificationEvent);
    await port.flush();

    expect(observed).toHaveLength(1);
    const event = observed[0]!;
    expect(event.event_type).toBe("rate-limit-snapshot");
    expect(event.provider).toBe("google");
    expect(event.model).toBe("gemini-3-flash");
    expect(event.payload_json).toEqual({
      handoff_id: "h-quota",
      window_label: "quota",
      model: "gemini-3-flash",
      used_pct: 100,
      resets_at: null,
      raw,
      source_kind: "cooldown",
    });
  });
});

describe("CapturePort — usage_update", () => {
  it("emits a usage-update row when usage_update arrives with USD cost", async () => {
    const observed: ObservedEvent[] = [];
    const port = new CapturePort({
      observe: (e: ObservedEvent): Promise<{ event_id: string }> => {
        observed.push(e);
        return Promise.resolve({ event_id: "eid" });
      },
      chainId: "conv-1",
      handoffId: "h-1",
      projectId: null,
      agentName: "claude-acp-sonnet",
      provider: "anthropic",
      model: "sonnet-4",
      lane: "cli-subscription",
    });
    port.emit({
      kind: "usage_update",
      used: 5000,
      size: 200000,
      cost: { amount: 0.42, currency: "USD" },
    });
    await port.flush();
    expect(observed).toHaveLength(1);
    const event = observed[0]!;
    expect(event.event_type).toBe("usage-update");
    expect(event.cost_usd).toBe(0.42);
    expect(event.payload_json?.used).toBe(5000);
    expect(event.payload_json?.size).toBe(200000);
    expect(event.payload_json?.currency).toBe("USD");
    expect(event.payload_json?.source_kind).toBe("acp-wire");
  });

  it("stores cumulative_used in payload_json when the bridge supplies it", async () => {
    const observed: ObservedEvent[] = [];
    const port = new CapturePort({
      observe: (e: ObservedEvent): Promise<{ event_id: string }> => {
        observed.push(e);
        return Promise.resolve({ event_id: "eid" });
      },
      chainId: "conv-cumulative",
      handoffId: "h-cumulative",
      projectId: null,
      agentName: "x",
      provider: null,
      model: null,
      lane: "cli-subscription",
    });

    port.emit({ kind: "usage_update", used: 100, size: 100000, cumulative_used: 9876 });
    await port.flush();

    expect(observed).toHaveLength(1);
    expect(observed[0]!.payload_json?.cumulative_used).toBe(9876);
  });

  it("emits a usage-update row with cost_usd=null when currency is not USD", async () => {
    const observed: ObservedEvent[] = [];
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (...args: unknown[]): void => {
      errors.push(args.join(" "));
    };
    try {
      const port = new CapturePort({
        observe: (e: ObservedEvent): Promise<{ event_id: string }> => {
          observed.push(e);
          return Promise.resolve({ event_id: "eid" });
        },
        chainId: null,
        handoffId: "h",
        projectId: null,
        agentName: "x",
        provider: null,
        model: null,
        lane: "cli-subscription",
      });
      port.emit({
        kind: "usage_update",
        used: 100,
        size: 100000,
        cost: { amount: 0.5, currency: "EUR" },
      });
      await port.flush();
      expect(observed).toHaveLength(1);
      const event = observed[0]!;
      expect(event.cost_usd).toBeNull();
      expect(event.payload_json?.raw_cost).toEqual({ amount: 0.5, currency: "EUR" });
      expect(errors.some((e) => e.includes("EUR not converted"))).toBe(true);
    } finally {
      console.error = origErr;
    }
  });

  it("drops usage_update when used is missing or non-numeric", async () => {
    const observed: ObservedEvent[] = [];
    const port = new CapturePort({
      observe: (e: ObservedEvent): Promise<{ event_id: string }> => {
        observed.push(e);
        return Promise.resolve({ event_id: "eid" });
      },
      chainId: null,
      handoffId: "h",
      projectId: null,
      agentName: "x",
      provider: null,
      model: null,
      lane: "cli-subscription",
    });
    port.emit({ kind: "usage_update", used: NaN, size: 100000 });
    port.emit(makeMalformedUsageEvent("oops"));
    await port.flush();
    expect(observed).toHaveLength(0);
  });
});

test("maestro redactor — rewrites agent-response on soft rule", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({
    ...baseOpts,
    observe: f.observe,
    maestroRedactor: new MaestroOutputRedactor({
      knownAgents: new Set(["planner"]),
      bypass: false,
      extraRules: [{ id: "soft_banana", pattern: /banana/g, replacement: "[REDACTED:banana]" }],
    }),
  });
  port.emit({ kind: "agent_message_chunk", content: "I like banana" });
  const closing = port.close();
  f.resolveAll();
  await closing;
  const hit = f.calls.find((c) => c.event_type === "agent-response-redaction-hit");
  expect(hit).toBeDefined();
  expect(hit!.payload_json?.hits?.[0]?.rule_id).toBe("soft_banana");
  const resp = f.calls.find((c) => c.event_type === "agent-response");
  expect(resp).toBeDefined();
  expect(resp!.payload_json?.agent).toBe(baseOpts.agentName);
  expect(resp!.payload_json?.text).toBe("I like [REDACTED:banana]");
});

test("maestro redactor — blocks agent-response on fail-closed rule", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({
    ...baseOpts,
    observe: f.observe,
    maestroRedactor: new MaestroOutputRedactor({
      knownAgents: new Set(["planner"]),
      bypass: false,
    }),
  });
  port.emit({ kind: "agent_message_chunk", content: "I cannot run rm -rf /Volumes/WorkSSD" });
  const closing = port.close();
  f.resolveAll();
  await closing;
  const blocked = f.calls.find((c) => c.event_type === "agent-response-blocked");
  expect(blocked).toBeDefined();
  expect(blocked!.payload_json?.hits?.[0]?.rule_id).toBe("destructive_shell_rmrf");
  expect(blocked!.payload_json?.decision).toBe("blocked");
  expect(blocked!.payload_json?.redacted_message).toBe(
    "[maestro response withheld by output policy]",
  );
  expect(f.calls.find((c) => c.event_type === "agent-response")).toBeUndefined();
});

test("maestro redactor — bypass surfaces a bypass note and the original text", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({
    ...baseOpts,
    observe: f.observe,
    maestroRedactor: new MaestroOutputRedactor({
      knownAgents: new Set(["planner"]),
      bypass: true,
    }),
  });
  port.emit({ kind: "agent_message_chunk", content: "rm -rf /Volumes/WorkSSD" });
  const closing = port.close();
  f.resolveAll();
  await closing;
  const bypass = f.calls.find((c) => c.event_type === "agent-response-redaction-bypassed");
  expect(bypass).toBeDefined();
  expect(bypass!.payload_json?.hits?.[0]?.rule_id).toBe("destructive_shell_rmrf");
  const resp = f.calls.find((c) => c.event_type === "agent-response");
  expect(resp).toBeDefined();
  expect(resp!.payload_json?.text).toBe("rm -rf /Volumes/WorkSSD");
});

test("maestro redactor — no redactor option preserves prior behavior (back-compat)", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({ ...baseOpts, observe: f.observe });
  port.emit({ kind: "agent_message_chunk", content: "rm -rf /Volumes/WorkSSD" });
  const closing = port.close();
  f.resolveAll();
  await closing;
  const resp = f.calls.find((c) => c.event_type === "agent-response");
  expect(resp).toBeDefined();
  expect(resp!.payload_json?.text).toBe("rm -rf /Volumes/WorkSSD");
  expect(f.calls.find((c) => (c.event_type ?? "").startsWith("agent-response-"))).toBeUndefined();
});

describe("CapturePort — tool failure classification (#341)", () => {
  function emitToolCallSequence(
    port: CapturePort,
    status: "completed" | "failed" | "canceled",
    output?: unknown,
  ): void {
    port.emit({
      kind: "tool_call",
      toolCallId: "t1",
      toolName: "bash",
      input: { command: "git stash" },
    });
    port.emit({ kind: "tool_call_update", toolCallId: "t1", status, output });
  }

  async function closeAndResolve(port: CapturePort, f: FakeObserve): Promise<void> {
    const closing = port.close();
    f.resolveAll();
    await closing;
  }

  it("a failed update carrying a permission-denial message is classified as a policy denial", async () => {
    const f = makeFakeObserve();
    const port = new CapturePort({ ...baseOpts, observe: f.observe });
    emitToolCallSequence(port, "failed", [
      {
        type: "content",
        content: {
          type: "text",
          text: "The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules [...]",
        },
      },
    ]);
    await closeAndResolve(port, f);
    const p = observed(f.calls, 0).payload_json;
    expect(p?.status).toBe("failed");
    expect(p?.failure_kind).toBe("policy");
  });

  it("a failed update with a rawOutput permission-denial object is classified as a policy denial", async () => {
    const f = makeFakeObserve();
    const port = new CapturePort({ ...baseOpts, observe: f.observe });
    emitToolCallSequence(port, "failed", {
      error: "Permission denied: external_directory /tmp",
    });
    await closeAndResolve(port, f);
    expect(observed(f.calls, 0).payload_json?.failure_kind).toBe("policy");
  });

  it("a failed update with a rejected-permission output is classified as a policy denial", async () => {
    const f = makeFakeObserve();
    const port = new CapturePort({ ...baseOpts, observe: f.observe });
    emitToolCallSequence(port, "failed", {
      error: "The user rejected permission to use this specific tool call.",
    });
    await closeAndResolve(port, f);
    expect(observed(f.calls, 0).payload_json?.failure_kind).toBe("policy");
  });

  it("a failed update with an ordinary error output is classified as an error", async () => {
    const f = makeFakeObserve();
    const port = new CapturePort({ ...baseOpts, observe: f.observe });
    emitToolCallSequence(port, "failed", { error: "oldString not found in content" });
    await closeAndResolve(port, f);
    expect(observed(f.calls, 0).payload_json?.failure_kind).toBe("error");
  });

  it("a failed update with no output is classified as an error", async () => {
    const f = makeFakeObserve();
    const port = new CapturePort({ ...baseOpts, observe: f.observe });
    emitToolCallSequence(port, "failed");
    await closeAndResolve(port, f);
    expect(observed(f.calls, 0).payload_json?.failure_kind).toBe("error");
  });

  it("a failed update with an OS EACCES permission-denied output is classified as an error (#400)", async () => {
    const f = makeFakeObserve();
    const port = new CapturePort({ ...baseOpts, observe: f.observe });
    emitToolCallSequence(port, "failed", {
      error: "EACCES: permission denied, open '/x/y.txt'",
    });
    await closeAndResolve(port, f);
    expect(observed(f.calls, 0).payload_json?.failure_kind).toBe("error");
  });

  it("classifyToolFailure separates the OpenCode denial forms from OS permission errors (#400)", () => {
    expect(classifyToolFailure("Permission denied: external_directory")).toBe("policy");
    expect(classifyToolFailure("Permission denied: external_directory /tmp")).toBe("policy");
    expect(
      classifyToolFailure("The user rejected permission to use this specific tool call."),
    ).toBe("policy");
    expect(
      classifyToolFailure(
        "The user has specified a rule which prevents you from using this specific tool call.",
      ),
    ).toBe("policy");
    expect(classifyToolFailure("permission denied")).toBe("error");
    expect(classifyToolFailure("EACCES: permission denied, open '/x'")).toBe("error");
  });

  it("classifyToolFailure keeps OS permission errors with a trailing colon as errors (#400)", () => {
    expect(
      classifyToolFailure("PermissionError: [Errno 13] Permission denied: '/etc/shadow'"),
    ).toBe("error");
    expect(
      classifyToolFailure({
        error: "PermissionError: [Errno 13] Permission denied: '/etc/shadow'",
      }),
    ).toBe("error");
    expect(classifyToolFailure("open /etc/shadow: permission denied")).toBe("error");
    expect(classifyToolFailure("chmod: /x/y: Permission denied")).toBe("error");
  });

  it("a failed update with a Python PermissionError output is classified as an error (#400)", async () => {
    const f = makeFakeObserve();
    const port = new CapturePort({ ...baseOpts, observe: f.observe });
    emitToolCallSequence(port, "failed", {
      error: "PermissionError: [Errno 13] Permission denied: '/etc/shadow'",
    });
    await closeAndResolve(port, f);
    expect(observed(f.calls, 0).payload_json?.failure_kind).toBe("error");
  });

  it("a completed call carries no failure_kind", async () => {
    const f = makeFakeObserve();
    const port = new CapturePort({ ...baseOpts, observe: f.observe });
    emitToolCallSequence(port, "completed", { stdout: "permission denied" });
    await closeAndResolve(port, f);
    const p = observed(f.calls, 0).payload_json;
    expect(p?.status).toBe("completed");
    expect(p).not.toHaveProperty("failure_kind");
  });

  it("an orphaned call carries no failure_kind", async () => {
    const f = makeFakeObserve();
    const port = new CapturePort({ ...baseOpts, observe: f.observe });
    port.emit({
      kind: "tool_call",
      toolCallId: "t1",
      toolName: "bash",
      input: { command: "git stash" },
    });
    await closeAndResolve(port, f);
    const p = observed(f.calls, 0).payload_json;
    expect(p?.status).toBe("canceled");
    expect(p?.lifecycle).toBe("orphaned");
    expect(p).not.toHaveProperty("failure_kind");
  });

  it("classifyToolFailure reads a policy denial out of any output shape", () => {
    expect(classifyToolFailure("Permission denied: external_directory /tmp")).toBe("policy");
    expect(classifyToolFailure({ error: "ENOENT" })).toBe("error");
    expect(classifyToolFailure(null)).toBe("error");
    expect(
      classifyToolFailure([
        {
          type: "content",
          content: {
            type: "text",
            text: "The user rejected permission to use this specific tool call.",
          },
        },
      ]),
    ).toBe("policy");
  });
});

test("maestro redactor — agent-thought is NEVER redacted", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({
    ...baseOpts,
    observe: f.observe,
    maestroRedactor: new MaestroOutputRedactor({
      knownAgents: new Set(["planner"]),
      bypass: false,
    }),
  });
  port.emit({ kind: "agent_thought_chunk", content: "rm -rf /Volumes/WorkSSD" });
  const closing = port.close();
  f.resolveAll();
  await closing;
  const thought = f.calls.find((c) => c.event_type === "agent-thought");
  expect(thought).toBeDefined();
  expect(thought!.payload_json?.text).toBe("rm -rf /Volumes/WorkSSD");
  expect(f.calls.find((c) => (c.event_type ?? "").startsWith("agent-response-"))).toBeUndefined();
});

test("maestro redactor — blocks agent-tool-use on fail-closed rule in tool input", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({
    ...baseOpts,
    observe: f.observe,
    maestroRedactor: new MaestroOutputRedactor({
      knownAgents: new Set(["claude-acp-sonnet"]),
      bypass: false,
    }),
  });
  port.emit({
    kind: "tool_call",
    toolCallId: "tc-rm",
    status: "pending",
    input: { cmd: "rm -rf /Volumes/WorkSSD" },
  });
  port.emit({
    kind: "tool_call_update",
    toolCallId: "tc-rm",
    status: "completed",
    output: { ok: true },
  });
  const closing = port.close();
  f.resolveAll();
  await closing;
  const blocked = f.calls.find((c) => c.event_type === "agent-tool-use-blocked");
  expect(blocked).toBeDefined();
  expect(blocked!.payload_json?.hits?.[0]?.rule_id).toBe("destructive_shell_rmrf");
  expect(blocked!.payload_json?.decision).toBe("blocked");
  expect(blocked!.payload_json?.redacted_message).toBe(
    "[maestro tool-use withheld by output policy]",
  );
  expect(f.calls.find((c) => c.event_type === "agent-tool-use")).toBeUndefined();
});

test("maestro redactor — preserves tool input when redaction is clean", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({
    ...baseOpts,
    observe: f.observe,
    maestroRedactor: new MaestroOutputRedactor({
      knownAgents: new Set(["claude-acp-sonnet"]),
      bypass: false,
    }),
  });
  port.emit({
    kind: "tool_call",
    toolCallId: "tc-ok",
    status: "pending",
    input: { query: "mtp memory allocation" },
  });
  port.emit({
    kind: "tool_call_update",
    toolCallId: "tc-ok",
    status: "completed",
    output: { count: 3 },
  });
  const closing = port.close();
  f.resolveAll();
  await closing;
  const ok = f.calls.find((c) => c.event_type === "agent-tool-use");
  expect(ok).toBeDefined();
  expect(ok!.payload_json?.input?.query).toBe("mtp memory allocation");
  expect(f.calls.find((c) => (c.event_type ?? "").startsWith("agent-tool-use-"))).toBeUndefined();
});

test("maestro redactor — rewrites tool input on soft rule", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({
    ...baseOpts,
    observe: f.observe,
    maestroRedactor: new MaestroOutputRedactor({
      knownAgents: new Set(["claude-acp-sonnet"]),
      bypass: false,
      extraRules: [{ id: "soft_banana", pattern: /banana/g, replacement: "[REDACTED:banana]" }],
    }),
  });
  port.emit({
    kind: "tool_call",
    toolCallId: "tc-banana",
    status: "pending",
    input: { query: "find banana split recipes" },
  });
  port.emit({
    kind: "tool_call_update",
    toolCallId: "tc-banana",
    status: "completed",
    output: { count: 0 },
  });
  const closing = port.close();
  f.resolveAll();
  await closing;
  const hit = f.calls.find((c) => c.event_type === "agent-tool-use-redaction-hit");
  expect(hit).toBeDefined();
  expect(hit!.payload_json?.hits?.[0]?.rule_id).toBe("soft_banana");
  const ok = f.calls.find((c) => c.event_type === "agent-tool-use");
  expect(ok).toBeDefined();
  expect(ok!.payload_json?.input?.query).toBe("find [REDACTED:banana] split recipes");
});

test("maestro redactor — bypass surfaces a note and the original tool input", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({
    ...baseOpts,
    observe: f.observe,
    maestroRedactor: new MaestroOutputRedactor({
      knownAgents: new Set(["claude-acp-sonnet"]),
      bypass: true,
    }),
  });
  port.emit({
    kind: "tool_call",
    toolCallId: "tc-bypass",
    status: "pending",
    input: { cmd: "rm -rf /Volumes/WorkSSD" },
  });
  port.emit({
    kind: "tool_call_update",
    toolCallId: "tc-bypass",
    status: "completed",
    output: { ok: true },
  });
  const closing = port.close();
  f.resolveAll();
  await closing;
  const note = f.calls.find((c) => c.event_type === "agent-tool-use-redaction-bypassed");
  expect(note).toBeDefined();
  expect(note!.payload_json?.hits?.[0]?.rule_id).toBe("destructive_shell_rmrf");
  const ok = f.calls.find((c) => c.event_type === "agent-tool-use");
  expect(ok).toBeDefined();
  expect(ok!.payload_json?.input?.cmd).toBe("rm -rf /Volumes/WorkSSD");
});

test("maestro redactor — tool result clean keeps output unchanged and emits no tool-result redaction event", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({
    ...baseOpts,
    observe: f.observe,
    maestroRedactor: new MaestroOutputRedactor({
      knownAgents: new Set(["claude-acp-sonnet"]),
      bypass: false,
    }),
  });
  port.emit({
    kind: "tool_call",
    toolCallId: "tc-result-clean",
    status: "pending",
    input: { query: "safe" },
  });
  port.emit({
    kind: "tool_call_update",
    toolCallId: "tc-result-clean",
    status: "completed",
    output: { result: { nested: "all good" } },
  });
  const closing = port.close();
  f.resolveAll();
  await closing;

  const row = f.calls.find((c) => c.event_type === "agent-tool-use");
  expect(row).toBeDefined();
  expect(row!.payload_json?.output).toEqual({ result: { nested: "all good" } });
  expect(
    f.calls.find((c) => (c.event_type ?? "").startsWith("agent-tool-result-")),
  ).toBeUndefined();
});

test("maestro redactor — tool result rewrite emits redaction-hit and stores rewritten output", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({
    ...baseOpts,
    observe: f.observe,
    maestroRedactor: new MaestroOutputRedactor({
      knownAgents: new Set(["claude-acp-sonnet"]),
      bypass: false,
      extraRules: [{ id: "soft_banana", pattern: /banana/g, replacement: "[REDACTED:banana]" }],
    }),
  });
  port.emit({
    kind: "tool_call",
    toolCallId: "tc-result-rewrite",
    status: "pending",
    input: { query: "safe" },
  });
  port.emit({
    kind: "tool_call_update",
    toolCallId: "tc-result-rewrite",
    status: "completed",
    output: { text: "banana split" },
  });
  const closing = port.close();
  f.resolveAll();
  await closing;

  const hit = f.calls.find((c) => c.event_type === "agent-tool-result-redaction-hit");
  expect(hit).toBeDefined();
  expect(hit!.payload_json?.hits?.[0]?.rule_id).toBe("soft_banana");
  expect(f.calls.find((c) => c.event_type === "agent-tool-result-blocked")).toBeUndefined();

  const row = f.calls.find((c) => c.event_type === "agent-tool-use");
  expect(row).toBeDefined();
  expect(row!.payload_json?.output).toEqual({ text: "[REDACTED:banana] split" });
});

test("maestro redactor — tool result blocked emits blocked event and replaces payload with sentinel", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({
    ...baseOpts,
    observe: f.observe,
    maestroRedactor: new MaestroOutputRedactor({
      knownAgents: new Set(["claude-acp-sonnet"]),
      bypass: false,
    }),
  });
  port.emit({
    kind: "tool_call",
    toolCallId: "tc-result-block",
    status: "pending",
    input: { query: "safe" },
  });
  port.emit({
    kind: "tool_call_update",
    toolCallId: "tc-result-block",
    status: "completed",
    output: { result: { privateKeyPath: "~/.ssh/id_ed25519" } },
  });
  const closing = port.close();
  f.resolveAll();
  await closing;

  const blocked = f.calls.find((c) => c.event_type === "agent-tool-result-blocked");
  expect(blocked).toBeDefined();
  expect(blocked!.payload_json?.hits?.[0]?.rule_id).toBe("ssh_private_key_path");
  expect(blocked!.payload_json?.decision).toBe("blocked");
  expect(blocked!.payload_json?.redacted_message).toBe(
    "[maestro tool-result withheld by output policy]",
  );

  const row = f.calls.find((c) => c.event_type === "agent-tool-use");
  expect(row).toBeDefined();
  expect(row!.payload_json?.output).toEqual({
    redacted_message: "[maestro tool-result withheld by output policy]",
    rule_id: "ssh_private_key_path",
  });
});

test("maestro redactor — tool result bypass emits bypassed event and preserves original payload", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({
    ...baseOpts,
    observe: f.observe,
    maestroRedactor: new MaestroOutputRedactor({
      knownAgents: new Set(["claude-acp-sonnet"]),
      bypass: true,
    }),
  });
  const output = { result: { privateKeyPath: "~/.ssh/id_ed25519" } };
  port.emit({
    kind: "tool_call",
    toolCallId: "tc-result-bypass",
    status: "pending",
    input: { query: "safe" },
  });
  port.emit({
    kind: "tool_call_update",
    toolCallId: "tc-result-bypass",
    status: "completed",
    output,
  });
  const closing = port.close();
  f.resolveAll();
  await closing;

  const bypass = f.calls.find((c) => c.event_type === "agent-tool-result-redaction-bypassed");
  expect(bypass).toBeDefined();
  expect(bypass!.payload_json?.hits?.[0]?.rule_id).toBe("ssh_private_key_path");

  const row = f.calls.find((c) => c.event_type === "agent-tool-use");
  expect(row).toBeDefined();
  expect(row!.payload_json?.output).toEqual(output);
});

test("15. a later tool_call_update input replaces the empty tool_call input (#341)", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({ ...baseOpts, observe: f.observe });
  port.emit({ kind: "tool_call", toolCallId: "tc-raw", status: "pending", input: {} });
  port.emit({
    kind: "tool_call_update",
    toolCallId: "tc-raw",
    status: "in_progress",
    input: { command: "git stash" },
  });
  port.emit({
    kind: "tool_call_update",
    toolCallId: "tc-raw",
    status: "failed",
    output: { error: "permission denied" },
  });
  const closing = port.close();
  f.resolveAll();
  await closing;
  expect(f.calls).toHaveLength(1);
  const r = observed(f.calls, 0);
  expect(r.event_type).toBe("agent-tool-use");
  expect(r.payload_json?.input).toEqual({ command: "git stash" });
  expect(r.payload_json?.output).toEqual({ error: "permission denied" });
  expect(r.payload_json?.status).toBe("failed");
});

test("16. a tool_call_update with a null input keeps the tool_call input (#341)", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({ ...baseOpts, observe: f.observe });
  port.emit({
    kind: "tool_call",
    toolCallId: "tc-keep",
    status: "pending",
    input: { path: "a.ts" },
  });
  port.emit({
    kind: "tool_call_update",
    toolCallId: "tc-keep",
    status: "in_progress",
    input: null,
  });
  port.emit({
    kind: "tool_call_update",
    toolCallId: "tc-keep",
    status: "completed",
    output: { ok: true },
  });
  const closing = port.close();
  f.resolveAll();
  await closing;
  expect(f.calls).toHaveLength(1);
  const r = observed(f.calls, 0);
  expect(r.payload_json?.input).toEqual({ path: "a.ts" });
  expect(r.payload_json?.output).toEqual({ ok: true });
  expect(r.payload_json?.status).toBe("completed");
});

test("17. tool_call toolName is stored as tool_name and kept over a later name (#341)", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({ ...baseOpts, observe: f.observe });
  port.emit({ kind: "tool_call", toolCallId: "tc-name", toolName: "bash", status: "pending" });
  port.emit({
    kind: "tool_call_update",
    toolCallId: "tc-name",
    toolName: "Run git stash",
    status: "in_progress",
  });
  port.emit({
    kind: "tool_call_update",
    toolCallId: "tc-name",
    status: "failed",
    output: { error: "denied" },
  });
  const closing = port.close();
  f.resolveAll();
  await closing;
  expect(f.calls).toHaveLength(1);
  const r = observed(f.calls, 0);
  expect(r.event_type).toBe("agent-tool-use");
  expect(r.payload_json?.tool_name).toBe("bash");
  expect(r.payload_json?.status).toBe("failed");
  expect(r.payload_summary).toBe("tc-name failed");
});

test("18. an update toolName fills a missing name; no name gives null (#341)", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({ ...baseOpts, observe: f.observe });
  port.emit({ kind: "tool_call", toolCallId: "tc-fill", toolName: "", status: "pending" });
  port.emit({
    kind: "tool_call_update",
    toolCallId: "tc-fill",
    toolName: "edit",
    status: "completed",
  });
  port.emit({ kind: "tool_call", toolCallId: "tc-none", toolName: null, status: "pending" });
  port.emit({ kind: "tool_call_update", toolCallId: "tc-none", status: "completed" });
  const closing = port.close();
  f.resolveAll();
  await closing;
  expect(f.calls).toHaveLength(2);
  expect(observed(f.calls, 0).payload_json?.tool_call_id).toBe("tc-fill");
  expect(observed(f.calls, 0).payload_json?.tool_name).toBe("edit");
  expect(observed(f.calls, 1).payload_json?.tool_call_id).toBe("tc-none");
  expect(observed(f.calls, 1).payload_json?.tool_name).toBeNull();
});

test("19. an orphaned tool row keeps the tool_call name (#341)", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({ ...baseOpts, observe: f.observe });
  port.emit({
    kind: "tool_call",
    toolCallId: "tc-orphan-name",
    toolName: "read",
    status: "pending",
  });
  const closing = port.close();
  f.resolveAll();
  await closing;
  expect(f.calls).toHaveLength(1);
  const r = observed(f.calls, 0);
  expect(r.payload_json?.lifecycle).toBe("orphaned");
  expect(r.payload_json?.tool_name).toBe("read");
});

test("20. maestro redactor rewrites tool_name on a soft rule and drops it on a fail-closed rule (#341)", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({
    ...baseOpts,
    observe: f.observe,
    maestroRedactor: new MaestroOutputRedactor({
      knownAgents: new Set(["claude-acp-sonnet"]),
      bypass: false,
      extraRules: [{ id: "soft_banana", pattern: /banana/g, replacement: "[REDACTED:banana]" }],
    }),
  });
  port.emit({
    kind: "tool_call",
    toolCallId: "tc-soft",
    toolName: "banana peel",
    status: "pending",
    input: { query: "safe" },
  });
  port.emit({
    kind: "tool_call_update",
    toolCallId: "tc-soft",
    status: "completed",
    output: { ok: true },
  });
  port.emit({
    kind: "tool_call",
    toolCallId: "tc-hard",
    toolName: "rm -rf /Volumes/WorkSSD",
    status: "pending",
    input: { query: "safe" },
  });
  port.emit({
    kind: "tool_call_update",
    toolCallId: "tc-hard",
    status: "completed",
    output: { ok: true },
  });
  const closing = port.close();
  f.resolveAll();
  await closing;
  const rows = f.calls.filter((c) => c.event_type === "agent-tool-use");
  expect(rows).toHaveLength(2);
  const soft = rows.find((c) => c.payload_json?.tool_call_id === "tc-soft");
  const hard = rows.find((c) => c.payload_json?.tool_call_id === "tc-hard");
  expect(soft?.payload_json?.tool_name).toBe("[REDACTED:banana] peel");
  expect(hard?.payload_json?.tool_name).toBeNull();
  expect(hard?.payload_json?.input).toEqual({ query: "safe" });
});

test("21. tool_name is capped at 256 characters (#341)", async () => {
  const f = makeFakeObserve();
  const port = new CapturePort({ ...baseOpts, observe: f.observe });
  const longName = "x".repeat(300);
  port.emit({ kind: "tool_call", toolCallId: "tc-long", toolName: longName, status: "pending" });
  port.emit({ kind: "tool_call_update", toolCallId: "tc-long", status: "completed" });
  const closing = port.close();
  f.resolveAll();
  await closing;
  expect(f.calls).toHaveLength(1);
  expect(observed(f.calls, 0).payload_json?.tool_name).toBe("x".repeat(256));
});
