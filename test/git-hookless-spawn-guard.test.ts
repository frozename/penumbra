import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

// Penumbra's own host-side git never runs repository hooks: every host-side
// git spawn/exec in these trees must go through the shared hookless helpers
// (hooklessGitArgv / hooklessGitEnv from @penumbra/core/worktree/git-hooks)
// or carry an explicit core.hooksPath=/dev/null fence. Agents' own sandboxed
// shells are out of scope; this guard covers host-side invocations only.

const REPO_ROOT = resolve(import.meta.dir, "..");

const SCANNED_TREES = [
  "packages/core/src",
  "packages/daemon/src",
  "packages/agentchat/src/worker",
  "packages/cli/src",
];

// Read-only plumbing with no hook execution point, or sites where the fence
// would defeat the site's purpose. Each entry needs a reason; new entries
// must be read-only git plumbing or a hooksPath observation.
const ALLOWLIST: Record<string, string> = {
  "packages/daemon/src/routes/worktree-inspection.ts":
    "runs read-only git plumbing (rev-parse/status/diff/log); these subcommands have no hook execution point, and callers may inject the command runner",
  "packages/daemon/src/dispatch/capsule-probe.ts":
    "capsule sandbox probe restricted to read-only subcommands (rev-parse/cat-file/ls-files); the capsule contract forbids -c options and the capsule manages the child env",
  "packages/daemon/src/dispatch/capsule-shadow.ts":
    "reads the repository's configured core.hooksPath to observe the value the capsule must honor; a GIT_CONFIG_* fence would mask the very value under observation",
};

// spawn/exec call whose first argument is a git binary literal, e.g.
// execFile("git", [...]), Bun.spawn(["/usr/bin/git", ...]), or a Bun.spawn
// options object with cmd: ["git", ...].
const GIT_SPAWN_PATTERN =
  /\b(?:Bun\.)?(?:spawn|exec)\w*\s*\(\s*(?:\[\s*)?("|')(?:\/usr\/bin\/)?git\1|\bcmd:\s*\[\s*("|')(?:\/usr\/bin\/)?git\2/g;

// The fence marker may sit in an argv construction just above the call
// (hooklessGitArgv), in a shared git env const just above the call
// (hooklessGitEnv), or inline in the hardened env below a long argv array
// (GIT_CONFIG_KEY_0). Scan both directions with a generous window.
const FENCE_MARKER_PATTERN =
  /hooklessGitArgv|hooklessGitEnv|GIT_CONFIG_KEY_0|core\.hooksPath=\/dev\/null/;
const FENCE_WINDOW_BEFORE_CHARS = 1500;
const FENCE_WINDOW_AFTER_CHARS = 1200;

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...listSourceFiles(full));
    } else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

interface Violation {
  readonly file: string;
  readonly line: number;
  readonly snippet: string;
}

function scanFile(relPath: string, absPath: string): Violation[] {
  const source = readFileSync(absPath, "utf8");
  if (relPath in ALLOWLIST) return [];
  const violations: Violation[] = [];
  for (const match of source.matchAll(GIT_SPAWN_PATTERN)) {
    const start = match.index ?? 0;
    const window = source.slice(
      Math.max(0, start - FENCE_WINDOW_BEFORE_CHARS),
      start + FENCE_WINDOW_AFTER_CHARS,
    );
    if (FENCE_MARKER_PATTERN.test(window)) continue;
    const line = source.slice(0, start).split("\n").length;
    const snippetEnd = source.indexOf("\n", start);
    violations.push({
      file: relPath,
      line,
      snippet: source.slice(start, snippetEnd === -1 ? source.length : snippetEnd).trim(),
    });
  }
  return violations;
}

function scanTree(): Violation[] {
  const violations: Violation[] = [];
  for (const tree of SCANNED_TREES) {
    const absTree = join(REPO_ROOT, tree);
    for (const absFile of listSourceFiles(absTree)) {
      violations.push(...scanFile(absFile.slice(REPO_ROOT.length + 1), absFile));
    }
  }
  return violations;
}

describe("host-side git hook fence guard", () => {
  test("every host-side git spawn in the scanned trees is fenced or allowlisted", () => {
    const violations = scanTree();
    expect(
      violations.map((v) => `${v.file}:${v.line}: ${v.snippet}`),
      "raw git spawns must route through hooklessGitArgv/hooklessGitEnv (or carry an explicit core.hooksPath=/dev/null fence); add an allowlist entry with a reason only for read-only plumbing",
    ).toEqual([]);
  });

  test("the scanned trees exist", () => {
    for (const tree of SCANNED_TREES) {
      expect(statSync(join(REPO_ROOT, tree)).isDirectory()).toBe(true);
    }
  });

  test("every allowlist entry is a real scanned file with a reason", () => {
    for (const [file, reason] of Object.entries(ALLOWLIST)) {
      expect(reason.length).toBeGreaterThan(0);
      expect(SCANNED_TREES.some((tree) => file.startsWith(`${tree}/`))).toBe(true);
      expect(statSync(join(REPO_ROOT, file)).isFile()).toBe(true);
    }
  });
});
