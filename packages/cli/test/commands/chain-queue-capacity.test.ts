import { Database, type SQLQueryBindings } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { open as openFifo } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { capacityLimits, openWorkQueue } from "@src/commands/chain-queue.js";
import { recoverDeadClaims } from "@src/commands/dead-claims.js";
import { daemonInFlight, poolProbe } from "@src/commands/pool-busy.js";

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

// The daemon tables the pool probe reads: handoffs, their dispatch events and
// the worker tokens. A stub schema stands in for a full daemon migration.
const daemonDdl = `CREATE TABLE handoffs(handoff_id TEXT PRIMARY KEY, status TEXT NOT NULL, to_agent TEXT NOT NULL, redirected_to TEXT, worker_id TEXT, last_dispatch_started_at INTEGER, resolved_by TEXT);
 CREATE TABLE dispatch_events(handoff_id TEXT NOT NULL, worker_id TEXT, source TEXT NOT NULL, kind TEXT NOT NULL, ts TEXT NOT NULL);
 CREATE TABLE worker_tokens(worker_id TEXT PRIMARY KEY, revoked_at TEXT, last_seen_at TEXT NOT NULL, issued_at TEXT NOT NULL);`;
// A daemon database holding no handoffs: the real probe reads it, the queue
// never writes it.
const stubDaemon = (dir: string): void => {
  const db = new Database(join(dir, "db.sqlite"));
  db.run(daemonDdl);
  db.close();
};

test("the live-terminal term of the probe excludes the handoffs the queue owns", () => {
  // A terminal handoff with an open worker dispatch holds the pool exactly as
  // the daemon counts it — unless a running claim owns it, because that claim
  // is already counted from jobs.sqlite.
  const db = new Database(":memory:");
  db.run(daemonDdl);
  db.run(
    "INSERT INTO handoffs(handoff_id, status, to_agent, worker_id, last_dispatch_started_at) VALUES('h-owned', 'failed', ?, 'W-A', 1)",
    [job.agent],
  );
  db.run(
    "INSERT INTO dispatch_events(handoff_id, source, kind, ts) VALUES('h-owned', 'worker', 'dispatch.start', ?)",
    [new Date().toISOString()],
  );
  expect(daemonInFlight(db, [job.agent], [])).toBe(1);
  expect(daemonInFlight(db, [job.agent], ["h-owned"])).toBe(0);
  db.close();
});
const deferOn = { PENUMBRA_SCOPED_POOL_DEFER: "1" };
const wideSeats = (): readonly {
  name: string;
  capacity_group?: { id: string; max_in_flight?: number };
}[] => [{ name: job.agent, capacity_group: { id: "first", max_in_flight: 2 } }];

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

test("a probe-on drain counts the queue's own running claim once and refills the freed slot", async () => {
  // The probe reports only the daemon-side hold: the claim transaction counts
  // the queue's own running claims, so a second drain must still claim the
  // second slot while the first claim runs.
  const dir = root();
  stubDaemon(dir);
  const q = open(dir);
  const held = q.submit({ ...job, instruction: "held" }, lane);
  const probe = poolProbe(dir, deferOn, wideSeats)!;
  expect([...(await probe([job.agent]))]).toEqual([["first", 0]]);
  let release!: () => void;
  const block = new Promise<void>((r) => (release = r));
  let started!: () => void;
  const isRunning = new Promise<void>((resolve) => (started = resolve));
  const cap2 = (): number => 2;
  const first = q.drain(
    lane,
    ready,
    async () => {
      started();
      await block;
      return { ok: true };
    },
    "first",
    undefined,
    probe,
    cap2,
  );
  await isRunning;
  // The running claim is the queue's own, so the probe still reports zero.
  expect([...(await probe([job.agent]))]).toEqual([["first", 0]]);
  const next = q.submit({ ...job, instruction: "next" }, lane);
  const other = open(dir);
  let runs = 0;
  const second = await other.drain(
    lane,
    ready,
    () => {
      runs++;
      return Promise.resolve({ ok: true });
    },
    "first",
    undefined,
    probe,
    cap2,
  );
  expect(second).toEqual([{ id: next, state: "completed" }]);
  expect(runs).toBe(1);
  release();
  expect(await first).toEqual([{ id: held, state: "completed" }]);
  q.close();
  other.close();
});

test("a stale probe snapshot never gives a cap-one group a second running claim", async () => {
  const dir = root();
  const q = open(dir);
  const id = q.submit(job, lane);
  // A sibling drain probes before this claim commits, so it holds exactly
  // this snapshot: the fresh in-transaction count must still fence it.
  const stale = (): Promise<Map<string, number>> => Promise.resolve(new Map([["first", 0]]));
  const cap1 = (): number => 1;
  let release!: () => void;
  const block = new Promise<void>((r) => (release = r));
  let started!: () => void;
  const isRunning = new Promise<void>((resolve) => (started = resolve));
  const first = q.drain(
    lane,
    ready,
    async () => {
      started();
      await block;
      return { ok: true };
    },
    undefined,
    undefined,
    stale,
    cap1,
  );
  await isRunning;
  const other = open(dir);
  let runs = 0;
  const second = await other.drain(
    lane,
    ready,
    () => {
      runs++;
      return Promise.resolve({ ok: true });
    },
    undefined,
    undefined,
    stale,
    cap1,
  );
  expect(second).toEqual([]);
  expect(runs).toBe(0);
  expect(other.detail(id).state).toBe("running");
  release();
  expect(await first).toEqual([{ id, state: "completed" }]);
  q.close();
  other.close();
});

test("a cap-one group silently skips pending rows beside a running job where a cap-two group reports the deferral", async () => {
  // Cap one keeps the pre-headroom output exactly: a sibling drain holding a
  // running job makes the lane full, and the pending row is skipped silently
  // with no deferred:capacity entry, whether the probe is off, reporting the
  // group's live running count, or failing.
  const dir = root();
  const q = open(dir);
  const held = q.submit({ ...job, instruction: "held" }, lane);
  const pending = q.submit({ ...job, instruction: "waits" }, lane);
  let release!: () => void;
  const block = new Promise<void>((r) => (release = r));
  let started!: () => void;
  const isRunning = new Promise<void>((resolve) => (started = resolve));
  const first = q.drain(
    lane,
    ready,
    async () => {
      started();
      await block;
      return { ok: true };
    },
    undefined,
    undefined,
    undefined,
    (): number => 1,
  );
  await isRunning;
  const other = open(dir);
  let runs = 0;
  const never = (): Promise<object> => {
    runs++;
    return Promise.resolve({ ok: true });
  };
  const live = (): Promise<Map<string, number>> => {
    const row = read(dir, "SELECT COUNT(*) AS n FROM jobs WHERE state='running'");
    const n = (row as { n: number } | undefined)?.n ?? 0;
    return Promise.resolve(new Map([["first", n]]));
  };
  expect(
    await other.drain(lane, ready, never, undefined, undefined, undefined, (): number => 1),
  ).toEqual([]);
  expect(
    await other.drain(lane, ready, never, undefined, undefined, live, (): number => 1),
  ).toEqual([]);
  // A failed probe on a full cap-one lane stays byte-identical to the base:
  // the fresh in-transaction count already fills the lane, so the row is
  // skipped silently and no deferred:capacity entry appears beside the
  // running job.
  const failed = (): Promise<Map<string, number>> => Promise.reject(new Error("unreadable"));
  expect(
    await other.drain(lane, ready, never, undefined, undefined, failed, (): number => 1),
  ).toEqual([]);
  expect(runs).toBe(0);
  expect(other.detail(pending).state).toBe("pending");
  expect(other.detail(held).state).toBe("running");
  release();
  expect(await first).toEqual([{ id: held, state: "completed" }]);
  q.close();
  other.close();

  // One slot wider, the same shape reports the deferral instead of skipping
  // silently: the silent skip is specific to the cap-one group.
  const dir2 = root();
  const q2 = open(dir2);
  q2.submit({ ...job, instruction: "held a" }, lane);
  q2.submit({ ...job, instruction: "held b" }, lane);
  const waiting = q2.submit({ ...job, instruction: "waiting" }, lane);
  let release2!: () => void;
  const block2 = new Promise<void>((r) => (release2 = r));
  let started2 = 0;
  let both!: () => void;
  const twoRunning = new Promise<void>((resolve) => (both = resolve));
  const holdTwo = async (): Promise<object> => {
    started2++;
    if (started2 === 2) both();
    await block2;
    return { ok: true };
  };
  const busy2 = q2.drain(lane, ready, holdTwo, undefined, undefined, undefined, (): number => 2);
  await twoRunning;
  const other2 = open(dir2);
  expect(
    await other2.drain(lane, ready, never, undefined, undefined, undefined, (): number => 2),
  ).toEqual([{ id: waiting, state: "pending", deferred: "capacity" }]);
  expect(runs).toBe(0);
  release2();
  const results2 = await busy2;
  expect(results2.filter((r) => r.state === "completed")).toHaveLength(2);
  expect(other2.detail(waiting).state).toBe("pending");
  q2.close();
  other2.close();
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
  let started!: () => void;
  const isRunning = new Promise<void>((resolve) => (started = resolve));
  const run2 = async (): Promise<object> => {
    started();
    await block;
    return { ok: true };
  };
  const drain = q.drain(lane, ready, run2);
  await isRunning;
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
  let third!: () => void;
  const threeRunning = new Promise<void>((resolve) => (third = resolve));
  const run = async (j: typeof job): Promise<object> => {
    runs.push(j.instruction);
    if (runs.length === 3) third();
    await block;
    return { ok: true };
  };
  const drain = q.drain(lane, ready, run, undefined, undefined, undefined, cap3);
  await threeRunning;
  const fourth = ids[3]!;
  expect(q.detail(fourth)).toMatchObject({ state: "pending" });
  release();
  const result = await drain;
  expect(result.filter((r) => r.state === "completed")).toHaveLength(3);
  expect(result).toContainEqual({ id: fourth, state: "pending", deferred: "capacity" });
  expect(runs).toHaveLength(3);
  q.close();
});

const seedRace = (dir: string): string[] => {
  const q = open(dir);
  const ids = Array.from({ length: 8 }, (_, i) =>
    q.submit({ ...job, instruction: "race " + String(i) }, lane),
  );
  q.close();
  return ids;
};

const mkfifoAll = (paths: string[]): void => {
  for (const path of paths) {
    const made = Bun.spawnSync({ cmd: ["mkfifo", path] });
    if (made.exitCode !== 0) throw new Error("mkfifo failed: " + made.stderr.toString());
  }
};

const releaseGate = async (path: string): Promise<void> => {
  const fh = await openFifo(path, "w");
  try {
    await fh.write(Buffer.from("go\n"));
  } finally {
    await fh.close();
  }
};

// Answers every start-INDEX-SEQ signal with one end on that run's own hold
// FIFO. Each hold FIFO has exactly one writer and one reader, so overlapping
// runs never steal each other's release. The signal FIFO is shared, and a
// child that claims nothing opens it and closes it at once: if that were the
// last writer, the reader would see end-of-file before a slower child had
// connected, and that child would then block opening it for good. So the
// parent holds a writer of its own until every child has exited, and the
// reader stops only at the end-of-file that follows.
const serveStarts = async (
  dir: string,
  signalPath: string,
  exited: Promise<unknown>,
): Promise<void> => {
  const [fh, own] = await Promise.all([openFifo(signalPath, "r"), openFifo(signalPath, "w")]);
  void exited.finally(() => own.close());
  try {
    const buf = Buffer.alloc(64);
    let text = "";
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, 64);
      if (!bytesRead) break;
      text += buf.toString("utf8", 0, bytesRead);
      const lines = text.split("\n");
      text = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("start-")) continue;
        const hold = await openFifo(join(dir, `hold-${line.slice("start-".length)}`), "w");
        await hold.write(Buffer.from("end\n"));
        await hold.close();
      }
    }
  } finally {
    await fh.close();
  }
};

const peakOf = (log: string): number => {
  // A group held full from the start never runs a job, so the children
  // never create the event log at all.
  const events = existsSync(log) ? readFileSync(log, "utf8") : "";
  let live = 0,
    peak = 0;
  for (const line of events.split("\n")) {
    if (line === "start") live += 1;
    if (line === "end") live -= 1;
    peak = Math.max(peak, live);
  }
  expect(live).toBe(0);
  return peak;
};

const expectRace = (
  check: ReturnType<typeof openWorkQueue>,
  ids: string[],
  cap: number,
  outside: number,
  peak: number,
): void => {
  if (outside >= cap) {
    expect(peak).toBe(0);
    for (const id of ids) expect(check.detail(id).state).toBe("pending");
  } else {
    // The group must sustain its full external headroom, not merely stay
    // under the cap: a probe that double-counted the queue's own running
    // claims would strand slots below this.
    expect(peak).toBe(cap - outside);
    for (const id of ids) expect(check.detail(id).state).toBe("completed");
  }
};

// Spawned children synchronize through FIFOs, never timers: every child has
// its own gate FIFO, which the parent holds open until every child has
// connected so a late starter still finds its writer and the release is one
// barrier. With the probe on, the children report only `outside` external
// in-flight: production's probe excludes the queue's own running claims.
const race = async (cap: number, outside: number, procs: number, probe: boolean): Promise<void> => {
  const dir = root();
  const ids = seedRace(dir);
  const log = join(dir, "events.log");
  const signal = join(dir, "signal");
  const gates = Array.from({ length: procs }, (_, i) => join(dir, `gate-${String(i)}`));
  mkfifoAll([signal, ...gates]);
  const script = join(import.meta.dir, "support", "queue-drain-child.ts");
  const children = Array.from({ length: procs }, (_, i) =>
    Bun.spawn(
      [
        process.execPath,
        script,
        dir,
        log,
        String(cap),
        String(i),
        signal,
        String(outside),
        probe ? "1" : "0",
      ],
      { stdout: "pipe", stderr: "pipe" },
    ),
  );
  let check: ReturnType<typeof openWorkQueue> | null = null;
  try {
    await Promise.all(gates.map(releaseGate));
    const exited = Promise.all(children.map((p) => p.exited));
    await serveStarts(dir, signal, exited);
    const codes = await exited;
    for (const [index, code] of codes.entries()) {
      if (code !== 0) throw new Error("drain child " + String(index) + " exited " + String(code));
    }
    const peak = peakOf(log);
    check = open(dir);
    expectRace(check, ids, cap, outside, peak);
  } finally {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    check?.close();
  }
};

test("separate drain processes never exceed a group cap of three", async () => {
  await race(3, 0, 3, false);
}, 60_000);

test("spawned drain processes respect the cap with the probe counting running rows", async () => {
  await race(2, 0, 3, true);
  await race(1, 0, 3, true);
  await race(2, 1, 3, true);
}, 60_000);

test("a group held full by external in-flight claims nothing across processes", async () => {
  await race(1, 1, 2, true);
}, 60_000);

test("a crash before the handoff link fences the job as unconfirmed", async () => {
  const dir = root();
  const q = open(dir);
  const id = q.submit({ ...job, instruction: "crash" }, lane);
  q.close();
  const script = join(import.meta.dir, "support", "queue-crash-child.ts");
  const child = Bun.spawn([process.execPath, script, dir], { stdout: "pipe", stderr: "pipe" });
  const code = await child.exited;
  expect(code).not.toBe(0);
  const next = open(dir);
  const runs: string[] = [];
  const run = (j: typeof job): Promise<object> => {
    runs.push(j.instruction);
    return Promise.resolve({ ok: true });
  };
  const cap2 = (): number => 2;
  expect(await next.drain(lane, ready, run, undefined, undefined, undefined, cap2)).toEqual([]);
  expect(next.detail(id)).toMatchObject({ state: "unconfirmed", handoff_id: null });
  expect(next.detail(id).receipt).toEqual({ failure: "crashed" });
  expect(runs).toEqual([]);
  next.close();
}, 30_000);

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
  let starts = 0;
  let all!: () => void;
  const threeRunning = new Promise<void>((resolve) => (all = resolve));
  const run = async (_j: typeof job): Promise<object> => {
    starts += 1;
    if (starts === 3) all();
    await block;
    return { ok: true };
  };
  const allReady = (): Promise<Set<string>> =>
    Promise.resolve(new Set([job.agent, "included-first-planner-acp", second.agent]));
  const first = q.drain(lane, allReady, run, undefined, undefined, undefined, cap3);
  await threeRunning;
  expect([doomed, liveA, liveB].every((id) => q.detail(id).state === "running")).toBe(true);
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
  let started!: () => void;
  const isRunning = new Promise<void>((resolve) => (started = resolve));
  const run2 = async (): Promise<object> => {
    started();
    await block;
    return { ok: true };
  };
  const drain = q.drain(lane, ready, run2, undefined, undefined, undefined, cap2);
  await isRunning;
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
  let started!: () => void;
  const isRunning = new Promise<void>((resolve) => (started = resolve));
  const run2 = async (): Promise<object> => {
    started();
    await block;
    return { ok: true };
  };
  const drain = q.drain(lane, ready, run2, undefined, undefined, undefined, cap2);
  await isRunning;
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
  let firstStarted!: () => void;
  const firstRunning = new Promise<void>((resolve) => (firstStarted = resolve));
  const first = q.drain(
    lane,
    ready,
    async () => {
      firstStarted();
      await blockFirst;
      return { stale: true };
    },
    undefined,
    undefined,
    undefined,
    cap2,
  );
  await firstRunning;
  edit(dir, (db) => {
    db.run("UPDATE claims SET pid=? WHERE job=?", [deadPid, id]);
    db.run("UPDATE jobs SET dispatching=0 WHERE id=?", [id]);
  });
  let secondStarted!: () => void;
  const secondRunning = new Promise<void>((resolve) => (secondStarted = resolve));
  const second = other.drain(
    lane,
    ready,
    async () => {
      secondStarted();
      await blockSecond;
      return { live: true };
    },
    undefined,
    undefined,
    undefined,
    cap2,
  );
  await secondRunning;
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

test("the upgrade fences pre-upgrade running rows that already hold a claim", () => {
  const dir = root();
  mkdirSync(join(dir, "scoped-work"), { mode: 0o700 });
  const db = new Database(dbFile(dir));
  db.run(`CREATE TABLE jobs(id TEXT PRIMARY KEY,agent TEXT NOT NULL,lane TEXT NOT NULL,project_id TEXT NOT NULL,state TEXT NOT NULL,created INTEGER NOT NULL,updated INTEGER NOT NULL,request TEXT NOT NULL,receipt TEXT,handoff_id TEXT);
 CREATE TABLE claims(job TEXT PRIMARY KEY,pid INTEGER NOT NULL);`);
  db.run(
    "INSERT INTO jobs VALUES('legacy','included-first-reviewer-acp','first','cell','running',1,1,'{}',NULL,NULL)",
  );
  db.run("INSERT INTO claims VALUES('legacy',?)", [process.pid]);
  db.close();
  const q = open(dir);
  expect(q.detail("legacy")).toMatchObject({ state: "unconfirmed", handoff_id: null });
  expect(q.detail("legacy").receipt).toEqual({ failure: "crashed" });
  expect(read(dir, "SELECT 1 AS one FROM claims WHERE job=?", "legacy")).toBeNull();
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
