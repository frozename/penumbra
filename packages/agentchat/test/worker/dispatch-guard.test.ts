import { describe, expect, test, vi } from "bun:test";

import type { NotificationEvent } from "@src/worker/capture-port.js";
import {
  classifyToolWait,
  CompletedToolSignatureTracker,
  toolMayChangeFiles,
} from "@src/worker/dispatch-guard-progress.js";
import { createDispatchGuard, dispatchGuardTestHooks } from "@src/worker/dispatch-guard.js";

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

function messageChunk(content: string): NotificationEvent {
  return { kind: "agent_message_chunk", content };
}

function usageUpdate(used: number): NotificationEvent {
  return { kind: "usage_update", used, size: 200_000 };
}

function makeTimedGuard(
  bounds: Parameters<typeof createDispatchGuard>[1],
  initialNow = 100_000,
): {
  guard: ReturnType<typeof createDispatchGuard>;
  advanceMs: (ms: number) => void;
  nowMs: () => number;
} {
  let now = initialNow;
  const parent = new AbortController();
  return {
    guard: createDispatchGuard(parent.signal, bounds, { now: () => now }),
    advanceMs: (ms: number): void => {
      now += ms;
    },
    nowMs: (): number => now,
  };
}

function pendingTool(
  toolCallId: string,
  toolName: string,
  input: unknown,
  toolKind?: string,
): NotificationEvent {
  return {
    kind: "tool_call",
    toolCallId,
    toolName,
    status: "pending",
    input,
    ...(toolKind === undefined ? {} : { toolKind }),
  };
}

function completedToolWith(
  toolCallId: string,
  toolName: string,
  input: unknown,
  output: unknown,
  toolKind?: string,
): NotificationEvent {
  return {
    kind: "tool_call_update",
    toolCallId,
    toolName,
    status: "completed",
    input,
    output,
    ...(toolKind === undefined ? {} : { toolKind }),
  };
}

function observeToolCycle(
  guard: ReturnType<typeof createDispatchGuard>,
  toolCallId: string,
  input: unknown,
  output: unknown,
  toolName = "bash",
  toolKind?: string,
): void {
  guard.observe(pendingTool(toolCallId, toolName, input, toolKind));
  guard.observe(completedToolWith(toolCallId, toolName, input, output, toolKind));
}

interface ScheduledHeartbeats {
  intervalMs: number;
  nextAtMs: number;
}

function advanceWithScheduledHeartbeats(
  guard: ReturnType<typeof createDispatchGuard>,
  advanceMs: (ms: number) => void,
  nowMs: () => number,
  durationMs: number,
  schedule: ScheduledHeartbeats,
): void {
  const endAtMs = nowMs() + durationMs;
  while (schedule.nextAtMs < endAtMs) {
    if (schedule.nextAtMs < nowMs()) {
      throw new Error("heartbeat schedule fell behind the virtual clock");
    }
    advanceMs(schedule.nextAtMs - nowMs());
    guard.observe({ kind: "agent_heartbeat" });
    schedule.nextAtMs += schedule.intervalMs;
  }
  advanceMs(endAtMs - nowMs());
}

function observeBlockingToolCycle(
  guard: ReturnType<typeof createDispatchGuard>,
  advanceMs: (ms: number) => void,
  nowMs: () => number,
  toolCallId: string,
  input: unknown,
  output: unknown,
  runtimeMs: number,
  gapMs: number,
  heartbeats: ScheduledHeartbeats,
): number {
  const completionAtMs = nowMs() + runtimeMs;
  guard.observe(pendingTool(toolCallId, "bash", input));
  advanceWithScheduledHeartbeats(guard, advanceMs, nowMs, runtimeMs, heartbeats);
  guard.observe(completedToolWith(toolCallId, "bash", input, output));
  if (gapMs > 0) {
    const gapEndAtMs = nowMs() + gapMs;
    if (heartbeats.nextAtMs < gapEndAtMs) {
      throw new Error("heartbeat schedule entered the inter-call gap");
    }
    advanceMs(gapMs);
  }
  return completionAtMs;
}

describe("createDispatchGuard no-progress breaker", () => {
  test("trips after N consecutive identical assembled model replies with no tool call", () => {
    const { guard } = makeGuard({
      no_progress_loop: { consecutive_identical_replies: 3, window_ms: 1_200_000 },
    });
    const repeated = "same model reply ".repeat(12);

    guard.observe(messageChunk(repeated));
    guard.observe(usageUpdate(1_000));
    guard.observe(messageChunk(`\n${repeated}\n`));
    guard.observe(usageUpdate(1_000));
    expect(guard.error).toBeNull();

    guard.observe(messageChunk(repeated.replaceAll(" ", "  ")));
    guard.observe(usageUpdate(1_000));
    expect(guard.error?.code).toBe("no_progress_loop");
    expect(guard.error?.message).toContain("no_progress_loop");
    expect(guard.signal.aborted).toBe(true);
    guard.dispose();
  });

  test("varied replies with steady tool calls do not trip", () => {
    const { guard } = makeGuard({
      no_progress_loop: { consecutive_identical_replies: 3, window_ms: 1_200_000 },
    });

    for (let i = 0; i < 6; i += 1) {
      guard.observe(messageChunk(`distinct reasoning reply ${String(i)} `.repeat(8)));
      guard.observe({
        kind: "tool_call",
        toolCallId: `tc-${String(i)}`,
        toolName: "fs/read_text_file",
        status: "pending",
      });
      guard.observe(completedTool(`tc-${String(i)}`, "fs/read_text_file"));
    }

    expect(guard.error).toBeNull();
    expect(guard.signal.aborted).toBe(false);
    guard.dispose();
  });

  test("a long pending tool_call silent for 25 minutes does not trip", () => {
    const { guard, advanceMs } = makeTimedGuard({
      no_progress_loop: { consecutive_identical_replies: 3, window_ms: 20 * 60_000 },
    });

    guard.observe({
      kind: "tool_call",
      toolCallId: "tc-long",
      toolName: "terminal/create",
      status: "pending",
    });
    advanceMs(25 * 60_000);
    guard.observe({ kind: "agent_heartbeat" });

    expect(guard.error).toBeNull();
    expect(guard.signal.aborted).toBe(false);
    guard.dispose();
  });

  test("alternating duplicate assistant replies do not count as new progress", () => {
    const { guard, advanceMs } = makeTimedGuard({
      no_progress_loop: { consecutive_identical_replies: 100, window_ms: 20 * 60_000 },
    });
    const first = "first repeated loop reply ".repeat(8);
    const second = "second repeated loop reply ".repeat(8);

    guard.observe(messageChunk(first));
    guard.observe(usageUpdate(10_000));
    guard.observe(messageChunk(second));
    guard.observe(usageUpdate(10_000));
    advanceMs(19 * 60_000);
    guard.observe(messageChunk(first));
    guard.observe(usageUpdate(10_000));
    advanceMs(60_001);
    guard.observe({ kind: "agent_heartbeat" });

    expect(guard.error?.code).toBe("no_progress_loop");
    guard.dispose();
  });

  test("wire silence past the recent-activity threshold defers until the stall upper bound", () => {
    const { guard, advanceMs } = makeTimedGuard({});
    const input = { command: "grep -n needle packages/src/index.ts" };
    const output = { content: [{ type: "text", text: "7:const needle = true;" }] };

    observeToolCycle(guard, "tc-stall-upper-first", input, output);
    advanceMs(15 * 60_000);
    guard.observe(usageUpdate(0));
    advanceMs(5 * 60_000 + 1);
    guard.observe({ kind: "agent_heartbeat" });
    expect(guard.error).toBeNull();

    advanceMs(17 * 60_000 - 1);
    guard.observe({ kind: "agent_heartbeat" });
    expect(guard.error?.code).toBe("no_progress_loop");
    guard.dispose();
  });

  test("the seat requestTimeoutMs sets the wire-stall upper bound", () => {
    const { guard, advanceMs } = makeTimedGuard({
      options: { requestTimeoutMs: 10 * 60_000 },
      no_progress_loop: { consecutive_identical_replies: 100, window_ms: 4 * 60_000 },
    });

    guard.observe(usageUpdate(0));
    advanceMs(11 * 60_000 + 59_999);
    guard.observe({ kind: "agent_heartbeat" });
    expect(guard.error).toBeNull();

    advanceMs(1);
    guard.observe({ kind: "agent_heartbeat" });
    expect(guard.error?.code).toBe("no_progress_loop");
    guard.dispose();
  });

  test("rising usage plus empty assistant chunks does not trip in 60 minutes", () => {
    const { guard, advanceMs } = makeTimedGuard({
      no_progress_loop: { consecutive_identical_replies: 100, window_ms: 20 * 60_000 },
    });
    let used = 1_000;

    guard.observe(messageChunk(""));
    guard.observe(usageUpdate(used));
    for (let minute = 0; minute < 60; minute += 1) {
      advanceMs(60_000);
      guard.observe(messageChunk(""));
      used += 250;
      guard.observe(usageUpdate(used));
      guard.observe({ kind: "agent_heartbeat" });
    }

    expect(guard.error).toBeNull();
    expect(guard.signal.aborted).toBe(false);
    guard.dispose();
  });

  test("the repeated completed-tool signature limit is configurable", () => {
    const { guard } = makeGuard({
      no_progress_loop: { consecutive_identical_replies: 100, repeated_tool_signatures: 3 },
    });
    const input = { command: "grep -n needle packages/src/index.ts" };
    const output = { content: [{ type: "text", text: "7:const needle = true;" }] };

    observeToolCycle(guard, "tc-configured-repeat-1", input, output);
    observeToolCycle(guard, "tc-configured-repeat-2", input, output);
    expect(guard.error).toBeNull();
    observeToolCycle(guard, "tc-configured-repeat-3", input, output);

    expect(guard.error?.code).toBe("no_progress_loop");
    guard.dispose();
  });

  test("identical sleep polling trips only after the default wait idle budget", () => {
    const { guard, advanceMs } = makeTimedGuard({});
    const input = { command: "sleep 30; gh pr checks 123" };
    const output = { content: [{ type: "text", text: "all checks pass" }] };

    observeToolCycle(guard, "tc-sleep-poll-first", input, output);
    for (let minute = 0; minute < 45; minute += 1) {
      advanceMs(60_000);
      observeToolCycle(guard, `tc-sleep-poll-${String(minute)}`, input, output);
      guard.observe({ kind: "agent_heartbeat" });
      expect(guard.error).toBeNull();
    }

    advanceMs(1);
    guard.observe({ kind: "agent_heartbeat" });
    expect(guard.error?.code).toBe("no_progress_loop");
    expect(guard.signal.aborted).toBe(true);
    guard.dispose();
  });

  test("long blocking identical sleep polling trips at the first completion past the wait idle budget", () => {
    const { guard, advanceMs, nowMs } = makeTimedGuard({}, 0);
    const input = { command: "sleep 300; gh pr checks 1" };
    const output = { content: [{ type: "text", text: "all checks pass" }] };
    const heartbeats = { intervalMs: 60_000, nextAtMs: 30_000 };
    let firstCompletionAtMs = 0;

    for (let i = 0; i < 9; i += 1) {
      const completionAtMs = observeBlockingToolCycle(
        guard,
        advanceMs,
        nowMs,
        `tc-blocking-sleep-${String(i)}`,
        input,
        output,
        300_000,
        500,
        heartbeats,
      );
      if (i === 0) firstCompletionAtMs = completionAtMs;
      expect(guard.error).toBeNull();
    }
    const tripAtMs = observeBlockingToolCycle(
      guard,
      advanceMs,
      nowMs,
      "tc-blocking-sleep-final",
      input,
      output,
      300_000,
      500,
      heartbeats,
    );

    expect(firstCompletionAtMs).toBe(300_000);
    expect(guard.error?.code).toBe("no_progress_loop");
    expect(guard.error?.message).toContain("no progress signal");
    expect(tripAtMs - firstCompletionAtMs).toBeGreaterThan(45 * 60_000);
    expect(tripAtMs - firstCompletionAtMs).toBeLessThan(46 * 60_000);
    guard.dispose();
  });

  test.each([
    { label: "60-second", runtimeMs: 60_000 },
    { label: "120-second", runtimeMs: 120_000 },
  ])(
    "a $label identical blocking wait cycle aligned with heartbeats trips on completion",
    ({ runtimeMs }) => {
      const { guard, advanceMs, nowMs } = makeTimedGuard({}, 0);
      const input = { command: `sleep ${String(runtimeMs / 1000)}; gh pr checks 1` };
      const output = { content: [{ type: "text", text: "all checks pass" }] };
      const heartbeats = { intervalMs: 60_000, nextAtMs: 30_000 };
      let firstCompletionAtMs: number | null = null;
      let idleAtTripMs: number | null = null;

      for (let cycle = 0; cycle < 50; cycle += 1) {
        const completionAtMs = observeBlockingToolCycle(
          guard,
          advanceMs,
          nowMs,
          `tc-aligned-${String(runtimeMs)}-${String(cycle)}`,
          input,
          output,
          runtimeMs,
          0,
          heartbeats,
        );
        firstCompletionAtMs ??= completionAtMs;
        if (guard.error !== null) {
          idleAtTripMs = completionAtMs - firstCompletionAtMs;
          break;
        }
      }

      expect(guard.error?.code).toBe("no_progress_loop");
      expect(guard.error?.message).toContain("no progress signal");
      expect(idleAtTripMs).toBe(46 * 60_000);
      guard.dispose();
    },
  );

  test("one unseen 50 minute long-runtime completion is progress and does not trip", () => {
    const { guard, advanceMs, nowMs } = makeTimedGuard({}, 0);
    const input = { command: "gh pr view 1" };
    const output = { content: [{ type: "text", text: "a fresh pull request result" }] };
    const heartbeats = { intervalMs: 60_000, nextAtMs: 30_000 };

    observeBlockingToolCycle(
      guard,
      advanceMs,
      nowMs,
      "tc-single-long-runtime",
      input,
      output,
      50 * 60_000,
      0,
      heartbeats,
    );

    expect(guard.error).toBeNull();
    expect(guard.signal.aborted).toBe(false);
    guard.dispose();
  });

  test("sixty identical short sleep polls inside the wait idle budget do not trip", () => {
    const { guard, advanceMs } = makeTimedGuard({}, 0);
    const input = { command: "sleep 30; gh pr checks 123" };
    const output = { content: [{ type: "text", text: "all checks pass" }] };

    for (let i = 0; i < 60; i += 1) {
      guard.observe(pendingTool(`tc-short-sleep-${String(i)}`, "bash", input));
      advanceMs(30_000);
      guard.observe(completedToolWith(`tc-short-sleep-${String(i)}`, "bash", input, output));
      expect(guard.error).toBeNull();
      advanceMs(5_000);
    }

    expect(guard.signal.aborted).toBe(false);
    guard.dispose();
  });

  test("the wait idle budget is configurable", () => {
    const { guard, advanceMs } = makeTimedGuard({
      no_progress_loop: { consecutive_identical_replies: 100, wait_idle_ms: 2 * 60_000 },
    });
    const input = { command: "sleep 30; gh pr checks 123" };
    const output = { content: [{ type: "text", text: "all checks pass" }] };

    observeToolCycle(guard, "tc-custom-wait-first", input, output);
    advanceMs(2 * 60_000);
    observeToolCycle(guard, "tc-custom-wait-repeat", input, output);
    guard.observe({ kind: "agent_heartbeat" });
    expect(guard.error).toBeNull();

    advanceMs(1);
    guard.observe({ kind: "agent_heartbeat" });
    expect(guard.error?.code).toBe("no_progress_loop");
    guard.dispose();
  });

  test("a repeated deliberate wait does not reset identical reply tracking", () => {
    const { guard } = makeGuard({
      no_progress_loop: { consecutive_identical_replies: 2, window_ms: 1_200_000 },
    });
    const input = { command: "sleep 30; gh pr checks 123" };
    const output = { content: [{ type: "text", text: "all checks pass" }] };
    const reply = "waiting for the same CI result ".repeat(5);

    observeToolCycle(guard, "tc-wait-reply-seed", input, output);
    guard.observe(messageChunk(reply));
    guard.observe(usageUpdate(1_000));
    observeToolCycle(guard, "tc-wait-reply-repeat", input, output);
    guard.observe(messageChunk(reply));
    guard.observe(usageUpdate(1_000));

    expect(guard.error?.code).toBe("no_progress_loop");
    expect(guard.error?.message).toContain("consecutive identical model replies");
    guard.dispose();
  });

  test.each(["gh pr checks 123 --watch", "gh run watch 123"])(
    "changing output from %s never trips in 120 minutes, then repeated output ages out",
    (command) => {
      const { guard, advanceMs } = makeTimedGuard({});
      const input = { command };

      for (let minute = 0; minute < 120; minute += 1) {
        observeToolCycle(guard, `tc-changing-${command}-${String(minute)}`, input, {
          content: [{ type: "text", text: `check update ${String(minute)}` }],
        });
        advanceMs(60_000);
        guard.observe({ kind: "agent_heartbeat" });
        expect(guard.error).toBeNull();
      }
      expect(guard.signal.aborted).toBe(false);

      const unchangedOutput = { content: [{ type: "text", text: "check update 119" }] };
      for (let minute = 0; minute < 44; minute += 1) {
        advanceMs(60_000);
        observeToolCycle(
          guard,
          `tc-unchanging-${command}-${String(minute)}`,
          input,
          unchangedOutput,
        );
        guard.observe({ kind: "agent_heartbeat" });
        expect(guard.error).toBeNull();
      }
      advanceMs(1);
      guard.observe({ kind: "agent_heartbeat" });
      expect(guard.error?.code).toBe("no_progress_loop");
      guard.dispose();
    },
  );

  test("watch-shaped polling commands with identical output do not arm the repeat breaker", () => {
    const commands = [
      "gh run watch 123",
      "gh pr checks 123 --watch",
      "timeout 120 tail -f /tmp/ci.log",
      "until gh pr checks 123; do sleep 20; done",
    ];

    for (const [index, command] of commands.entries()) {
      const { guard } = makeGuard();
      const input = { command };
      const output = { content: [{ type: "text", text: "all checks pass" }] };
      for (let i = 0; i < 25; i += 1) {
        observeToolCycle(guard, `tc-watch-${String(index)}-${String(i)}`, input, output);
      }
      expect(guard.error).toBeNull();
      expect(guard.signal.aborted).toBe(false);
      guard.dispose();
    }
  });

  test("a read-only command running at least 20 seconds does not arm the repeat breaker", () => {
    const { guard, advanceMs } = makeTimedGuard({});
    const input = { command: "gh pr checks 123" };
    const output = { content: [{ type: "text", text: "all checks pass" }] };

    for (let i = 0; i < 30; i += 1) {
      guard.observe(pendingTool(`tc-slow-poll-${String(i)}`, "bash", input));
      advanceMs(20_000);
      guard.observe(completedToolWith(`tc-slow-poll-${String(i)}`, "bash", input, output));
      advanceMs(1_000);
      guard.observe({ kind: "agent_heartbeat" });
      expect(guard.error).toBeNull();
    }

    expect(guard.signal.aborted).toBe(false);
    guard.dispose();
  });

  test("an identical 25 second command loop trips at the runtime-exempt repeat ceiling", () => {
    const { guard, advanceMs } = makeTimedGuard({});
    const input = { command: "bun test x.test.ts" };
    const output = { content: [{ type: "text", text: "1 pass" }] };
    let elapsedMs = 0;

    for (let i = 0; i < 59; i += 1) {
      guard.observe(pendingTool(`tc-runtime-exempt-${String(i)}`, "bash", input));
      advanceMs(25_000);
      elapsedMs += 25_000;
      guard.observe(completedToolWith(`tc-runtime-exempt-${String(i)}`, "bash", input, output));
      expect(guard.error).toBeNull();
    }
    guard.observe(pendingTool("tc-runtime-exempt-final", "bash", input));
    advanceMs(25_000);
    elapsedMs += 25_000;
    guard.observe(completedToolWith("tc-runtime-exempt-final", "bash", input, output));

    expect(elapsedMs).toBe(60 * 25_000);
    expect(guard.error?.code).toBe("no_progress_loop");
    expect(guard.error?.message).toContain("60 consecutive runtime-exempt repeats");
    guard.dispose();
  });

  test("alternating long-runtime commands do not refresh progress and trip on the wait idle arm", () => {
    const { guard, advanceMs, nowMs } = makeTimedGuard({}, 0);
    const inputA = { command: "gh pr view 1" };
    const inputB = { command: "gh run view 1" };
    const output = { content: [{ type: "text", text: "the same command output" }] };
    let lastUnseenCompletionAtMs = 0;
    let idleAtTripMs: number | null = null;

    for (let cycle = 0; cycle < 120; cycle += 1) {
      const input = cycle % 2 === 0 ? inputA : inputB;
      const toolCallId = `tc-alternating-runtime-${String(cycle)}`;
      guard.observe(pendingTool(toolCallId, "bash", input));
      advanceMs(25_000);
      const completionAtMs = nowMs();
      guard.observe(completedToolWith(toolCallId, "bash", input, output));
      if (cycle === 1) lastUnseenCompletionAtMs = completionAtMs;
      if (guard.error !== null) {
        idleAtTripMs = completionAtMs - lastUnseenCompletionAtMs;
        break;
      }
    }

    expect(lastUnseenCompletionAtMs).toBe(50_000);
    expect(guard.error?.code).toBe("no_progress_loop");
    expect(guard.error?.message).toContain("no progress signal");
    expect(idleAtTripMs).toBeGreaterThan(45 * 60_000);
    expect(idleAtTripMs).toBeLessThan(46 * 60_000);
    guard.dispose();
  });

  test("identical long-runtime completions do not reset consecutive identical model replies", () => {
    const { guard, advanceMs } = makeTimedGuard({});
    const input = { command: "gh pr view 1" };
    const output = { content: [{ type: "text", text: "the same command output" }] };
    const reply = "the same model reply while checks are still pending ".repeat(2);

    for (let i = 0; i < 19; i += 1) {
      const toolCallId = `tc-runtime-reply-${String(i)}`;
      guard.observe(pendingTool(toolCallId, "bash", input));
      advanceMs(25_000);
      guard.observe(completedToolWith(toolCallId, "bash", input, output));
      guard.observe(messageChunk(reply));
      guard.endTurn();
      expect(guard.error).toBeNull();
    }
    guard.observe(pendingTool("tc-runtime-reply-final", "bash", input));
    advanceMs(25_000);
    guard.observe(completedToolWith("tc-runtime-reply-final", "bash", input, output));
    guard.observe(messageChunk(reply));
    guard.endTurn();

    expect(reply.length).toBeGreaterThanOrEqual(64);
    expect(guard.error?.code).toBe("no_progress_loop");
    expect(guard.error?.message).toContain("20 consecutive identical model replies");
    guard.dispose();
  });

  test("a non-command tool running 25 seconds is not runtime exempt", () => {
    const { guard, advanceMs } = makeTimedGuard({});
    const input = { file_path: "packages/src/index.ts" };
    const output = { content: [{ type: "text", text: "same file contents" }] };

    for (let i = 0; i < 19; i += 1) {
      guard.observe(pendingTool(`tc-slow-read-${String(i)}`, "fs/read_text_file", input));
      advanceMs(25_000);
      guard.observe(
        completedToolWith(`tc-slow-read-${String(i)}`, "fs/read_text_file", input, output),
      );
      expect(guard.error).toBeNull();
    }
    guard.observe(pendingTool("tc-slow-read-final", "fs/read_text_file", input));
    advanceMs(25_000);
    guard.observe(completedToolWith("tc-slow-read-final", "fs/read_text_file", input, output));

    expect(guard.error?.code).toBe("no_progress_loop");
    expect(guard.error?.message).toContain("20 repeats");
    guard.dispose();
  });

  test("a fast identical grep loop still trips at 20 repeats", () => {
    const { guard } = makeGuard();
    const input = { command: "grep -n needle packages/src/index.ts" };
    const output = { content: [{ type: "text", text: "7:const needle = true;" }] };

    for (let i = 0; i < 19; i += 1) {
      observeToolCycle(guard, `tc-fast-grep-${String(i)}`, input, output);
      expect(guard.error).toBeNull();
    }
    observeToolCycle(guard, "tc-fast-grep-final", input, output);

    expect(guard.error?.code).toBe("no_progress_loop");
    expect(guard.signal.aborted).toBe(true);
    guard.dispose();
  });

  test.each(["grep -rn -- --watch src", "rg -- --watch packages", "rg -e --watch packages"])(
    "watch-looking search command %s trips at 20 identical repeats",
    (command) => {
      const { guard } = makeGuard();
      const input = { command };
      const output = { content: [{ type: "text", text: "packages/a.ts:7:--watch" }] };

      for (let i = 0; i < 19; i += 1) {
        observeToolCycle(guard, `tc-search-watch-${command}-${String(i)}`, input, output);
        expect(guard.error).toBeNull();
      }
      observeToolCycle(guard, `tc-search-watch-${command}-final`, input, output);

      expect(guard.error?.code).toBe("no_progress_loop");
      expect(guard.signal.aborted).toBe(true);
      guard.dispose();
    },
  );

  test("the default no-progress window is 20 minutes and only trips after it elapses", () => {
    const { guard, advanceMs } = makeTimedGuard({
      no_progress_loop: { consecutive_identical_replies: 100 },
    });

    advanceMs(10 * 60_000);
    guard.observe({ kind: "agent_heartbeat" });
    expect(guard.error).toBeNull();
    advanceMs(9 * 60_000);
    guard.observe(usageUpdate(0));
    expect(guard.error).toBeNull();
    advanceMs(60_000);
    guard.observe({ kind: "agent_heartbeat" });
    expect(guard.error).toBeNull();

    advanceMs(1);
    guard.observe({ kind: "agent_heartbeat" });
    expect(guard.error?.code).toBe("no_progress_loop");
    expect(guard.error?.message).toContain("no progress");
    expect(guard.signal.aborted).toBe(true);
    guard.dispose();
  });

  test("timer ticks evaluate an active stream's no-progress window without a heartbeat", () => {
    vi.useFakeTimers();
    try {
      const parent = new AbortController();
      const guard = createDispatchGuard(parent.signal, {
        no_progress_loop: { consecutive_identical_replies: 100, window_ms: 100 },
      });
      guard.observe(messageChunk(""));

      vi.advanceTimersByTime(100);
      expect(guard.error).toBeNull();
      vi.advanceTimersByTime(100);
      expect(guard.error?.code).toBe("no_progress_loop");
      expect(guard.signal.aborted).toBe(true);
      guard.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  test("usage-only streams are armed lazily, kept alive, and never evaluated by usage", () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const parent = new AbortController();
      const guard = createDispatchGuard(
        parent.signal,
        { no_progress_loop: { consecutive_identical_replies: 100, window_ms: 120 } },
        { now: () => now },
      );
      const advanceBothClocks = (ms: number): void => {
        const end = now + ms;
        while (now < end) {
          now += 5;
          vi.advanceTimersByTime(5);
        }
      };

      advanceBothClocks(250);
      expect(guard.error).toBeNull();

      let used = 100;
      guard.observe(usageUpdate(used));
      for (let i = 0; i < 9; i += 1) {
        advanceBothClocks(25);
        used += 100;
        guard.observe(usageUpdate(used));
        expect(guard.error).toBeNull();
      }
      advanceBothClocks(25);
      expect(guard.error).toBeNull();

      now += 121;
      guard.observe(usageUpdate(used));
      expect(guard.error).toBeNull();
      expect(guard.signal.aborted).toBe(false);
      guard.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  test("regression: the recorded repeated successful-tool stream trips with default bounds", () => {
    const { guard, advanceMs } = makeTimedGuard({});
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

    for (let i = 0; i < 19; i += 1) {
      observeToolCycle(guard, `tc-${String(i)}`, input, output);
      guard.observe(messageChunk(""));
      advanceMs(2_700);
      used += 441;
      guard.observe(usageUpdate(used));
      expect(guard.error).toBeNull();
    }

    observeToolCycle(guard, "tc-19", input, output);
    expect(guard.error?.code).toBe("no_progress_loop");
    expect(guard.signal.aborted).toBe(true);
    guard.dispose();
  });

  test("a repeated completed-tool signature does not refresh last progress", () => {
    const { guard, advanceMs } = makeTimedGuard({
      no_progress_loop: { consecutive_identical_replies: 100, window_ms: 10 * 60_000 },
    });
    const input = { command: "grep -n needle packages/src/index.ts" };
    const output = { content: [{ type: "text", text: "7:const needle = true;" }] };

    observeToolCycle(guard, "tc-first", input, output);
    advanceMs(9 * 60_000 + 50_000);
    observeToolCycle(guard, "tc-repeat", input, output);
    advanceMs(20_000);
    guard.observe({ kind: "agent_heartbeat" });

    expect(guard.error?.code).toBe("no_progress_loop");
    guard.dispose();
  });

  test("distinct completed-tool inputs or outputs do not arm the repeat breaker", () => {
    const { guard } = makeGuard();

    for (let i = 0; i < 25; i += 1) {
      observeToolCycle(
        guard,
        `tc-varied-input-${String(i)}`,
        { command: `grep -n needle${String(i)} packages/src/index.ts` },
        { content: [{ type: "text", text: "same output" }] },
      );
    }
    for (let i = 0; i < 25; i += 1) {
      observeToolCycle(
        guard,
        `tc-varied-output-${String(i)}`,
        { command: "grep -n needle packages/src/index.ts" },
        { content: [{ type: "text", text: `match ${String(i)}` }] },
      );
    }

    expect(guard.error).toBeNull();
    expect(guard.signal.aborted).toBe(false);
    guard.dispose();
  });

  test("completed-tool input normalization ignores object key order", () => {
    const { guard } = makeGuard();
    const output = { content: [{ type: "text", text: "match" }] };

    for (let i = 0; i < 19; i += 1) {
      const input =
        i % 2 === 0
          ? { command: "grep -n needle packages/src/index.ts", timeout: 30 }
          : { timeout: 30, command: "grep -n needle packages/src/index.ts" };
      observeToolCycle(guard, `tc-normalized-${String(i)}`, input, output);
      expect(guard.error).toBeNull();
    }
    observeToolCycle(
      guard,
      "tc-normalized-final",
      { command: "grep -n needle packages/src/index.ts", timeout: 30 },
      output,
    );

    expect(guard.error?.code).toBe("no_progress_loop");
    guard.dispose();
  });

  test("temporary script path normalization keeps the db699aa8 repeated-write loop identical", () => {
    const { guard } = makeGuard();
    const suffixes = ["a1b2c3", "d4e5f6", "g7h8i9"];
    for (const [index, suffix] of suffixes.entries()) {
      const path = `/tmp/dbg${suffix}.ts`;
      observeToolCycle(
        guard,
        `tc-temp-normalized-${String(index)}`,
        { command: `printf 'console.log(1)' > ${path} && bun ${path}` },
        { content: [{ type: "text", text: `wrote ${path}\n1` }] },
      );
    }
    for (let i = suffixes.length; i < 19; i += 1) {
      const path = `/tmp/dbgtmp${String(i)}.ts`;
      observeToolCycle(
        guard,
        `tc-temp-normalized-${String(i)}`,
        { command: `printf 'console.log(1)' > ${path} && bun ${path}` },
        { content: [{ type: "text", text: `wrote ${path}\n1` }] },
      );
      expect(guard.error).toBeNull();
    }
    const finalPath = "/tmp/dbgz9y8x7.ts";
    observeToolCycle(
      guard,
      "tc-temp-normalized-final",
      { command: `printf 'console.log(1)' > ${finalPath} && bun ${finalPath}` },
      { content: [{ type: "text", text: `wrote ${finalPath}\n1` }] },
    );

    expect(guard.error?.code).toBe("no_progress_loop");
    guard.dispose();
  });

  test("temporary path normalization preserves short extensions", () => {
    const matching = makeGuard();
    for (let i = 0; i < 20; i += 1) {
      const path = `/tmp/dbgext${String(i)}.ts`;
      observeToolCycle(
        matching.guard,
        `tc-temp-ext-match-${String(i)}`,
        { command: `printf 'console.log(1)' > ${path} && bun ${path}` },
        { content: [{ type: "text", text: "1" }] },
      );
    }
    expect(matching.guard.error?.code).toBe("no_progress_loop");
    matching.guard.dispose();

    const varied = makeGuard();
    for (let i = 0; i < 20; i += 1) {
      const extension = i % 2 === 0 ? "ts" : "py";
      const path = `/tmp/dbgext${String(i)}.${extension}`;
      observeToolCycle(
        varied.guard,
        `tc-temp-ext-varied-${String(i)}`,
        { command: `printf 'print(1)' > ${path} && bun ${path}` },
        { content: [{ type: "text", text: "1" }] },
      );
    }
    expect(varied.guard.error).toBeNull();
    varied.guard.dispose();
  });

  test("mktemp-style output tokens normalize in completed-tool signatures", () => {
    const { guard } = makeGuard({
      no_progress_loop: { consecutive_identical_replies: 100, repeated_tool_signatures: 3 },
    });
    const input = { command: "printf 'console.log(1)' > /tmp/probe.ts && bun /tmp/probe.ts" };

    for (const [index, token] of ["tmp.abcdef1234", "tmp.zyxwvu0987", "tmp.qwerty5678"].entries()) {
      observeToolCycle(guard, `tc-mktemp-${String(index)}`, input, {
        content: [{ type: "text", text: `created ${token}` }],
      });
    }

    expect(guard.error?.code).toBe("no_progress_loop");
    guard.dispose();
  });

  test("windowed repeats of a few distinct read-only tool signatures cannot evict themselves", () => {
    const { guard, advanceMs } = makeTimedGuard({});
    const inputs = [
      { command: "grep -n alpha packages/src/index.ts" },
      { command: "grep -n beta packages/src/index.ts" },
      { command: "grep -n gamma packages/src/index.ts" },
    ];

    for (let cycle = 0; cycle < 19; cycle += 1) {
      for (const [index, input] of inputs.entries()) {
        observeToolCycle(guard, `tc-${String(cycle)}-${String(index)}`, input, {
          content: [{ type: "text", text: `match-${String(index)}` }],
        });
        advanceMs(1_000);
        expect(guard.error).toBeNull();
      }
    }
    observeToolCycle(guard, "tc-final", inputs[0]!, {
      content: [{ type: "text", text: "match-0" }],
    });

    expect(guard.error?.code).toBe("no_progress_loop");
    guard.dispose();
  });

  test("a file-changing command resets the repeated read-only tool arm", () => {
    const { guard } = makeGuard();
    const readInput = { command: "grep -n needle packages/src/index.ts" };
    const readOutput = { content: [{ type: "text", text: "7:const needle = true;" }] };

    for (let i = 0; i < 19; i += 1) {
      observeToolCycle(guard, `tc-read-a-${String(i)}`, readInput, readOutput);
    }
    observeToolCycle(
      guard,
      "tc-write",
      { command: "echo changed > packages/src/index.ts" },
      { content: [{ type: "text", text: "" }] },
    );
    for (let i = 0; i < 19; i += 1) {
      observeToolCycle(guard, `tc-read-b-${String(i)}`, readInput, readOutput);
      expect(guard.error).toBeNull();
    }
    observeToolCycle(guard, "tc-read-final", readInput, readOutput);

    expect(guard.error?.code).toBe("no_progress_loop");
    guard.dispose();
  });

  test("repeated bun test commands do not count as file-changing progress", () => {
    const { guard } = makeGuard();
    const input = { command: "bun test x 2>&1 | tail -5" };
    const output = { content: [{ type: "text", text: "1 pass" }] };

    for (let i = 0; i < 19; i += 1) {
      observeToolCycle(guard, `tc-bun-loop-${String(i)}`, input, output);
      expect(guard.error).toBeNull();
    }
    observeToolCycle(guard, "tc-bun-loop-final", input, output);

    expect(guard.error?.code).toBe("no_progress_loop");
    guard.dispose();
  });

  test("repeated shell reads redirected only into /tmp do not count as file-changing progress", () => {
    const { guard } = makeGuard();
    const input = {
      command: "grep -n needle packages/src/index.ts | sort -u > /tmp/a.txt; wc -l < /tmp/a.txt",
    };
    const output = { content: [{ type: "text", text: "42" }] };

    for (let i = 0; i < 19; i += 1) {
      observeToolCycle(guard, `tc-tmp-read-${String(i)}`, input, output);
      expect(guard.error).toBeNull();
    }
    observeToolCycle(guard, "tc-tmp-read-final", input, output);

    expect(guard.error?.code).toBe("no_progress_loop");
    guard.dispose();
  });

  test("an edit tool call resets the repeated read-only command arm", () => {
    const { guard } = makeGuard();
    const input = { command: "bun test x 2>&1 | tail -5" };
    const output = { content: [{ type: "text", text: "1 pass" }] };
    const editInput = {
      file_path: "packages/src/index.ts",
      old_string: "const before = true;",
      new_string: "const before = false;",
    };

    for (let i = 0; i < 10; i += 1) {
      observeToolCycle(guard, `tc-before-edit-${String(i)}`, input, output);
    }
    observeToolCycle(
      guard,
      "tc-edit",
      editInput,
      { content: [{ type: "text", text: "edited" }] },
      "edit",
    );
    for (let i = 0; i < 19; i += 1) {
      observeToolCycle(guard, `tc-after-edit-${String(i)}`, input, output);
      expect(guard.error).toBeNull();
    }
    observeToolCycle(guard, "tc-after-edit-final", input, output);

    expect(guard.error?.code).toBe("no_progress_loop");
    guard.dispose();
  });

  test("ACP titles and kinds identify Devin file edits and commands", () => {
    expect(toolMayChangeFiles("Edited /repo/packages/src/index.ts", null, "edit")).toBe(true);
    expect(toolMayChangeFiles(null, null, "delete")).toBe(true);
    expect(toolMayChangeFiles(null, null, "move")).toBe(true);
    expect(toolMayChangeFiles("Wrote /repo/packages/src/index.ts", null)).toBe(true);
    expect(toolMayChangeFiles("Ran git commit -m update", null, "execute")).toBe(true);
    expect(toolMayChangeFiles("Read /repo/packages/src/index.ts", null, "read")).toBe(false);
    expect(toolMayChangeFiles("Ran rm -rf build", null, "read")).toBe(false);
    expect(toolMayChangeFiles("bash", { command: "rm -rf build" }, "search")).toBe(false);
    expect(toolMayChangeFiles("Ran rm -rf build", null, "execute")).toBe(true);
  });

  test("read and search kinds prevent misleading ACP titles from resetting repeats", () => {
    // Kills the mutation that accepts a write-like title regardless of ACP kind.
    for (const kind of ["read", "search"]) {
      const { guard } = makeGuard();
      for (let i = 0; i < 20; i += 1) {
        observeToolCycle(guard, `${kind}-${String(i)}`, null, "same", "Created report", kind);
      }
      expect(guard.error?.code).toBe("no_progress_loop");
      guard.dispose();
    }
    expect(toolMayChangeFiles("Created report", null)).toBe(true);
  });

  test("Devin command titles alone do not identify deliberate waits", () => {
    // Kills the mutation that includes the Ran title in wait command candidates.
    expect(classifyToolWait("Ran sleep", null, 0, "execute")).toBeNull();
    expect(classifyToolWait("Ran sleep 30", null, 0, "execute")).toBeNull();
    expect(classifyToolWait("Ran sleep", { command: "sleep 30" }, 0, "execute")).toBe(
      "command_wait",
    );
  });

  test("a Devin ACP edit resets the repeated read-only command arm", () => {
    const { guard } = makeGuard();
    const input = { command: "bun test x 2>&1 | tail -5" };
    const output = { content: [{ type: "text", text: "1 pass" }] };

    for (let i = 0; i < 10; i += 1) {
      observeToolCycle(guard, `tc-before-devin-edit-${String(i)}`, input, output);
    }
    observeToolCycle(
      guard,
      "tc-devin-edit",
      null,
      { content: [{ type: "text", text: "edited" }] },
      "Edited packages/src/index.ts",
      "edit",
    );
    for (let i = 0; i < 19; i += 1) {
      observeToolCycle(guard, `tc-after-devin-edit-${String(i)}`, input, output);
      expect(guard.error).toBeNull();
    }
    observeToolCycle(guard, "tc-after-devin-edit-final", input, output);

    expect(guard.error?.code).toBe("no_progress_loop");
    guard.dispose();
  });

  test("rising usage does not refresh progress after tool activity in the same attempt", () => {
    const { guard, advanceMs } = makeTimedGuard({
      no_progress_loop: { consecutive_identical_replies: 100, window_ms: 10 * 60_000 },
    });
    const input = { command: "grep -n needle packages/src/index.ts" };
    const output = { content: [{ type: "text", text: "7:const needle = true;" }] };
    let used = 10_000;

    observeToolCycle(guard, "tc-usage-first", input, output);
    guard.observe(usageUpdate(used));
    for (let i = 0; i < 5; i += 1) {
      advanceMs(2 * 60_000);
      observeToolCycle(guard, `tc-usage-repeat-${String(i)}`, input, output);
      used += 500;
      guard.observe(usageUpdate(used));
      expect(guard.error).toBeNull();
    }
    advanceMs(1_000);
    guard.observe({ kind: "agent_heartbeat" });

    expect(guard.error?.code).toBe("no_progress_loop");
    expect(guard.error?.message).toContain("no progress signal");
    guard.dispose();
  });

  test("resetProgress preserves cumulative failure and token bounds across retry attempts", () => {
    const identical = makeGuard({
      max_tokens: 1_000,
      tool_failure_loop: { consecutive_identical: 2, window_failures: 100, window_ms: 600_000 },
    });
    const failureOutput = { error: { code: -32099 } };
    identical.guard.observe(failedTool("tc-i1", "terminal/create", failureOutput));
    identical.guard.resetProgress();
    identical.guard.observe(failedTool("tc-i2", "terminal/create", failureOutput));
    expect(identical.guard.error?.code).toBe("tool_failure_loop");
    identical.guard.dispose();

    const windowed = makeGuard({
      max_tokens: 1_000,
      tool_failure_loop: { consecutive_identical: 100, window_failures: 2, window_ms: 600_000 },
    });
    windowed.guard.observe(failedTool("tc-w1", "a", "x"));
    windowed.guard.observe(failedTool("tc-w2", "b", "xx"));
    windowed.guard.resetProgress();
    windowed.guard.observe(failedTool("tc-w3", "c", "xxx"));
    expect(windowed.guard.error?.code).toBe("tool_failure_loop");
    windowed.guard.dispose();

    const tokens = makeGuard({ max_tokens: 100 });
    tokens.guard.observe(usageUpdate(60));
    tokens.guard.resetProgress();
    tokens.guard.observe(usageUpdate(40));
    expect(tokens.guard.error?.code).toBe("max_tokens_exceeded");
    tokens.guard.dispose();
  });

  test("assistant content signatures use LRU eviction rather than FIFO eviction", () => {
    const primeSignatures = (guard: ReturnType<typeof createDispatchGuard>): void => {
      for (let i = 0; i < 64; i += 1) {
        guard.observe(messageChunk(`old-${String(i)}`));
        guard.endTurn();
      }
      guard.observe(messageChunk("old-0"));
      guard.endTurn();
      for (let i = 0; i < 63; i += 1) {
        guard.observe(messageChunk(`new-${String(i)}`));
        guard.endTurn();
      }
    };
    const bounds = {
      no_progress_loop: { consecutive_identical_replies: 100, window_ms: 1_000 },
    } satisfies Parameters<typeof createDispatchGuard>[1];

    const retained = makeTimedGuard(bounds);
    primeSignatures(retained.guard);
    retained.advanceMs(900);
    retained.guard.observe(messageChunk("old-0"));
    retained.guard.endTurn();
    retained.advanceMs(200);
    retained.guard.observe({ kind: "agent_heartbeat" });
    expect(retained.guard.error?.code).toBe("no_progress_loop");
    retained.guard.dispose();

    const evicted = makeTimedGuard(bounds);
    primeSignatures(evicted.guard);
    evicted.advanceMs(900);
    evicted.guard.observe(messageChunk("old-63"));
    evicted.guard.endTurn();
    evicted.advanceMs(200);
    evicted.guard.observe({ kind: "agent_heartbeat" });
    expect(evicted.guard.error).toBeNull();
    evicted.guard.dispose();
  });

  test("completed tool signatures use LRU eviction rather than FIFO eviction", () => {
    const tracker = new CompletedToolSignatureTracker(60_000, 20);
    for (let i = 0; i < 256; i += 1) tracker.observe(`sig-${String(i)}`, false, 0);
    expect(tracker.observe("sig-0", false, 1).unseen).toBe(false);
    for (let i = 0; i < 255; i += 1) tracker.observe(`new-${String(i)}`, false, 2);

    expect(tracker.observe("sig-0", false, 3).unseen).toBe(false);
    expect(tracker.observe("sig-1", false, 4).unseen).toBe(true);
  });

  test("the assistant signature input is capped while streaming one long reply", () => {
    const chunks = ["a".repeat(50_000), "b".repeat(50_000), "c".repeat(50_000)];
    const retainedBuffer = dispatchGuardTestHooks.assistantBufferTextFromChunks(chunks);

    expect(retainedBuffer.length).toBeLessThanOrEqual(
      dispatchGuardTestHooks.maxAssistantBufferChars,
    );

    const { guard } = makeGuard();
    for (const chunk of chunks) guard.observe(messageChunk(chunk));
    guard.endTurn();
    expect(guard.error).toBeNull();
    guard.dispose();
  });

  test("long replies differing only past the cap hash as identical by design", () => {
    const prefix = "p".repeat(128_000);
    const suffix = "s".repeat(64_000);
    const firstChunks = [prefix, "a".repeat(32_000), suffix];
    const secondChunks = [prefix, "b".repeat(32_000), suffix];

    const firstInput = dispatchGuardTestHooks.assistantBufferTextFromChunks(firstChunks);
    const secondInput = dispatchGuardTestHooks.assistantBufferTextFromChunks(secondChunks);
    const changedSuffixInput = dispatchGuardTestHooks.assistantBufferTextFromChunks([
      prefix,
      "a".repeat(32_000),
      "x".repeat(64_000),
    ]);
    expect(firstInput).toBe(secondInput);
    expect(firstInput).not.toBe(changedSuffixInput);

    const { guard } = makeGuard({
      no_progress_loop: { consecutive_identical_replies: 2, window_ms: 1_200_000 },
    });
    for (const chunk of firstChunks) guard.observe(messageChunk(chunk));
    guard.observe(usageUpdate(1_000));
    expect(guard.error).toBeNull();
    for (const chunk of secondChunks) guard.observe(messageChunk(chunk));
    guard.observe(usageUpdate(2_000));

    expect(guard.error?.code).toBe("no_progress_loop");
    expect(guard.error?.message).toContain("consecutive identical model replies");
    guard.dispose();
  });

  test("a 177-token reply streamed as token deltas trips when repeated at the default N", () => {
    const { guard } = makeGuard();
    const tokens = Array.from({ length: 177 }, () => "loop");
    let used = 1_000;

    const emitReply = (): void => {
      for (const [index, token] of tokens.entries()) {
        guard.observe(messageChunk(index === tokens.length - 1 ? token : `${token} `));
      }
      used += 441;
      guard.observe(usageUpdate(used));
    };

    for (let i = 0; i < 19; i += 1) {
      emitReply();
      expect(guard.error).toBeNull();
    }
    emitReply();

    expect(guard.error?.code).toBe("no_progress_loop");
    expect(guard.signal.aborted).toBe(true);
    guard.dispose();
  });

  test("a reply with more than 64 distinct deltas cannot dodge detection through eviction", () => {
    const { guard } = makeGuard();
    const deltas = Array.from({ length: 70 }, (_, i) => `word${String(i)} `);
    let used = 1_000;

    const emitReply = (): void => {
      for (const delta of deltas) guard.observe(messageChunk(delta));
      used += 441;
      guard.observe(usageUpdate(used));
    };

    for (let i = 0; i < 19; i += 1) {
      emitReply();
      expect(guard.error).toBeNull();
    }
    emitReply();

    expect(guard.error?.code).toBe("no_progress_loop");
    guard.dispose();
  });
});
