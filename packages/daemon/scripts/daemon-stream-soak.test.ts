import { getRoleMemoryBudgetEnv } from "@penumbra/config";
import { type ProcessMemorySample, sampleProcessMemory } from "@penumbra/core";
import { expect, test } from "bun:test";

import { makeTempDaemon } from "../test/helpers.js";
import { evaluateDaemonSoak, runStreamBatch } from "./daemon-stream-soak.js";

const limits = getRoleMemoryBudgetEnv({});

function sample(heap: number): ProcessMemorySample {
  return sampleProcessMemory({
    memoryUsage: () => ({ rss: 500 * 1024 * 1024, heapUsed: heap * 1024 * 1024 }),
    uptime: () => 10,
  });
}

test("checks daemon limits independently of worker limits and settled growth", () => {
  expect(evaluateDaemonSoak(sample(200), sample(264), limits)).toMatchObject({
    budget: { role: "daemon", status: "within" },
    exitCode: 0,
  });
  expect(evaluateDaemonSoak(sample(200), sample(265), limits)).toMatchObject({
    growth: { status: "regressed", outcomeClass: "resource" },
    exitCode: 1,
  });
  const unknown = { ...sample(200), heapUsedBytes: null };
  expect(evaluateDaemonSoak(unknown, sample(200), limits).exitCode).toBe(2);
  expect(evaluateDaemonSoak(unknown, sample(513), limits).exitCode).toBe(1);
});

test("cancelled and completed HTTP streams release every subscriber", async () => {
  const daemon = makeTempDaemon({ routesOnly: true });
  try {
    expect(await runStreamBatch(daemon, 0)).toEqual({ cancelled: 1, delivered: 8 });
    expect(daemon.services.dispatchEvents.subscriberCount).toBe(0);
  } finally {
    daemon.stop();
  }
});
