import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openWorkQueue } from "@src/commands/chain-queue.js";

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});
const open = (): ReturnType<typeof openWorkQueue> => {
  const dir = mkdtempSync(join(tmpdir(), "work-capacity-"));
  roots.push(dir);
  return openWorkQueue(dir);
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
