import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { deliver, deliveryStatus, type Runtime } from "@src/commands/chain-delivery.js";
import { openWorkQueue } from "@src/commands/chain-queue.js";

const dirs: string[] = [];
export function cleanupFixtures(): void {
  for (const path of dirs.splice(0)) rmSync(path, { force: true, recursive: true });
}
export type Evidence = ReturnType<typeof deliveryStatus>[number];
export type Review = ReturnType<Runtime["review"]>;
export type Admission = ReturnType<Runtime["acquire"]>;
export type Published = ReturnType<Runtime["publish"]>;
export interface Fixture {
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

function gitIn(root: string, home: string): (...args: string[]) => string {
  return (...args) => {
    const r = Bun.spawnSync(["git", ...args], {
      cwd: root,
      env: { HOME: home, PATH: process.env.PATH },
    });
    if (!r.success) throw new Error(String(r.stderr));
    return r.stdout.toString().trim();
  };
}

export async function fixture(
  code = "export const value = 1;\n",
  target = "src/value.ts",
  project = "one",
  shared?: string,
  agent = "included-openai-executor-acp",
  reviewer = "included-anthropic-reviewer-acp",
): Promise<Fixture> {
  const storage = shared ?? realpathSync(mkdtempSync(join(tmpdir(), "delivery-")));
  if (!shared) dirs.push(storage);
  const root = join(storage, "repo-" + project),
    worktree = join(storage, "implementations/job-" + project + "/worktree");
  mkdirSync(join(root, "src"), { recursive: true });
  const git = gitIn(root, storage);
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
    agent,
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
      expect(input.agent).toBe(reviewer);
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

export async function completedJob(f: Fixture, code: string, instruction: string): Promise<string> {
  const worktree = join(
    f.storage,
    "implementations/job-" + Bun.SHA256.hash(instruction, "hex").slice(0, 12) + "/worktree",
  );
  f.git("worktree", "add", "--detach", worktree, f.base);
  writeFileSync(join(worktree, f.target), code);
  const job = {
    project_id: f.p.project_id,
    agent: "included-openai-executor-acp",
    base: f.base,
    target: f.target,
    files: ["src/input.ts"],
    instruction,
    maxTurns: 3,
    acceptance: "trusted test",
  };
  const q = openWorkQueue(f.storage),
    lane = (): string => "included-openai",
    id = q.submit(job, lane);
  const receipt = {
    project_id: job.project_id,
    agent: job.agent,
    base: f.base,
    target: f.target,
    sha256: Bun.SHA256.hash(code, "hex"),
    status: "ready_for_review",
    worktree,
    handoff_id: "exec-" + id.slice(0, 8),
    handoff_ids: ["exec-" + id.slice(0, 8)],
  };
  writeFileSync(join(worktree, "..", "receipt.json"), JSON.stringify(receipt));
  await q.drain(
    lane,
    () => Promise.resolve(new Set([job.agent])),
    (_, link) => {
      link(receipt.handoff_id);
      return Promise.resolve({ ...receipt, actions: ["read", "test"] });
    },
  );
  q.close();
  return id;
}
