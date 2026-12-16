import { appendFileSync } from "node:fs";

import { openWorkQueue } from "@src/commands/chain-queue.js";

// Spawned by the concurrency test: drains the shared queue file until it holds
// no pending work and appends one start/end event per run to the shared log,
// so the parent can bound the global concurrent count from the event order.
const [dir, log] = process.argv.slice(2);
if (!dir || !log) throw new Error("usage: queue-drain-child.ts DIR LOG");
const agent = "included-first-reviewer-acp";
const cap3 = (): number => 3;
const lane = (j: { agent: string }): string => {
  const seat = j.agent.split("-")[1];
  if (seat === undefined) throw new Error("agent has no seat");
  return seat;
};
const q = openWorkQueue(dir);
for (;;) {
  const result = await q.drain(
    lane,
    () => Promise.resolve(new Set([agent])),
    () => {
      appendFileSync(log, "start\n");
      return new Promise((resolve) => {
        // Stand-in work: long enough for the sibling processes to overlap.
        setTimeout(() => {
          appendFileSync(log, "end\n");
          resolve({ ok: true });
        }, 25);
      });
    },
    undefined,
    undefined,
    undefined,
    cap3,
  );
  if (result.length === 0) break;
  if (!result.some((r) => r.state === "completed")) {
    // Every slot is held elsewhere; give the holders time to finish.
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
q.close();
