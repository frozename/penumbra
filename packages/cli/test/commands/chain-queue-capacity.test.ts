import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openWorkQueue } from "@src/commands/chain-queue.js";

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
  (...agents: string[]) =>
  (): Promise<Set<string>> =>
    Promise.resolve(new Set(agents));

test("an in-flight pool defers its job without a claim or handoff while other pools proceed", async () => {
  const q = open();
  const id = q.submit(job, lane);
  const other = q.submit(second, lane);
  const runs: string[] = [];
  const run = (j: typeof job): Promise<object> => {
    runs.push(j.agent);
    return Promise.resolve({ ok: true });
  };
  const result = await q.drain(lane, ready, run, undefined, undefined, busy(job.agent));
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
  await Bun.sleep(20);
  expect(runs).toHaveLength(3);
  expect(q.detail(ids[3] ?? "")).toMatchObject({ state: "pending" });
  release();
  const result = await drain;
  expect(result.filter((r) => r.state === "completed")).toHaveLength(3);
  expect(result).toContainEqual({ id: ids[3], state: "pending", deferred: "capacity" });
  expect(runs).toHaveLength(3);
  q.close();
});

test("two racing claimers never exceed a group cap of three", async () => {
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
  await Bun.sleep(20);
  const second = b.drain(lane, ready, run, undefined, undefined, undefined, cap3);
  await Bun.sleep(20);
  expect(runs).toHaveLength(3);
  release();
  const [one, two] = await Promise.all([first, second]);
  expect([...one, ...two].filter((r) => r.state === "completed")).toHaveLength(3);
  expect(runs).toHaveLength(3);
  expect(ids.filter((id) => a.detail(id).state !== "completed")).toHaveLength(1);
  a.close();
  b.close();
});

test("crash recovery releases exactly the dead claim and leaves live claims untouched", async () => {
  const dir = root();
  const q = open(dir);
  const cap3 = (): number => 3;
  const third = { ...job, agent: "included-first-planner-acp" };
  const dead = q.submit(job, lane);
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
  await Bun.sleep(20);
  expect(q.detail(dead).state).toBe("running");
  const holder = new Database(join(dir, "scoped-work", "jobs.sqlite"));
  holder.run("UPDATE claims SET pid=? WHERE job=?", [2147483646, dead]);
  holder.close();
  const offline = (): Promise<Set<string>> => Promise.resolve(new Set<string>());
  expect(await q.drain(lane, offline, run, undefined, undefined, undefined, cap3)).toEqual([]);
  expect(q.detail(dead)).toMatchObject({ state: "pending", handoff_id: null });
  expect(q.detail(liveA).state).toBe("running");
  expect(q.detail(liveB).state).toBe("running");
  release();
  await Promise.allSettled([first]);
  q.close();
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
    return Promise.resolve(new Set<string>());
  });
  expect(result).toEqual([]);
  expect(probed).toEqual([]);
  expect(runs).toBe(1);
  expect(q.detail(id)).toMatchObject({ state: "unconfirmed", handoff_id: "h1" });
  q.close();
});
