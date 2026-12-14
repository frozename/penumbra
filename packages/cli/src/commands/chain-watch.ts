import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";

import type { ImplementationPin } from "./chain-implement.js";
import type { Policy } from "./delivery-policy.js";

import { parseWork, snapshot } from "./chain-work.js";

type Rule = {
  name: string;
  root: string;
  branch: string;
  trackMain?: boolean;
  pinnedBase?: string;
  work: Omit<ReturnType<typeof parseWork>, "base" | "role">;
};
const digest = (data: unknown): string =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");

export function policies(file: string): Rule[] {
  const info = lstatSync(file);
  if (
    !info.isFile() ||
    info.uid !== process.getuid?.() ||
    info.nlink !== 1 ||
    info.mode & 0o077 ||
    info.size > 262144 ||
    realpathSync(file) !== file
  )
    throw new Error("Private policy required");
  const rules = JSON.parse(readFileSync(file, "utf8")) as Rule[];
  if (
    !Array.isArray(rules) ||
    rules.length > 32 ||
    new Set(rules.map((r) => r.name)).size !== rules.length
  )
    throw new Error("Invalid watch list");
  for (const r of rules) {
    if (
      !/^[a-z0-9-]{1,64}$/.test(r.name) ||
      typeof r.root !== "string" ||
      typeof r.branch !== "string" ||
      !r.branch ||
      (r.trackMain !== undefined && typeof r.trackMain !== "boolean") ||
      Object.hasOwn(r.work, "base")
    )
      throw new Error("Invalid scope");
    parseWork({ ...r.work, base: "a".repeat(40) });
  }
  return rules;
}

type Destination = Pick<Policy, "project_id" | "root" | "baseBranch">;

function implementationPin(r: Rule, destination?: Destination): ImplementationPin | undefined {
  if (r.pinnedBase === undefined) return;
  if (
    typeof r.pinnedBase !== "string" ||
    r.trackMain ||
    !r.work.target ||
    destination?.project_id !== r.work.project_id ||
    destination.root !== r.root ||
    destination.baseBranch !== r.branch
  )
    throw new Error("Invalid implementation pin");
  return { branch: r.branch, commit: r.pinnedBase };
}

function trackedBase(r: Rule, head: string, git: (...args: string[]) => string): string {
  if (r.branch !== "main" || r.work.target) throw new Error("Read-only main required");
  const upstream = git("rev-parse", "--verify", "refs/remotes/origin/main");
  const common = git("merge-base", head, upstream);
  if (common === head) return upstream;
  if (common !== upstream) throw new Error("Diverged branch");
  return head;
}

export function observe(
  r: Rule,
  registered: string,
  destination?: Destination,
): {
  pin?: ImplementationPin;
  trackedMain: boolean;
  rule: string;
  revision: string;
  fingerprint: string;
  value: Rule["work"] & { base: string };
} {
  if (!registered || realpathSync(registered) !== r.root) throw new Error("Changed registration");
  const git = (...args: string[]): string => {
    const p = Bun.spawnSync(["/usr/bin/git", "-C", r.root, ...args], {
      env: { PATH: "/usr/bin:/bin", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
      timeout: 5000,
      maxBuffer: 4096,
    });
    if (!p.success) throw new Error("Unavailable project");
    return p.stdout.toString().trim();
  };
  const head = git("rev-parse", "HEAD");
  if (
    git("symbolic-ref", "HEAD") !== "refs/heads/" + r.branch ||
    git("rev-parse", "--verify", "refs/heads/" + r.branch) !== head
  )
    throw new Error("Branch unavailable");
  const pin = implementationPin(r, destination);
  const base = pin?.commit ?? (r.trackMain ? trackedBase(r, head, git) : head);
  const value = { ...r.work, base };
  const job = parseWork(value);
  const trackedMain = !pin && base !== head;
  const files = [...snapshot(r.root, job, pin ?? trackedMain)];
  checkSources(files);
  // An implementation brief already authorizes one detached candidate. A new
  // upstream commit alone must never commission another copy of that edit.
  if (job.target && git("ls-tree", base, "--", job.target))
    throw new Error("Target already exists");
  return {
    ...(pin ? { pin } : {}),
    trackedMain,
    rule: r.name,
    revision: digest(r),
    fingerprint: job.target ? digest(job.target) : digest(files),
    value,
  };
}

export function checkSources(files: [string, string][]): void {
  for (const [name, source] of files) {
    if (
      /(?:^|[/_.-])(?:creds?|keys?|tokens?|secrets?|credentials?|fixtures?|dumps?|logs?|env|vendor|generated|profiles?|node_modules)(?:[/_.-]|$)/i.test(
        name,
      ) ||
      /-----BEGIN [^\n]*PRIVATE KEY|\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{12,}|\b(?:authorization|bearer|password|api[_-]?key|access[_-]?token|client[_-]?secret)\b|[\w.+-]+@[\w.-]+\.[a-z]{2,}/i.test(
        source,
      )
    )
      throw new Error("Source excluded");
  }
}
