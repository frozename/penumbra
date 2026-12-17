import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

// Penumbra's own host-side git never runs repository hooks: every host-side
// git spawn/exec in these trees must go through the shared hookless helpers
// (hooklessGitArgv / hooklessGitEnv from @penumbra/core/worktree/git-hooks)
// or carry an explicit core.hooksPath=/dev/null fence. Agents' own sandboxed
// shells are out of scope; this guard covers host-side invocations only.
//
// Variable indirection (an execFile(cmd, …) runner whose callers pass "git")
// is caught two levels down: any scanned file that both contains a git string
// literal and spawns through a variable binary must carry the fence marker
// NEAR THE CALL or an allowlist entry, because the binary itself is not
// visible in the call. The check is per call site: a fence marker elsewhere
// in the file (another runner's env, a distant import use) does not exempt
// this runner. Promisified aliases (execFileAsync, or a promisify(execFile)
// binding under any name) are indirection too and get the same treatment.

const REPO_ROOT = resolve(import.meta.dir, "..");

const SCANNED_TREES = [
  "packages/core/src",
  "packages/daemon/src",
  "packages/agentchat/src/worker",
  "packages/cli/src",
];

// Read-only plumbing, sites where the fence would defeat the site's purpose,
// or deliberate hook lanes. Each entry needs a true reason; entries are
// re-justified on review, never inherited.
const ALLOWLIST: Record<string, string> = {
  "packages/cli/src/commands/delivery-github.ts":
    "the delivery lane deliberately runs the repository's own hooks: git push executes with hooks enabled because the pre-push gate IS the delivery check, and push is the only hookful command in this file (delivery-correction-github.ts pushes through the same commands() factory and shares this exemption); every non-push git command here is rev-list, remote get-url, config --get-regexp or ls-remote, none of which runs a hook",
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

// Variable indirection: a spawn/exec whose binary arrives as a parameter
// (execFile(cmd, …), spawn(file, …), Bun.spawnSync([bin, …args]), or the
// promisified execFileAsync(cmd, …)). The first argument must not be a
// quote-delimited literal (the pattern above covers those) and must not be
// the bare git binary.
const GIT_INDIRECT_SPAWN_PATTERN =
  /(?<![.\w$])(?:Bun\.)?(?:spawn|exec)(?:File)?(?:Async|Sync)?\s*\(\s*(?:\[\s*)?(?!(?:"|'|`)(?:\/usr\/bin\/)?git\b)([A-Za-z_$][\w$]*(?:\.[\w$]+)?)\s*(?:,\s*\.\.\.[\w$]+)?\s*[,)\]]/g;

// A promisify(spawn|exec…) binding under any name is an indirect runner:
// every call to the alias is a candidate indirect spawn. Bindings whose name
// still starts with spawn/exec are already covered by the pattern above.
const PROMISIFY_ALIAS_PATTERN =
  /(?<![.\w$])([A-Za-z_$][\w$]*)\s*=\s*promisify(?:Sync)?\s*\(\s*(?:[A-Za-z_$][\w$]*\.)?(?:spawn|exec)\w*\s*\)/g;

// A git binary string literal anywhere in the file marks it as a file whose
// variable-indirection spawns can receive "git".
const GIT_LITERAL_PATTERN = /("|'|`)(?:\/usr\/bin\/)?git\1/;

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

// hooklessGitEnv() deletes the inherited GIT_CONFIG_PARAMETERS (git applies
// it AFTER the GIT_CONFIG_* entries, so it could re-point the fence). A
// `{ ...process.env, ...hooklessGitEnv() }` object put the variable back —
// in either spread order the fence loses. The fence must be the base:
// hooklessGitEnv() already copies process.env itself.
const ENV_SPREAD_UNFENCE_PATTERN =
  /\{(?=[^{}]*hooklessGitEnv)(?=[^{}]*\.\.\.process\.env)[^{}]*\}/g;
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
  for (const match of source.matchAll(ENV_SPREAD_UNFENCE_PATTERN)) {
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
  // Variable indirection: the binary is not visible at the call, so each
  // call site that can receive "git" (any file with a git string literal)
  // must carry the fence marker near the call itself — a marker elsewhere in
  // the file exempts nothing. Promisified aliases contribute their call sites
  // as well.
  if (GIT_LITERAL_PATTERN.test(source)) {
    const callSites: RegExpMatchArray[] = [...source.matchAll(GIT_INDIRECT_SPAWN_PATTERN)];
    for (const alias of source.matchAll(PROMISIFY_ALIAS_PATTERN)) {
      const name = alias[1] ?? "";
      if (/^(?:Bun\.)?(?:spawn|exec)/.test(name)) continue;
      const callPattern = new RegExp(`(?<![.\\w$])${name}\\s*\\(`, "g");
      callSites.push(...source.matchAll(callPattern));
    }
    const seen = new Set<number>();
    for (const match of callSites) {
      const start = match.index ?? 0;
      if (seen.has(start)) continue;
      seen.add(start);
      const window = source.slice(
        Math.max(0, start - FENCE_WINDOW_BEFORE_CHARS),
        start + FENCE_WINDOW_AFTER_CHARS,
      );
      if (FENCE_MARKER_PATTERN.test(window)) continue;
      violations.push(violationAt(relPath, source, start));
    }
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
    [
      "execFile through a cmd parameter with a git literal in the file",
      [
        "const runTool = (cmd: string, args: string[]): void => {",
        '  execFile(cmd, args, { encoding: "utf8" });',
        "};",
        'runTool("git", ["status"]);',
      ].join("\n"),
    ],
    [
      "Bun.spawnSync with a variable binary inside the argv array",
      [
        "const runDelivery = (bin: string): void => {",
        '  Bun.spawnSync([bin, "push"], { cwd: "." });',
        "};",
        'runDelivery("git");',
      ].join("\n"),
    ],
    [
      "execFileAsync (promisified execFile) through a cmd parameter",
      [
        "const execFileAsync = promisify(execFileCb);",
        "const runTool = (cmd: string, args: string[]): void => execFileAsync(cmd, args);",
        'runTool("git", ["status"]);',
      ].join("\n"),
    ],
    [
      "a promisify(execFile) binding under an unrelated name",
      [
        "const runGit = promisify(execFileCb);",
        "const run = (cmd: string, args: string[]): void => runGit(cmd, args);",
        'runGit("git", ["status"]);',
      ].join("\n"),
    ],
    [
      "a process.env spread re-injecting GIT_CONFIG_PARAMETERS before the fence",
      'execFile("git", ["status"], { env: { ...process.env, ...hooklessGitEnv() } });',
    ],
    [
      "a process.env spread re-injecting GIT_CONFIG_PARAMETERS after the fence",
      "execFile('git', ['push'], { env: { ...hooklessGitEnv(), ...process.env } });",
    ],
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
    [
      "a variable-indirection spawn with no git literal in the file",
      "const runTool = (cmd: string, args: string[]): void => execFile(cmd, args);",
    ],
    [
      "a promisify alias in a file with no git literal",
      [
        "const runGit = promisify(execFileCb);",
        "const run = (cmd: string, args: string[]): void => runGit(cmd, args);",
        'run("rg", ["pattern"]);',
      ].join("\n"),
    ],
    [
      "a fenced variable-indirection runner",
      [
        "const env = hooklessGitEnv();",
        "const runTool = (cmd: string, args: string[]): void => execFile(cmd, args, { env });",
        'runTool("git", ["status"]);',
      ].join("\n"),
    ],
    [
      "the fence as the sole env base (it copies process.env itself)",
      'execFile("git", ["push"], { env: hooklessGitEnv() });',
    ],
    [
      "a process.env spread with no hooklessGitEnv in the same literal",
      'spawn("rg", ["pattern"], { env: { ...process.env } });',
    ],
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

  test("a fence marker elsewhere in the file does not exempt another unfenced runner", () => {
    const filler = "const note = 1;\n".repeat(120);
    const source = [
      "const fencedEnv = hooklessGitEnv();",
      "const runFenced = (cmd: string, args: string[]): void =>",
      "  execFile(cmd, args, { env: fencedEnv });",
      filler,
      "const runRaw = (cmd: string, args: string[]): void => execFile(cmd, args);",
      'runFenced("git", ["status"]);',
      'runRaw("git", ["status"]);',
    ].join("\n");
    const violations = scanSource("packages/core/src/probe.ts", source);
    expect(violations.map((v): string => v.snippet)).toEqual(["execFile(cmd, args);"]);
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
    expect(scanSource("packages/daemon/src/dispatch/capsule-probe.ts", source)).toHaveLength(0);
  });
});
