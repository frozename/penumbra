import type { CreatePRResult } from "@penumbra/agentchat/worker/github-pr-helper";

import {
  authorize,
  type Check,
  checks,
  checkStates,
  commands,
  gitAuth,
  remoteRefs,
  type Run,
  transport,
} from "./delivery-github.js";

export interface CorrectionTarget extends CreatePRResult {
  cwd: string;
  repo: string;
  baseBranch: string;
  branch: string;
  failed: string;
  login: string;
  check: string;
  requiredChecks: string[];
}

export interface CorrectionPush extends CorrectionTarget {
  base: string;
  child: string;
  hookBin?: string;
}

export interface PullView extends CreatePRResult {
  state: string;
  isDraft?: boolean;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  isCrossRepository?: boolean;
  author?: { login: string };
  statusCheckRollup: Check[];
}

export type Verdict = "edited" | "stale" | "ambiguous" | "unrelated" | "wait" | "eligible";

export interface Inspection {
  branchHead?: string;
  baseHead: string;
  pr: PullView;
  verdict: Verdict;
}

export interface Publication {
  status: "pending" | "passed" | "failed" | "syncing";
  pushed: boolean;
}

export class CorrectionRefusal extends Error {
  constructor(readonly code: "edited" | "changed" | "revoked") {
    super("Correction " + code);
  }
}

const sha = /^[a-f0-9]{40}$/;

function target(input: CorrectionTarget): void {
  if (
    !sha.test(input.failed) ||
    !/^feat\/scoped-[a-f0-9]{32}$/.test(input.branch) ||
    input.branch === input.baseBranch ||
    !Number.isSafeInteger(input.number) ||
    input.number <= 0
  )
    throw new Error("Invalid correction target");
}

function remote(input: CorrectionTarget, run: Run): { base: string; head?: string } {
  const base = "refs/heads/" + input.baseBranch;
  const branch = "refs/heads/" + input.branch;
  const refs = remoteRefs(
    run("git", [...gitAuth, "ls-remote", "--heads", transport(input), base, branch]),
    base,
    branch,
  );
  const revision = refs.get(base);
  if (!revision) throw new Error("Remote base unavailable");
  return { base: revision, head: refs.get(branch) };
}

function view(input: CorrectionTarget, run: Run): { pr: PullView; edited: boolean } {
  const repo = "github.com/" + input.repo;
  const pr = JSON.parse(
    run("gh", [
      "pr",
      "view",
      String(input.number),
      "--repo",
      repo,
      "--json",
      "number,url,state,isDraft,headRefName,headRefOid,baseRefName,isCrossRepository,author,statusCheckRollup",
    ]),
  ) as PullView | null;
  if (!pr || typeof pr !== "object") throw new Error("Invalid pull request response");
  const list = JSON.parse(
    run("gh", [
      "pr",
      "list",
      "--repo",
      repo,
      "--head",
      input.branch,
      "--state",
      "all",
      "--limit",
      "2",
      "--json",
      "number,url",
    ]),
  ) as unknown;
  const single =
    Array.isArray(list) &&
    list.length === 1 &&
    JSON.stringify(list[0]) === JSON.stringify({ number: input.number, url: input.url });
  const edited =
    !single ||
    pr.number !== input.number ||
    pr.url !== input.url ||
    pr.state !== "OPEN" ||
    pr.isDraft !== true ||
    pr.isCrossRepository !== false ||
    pr.author?.login !== input.login ||
    pr.headRefName !== input.branch ||
    pr.baseRefName !== input.baseBranch;
  return { pr, edited };
}

function classify(rows: Check[], check: string, required: string[]): Verdict {
  const states = Array.isArray(rows) ? checkStates(rows) : [];
  const named = states.filter((state) => state.key === check);
  if (named.length !== 1 || states.some((state) => state.key === undefined)) return "ambiguous";
  const others = states.filter(
    (state) => state.key !== check && (!required.length || required.includes(state.key ?? "")),
  );
  if (named[0]?.kind !== "failed" || others.some((state) => state.kind === "failed"))
    return "unrelated";
  const passed = new Set(others.filter((state) => state.kind === "success").map((s) => s.key));
  if (
    others.some((state) => state.kind === "pending") ||
    required.some((name) => name !== check && !passed.has(name))
  )
    return "wait";
  return "eligible";
}

export function inspectCorrection(
  input: CorrectionTarget,
  run: Run = commands(input.cwd),
): Inspection {
  target(input);
  authorize(input, run);
  const refs = remote(input, run);
  const { pr, edited } = view(input, run);
  const verdict: Verdict = edited
    ? "edited"
    : refs.head !== input.failed || pr.headRefOid !== input.failed
      ? "stale"
      : classify(pr.statusCheckRollup, input.check, input.requiredChecks);
  return { branchHead: refs.head, baseHead: refs.base, pr, verdict };
}

function confirm(input: CorrectionPush, run: Run): PullView {
  const { pr, edited } = view(input, run);
  if (edited || (pr.headRefOid !== input.failed && pr.headRefOid !== input.child))
    throw new CorrectionRefusal("edited");
  return pr;
}

export function publishCorrection(
  input: CorrectionPush,
  run: Run,
  stillAuthorized: () => boolean,
): Publication {
  const { base, failed, child, branch } = input;
  target(input);
  if (!sha.test(base) || !sha.test(child) || new Set([base, failed, child]).size !== 3)
    throw new Error("Invalid correction target");
  if (
    run("git", ["rev-list", "--parents", "-1", child]) !== child + " " + failed ||
    run("git", ["rev-list", "--parents", "-1", failed]) !== failed + " " + base
  )
    throw new Error("Unexpected correction parent");
  authorize(input, run);
  confirm(input, run);
  const head = remote(input, run).head;
  let pushed = false;
  if (head === failed) {
    if (!stillAuthorized()) throw new CorrectionRefusal("revoked");
    run("git", [
      ...gitAuth,
      "push",
      // The lease is a CAS on the failed head, and the non-+ refspec makes the
      // server refuse anything that is not a fast-forward as well.
      "--force-with-lease=refs/heads/" + branch + ":" + failed,
      "--no-follow-tags",
      "--recurse-submodules=no",
      transport(input),
      child + ":refs/heads/" + branch,
    ]);
    pushed = true;
    if (remote(input, run).head !== child) throw new Error("Remote changed during push");
  } else if (head !== child) throw new CorrectionRefusal("changed");
  // Otherwise the remote is already at the child: a push whose response was lost.
  // Recognizing it needs no live authorization because nothing is mutated.
  const pr = confirm(input, run);
  if (pr.headRefOid !== child) return { status: "syncing", pushed };
  return { status: checks(pr.statusCheckRollup, input.requiredChecks), pushed };
}
