import { getRoleMemoryBudgetEnv, type RoleMemoryBudgetEnv } from "@penumbra/config";
import {
  evaluateRoleMemoryBudget,
  evaluateSettledGrowth,
  type ProcessMemorySample,
  sampleProcessMemory,
} from "@penumbra/core";

import { DispatchEventQueue } from "../src/worker/event-queue.js";

export function evaluateWorkerSoak(
  baseline: ProcessMemorySample,
  settled: ProcessMemorySample,
  limits: RoleMemoryBudgetEnv,
): {
  budget: ReturnType<typeof evaluateRoleMemoryBudget>;
  growth: ReturnType<typeof evaluateSettledGrowth>;
  exitCode: number;
} {
  const budget = evaluateRoleMemoryBudget("worker", settled, limits.worker);
  const growth = evaluateSettledGrowth(baseline, settled, limits.settledGrowthMiB);
  let exitCode = 0;
  if (budget.status === "unknown" || growth.status === "unknown") exitCode = 2;
  if (budget.status === "over" || growth.status === "regressed") exitCode = 1;
  return { budget, growth, exitCode };
}

export async function runWorkerQueueFixture(
  rounds: number,
): Promise<{ delivered: number; retries: number }> {
  let delivered = 0;
  let rejectNext = false;
  const queue = new DispatchEventQueue({
    // Manual flushes keep the injected failure and its retry in the same round.
    flushIntervalMs: 60_000,
    send: (events): Promise<void> => {
      if (rejectNext) {
        rejectNext = false;
        return Promise.reject(new Error("fixture transport unavailable"));
      }
      for (const event of events) {
        if (
          event.handoff_id !== String(Math.floor(delivered / 3)) ||
          event.meta?.sequence !== delivered
        )
          throw new Error("event sequence changed");
        delivered++;
      }
      return Promise.resolve();
    },
  });
  try {
    for (let i = 0; i < rounds; i++) {
      rejectNext = i % 5 === 0;
      const status = ["ok", "cancelled", "failed"][i % 3];
      for (let j = 0; j < 100; j++) {
        const id = i * 100 + j;
        const kinds = [
          "dispatch.start",
          status === "cancelled" ? "cancel.received" : "agent.thought",
          "dispatch.end",
        ] as const;
        for (const [offset, kind] of kinds.entries()) {
          queue.enqueue({
            handoff_id: String(id),
            source: "worker",
            kind,
            ts: "2026-12-01T00:00:00Z",
            meta: { sequence: id * 3 + offset, status },
          });
        }
      }
      await queue.flush();
      await queue.flush();
      if (
        delivered !== (i + 1) * 300 ||
        queue.droppedCount() !== 0 ||
        queue.sendFailureCount() !== Math.ceil((i + 1) / 5)
      )
        throw new Error("worker fixture failed to drain in order");
    }
  } finally {
    await queue.stop();
  }
  return { delivered, retries: queue.sendFailureCount() };
}

async function main(): Promise<void> {
  const limits = getRoleMemoryBudgetEnv();
  await runWorkerQueueFixture(10);
  await Bun.sleep(1000);
  const baseline = sampleProcessMemory();
  const fixture = await runWorkerQueueFixture(100);
  await Bun.sleep(1000);
  const settled = sampleProcessMemory();
  const verdict = evaluateWorkerSoak(baseline, settled, limits);
  process.stdout.write(JSON.stringify({ baseline, settled, fixture, ...verdict }) + "\n");
  process.exitCode = verdict.exitCode;
}

if (import.meta.main) {
  await main().catch((err: unknown) => {
    process.stderr.write(
      JSON.stringify({
        error: err instanceof Error ? err.message : String(err),
        outcome: "infrastructure",
      }) + "\n",
    );
    process.exitCode = 2;
  });
}
