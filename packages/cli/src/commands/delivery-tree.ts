import { hooklessGitArgv } from "@penumbra/core/worktree/git-hooks";
import { loadAgentChatConfig } from "@penumbra/daemon/agentchat-config";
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
import { withHookPath } from "./delivery-github.js";
import {
  deliveryProviders,
  parseScopedSeat,
  type ScopedSeat,
  scopedSeatName,
} from "./scoped-seat.js";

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
  return runGit(cwd, process.env.PATH, args);
}

export function commitWithHooks(cwd: string, bin: string, title: string): void {
  // The delivery lane deliberately runs the repository's own hooks as a
  // verification gate; the `git push` in delivery-github.ts commands() is the
  // other explicit exemption (its pre-push gate is the delivery check), and
  // every other delivery Git call goes through the fence.
  withHookPath(bin, (path) => runGit(cwd, path, ["commit", "-m", title], { hooks: true }));
}

function runGit(
  cwd: string,
  path: string | undefined,
  args: string[],
  opts: { hooks?: boolean } = {},
): string {
  const argv = opts.hooks === true ? args : hooklessGitArgv(args);
  const r = Bun.spawnSync(["git", ...argv], {
    cwd,
    env: { HOME: homedir(), PATH: path, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    stdin: "ignore",
    timeout: args[0] === "commit" ? 3600000 : 120000,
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
  prBody?: string;
  target?: string;
  files: Attachment[];
}
function regular(path: string, max = 64000): string {
  const st = lstatSync(path);
  requireProof(realpathSync(path) === path && st.isFile() && st.nlink === 1 && st.size <= max);
  const data = readFileSync(path, "utf8");
  requireProof(!data.includes("\uFFFD") && !data.includes("\0"));
  return data;
}
export function validateBody(text: string): void {
  requireProof(
    typeof text === "string" &&
      text.trim().length > 0 &&
      Buffer.byteLength(text) <= 8192 &&
      !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text.replaceAll("\n", "").replaceAll("\t", "")) &&
      !/<[!?a-z/]|(?:^|\n)[ \t]*(?:```|~~~)|file:\/\/|\/(?:Users|Volumes|home|private|tmp)\//i.test(
        text,
      ),
  );
  checkSources([["description.md", text]]);
}

function allowedAttachment(target: string, path: string): boolean {
  if (dirname(path) === dirname(target)) return true;
  const workspace = /^(packages\/[a-zA-Z0-9_-]+)\/src\//.exec(target)?.[1];
  return !!workspace && path.startsWith(workspace + "/test/") && path.endsWith(".test.ts");
}

export class StaleCompanion extends Error {}

function privateFile(path: string): string {
  const st = lstatSync(path);
  requireProof(st.uid === process.getuid?.() && !(st.mode & 0o077));
  return regular(path);
}

function bundle(storage: string, q: Queued, target: string): Bundle | undefined {
  const path = join(storage, "scoped-work", q.id + ".json");
  if (existsSync(path)) return parseBundle(privateFile(path), target);
  if (!q.rule) return;
  requireProof(/^[a-z0-9-]{1,64}$/.test(q.rule));
  const folder = join(storage, "scoped-work", "companions");
  const file = join(folder, q.rule + ".json");
  const st = lstatSync(folder, { throwIfNoEntry: false });
  if (!st) return;
  requireProof(
    st.isDirectory() &&
      st.uid === process.getuid?.() &&
      !(st.mode & 0o077) &&
      realpathSync(folder) === folder,
  );
  if (!lstatSync(file, { throwIfNoEntry: false })) return;
  const data = privateFile(file);
  const { target: bound } = JSON.parse(data) as { target?: unknown };
  requireProof(typeof bound === "string");
  if (bound !== target) throw new StaleCompanion();
  return parseBundle(data, target, true);
}

function parseBundle(data: string, target: string, watch = false): Bundle {
  const b = JSON.parse(data) as Bundle;
  const keys = new Set(["title", "prBody", "files", ...(watch ? ["target"] : [])]);
  requireProof(
    Object.keys(b).every((key) => keys.has(key)) &&
      typeof b.title === "string" &&
      /^[a-z][a-z()/-]*: [a-zA-Z0-9 .,()-]{5,85}$/.test(b.title) &&
      Array.isArray(b.files) &&
      b.files.length <= 3,
  );
  if (b.prBody !== undefined) validateBody(b.prBody);
  const paths = new Set([target]);
  for (const f of b.files) {
    requireProof(
      Object.keys(f).sort().join(",") === "content,original,path" &&
        typeof f.path === "string" &&
        !paths.has(f.path) &&
        /^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*\.ts$/.test(f.path) &&
        allowedAttachment(target, f.path) &&
        typeof f.content === "string" &&
        f.content.length > 0 &&
        !f.content.includes("\0") &&
        (f.original === null ||
          (typeof f.original === "string" && /^[a-f0-9]{64}$/.test(f.original))),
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
  hasCompanion: boolean;
  watch: boolean;
  seat: ScopedSeat;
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
  const seat = parseScopedSeat(q.agent);
  requireProof(
    hash(q.request) === q.id &&
      seat?.role === "executor" &&
      deliveryProviders.has(seat.provider) &&
      q.lane === "included-" + seat.provider &&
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
  const companion = bundle(storage, q, target);
  const b = companion ?? { title: "feat: add " + String(target.split("/").pop()), files: [] };
  checkSources([
    [target, code],
    ["instruction.ts", j.instruction],
    ["title.ts", b.title],
    ...b.files.map((f): [string, string] => [f.path, f.content]),
  ]);
  return {
    job: j,
    code,
    acceptance,
    target,
    b,
    hasCompanion: companion !== undefined,
    watch: companion?.target !== undefined,
    seat,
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

// A sibling executor is reviewed by the opposite provider's sibling reviewer
// of the same index when that seat is registered; otherwise it falls back to
// the opposite provider's primary reviewer, exactly as the primary executor
// seat is reviewed today. An unreadable config throws: a silent fallback to
// the primary would misattribute a registered sibling's review.
export function reviewSeat(seat: ScopedSeat): string {
  const other = seat.provider === "openai" ? "anthropic" : "openai";
  const primary = scopedSeatName(other, "reviewer");
  if (seat.index === undefined) return primary;
  const sibling = scopedSeatName(other, "reviewer", seat.index);
  if (loadAgentChatConfig().agents.some((a) => a.name === sibling)) return sibling;
  return primary;
}

// Later ticks validate the reviewer recorded with the review evidence against
// this static rule instead of recomputing selection from live config: a seat
// registered after review start, or a config outage, must neither re-route nor
// fence a recorded delivery. A recorded reviewer must be the opposite
// provider's reviewer with no ordinal (the primary fallback) or the seat's own
// sibling ordinal.
export function recordedReviewer(seat: ScopedSeat, reviewer: string): boolean {
  const recorded = parseScopedSeat(reviewer);
  return (
    recorded?.role === "reviewer" &&
    recorded.provider === (seat.provider === "openai" ? "anthropic" : "openai") &&
    (recorded.index === undefined || recorded.index === seat.index)
  );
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
  if (c.watch) current(b.files, base, read);
  const context = reviewContext(read, job, base);
  const cwd = treePath(storage, id);
  const files = [
    {
      path: target,
      content: code,
      original: job.files.includes(target) ? hash(read("show", job.base + ":" + target)) : null,
    },
    ...b.files,
  ];
  if (!existsSync(cwd)) read("worktree", "add", "--detach", cwd, base);
  detached(read, cwd, base);
  for (const file of b.files) {
    if (file.original === null && dirname(file.path) !== dirname(target))
      ensureTestDirectory(cwd, file.path);
  }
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
function reviewContext(
  read: (...args: string[]) => string,
  job: Candidate["job"],
  base: string,
): string {
  const sources = job.files.map((file): [string, string] => {
    const ls = (rev: string): string => read("ls-tree", rev, "--", file);
    const entry = ls(base);
    requireProof(/^100(?:644|755) blob /.test(entry) && entry === ls(job.base));
    return [file, read("show", base + ":" + file)];
  });
  checkSources(sources);
  return sources.map(([path, text]) => path + "\n" + text).join("\n");
}

function treePath(storage: string, id: string): string {
  const parent = join(storage, "scoped-work", "trees");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  requireProof(realpathSync(parent) === parent);
  return join(parent, id);
}

function detached(read: (...args: string[]) => string, cwd: string, head: string): void {
  requireProof(
    realpathSync(cwd) === cwd &&
      read("worktree", "list", "--porcelain").includes(
        "worktree " + cwd + "\nHEAD " + head + "\ndetached\n",
      ),
  );
}

export interface Held {
  base: string;
  commit: string;
  digest: string;
  candidate: string;
}

export function stageCorrection(
  storage: string,
  p: Policy,
  id: string,
  row: Held,
  c: Candidate,
): { cwd: string; patch: string; digest: string; context: string } {
  const { base, commit } = row;
  const read = (...args: string[]): string => git(p.root, ...args);
  read("cat-file", "-e", commit + "^{commit}");
  requireProof(
    read("show", "-s", "--format=%P", commit).trim() === base &&
      hash(diff(p.root, base, commit)) === row.digest,
  );
  const files = read("diff", "--name-only", base, commit);
  const cwd = treePath(storage, id);
  if (!existsSync(cwd)) read("worktree", "add", "--detach", cwd, commit);
  detached(read, cwd, commit);
  requireProof(hash(read("show", commit + ":" + c.target)) === row.candidate);
  const path = join(cwd, c.target);
  requireProof(realpathSync(dirname(path)) === dirname(path));
  regular(path, 20000);
  writeFileSync(path, c.code, { mode: 0o600 });
  git(cwd, "add", "--", c.target);
  requireProof(
    git(cwd, "diff", "--cached", "--name-only", commit).trim() === c.target &&
      git(cwd, "diff", "--cached", "--name-only", base) === files &&
      git(cwd, "show", ":" + c.target) === c.code,
  );
  const patch = diff(cwd, base);
  return { cwd, patch, digest: hash(patch), context: reviewContext(read, c.job, base) };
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
export function intact(
  cwd: string,
  base: string,
  digest: string,
  commit?: string,
  parent = base,
): void {
  requireProof(
    realpathSync(cwd) === cwd &&
      git(cwd, "rev-parse", "--show-toplevel").trim() === cwd &&
      git(cwd, "rev-parse", "--abbrev-ref", "HEAD").trim() === "HEAD" &&
      git(cwd, "rev-parse", "HEAD").trim() === (commit ?? parent),
  );
  requireProof(
    !git(cwd, "diff", "--name-only") &&
      !git(cwd, "ls-files", "--others", "--exclude-standard") &&
      hash(diff(cwd, base)) === digest,
  );
  if (commit)
    requireProof(
      git(cwd, "show", "-s", "--format=%P", commit).trim() === parent &&
        hash(diff(cwd, base, commit)) === digest,
    );
}

function ensureTestDirectory(cwd: string, path: string): void {
  // Walk each component before creating children. Recursive mkdir can follow a symlink.
  let parent = cwd;
  for (const name of dirname(path).split("/")) {
    parent = join(parent, name);
    if (!existsSync(parent)) mkdirSync(parent, { mode: 0o700 });
    requireProof(lstatSync(parent).isDirectory() && realpathSync(parent) === parent);
  }
}

function current(files: Attachment[], base: string, read: (...args: string[]) => string): void {
  for (const f of files) {
    const tree = read("ls-tree", base, "--", f.path);
    const fresh =
      f.original === null
        ? !tree
        : tree.startsWith("100644 blob ") && hash(read("show", base + ":" + f.path)) === f.original;
    if (!fresh) throw new StaleCompanion();
  }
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
