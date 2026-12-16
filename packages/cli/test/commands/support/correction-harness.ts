import type { Database } from "bun:sqlite";

import { expect, setSystemTime } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { deliver, deliveryStatus, type Runtime } from "@src/commands/chain-delivery.js";
import { parseWork } from "@src/commands/chain-work.js";
import type {
  CorrectionPush,
  Inspection,
  Publication,
  PullView,
  Verdict,
} from "@src/commands/delivery-correction-github.js";
import { type CorrectionEntry, loadCorrections } from "@src/commands/delivery-correction-policy.js";

import { type Evidence, type Fixture, fixture, type Published } from "./delivery-fixture.js";

export const t0 = 1_900_000_000_000;
export const finding = "The duration helper returns seconds where milliseconds are expected.";
export const regression = "import { test } from 'bun:test';\ntest('milliseconds', () => {});\n";
export const corrected = "export const value = 2;\n";

type ReviewInput = Parameters<Runtime["review"]>[1];
type Observation = ReturnType<NonNullable<Runtime["observe"]>>;

export interface Outcomes {
  acceptanceOld: boolean;
  regressionOld: boolean;
  regressionNew: boolean;
  acceptanceNew: boolean;
}

export interface CorrectionHarness {
  f: Fixture;
  code: string;
  calls: {
    submit: number;
    inspect: number;
    observe: number;
    review: number;
    gates: number;
    publish: number;
  };
  verdict: Verdict;
  branchHead?: string;
  prState?: string;
  inspectError?: Error;
  observation: Observation | Error;
  publish: (input: CorrectionPush, stillAuthorized: () => boolean) => Publication;
  outcomes: Outcomes;
  reviews: ReviewInput[];
  review: (input: ReviewInput, link: (handoff: string) => void) => Promise<"approve" | "revise">;
  onGates: (cwd: string) => void;
  observed: string[];
  original: () => string;
  entry: (override?: Partial<CorrectionEntry>) => CorrectionEntry;
  write: (...entries: CorrectionEntry[]) => void;
  tick: () => Promise<Evidence | undefined>;
  correction: () => Record<string, unknown> & { state: string };
  child: () => string;
  query: <T>(sql: string, ...args: string[]) => T[];
}

function first<T>(rows: T[]): T {
  const [row] = rows;
  if (row === undefined) throw new Error("missing row");
  return row;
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

function runtime(h: CorrectionHarness, conn: Database): Runtime {
  const { f } = h;
  return {
    ...f.rt,
    accept: (code, suite): boolean => {
      const old = code === h.code;
      if (suite === "trusted test")
        return old ? h.outcomes.acceptanceOld : h.outcomes.acceptanceNew;
      return old ? h.outcomes.regressionOld : h.outcomes.regressionNew;
    },
    submit: (request, lane): string => {
      h.calls.submit++;
      return queueSubmit(conn, request, lane);
    },
    observe: (pr): Observation => {
      h.calls.observe++;
      h.observed.push(pr.commit);
      if (h.observation instanceof Error) throw h.observation;
      return h.observation;
    },
    review: async (_, input, link): ReturnType<Runtime["review"]> => {
      h.calls.review++;
      h.reviews.push(input);
      const verdict = await h.review(input, link);
      return {
        agent: input.agent,
        handoff_id: "child-review",
        digest: input.digest,
        verdict,
        reason: "diff-1.md:1 meets the corrected requirement",
      };
    },
    gates: (p, cwd, admit): void => {
      h.calls.gates++;
      admit();
      h.onGates(cwd);
    },
    correction: {
      load: loadCorrections,
      now: () => Date.now(),
      inspect: (input): Inspection => {
        h.calls.inspect++;
        if (h.inspectError) throw h.inspectError;
        return {
          verdict: h.verdict,
          baseHead: f.base,
          branchHead: h.branchHead ?? input.failed,
          pr: { state: h.prState } as PullView,
        };
      },
      publish: (input, stillAuthorized): Publication => {
        h.calls.publish++;
        return h.publish(input, stillAuthorized);
      },
    },
  };
}

export async function correctionHarness(
  code = "export const value = 1;\n",
  setup: (f: Fixture) => void = () => undefined,
): Promise<CorrectionHarness> {
  const f = await fixture(code);
  f.p.requiredChecks = ["unit tests"];
  setup(f);
  const publish = f.rt.publish;
  f.rt.publish = (input): Published => ({ ...publish(input), ci: "failed" });
  setSystemTime(new Date(t0));
  expect((await f.tick())?.state).toBe("failed");
  const deliveryRow = (): { branch: string; commit: string; number: number } =>
    JSON.parse(h.original()) as { branch: string; commit: string; number: number };
  const h: CorrectionHarness = {
    f,
    code,
    calls: { submit: 0, inspect: 0, observe: 0, review: 0, gates: 0, publish: 0 },
    verdict: "eligible",
    observation: "failed",
    publish: (): never => {
      throw new Error("unexpected GitHub write");
    },
    outcomes: {
      acceptanceOld: true,
      regressionOld: false,
      regressionNew: true,
      acceptanceNew: true,
    },
    reviews: [],
    review: (_, link) => {
      link("child-review");
      return Promise.resolve("approve");
    },
    onGates: () => undefined,
    observed: [],
    original: () =>
      first(h.query<{ evidence: string }>("SELECT evidence FROM deliveries")).evidence,
    entry: (override = {}) => {
      const row = deliveryRow();
      return {
        branch: row.branch,
        check: "unit tests",
        expires: t0 + 86_400_000,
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
      try {
        await deliver(conn, f.storage, [f.p], runtime(h, conn));
        return deliveryStatus(conn).find((r) => r.id === f.id);
      } finally {
        conn.close();
      }
    },
    correction: () => {
      const rows = h.query<{ evidence: string }>(
        "SELECT evidence FROM delivery_corrections ORDER BY rowid",
      );
      return JSON.parse(first(rows.reverse()).evidence) as Record<string, unknown> & {
        state: string;
      };
    },
    child: () =>
      first(
        h.query<{ child: string }>(
          "SELECT child FROM delivery_corrections WHERE child IS NOT NULL",
        ),
      ).child,
    query: <T>(sql: string, ...args: string[]): T[] => {
      const conn = f.db();
      try {
        return conn.query<T, string[]>(sql).all(...args);
      } finally {
        conn.close();
      }
    },
  };
  return h;
}

export interface Completion {
  code?: string;
  receipt?: Record<string, unknown>;
  companion?: boolean;
}

export function completeChild(h: CorrectionHarness, options: Completion = {}): string {
  const { f } = h;
  const id = h.child();
  const code = options.code ?? corrected;
  const worktree = join(f.storage, "implementations/child-" + id.slice(0, 12) + "/worktree");
  f.git("worktree", "add", "--detach", worktree, f.base);
  writeFileSync(join(worktree, f.target), code);
  const receipt = {
    project_id: f.p.project_id,
    agent: "included-openai-executor-acp",
    base: f.base,
    target: f.target,
    sha256: Bun.SHA256.hash(code, "hex"),
    status: "ready_for_review",
    worktree,
    handoff_id: "exec-child",
    handoff_ids: ["exec-child"],
    ...options.receipt,
  };
  writeFileSync(join(worktree, "..", "receipt.json"), JSON.stringify(receipt));
  if (options.companion)
    writeFileSync(
      join(f.storage, "scoped-work", id + ".json"),
      JSON.stringify({ title: "feat: add a companion", files: [] }),
      { mode: 0o600 },
    );
  const conn = f.db();
  try {
    conn.run("UPDATE jobs SET state='completed',receipt=?,handoff_id=? WHERE id=?", [
      JSON.stringify({ ...receipt, actions: ["read", "test"] }),
      "exec-child",
      id,
    ]);
  } finally {
    conn.close();
  }
  return id;
}

export async function submitted(h: CorrectionHarness): Promise<void> {
  h.write(h.entry());
  expect(await h.tick()).toMatchObject({ correction: { state: "executing" } });
}
