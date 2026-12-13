import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type { Policy } from "./delivery-policy.js";

import { checkSources } from "./chain-watch.js";
import { parseWork } from "./chain-work.js";

export const hash = (s: string): string => Bun.SHA256.hash(s, "hex");
export function requireProof(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid delivery evidence");
}
export interface Queued {
  id: string;
  project_id: string;
  request: string;
  agent: string;
  receipt: string;
  handoff_id: string;
  lane: string;
  rule: string | null;
}
export function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { HOME: homedir(), PATH: process.env.PATH, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    stdin: "ignore",
    timeout: 120000,
    maxBuffer: 1024 * 1024,
  });
  if (!r.success) throw new Error("Delivery Git operation failed");
  return r.stdout.toString();
}
interface Attachment {
  path: string;
  original: string | null;
  content: string;
}
interface Bundle {
  title: string;
  files: Attachment[];
}
function regular(path: string, max = 64000): string {
  const st = lstatSync(path);
  requireProof(realpathSync(path) === path && st.isFile() && st.nlink === 1 && st.size <= max);
  const data = readFileSync(path, "utf8");
  requireProof(!data.includes("\uFFFD") && !data.includes("\0"));
  return data;
}
function bundle(storage: string, id: string, target: string): Bundle {
  const path = join(storage, "scoped-work", id + ".json");
  if (!existsSync(path))
    return { title: "feat: add " + String(target.split("/").pop()), files: [] };
  const st = lstatSync(path);
  requireProof(st.uid === process.getuid?.() && !(st.mode & 0o077));
  const b = JSON.parse(regular(path)) as Bundle;
  requireProof(
    /^[a-z][a-z()/-]*: [a-zA-Z0-9 .,()-]{5,85}$/.test(b.title) &&
      Array.isArray(b.files) &&
      b.files.length <= 3,
  );
  const paths = new Set([target]);
  for (const f of b.files) {
    requireProof(
      !paths.has(f.path) &&
        /^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*\.ts$/.test(f.path) &&
        dirname(f.path) === dirname(target) &&
        typeof f.content === "string" &&
        f.content.length > 0 &&
        !f.content.includes("\0") &&
        (f.original === null || /^[a-f0-9]{64}$/.test(f.original)),
    );
    paths.add(f.path);
  }
  return b;
}
export interface Candidate {
  job: ReturnType<typeof parseWork>;
  code: string;
  acceptance: string;
  target: string;
  b: Bundle;
  reviewer: string;
  sha: string;
  binding: string;
}
export function candidate(storage: string, q: Queued, p: Policy): Candidate {
  const j = parseWork(JSON.parse(q.request));
  const r = JSON.parse(q.receipt) as {
    worktree: string;
    status: string;
    agent: string;
    project_id: string;
    base: string;
    target: string;
    sha256: string;
    handoff_id: string;
    handoff_ids: string[];
    actions: string[];
  };
  const { target, acceptance } = j;
  const provider = /^included-(openai|anthropic)-executor-acp$/.exec(q.agent)?.[1];
  requireProof(
    hash(q.request) === q.id &&
      provider &&
      q.lane === "included-" + provider &&
      j.role === "executor" &&
      target &&
      acceptance &&
      j.project_id === q.project_id &&
      q.project_id === p.project_id &&
      j.agent === q.agent &&
      r.status === "ready_for_review" &&
      r.agent === j.agent &&
      r.project_id === j.project_id &&
      r.target === target &&
      r.base === j.base &&
      r.handoff_id &&
      r.handoff_id === q.handoff_id &&
      r.handoff_ids.length === 1 &&
      r.handoff_ids[0] === r.handoff_id &&
      r.actions.at(-1) === "test" &&
      r.actions.length >= 2 &&
      r.actions.length <= j.maxTurns,
  );
  const folder = dirname(r.worktree);
  requireProof(
    dirname(folder) === join(storage, "implementations") &&
      r.worktree === join(folder, "worktree") &&
      git(r.worktree, "rev-parse", "HEAD").trim() === j.base &&
      git(p.root, "worktree", "list", "--porcelain").includes(
        "worktree " + r.worktree + "\nHEAD " + j.base + "\ndetached\n",
      ),
  );
  const disk = JSON.parse(regular(join(folder, "receipt.json"))) as Record<string, unknown>;
  const { actions: _, ...bound } = r;
  requireProof(
    Object.entries(bound).every(([k, v]) => JSON.stringify(disk[k]) === JSON.stringify(v)),
  );
  const code = regular(join(r.worktree, target), 20000);
  requireProof(hash(code) === r.sha256);
  const b = bundle(storage, q.id, target);
  checkSources([
    [target, code],
    ["instruction.ts", j.instruction],
    ["title.ts", b.title],
    ...b.files.map((f): [string, string] => [f.path, f.content]),
  ]);
  const reviewer = "included-" + (provider === "openai" ? "anthropic" : "openai") + "-reviewer-acp";
  return {
    job: j,
    code,
    acceptance,
    target,
    b,
    reviewer,
    sha: r.sha256,
    binding: hash(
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
    ),
  };
}

export function prepare(
  storage: string,
  p: Policy,
  id: string,
  c: Candidate,
  base: string,
): { cwd: string; patch: string; context: string } {
  const { job, target, code, b } = c;
  requireProof(/^[a-f0-9]{40}$/.test(base));
  const read = (...args: string[]): string => git(p.root, ...args);
  try {
    read("cat-file", "-e", base + "^{commit}");
  } catch {
    read(
      "-c",
      "credential.helper=",
      "-c",
      "credential.helper=!gh auth git-credential",
      "-c",
      "http.followRedirects=false",
      "fetch",
      "--no-write-fetch-head",
      "--no-tags",
      "https://github.com/" + p.repo + ".git",
      "refs/heads/" + p.baseBranch,
    );
    read("cat-file", "-e", base + "^{commit}");
  }
  const sources = job.files.map((file): [string, string] => {
    const ls = (rev: string): string => read("ls-tree", rev, "--", file);
    const entry = ls(base);
    requireProof(/^100(?:644|755) blob /.test(entry) && entry === ls(job.base));
    return [file, read("show", base + ":" + file)];
  });
  checkSources(sources);
  const context = sources.map(([path, text]) => path + "\n" + text).join("\n");
  const parent = join(storage, "scoped-work", "trees");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  requireProof(realpathSync(parent) === parent);
  const cwd = join(parent, id);
  const files = [
    {
      path: target,
      content: code,
      original: job.files.includes(target) ? hash(read("show", job.base + ":" + target)) : null,
    },
    ...b.files,
  ];
  if (!existsSync(cwd)) read("worktree", "add", "--detach", cwd, base);
  requireProof(
    realpathSync(cwd) === cwd &&
      read("worktree", "list", "--porcelain").includes(
        "worktree " + cwd + "\nHEAD " + base + "\ndetached\n",
      ),
  );
  stageFiles(files, cwd, base, read);
  git(cwd, "add", "--", ...files.map((f) => f.path));
  const patch = diff(cwd, base);
  requireProof(
    patch &&
      git(cwd, "diff", "--cached", "--name-only", base).trim() ===
        files
          .map((f) => f.path)
          .sort()
          .join("\n"),
  );
  for (const f of files) requireProof(git(cwd, "show", ":" + f.path) === f.content);
  return { cwd, patch, context };
}
export function diff(cwd: string, base: string, commit?: string): string {
  return git(
    cwd,
    "diff",
    "--no-ext-diff",
    "--text",
    "--no-textconv",
    "--no-color",
    "--no-renames",
    "--full-index",
    ...(commit ? [base, commit] : ["--cached", base]),
  );
}
export function intact(cwd: string, base: string, digest: string, commit?: string): void {
  requireProof(
    realpathSync(cwd) === cwd &&
      git(cwd, "rev-parse", "--show-toplevel").trim() === cwd &&
      git(cwd, "rev-parse", "--abbrev-ref", "HEAD").trim() === "HEAD" &&
      git(cwd, "rev-parse", "HEAD").trim() === (commit ?? base),
  );
  requireProof(
    !git(cwd, "diff", "--name-only") &&
      !git(cwd, "ls-files", "--others", "--exclude-standard") &&
      hash(diff(cwd, base)) === digest,
  );
  if (commit)
    requireProof(
      git(cwd, "show", "-s", "--format=%P", commit).trim() === base &&
        hash(diff(cwd, base, commit)) === digest,
    );
}

function stageFiles(
  files: Attachment[],
  cwd: string,
  base: string,
  read: (...args: string[]) => string,
): void {
  for (const f of files) {
    const path = join(cwd, f.path);
    requireProof(realpathSync(dirname(path)) === dirname(path));
    const tree = read("ls-tree", base, "--", f.path);
    requireProof(
      f.original === null
        ? !tree
        : tree.startsWith("100644 blob ") && hash(read("show", base + ":" + f.path)) === f.original,
    );
    if (existsSync(path)) {
      const data = regular(path);
      if (data === f.content) continue;
      requireProof(hash(data) === f.original);
    }
    writeFileSync(path, f.content, { flag: f.original === null ? "wx" : "w", mode: 0o600 });
  }
}
