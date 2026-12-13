import { Database } from "bun:sqlite";
import { afterEach, expect, mock, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { deliver, deliveryStatus, type Runtime } from "@src/commands/chain-delivery.js";
import { openWorkQueue } from "@src/commands/chain-queue.js";
import { candidate, type Queued } from "@src/commands/delivery-tree.js";

const dirs: string[] = [];
afterEach(() => {
  for (const path of dirs.splice(0)) rmSync(path, { force: true, recursive: true });
});
type Evidence = ReturnType<typeof deliveryStatus>[number];
type Review = ReturnType<Runtime["review"]>;
type Admission = ReturnType<Runtime["acquire"]>;
type Published = ReturnType<Runtime["publish"]>;
interface Fixture {
  storage: string;
  root: string;
  id: string;
  p: Parameters<Runtime["validate"]>[0];
  git: (...args: string[]) => string;
  rt: Runtime;
  counts: { review: number; accept: number; gates: number; push: number };
  tick: () => Promise<Evidence | undefined>;
  db: () => Database;
  worktree: string;
  target: string;
  base: string;
}

async function fixture(
  code = "export const value = 1;\n",
  target = "src/value.ts",
  project = "one",
  shared?: string,
): Promise<Fixture> {
  const storage = shared ?? realpathSync(mkdtempSync(join(tmpdir(), "delivery-")));
  if (!shared) dirs.push(storage);
  const root = join(storage, "repo-" + project),
    worktree = join(storage, "implementations/job-" + project + "/worktree");
  mkdirSync(join(root, "src"), { recursive: true });
  const git = (...args: string[]): string => {
    const r = Bun.spawnSync(["git", ...args], {
      cwd: root,
      env: { HOME: storage, PATH: process.env.PATH },
    });
    if (!r.success) throw new Error(String(r.stderr));
    return r.stdout.toString().trim();
  };
  git("init", "-b", "main");
  git("config", "user.name", "Tester");
  git("config", "user.email", "test@example.invalid");
  writeFileSync(join(root, "src/input.ts"), "export const input = 1;\n");
  if (target.startsWith("packages/")) {
    mkdirSync(dirname(join(root, target)), { recursive: true });
    writeFileSync(join(root, dirname(target), "input.ts"), "export const input = 1;\n");
  }
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("worktree", "add", "--detach", worktree, base);
  writeFileSync(join(worktree, target), code);
  const job = {
    project_id: project,
    agent: "included-openai-executor-acp",
    base,
    target,
    files: ["src/input.ts"],
    instruction: "return a value",
    maxTurns: 3,
    acceptance: "trusted test",
  };
  const q = openWorkQueue(storage),
    lane = (): string => "included-openai",
    id = q.submit(job, lane);
  const receipt = {
    project_id: project,
    agent: job.agent,
    base,
    target,
    sha256: Bun.SHA256.hash(code, "hex"),
    status: "ready_for_review",
    worktree,
    handoff_id: "exec",
    handoff_ids: ["exec"],
  };
  writeFileSync(join(worktree, "..", "receipt.json"), JSON.stringify(receipt));
  await q.drain(
    lane,
    () => Promise.resolve(new Set([job.agent])),
    (_, link) => {
      link("exec");
      return Promise.resolve({ ...receipt, actions: ["read", "test"] });
    },
  );
  q.close();
  const p = {
    project_id: project,
    root,
    repo: "org/" + project,
    login: "operator",
    baseBranch: "main",
    jobs: [id],
    rules: [],
    commands: ["bun test"],
  };
  const counts = { review: 0, accept: 0, gates: 0, push: 0 };
  const rt: Runtime = {
    acquire: () => Promise.resolve({ ready: () => true, release: () => Promise.resolve() }),
    validate: () => undefined,
    head: () => base,
    accept: () => {
      counts.accept++;
      return true;
    },
    gates: () => {
      counts.gates++;
    },
    review: (_, input, link) => {
      counts.review++;
      link("review");
      expect(input.agent).toBe("included-anthropic-reviewer-acp");
      expect(input.diff).toContain("+" + code.trim());
      expect(input.context).toContain("export const input");
      return Promise.resolve({
        agent: input.agent,
        handoff_id: "review",
        digest: input.digest,
        verdict: "approve" as const,
        reason: "meets requirement",
      });
    },
    publish: (input) => {
      counts.push++;
      expect(git("show", input.commit + ":" + target)).toBe(code.trim());
      return { number: 21, url: "https://github.com/" + input.repo + "/pull/21", ci: "passed" };
    },
  };
  const db = (): Database => new Database(join(storage, "scoped-work/jobs.sqlite"));
  const tick = async (): Promise<Evidence | undefined> => {
    const conn = db();
    try {
      await deliver(conn, storage, [p], rt);
      return deliveryStatus(conn)[0];
    } finally {
      conn.close();
    }
  };
  return { storage, root, id, p, git, rt, counts, tick, db, worktree, target, base };
}
test("a completed receipt reaches an independently verified draft once across restarts", async () => {
  const f = await fixture();
  writeFileSync(join(f.root, "dirty"), "mine");
  expect(await f.tick()).toMatchObject({ state: "passed", number: 21 });
  expect(await f.tick()).toMatchObject({ state: "passed", number: 21 });
  expect(f.counts).toMatchObject({ review: 1, gates: 1, push: 1 });
  expect(f.counts.accept).toBeGreaterThanOrEqual(2);
  expect(f.git("status", "--porcelain")).toBe("?? dirty");
}, 60000);
test("auth failure after commit resumes without replaying inference or the hook", async () => {
  const f = await fixture(),
    publish = f.rt.publish;
  f.rt.publish = (): never => {
    throw new Error("auth");
  };
  const pending = await f.tick();
  expect(pending?.state).toBe("committed");
  f.rt.publish = publish;
  expect(await f.tick()).toMatchObject({ state: "passed", commit: pending?.commit });
  expect(f.counts.review).toBe(1);
}, 60000);
for (const state of ["unconfirmed", "refused", "running", "blocked"]) {
  test(
    state + " jobs never reach review",
    async () => {
      const f = await fixture(),
        db = f.db();
      db.run("update jobs set state=?", [state]);
      db.close();
      await f.tick();
      expect(f.counts.review).toBe(0);
      expect(f.counts.push).toBe(0);
    },
    60000,
  );
}
for (const reason of ["refused", "exhausted", "provider failure", "billing uncertain"]) {
  test(
    reason + " freezes review despite scheduler restart",
    async () => {
      const f = await fixture();
      f.rt.review = (): Review => {
        f.counts.review++;
        return Promise.reject(new Error(reason));
      };
      await f.tick();
      await f.tick();
      expect(f.counts.review).toBe(1);
      expect(f.counts.push).toBe(0);
    },
    60000,
  );
}
for (const failure of [
  "revision",
  "wrong reviewer",
  "diff",
  "mutation",
  "gate",
  "stale",
  "hook",
  "unverified",
  "repository",
]) {
  test(
    "no publication after " + failure,
    async () => {
      const f = await fixture(),
        review = f.rt.review;
      f.rt.review = async (...args): Review => {
        const r = await review(...args);
        if (failure === "revision") r.verdict = "revise";
        if (failure === "wrong reviewer") r.agent = "included-openai-executor-acp";
        if (failure === "diff") r.digest = "0".repeat(64);
        if (failure === "mutation") writeFileSync(join(f.worktree, f.target), "changed");
        if (failure === "stale") f.rt.head = (): string => "c".repeat(40);
        return r;
      };
      if (failure === "gate")
        f.rt.gates = (): never => {
          throw new Error("failed");
        };
      if (failure === "repository")
        f.rt.validate = (): never => {
          throw new Error("wrong repo");
        };
      if (failure === "hook")
        writeFileSync(join(f.root, ".git/hooks/pre-commit"), "#!/bin/sh\nexit 1\n", {
          mode: 0o700,
        });
      if (failure === "unverified") f.rt.accept = (): boolean => false;
      await f.tick();
      await f.tick();
      expect(f.counts.push).toBe(0);
      expect(f.counts.review).toBeLessThanOrEqual(1);
    },
    60000,
  );
}
test("sensitive paths and text cannot enter review", async () => {
  for (const f of [
    await fixture("export const password='x'"),
    await fixture("export const x = 2", "src/secrets.ts"),
  ]) {
    await f.tick();
    expect(f.counts.review).toBe(0);
  }
}, 60000);

for (const phase of ["before", "after"]) {
  test(
    "temporary authentication loss " + phase + " review resumes without another model call",
    async () => {
      const f = await fixture();
      const head = f.rt.head;
      f.rt.head = (p): string => {
        if (phase === "before" || f.counts.review) throw new Error("auth");
        return head(p);
      };
      await f.tick();
      expect(f.counts.review).toBe(phase === "before" ? 0 : 1);
      expect(f.counts.push).toBe(0);
      f.rt.head = head;
      const resumed = await f.tick();
      expect(resumed).toMatchObject({ state: "passed", number: 21 });
      expect(f.counts).toMatchObject({ review: 1, gates: 1, push: 1 });
      const db = f.db();
      try {
        const identity = db
          .query<{ identity: string }, [string]>("SELECT identity FROM deliveries WHERE job=?")
          .get(f.id);
        expect(identity?.identity).toBe(
          Bun.SHA256.hash(JSON.stringify([f.p.repo, resumed?.digest]), "hex"),
        );
      } finally {
        db.close();
      }
    },
    60000,
  );
}

test("authorization revoked during review prevents further gates and publication", async () => {
  const f = await fixture();
  const review = f.rt.review;
  let validations = 0;
  f.rt.review = async (...args): Review => {
    const decision = await review(...args);
    f.rt.validate = (): never => {
      validations++;
      throw new Error("revoked policy");
    };
    return decision;
  };
  await f.tick();
  expect(validations).toBeGreaterThan(0);
  expect(f.counts).toMatchObject({ review: 1, gates: 0, push: 0 });
}, 60000);

test("a changed receipt in one project cannot stall another project in the same queue", async () => {
  const broken = await fixture();
  const other = await fixture(undefined, undefined, "two", broken.storage);
  writeFileSync(join(broken.worktree, broken.target), "changed");
  const db = other.db();
  try {
    await deliver(db, other.storage, [broken.p, other.p], other.rt);
    const rows = deliveryStatus(db);
    expect(rows.find((r) => r.id === broken.id)?.commit).toBeFalsy();
    expect(rows.find((r) => r.id === other.id)).toMatchObject({
      project_id: "two",
      repo: "org/two",
      state: "passed",
      url: "https://github.com/org/two/pull/21",
    });
    expect(other.counts).toMatchObject({ review: 1, gates: 1, push: 1 });
  } finally {
    db.close();
  }
}, 60000);

for (const ci of ["passed", "failed"] as const) {
  test(
    "pending CI is observed across restart and " + ci + " CI stops automatic publication",
    async () => {
      const f = await fixture();
      const publish = f.rt.publish;
      f.rt.publish = (input): Published => ({ ...publish(input), ci: "pending" });
      const initial = await f.tick();
      expect(initial).toMatchObject({ number: 21, state: "pending" });
      expect(await f.tick()).toEqual(initial);
      f.rt.observe = (): typeof ci => ci;
      expect(await f.tick()).toMatchObject({ number: 21, commit: initial?.commit, state: ci });
      expect(await f.tick()).toMatchObject({ number: 21, commit: initial?.commit, state: ci });
      expect(f.counts).toMatchObject({ review: 1, gates: 1, push: 1 });
    },
    60000,
  );
}

test("interrupted revision receipt cannot orphan a runnable child", async () => {
  const f = await fixture();
  const review = f.rt.review;
  f.rt.review = async (...args): Review => ({ ...(await review(...args)), verdict: "revise" });
  const db = f.db();
  try {
    deliveryStatus(db);
    db.run(
      "CREATE TRIGGER lose_verdict BEFORE UPDATE ON deliveries WHEN json_extract(new.evidence,'$.state')='revise' BEGIN SELECT RAISE(ABORT,'crash'); END",
    );
    f.rt.submit = (): string => {
      db.run("UPDATE jobs SET updated=1 WHERE id=?", [f.id]);
      return "f".repeat(64);
    };
    await deliver(db, f.storage, [f.p], f.rt);
    expect(db.query("SELECT 1 FROM jobs WHERE updated=1").get()).toBeNull();
    expect(db.query("SELECT 1 FROM delivery_revisions").get()).toBeNull();
    expect(f.counts.push).toBe(0);
  } finally {
    db.close();
  }
}, 60000);

test("Git binary attributes cannot hide candidate lines from review", async () => {
  const f = await fixture();
  writeFileSync(join(f.root, ".git/info/attributes"), "*.ts -diff\n");
  expect(await f.tick()).toMatchObject({ state: "passed" });
}, 60000);

test("identical submissions are recorded once without repeated review or acceptance", async () => {
  const f = await fixture();
  const db = f.db();
  try {
    const row = db.query<{ request: string }, []>("SELECT request FROM jobs").get()!;
    const original = JSON.parse(row.request) as Record<string, unknown>;
    const next = { ...original, instruction: "second brief for same patch" };
    const request = JSON.stringify(next, Object.keys(next).sort());
    const id = Bun.SHA256.hash(request, "hex");
    db.run(
      "INSERT INTO jobs SELECT ?,agent,lane,project_id,state,created,updated,?,receipt,handoff_id FROM jobs",
      [id, request],
    );
    f.p.jobs.push(id);
    await f.tick();
    const before = f.counts.accept;
    await f.tick();
    expect(f.counts.review).toBe(1);
    expect(f.counts.push).toBe(1);
    expect(f.counts.accept).toBe(before);
    expect(deliveryStatus(db).find((r) => r.id === id)?.state).toBe("duplicate");
  } finally {
    db.close();
  }
}, 60000);

const title = "fix(parser): reject unsupported values";
function companion(f: Fixture, data: unknown): void {
  writeFileSync(join(f.storage, "scoped-work", f.id + ".json"), JSON.stringify(data), {
    mode: 0o600,
  });
}

function queued(f: Fixture): Queued {
  const db = f.db();
  try {
    return db.query<Queued, [string]>("SELECT *, NULL AS rule FROM jobs WHERE id=?").get(f.id)!;
  } finally {
    db.close();
  }
}

test("operator Markdown precedes mandatory draft evidence without entering model prompts or status", async () => {
  const f = await fixture();
  const prBody = "## Summary\n\nReject unsupported input.\n\n- [x] Add parser coverage";
  companion(f, { title, files: [], prBody });
  const { review, publish } = f.rt;
  f.rt.review = async (...args): Review => {
    expect(JSON.stringify(args[1])).not.toContain("Add parser coverage");
    return await review(...args);
  };
  f.rt.publish = (input): Published => {
    expect(input.title).toBe(title);
    expect(input.body).toStartWith(prBody + "\n\nImplements");
    expect(input.body).toContain(input.commit);
    expect(input.body).toEndWith("Pending human review. No automatic merge.");
    expect(f.git("show", "-s", "--format=%s", input.commit)).toBe(title);
    return publish(input);
  };
  const row = await f.tick();
  expect(row?.state).toBe("passed");
  expect(JSON.stringify(row)).not.toContain("Add parser coverage");
}, 60000);

test("operator metadata and attachment formats reject unknown keys, sensitive and hidden text", async () => {
  const f = await fixture(),
    q = queued(f);
  const fields = { title, files: [] };
  for (const extra of [
    { branch: "other" },
    { files: [{ path: "src/value.test.ts", content: "export {};", original: null, extra: true }] },
    { title: [title] },
    { prBody: false },
    { prBody: "   " },
    { prBody: "x".repeat(8193) },
    { prBody: "credentials: password" },
    { prBody: "Private contact person@example.test" },
    { prBody: "summary\u001b[2K" },
    { prBody: "summary\u202e" },
    { prBody: "<!-- hide review evidence" },
    { prBody: "See /Users/tester/private.txt" },
  ]) {
    companion(f, { ...fields, ...extra });
    expect(() => candidate(f.storage, q, f.p)).toThrow();
  }
}, 60000);

test("legacy companion hashes are unchanged and a changed template invalidates the review", async () => {
  const f = await fixture(),
    q = queued(f);
  const b = { title, files: [] };
  companion(f, b);
  const p = f.p;
  expect(candidate(f.storage, q, p).binding).toBe(
    Bun.SHA256.hash(
      JSON.stringify([
        q.id,
        q.receipt,
        q.handoff_id,
        q.rule,
        p.root,
        p.repo,
        p.baseBranch,
        p.login,
        p.commands,
        p.testPorts ?? [],
        b,
      ]),
      "hex",
    ),
  );
  companion(f, { ...b, prBody: "Original summary." });
  const review = f.rt.review;
  f.rt.review = async (...args): Review => {
    const result = await review(...args);
    companion(f, { ...b, prBody: "Changed summary." });
    return result;
  };
  expect((await f.tick())?.state).toBe("invalid");
  expect(f.counts.push).toBe(0);
}, 60000);

test("workspace implementation includes its own reviewed package regression test in the commit", async () => {
  const f = await fixture(undefined, "packages/parser/src/lib/value.ts");
  const path = "packages/parser/test/lib/value.test.ts";
  const content = "export const regression = true;\n";
  companion(f, { title, files: [{ path, original: null, content }] });
  const review = f.rt.review;
  f.rt.review = async (...args): Review => {
    expect(args[1].diff).toContain(path);
    expect(args[1].diff).toContain("+" + content.trim());
    return await review(...args);
  };
  const row = await f.tick();
  expect(row?.state).toBe("passed");
  expect(f.git("show", String(row?.commit) + ":" + path)).toBe(content.trim());
}, 60000);

test("workspace test permission excludes other packages, non-tests, traversal and non-src targets", async () => {
  const f = await fixture(undefined, "packages/parser/src/lib/value.ts"),
    q = queued(f);
  for (const path of [
    "packages/another/test/value.test.ts",
    "packages/parser/src/value.test.ts",
    "packages/parser/tests/value.test.ts",
    "packages/parser/test/value.ts",
    "packages/parser/test/../value.test.ts",
    "packages/parser/test/value.test.tsx",
    "packages/parser/test/fixtures/value.test.ts",
  ]) {
    companion(f, { title, files: [{ path, original: null, content: "export {};" }] });
    expect(() => candidate(f.storage, q, f.p)).toThrow();
  }
  const nonSrc = await fixture(undefined, "packages/parser/tools/value.ts");
  companion(nonSrc, {
    title,
    files: [{ path: "packages/parser/test/value.test.ts", original: null, content: "export {};" }],
  });
  expect(() => candidate(nonSrc.storage, queued(nonSrc), nonSrc.p)).toThrow();
}, 60000);

test("workspace test staging refuses symlink parents before creating any nested directory", async () => {
  const f = await fixture(undefined, "packages/parser/src/lib/value.ts");
  const tree = join(f.storage, "scoped-work", "trees", f.id);
  f.git("worktree", "add", "--detach", tree, f.base);
  symlinkSync(f.root, join(tree, "packages/parser/test"));
  companion(f, {
    title,
    files: [
      { path: "packages/parser/test/escaped/value.test.ts", original: null, content: "export {};" },
    ],
  });
  await f.tick();
  expect(f.counts.review).toBe(0);
  expect(existsSync(join(f.root, "escaped"))).toBe(false);
}, 60000);

test("a revision must not silently drop explicit per-job metadata", async () => {
  const f = await fixture();
  const review = f.rt.review;
  f.rt.review = async (...args): Review => ({ ...(await review(...args)), verdict: "revise" });
  let submissions = 0;
  f.rt.submit = (): string => {
    submissions++;
    return "a".repeat(64);
  };
  companion(f, { title, files: [], prBody: "Operator summary." });
  expect((await f.tick())?.state).toBe("revise");
  expect(submissions).toBe(0);
  expect(f.counts.push).toBe(0);
}, 60000);

test("commit and publication hooks use the same pinned runtime as verification", async () => {
  const f = await fixture();
  const bin = join(f.storage, "pinned");
  mkdirSync(bin);
  writeFileSync(join(bin, "bun"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  f.p.commands = [join(bin, "bun") + " test"];
  writeFileSync(
    join(f.root, ".git/hooks/pre-commit"),
    '#!/bin/sh\ntest "$(command -v bun)" = "' + bin + '/bun" && bunx --version\n',
    { mode: 0o700 },
  );
  const publish = f.rt.publish;
  f.rt.publish = (input): Published => {
    expect(input.hookBin).toBe(bin);
    return publish(input);
  };
  expect((await f.tick())?.state).toBe("passed");
}, 60000);

test("late CI changes and lost reads on a confirmed draft never return to publication", async () => {
  const f = await fixture();
  const first = await f.tick();
  expect(first?.state).toBe("passed");
  f.rt.observe = (): never => {
    throw new Error("no access");
  };
  expect((await f.tick())?.state).toBe("unavailable");
  f.rt.observe = (p): "passed" => {
    expect(p.commit).toBe(first?.commit ?? "missing");
    expect(p.number).toBe(21);
    return "passed";
  };
  expect((await f.tick())?.state).toBe("passed");
  f.rt.observe = (): "failed" => "failed";
  expect((await f.tick())?.state).toBe("failed");
  expect(f.counts).toMatchObject({ review: 1, gates: 1, push: 1 });
}, 60000);

for (const end of ["closed", "merged", "changed"] as const) {
  test(
    "failed CI holds publication through reruns until the draft is " + end,
    async () => {
      const f = await fixture();
      const publish = f.rt.publish;
      f.rt.publish = (input): Published => ({ ...publish(input), ci: "failed" });
      const failed = await f.tick();
      expect(failed?.state).toBe("failed");
      const counts = { ...f.counts };
      const observed: string[] = [];
      for (const latest of ["unavailable", "pending", "passed", "failed", "passed"] as const) {
        f.rt.observe = (pr): "pending" | "failed" | "passed" => {
          observed.push([pr.number, pr.commit, pr.branch, pr.url].join("/"));
          if (latest === "unavailable") throw new Error("lost read");
          return latest;
        };
        const held = await f.tick();
        expect(held).toMatchObject({
          state: "failed",
          ciFailure: { at: failed?.updated, latest },
        });
        expect(await f.tick()).toEqual(held);
      }
      expect(observed).toEqual(
        Array<string>(10).fill([21, failed?.commit, failed?.branch, failed?.url].join("/")),
      );
      f.rt.observe = (): typeof end => end;
      const final = await f.tick();
      expect(final).toMatchObject({
        state: end,
        ciFailure: { at: failed?.updated, latest: "passed" },
      });
      f.rt.observe = (): "passed" => {
        observed.push("unexpected read");
        return "passed";
      };
      expect(await f.tick()).toEqual(final);
      expect(observed).toHaveLength(10);
      expect(f.counts).toEqual(counts);
    },
    60000,
  );
}

test("a failed draft from an older release retains the original failure time", async () => {
  const f = await fixture();
  await f.tick();
  const db = f.db();
  try {
    db.run("UPDATE deliveries SET evidence=json_set(evidence,'$.state','failed','$.updated',123)");
  } finally {
    db.close();
  }
  f.rt.observe = (): "passed" => "passed";
  expect(await f.tick()).toMatchObject({
    state: "failed",
    ciFailure: { at: 123, latest: "passed" },
  });
  expect(f.counts).toMatchObject({ review: 1, gates: 1, push: 1 });
}, 60000);

test("busy heavy admission and memory pressure defer without repeating review", async () => {
  const f = await fixture();
  let capacity = false;
  const release = mock(() => Promise.resolve());
  f.rt.acquire = (): Admission => Promise.resolve(null);
  expect(await f.tick()).toMatchObject({ state: "approved", deferred: "capacity" });
  f.rt.acquire = (): Admission => Promise.resolve({ ready: () => capacity, release });
  expect(await f.tick()).toMatchObject({ state: "approved", deferred: "capacity" });
  expect(f.counts).toMatchObject({ review: 1, gates: 0, push: 0 });
  capacity = true;
  const gates = f.rt.gates;
  f.rt.gates = (...args): void => {
    gates(...args);
    capacity = false;
  };
  expect(await f.tick()).toMatchObject({ state: "verified", deferred: "capacity" });
  expect(f.counts.push).toBe(0);
  capacity = true;
  const result = await f.tick();
  expect(result?.state).toBe("passed");
  expect(result?.deferred).toBeUndefined();
  expect(f.counts).toMatchObject({ review: 1, gates: 1, push: 1 });
  expect(release).toHaveBeenCalledTimes(3);
}, 60000);

test("an unreadable pressure probe defers and later work still checks the receipt", async () => {
  const f = await fixture();
  f.rt.acquire = (): Admission =>
    Promise.resolve({
      ready: () => {
        throw new Error("no sample");
      },
      release: () => Promise.resolve(),
    });
  expect(await f.tick()).toMatchObject({ state: "approved", deferred: "capacity" });
  writeFileSync(join(f.worktree, f.target), "changed");
  const row = await f.tick();
  expect(row?.state).toBe("blocked");
  expect(row?.deferred).toBeUndefined();
  expect(f.counts).toMatchObject({ review: 1, gates: 0, push: 0 });
}, 60000);
