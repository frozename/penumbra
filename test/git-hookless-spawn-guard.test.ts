import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";

// A git invocation that can run repository hooks (core.hooksPath / filter
// drivers) or fsmonitor helpers must pass an explicit fence — hooklessGitArgv,
// hooklessGitEnv, or an inline GIT_CONFIG_*/core.hooksPath=/dev/null fence —
// resolved structurally from the call's own arguments. Comments never satisfy
// the fence: a spawn site is fenced by the options/env/argv it passes, not by
// prose sitting near it.
const REPO_ROOT = resolve(import.meta.dir, "..");

const SCANNED_TREES = [
  "packages/core/src",
  "packages/daemon/src",
  "packages/agentchat/src/worker",
  "packages/cli/src",
];

const FENCE_MARKER_PATTERN =
  /hooklessGitArgv|hooklessGitEnv|GIT_CONFIG_KEY_0|core\.hooksPath=\/dev\/null/;

// Heuristic: a file may only need indirect-runner checks when it references a
// git binary somewhere; without any git literal, no indirect runner in it is
// ever a git invocation.
const GIT_LITERAL_PATTERN = /["'`\/](?:usr\/bin\/)?git["'\s`]/;

const SIMPLE_GIT_IMPORT_PATTERN =
  /(?:^|\n)\s*(?:import|export)\s+[^;"']*\s+from\s+["']simple-git["']/g;

// node:child_process spawn/exec family, sync and async variants, however bound
// (plain import, type-annotated import, or promisify).
const SPAWN_FAMILY_PATTERN = /^(?:spawn|exec)(?:File)?(?:Async|Sync)?$/;

// A shell-form or argv-form git binary literal.
const GIT_ARG_BINARY_PATTERN = /^(?:\/usr\/bin\/)?git(?:\s|$)/;

// True exemptions only — every entry names the file and the enclosing symbol
// (or an L<line> marker) plus the reason the site does not carry its own
// fence. Comments never satisfy the fence; only entries here do.
const ALLOWLIST: Record<string, { reason: string }> = {
  "packages/core/src/worktree/manager.ts#defaultRunner": {
    reason:
      "generic runner for arbitrary binaries (git, bun, npm, cp); forwards caller options unchanged. Every git invocation in WorktreeManager routes through the private git() method, which passes env: hooklessGitEnv().",
  },
  "packages/core/src/worktree/manager.ts#spawnSilent": {
    reason:
      "stdio-ignore leg of defaultRunner for arbitrary binaries; same contract — git callers supply env: hooklessGitEnv() via opts.env.",
  },
  "packages/agentchat/src/worker/commit-integrity.ts#defaultRunner": {
    reason:
      "generic forwarding runner; probeCommitIntegrity wraps its default runner and injects env: hooklessGitEnv() into every git call it makes, and the deps.runner/deps.env seams are test fixtures.",
  },
  "packages/agentchat/src/worker/code-staleness.ts#resolveWorkerCodeSha": {
    reason:
      "default passthrough forwards caller options unchanged; its only git call in this function passes env: hooklessGitEnv(), and deps.execFileSync is a test seam.",
  },
  "packages/agentchat/src/worker/code-staleness.ts#resolveWorkerCodeShaAsync": {
    reason:
      "default passthrough forwards caller options unchanged; its only git call in this function passes env: hooklessGitEnv(), and deps.execFile is a test seam.",
  },
  "packages/agentchat/src/worker/worktree-snapshot.ts#defaultRunner": {
    reason:
      "generic forwarding runner; every git call in getWorktreeSnapshot runs with an env defaulting to hooklessGitEnv() (plus GIT_OPTIONAL_LOCKS=0), and production callers pass no deps.env.",
  },
  "packages/agentchat/src/worker/github-pr-helper.ts#defaultSpawnRunner": {
    reason:
      "default runner forwards caller options unchanged; the hook-bearing git push call site passes env: hooklessGitEnv(), and the ls-remote probe is a plumbing read that runs no hooks.",
  },
  "packages/agentchat/src/worker/merge-reconciler.ts#runCommand": {
    reason:
      "the only unfenced branch is the injected deps.exec — a test seam that must fence itself; production never injects it and startCommand applies hooklessGitEnv() whenever the binary is git.",
  },
  "packages/agentchat/src/worker/merge-reconciler.ts#coreInstallRunner": {
    reason:
      "the injected deps.exec lane is a test seam that must fence itself; without an injection the install command routes through runCommand/startCommand, which fence git.",
  },
  "packages/agentchat/src/worker/shard-pilot-io.ts#runCapture": {
    reason:
      "generic process-group capture runner; argv and env come from the caller, and its git invocation builds the argv with hooklessGitArgv.",
  },
  "packages/daemon/src/dispatch/capsule-probe.ts#defaultCapsuleExec": {
    reason:
      "capsule sandbox probe for read-only subcommands (rev-parse/cat-file/ls-files); the capsule contract forbids -c options and the capsule manages the child env",
  },
  "packages/daemon/src/dispatch/capsule-probe.ts#runAllowedGit": {
    reason:
      "capsule read-only git lane: argv is validated against a subcommand allowlist that excludes hook-bearing commands, and the capsule manages the child env",
  },
  "packages/daemon/src/dispatch/capsule-shadow.ts#defaultEffectiveHooksPath": {
    reason:
      "reads the repository's configured core.hooksPath to observe the value the capsule must honor; a GIT_CONFIG_* fence would mask the observed value itself",
  },
  "packages/cli/src/commands/delivery-github.ts#commands": {
    reason:
      "the only hookful command in this file is git push, and the file's runner is the single spawn boundary for every CLI command; the fence belongs to the caller-supplied options, which pass hooklessGitEnv() for the push",
  },
  "packages/cli/src/commands/delivery-policy.ts#runGit": {
    reason:
      "delivery lane git runner: hookless callers pass hooklessGitArgv-fenced argv, and gitObserved() deliberately runs unfenced to read the repository's real core.hooksPath, which any env fence would mask",
  },
  "packages/cli/src/commands/delivery-policy.ts#runGates": {
    reason:
      "launches an operator policy verification tool under sandbox-exec with a minimal env; the tool binary is resolved with Bun.which against a restricted PATH and is never host git; the file's git inspection is fenced (git) or deliberately observable (gitObserved)",
  },
  "packages/cli/src/commands/dispatch.ts#openEditorAndReadMessage": {
    reason:
      "launches the operator-configured $EDITOR on a temp commit-message file; the git invocations elsewhere in this file are built with hooklessGitArgv",
  },
};

const SCANNED_SOURCE_SUFFIX = ".ts";

interface Violation {
  file: string;
  line: number;
  snippet: string;
}

interface VariableBinding {
  name: string;
  node: ts.VariableDeclaration;
}

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...listSourceFiles(full));
    } else if (entry.endsWith(SCANNED_SOURCE_SUFFIX) && !entry.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

function violationAt(file: string, source: string, position: number): Violation {
  const lineStart = source.lastIndexOf("\n", position) + 1;
  const lineEnd = source.indexOf("\n", position);
  const line = source.slice(lineStart, lineEnd === -1 ? source.length : lineEnd);
  return {
    file,
    line: source.slice(0, position).split("\n").length,
    snippet: line.slice(0, 200),
  };
}

// Comment-free text of a node range, via the TypeScript scanner so template
// bodies and string contents survive while prose does not.
function stripComments(text: string): string {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    text,
  );
  const kept: string[] = [];
  for (;;) {
    const token = scanner.scan();
    if (token === ts.SyntaxKind.EndOfFileToken) {
      break;
    }
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      continue;
    }
    kept.push(text.slice(scanner.getTokenPos(), scanner.getTokenEnd()));
  }
  return kept.join("");
}

function dottedName(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) {
    return expr.text;
  }
  if (ts.isPropertyAccessExpression(expr)) {
    return expr.name.text;
  }
  return null;
}

// Bun.spawn / Bun.spawnSync / Bun.spawn* family receivers only.
function receiverFamilyName(expr: ts.Expression): string | null {
  if (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === "Bun"
  ) {
    return expr.name.text;
  }
  return null;
}

function collectVariableBindings(sf: ts.SourceFile): VariableBinding[] {
  const bindings: VariableBinding[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined
    ) {
      bindings.push({ name: node.name.text, node });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return bindings;
}

function collectFunctionDeclarations(sf: ts.SourceFile): Map<string, ts.FunctionDeclaration> {
  const functions = new Map<string, ts.FunctionDeclaration>();
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name !== null && !functions.has(node.name.text)) {
      functions.set(node.name.text, node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return functions;
}

// `const runGit = promisify(execFile)` / `promisify(execFileCb)`, including
// `?? fallback` forms and type annotations.
function collectPromisifyAliases(sf: ts.SourceFile): Set<string> {
  const aliases = new Set<string>();
  const bindings = collectVariableBindings(sf);
  for (const binding of bindings) {
    let init = binding.node.initializer;
    if (init === null || init === undefined) {
      continue;
    }
    if (
      ts.isBinaryExpression(init) &&
      init.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
    ) {
      init = init.right;
    }
    while (
      ts.isAsExpression(init) ||
      ts.isSatisfiesExpression(init) ||
      ts.isParenthesizedExpression(init)
    ) {
      init = init.expression;
    }
    if (!ts.isCallExpression(init)) {
      continue;
    }
    const callee = dottedName(init.expression);
    if (callee !== "promisify" && callee !== "promisifySync") {
      continue;
    }
    const target = init.arguments[0];
    if (target !== undefined && ts.isIdentifier(target) && /^(?:spawn|exec)/.test(target.text)) {
      aliases.add(binding.name);
    }
  }
  return aliases;
}

type BinaryKind = "git" | "other" | "indirect";

function elementBinaryKind(node: ts.Node): BinaryKind {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return GIT_ARG_BINARY_PATTERN.test(node.text) ? "git" : "other";
  }
  if (ts.isArrayLiteralExpression(node)) {
    const first = node.elements[0];
    return first === undefined ? "indirect" : elementBinaryKind(first);
  }
  if (ts.isObjectLiteralExpression(node)) {
    for (const property of node.properties) {
      if (ts.isPropertyAssignment(property) && property.name.getText() === "cmd") {
        return elementBinaryKind(property.initializer);
      }
    }
    return "indirect";
  }
  return "indirect";
}

function firstArgumentBinaryKind(call: ts.CallExpression): BinaryKind {
  const first = call.arguments[0];
  return first === undefined ? "indirect" : elementBinaryKind(first);
}

function resolveBinding(
  name: string,
  position: number,
  bindings: VariableBinding[],
): ts.VariableDeclaration | undefined {
  // Nearest same-name declaration preceding the use site; a linear approximation
  // of lexical scope that is good enough for a guard heuristic.
  let best: ts.VariableDeclaration | undefined;
  for (const binding of bindings) {
    if (binding.name !== name) {
      continue;
    }
    const start = binding.node.getStart();
    if (start <= position && (best === undefined || start > best.getStart())) {
      best = binding.node;
    }
  }
  return best?.initializer;
}

// Structural fence check: collect comment-free text from the call's own
// arguments, following const bindings (nearest enclosing declaration wins) and
// same-file function declarations one level deep, then look for a fence marker.
function callCarriesFence(
  call: ts.CallExpression,
  bindings: VariableBinding[],
  functions: Map<string, ts.FunctionDeclaration>,
): boolean {
  const parts: string[] = [];
  const seen = new Set<ts.Node>();
  const walk = (node: ts.Node, depth: number): void => {
    if (depth > 5 || seen.has(node)) {
      return;
    }
    seen.add(node);
    if (ts.isIdentifier(node)) {
      const init = resolveBinding(node.text, node.getStart(), bindings);
      const decl = init === undefined ? functions.get(node.text) : undefined;
      if (init !== undefined) {
        walk(init, depth + 1);
      } else if (decl !== undefined) {
        walk(decl, depth + 1);
      }
      return;
    }
    parts.push(stripComments(node.getText()));
    ts.forEachChild(node, (child) => {
      walk(child, depth);
    });
  };
  for (const argument of call.arguments) {
    walk(argument, 0);
  }
  return FENCE_MARKER_PATTERN.test(parts.join("\n"));
}

function enclosingSymbol(node: ts.Node, sf: ts.SourceFile): string {
  let fallback: string | null = null;
  let current: ts.Node | undefined = node;
  while (current !== undefined && current !== sf) {
    if (ts.isFunctionDeclaration(current) && current.name !== null) {
      return current.name.text;
    }
    if (
      ts.isVariableDeclaration(current) &&
      ts.isIdentifier(current.name) &&
      fallback === null &&
      // A binding whose initializer is a call holds a result, not a runner
      // definition; keep walking for the declaration that defines the runner.
      !(current.initializer !== undefined && ts.isCallExpression(current.initializer))
    ) {
      fallback = current.name.text;
    }
    current = current.parent;
  }
  return fallback ?? `L${String(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1)}`;
}

function isShellTemplateTag(node: ts.TaggedTemplateExpression): boolean {
  const tag = node.tag;
  if (ts.isIdentifier(tag) && tag.text === "$") {
    return true;
  }
  return (
    ts.isPropertyAccessExpression(tag) &&
    tag.name.text === "$" &&
    ts.isIdentifier(tag.expression) &&
    tag.expression.text === "Bun"
  );
}

function scanSource(relPath: string, source: string): Violation[] {
  const violations: Violation[] = [];
  for (const match of source.matchAll(SIMPLE_GIT_IMPORT_PATTERN)) {
    violations.push(violationAt(relPath, source, match.index ?? 0));
  }
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true);
  const bindings = collectVariableBindings(sf);
  const functions = collectFunctionDeclarations(sf);
  const aliases = collectPromisifyAliases(sf);
  const fileMentionsGit = GIT_LITERAL_PATTERN.test(source);

  const addViolation = (node: ts.Node): void => {
    const key = `${relPath}#${enclosingSymbol(node, sf)}`;
    if (ALLOWLIST[key] === undefined) {
      violations.push(violationAt(relPath, source, node.getStart(sf)));
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      // Bare identifiers (however bound) or Bun.spawn/Bun.spawnSync receivers
      // only: a regex or lodash `.exec(...)` is not this guard's business.
      const callee = ts.isPropertyAccessExpression(node.expression)
        ? receiverFamilyName(node.expression)
        : ts.isIdentifier(node.expression)
          ? node.expression.text
          : null;
      const isFamily =
        callee !== null && (SPAWN_FAMILY_PATTERN.test(callee) || aliases.has(callee));
      const kind = firstArgumentBinaryKind(node);
      if (isFamily && (kind === "git" || (kind === "indirect" && fileMentionsGit))) {
        if (!callCarriesFence(node, bindings, functions)) {
          addViolation(node);
        }
      }
    }
    if (
      ts.isTaggedTemplateExpression(node) &&
      isShellTemplateTag(node) &&
      /^\s*`\s*(?:\/usr\/bin\/)?git\b/.test(node.template.getText())
    ) {
      addViolation(node);
    }
    if (ts.isObjectLiteralExpression(node)) {
      const spreadsProcessEnv = node.properties.some(
        (property) =>
          ts.isSpreadAssignment(property) && property.expression.getText() === "process.env",
      );
      // Spreading process.env beside hooklessGitEnv() re-adds exactly the
      // variable the fence drops, whichever side of the spread it lands on.
      if (spreadsProcessEnv && stripComments(node.getText()).includes("hooklessGitEnv")) {
        violations.push(violationAt(relPath, source, node.getStart(sf)));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}
const SYNTHETIC_FILE = "packages/daemon/src/synthetic-guard-probe.ts";

describe("git spawn form detection", () => {
  const forms: Array<[string, string]> = [
    ["spawn (async)", 'spawn("git", ["status"]);'],
    ["absolute git path", 'spawn("/usr/bin/git", ["status"]);'],
    ["spawnSync", 'spawnSync("git", ["status"]);'],
    ["execFile", 'execFile("git", ["status"]);'],
    ["execFileSync", 'execFileSync("git", ["status"]);'],
    ["shell-string exec", 'exec("git rev-parse HEAD");'],
    ["Bun.spawn argv array", 'Bun.spawn(["git", "status"]);'],
    ["Bun.spawnSync cmd option", 'Bun.spawnSync({ cmd: ["git", "status"] });'],
    ["Bun shell template", "Bun.$`git commit -m x`;"],
    ["shell template without Bun prefix", "$`git status`;"],
    ["template-literal binary", 'spawn(`git`, ["status"]);'],
  ];
  for (const [label, source] of forms) {
    test(`${label} is detected`, () => {
      const wrapped = `import { exec, execFile, execFileSync, spawn, spawnSync } from "node:child_process";\n${source}\n`;
      expect(scanSource(SYNTHETIC_FILE, wrapped).length).toBe(1);
    });
  }

  // Forms the base regex guard caught and an earlier AST rewrite dropped:
  // renamed imports, namespace/receiver calls, promisified receivers, Bun
  // spawns with a variable binary, and simple-git's non-static import forms.
  const restoredForms: Array<[string, string]> = [
    [
      "renamed execFile import",
      `import { execFile as execFileCb } from "node:child_process";
execFileCb("git", ["status"]);`,
    ],
    [
      "short renamed execFile import",
      `import { execFile as ef } from "node:child_process";
ef("git", ["status"]);`,
    ],
    [
      "namespace receiver call",
      `import * as cp from "node:child_process";
cp.execFile("git", ["status"]);`,
    ],
    [
      "module-identifier receiver call",
      `import * as child_process from "node:child_process";
child_process.spawnSync("git", ["status"]);`,
    ],
    [
      "deps object receiver call",
      `declare const deps: { execFile: (cmd: string, args: string[]) => void };
deps.execFile("git", ["status"]);`,
    ],
    [
      "this receiver exec",
      `class Runner {
  exec(cmd: string, args: string[]): void {
    void cmd;
    void args;
  }
  run(): void {
    this.exec("git", ["status"]);
  }
}`,
    ],
    [
      "promisified receiver call",
      `import * as cp from "node:child_process";
import { promisify } from "node:util";
const runGit = promisify(cp.execFile);
runGit("git", ["status"]);`,
    ],
    [
      "require child_process receiver",
      `const cp = require("node:child_process");
cp.execFileSync("git", ["status"]);`,
    ],
    [
      "Bun.spawnSync with a variable binary",
      `const runDelivery = (bin: string): void => {
  Bun.spawnSync([bin, "push"], { cwd: "." });
};
runDelivery("git");`,
    ],
    [
      "execSync shell string",
      `import { execSync } from "node:child_process";
execSync("git rev-parse HEAD");`,
    ],
    ["simple-git side-effect import", `import "simple-git";`],
    ["simple-git dynamic import", `const mod = await import("simple-git");`],
    ["simple-git require", `const mod = require("simple-git");`],
  ];
  for (const [label, source] of restoredForms) {
    test(`${label} is detected`, () => {
      expect(scanSource(SYNTHETIC_FILE, source).length).toBe(1);
    });
  }

  test("execFile through a cmd parameter is detected when the file mentions a git binary", () => {
    const source = `import { execFile } from "node:child_process";
const runTool = (cmd: string, args: string[]): void => {
  execFile(cmd, args, { encoding: "utf8" });
};
runTool("git", ["status"]);
`;
    expect(scanSource(SYNTHETIC_FILE, source).length).toBe(1);
  });

  test("a promisified execFile binding is detected however it is annotated", () => {
    const source = `import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFileCb);
execFileAsync("git", ["status"]);
`;
    expect(scanSource(SYNTHETIC_FILE, source).length).toBe(1);
  });

  test("a promisify(execFile) binding under an unrelated name is detected", () => {
    const source = `import { execFile } from "node:child_process";
import { promisify } from "node:util";
type ExecFn = (cmd: string, args: string[]) => Promise<void>;
const runGit: ExecFn = promisify(execFile) as ExecFn;
runGit("git", ["status"]);
`;
    expect(scanSource(SYNTHETIC_FILE, source).length).toBe(1);
  });

  const ignoredForms: Array<[string, string]> = [
    ["non-git spawn", 'spawn("rg", ["pattern"]);'],
    ["non-git execFile literal", 'execFile("git-log-wrapper", ["log"]);'],
    ["lsof execFile", 'execFile("lsof", ["-d", "cwd"]);'],
    ["shell template without git", "Bun.$`ls -la`;"],
    ["comment mentioning simple-git", "// simple-git is not used here; nothing to spawn."],
    [
      "indirect runner in a file with no git literal",
      `import { execFile } from "node:child_process";
function runTool(cmd: string, args: string[]): void {
  execFile(cmd, args);
}
runTool(process.argv[2] ?? "rg", []);
`,
    ],
    [
      "promisify alias in a file with no git literal",
      `import { execFile } from "node:child_process";
import { promisify } from "node:util";
const run = promisify(execFile);
await run("rg", []);
`,
    ],
    [
      "RegExp exec is not a runner",
      `import { execFile } from "node:child_process";
const re = /git status/;
function probe(cmd: string): void {
  re.exec(cmd);
}
`,
    ],
    ["interpolation, not a shell tag", "const msg = `cost: ${String(1)}`;"],
  ];
  for (const [label, source] of ignoredForms) {
    test(`${label} is not a violation`, () => {
      expect(scanSource(SYNTHETIC_FILE, source).length).toBe(0);
    });
  }

  test("spreading process.env beside hooklessGitEnv is flagged in either order", () => {
    // One violation per source: the call resolves a fence reference, but the
    // env literal itself re-adds the dropped variable and is always a violation.
    const spreadFirst = `const child = spawn("git", ["status"], { env: { ...process.env, ...hooklessGitEnv() } });`;
    const spreadSecond = `const child = spawn("git", ["status"], { env: { ...hooklessGitEnv(), ...process.env } });`;
    expect(scanSource(SYNTHETIC_FILE, spreadFirst).length).toBe(1);
    expect(scanSource(SYNTHETIC_FILE, spreadSecond).length).toBe(1);
  });

  test("hooklessGitEnv alone and a bare process.env spread are not flagged", () => {
    const fencedOnly = `const child = spawn("git", ["status"], { env: hooklessGitEnv() });`;
    const bareSpread = `const child = spawn("rg", ["pattern"], { env: { ...process.env } });`;
    expect(scanSource(SYNTHETIC_FILE, fencedOnly).length).toBe(0);
    expect(scanSource(SYNTHETIC_FILE, bareSpread).length).toBe(0);
  });

  test("a process.env spread hidden behind an alias beside hooklessGitEnv is flagged", () => {
    const source = `const base = process.env;
const child = spawn("git", ["status"], { env: { ...base, ...hooklessGitEnv() } });`;
    expect(scanSource(SYNTHETIC_FILE, source).length).toBe(1);
  });

  test("Object.assign reconstitution of process.env beside hooklessGitEnv is flagged", () => {
    const source = `const child = spawn("git", ["status"], { env: Object.assign({}, process.env, hooklessGitEnv()) });`;
    expect(scanSource(SYNTHETIC_FILE, source).length).toBe(1);
  });

  test("an alias spread or Object.assign without hooklessGitEnv is not flagged", () => {
    const aliasSpread = `const base = process.env;
const child = spawn("rg", ["pattern"], { env: { ...base } });`;
    const assignAlone = `const child = spawn("rg", ["pattern"], { env: Object.assign({}, process.env) });`;
    expect(scanSource(SYNTHETIC_FILE, aliasSpread).length).toBe(0);
    expect(scanSource(SYNTHETIC_FILE, assignAlone).length).toBe(0);
  });
});

describe("structural fence behavior", () => {
  test("a fenced spawn is not a violation", () => {
    const source = `import { spawn } from "node:child_process";
const child = spawn("git", ["status"], { env: hooklessGitEnv() });
`;
    expect(scanSource(SYNTHETIC_FILE, source).length).toBe(0);
  });

  test("a fenced argv built through a const is not a violation", () => {
    const source = `import { spawn } from "node:child_process";
const argv = hooklessGitArgv(["status"]);
Bun.spawn({ cmd: ["git", ...argv] });
`;
    expect(scanSource(SYNTHETIC_FILE, source).length).toBe(0);
  });

  test("an inline GIT_CONFIG fence under a long argv is not a violation", () => {
    const argv = ["-c", "diff.external=", "status"];
    const env = {
      GIT_CONFIG_KEY_0: "diff.external",
      GIT_CONFIG_VALUE_0: "",
      GIT_CONFIG_COUNT: "1",
    };
    const source = `import { spawn } from "node:child_process";
const child = spawn("git", ${JSON.stringify(argv)}, { env: ${JSON.stringify(env)} });
`;
    expect(scanSource(SYNTHETIC_FILE, source).length).toBe(0);
  });

  test("an unfenced spawn is a violation even with a fence elsewhere in the file", () => {
    const source = `import { execFile, spawn } from "node:child_process";
function runFenced(): void {
  spawn("git", ["status"], { env: hooklessGitEnv() });
}
function runRaw(): void {
  execFile("git", ["status"]);
}
runFenced();
runRaw();
`;
    const violations = scanSource(SYNTHETIC_FILE, source);
    expect(violations).toHaveLength(1);
    expect(violations[0]?.snippet).toContain("execFile");
  });

  test("a fence fifty lines away does not exempt an unfenced runner (fence window is gone)", () => {
    const lines = ['import { execFile, spawn } from "node:child_process";'];
    lines.push(
      "function runFenced(): void {",
      '  spawn("git", ["status"], { env: hooklessGitEnv() });',
      "}",
    );
    for (let index = 0; index < 50; index += 1) {
      lines.push(`// filler line ${String(index)}`);
    }
    lines.push("function runRaw(): void {", '  execFile("git", ["status"]);', "}");
    const violations = scanSource(SYNTHETIC_FILE, lines.join("\n"));
    expect(violations).toHaveLength(1);
    expect(violations[0]?.snippet).toContain("execFile");
  });

  test("a comment naming hooklessGitEnv next to an unfenced call does not fence it", () => {
    const source = `import { execFile } from "node:child_process";
// This runner is safe: it always inherits hooklessGitEnv and hooklessGitArgv
// from the process environment, so git never runs repository hooks here.
execFile("git", ["status"]);
`;
    const violations = scanSource(SYNTHETIC_FILE, source);
    expect(violations).toHaveLength(1);
    expect(violations[0]?.snippet).toContain("execFile");
  });

  test("a fence inside a comment does not fence the call", () => {
    const source = `import { execFile } from "node:child_process";
/* hooklessGitEnv() applied by the caller */
execFile("git", ["status"]);
`;
    expect(scanSource(SYNTHETIC_FILE, source).length).toBe(1);
  });

  test("a simple-git import is a violation even in an otherwise fenced file", () => {
    const source = `import { simpleGit } from "simple-git";
import { spawn } from "node:child_process";
const git = simpleGit();
const child = spawn("git", ["status"], { env: hooklessGitEnv() });
`;
    expect(scanSource(SYNTHETIC_FILE, source).length).toBe(1);
  });

  test("probe A: a fenced const env in one function does not fence another function", () => {
    const source = `import { execFile } from "node:child_process";
function fenced(): void {
  const env = hooklessGitEnv();
  execFile("git", ["status"], { env });
}
function raw(): void {
  execFile("git", ["status"], { env: process.env });
}
`;
    const violations = scanSource(SYNTHETIC_FILE, source);
    expect(violations).toHaveLength(1);
    expect(violations[0]?.snippet).toContain("process.env");
  });

  test("probe B: a parameter named env shadows an outer fenced const", () => {
    const source = `import { execFile } from "node:child_process";
const env = hooklessGitEnv();
function raw(env: string): void {
  execFile("git", ["status"], { env });
}
`;
    expect(scanSource(SYNTHETIC_FILE, source).length).toBe(1);
  });

  test("probe C: an args parameter shadows a module-level fenced args", () => {
    const source = `import { execFile } from "node:child_process";
const args = hooklessGitArgv(["status"]);
function raw(args: string[]): void {
  execFile("git", args);
}
`;
    expect(scanSource(SYNTHETIC_FILE, source).length).toBe(1);
  });

  test("probe D: a runner parameter shadows a fenced opts declared before it", () => {
    const source = `import { execFile } from "node:child_process";
const opts = { env: hooklessGitEnv() };
const runner = (cmd: string, args: string[], opts: Record<string, unknown>): void => {
  execFile(cmd, args, opts);
};
runner("git", ["status"], {});
`;
    expect(scanSource(SYNTHETIC_FILE, source).length).toBe(1);
  });

  test("probe E: a string literal naming hooklessGitEnv is not a fence", () => {
    const source = `import { execFile } from "node:child_process";
execFile("git", ["status"], { env: process.env, note: "hooklessGitEnv" });
`;
    expect(scanSource(SYNTHETIC_FILE, source).length).toBe(1);
  });

  test("probe F: a dead hooklessGitEnv call in a helper is not a fence for its return value", () => {
    const source = `import { execFile } from "node:child_process";
function mkOpts(): Record<string, unknown> {
  hooklessGitEnv();
  return { env: process.env };
}
execFile("git", ["status"], mkOpts());
`;
    expect(scanSource(SYNTHETIC_FILE, source).length).toBe(1);
  });

  test("a helper whose return value carries the fence does fence the call", () => {
    const source = `import { execFile } from "node:child_process";
function mkFencedOpts(): Record<string, unknown> {
  return { env: hooklessGitEnv() };
}
execFile("git", ["status"], mkFencedOpts());
`;
    expect(scanSource(SYNTHETIC_FILE, source).length).toBe(0);
  });

  test("a fenced variable-indirection runner is not a violation", () => {
    const source = `import { execFile } from "node:child_process";
const env = hooklessGitEnv();
const runTool = (cmd: string, args: string[]): void => execFile(cmd, args, { env });
runTool("git", ["status"]);
`;
    expect(scanSource(SYNTHETIC_FILE, source).length).toBe(0);
  });

  test("a comment inside the call arguments does not fence the call", () => {
    const source = `import { execFile } from "node:child_process";
execFile("git", ["status"], { /* hooklessGitEnv() applied by the caller */ });
`;
    expect(scanSource(SYNTHETIC_FILE, source).length).toBe(1);
  });

  test("an allowlisted symbol is skipped, the same body under another symbol is not", () => {
    const body = `import { exec } from "node:child_process";
export async function runAllowedGit(exec: ExecFn, cwd: string, argv: string[], env: NodeJS.ProcessEnv): Promise<void> {
  const result = await exec("git", argv, { cwd, env });
}
`;
    expect(scanSource("packages/daemon/src/dispatch/capsule-probe.ts", body).length).toBe(0);
    const renamed = body.replace("runAllowedGit", "runUnlistedGit");
    expect(scanSource("packages/daemon/src/dispatch/capsule-probe.ts", renamed).length).toBe(1);
  });
});

describe("scanned trees", () => {
  test("every scanned tree exists", () => {
    for (const tree of SCANNED_TREES) {
      expect(statSync(join(REPO_ROOT, tree)).isDirectory()).toBe(true);
    }
  });

  test("allowlist entries name real scanned files, symbols and reasons", () => {
    for (const [key, entry] of Object.entries(ALLOWLIST)) {
      expect(entry.reason.length).toBeGreaterThan(0);
      const separator = key.indexOf("#");
      const file = key.slice(0, separator);
      const symbol = key.slice(separator + 1);
      expect(SCANNED_TREES.some((tree) => file.startsWith(`${tree}/`))).toBe(true);
      const source = readFileSync(join(REPO_ROOT, file), "utf8");
      if (/^L\d+$/.test(symbol)) {
        const line = Number(symbol.slice(1));
        expect(source.split("\n")[line - 1] ?? "").toMatch(/spawn|exec/i);
      } else {
        const declaration = new RegExp(
          `(?:function\\s+${symbol}\\b|(?:const|let|var)\\s+${symbol}\\b)`,
        );
        expect(declaration.test(source)).toBe(true);
      }
    }
  });

  test("no scanned file spawns git through an unfenced call", () => {
    const offenders: string[] = [];
    for (const tree of SCANNED_TREES) {
      for (const file of listSourceFiles(join(REPO_ROOT, tree))) {
        const rel = file.slice(REPO_ROOT.length + 1);
        for (const violation of scanSource(rel, readFileSync(file, "utf8"))) {
          offenders.push(`${violation.file}:${String(violation.line)} ${violation.snippet}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
