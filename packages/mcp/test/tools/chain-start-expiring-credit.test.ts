import { ChainStartRequestSchema } from "@penumbra/core";
import { expect, mock, test } from "bun:test";

import type { DaemonClient } from "@src/daemon-client.js";
import { chainStartHandler, ChainStartInputShape } from "@src/tools/chain-start.js";

import { fakeDaemon } from "../helpers.js";

type StartChainFn = DaemonClient["startChain"];

function makeStartChain(): { daemon: DaemonClient; startChain: StartChainFn } {
  const startChain = mock<StartChainFn>(() =>
    Promise.resolve({ conversation_id: "conv-1", handoff_id: "h-1" }),
  );
  return { daemon: fakeDaemon({ startChain }), startChain };
}

test("ChainStartInputShape exposes the canonical expiring_credit field: withhold only", () => {
  const mcp = ChainStartInputShape.expiring_credit;
  const canonical = ChainStartRequestSchema.shape.expiring_credit;
  expect(mcp.parse("withhold")).toBe(canonical.parse("withhold"));
  expect(mcp.parse(undefined)).toBeUndefined();
  for (const value of ["prefer", "boost", true, null, ""]) {
    expect(mcp.safeParse(value).success).toBe(false);
    expect(canonical.safeParse(value).success).toBe(false);
  }
});

test("chain.start handler forwards expiring_credit to daemon.startChain", async () => {
  const { daemon, startChain } = makeStartChain();
  await chainStartHandler(daemon)({
    initial_agent: "executor",
    message: "implement",
    expiring_credit: "withhold",
  });
  expect(startChain).toHaveBeenCalledWith({
    initial_agent: "executor",
    message: "implement",
    expiring_credit: "withhold",
  });
});

test("chain.start handler omits an absent expiring_credit", async () => {
  const { daemon, startChain } = makeStartChain();
  await chainStartHandler(daemon)({ initial_agent: "executor", message: "implement" });
  expect(startChain).toHaveBeenCalledWith({ initial_agent: "executor", message: "implement" });
});
