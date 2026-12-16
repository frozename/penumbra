import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openWorkQueue } from "@src/commands/chain-queue.js";
const roots: string[] = [];
const root = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "work-queue-"));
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
const ready = (): Promise<Set<string>> =>
  Promise.resolve(
    new Set([job.agent, "included-second-planner-acp", "included-first-planner-acp"]),
  );
test("persistent intake deduplicates across processes and never exposes a prompt in listings", () => {
  const dir = root(),
    q = openWorkQueue(dir);
  const id = q.submit(job, lane);
  q.close();
  const other = openWorkQueue(dir);
  const { agent, ...rest } = job;
  expect(other.submit({ ...rest, agent }, lane)).toBe(id);
  expect(other.list()).toHaveLength(1);
  expect(JSON.stringify(other.list())).not.toContain("instruction");
  expect(() => other.submit({ ...job, files: ["../bad.ts"] }, lane)).toThrow();
  expect(() =>
    other.submit({ ...job, project_id: "bad" }, () => {
      throw new Error("scope");
    }),
  ).toThrow("scope");
  expect(other.cancel(id)).toBe(true);
  expect(other.cancel(id)).toBe(false);
  other.close();
});
test("parallel drains overlap independent groups, never duplicate or overlap the same pool", async () => {
  const dir = root(),
    a = openWorkQueue(dir),
    b = openWorkQueue(dir);
  const id = a.submit(job, lane);
  a.submit({ ...job, agent: "included-first-planner-acp" }, lane);
  a.submit({ ...job, agent: "included-second-planner-acp" }, lane);
  const calls: string[] = [];
  let release!: () => void;
  const block = new Promise<void>((r) => (release = r));
  let both!: () => void;
  const bothRunning = new Promise<void>((r) => (both = r));
  const run = async (j: typeof job): Promise<{ summary: string }> => {
    calls.push(lane(j));
    if (calls.length === 2) both();
    await block;
    return { summary: "ok" };
  };
  const drain = a.drain(lane, ready, run);
  await bothRunning;
  expect(calls.sort()).toEqual(["first", "second"]);
  expect(a.cancel(id)).toBe(false);
  await b.drain(lane, ready, () => Promise.reject(new Error("duplicate")));
  expect(
    b
      .list()
      .map((j) => j.state)
      .sort(),
  ).toEqual(["pending", "running", "running"]);
  release();
  await drain;
  expect(b.detail(id).receipt).toEqual({ summary: "ok" });
  await b.drain(lane, ready, run);
  expect(calls).toHaveLength(3);
  b.close();
  a.close();
});
test("expired, withdrawn, interrupted and uncertain requests cannot auto-replay", async () => {
  let now = 1;
  const dir = root(),
    a = openWorkQueue(dir, () => now);
  let probes = 0,
    calls = 0;
  const run = (_job: typeof job, linked: (id: string) => void): Promise<never> => {
    calls++;
    linked("h01");
    return Promise.reject(new Error("secret"));
  };
  const offline = (): Promise<Set<string>> => {
    probes++;
    return Promise.resolve(new Set<string>());
  };
  await a.drain(lane, offline, run);
  expect(probes).toBe(0);
  const expired = a.submit(job, lane);
  now += 86400000;
  await a.drain(lane, ready, run);
  expect(a.detail(expired).state).toBe("expired");
  const changed = a.submit({ ...job, instruction: "other" }, lane);
  await a.drain(() => "changed", ready, run);
  expect(a.detail(changed).state).toBe("blocked");
  const bad = a.submit({ ...job, instruction: "check" }, lane);
  await a.drain(lane, offline, run);
  expect(a.detail(bad).handoff_id).toBeNull();
  expect(a.detail(bad).state).toBe("pending");
  await a.drain(lane, ready, run);
  expect(a.detail(bad).handoff_id).toBe("h01");
  expect(a.detail(bad).state).toBe("unconfirmed");
  expect(JSON.stringify(a.detail(bad))).not.toContain("secret");
  a.close();
  const b = openWorkQueue(dir);
  await b.drain(lane, ready, run);
  expect(calls).toBe(1);
  b.close();
});

test("failures report only a known category and never persist thrown content", async () => {
  const q = openWorkQueue(root());
  try {
    for (const [instruction, reason] of [
      ["Unapproved action", "action"],
      ["private content", "unknown"],
    ] as const) {
      const id = q.submit({ ...job, instruction }, lane);
      await q.drain(lane, ready, () => Promise.reject(new Error(instruction)));
      expect(q.detail(id).receipt).toEqual({ failure: reason });
    }
  } finally {
    q.close();
  }
});
test("independent consumers drain just their assigned group and alert across the full queue", async () => {
  let now = 0;
  const q = openWorkQueue(root(), () => now);
  try {
    const id = q.submit(job, lane);
    q.submit({ ...job, agent: "included-second-planner-acp" }, lane);
    now = 900000;
    await q.drain(lane, ready, () => Promise.resolve({ ok: true }), "second");
    expect(q.detail(id).state).toBe("pending");
    expect(q.alerts()).toEqual([id]);
    q.cancel(id);
    expect(q.alerts()).toEqual([]);
  } finally {
    q.close();
  }
});

test("automatic intake is durable, content-driven and consumes a brief at most once per source change", async () => {
  const dir = root(),
    q = openWorkQueue(dir);
  const file = { rule: "cell-locks", revision: "v1", fingerprint: "aa", value: job };
  expect(q.pickup(file, lane)).toBe("queued");
  expect(q.pickup(file, lane)).toBe("known");
  const head = { ...file, value: { ...job, base: "b".repeat(40) } };
  expect(q.pickup(head, lane)).toBe("known");
  expect(q.pickup({ ...head, fingerprint: "bb" }, lane)).toBe("busy");
  await q.drain(
    lane,
    ready,
    () => Promise.resolve({ ok: true }),
    undefined,
    () => true,
  );
  expect(q.pickup({ ...head, fingerprint: "bb" }, lane)).toBe("queued");
  await q.drain(
    lane,
    ready,
    () => Promise.resolve({ ok: true }),
    undefined,
    () => false,
  );
  expect(q.list()[0]?.state).toBe("blocked");
  q.close();
  const other = openWorkQueue(dir);
  expect(other.pickup(file, lane)).toBe("known");
  expect(other.list()).toHaveLength(2);
  other.close();
});
test("uncertainty pauses the same rule even with fresh commits", async () => {
  const q = openWorkQueue(root());
  const file = { rule: "cell-locks", revision: "v1", fingerprint: "aa", value: job };
  q.pickup(file, lane);
  await q.drain(
    lane,
    ready,
    () => Promise.reject(new Error("failed")),
    undefined,
    () => true,
  );
  expect(
    q.pickup({ ...file, fingerprint: "bb", value: { ...job, base: "b".repeat(40) } }, lane),
  ).toBe("attention");
  expect(q.list()).toHaveLength(1);
  q.close();
});

test("automatic work shares a rolling project ceiling across roles", async () => {
  let now = 1;
  const q = openWorkQueue(root(), () => now);
  const submit = (i: number): string =>
    q.pickup(
      {
        rule: "rule" + String(i),
        fingerprint: "blob",
        revision: "config",
        value: { ...job, instruction: "review " + String(i) },
      },
      lane,
    );
  for (let i = 0; i < 3; i++) expect(submit(i)).toBe("queued");
  expect(submit(4)).toBe("limited");
  now += 86400001;
  await q.drain(
    lane,
    ready,
    () => Promise.resolve({}),
    undefined,
    () => true,
  );
  expect(submit(4)).toBe("queued");
  q.close();
});
test("operator disposition unblocks future changes only, preserving the refused handoff", async () => {
  const q = openWorkQueue(root());
  const item = { rule: "test", revision: "rev", fingerprint: "old", value: job };
  q.pickup(item, lane);
  const id = q.list()[0]?.id ?? "";
  expect(q.refused(id)).toBe(false);
  await q.drain(
    lane,
    ready,
    (_j, link) => {
      link("test-handoff");
      return Promise.reject(new Error("failure"));
    },
    undefined,
    () => true,
  );
  expect(q.refused(id)).toBe(true);
  expect(q.refused(id)).toBe(false);
  expect(q.detail(id)).toMatchObject({
    state: "refused",
    handoff_id: "test-handoff",
    receipt: { failure: "unknown" },
  });
  expect(q.pickup(item, lane)).toBe("known");
  expect(
    q.pickup({ ...item, fingerprint: "new", value: { ...job, base: "d".repeat(40) } }, lane),
  ).toBe("queued");
  q.close();
});
test("refused dispatches on one seat raise a seat alert only inside the ten minute window", async () => {
  let now = 1000;
  const q = openWorkQueue(root(), () => now);
  try {
    for (const [rule, base] of [
      ["one", "1"],
      ["two", "2"],
      ["three", "3"],
    ] as const) {
      const value = { ...job, base: base.repeat(40) };
      expect(q.pickup({ rule, revision: "rev", fingerprint: rule, value }, lane)).toBe("queued");
      await q.drain(
        lane,
        ready,
        (_j, link) => {
          link(`handoff-${rule}`);
          return Promise.reject(new Error("failure"));
        },
        undefined,
        () => true,
      );
    }
    const ids = q.list().map((row) => row.id);
    expect(ids).toHaveLength(3);
    for (const id of ids.slice(0, 2)) expect(q.refused(id)).toBe(true);
    expect(q.alerts()).toEqual([ids[2] ?? "", `conflicting-dispatch:${job.agent}`]);
    expect(q.refused(ids[2] ?? "")).toBe(true);
    expect(q.alerts()).toEqual([`conflicting-dispatch:${job.agent}`]);
    now += 600000;
    expect(q.alerts()).toEqual([]);
  } finally {
    q.close();
  }
});
