import { DispatchEventSchema } from "@penumbra/api-contract";
import { getRoleMemoryBudgetEnv, type RoleMemoryBudgetEnv } from "@penumbra/config";
import {
  evaluateRoleMemoryBudget,
  evaluateSettledGrowth,
  type ProcessMemorySample,
  sampleProcessMemory,
} from "@penumbra/core";

import { makeTempDaemon, type TempDaemon } from "../test/helpers.js";

export function evaluateDaemonSoak(
  baseline: ProcessMemorySample,
  settled: ProcessMemorySample,
  limits: RoleMemoryBudgetEnv,
): {
  budget: ReturnType<typeof evaluateRoleMemoryBudget>;
  growth: ReturnType<typeof evaluateSettledGrowth>;
  exitCode: number;
} {
  const budget = evaluateRoleMemoryBudget("daemon", settled, limits.daemon);
  const growth = evaluateSettledGrowth(baseline, settled, limits.settledGrowthMiB);
  let exitCode = 0;
  if (budget.status === "unknown" || growth.status === "unknown") exitCode = 2;
  if (budget.status === "over" || growth.status === "regressed") exitCode = 1;
  return { budget, growth, exitCode };
}

async function readEvents(
  reader: Pick<ReadableStreamDefaultReader<Uint8Array>, "read">,
  id: string,
  kinds: string[],
): Promise<number> {
  let delivered = 0;
  let buffer = "";
  const decoder = new TextDecoder();
  while (delivered < kinds.length) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error("stream ended before terminal delivery");
    buffer += decoder.decode(chunk.value, { stream: true });
    const frames = buffer.split("\n\n");
    buffer = frames.pop() ?? "";
    for (const frame of frames) {
      const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
      if (dataLine === undefined) continue;
      const event = DispatchEventSchema.parse(JSON.parse(dataLine.slice("data: ".length)));
      if (event.handoff_id !== id || event.kind !== kinds[delivered])
        throw new Error("unexpected stream identity or order");
      delivered++;
    }
  }
  return delivered;
}

async function stream(daemon: TempDaemon, id: string, cancel: boolean): Promise<number> {
  const headers = { authorization: "Bearer " + daemon.token, "content-type": "application/json" };
  const signal = AbortSignal.timeout(5_000);
  const response = await fetch(daemon.url + "/dispatch/events/stream?handoff_id=" + id, {
    headers,
    signal,
  });
  if (!response.ok || !response.body) throw new Error("stream subscription failed");
  const reader = response.body.getReader();
  try {
    if (cancel) return 0;
    const kinds = ["dispatch.start", "dispatch.end"];
    const events = kinds.map((kind) => ({
      handoff_id: id,
      worker_id: "fixture",
      source: "worker",
      kind,
      ts: new Date().toISOString(),
      meta: { status: "ok" },
    }));
    const posted = await fetch(daemon.url + "/dispatch/events", {
      method: "POST",
      headers,
      signal,
      body: JSON.stringify({ events }),
    });
    if (!posted.ok || ((await posted.json()) as { recorded: number }).recorded !== kinds.length)
      throw new Error("batch persistence failed");

    return await readEvents(reader, id, kinds);
  } finally {
    await reader.cancel();
  }
}

export async function runStreamBatch(
  daemon: TempDaemon,
  batch: number,
): Promise<{ cancelled: number; delivered: number }> {
  const results = await Promise.allSettled(
    Array.from({ length: 5 }, (_, i) =>
      stream(daemon, "soak-" + String(batch) + "-" + String(i), i === 0),
    ),
  );
  const counts = results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
  // Socket shutdown notifies the server asynchronously.
  const deadline = performance.now() + 2_000;
  while (daemon.services.dispatchEvents.subscriberCount > 0) {
    if (performance.now() >= deadline) throw new Error("stream subscribers did not drain");
    await Bun.sleep(5);
  }
  return {
    cancelled: counts.filter((count) => count === 0).length,
    delivered: counts.reduce((sum, count) => sum + count, 0),
  };
}

async function main(): Promise<void> {
  const daemon = makeTempDaemon({ routesOnly: true });
  try {
    for (let i = 0; i < 10; i++) await runStreamBatch(daemon, i);
    await Bun.sleep(1000);
    const baseline = sampleProcessMemory();
    let delivered = 0;
    let cancelled = 0;
    for (let i = 10; i < 210; i++) {
      const batch = await runStreamBatch(daemon, i);
      delivered += batch.delivered;
      cancelled += batch.cancelled;
    }
    await Bun.sleep(1000);
    const settled = sampleProcessMemory();
    const verdict = evaluateDaemonSoak(baseline, settled, getRoleMemoryBudgetEnv());
    process.stdout.write(
      JSON.stringify({ baseline, settled, delivered, cancelled, ...verdict }) + "\n",
    );
    process.exitCode = verdict.exitCode;
  } finally {
    daemon.stop();
  }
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
