import { afterEach, beforeEach, expect, mock, test } from "bun:test";

import { createStdioAcpAdapter, registerAdapter } from "@src/adapters/registry.js";
import { dispatchHandoff } from "@src/cli/dispatch-handoff.js";
import type { AgentChatConfig } from "@src/config/types.js";
import type { DispatchInput } from "@src/sdk/adapter.js";

const seenInputs: DispatchInput[] = [];

// The adapter registry is process-wide: install the stdio-acp capture for this
// file's tests and restore the built-in factory afterwards so no later file
// is affected.
beforeEach(() => {
  registerAdapter("stdio-acp", () => ({
    kind: "stdio-acp",
    dispatch(input: DispatchInput): Promise<{ text: string }> {
      seenInputs.push(input);
      return Promise.resolve({ text: "done" });
    },
  }));
});
afterEach(() => {
  registerAdapter("stdio-acp", (o) => createStdioAcpAdapter(o));
  seenInputs.length = 0;
});

const config: AgentChatConfig = {
  agents: [
    { name: "planner-seat", adapter: "mock-unused", options: {}, roles: [] },
    {
      name: "agentic-hop",
      adapter: "stdio-acp",
      // Satisfies the settle-before-kill rule runChatTurn re-checks at dispatch.
      options: { binary: "/usr/bin/env", args: ["-i", "/bin/true"], requestTimeoutMs: 85_000 },
      max_wall_clock_ms: 1_500_000,
      roles: [],
      read_policy: "deny_sensitive",
    },
    { name: "plain-hop", adapter: "stdio-acp", options: {}, roles: [] },
  ],
  default_roles: {},
};

type Handoff = Parameters<typeof dispatchHandoff>[0]["handoff"];

function hopHandoff(to_agent: string): Handoff {
  return {
    handoff_id: "h-hop",
    from_agent: "planner-seat",
    to_agent,
    message: "go",
    project_id: null,
  };
}

async function dispatchHop(
  to_agent: string,
  daemonRequiredReadPolicy?: "deny_sensitive",
): Promise<{
  result: Awaited<ReturnType<typeof dispatchHandoff>>;
  observeCount: () => number;
  delayCount: () => number;
  markFailed: ReturnType<typeof mock>;
}> {
  let observeCount = 0;
  let delayCount = 0;
  const markFailed = mock().mockResolvedValue({ handoff_id: "h-hop", status: "failed" });
  const result = await dispatchHandoff({
    handoff: hopHandoff(to_agent),
    config,
    conversation: { id: "c-hop", project_id: null },
    transcript: [],
    transcriptBudget: 1000,
    hopsSoFar: 1,
    maxHops: 5,
    trustMode: "config",
    observe: (event): Promise<{ event_id: string }> => {
      observeCount++;
      void event;
      return Promise.resolve({ event_id: `e-${String(observeCount)}` });
    },
    createHandoff: mock(),
    approve: mock(),
    markFailed,
    delay: (ms): Promise<void> => {
      delayCount++;
      void ms;
      return Promise.resolve();
    },
    ...(daemonRequiredReadPolicy !== undefined ? { daemonRequiredReadPolicy } : {}),
  });
  return { result, observeCount: () => observeCount, delayCount: () => delayCount, markFailed };
}

test("a redirected hop drives deny_sensitive_reads from the hop seat's config, not a hand-built input", async () => {
  // to_agent differs from the chain's initial agent: the hop seat's config
  // entry must be what drives the dispatch input.
  const { result } = await dispatchHop("agentic-hop");

  expect(result.terminatedReason).toBe("no_mention");
  expect(result.agent).toBe("agentic-hop");
  expect(seenInputs).toHaveLength(1);
  expect(seenInputs[0]?.deny_sensitive_reads).toBe(true);
});

test("a hop to a seat without read_policy leaves deny_sensitive_reads off", async () => {
  const { result } = await dispatchHop("plain-hop");

  expect(result.terminatedReason).toBe("no_mention");
  expect(seenInputs).toHaveLength(1);
  expect(seenInputs[0]?.deny_sensitive_reads).toBeUndefined();
});

test("a daemon-required read policy the local seat does not declare fails the dispatch closed without a prompt", async () => {
  const { result, observeCount, delayCount, markFailed } = await dispatchHop(
    "plain-hop",
    "deny_sensitive",
  );

  expect(result.terminatedReason).toBe("error");
  expect(result.adapterError?.message).toContain("daemon_read_policy_mismatch");
  // Fail closed: the row is failed once, no retry backoff ran, and no prompt
  // was observed before the refusal.
  expect(markFailed).toHaveBeenCalledTimes(1);
  expect(delayCount()).toBe(0);
  expect(observeCount()).toBe(0);
});
