import { afterEach, expect, test } from "bun:test";

import { createStdioAcpAdapter, registerAdapter } from "@src/adapters/registry.js";
import { runChatTurn } from "@src/cli/loop.js";
import type { AgentChatConfig } from "@src/config/types.js";
import type { DispatchInput } from "@src/sdk/adapter.js";
import { DaemonReadPolicyMismatchError } from "@src/worker/dispatch-profile-gate.js";

let eventCounter = 0;
const countingObserve = (): {
  observe: (e: unknown) => Promise<{ event_id: string }>;
  calls: () => number;
} => {
  let calls = 0;
  return {
    observe: (_event: unknown): Promise<{ event_id: string }> => {
      calls++;
      eventCounter++;
      return Promise.resolve({ event_id: `evt-${String(eventCounter)}` });
    },
    calls: (): number => calls,
  };
};

// The registry is process-wide: restore the built-in stdio-acp factory after
// every test so a later file that builds the real adapter is unaffected.
afterEach(() => {
  registerAdapter("stdio-acp", (o) => createStdioAcpAdapter(o));
});

function captureAdapter(
  kind: string,
  seen: DispatchInput[],
): { input: () => DispatchInput | undefined } {
  registerAdapter(kind, () => ({
    kind,
    dispatch(input: DispatchInput): Promise<{ text: string }> {
      seen.push(input);
      return Promise.resolve({ text: "ok" });
    },
  }));
  return {
    input: (): DispatchInput | undefined => seen.at(-1),
  };
}

test("runChatTurn refuses when the daemon requires deny_sensitive and the local seat does not declare it", async () => {
  const seen: DispatchInput[] = [];
  captureAdapter("mock-rp-refusal", seen);
  const config: AgentChatConfig = {
    agents: [{ name: "plain-seat", adapter: "mock-rp-refusal", options: {}, roles: [] }],
    default_roles: {},
  };
  const observe = countingObserve();

  let caught: unknown;
  try {
    await runChatTurn({
      config,
      initialAgent: "plain-seat",
      userMessage: "hello",
      conversation: { id: "c-rp-1", project_id: null },
      observe: observe.observe,
      daemon_required_read_policy: "deny_sensitive",
    });
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(DaemonReadPolicyMismatchError);

  // Fail closed with no prompt sent: nothing observed, nothing dispatched.
  expect(observe.calls()).toBe(0);
  expect(seen).toHaveLength(0);
});

test("runChatTurn forces deny_sensitive_reads on when the daemon requires it and the seat declares it", async () => {
  const seen: DispatchInput[] = [];
  captureAdapter("stdio-acp", seen);
  const config: AgentChatConfig = {
    agents: [
      {
        name: "sensitive-seat",
        adapter: "stdio-acp",
        options: {},
        roles: [],
        read_policy: "deny_sensitive",
      },
    ],
    default_roles: {},
  };
  const observe = countingObserve();

  const result = await runChatTurn({
    config,
    initialAgent: "sensitive-seat",
    userMessage: "hello",
    conversation: { id: "c-rp-2", project_id: null },
    observe: observe.observe,
    daemon_required_read_policy: "deny_sensitive",
  });

  expect(result.error).toBeUndefined();
  expect(seen.at(-1)?.deny_sensitive_reads).toBe(true);
});

test("runChatTurn drives deny_sensitive_reads from the seat config without a daemon requirement", async () => {
  const seen: DispatchInput[] = [];
  captureAdapter("stdio-acp", seen);
  const config: AgentChatConfig = {
    agents: [
      {
        name: "sensitive-seat",
        adapter: "stdio-acp",
        options: {},
        roles: [],
        read_policy: "deny_sensitive",
      },
      { name: "plain-seat", adapter: "stdio-acp", options: {}, roles: [] },
    ],
    default_roles: {},
  };
  const observe = countingObserve();

  await runChatTurn({
    config,
    initialAgent: "sensitive-seat",
    userMessage: "hello",
    conversation: { id: "c-rp-3", project_id: null },
    observe: observe.observe,
  });
  expect(seen.at(-1)?.deny_sensitive_reads).toBe(true);

  await runChatTurn({
    config,
    initialAgent: "plain-seat",
    userMessage: "hello",
    conversation: { id: "c-rp-4", project_id: null },
    observe: observe.observe,
  });
  expect(seen.at(-1)?.deny_sensitive_reads).toBeUndefined();
});

test("runChatTurn without a daemon requirement runs a seat that does not declare read_policy", async () => {
  const seen: DispatchInput[] = [];
  captureAdapter("mock-rp-plain", seen);
  const config: AgentChatConfig = {
    agents: [{ name: "plain-seat", adapter: "mock-rp-plain", options: {}, roles: [] }],
    default_roles: {},
  };
  const observe = countingObserve();

  const result = await runChatTurn({
    config,
    initialAgent: "plain-seat",
    userMessage: "hello",
    conversation: { id: "c-rp-5", project_id: null },
    observe: observe.observe,
  });

  expect(result.error).toBeUndefined();
  expect(seen.at(-1)?.deny_sensitive_reads).toBeUndefined();
});
