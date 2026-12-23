import type { Database } from "bun:sqlite";

import { afterEach, expect, setSystemTime, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";

import { deliver, deliveryStatus, type Runtime } from "@src/commands/chain-delivery.js";
import { openWorkQueue } from "@src/commands/chain-queue.js";
import { parseWork } from "@src/commands/chain-work.js";
import type { PullView, Verdict } from "@src/commands/delivery-correction-github.js";
import {
  type CorrectionEntry,
  correctionRequest,
  loadCorrections,
} from "@src/commands/delivery-correction-policy.js";
import { initCorrections } from "@src/commands/delivery-correction.js";
import { excluded } from "@src/commands/delivery-review.js";

import {
  cleanupFixtures,
  type Evidence,
  type Fixture,
  fixture,
  type Published,
} from "./support/delivery-fixture.js";

const previousRegistry = process.env.PENUMBRA_PROJECTS_YAML;
afterEach(() => {
  setSystemTime();
  if (previousRegistry === undefined) delete process.env.PENUMBRA_PROJECTS_YAML;
  else process.env.PENUMBRA_PROJECTS_YAML = previousRegistry;
  cleanupFixtures();
});

const t0 = 1_900_000_000_000;
const day = 86_400_000;
const finding = "The duration helper returns seconds where milliseconds are expected.";
const regression = "import { test } from 'bun:test';\ntest('milliseconds', () => {});\n";

interface Harness {
  f: Fixture;
  code: string;
  calls: { submit: number; inspect: number; observe: number; accept: number };
  verdict: Verdict;
  oldPasses: { acceptance: boolean; regression: boolean };
  original: () => string;
  entry: (override?: Partial<CorrectionEntry>) => CorrectionEntry;
  write: (...entries: CorrectionEntry[]) => void;
  tick: () => Promise<Evidence | undefined>;
  rows: () => { authorization: string; child: string | null; state: string; refusal?: string }[];
  jobs: () => { id: string; state: string; request: string }[];
  query: <T>(sql: string) => T[];
}

function queueSubmit(db: Database, value: unknown, lane: string): string {
  const job = parseWork(value);
  const request = JSON.stringify(value, Object.keys(value as object).sort());
  const id = Bun.SHA256.hash(request, "hex");
  const now = Date.now();
  db.run(
    "INSERT INTO jobs(id,agent,lane,project_id,state,created,updated,request) VALUES(?,?,?,?,'pending',?,?,?) ON CONFLICT(id) DO NOTHING",
    [id, job.agent, lane, job.project_id, now, now, request],
  );
  return id;
}

async function harness(code = "export const value = 1;\n"): Promise<Harness> {
  const f = await fixture(code);
  f.p.requiredChecks = ["unit tests"];
  const publish = f.rt.publish;
  f.rt.publish = (input): Published => ({ ...publish(input), ci: "failed" });
  setSystemTime(new Date(t0));
  expect((await f.tick())?.state).toBe("failed");
  const h: Harness = {
    f,
    code,
    calls: { submit: 0, inspect: 0, observe: 0, accept: 0 },
    verdict: "eligible",
    oldPasses: { acceptance: true, regression: false },
    original: () => h.query<{ evidence: string }>("SELECT evidence FROM deliveries")[0]!.evidence,
    entry: (override = {}) => {
      const row = JSON.parse(
        h.query<{ evidence: string }>("SELECT evidence FROM deliveries")[0]!.evidence,
      ) as { branch: string; commit: string; number: number };
      return {
        branch: row.branch,
        check: "unit tests",
        expires: t0 + day,
        failedCommit: row.commit,
        finding,
        job: f.id,
        nonce: "1".repeat(32),
        number: row.number,
        project_id: f.p.project_id,
        regression,
        repo: f.p.repo,
        ...override,
      };
    },
    write: (...entries) => {
      writeFileSync(join(f.storage, "scoped-work", "corrections.json"), JSON.stringify(entries), {
        mode: 0o600,
      });
    },
    tick: async () => {
      const conn = f.db();
      const rt: Runtime = {
        ...f.rt,
        accept: (_code, suite) => {
          h.calls.accept++;
          return suite === "trusted test" ? h.oldPasses.acceptance : h.oldPasses.regression;
        },
        submit: (request, lane) => {
          h.calls.submit++;
          return queueSubmit(conn, request, lane);
        },
        observe: () => {
          h.calls.observe++;
          return "failed";
        },
        correction: {
          load: loadCorrections,
          now: () => Date.now(),
          inspect: (input) => {
            h.calls.inspect++;
            return {
              verdict: h.verdict,
              baseHead: f.base,
              branchHead: input.failed,
              pr: {} as PullView,
            };
          },
          publish: () => {
            throw new Error("unexpected GitHub write");
          },
        },
      };
      try {
        await deliver(conn, f.storage, [f.p], rt);
        return deliveryStatus(conn).find((r) => r.id === f.id);
      } finally {
        conn.close();
      }
    },
    rows: () =>
      h
        .query<{
          authorization: string;
          child: string | null;
          evidence: string;
        }>("SELECT authorization,child,evidence FROM delivery_corrections ORDER BY rowid")
        .map(({ authorization, child, evidence }) => {
          const e = JSON.parse(evidence) as { state: string; refusal?: string };
          return { authorization, child, state: e.state, refusal: e.refusal };
        }),
    jobs: () => h.query("SELECT id,state,request FROM jobs ORDER BY rowid"),
    query: <T>(sql: string): T[] => {
      const conn = f.db();
      try {
        return conn.query<T, []>(sql).all();
      } finally {
        conn.close();
      }
    },
  };
  return h;
}

function tables(h: Harness): string[] {
  return h
    .query<{ name: string }>("SELECT name FROM sqlite_master WHERE name LIKE '%correction%'")
    .map((r) => r.name);
}

test("refusals do not consume the job's slot", async () => {
  const h = await harness();
  const before = h.original();
  h.verdict = "stale";
  h.write(h.entry());
  expect(await h.tick()).toMatchObject({ state: "failed", correction: { state: "refused" } });
  expect(h.rows()).toMatchObject([{ child: null, state: "refused", refusal: "stale" }]);
  expect(h.calls.observe).toBe(1);
  await h.tick();
  expect(h.calls.inspect).toBe(1);
  expect(h.rows()).toHaveLength(1);

  h.verdict = "eligible";
  h.write(h.entry({ nonce: "2".repeat(32) }));
  expect(await h.tick()).toMatchObject({ correction: { state: "executing" } });
  const observed = h.calls.observe;
  await h.tick();
  expect(h.calls.observe).toBe(observed);
  const rows = h.rows();
  expect(rows).toHaveLength(2);
  expect(rows.filter((r) => r.child !== null)).toHaveLength(1);
  expect(rows[1]).toMatchObject({ state: "executing" });
  expect(h.calls.submit).toBe(1);
  expect(h.original()).toBe(before);
  const events = h.query<{ to_state: string; reason: string }>(
    "SELECT to_state,reason FROM delivery_correction_events ORDER BY seq",
  );
  expect(events.map((e) => e.to_state)).toEqual(["refused", "executing"]);
  expect(events.map((e) => e.reason).join(" ")).not.toContain("milliseconds");
}, 60000);

test("regression four-way gate at intake", async () => {
  const h = await harness();
  const review = h.f.counts.review;
  h.oldPasses.regression = true;
  h.write(h.entry());
  await h.tick();
  h.oldPasses = { acceptance: false, regression: false };
  h.write(h.entry({ nonce: "2".repeat(32) }));
  await h.tick();
  expect(h.rows().map((r) => [r.child, r.state, r.refusal])).toEqual([
    [null, "refused", "regression-invalid"],
    [null, "refused", "environment"],
  ]);
  expect(h.calls.submit).toBe(0);
  expect(h.f.counts.review).toBe(review);
  expect(h.f.counts.gates).toBe(1);
}, 60000);

test("a rerun that passed is refused as flaky", async () => {
  const h = await harness();
  const conn = h.f.db();
  try {
    const row = conn.query<{ evidence: string }, []>("SELECT evidence FROM deliveries").get()!;
    const e = JSON.parse(row.evidence) as { ciFailure: { latest: string } };
    e.ciFailure.latest = "passed";
    conn.run("UPDATE deliveries SET evidence=?", [JSON.stringify(e)]);
  } finally {
    conn.close();
  }
  h.write(h.entry());
  await h.tick();
  expect(h.rows()).toMatchObject([{ child: null, refusal: "flaky" }]);
  expect(h.calls).toMatchObject({ submit: 0, inspect: 0 });
}, 60000);

test("another pending check writes no row until it turns green", async () => {
  const h = await harness();
  h.verdict = "wait";
  h.write(h.entry());
  await h.tick();
  await h.tick();
  expect(tables(h)).toEqual([]);
  expect(h.calls).toMatchObject({ inspect: 2, submit: 0, observe: 2 });
  h.verdict = "eligible";
  expect(await h.tick()).toMatchObject({ correction: { state: "executing" } });
  expect(h.calls.submit).toBe(1);
}, 60000);

test("the rolling quota counts pickups and correction children without writing a row", async () => {
  const h = await harness();
  const conn = h.f.db();
  try {
    for (const n of [1, 2, 3]) {
      const id = queueSubmit(
        conn,
        { ...JSON.parse(h.jobs()[0]!.request), instruction: `other work ${String(n)}` },
        "included-openai",
      );
      conn.run("INSERT INTO pickups VALUES(?,?,?,?)", [
        `rule-${String(n)}`,
        "r",
        `fp-${String(n)}`,
        id,
      ]);
    }
  } finally {
    conn.close();
  }
  h.write(h.entry());
  await h.tick();
  expect(tables(h)).toEqual([]);
  expect(h.calls.submit).toBe(0);
}, 60000);

test("atomic single child: an aborted insert leaves no orphan job; repeated ticks submit once", async () => {
  const h = await harness();
  const conn = h.f.db();
  try {
    initCorrections(conn);
    conn.run(
      "CREATE TRIGGER abort_child BEFORE INSERT ON delivery_corrections WHEN new.child IS NOT NULL BEGIN SELECT RAISE(ABORT,'crash'); END",
    );
  } finally {
    conn.close();
  }
  h.write(h.entry());
  await h.tick();
  expect(h.calls.submit).toBe(1);
  expect(h.jobs()).toHaveLength(1);
  expect(h.rows()).toEqual([]);
  h.query("DROP TRIGGER abort_child");
  await h.tick();
  await h.tick();
  await h.tick();
  expect(h.calls.submit).toBe(2);
  expect(h.jobs()).toHaveLength(2);
  expect(h.jobs()[1]).toMatchObject({ state: "pending" });
  expect(h.rows()).toMatchObject([{ child: h.jobs()[1]!.id }]);
  expect(h.query("SELECT 1 FROM delivery_revisions")).toEqual([]);
}, 60000);

test("a pre-existing job with the expected id is refused as duplicate", async () => {
  const h = await harness();
  const e = h.entry();
  const original = h.jobs()[0]!;
  const conn = h.f.db();
  try {
    queueSubmit(conn, correctionRequest(original.request, h.code, e), "included-openai");
  } finally {
    conn.close();
  }
  h.write(e);
  await h.tick();
  expect(h.rows()).toMatchObject([{ child: null, refusal: "duplicate" }]);
  expect(h.calls.submit).toBe(0);
  expect(h.jobs()).toHaveLength(2);
}, 60000);

test("child request equals the original except instruction", async () => {
  const h = await harness();
  h.write(h.entry());
  await h.tick();
  const [original, child] = h.jobs();
  const { instruction, ...rest } = JSON.parse(child!.request) as Record<string, unknown>;
  const { instruction: base, ...same } = JSON.parse(original!.request) as Record<string, unknown>;
  expect(rest).toEqual(same);
  const lines = String(instruction).split("\n");
  expect(lines[0]).toBe(String(base));
  expect(JSON.parse(lines.at(-1)!)).toEqual({
    ticket: "1".repeat(32),
    check: "unit tests",
    finding,
    previous: h.code,
  });
  expect(excluded(String(instruction))).toBe(false);
  expect(String(instruction)).not.toContain("milliseconds', ()");
  expect(String(instruction)).not.toMatch(/##\[|::error|https?:/);
}, 60000);

test("an instruction over the review budget is refused as oversize", async () => {
  const h = await harness("export const value = " + "1 + ".repeat(800) + "1;\n");
  h.write(h.entry());
  await h.tick();
  expect(h.rows()).toMatchObject([{ child: null, refusal: "oversize" }]);
  expect(h.calls.submit).toBe(0);
}, 60000);

function register(h: Harness): void {
  const registry = join(h.f.storage, "projects.yaml");
  process.env.PENUMBRA_PROJECTS_YAML = registry;
  writeFileSync(
    registry,
    stringify({
      projects: [
        {
          project_id: h.f.p.project_id,
          root_path: h.f.root,
          remote: { kind: "github", repo: h.f.p.repo },
        },
      ],
    }),
  );
  h.f.git("remote", "add", "origin", "https://github.com/" + h.f.p.repo + ".git");
  writeFileSync(join(h.f.storage, "scoped-work", "delivery.json"), JSON.stringify([h.f.p]), {
    mode: 0o600,
  });
}

async function drain(h: Harness): Promise<number> {
  let dispatched = 0;
  const q = openWorkQueue(h.f.storage);
  try {
    await q.drain(
      () => "included-openai",
      () => Promise.resolve(new Set(["included-openai-executor-acp"])),
      () => {
        dispatched++;
        return Promise.reject(new Error("dispatch stopped by test"));
      },
    );
  } finally {
    q.close();
  }
  return dispatched;
}

test("an intact authorization passes the drain claim", async () => {
  const h = await harness();
  register(h);
  h.write(h.entry());
  await h.tick();
  expect(await drain(h)).toBe(1);
  expect(h.jobs()[1]).toMatchObject({ state: "unconfirmed" });
}, 60000);

for (const revocation of ["deleted", "edited", "expired"] as const) {
  test(`claim race: an authorization ${revocation} between submit and claim`, async () => {
    const h = await harness();
    register(h);
    h.write(h.entry({ expires: t0 + 60_000 }));
    await h.tick();
    const file = join(h.f.storage, "scoped-work", "corrections.json");
    if (revocation === "deleted") rmSync(file);
    else if (revocation === "edited")
      h.write(h.entry({ expires: t0 + 60_000, finding: finding.replace("seconds", "minutes") }));
    else setSystemTime(new Date(t0 + 60_001));
    expect(await drain(h)).toBe(0);
    expect(h.jobs()[1]).toMatchObject({ state: "blocked" });
    const review = h.f.counts.review;
    const observed = h.calls.observe;
    expect(await h.tick()).toMatchObject({ state: "failed", correction: { state: "revoked" } });
    await h.tick();
    expect(h.calls.observe).toBeGreaterThan(observed);
    expect(h.f.counts.review).toBe(review);
    expect(h.calls.submit).toBe(1);
  }, 60000);
}
