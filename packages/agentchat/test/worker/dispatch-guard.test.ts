import { describe, expect, test } from "bun:test";

import type { NotificationEvent } from "@src/worker/capture-port.js";
import { createDispatchGuard } from "@src/worker/dispatch-guard.js";

function failedTool(toolCallId: string, toolName: string, output: unknown): NotificationEvent {
  return {
    kind: "tool_call_update",
    toolCallId,
    toolName,
    status: "failed",
    output,
  };
}

function completedTool(toolCallId: string, toolName: string): NotificationEvent {
  return {
    kind: "tool_call_update",
    toolCallId,
    toolName,
    status: "completed",
    output: { ok: true },
  };
}

function makeGuard(bounds?: Parameters<typeof createDispatchGuard>[1]): {
  parent: AbortController;
  guard: ReturnType<typeof createDispatchGuard>;
} {
  const parent = new AbortController();
  return {
    parent,
    guard: createDispatchGuard(parent.signal, bounds),
  };
}

describe("createDispatchGuard tool failure loop breaker", () => {
  test("trips after K consecutive failures with the same tool and error code", () => {
    const { guard } = makeGuard({
      tool_failure_loop: { consecutive_identical: 3, window_failures: 100, window_ms: 600_000 },
    });
    const output = { error: { code: -32099 } };

    guard.observe(failedTool("tc-1", "terminal/create", output));
    guard.observe(failedTool("tc-2", "terminal/create", output));
    expect(guard.error).toBeNull();
    expect(guard.signal.aborted).toBe(false);

    guard.observe(failedTool("tc-3", "terminal/create", output));
    expect(guard.error?.code).toBe("tool_failure_loop");
    expect(guard.error?.message).toContain("tool_failure_loop");
    expect(guard.signal.aborted).toBe(true);
    expect(guard.signal.reason).toBe(guard.error);
    guard.dispose();
  });

  test("uses output size as the identical-failure signature when no error code is present", () => {
    const { guard } = makeGuard({
      tool_failure_loop: { consecutive_identical: 2, window_failures: 100, window_ms: 600_000 },
    });

    guard.observe(failedTool("tc-1", "terminal/create", { message: "aaaa" }));
    expect(guard.error).toBeNull();
    guard.observe(failedTool("tc-2", "terminal/create", { message: "bbbb" }));

    expect(guard.error?.code).toBe("tool_failure_loop");
    guard.dispose();
  });

  test("a different error signature resets the consecutive count", () => {
    const { guard } = makeGuard({
      tool_failure_loop: { consecutive_identical: 3, window_failures: 100, window_ms: 600_000 },
    });

    guard.observe(failedTool("tc-1", "terminal/create", { error: { code: -32099 } }));
    guard.observe(failedTool("tc-2", "terminal/create", { error: { code: -32004 } }));
    guard.observe(failedTool("tc-3", "terminal/create", { error: { code: -32099 } }));
    guard.observe(failedTool("tc-4", "terminal/create", { error: { code: -32004 } }));

    expect(guard.error).toBeNull();
    expect(guard.signal.aborted).toBe(false);
    guard.dispose();
  });

  test("a successful tool call resets the consecutive count", () => {
    const { guard } = makeGuard({
      tool_failure_loop: { consecutive_identical: 2, window_failures: 100, window_ms: 600_000 },
    });
    const output = { error: { code: -32099 } };

    guard.observe(failedTool("tc-1", "terminal/create", output));
    guard.observe(completedTool("tc-2", "terminal/create"));
    guard.observe(failedTool("tc-3", "terminal/create", output));

    expect(guard.error).toBeNull();
    guard.dispose();
  });

  test("uses the tool_call name when a failed update omits it", () => {
    const { guard } = makeGuard({
      tool_failure_loop: { consecutive_identical: 2, window_failures: 100, window_ms: 600_000 },
    });
    const output = { error: { code: -32099 } };
    const start = (toolCallId: string, toolName: string): NotificationEvent => ({
      kind: "tool_call",
      toolCallId,
      toolName,
      status: "pending",
    });

    guard.observe(start("tc-1", "terminal/create"));
    guard.observe({ kind: "tool_call_update", toolCallId: "tc-1", status: "failed", output });
    guard.observe(start("tc-2", "fs/write_text_file"));
    guard.observe({ kind: "tool_call_update", toolCallId: "tc-2", status: "failed", output });
    expect(guard.error).toBeNull();

    guard.observe(start("tc-3", "terminal/create"));
    guard.observe({ kind: "tool_call_update", toolCallId: "tc-3", status: "failed", output });
    expect(guard.error).toBeNull();
    guard.observe(start("tc-4", "terminal/create"));
    guard.observe({ kind: "tool_call_update", toolCallId: "tc-4", status: "failed", output });
    expect(guard.error?.code).toBe("tool_failure_loop");
    expect(guard.error?.message).toContain("terminal/create");
    guard.dispose();
  });

  test("trips only after more than M failures inside the configured window", () => {
    const { guard } = makeGuard({
      tool_failure_loop: { consecutive_identical: 100, window_failures: 2, window_ms: 600_000 },
    });

    guard.observe(failedTool("tc-1", "a", "x"));
    guard.observe(failedTool("tc-2", "b", "xx"));
    expect(guard.error).toBeNull();
    guard.observe(failedTool("tc-3", "c", "xxx"));

    expect(guard.error?.code).toBe("tool_failure_loop");
    guard.dispose();
  });

  test("trips at once on a guard_refusal_loop marker in failed output text", () => {
    const { guard } = makeGuard({
      tool_failure_loop: { consecutive_identical: 100, window_failures: 100, window_ms: 600_000 },
    });

    guard.observe(
      failedTool("tc-1", "terminal/create", "guard_refusal_loop: the model repeated a refusal"),
    );

    expect(guard.error?.code).toBe("guard_refusal_loop");
    expect(guard.error?.message).toBe("guard_refusal_loop: the model repeated a refusal");
    expect(guard.signal.aborted).toBe(true);
    guard.dispose();
  });

  test("finds a guard_refusal_loop marker nested in ACP content output", () => {
    const { guard } = makeGuard({
      tool_failure_loop: { consecutive_identical: 100, window_failures: 100, window_ms: 600_000 },
    });

    guard.observe(
      failedTool("tc-1", "terminal/create", [
        { type: "text", text: "guard_refusal_loop: stopped after repeated refusals" },
      ]),
    );

    expect(guard.error?.code).toBe("guard_refusal_loop");
    expect(guard.error?.message).toBe("guard_refusal_loop: stopped after repeated refusals");
    guard.dispose();
  });
});

describe("createDispatchGuard dispatch bounds", () => {
  test("trips when observed token usage reaches max_tokens", () => {
    const { guard } = makeGuard({ max_tokens: 100 });

    guard.observe({ kind: "usage_update", used: 99, size: 200 });
    expect(guard.error).toBeNull();
    guard.observe({ kind: "usage_update", used: 100, size: 200 });

    expect(guard.error?.code).toBe("max_tokens_exceeded");
    expect(guard.signal.aborted).toBe(true);
    guard.dispose();
  });

  test("accumulates occupancy reports across a compaction drop", () => {
    const { guard } = makeGuard({ max_tokens: 400_000 });

    guard.observe({ kind: "usage_update", used: 100_000, size: 500_000 });
    guard.observe({ kind: "usage_update", used: 150_000, size: 500_000 });
    guard.observe({ kind: "usage_update", used: 90_000, size: 500_000 });
    expect(guard.error).toBeNull();
    guard.observe({ kind: "usage_update", used: 120_000, size: 500_000 });

    expect(guard.error?.code).toBe("max_tokens_exceeded");
    expect(guard.error?.message).toContain("460000");
    guard.dispose();
  });

  test("uses an explicit cumulative usage total when the bridge supplies one", () => {
    const { guard } = makeGuard({ max_tokens: 400_000 });

    guard.observe({ kind: "usage_update", used: 100_000, size: 500_000, cumulative_used: 399_999 });
    expect(guard.error).toBeNull();
    guard.observe({ kind: "usage_update", used: 90_000, size: 500_000, cumulative_used: 400_000 });

    expect(guard.error?.code).toBe("max_tokens_exceeded");
    guard.dispose();
  });

  test("accumulates an explicit bridge cumulative total across a session reset", () => {
    const { guard } = makeGuard({ max_tokens: 460_000 });

    guard.observe({ kind: "usage_update", used: 450_000, size: 500_000, cumulative_used: 450_000 });
    expect(guard.error).toBeNull();
    guard.observe({ kind: "usage_update", used: 20_000, size: 500_000, cumulative_used: 20_000 });

    expect(guard.error?.code).toBe("max_tokens_exceeded");
    expect(guard.error?.message).toContain("470000");
    guard.dispose();
  });

  test("trips when max_wall_clock_ms elapses", async () => {
    const { guard } = makeGuard({ max_wall_clock_ms: 5 });
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(guard.error?.code).toBe("max_wall_clock_exceeded");
    expect(guard.signal.aborted).toBe(true);
    guard.dispose();
  });

  test("parent abort propagates without being classified as a bound trip", () => {
    const { parent, guard } = makeGuard({ max_tokens: 100 });
    parent.abort(new Error("operator cancel"));

    expect(guard.signal.aborted).toBe(true);
    expect(guard.error).toBeNull();
    guard.dispose();
  });
});
