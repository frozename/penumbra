import { Database, type SQLQueryBindings } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { capacityLimits, openWorkQueue } from "@src/commands/chain-queue.js";
import { recoverDeadClaims } from "@src/commands/dead-claims.js";

import { expectAsyncThrow } from "./_helpers.js";

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});
const open = (dir?: string): ReturnType<typeof openWorkQueue> => {
  const target = dir ?? mkdtempSync(join(tmpdir(), "work-capacity-"));
  if (dir === undefined) roots.push(target);
  return openWorkQueue(target);
};
const root = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "work-capacity-"));
  roots.push(dir);
  return dir;
};
const dbFile = (dir: string): string => join(dir, "scoped-work", "jobs.sqlite");
const edit = (dir: string, run: (db: Database) => void): void => {
  const db = new Database(dbFile(dir));
  try {
    run(db);
  } finally {
    db.close();
  }
};
const read = (dir: string, sql: string, ...args: SQLQueryBindings[]): unknown => {
  const db = new Database(dbFile(dir), { readonly: true });
  try {
    return db.query(sql).get(...args);
  } finally {
    db.close();
  }
};
async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Queue state did not settle");
    await Bun.sleep(5);
  }
}
const offline = (): Promise<Set<string>> => Promise.resolve(new Set<string>());
const deadPid = 2147483646;
const job = {
  agent: "included-first-reviewer-acp",
  project_id: "cell",
  base: "a".repeat(40),
  files: ["lib.ts"],
  instruction: "review",
  maxTurns: 3,
};
const second = { ...job, agent: "included-second-planner-acp" };
const lane = (j: typeof job): string => j.agent.split("-")[1]!;
const ready = (): Promise<Set<string>> => Promise.resolve(new Set([job.agent, second.agent]));
const busy =
  (...entries: [string, number][]) =>
  (): Promise<Map<string, number>> =>
    Promise.resolve(new Map(entries));

test("an in-flight pool defers its job without a claim or handoff while other pools proceed", async () => {
  const q = open();
  const id = q.submit(job, lane);
  const other = q.submit(second, lane);
  const runs: string[] = [];
  const run = (j: typeof job): Promise<object> => {
    runs.push(j.agent);
    return Promise.resolve({ ok: true });
  };
  const result = await q.drain(lane, ready, run, undefined, undefined, busy(["first", 1]));
  expect(result).toContainEqual({ id, state: "pending", deferred: "capacity" });
  expect(result).toContainEqual({ id: other, state: "completed" });
  expect(runs).toEqual([second.agent]);
  expect(q.detail(id)).toMatchObject({ state: "pending", handoff_id: null });
  expect(await q.drain(lane, ready, run, undefined, undefined, busy())).toEqual([
    { id, state: "completed" },
  ]);
  q.close();
});

test("an unreadable pool state fails closed by deferring", async () => {
  const q = open();
  const id = q.submit(job, lane);
  let runs = 0;
  const result = await q.drain(
    lane,
    ready,
    () => {
      runs++;
      return Promise.resolve({});
    },
    undefined,
    undefined,
    () => Promise.reject(new Error("unreadable")),
  );
  expect(result).toEqual([{ id, state: "pending", deferred: "capacity" }]);
  expect(runs).toBe(0);
  expect(q.detail(id).state).toBe("pending");
  q.close();
});

test("pool headroom below the group cap bounds claims to the remaining slots", async () => {
  const q = open();
  const cap2 = (): number => 2;
  const first = q.submit({ ...job, instruction: "one" }, lane);
  const next = q.submit({ ...job, instruction: "two" }, lane);
  const runs: string[] = [];
  const run = (j: typeof job): Promise<object> => {
    runs.push(j.instruction);
    return Promise.resolve({ ok: true });
  };
  const result = await q.drain(
    lane,
    ready,
    run,
    undefined,
    undefined,
    () => Promise.resolve(new Map([["first", 1]])),
    cap2,
  );
  expect(result).toEqual([
    { id: first, state: "completed" },
    { id: next, state: "pending", deferred: "capacity" },
  ]);
  expect(runs).toEqual(["one"]);
  expect(q.detail(next)).toMatchObject({ state: "pending" });
  q.close();
});

test("an undefined limit claims one per lane serially and never defers on capacity", async () => {
  const q = open();
  const first = q.submit({ ...job, instruction: "one" }, lane);
  const next = q.submit({ ...job, instruction: "two" }, lane);
  const runs: string[] = [];
  const run = (j: typeof job): Promise<object> => {
    runs.push(j.instruction);
    return Promise.resolve({ ok: true });
  };
  expect(await q.drain(lane, ready, run)).toEqual([{ id: first, state: "completed" }]);
  expect(runs).toEqual(["one"]);
  expect(q.detail(next)).toMatchObject({ state: "pending" });
  expect(await q.drain(lane, ready, run)).toEqual([{ id: next, state: "completed" }]);
  expect(runs).toEqual(["one", "two"]);
  q.close();
});

test("a single-slot group keeps its fence on a dead claim", async () => {
  const dir = root();
  const q = open(dir);
  const id = q.submit(job, lane);
  let release!: () => void;
  const block = new Promise<void>((r) => (release = r));
  const run = async (): Promise<object> => {
    await block;
    return { ok: true };
  };
  const drain = q.drain(lane, ready, run);
  await until(() => q.detail(id).state === "running");
  edit(dir, (db) => db.run("UPDATE claims SET pid=? WHERE job=?", [deadPid, id]));
  const other = open(dir);
  expect(await other.drain(lane, offline, run)).toEqual([]);
  expect(other.detail(id).state).toBe("running");
  expect(read(dir, "SELECT 1 AS one FROM claims WHERE job=?", id)).not.toBeNull();
  release();
  await Promise.allSettled([drain]);
  q.close();
  other.close();
});

test("a group capped at three claims three concurrent jobs and defers the fourth", async () => {
  const q = open();
  const cap3 = (): number => 3;
  const ids = [0, 1, 2, 3].map((i) =>
    q.submit({ ...job, instruction: "review " + String(i) }, lane),
  );
  let release!: () => void;
  const block = new Promise<void>((r) => (release = r));
  const runs: string[] = [];
  const run = async (j: typeof job): Promise<object> => {
    runs.push(j.instruction);
    await block;
    return { ok: true };
  };
  const drain = q.drain(lane, ready, run, undefined, undefined, undefined, cap3);
  await until(() => runs.length === 3);
  const fourth = ids[3]!;
  expect(q.detail(fourth)).toMatchObject({ state: "pending" });
  release();
  const result = await drain;
  expect(result.filter((r) => r.state === "completed")).toHaveLength(3);
  expect(result).toContainEqual({ id: fourth, state: "pending", deferred: "capacity" });
  expect(runs).toHaveLength(3);
  q.close();
});

test("two racing claimers in one tick never exceed a group cap of three", async () => {
  const dir = root();
  const a = open(dir),
    b = open(dir);
  const cap3 = (): number => 3;
  const ids = [0, 1, 2, 3].map((i) => a.submit({ ...job, instruction: "race " + String(i) }, lane));
  let release!: () => void;
  const block = new Promise<void>((r) => (release = r));
  const runs: string[] = [];
  const run = async (j: typeof job): Promise<object> => {
    runs.push(j.instruction);
    await block;
    return { ok: true };
  };
  const first = a.drain(lane, ready, run, undefined, undefined, undefined, cap3);
  await until(() => runs.length === 3);
  const second = b.drain(lane, ready, run, undefined, undefined, undefined, cap3);
  release();
  const [one, two] = await Promise.all([first, second]);
  expect([...one, ...two].filter((r) => r.state === "completed")).toHaveLength(3);
  expect(runs).toHaveLength(3);
  expect(ids.filter((id) => a.detail(id).state !== "completed")).toHaveLength(1);
  expect([...one, ...two]).toContainEqual({
    id: ids[3]!,
    state: "pending",
    deferred: "capacity",
  });
  a.close();
  b.close();
});

test("crash recovery releases exactly the dead pre-marker claim and leaves live claims untouched", async () => {
  const dir = root();
  const q = open(dir);
  const cap3 = (): number => 3;
  const third = { ...job, agent: "included-first-planner-acp" };
  const doomed = q.submit(job, lane);
  const liveA = q.submit(
    { ...job, agent: "included-first-reviewer-acp", instruction: "live a" },
    lane,
  );
  const liveB = q.submit(third, lane);
  let release!: () => void;
  const block = new Promise<void>((r) => (release = r));
  const run = async (_j: typeof job): Promise<object> => {
    await block;
    return { ok: true };
  };
  const allReady = (): Promise<Set<string>> =>
    Promise.resolve(new Set([job.agent, "included-first-planner-acp", second.agent]));
  const first = q.drain(lane, allReady, run, undefined, undefined, undefined, cap3);
  await until(() => [doomed, liveA, liveB].every((id) => q.detail(id).state === "running"));
  edit(dir, (db) => {
    db.run("UPDATE claims SET pid=? WHERE job=?", [deadPid, doomed]);
    db.run("UPDATE jobs SET dispatching=0 WHERE id=?", [doomed]);
  });
  const other = open(dir);
  expect(await other.drain(lane, offline, run, undefined, undefined, undefined, cap3)).toEqual([]);
  expect(other.detail(doomed)).toMatchObject({ state: "pending", handoff_id: null });
  expect(other.detail(liveA).state).toBe("running");
  expect(other.detail(liveB).state).toBe("running");
  release();
  await Promise.allSettled([first]);
  q.close();
  other.close();
});

test("a crash after the dispatch marker fences the claim as unconfirmed", async () => {
  const dir = root();
  const q = open(dir);
  const id = q.submit({ ...job, instruction: "after marker" }, lane);
  let release!: () => void;
  const block = new Promise<void>((r) => (release = r));
  const run = async (): Promise<object> => {
    await block;
    return { ok: true };
  };
  const cap2 = (): number => 2;
  const drain = q.drain(lane, ready, run, undefined, undefined, undefined, cap2);
  await until(() => q.detail(id).state === "running");
  expect(read(dir, "SELECT dispatching FROM jobs WHERE id=?", id)).toEqual({ dispatching: 1 });
  edit(dir, (db) => db.run("UPDATE claims SET pid=? WHERE job=?", [deadPid, id]));
  const other = open(dir);
  expect(await other.drain(lane, offline, run, undefined, undefined, undefined, cap2)).toEqual([]);
  expect(other.detail(id)).toMatchObject({ state: "unconfirmed", handoff_id: null });
  expect(other.detail(id).receipt).toEqual({ failure: "crashed" });
  release();
  await expectAsyncThrow(drain, "Lost work claim");
  q.close();
  other.close();
});

test("a crash before the dispatch marker returns the claim to pending", async () => {
  const dir = root();
  const q = open(dir);
  const id = q.submit({ ...job, instruction: "before marker" }, lane);
  let release!: () => void;
  const block = new Promise<void>((r) => (release = r));
  const run = async (): Promise<object> => {
    await block;
    return { ok: true };
  };
  const cap2 = (): number => 2;
  const drain = q.drain(lane, ready, run, undefined, undefined, undefined, cap2);
  await until(() => q.detail(id).state === "running");
  edit(dir, (db) => {
    db.run("UPDATE claims SET pid=? WHERE job=?", [deadPid, id]);
    db.run("UPDATE jobs SET dispatching=0 WHERE id=?", [id]);
  });
  const other = open(dir);
  expect(await other.drain(lane, offline, run, undefined, undefined, undefined, cap2)).toEqual([]);
  expect(other.detail(id)).toMatchObject({ state: "pending", handoff_id: null });
  release();
  await expectAsyncThrow(drain, "Lost work claim");
  q.close();
  other.close();
});

test("a stale completion cannot overwrite a released row re-claimed under the same pid", async () => {
  const dir = root();
  const q = open(dir),
    other = open(dir);
  const id = q.submit({ ...job, instruction: "stale" }, lane);
  const cap2 = (): number => 2;
  let releaseFirst!: () => void;
  const blockFirst = new Promise<void>((r) => (releaseFirst = r));
  let releaseSecond!: () => void;
  const blockSecond = new Promise<void>((r) => (releaseSecond = r));
  const first = q.drain(
    lane,
    ready,
    async () => {
      await blockFirst;
      return { stale: true };
    },
    undefined,
    undefined,
    undefined,
    cap2,
  );
  await until(() => q.detail(id).state === "running");
  edit(dir, (db) => {
    db.run("UPDATE claims SET pid=? WHERE job=?", [deadPid, id]);
    db.run("UPDATE jobs SET dispatching=0 WHERE id=?", [id]);
  });
  const second = other.drain(
    lane,
    ready,
    async () => {
      await blockSecond;
      return { live: true };
    },
    undefined,
    undefined,
    undefined,
    cap2,
  );
  await until(() => other.detail(id).state === "running");
  releaseFirst();
  await expectAsyncThrow(first, "Lost work claim");
  expect(other.detail(id).state).toBe("running");
  releaseSecond();
  expect(await second).toEqual([{ id, state: "completed" }]);
  expect(other.detail(id).receipt).toEqual({ live: true });
  q.close();
  other.close();
});

test("a stale recovery pass cannot revert a live re-claim", () => {
  const dir = root();
  const q = open(dir);
  const id = q.submit(job, lane);
  const db = new Database(dbFile(dir));
  try {
    db.run("UPDATE jobs SET state='running',dispatching=0 WHERE id=?", [id]);
    db.run("INSERT INTO claims(job,pid,max_in_flight,token) VALUES(?,?,?,?)", [
      id,
      deadPid,
      2,
      "stale",
    ]);
    recoverDeadClaims(db, Date.now);
    expect(q.detail(id)).toMatchObject({ state: "pending", handoff_id: null });
    expect(db.query("SELECT 1 AS one FROM claims WHERE job=?").get(id)).toBeNull();
    db.run("UPDATE jobs SET state='running',dispatching=1 WHERE id=?", [id]);
    db.run("INSERT INTO claims(job,pid,max_in_flight,token) VALUES(?,?,?,?)", [
      id,
      process.pid,
      2,
      "live",
    ]);
    recoverDeadClaims(db, Date.now);
    expect(q.detail(id).state).toBe("running");
    expect(
      db.query("SELECT 1 AS one FROM claims WHERE job=? AND pid=?").get(id, process.pid),
    ).not.toBeNull();
  } finally {
    db.close();
    q.close();
  }
});

test("an unknown pid is fenced as unconfirmed, never released", () => {
  const dir = root();
  const q = open(dir);
  const id = q.submit(job, lane);
  const db = new Database(dbFile(dir));
  try {
    db.run("UPDATE jobs SET state='running',dispatching=0 WHERE id=?", [id]);
    db.run("INSERT INTO claims(job,pid,max_in_flight,token) VALUES(?,?,?,?)", [id, 0, 2, "odd"]);
    recoverDeadClaims(db, Date.now);
    expect(q.detail(id)).toMatchObject({ state: "unconfirmed", handoff_id: null });
    expect(q.detail(id).receipt).toEqual({ failure: "crashed" });
    expect(db.query("SELECT 1 AS one FROM claims WHERE job=?").get(id)).toBeNull();
  } finally {
    db.close();
    q.close();
  }
});

test("a linked handoff is never replayed even without the dispatch marker", () => {
  const dir = root();
  const q = open(dir);
  const id = q.submit(job, lane);
  const db = new Database(dbFile(dir));
  try {
    db.run("UPDATE jobs SET state='running',dispatching=0,handoff_id='h1' WHERE id=?", [id]);
    db.run("INSERT INTO claims(job,pid,max_in_flight,token) VALUES(?,?,?,?)", [
      id,
      deadPid,
      2,
      "linked",
    ]);
    recoverDeadClaims(db, Date.now);
    expect(q.detail(id)).toMatchObject({ state: "unconfirmed", handoff_id: "h1" });
  } finally {
    db.close();
    q.close();
  }
});

test("the upgrade fences pre-upgrade running rows that have no claim to recover", () => {
  const dir = root();
  mkdirSync(join(dir, "scoped-work"), { mode: 0o700 });
  const db = new Database(dbFile(dir));
  db.run(`CREATE TABLE jobs(id TEXT PRIMARY KEY,agent TEXT NOT NULL,lane TEXT NOT NULL,project_id TEXT NOT NULL,state TEXT NOT NULL,created INTEGER NOT NULL,updated INTEGER NOT NULL,request TEXT NOT NULL,receipt TEXT,handoff_id TEXT);
 CREATE UNIQUE INDEX active_lane ON jobs(lane) WHERE state='running';`);
  db.run(
    "INSERT INTO jobs VALUES('legacy','included-first-reviewer-acp','first','cell','running',1,1,'{}',NULL,NULL)",
  );
  db.close();
  const q = open(dir);
  expect(q.detail("legacy")).toMatchObject({ state: "unconfirmed" });
  q.close();
});

test("seats sharing a capacity group must agree on max_in_flight", () => {
  const agree = [
    { capacity_group: { id: "g", max_in_flight: 2 } },
    { capacity_group: { id: "g", max_in_flight: 2 } },
  ];
  expect(capacityLimits(agree).get("g")).toBe(2);
  const clash = [
    { capacity_group: { id: "g", max_in_flight: 2 } },
    { capacity_group: { id: "g", max_in_flight: 3 } },
  ];
  expect(() => capacityLimits(clash)).toThrow("max_in_flight");
});

test("an idle pool never retries work that is already unconfirmed", async () => {
  const q = open();
  const id = q.submit(job, lane);
  let runs = 0;
  const fail = (_j: typeof job, link: (h: string) => void): Promise<never> => {
    runs++;
    link("h1");
    return Promise.reject(new Error("lost"));
  };
  await q.drain(lane, ready, fail, undefined, undefined, busy());
  expect(q.detail(id).state).toBe("unconfirmed");
  const probed: string[][] = [];
  const result = await q.drain(lane, ready, fail, undefined, undefined, (agents) => {
    probed.push([...agents]);
    return Promise.resolve(new Map<string, number>());
  });
  expect(result).toEqual([]);
  expect(probed).toEqual([]);
  expect(runs).toBe(1);
  expect(q.detail(id)).toMatchObject({ state: "unconfirmed", handoff_id: "h1" });
  q.close();
});
