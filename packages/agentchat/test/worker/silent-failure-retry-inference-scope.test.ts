import { ChainStartRequestSchema } from "@penumbra/core";
import { describe, expect, test } from "bun:test";

import {
  buildRetryRoutingMaps,
  buildSilentRetryPayload,
  selectRetryAgent,
} from "@src/worker/silent-failure-retry.js";

const seats = [
  { name: "failed-local", adapter: "stdio-acp", api_provider: "local" },
  {
    name: "cloud-top",
    adapter: "stdio-acp",
    pricing_mode: "subscription",
    subscription_provider: "anthropic",
  },
  { name: "paid-second", adapter: "stdio-acp", api_provider: "openai" },
  { name: "local-spare", adapter: "stdio-acp", api_provider: "local" },
];

// The non-local seats rank first, so a retry that ignored the scope picks one.
const ranked = [
  { agent_name: "cloud-top", score: 0.9 },
  { agent_name: "paid-second", score: 0.8 },
  { agent_name: "local-spare", score: 0.4 },
];

function select(
  inferenceScope: "local_only" | "unrestricted" | null | undefined,
  candidates = ranked,
): string | null {
  return selectRetryAgent({
    candidates,
    failedAgent: "failed-local",
    ...buildRetryRoutingMaps(seats),
    activeBiases: [],
    inferenceScope,
  });
}

describe("silent-failure retry inference scope", () => {
  test("a silent-failure retry of a local_only chain never selects a non-local seat", () => {
    expect(select("local_only")).toBe("local-spare");
  });

  test("a local_only retry with no local alternate selects nothing", () => {
    expect(select("local_only", ranked.slice(0, 2))).toBeNull();
  });

  test("an absent or unrestricted scope keeps today's pick", () => {
    expect(select(undefined)).toBe("cloud-top");
    expect(select(null)).toBe("cloud-top");
    expect(select("unrestricted")).toBe("cloud-top");
  });

  test("the routing maps mark exactly the local seats", () => {
    expect([...buildRetryRoutingMaps(seats).localSeats].toSorted()).toEqual([
      "failed-local",
      "local-spare",
    ]);
  });

  test("the retry start carries the local_only scope to the daemon", () => {
    const payload = buildSilentRetryPayload({
      failed_handoff_id: "h-1",
      failed_to_agent: "failed-local",
      conversation_id: "c-1",
      project_id: "p",
      task_type: "implement_small",
      message: "do it",
      next_agent: "local-spare",
      inference_scope: "local_only",
    });
    expect(payload.inference_scope).toBe("local_only");
    expect(ChainStartRequestSchema.parse(payload).inference_scope).toBe("local_only");
    const plain = buildSilentRetryPayload({
      failed_handoff_id: "h-1",
      failed_to_agent: "failed-local",
      conversation_id: "c-1",
      project_id: "p",
      task_type: "implement_small",
      message: "do it",
      next_agent: "cloud-top",
    });
    expect("inference_scope" in plain).toBe(false);
  });
});
