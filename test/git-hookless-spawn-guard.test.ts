import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

// Penumbra's own host-side git never runs repository hooks: every host-side
// git spawn/exec in these trees must go through the shared hookless helpers
// (hooklessGitArgv / hooklessGitEnv from @penumbra/core/worktree/git-hooks)
// or carry an explicit core.hooksPath=/dev/null fence. Agents' own sandboxed
// shells are out of scope; this guard covers host-side invocations only.
//
// Variable indirection (a `const GIT = "git"` passed to spawn) is not
// catchable by source scanning; the converted call sites keep the helper
// next to the binary path for exactly this reason.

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

// Every host-side git invocation form, in one scan:
//   spawn("git", …) / spawnSync("git", …) / execFile("git", …) /
//   execFileSync("/usr/bin/git", …) / exec("git status …") (shell string) /
//   Bun.spawn(["git", …]) / Bun.spawnSync([…]) /
//   Bun.spawn({ cmd: ["git", …] }) / Bun.$`git …` / $`git …` /
//   spawn(`git`, …) (backtick literals). Quote-delimited literals must end
//   at the closing quote or whitespace; shell templates end at the first
//   non-git word boundary.
const GIT_SPAWN_PATTERN =
  /\b(?:Bun\.)?(?:spawn|exec)\w*\s*\(\s*(?:\[\s*)?("|'|`)(?:\/usr\/bin\/)?git(?:\1|\s)|\bcmd:\s*\[\s*("|'|`)(?:\/usr\/bin\/)?git\2|\$\s*`\s*(?:\/usr\/bin\/)?git\b/g;

// simple-git shells out to git through node child_process, so its import is
// itself the violation: there is no argv/env fence to route through.
const SIMPLE_GIT_IMPORT_PATTERN =
  /\bimport\s+(?:[\w*{},\s]+\s+from\s+)?["']simple-git["']|\bimport\(\s*["']simple-git["']\s*\)|\brequire\(\s*["']simple-git["']\s*\)|\bfrom\s+["']simple-git["']/g;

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

function violationAt(relPath: string, source: string, start: number): Violation {
  const line = source.slice(0, start).split("\n").length;
  const snippetEnd = source.indexOf("\n", start);
  return {
    file: relPath,
    line,
    snippet: source.slice(start, snippetEnd === -1 ? source.length : snippetEnd).trim(),
  };
}

function scanSource(relPath: string, source: string): Violation[] {
  if (relPath in ALLOWLIST) return [];
  const violations: Violation[] = [];
  for (const match of source.matchAll(SIMPLE_GIT_IMPORT_PATTERN)) {
    violations.push(violationAt(relPath, source, match.index ?? 0));
  }
  for (const match of source.matchAll(GIT_SPAWN_PATTERN)) {
    const start = match.index ?? 0;
    const window = source.slice(
      Math.max(0, start - FENCE_WINDOW_BEFORE_CHARS),
      start + FENCE_WINDOW_AFTER_CHARS,
    );
    if (FENCE_MARKER_PATTERN.test(window)) continue;
    violations.push(violationAt(relPath, source, start));
  }
  return violations;
}

function scanTree(): Violation[] {
  const violations: Violation[] = [];
  for (const tree of SCANNED_TREES) {
    const absTree = join(REPO_ROOT, tree);
    for (const absFile of listSourceFiles(absTree)) {
      violations.push(
        ...scanSource(absFile.slice(REPO_ROOT.length + 1), readFileSync(absFile, "utf8")),
      );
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

describe("git spawn form detection", () => {
  const FORMS: [string, string][] = [
    ["spawn with a git string", 'spawn("git", ["status"])'],
    ["spawn with an absolute git path", 'spawn("/usr/bin/git", ["status"])'],
    ["spawnSync", 'spawnSync("git", ["status"])'],
    ["execFile", 'execFile("git", ["status"])'],
    ["execFileSync", 'execFileSync("/usr/bin/git", ["status"])'],
    ["exec with a shell string", 'exec("git status --porcelain")'],
    ["execSync with a shell string", 'execSync("git rev-parse HEAD")'],
    ["Bun.spawn with an argv array", 'Bun.spawn(["git", "status"])'],
    ["Bun.spawnSync with an absolute argv array", 'Bun.spawnSync(["/usr/bin/git", "status"])'],
    [
      "Bun.spawn with a cmd option object",
      'Bun.spawn({ cmd: ["git", "status"], stdin: "inherit" })',
    ],
    ["Bun.$ shell template", "Bun.$`git commit -m x`"],
    ["bun $ shell template", "$`git status`"],
    ["spawn with a backtick literal", 'spawn(`git`, ["status"])'],
    ["simple-git import", 'import { simpleGit } from "simple-git";'],
    ["simple-git side-effect import", 'import "simple-git";'],
    ["simple-git dynamic import", 'const mod = await import("simple-git");'],
  ];

  for (const [label, source] of FORMS) {
    test(`detects: ${label}`, () => {
      expect(scanSource("packages/core/src/probe.ts", source)).not.toHaveLength(0);
    });
  }

  const NOT_FORMS: [string, string][] = [
    ["a non-git spawn", 'spawn("rg", ["pattern"])'],
    ["a git-looking non-binary", 'execFile("git-log-wrapper", [])'],
    ["a shell template without git", "Bun.$`ls -la`"],
    ["interpolation, not a shell tag", "const msg = `cost: ${String(1)}`;"],
    ["a comment about the simple-git string", "// simple-git is not used here"],
  ];

  for (const [label, source] of NOT_FORMS) {
    test(`ignores: ${label}`, () => {
      expect(scanSource("packages/core/src/probe.ts", source)).toHaveLength(0);
    });
  }
});

describe("fence window behavior", () => {
  test("a fenced spawn is not a violation", () => {
    const source = [
      "const env = hooklessGitEnv();",
      'execFileSync("git", ["status"], { env });',
    ].join("\n");
    expect(scanSource("packages/core/src/probe.ts", source)).toHaveLength(0);
  });

  test("a fenced argv build is not a violation", () => {
    const source = [
      'const argv = hooklessGitArgv(["checkout", "main"]);',
      'Bun.spawn({ cmd: ["git", ...argv], stdout: "pipe" });',
    ].join("\n");
    expect(scanSource("packages/daemon/src/probe.ts", source)).toHaveLength(0);
  });

  test("an inline GIT_CONFIG fence below a long argv is not a violation", () => {
    const filler = 'const unusedArgs = ["a", "b", "c", "d", "e", "f", "g", "h"];\n'.repeat(20);
    const source = [
      'const argv = ["-c", "core.hooksPath=/dev/null", "status"];',
      filler,
      'const env = { GIT_CONFIG_KEY_0: "x", GIT_CONFIG_VALUE_0: "y" };',
      'execFileSync("git", argv, { env });',
    ].join("\n");
    expect(scanSource("packages/cli/src/probe.ts", source)).toHaveLength(0);
  });

  test("an unfenced spawn is a violation even with a fence far away", () => {
    const filler = "const note = 1;\n".repeat(200);
    const source = ['execFileSync("git", ["status"]);', filler].join("\n");
    expect(scanSource("packages/core/src/probe.ts", source)).toHaveLength(1);
  });

  test("a simple-git import is a violation even when the file is otherwise fenced", () => {
    const source = [
      'import { simpleGit } from "simple-git";',
      "const env = hooklessGitEnv();",
      'execFileSync("git", ["status"], { env });',
    ].join("\n");
    expect(scanSource("packages/core/src/probe.ts", source)).toHaveLength(1);
  });

  test("allowlisted files are skipped entirely", () => {
    const source = 'execFileSync("git", ["status"]);';
    expect(scanSource("packages/daemon/src/routes/worktree-inspection.ts", source)).toHaveLength(0);
  });
});
