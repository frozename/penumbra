import { loadSqliteVec, migrate } from "@penumbra/core";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openWorkQueue } from "@src/commands/chain-queue.js";
import { busyPools, daemonProbe, poolGuard, poolIdle } from "@src/commands/pool-busy.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  /* already loaded */
}

const seats = [
  { name: "included-anthropic-executor-acp", capacity_group: { id: "anthropic" } },
  { name: "included-anthropic-reviewer-acp", capacity_group: { id: "anthropic" } },
  { name: "included-openai-reviewer-acp", capacity_group: { id: "openai" } },
  { name: "ungrouped-acp" },
];
const wideSeats = [
  {
    name: "included-anthropic-executor-acp",
    capacity_group: { id: "anthropic", max_in_flight: 2 },
  },
  {
    name: "included-anthropic-reviewer-acp",
    capacity_group: { id: "anthropic", max_in_flight: 2 },
  },
  { name: "included-openai-reviewer-acp", capacity_group: { id: "openai" } },
  { name: "ungrouped-acp" },
];
const wideLoadSeats = (): typeof wideSeats => wideSeats;
const executor = "included-anthropic-executor-acp";
const peer = "included-anthropic-reviewer-acp";
const reviewer = "included-openai-reviewer-acp";
const loadSeats = (): typeof seats => seats;
const on = { PENUMBRA_SCOPED_POOL_DEFER: "1" };

let root = "";
let db: Database;
let n = 0;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "penumbra-pool-busy-"));
  db = new Database(join(root, "db.sqlite"), { create: true });
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

function handoff(
  to: string,
  status: string,
  extra: { conversation?: string; redirected_to?: string; worker?: string } = {},
): string {
  const id = "h-" + String(++n);
  db.run(
    `INSERT INTO handoffs (handoff_id, ts, conversation_id, from_agent, to_agent, message, status, redirected_to, worker_id)
     VALUES (?, ?, ?, 'planner', ?, 'go', ?, ?, ?)`,
    [
      id,
      new Date(Date.now() + n).toISOString(),
      extra.conversation ?? "c-" + id,
      to,
      status,
      extra.redirected_to ?? null,
      extra.worker ?? null,
    ],
  );
  return id;
}

function workerEvent(id: string, kind: string): void {
  db.run(
    `INSERT INTO dispatch_events (handoff_id, worker_id, source, kind, ts) VALUES (?, 'W-A', 'worker', ?, ?)`,
    [id, kind, new Date().toISOString()],
  );
}

const busy = (agents: string[]): string[] => [...busyPools(agents, daemonProbe(db), seats)];

test("every live handoff status on any seat of the pool marks every pool member busy", () => {
  for (const status of ["pending", "approved", "redirected", "dispatched"]) {
    const id = handoff(peer, status);
    expect(busy([executor, reviewer])).toEqual([executor]);
    db.run("UPDATE handoffs SET status='completed' WHERE handoff_id=?", [id]);
  }
  expect(busy([executor, reviewer])).toEqual([]);
});

test("a handoff redirected onto a pool seat holds the pool", () => {
  handoff("ungrouped-acp", "dispatched", { redirected_to: peer });
  expect(busy([executor, reviewer])).toEqual([executor]);
});

test("a live handoff that is not the latest in its conversation still holds the pool", () => {
  handoff(peer, "dispatched", { conversation: "shared" });
  handoff("ungrouped-acp", "completed", { conversation: "shared" });
  expect(busy([executor])).toEqual([executor]);
});

test("a terminal handoff whose worker dispatch is still open holds the pool", () => {
  const open = handoff(peer, "failed", { worker: "W-A" });
  workerEvent(open, "dispatch.start");
  expect(busy([executor])).toEqual([executor]);
  workerEvent(open, "dispatch.end");
  expect(busy([executor])).toEqual([]);
});

test("a seat without a shared capacity group is never treated as idle", () => {
  expect(busy(["ungrouped-acp", "missing"])).toEqual(["ungrouped-acp", "missing"]);
});

test("pool deferral is opt-in so runners without the switch keep their behavior", () => {
  expect(poolGuard(root, {}, loadSeats)).toBeUndefined();
  expect(poolGuard(root, { PENUMBRA_SCOPED_POOL_DEFER: "0" }, loadSeats)).toBeUndefined();
  expect(poolGuard(root, on, loadSeats)).toBeFunction();
});

test("an enabled guard reads the daemon database without writing it", async () => {
  const guard = poolGuard(root, on, loadSeats)!;
  expect([...(await guard([executor, reviewer]))]).toEqual([]);
  handoff(peer, "redirected");
  expect([...(await guard([executor, reviewer]))]).toEqual([executor]);
});

test("an unreadable daemon database or seat config defers every pool", async () => {
  const missing = poolGuard(join(root, "nonexistent"), on, loadSeats)!;
  expect([...(await missing([executor, reviewer]))]).toEqual([executor, reviewer]);
  db.run("DROP TABLE dispatch_events");
  const broken = poolGuard(root, on, loadSeats)!;
  expect([...(await broken([executor]))]).toEqual([executor]);
  const noConfig = poolGuard(root, on, () => {
    throw new Error("no config");
  })!;
  expect([...(await noConfig([reviewer]))]).toEqual([reviewer]);
});

test("the delivery reviewer probe shares the opt-in and fails closed", async () => {
  expect(poolIdle(root, {}, loadSeats)).toBeUndefined();
  expect(await poolIdle(root, on, loadSeats)!(executor)).toBe(true);
  handoff(peer, "pending");
  expect(await poolIdle(root, on, loadSeats)!(executor)).toBe(false);
  expect(await poolIdle(join(root, "nonexistent"), on, loadSeats)!(executor)).toBe(false);
});

function claim(agent: string, state: string, instruction = "go"): void {
  const q = openWorkQueue(root);
  const id = q.submit(
    {
      agent,
      project_id: "cell",
      base: "a".repeat(40),
      files: ["lib.ts"],
      instruction,
      maxTurns: 3,
    },
    (j) => j.agent.split("-")[1]!,
  );
  q.close();
  const jobs = new Database(join(root, "scoped-work", "jobs.sqlite"));
  jobs.run("UPDATE jobs SET state=? WHERE id=?", [state, id]);
  jobs.close();
}

test("a running queue claim holds its pool before the daemon records its handoff", async () => {
  claim(peer, "pending");
  claim(reviewer, "completed");
  const guard = poolGuard(root, on, loadSeats)!;
  expect([...(await guard([executor, reviewer]))]).toEqual([]);
  claim(peer, "running");
  expect([...(await guard([executor, reviewer]))]).toEqual([executor]);
  expect(await poolIdle(root, on, loadSeats)!(executor)).toBe(false);
});

test("a group with headroom below its max_in_flight is not busy", () => {
  handoff(peer, "dispatched");
  expect([...busyPools([executor, peer], daemonProbe(db), wideSeats)]).toEqual([]);
  handoff(executor, "pending");
  expect([...busyPools([executor, peer], daemonProbe(db), wideSeats)]).toEqual([executor, peer]);
});

test("queue claims count toward the group max_in_flight, not merely any claim", async () => {
  const wide = poolGuard(root, on, wideLoadSeats)!;
  const q = openWorkQueue(root);
  const first = q.submit(
    {
      agent: peer,
      project_id: "cell",
      base: "a".repeat(40),
      files: ["lib.ts"],
      instruction: "first",
      maxTurns: 3,
    },
    (j) => j.agent.split("-")[1]!,
  );
  const second = q.submit(
    {
      agent: peer,
      project_id: "cell",
      base: "a".repeat(40),
      files: ["lib.ts"],
      instruction: "second",
      maxTurns: 3,
    },
    (j) => j.agent.split("-")[1]!,
  );
  q.close();
  const jobs = new Database(join(root, "scoped-work", "jobs.sqlite"));
  jobs.run("UPDATE jobs SET state='running' WHERE id=?", [first]);
  expect([...(await wide([executor, peer]))]).toEqual([]);
  jobs.run("UPDATE jobs SET state='running' WHERE id=?", [second]);
  jobs.close();
  expect([...(await wide([executor, peer]))]).toEqual([executor, peer]);
});
