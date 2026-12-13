import { getRoleMemoryBudgetEnv } from "@penumbra/config";
import { type ProcessMemorySample, sampleProcessMemory } from "@penumbra/core";
import { expect, test } from "bun:test";

import { evaluateWorkerSoak, runWorkerQueueFixture } from "./worker-event-soak.js";

const limits = getRoleMemoryBudgetEnv({});
function sample(heap: number): ProcessMemorySample {
  return sampleProcessMemory({
    memoryUsage: () => ({ rss: 160 * 1024 * 1024, heapUsed: heap * 1024 * 1024 }),
    uptime: () => 10,
  });
}

test("worker heap growth trips the resource gate below the absolute limit", () => {
  expect(evaluateWorkerSoak(sample(10), sample(75), limits)).toMatchObject({
    budget: { status: "within" },
    growth: { status: "regressed", outcomeClass: "resource" },
    exitCode: 1,
  });
  expect(evaluateWorkerSoak(sample(10), sample(74), limits).exitCode).toBe(0);
});

test("an unknown baseline cannot certify bounded growth", () => {
  const missing = { ...sample(10), heapUsedBytes: null };
  expect(evaluateWorkerSoak(missing, sample(10), limits).exitCode).toBe(2);
  expect(evaluateWorkerSoak(missing, sample(193), limits).exitCode).toBe(1);
  expect(evaluateWorkerSoak(missing, sample(10), { ...limits, settledGrowthMiB: 0 }).exitCode).toBe(
    0,
  );
});

test("six rounds deliver every event once despite two failed sends", async () => {
  expect(await runWorkerQueueFixture(6)).toEqual({ delivered: 1800, retries: 2 });
});
