import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openWorkQueue } from "@src/commands/chain-queue.js";
import { idleDrainTick } from "@src/commands/drain-idle.js";

const roots: string[] = [];
const root = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "drain-idle-"));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});
const job = {
  agent: "included-first-reviewer-acp",
  project_id: "cell",
  base: "a".repeat(40),
  files: ["lib.ts"],
  instruction: "review",
  maxTurns: 3,
};
const lane = (j: typeof job): string => j.agent.split("-")[1]!;
const seeded = (pending: boolean): string => {
  const dir = root(),
    q = openWorkQueue(dir);
  const id = q.submit(job, lane);
  if (!pending) q.cancel(id);
  q.close();
  return dir;
};

test("an empty queue is idle for a group and for all groups", () => {
  const dir = seeded(false);
  expect(existsSync(join(dir, "scoped-work", "jobs.sqlite-shm"))).toBe(false);
  expect(idleDrainTick(["chain", "drain", "first"], dir)).toBe("idle");
  expect(idleDrainTick(["chain", "drain"], dir)).toBe("idle");
});

test("a pending row takes the full path only for its own group", () => {
  const dir = seeded(true);
  expect(idleDrainTick(["chain", "drain", "first"], dir)).toBe("full");
  expect(idleDrainTick(["chain", "drain"], dir)).toBe("full");
  expect(idleDrainTick(["chain", "drain", "second"], dir)).toBe("idle");
});

test("the idle check never writes to the queue", () => {
  const dir = seeded(false),
    file = join(dir, "scoped-work", "jobs.sqlite");
  const before = readFileSync(file);
  idleDrainTick(["chain", "drain", "first"], dir);
  expect(readFileSync(file).equals(before)).toBe(true);
});

test("a locked queue defers", () => {
  const dir = seeded(false),
    file = join(dir, "scoped-work", "jobs.sqlite");
  const holder = new Database(file);
  holder.run("PRAGMA journal_mode=DELETE");
  holder.run("BEGIN EXCLUSIVE");
  try {
    expect(idleDrainTick(["chain", "drain", "first"], dir)).toBe("locked");
  } finally {
    holder.run("ROLLBACK");
    holder.close();
  }
});

test("a missing, unindexed or unsafe queue falls through to the full path", () => {
  expect(idleDrainTick(["chain", "drain", "first"], root())).toBe("full");
  expect(idleDrainTick(["chain", "drain", "first"], join(root(), "absent"))).toBe("full");
  const unindexed = seeded(false);
  const db = new Database(join(unindexed, "scoped-work", "jobs.sqlite"));
  db.run("DROP INDEX intake");
  db.close();
  expect(idleDrainTick(["chain", "drain", "first"], unindexed)).toBe("full");
  const open = seeded(false);
  chmodSync(join(open, "scoped-work"), 0o755);
  expect(idleDrainTick(["chain", "drain", "first"], open)).toBe("full");
});

test("the idle tick recovers a dead multi-slot claim before deciding", () => {
  const dir = root();
  const q = openWorkQueue(dir);
  const id = q.submit(job, lane);
  q.close();
  const db = new Database(join(dir, "scoped-work", "jobs.sqlite"));
  db.run("UPDATE jobs SET state='running',dispatching=0 WHERE id=?", [id]);
  db.run("INSERT INTO claims(job,pid,max_in_flight,token) VALUES(?,?,?,?)", [
    id,
    2147483646,
    2,
    "t",
  ]);
  db.close();
  expect(idleDrainTick(["chain", "drain", "first"], dir)).toBe("full");
  const check = openWorkQueue(dir);
  expect(check.detail(id)).toMatchObject({ state: "pending", handoff_id: null });
  check.close();
});

test("an unmigrated schema falls through to the full path without writing", () => {
  const dir = root();
  mkdirSync(join(dir, "scoped-work"), { mode: 0o700 });
  const file = join(dir, "scoped-work", "jobs.sqlite");
  const db = new Database(file);
  db.run(`CREATE TABLE jobs(id TEXT PRIMARY KEY,agent TEXT NOT NULL,lane TEXT NOT NULL,project_id TEXT NOT NULL,state TEXT NOT NULL,created INTEGER NOT NULL,updated INTEGER NOT NULL,request TEXT NOT NULL,receipt TEXT,handoff_id TEXT);
 CREATE TABLE claims(job TEXT PRIMARY KEY,pid INTEGER NOT NULL);`);
  db.close();
  const before = readFileSync(file);
  expect(idleDrainTick(["chain", "drain", "first"], dir)).toBe("full");
  expect(readFileSync(file).equals(before)).toBe(true);
});

test("a missing queue file is never created by the idle check", () => {
  const dir = root();
  mkdirSync(join(dir, "scoped-work"), { mode: 0o700 });
  expect(idleDrainTick(["chain", "drain", "first"], dir)).toBe("full");
  expect(existsSync(join(dir, "scoped-work", "jobs.sqlite"))).toBe(false);
});

test("only a well-formed drain command is eligible", () => {
  const dir = seeded(false);
  for (const args of [
    ["chain", "drain", ""],
    ["chain", "drain", "first", "extra"],
    ["chain", "pickup"],
    ["drain", "first"],
    [],
  ])
    expect(idleDrainTick(args, dir)).toBe("full");
});
