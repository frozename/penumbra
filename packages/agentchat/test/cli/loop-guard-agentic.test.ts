import { afterEach, expect, test } from "bun:test";

import { createStdioAcpAdapter, registerAdapter } from "@src/adapters/registry.js";
import { runChatTurn } from "@src/cli/loop.js";
import type { AgentChatConfig } from "@src/config/types.js";
import type { DispatchEvent } from "@src/sdk/adapter.js";
import { createDispatchGuard } from "@src/worker/dispatch-guard.js";

// The registry is process-wide: restore the built-in stdio-acp factory after
// every test so a later file that builds the real adapter is unaffected.
afterEach(() => {
  registerAdapter("stdio-acp", (o) => createStdioAcpAdapter(o));
});

function countingObserve(): (e: unknown) => Promise<{ event_id: string }> {
  let n = 0;
  return (_event: unknown): Promise<{ event_id: string }> => {
    n++;
    return Promise.resolve({ event_id: `evt-${String(n)}` });
  };
}

interface TripFixture {
  finallySettled: () => boolean;
}

// A streaming adapter whose generator's finally block stands in for the
// stdio-acp adapter's agentic cancel-grace hold: it only finishes some time
// after iterator.return() is requested.
function streamWithSlowFinally(kind: string): TripFixture {
  let settled = false;
  registerAdapter(kind, () => ({
    kind,
    dispatch(): Promise<never> {
      return Promise.reject(new Error("dispatchStream fixture"));
    },
    async *dispatchStream(): AsyncIterable<DispatchEvent> {
      try {
        yield { type: "delta", text: "partial" };
        // Long enough for the guard to trip while the generator is suspended
        // inside the await, before the done event.
        await new Promise((resolve) => setTimeout(resolve, 120));
        yield { type: "done", result: { text: "done" } };
      } finally {
        await new Promise((resolve) => setTimeout(resolve, 80));
        settled = true;
      }
    },
  }));
  return { finallySettled: () => settled };
}

function guardTripConfig(
  adapterKind: string,
  readPolicy: "deny_sensitive" | undefined,
): AgentChatConfig {
  const config: AgentChatConfig = {
    agents: [
      {
        name: "echo",
        adapter: adapterKind,
        options: {},
        roles: [],
        // A read_policy seat must satisfy the settle-before-kill rule, which
        // runChatTurn re-checks at dispatch.
        ...(readPolicy !== undefined
          ? {
              read_policy: readPolicy,
              options: {
                binary: "/usr/bin/env",
                args: ["-i", "/bin/true"],
                requestTimeoutMs: 85_000,
              },
              max_wall_clock_ms: 1_500_000,
            }
          : {}),
      },
    ],
    default_roles: {},
  };
  return config;
}

test("an agentic guard trip holds the turn until the adapter's finally settles", async () => {
  const fixture = streamWithSlowFinally("stdio-acp");
  const guard = createDispatchGuard(new AbortController().signal, { max_wall_clock_ms: 10 });
  try {
    const result = await runChatTurn({
      config: guardTripConfig("stdio-acp", "deny_sensitive"),
      initialAgent: "echo",
      userMessage: "go",
      conversation: { id: "c-guard-hold-agentic", project_id: null },
      observe: countingObserve(),
      dispatchGuard: guard,
    });
    expect(result.error?.message).toContain("max_wall_clock_exceeded");
    // The provider slot must not free before the adapter's cancel-grace hold
    // (its finally block) finished.
    expect(fixture.finallySettled()).toBe(true);
  } finally {
    guard.dispose();
  }
});

test("a non-agentic guard trip settles without waiting for the adapter's finally", async () => {
  const fixture = streamWithSlowFinally("mock-guard-plain");
  const guard = createDispatchGuard(new AbortController().signal, { max_wall_clock_ms: 10 });
  try {
    const result = await runChatTurn({
      config: guardTripConfig("mock-guard-plain", undefined),
      initialAgent: "echo",
      userMessage: "go",
      conversation: { id: "c-guard-hold-plain", project_id: null },
      observe: countingObserve(),
      dispatchGuard: guard,
    });
    expect(result.error?.message).toContain("max_wall_clock_exceeded");
    // Unchanged behaviour: the turn returns before the finally completes...
    expect(fixture.finallySettled()).toBe(false);
    // ...but the stream is still returned (just not awaited).
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(fixture.finallySettled()).toBe(true);
  } finally {
    guard.dispose();
  }
});
