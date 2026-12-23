import { Database } from "bun:sqlite";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  deliver,
  deliveryStatus,
  type Runtime,
  scheduledRuntime,
} from "@src/commands/chain-delivery.js";
import { openWorkQueue } from "@src/commands/chain-queue.js";
import { initCorrections } from "@src/commands/delivery-correction.js";

import {
  cleanupFixtures,
  type Fixture,
  fixture,
  type Published,
} from "./support/delivery-fixture.js";

afterEach(() => {
  setSystemTime();
  cleanupFixtures();
});

const sequence = ["unavailable", "pending", "passed", "failed", "passed", "closed"] as const;
const t0 = 1_900_000_000_000;

function unmatchedEntry(f: Fixture): unknown {
  return {
    branch: "feat/scoped-" + "c".repeat(32),
    check: "unit tests",
    expires: t0 + 86_400_000,
    failedCommit: "d".repeat(40),
    finding: "The duration helper returns seconds where milliseconds are expected.",
    job: "e".repeat(64),
    nonce: "1".repeat(32),
    number: 21,
    project_id: f.p.project_id,
    regression: "import { test } from 'bun:test';\ntest('milliseconds', () => {});\n",
    repo: f.p.repo,
  };
}

interface Trace {
  evidence: string[];
  status: unknown[];
  observed: string[];
  tables: string[];
}

async function failedHold(): Promise<{ f: Fixture; snapshot: Uint8Array }> {
  const f = await fixture();
  f.p.requiredChecks = ["unit tests"];
  const publish = f.rt.publish;
  f.rt.publish = (input): Published => ({ ...publish(input), ci: "failed" });
  setSystemTime(new Date(t0));
  expect((await f.tick())?.state).toBe("failed");
  const conn = f.db();
  try {
    const snapshot = conn.serialize();
    // The queue runs in WAL mode, which an in-memory copy cannot open.
    snapshot[18] = 1;
    snapshot[19] = 1;
    return { f, snapshot };
  } finally {
    conn.close();
  }
}

async function replay(f: Fixture, snapshot: Uint8Array, rt: Runtime): Promise<Trace> {
  const db = Database.deserialize(snapshot);
  const trace: Trace = { evidence: [], status: [], observed: [], tables: [] };
  try {
    for (const [i, latest] of sequence.entries()) {
      setSystemTime(new Date(t0 + (i + 1) * 1000));
      rt.observe = (pr): Exclude<(typeof sequence)[number], "unavailable"> => {
        trace.observed.push([pr.number, pr.commit, pr.branch, pr.url].join("/"));
        if (latest === "unavailable") throw new Error("lost read");
        return latest;
      };
      await deliver(db, f.storage, [f.p], rt);
      trace.evidence.push(
        ...db
          .query<{ evidence: string }, []>("SELECT evidence FROM deliveries ORDER BY rowid")
          .all()
          .map((r) => r.evidence),
      );
      trace.status.push(deliveryStatus(db));
    }
    trace.tables = db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE name LIKE '%correction%'")
      .all()
      .map((r) => r.name);
  } finally {
    db.close();
  }
  return trace;
}

test("default hold is byte-identical with the schedule-wired runtime and no corrections.json", async () => {
  const { f, snapshot } = await failedHold();
  const calls = { submit: 0, inspect: 0, publish: 0, load: 0 };
  const wired = scheduledRuntime(f.storage, () => {
    calls.submit++;
    return "unexpected";
  });
  const correction = wired.correction;
  if (!correction) throw new Error("schedule() must wire the correction runtime");
  const counted: Runtime = {
    ...f.rt,
    submit: wired.submit,
    correction: {
      ...correction,
      load: (storage, now) => {
        calls.load++;
        return correction.load(storage, now);
      },
      inspect: () => {
        calls.inspect++;
        throw new Error("unexpected GitHub read");
      },
      publish: () => {
        calls.publish++;
        throw new Error("unexpected GitHub write");
      },
    },
  };
  const baseline = await replay(f, snapshot, { ...f.rt, correction: undefined });
  const absent = await replay(f, snapshot, { ...counted });
  const loadsWhenAbsent = calls.load;
  writeFileSync(
    join(f.storage, "scoped-work", "corrections.json"),
    JSON.stringify([unmatchedEntry(f)]),
    { mode: 0o600 },
  );
  const unmatched = await replay(f, snapshot, { ...counted });

  expect(baseline.observed).toHaveLength(sequence.length);
  expect(baseline.evidence.at(-1)).toContain('"state":"closed"');
  for (const trace of [absent, unmatched]) {
    expect(trace.evidence).toEqual(baseline.evidence);
    expect(trace.status).toEqual(baseline.status);
    expect(trace.observed).toEqual(baseline.observed);
    expect(trace.tables).toEqual([]);
  }
  expect(baseline.tables).toEqual([]);
  expect(loadsWhenAbsent).toBeGreaterThan(0);
  expect(calls.load).toBeGreaterThan(loadsWhenAbsent);
  expect(calls).toMatchObject({ submit: 0, inspect: 0, publish: 0 });
}, 60000);

test("an unreadable corrections.json without a correction row falls through to the unchanged hold", async () => {
  const { f, snapshot } = await failedHold();
  const baseline = await replay(f, snapshot, { ...f.rt, correction: undefined });
  const broken = await replay(f, snapshot, {
    ...f.rt,
    correction: {
      ...scheduledRuntime(f.storage, () => "unexpected").correction!,
      load: () => {
        throw new Error("Invalid correction authorizations");
      },
    },
  });
  expect(broken).toEqual(baseline);
}, 60000);

function insertCorrection(f: Fixture, child: string | null, evidence: object): void {
  const db = f.db();
  try {
    initCorrections(db);
    db.run("INSERT INTO delivery_corrections VALUES(?,?,?,?)", [
      "a".repeat(64),
      f.id,
      child,
      JSON.stringify(evidence),
    ]);
  } finally {
    db.close();
  }
}

function evidenceOf(f: Fixture): string | undefined {
  const db = f.db();
  try {
    return db
      .query<{ evidence: string }, [string]>("SELECT evidence FROM deliveries WHERE job=?")
      .get(f.id)?.evidence;
  } finally {
    db.close();
  }
}

test("a frozen original is never observed, and a correction failure is recorded on the correction", async () => {
  const { f } = await failedHold();
  const before = evidenceOf(f);
  insertCorrection(f, "b".repeat(64), { state: "executing", updated: t0 });
  let observed = 0;
  f.rt.observe = (): "changed" => {
    observed++;
    return "changed";
  };
  f.rt.correction = {
    ...scheduledRuntime(f.storage, () => "unexpected").correction!,
    now: (): number => {
      throw new Error("clock unavailable");
    },
  };
  const held = await f.tick();
  expect(evidenceOf(f)).toBe(before);
  expect(observed).toBe(0);
  expect(held).toMatchObject({
    state: "failed",
    correction: { state: "executing", deferred: "unavailable", lastError: "error" },
  });
}, 60000);

test("a terminal correction before any push un-freezes the original hold", async () => {
  const { f } = await failedHold();
  insertCorrection(f, "b".repeat(64), { state: "revoked", updated: t0 });
  f.rt.observe = (): "closed" => "closed";
  expect(await f.tick()).toMatchObject({
    state: "closed",
    correction: { state: "revoked" },
  });
}, 60000);

test("a correction that attempted a push keeps the original frozen even when terminal", async () => {
  const { f } = await failedHold();
  insertCorrection(f, "b".repeat(64), { state: "failed", pushAttempt: true, updated: t0 });
  f.rt.observe = (): "changed" => "changed";
  expect(await f.tick()).toMatchObject({ state: "failed", correction: { state: "failed" } });
}, 60000);

test("the drain claim blocks a correction child it cannot validate", async () => {
  const { f } = await failedHold();
  const pending = openWorkQueue(f.storage);
  const lane = (): string => "included-openai";
  const id = pending.submit(
    {
      project_id: f.p.project_id,
      agent: "included-openai-executor-acp",
      base: f.base,
      target: f.target,
      files: ["src/input.ts"],
      instruction: "return a corrected value",
      maxTurns: 3,
      acceptance: "trusted test",
    },
    lane,
  );
  pending.close();
  insertCorrection(f, id, { state: "executing", updated: t0 });
  let dispatched = 0;
  const q = openWorkQueue(f.storage);
  try {
    await q.drain(
      lane,
      () => Promise.resolve(new Set(["included-openai-executor-acp"])),
      () => {
        dispatched++;
        return Promise.reject(new Error("unexpected dispatch"));
      },
    );
  } finally {
    q.close();
  }
  const check = f.db();
  try {
    expect(
      check.query<{ state: string }, [string]>("SELECT state FROM jobs WHERE id=?").get(id),
    ).toEqual({ state: "blocked" });
  } finally {
    check.close();
  }
  expect(dispatched).toBe(0);
}, 60000);
