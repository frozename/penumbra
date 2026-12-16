import { loadSqliteVec, migrate } from "@penumbra/core";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openWorkQueue } from "@src/commands/chain-queue.js";
import { daemonInFlight, poolIdle, poolProbe } from "@src/commands/pool-busy.js";

import { expectAsyncThrow } from "./_helpers.js";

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

const flat = (counts: ReadonlyMap<string, number>): Record<string, number> =>
  Object.fromEntries(counts);

test("every live handoff status on any seat of the pool holds the group at capacity", () => {
  for (const status of ["pending", "approved", "redirected", "dispatched"]) {
    const id = handoff(peer, status);
    expect(daemonInFlight(db, [executor, peer], [])).toBe(1);
    db.run("UPDATE handoffs SET status='completed' WHERE handoff_id=?", [id]);
  }
  expect(daemonInFlight(db, [executor, reviewer], [])).toBe(0);
});

test("a handoff redirected onto a pool seat holds the pool", () => {
  handoff("ungrouped-acp", "dispatched", { redirected_to: peer });
  expect(daemonInFlight(db, [executor, peer], [])).toBe(1);
});

test("a live handoff that is not the latest in its conversation still holds the pool", () => {
  handoff(peer, "dispatched", { conversation: "shared" });
  handoff("ungrouped-acp", "completed", { conversation: "shared" });
  expect(daemonInFlight(db, [executor, peer], [])).toBe(1);
});

test("a terminal handoff whose worker dispatch is still open holds the pool", () => {
  const open = handoff(peer, "failed", { worker: "W-A" });
  workerEvent(open, "dispatch.start");
  expect(daemonInFlight(db, [executor, peer], [])).toBe(1);
  workerEvent(open, "dispatch.end");
  expect(daemonInFlight(db, [executor, peer], [])).toBe(0);
});

test("handoffs owned by a running queue claim are not double-counted", () => {
  const owned = handoff(peer, "dispatched");
  handoff(executor, "pending");
  expect(daemonInFlight(db, [executor, peer], [owned])).toBe(1);
  expect(daemonInFlight(db, [executor, peer], [])).toBe(2);
  expect(daemonInFlight(db, [executor, peer], [owned, "h-unrelated"])).toBe(1);
});

test("an ungrouped agent makes the probe fail closed", async () => {
  const probe = poolProbe(root, on, loadSeats)!;
  await expectAsyncThrow(probe(["ungrouped-acp", "missing"]), /./);
});

test("pool deferral is opt-in so runners without the switch keep their behavior", () => {
  expect(poolProbe(root, {}, loadSeats)).toBeUndefined();
  expect(poolProbe(root, { PENUMBRA_SCOPED_POOL_DEFER: "0" }, loadSeats)).toBeUndefined();
  expect(poolProbe(root, on, loadSeats)).toBeFunction();
});

test("an enabled probe reads the daemon database without writing it", async () => {
  const probe = poolProbe(root, on, loadSeats)!;
  expect(flat(await probe([executor, reviewer]))).toEqual({ anthropic: 0, openai: 0 });
  handoff(peer, "redirected");
  expect(flat(await probe([executor, reviewer]))).toEqual({ anthropic: 1, openai: 0 });
});

test("an unreadable daemon database or seat config rejects the probe", async () => {
  const missing = poolProbe(join(root, "nonexistent"), on, loadSeats)!;
  await expectAsyncThrow(missing([executor, reviewer]), /./);
  db.run("DROP TABLE dispatch_events");
  const broken = poolProbe(root, on, loadSeats)!;
  await expectAsyncThrow(broken([executor]), /./);
  const noConfig = poolProbe(root, on, () => {
    throw new Error("no config");
  })!;
  await expectAsyncThrow(noConfig([reviewer]), /./);
});

test("the delivery reviewer probe shares the opt-in and fails closed", async () => {
  expect(poolIdle(root, {}, loadSeats)).toBeUndefined();
  expect(await poolIdle(root, on, loadSeats)!(executor)).toBe(true);
  handoff(peer, "pending");
  expect(await poolIdle(root, on, loadSeats)!(executor)).toBe(false);
  expect(await poolIdle(join(root, "nonexistent"), on, loadSeats)!(executor)).toBe(false);
});

function claim(agent: string, state: string, instruction = "go"): string {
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
  return id;
}

test("a running queue claim holds its pool before the daemon records its handoff", async () => {
  claim(peer, "pending");
  claim(reviewer, "completed");
  const probe = poolProbe(root, on, loadSeats)!;
  expect(flat(await probe([executor, reviewer]))).toEqual({ anthropic: 0, openai: 0 });
  expect(await poolIdle(root, on, loadSeats)!(executor)).toBe(true);
  claim(peer, "running");
  // The drain probe reports the daemon-side hold only: the claim transaction
  // counts the queue's own running claims itself and decrements per claim.
  expect(flat(await probe([executor, reviewer]))).toEqual({ anthropic: 0, openai: 0 });
  // The delivery idle check has no in-transaction count, so it still adds the
  // queue's running claims to the same daemon hold.
  expect(await poolIdle(root, on, loadSeats)!(executor)).toBe(false);
});

test("a group below its max_in_flight keeps headroom", () => {
  handoff(peer, "dispatched");
  expect(daemonInFlight(db, [executor, peer], [])).toBe(1);
  handoff(executor, "pending");
  expect(daemonInFlight(db, [executor, peer], [])).toBe(2);
});

test("queue claims count toward the group max_in_flight, not merely any claim", async () => {
  const wide = poolProbe(root, on, wideLoadSeats)!;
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
  // The drain probe never sees the queue's own claims, however many run...
  expect(flat(await wide([executor, peer]))).toEqual({ anthropic: 0 });
  // ...while the idle check counts them against the group max: one claim on a
  // sibling seat still leaves the max-2 group a slot.
  expect(await poolIdle(root, on, wideLoadSeats)!(executor)).toBe(true);
  jobs.run("UPDATE jobs SET state='running' WHERE id=?", [second]);
  jobs.close();
  // The group's second claim fills it.
  expect(await poolIdle(root, on, wideLoadSeats)!(executor)).toBe(false);
});
