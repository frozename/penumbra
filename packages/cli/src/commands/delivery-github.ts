import { type CreatePRResult, normalizePRBase } from "@penumbra/agentchat/worker/github-pr-helper";
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export interface DraftInput {
  cwd: string;
  repo: string;
  baseBranch: string;
  branch: string;
  base: string;
  commit: string;
  login: string;
  title: string;
  body: string;
  requiredChecks?: string[];
  hookBin?: string;
  expected?: CreatePRResult;
}

export type Run = (file: "git" | "gh", args: string[]) => string;
type Draft = CreatePRResult & { ci: "pending" | "passed" | "failed" };

export function withHookPath<T>(bin: string, run: (path: string) => T): T {
  const path = ":/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
  const bun = join(bin, "bun");
  if (!existsSync(bun)) return run(bin + path);
  const dir = mkdtempSync(join(tmpdir(), "delivery-hook-"));
  try {
    symlinkSync(realpathSync(bun), join(dir, "bunx"));
    return run(dir + ":" + bin + path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function commands(cwd: string, bin?: string): Run {
  const home = homedir();
  return (file, args) => {
    const pushing = file === "git" && args.includes("push");
    const execute = (path: string): string => {
      const result = Bun.spawnSync([file, ...args], {
        cwd,
        env: {
          HOME: home,
          PATH: path,
          GIT_TERMINAL_PROMPT: "0",
          GH_PROMPT_DISABLED: "1",
          GH_HOST: "github.com",
        },
        timeout: pushing ? 3600000 : 120000,
        maxBuffer: pushing ? 16 * 1024 * 1024 : 1024 * 1024,
      });
      if (!result.success) throw new Error("Delivery " + file + " operation failed");
      return result.stdout.toString().replace(/\n$/, "");
    };
    // Deliberate hook exemption: the delivery lane runs the repository's own
    // hooks on push because the pre-push gate IS the delivery check. This is
    // the only hookful exemption in this file — every non-push command is gh
    // plumbing or git plumbing that runs no hook — and delivery-correction-
    // github.ts's push rides this same factory and the same exemption. It is
    // the only hookful entry in the host-git guard allowlist
    // (test/git-hookless-spawn-guard.test.ts), whose other entries are
    // generic runners, capsule probes, or deliberately observable reads.
    return pushing
      ? withHookPath(bin ?? home + "/.bun/bin", execute)
      : execute("/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin");
  };
}

export function matchesOrigin(url: string, repo: string): boolean {
  return ["https://github.com/", "git@github.com:", "ssh://git@github.com/"].some(
    (prefix) => url === prefix + repo || url === prefix + repo + ".git",
  );
}

type Target = Pick<DraftInput, "cwd" | "repo" | "baseBranch" | "login">;

export function transport(input: Target): string {
  return "https://github.com/" + input.repo + ".git";
}

export const gitAuth = [
  "-c",
  "credential.helper=",
  "-c",
  "credential.helper=!gh auth git-credential",
  "-c",
  "http.followRedirects=false",
];

function validate(input: DraftInput, run: Run): void {
  const { base, branch, commit, baseBranch } = input;
  const sha = /^[a-f0-9]{40}$/;
  if (
    !sha.test(base) ||
    !sha.test(commit) ||
    base === commit ||
    !/^feat\/scoped-[a-f0-9]{32}$/.test(branch) ||
    branch === baseBranch
  )
    throw new Error("Invalid delivery target");

  if (run("git", ["rev-list", "--parents", "-1", commit]) !== commit + " " + base)
    throw new Error("Unexpected delivery parent");

  authorize(input, run);
}

export function authorize(input: Target, run: Run): void {
  const { repo, baseBranch, login } = input;
  if (
    !/^[a-z\d][a-z\d-]*\/[a-z\d][a-z\d._-]*$/i.test(repo) ||
    !/^[a-z\d][a-z\d-]*$/i.test(login) ||
    !/^[a-z\d][a-z\d._/-]*$/i.test(baseBranch) ||
    normalizePRBase(baseBranch) !== baseBranch
  )
    throw new Error("Invalid publication target");
  for (const mode of [[], ["--push"]]) {
    const url = run("git", ["remote", "get-url", ...mode, "--all", "origin"]);
    if (!matchesOrigin(url, repo)) throw new Error("Unexpected delivery origin");
  }
  const https = transport(input);
  // --get-url resolves insteadOf only. A sentinel keeps an empty pushInsteadOf
  // set distinguishable from a failed Git configuration read.
  const rules = run("git", [
    "-c",
    "url.invalid:.pushInsteadOf=penumbra-draft:",
    "config",
    "--null",
    "--get-regexp",
    "^url\\..*\\.pushinsteadof$",
  ]);
  if (
    run("git", ["ls-remote", "--get-url", https]) !== https ||
    rules.split("\0").some((rule) => rule && https.startsWith(rule.slice(rule.indexOf("\n") + 1)))
  )
    throw new Error("Rewritten publication transport");
  if (run("gh", ["api", "--hostname", "github.com", "user", "--jq", ".login"]) !== login)
    throw new Error("Unexpected publication identity");
  const access = JSON.parse(
    run("gh", [
      "repo",
      "view",
      "github.com/" + repo,
      "--json",
      "nameWithOwner,defaultBranchRef,viewerPermission",
    ]),
  ) as {
    nameWithOwner: string;
    defaultBranchRef?: { name: string };
    viewerPermission: string;
  };
  if (
    access.nameWithOwner !== repo ||
    access.defaultBranchRef?.name !== baseBranch ||
    !["ADMIN", "MAINTAIN", "WRITE"].includes(access.viewerPermission)
  )
    throw new Error("Repository unavailable for publication");
}

export function preflight(input: Target, run: Run = commands(input.cwd)): string {
  authorize(input, run);
  return probe(input, run).base;
}

function probe(input: Target, run: Run, draft?: DraftInput): { head?: string; base: string } {
  const base = "refs/heads/" + input.baseBranch;
  const branch = draft ? "refs/heads/" + draft.branch : "";
  const lines = run("git", [
    ...gitAuth,
    "ls-remote",
    "--heads",
    transport(input),
    base,
    ...(branch ? [branch] : []),
  ]);
  const refs = remoteRefs(lines, base, branch);
  const revision = refs.get(base);
  const head = refs.get(branch);
  if (!revision || (head && head !== draft?.commit)) throw new Error("Remote branch collision");
  return { base: revision, head };
}

export function remoteRefs(lines: string, base: string, branch: string): Map<string, string> {
  const refs = new Map<string, string>();
  for (const line of lines.split("\n")) {
    const [sha = "", ref, extra] = line.split("\t");
    if (!/^[a-f0-9]{40}$/.test(sha) || !ref || extra !== undefined)
      throw new Error("Invalid remote response");
    if ((ref !== base && ref !== branch) || refs.has(ref)) throw new Error("Ambiguous remote ref");
    refs.set(ref, sha);
  }
  return refs;
}

export type Check = {
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string;
  state?: string;
};
export type CheckState = { key?: string; kind: "success" | "failed" | "pending" | "neutral" };

const neutral = new Set(["SKIPPED", "NEUTRAL"]);

export function checkStates(rows: Check[]): CheckState[] {
  return rows.map((row) => {
    if (row.state === "SUCCESS") return { key: row.context, kind: "success" };
    if (row.state === "ERROR" || row.state === "FAILURE")
      return { key: row.context, kind: "failed" };
    if (row.status !== "COMPLETED")
      return { key: row.state === undefined ? row.name : row.context, kind: "pending" };
    if (neutral.has(row.conclusion ?? "")) return { key: row.name, kind: "neutral" };
    return { key: row.name, kind: row.conclusion === "SUCCESS" ? "success" : "failed" };
  });
}

export function checks(rows: Check[], required: string[] = []): Draft["ci"] {
  if (!Array.isArray(rows) || !rows.length) return "pending";
  const all = checkStates(rows);
  const states = required.length
    ? all.filter((s) => s.key !== undefined && required.includes(s.key))
    : all;
  if (states.some((s) => s.kind === "failed")) return "failed";
  const missing = new Set(required);
  for (const s of states) if (s.kind === "success") missing.delete(s.key ?? "");
  // A rollup of only skipped or neutral checks has proven nothing, so it never passes.
  return states.some((s) => s.kind === "pending") ||
    missing.size > 0 ||
    !states.some((s) => s.kind === "success")
    ? "pending"
    : "passed";
}

function lookup(input: DraftInput, run: Run): Draft | undefined {
  const rows = JSON.parse(
    run("gh", [
      "pr",
      "list",
      "--repo",
      "github.com/" + input.repo,
      "--head",
      input.branch,
      "--state",
      "all",
      "--limit",
      "2",
      "--json",
      "number,url,state,headRefName,headRefOid,baseRefName,isCrossRepository,author,statusCheckRollup",
    ]),
  ) as (CreatePRResult & {
    state: string;
    headRefName: string;
    headRefOid: string;
    baseRefName: string;
    isCrossRepository?: boolean;
    author?: { login: string };
    statusCheckRollup: Check[];
  })[];
  if (!Array.isArray(rows)) throw new Error("Invalid pull request response");
  if (!rows.length) return;
  const pr = rows[0];
  if (
    !pr ||
    rows.length !== 1 ||
    !Number.isSafeInteger(pr.number) ||
    pr.number <= 0 ||
    pr.url !== "https://github.com/" + input.repo + "/pull/" + String(pr.number) ||
    pr.state !== "OPEN" ||
    pr.isCrossRepository !== false ||
    pr.author?.login !== input.login ||
    pr.headRefName !== input.branch ||
    pr.headRefOid !== input.commit ||
    pr.baseRefName !== input.baseBranch
  )
    throw new Error("Pull request collision");
  return { number: pr.number, url: pr.url, ci: checks(pr.statusCheckRollup, input.requiredChecks) };
}

export function publishDraft(
  input: DraftInput,
  run: Run = commands(input.cwd, input.hookBin),
): Draft {
  validate(input, run);
  const existing = lookup(input, run);
  if (
    input.expected !== undefined &&
    (existing?.number !== input.expected.number || existing.url !== input.expected.url)
  )
    throw new Error("Confirmed pull request unavailable");
  const refs = probe(input, run, input);
  if (existing) {
    if (!refs.head) throw new Error("Published branch missing");
    return existing;
  }
  if (refs.base !== input.base) throw new Error("Stale delivery base");
  if (!refs.head) {
    run("git", [
      ...gitAuth,
      "push",
      // The empty expected value permits creation only, even for a raced fast-forward.
      "--force-with-lease=refs/heads/" + input.branch + ":",
      "--no-follow-tags",
      "--recurse-submodules=no",
      transport(input),
      input.commit + ":refs/heads/" + input.branch,
    ]);
    const pushed = probe(input, run, input);
    if (!pushed.head || pushed.base !== input.base) throw new Error("Remote changed during push");
  }
  // A lost response is uncertain. The next tick rediscovers the exact PR before any mutation.
  const url = run("gh", [
    "pr",
    "create",
    "--repo",
    "github.com/" + input.repo,
    "--head",
    input.branch,
    "--base",
    input.baseBranch,
    "--draft",
    "--title",
    input.title,
    "--body",
    input.body,
  ]);
  const created = lookup(input, run);
  if (created?.url !== url) throw new Error("Unconfirmed pull request");
  return created;
}

export type Observation = Pick<
  DraftInput,
  "cwd" | "repo" | "baseBranch" | "branch" | "commit" | "login" | "requiredChecks"
> &
  CreatePRResult;
export function observeDraft(
  input: Observation,
  run: Run = commands(input.cwd),
): Draft["ci"] | "merged" | "closed" | "changed" {
  if (run("gh", ["api", "--hostname", "github.com", "user", "--jq", ".login"]) !== input.login)
    throw new Error("Unexpected observation identity");
  const pr = JSON.parse(
    run("gh", [
      "pr",
      "view",
      String(input.number),
      "--repo",
      "github.com/" + input.repo,
      "--json",
      "number,url,state,headRefName,headRefOid,baseRefName,isCrossRepository,author,statusCheckRollup",
    ]),
  ) as CreatePRResult & {
    state: string;
    headRefName: string;
    headRefOid: string;
    baseRefName: string;
    isCrossRepository?: boolean;
    author?: { login: string };
    statusCheckRollup: Check[];
  };
  if (
    pr.number !== input.number ||
    pr.url !== input.url ||
    pr.isCrossRepository !== false ||
    pr.author?.login !== input.login ||
    pr.headRefName !== input.branch ||
    pr.headRefOid !== input.commit ||
    pr.baseRefName !== input.baseBranch
  )
    return "changed";
  if (pr.state === "MERGED") return "merged";
  if (pr.state === "CLOSED") return "closed";
  if (pr.state !== "OPEN") throw new Error("Unknown draft state");
  return checks(pr.statusCheckRollup, input.requiredChecks);
}

export type HeldObservation = ReturnType<typeof observeDraft> | "unavailable";

export interface Held {
  updated: number;
  ciFailure?: { at: number; latest: "pending" | "passed" | "failed" | "unavailable" };
}

export function observeHeld<T extends Held>(
  row: T,
  state: HeldObservation,
  save: (row: T, state: string) => void,
): void {
  const prior = row.ciFailure;
  const at = prior?.at ?? row.updated;
  if (state === "closed" || state === "merged" || state === "changed") {
    row.ciFailure ??= { at, latest: "failed" };
    save(row, state);
  } else if (state !== prior?.latest) {
    row.ciFailure = { at, latest: state };
    save(row, "failed");
  }
}
