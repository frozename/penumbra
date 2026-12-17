// Ungated dispatch tests for the included-agentic seat profile (#711). A real
// stdio-acp adapter drives a fake ACP agent child (fixtures/acp-agentic-relay)
// that runs a sequential tool loop against an in-process fake relay which
// counts every request. No provider, gateway or seat home is involved.
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { resolve } from "node:path";

import { agenticHandoffNonce, agenticPromptText } from "@src/adapters/agentic-handoff-nonce.js";
import { createStdioAcpAdapter } from "@src/adapters/registry.js";
import type { DispatchInput } from "@src/sdk/adapter.js";
import { CapturePort } from "@src/worker/capture-port.js";
import { createDispatchGuard } from "@src/worker/dispatch-guard.js";

const FIXTURE = resolve(import.meta.dir, "../fixtures/acp-agentic-relay.ts");

interface Relay {
  url: string;
  bodies: string[];
  count: () => number;
  /** Resolves when the relay has received `n` requests. */
  seen: (n: number) => Promise<void>;
  stop: () => Promise<void>;
}

// hold: the relay never answers (an in-flight POST that outlives the cancel).
function startRelay(mode: "answer" | "hold"): Relay {
  const bodies: string[] = [];
  const waiters: { n: number; resolve: () => void }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      bodies.push(await request.text());
      for (const waiter of waiters.splice(0)) {
        if (bodies.length >= waiter.n) waiter.resolve();
        else waiters.push(waiter);
      }
      if (mode === "hold") {
        await new Promise<void>((resolveHold) => {
          request.signal.addEventListener(
            "abort",
            () => {
              resolveHold();
            },
            { once: true },
          );
        });
        return new Response("aborted", { status: 499 });
      }
      return Response.json({
        text: `reply-${String(bodies.length)}`,
        usage: { input_tokens: 120 + bodies.length, output_tokens: 30 + bodies.length },
      });
    },
  });
  return {
    url: `http://127.0.0.1:${String(server.port)}/included/v1/messages`,
    bodies,
    count: () => bodies.length,
    seen: (n) =>
      bodies.length >= n
        ? Promise.resolve()
        : new Promise<void>((resolveSeen) => waiters.push({ n, resolve: resolveSeen })),
    stop: () => server.stop(true),
  };
}

const relays: Relay[] = [];
const previousGrace = process.env["PENUMBRA_AGENTIC_CANCEL_GRACE_MS"];
afterEach(async () => {
  for (const relay of relays.splice(0)) await relay.stop();
  if (previousGrace === undefined) delete process.env["PENUMBRA_AGENTIC_CANCEL_GRACE_MS"];
  else process.env["PENUMBRA_AGENTIC_CANCEL_GRACE_MS"] = previousGrace;
});

function relay(mode: "answer" | "hold"): Relay {
  const started = startRelay(mode);
  relays.push(started);
  return started;
}

function adapterFor(
  target: Relay,
  turns: number,
  pauseMs: number,
  capturePort?: CapturePort,
): ReturnType<typeof createStdioAcpAdapter> {
  return createStdioAcpAdapter({
    binary: process.execPath,
    args: [FIXTURE, target.url, String(turns), String(pauseMs)],
    cwd: import.meta.dir,
    model: "fixture",
    warm_pool: false,
    requestTimeoutMs: 85_000,
    ...(capturePort === undefined ? {} : { capturePort }),
  });
}

function agenticInput(
  handoffId: string,
  signal: AbortSignal,
  prompt = "Fix the bug.",
): DispatchInput {
  return {
    prompt,
    conversation: { id: `c-${handoffId}`, project_id: "demo" },
    config: {},
    signal,
    handoff_id: handoffId,
    deny_sensitive_reads: true,
  };
}

function firstUserMessage(body: string): string {
  const parsed = JSON.parse(body) as { messages: { role: string; content: string }[] };
  return parsed.messages[0]!.content;
}

async function settle(promise: Promise<unknown>): Promise<unknown> {
  return await promise.then(
    () => "resolved",
    (err: unknown) => err,
  );
}

describe("per-handoff nonce", () => {
  test("is the first 12 hex chars of sha256(handoff_id)", () => {
    const expected = createHash("sha256").update("h-nonce-1").digest("hex").slice(0, 12);
    expect(agenticHandoffNonce("h-nonce-1")).toBe(expected);
    expect(agenticHandoffNonce("h-nonce-1")).toMatch(/^[0-9a-f]{12}$/);
  });

  test("rides in the prompt only for agentic dispatches, after the task text", () => {
    const base = { prompt: "Task.", handoff_id: "h-1" };
    expect(agenticPromptText({ ...base, deny_sensitive_reads: true })).toBe(
      `Task.\n\n[penumbra-handoff-nonce: ${agenticHandoffNonce("h-1")}]`,
    );
    expect(agenticPromptText({ ...base })).toBe("Task.");
    expect(agenticPromptText({ prompt: "Task.", deny_sensitive_reads: true })).toBe("Task.");
    // A retry preamble keeps leading the message, so the preload still refuses it.
    const retry = agenticPromptText({
      ...base,
      prompt: "[penumbra] In-worker turn retry: again",
      deny_sensitive_reads: true,
    });
    expect(retry.startsWith("[penumbra] In-worker turn retry:")).toBe(true);
  });

  test("identical task text on two handoffs gives different first-request bodies; a retry of one handoff repeats its body", async () => {
    const target = relay("answer");
    const first = async (handoffId: string): Promise<string> => {
      const before = target.count();
      await adapterFor(target, 1, 0).dispatch(
        agenticInput(handoffId, AbortSignal.timeout(20_000), "Same task text."),
      );
      return target.bodies[before]!;
    };
    const a = await first("h-nonce-a");
    const b = await first("h-nonce-b");
    const aRetry = await first("h-nonce-a");
    expect(a).not.toBe(b);
    expect(a).toBe(aRetry);
    expect(firstUserMessage(a)).toContain(agenticHandoffNonce("h-nonce-a"));
    expect(firstUserMessage(b)).toContain(agenticHandoffNonce("h-nonce-b"));
    expect(firstUserMessage(a).startsWith("Same task text.")).toBe(true);
  }, 30_000);
});

describe("usage source", () => {
  test("an agentic dispatch records usage from ACP usage_update rows with input and output tokens", async () => {
    const target = relay("answer");
    const observed: Record<string, unknown>[] = [];
    const capturePort = new CapturePort({
      observe: (event): Promise<{ event_id: string }> => {
        observed.push(event);
        return Promise.resolve({ event_id: `e-${String(observed.length)}` });
      },
      chainId: null,
      handoffId: "h-usage",
      projectId: "demo",
      agentName: "included-fixture-agent-acp",
      provider: "fixture",
      model: "fixture",
      lane: "cli-subscription",
    });
    await adapterFor(target, 2, 0, capturePort).dispatch(
      agenticInput("h-usage", AbortSignal.timeout(20_000)),
    );
    await capturePort.flush();
    const rows = observed.filter((event) => event["event_type"] === "usage-update");
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const payload = row["payload_json"] as Record<string, unknown>;
      expect(payload["handoff_id"]).toBe("h-usage");
      expect(payload["source_kind"]).toBe("acp-wire");
      expect(payload["tokens_input"]).toBeGreaterThan(0);
      expect(payload["tokens_output"]).toBeGreaterThan(0);
    }
    const last = rows[1]!["payload_json"] as Record<string, unknown>;
    expect(last["tokens_input"]).toBe(122);
    expect(last["tokens_output"]).toBe(32);
  }, 30_000);

  test("a non-agentic dispatch keeps occupancy rows but does not forward per-call token counts", async () => {
    // Readers SUM per-call counts per handoff; a non-agentic seat's CLI may
    // also be read by a usage poller, so forwarding them could double count.
    const target = relay("answer");
    const observed: Record<string, unknown>[] = [];
    const capturePort = new CapturePort({
      observe: (event): Promise<{ event_id: string }> => {
        observed.push(event);
        return Promise.resolve({ event_id: `e-${String(observed.length)}` });
      },
      chainId: null,
      handoffId: "h-plain-usage",
      projectId: "demo",
      agentName: "included-fixture-agent-acp",
      provider: "fixture",
      model: "fixture",
      lane: "cli-subscription",
    });
    const input = agenticInput("h-plain-usage", AbortSignal.timeout(20_000));
    delete input.deny_sensitive_reads;
    await adapterFor(target, 2, 0, capturePort).dispatch(input);
    await capturePort.flush();
    const rows = observed.filter((event) => event["event_type"] === "usage-update");
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const payload = row["payload_json"] as Record<string, unknown>;
      expect(payload["used"]).toBeGreaterThan(0);
      expect(payload["tokens_input"]).toBeUndefined();
      expect(payload["tokens_output"]).toBeUndefined();
    }
  }, 30_000);
});

describe("cancellation and wall-clock kill", () => {
  test("cancelling during an in-flight POST never issues a second request", async () => {
    process.env["PENUMBRA_AGENTIC_CANCEL_GRACE_MS"] = "50";
    const target = relay("hold");
    const controller = new AbortController();
    const dispatch = adapterFor(target, 3, 0).dispatch(
      agenticInput("h-cancel-during", controller.signal),
    );
    await target.seen(1);
    const abortAt = Date.now();
    controller.abort();
    const outcome = await settle(dispatch);
    expect(outcome).toBeInstanceOf(Error);
    // The in-flight call settled promptly (well inside any wall clock).
    expect(Date.now() - abortAt).toBeLessThan(10_000);
    await Bun.sleep(300);
    expect(target.count()).toBe(1);
  }, 30_000);

  test("cancelling after a POST settles, before the next turn, never issues a second request", async () => {
    process.env["PENUMBRA_AGENTIC_CANCEL_GRACE_MS"] = "50";
    const target = relay("answer");
    const controller = new AbortController();
    const dispatch = adapterFor(target, 3, 400).dispatch(
      agenticInput("h-cancel-after", controller.signal),
    );
    await target.seen(1);
    await Bun.sleep(100);
    controller.abort();
    const outcome = await settle(dispatch);
    expect(outcome).toBeInstanceOf(Error);
    // Past the fixture's 400 ms pause: a surviving loop would have POSTed by now.
    await Bun.sleep(700);
    expect(target.count()).toBe(1);
  }, 30_000);

  test("a wall-clock kill during an in-flight POST never issues a second request", async () => {
    process.env["PENUMBRA_AGENTIC_CANCEL_GRACE_MS"] = "50";
    const target = relay("hold");
    const guard = createDispatchGuard(new AbortController().signal, { max_wall_clock_ms: 400 });
    try {
      const startedAt = Date.now();
      const outcome = await settle(
        adapterFor(target, 3, 0).dispatch(agenticInput("h-wall-during", guard.signal)),
      );
      expect(outcome).toBeInstanceOf(Error);
      expect(guard.error?.code).toBe("max_wall_clock_exceeded");
      expect(Date.now() - startedAt).toBeLessThan(10_000);
      await Bun.sleep(300);
      expect(target.count()).toBe(1);
    } finally {
      guard.dispose();
    }
  }, 30_000);

  test("a wall-clock kill after a POST settles never issues a second request", async () => {
    process.env["PENUMBRA_AGENTIC_CANCEL_GRACE_MS"] = "50";
    const target = relay("answer");
    const guard = createDispatchGuard(new AbortController().signal, { max_wall_clock_ms: 500 });
    try {
      const outcome = await settle(
        adapterFor(target, 3, 1_500).dispatch(agenticInput("h-wall-after", guard.signal)),
      );
      expect(outcome).toBeInstanceOf(Error);
      expect(guard.error?.code).toBe("max_wall_clock_exceeded");
      // Past the fixture's 1,500 ms pause measured from the first POST.
      await Bun.sleep(1_500);
      expect(target.count()).toBe(1);
    } finally {
      guard.dispose();
    }
  }, 30_000);
});
