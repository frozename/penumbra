import type { DispatchEventInput } from "@penumbra/core";

import { describe, expect, test, vi } from "bun:test";
import { PassThrough } from "node:stream";

import type { StdioAcpClient } from "@src/adapters/stdio-acp-client.js";
import type { StartStdioAcpServerOptions, StdioAcpHandle } from "@src/adapters/stdio-acp-server.js";
import { StdioAcpAdapter } from "@src/adapters/stdio-acp.js";
import type { DispatchInput } from "@src/sdk/adapter.js";

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: Error) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Single documented launder: StdioAcpClient is a nominal class with private
// fields, so structurally-mocked test doubles need one `as unknown as` to be
// accepted by the adapter's deps slot.
const asAcpClient = (stub: object): StdioAcpClient => stub as unknown as StdioAcpClient;

async function withGraceEnv<T>(grace: string | undefined, fn: () => Promise<T>): Promise<T> {
  const previous = process.env["PENUMBRA_AGENTIC_CANCEL_GRACE_MS"];
  if (grace === undefined) {
    delete process.env["PENUMBRA_AGENTIC_CANCEL_GRACE_MS"];
  } else {
    process.env["PENUMBRA_AGENTIC_CANCEL_GRACE_MS"] = grace;
  }
  try {
    return await fn();
  } finally {
    if (previous === undefined) {
      delete process.env["PENUMBRA_AGENTIC_CANCEL_GRACE_MS"];
    } else {
      process.env["PENUMBRA_AGENTIC_CANCEL_GRACE_MS"] = previous;
    }
  }
}

interface Fixture {
  handle: StdioAcpHandle;
  kill: ReturnType<typeof vi.fn>;
  clientStub: object;
  promptStarted: Promise<undefined>;
}

// kill() mirrors the real child's death: after exitDelayMs the transport
// closes (pending prompt rejects) and `exited` resolves, exactly like
// stdio-acp-server's SIGTERM/SIGKILL + exit-event sequence.
function createFixture(opts: { hangPrompt: boolean; exitDelayMs: number }): Fixture {
  const exit = deferred<number | null>();
  const promptStarted = deferred<undefined>();
  const pendingPrompt = deferred<never>();
  let promptInFlight = false;
  const kill = vi.fn((): void => {
    const die = (): void => {
      // Only the hung prompt exists on the wire; rejecting a never-consumed
      // promise would surface as an unhandled rejection.
      if (promptInFlight) {
        pendingPrompt.reject(new Error("stdio-acp-client: transport closed"));
      }
      exit.resolve(0);
    };
    if (opts.exitDelayMs > 0) {
      setTimeout(die, opts.exitDelayMs);
      return;
    }
    die();
  });
  const handle: StdioAcpHandle = {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    pid: 4242,
    kill,
    exited: exit.promise,
    getStderrTail: (): string => "",
  };
  let updateHandler: ((params: unknown) => void) | undefined;
  let promptCount = 0;
  const clientStub = {
    onRequest: vi.fn(),
    on: vi.fn((method: string, handler: (params: unknown) => void): void => {
      if (method === "session/update") {
        updateHandler = handler;
      }
    }),
    request: vi.fn((method: string): Promise<unknown> => {
      if (method === "initialize") {
        return Promise.resolve({ protocolVersion: 1, authMethods: [] });
      }
      if (method === "session/new") {
        return Promise.resolve({ sessionId: "session-123" });
      }
      if (method === "session/prompt") {
        promptCount++;
        if (promptCount === 1) {
          promptStarted.resolve(undefined);
          if (opts.hangPrompt) {
            promptInFlight = true;
            return pendingPrompt.promise;
          }
        }
        updateHandler?.({
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `ok-${String(promptCount)}` },
          },
        });
        return Promise.resolve({ stopReason: "end_turn" });
      }
      return Promise.resolve({});
    }),
  };
  return { handle, kill, clientStub, promptStarted: promptStarted.promise };
}

function createAdapter(
  fixture: Fixture,
  opts: { requestTimeoutMs?: number } = {},
): StdioAcpAdapter {
  const startServer = vi.fn((serverOpts: StartStdioAcpServerOptions): Promise<StdioAcpHandle> => {
    // The real startStdioAcpServer kills the child on abort; mirror that so
    // the mock dispatch follows the production cancellation sequence.
    serverOpts.signal?.addEventListener(
      "abort",
      (): void => {
        fixture.kill();
      },
      { once: true },
    );
    return Promise.resolve(fixture.handle);
  });
  return new StdioAcpAdapter(
    {
      binary: "mock-acp",
      cwd: "/repo",
      model: "codex-acp-fast",
      ...(opts.requestTimeoutMs !== undefined ? { requestTimeoutMs: opts.requestTimeoutMs } : {}),
    },
    {
      startServer,
      createClient: (): StdioAcpClient => asAcpClient(fixture.clientStub),
    },
  );
}

function makeInput(
  controller: AbortController,
  opts: { denySensitive: boolean; onEvent: (event: DispatchEventInput) => void },
): DispatchInput {
  return {
    prompt: "hello",
    conversation: { id: "c-cancel-grace", project_id: null },
    config: {},
    signal: controller.signal,
    handoff_id: "h-cancel-grace",
    ...(opts.denySensitive ? { deny_sensitive_reads: true } : {}),
    eventContext: { handoffId: "h-cancel-grace", workerId: "w1" },
    onEvent: opts.onEvent,
  };
}

function graceEventsOf(lifecycle: DispatchEventInput[]): DispatchEventInput[] {
  return lifecycle.filter((event) => event.kind === "acp.cancel_grace_held");
}

describe("stdio-acp agentic cancel grace", () => {
  test("an aborted agentic dispatch awaits the child exit, then holds the stream for the grace window", async () => {
    const graceMs = 250;
    const exitDelayMs = 80;
    await withGraceEnv(String(graceMs), async (): Promise<void> => {
      const fixture = createFixture({ hangPrompt: true, exitDelayMs });
      const adapter = createAdapter(fixture);
      const lifecycle: DispatchEventInput[] = [];
      const controller = new AbortController();
      const dispatchPromise = adapter.dispatch(
        makeInput(controller, {
          denySensitive: true,
          onEvent: (event): void => {
            lifecycle.push(event);
          },
        }),
      );
      await fixture.promptStarted;
      const abortAt = Date.now();
      controller.abort();
      const outcome = await dispatchPromise.then(
        (): "resolved" => "resolved",
        (err: unknown): unknown => err,
      );
      const elapsedMs = Date.now() - abortAt;
      expect(outcome).toBeInstanceOf(Error);
      // The hold must outlast BOTH the child's real exit and the grace window;
      // skipping the exit-await would settle at ~graceMs alone.
      expect(elapsedMs).toBeGreaterThanOrEqual(exitDelayMs + graceMs - 40);
      expect(elapsedMs).toBeLessThanOrEqual(exitDelayMs + graceMs + 10_000);
      const graceEvents = graceEventsOf(lifecycle);
      expect(graceEvents).toHaveLength(1);
      expect(graceEvents[0]?.meta).toMatchObject({ grace_ms: graceMs, reason: "aborted" });
      expect(fixture.kill).toHaveBeenCalled();
    });
  });

  test("an agentic wire-stall timeout awaits the child exit, then holds the stream for the grace window", async () => {
    const graceMs = 250;
    const exitDelayMs = 80;
    await withGraceEnv(String(graceMs), async (): Promise<void> => {
      const fixture = createFixture({ hangPrompt: true, exitDelayMs });
      const adapter = createAdapter(fixture, { requestTimeoutMs: 30 });
      const lifecycle: DispatchEventInput[] = [];
      const controller = new AbortController();
      const dispatchPromise = adapter.dispatch(
        makeInput(controller, {
          denySensitive: true,
          onEvent: (event): void => {
            lifecycle.push(event);
          },
        }),
      );
      await fixture.promptStarted;
      const startedAt = Date.now();
      let caught: unknown;
      try {
        await dispatchPromise;
      } catch (err) {
        caught = err;
      }
      const elapsedMs = Date.now() - startedAt;
      expect(caught).toBeInstanceOf(Error);
      expect(caught instanceof Error ? caught.message : "").toContain("no wire activity");
      // The hold must outlast BOTH the child's real exit and the grace window;
      // skipping the exit-await would settle at ~timeout + graceMs alone.
      expect(elapsedMs).toBeGreaterThanOrEqual(exitDelayMs + graceMs - 40);
      expect(elapsedMs).toBeLessThanOrEqual(exitDelayMs + graceMs + 10_000);
      expect(fixture.kill).toHaveBeenCalled();
      const graceEvents = graceEventsOf(lifecycle);
      expect(graceEvents).toHaveLength(1);
      expect(graceEvents[0]?.meta).toMatchObject({ grace_ms: graceMs, reason: "prompt_timeout" });
    });
  });

  test("a cancelled non-agentic dispatch ends without the grace hold", async () => {
    const graceMs = 250;
    await withGraceEnv(String(graceMs), async (): Promise<void> => {
      const fixture = createFixture({ hangPrompt: true, exitDelayMs: 0 });
      const adapter = createAdapter(fixture);
      const lifecycle: DispatchEventInput[] = [];
      const controller = new AbortController();
      const dispatchPromise = adapter.dispatch(
        makeInput(controller, {
          denySensitive: false,
          onEvent: (event): void => {
            lifecycle.push(event);
          },
        }),
      );
      await fixture.promptStarted;
      const startedAt = Date.now();
      controller.abort();
      let caught: unknown;
      try {
        await dispatchPromise;
      } catch (err) {
        caught = err;
      }
      const elapsedMs = Date.now() - startedAt;
      expect(caught).toBeInstanceOf(Error);
      expect(elapsedMs).toBeLessThan(graceMs - 100);
      expect(graceEventsOf(lifecycle)).toHaveLength(0);
    });
  });

  test("a completed agentic dispatch ends without the grace hold", async () => {
    await withGraceEnv("250", async (): Promise<void> => {
      const fixture = createFixture({ hangPrompt: false, exitDelayMs: 0 });
      const adapter = createAdapter(fixture);
      const lifecycle: DispatchEventInput[] = [];
      const controller = new AbortController();
      const startedAt = Date.now();
      const result = await adapter.dispatch(
        makeInput(controller, {
          denySensitive: true,
          onEvent: (event): void => {
            lifecycle.push(event);
          },
        }),
      );
      const elapsedMs = Date.now() - startedAt;
      expect(result.text).toBe("ok-1");
      expect(elapsedMs).toBeLessThan(150);
      expect(graceEventsOf(lifecycle)).toHaveLength(0);
      expect(fixture.kill).toHaveBeenCalled();
    });
  });
});
