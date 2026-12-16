import { appendFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";

import { Database } from "bun:sqlite";

import { openWorkQueue } from "@src/commands/chain-queue.js";

// Spawned by the concurrency tests: usage queue-drain-child.ts DIR LOG CAP
// GATE SIGNAL HOLD OUTSIDE PROBE. The parent releases this child through the
// GATE fifo, reads one SIGNAL line per started job and releases each held run
// through the HOLD fifo, so no timer ever orders the overlap. With PROBE on,
// the busy probe reports the group's running rows plus OUTSIDE external
// in-flight, the count shape the production probe returns.
const [dir, log, capText, gatePath, signalPath, holdPath, outsideText, probeText] =
  process.argv.slice(2);
if (!dir || !log || !capText || !gatePath || !signalPath || !holdPath || !probeText)
  throw new Error("usage: queue-drain-child.ts DIR LOG CAP GATE SIGNAL HOLD OUTSIDE PROBE");
const cap = Number(capText);
const outside = Number(outsideText ?? "0");
const probeOn = probeText === "1";
const agent = "included-first-reviewer-acp";
const lane = (): string => {
  const seat = agent.split("-")[1];
  if (seat === undefined) throw new Error("agent has no seat");
  return seat;
};
const q = openWorkQueue(dir);

const count = (state: string): boolean => {
  const db = new Database(join(dir, "scoped-work", "jobs.sqlite"), { readonly: true });
  try {
    return (
      db
        .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM jobs WHERE state=?")
        .get(state)?.n ?? 0
    ) > 0;
  } finally {
    db.close();
  }
};
const busy = (): Promise<Map<string, number>> => {
  const db = new Database(join(dir, "scoped-work", "jobs.sqlite"), { readonly: true });
  try {
    const n =
      db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM jobs WHERE state='running'").get()
        ?.n ?? 0;
    return Promise.resolve(new Map([[lane(), n + outside]]));
  } finally {
    db.close();
  }
};

const gate = await open(gatePath, "r");
await gate.read(Buffer.alloc(8), 0, 8);
await gate.close();
const signal = await open(signalPath, "w");
const run = async (): Promise<object> => {
  appendFileSync(log, "start\n");
  await signal.write(Buffer.from("start\n"));
  const hold = await open(holdPath, "r");
  try {
    await hold.read(Buffer.alloc(8), 0, 8);
  } finally {
    await hold.close();
  }
  appendFileSync(log, "end\n");
  return { ok: true };
};
for (;;) {
  const result = await q.drain(
    lane,
    () => Promise.resolve(new Set([agent])),
    run,
    undefined,
    undefined,
    probeOn ? busy : undefined,
    (): number => cap,
  );
  if (result.some((r) => r.state === "completed")) continue;
  // A claimless drain with no holder left means external in-flight fills the
  // group for good: stop instead of spinning on a slot that cannot open.
  if (!count("pending") || !count("running")) break;
}
q.close();
await signal.close();