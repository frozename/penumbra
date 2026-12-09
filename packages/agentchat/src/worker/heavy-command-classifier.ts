export type HeavyCommandClass = "lint" | "typecheck" | "test" | "build";

const SHELL_BASENAMES = new Set(["bash", "sh", "zsh", "dash"]);
const INFO_FLAGS = new Set(["--version", "-v", "--help", "-h"]);
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const DURATION_RE = /^\d+(?:\.\d+)?(?:ms|[smhdw])?$/;
const SINGLE_WRAPPERS = new Set(["env", "nice", "npx", "bunx", "nohup", "setsid"]);
const TWO_TOKEN_WRAPPERS = new Map<string, ReadonlySet<string>>([
  ["pnpm", new Set(["exec", "dlx"])],
  ["yarn", new Set(["dlx"])],
  ["bun", new Set(["x", "exec"])],
]);
const DIRECT_CLASS = new Map<string, HeavyCommandClass>([
  ["eslint", "lint"],
  ["tsc", "typecheck"],
  ["vue-tsc", "typecheck"],
  ["vitest", "test"],
  ["jest", "test"],
]);

function basename(token: string): string {
  const idx = Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\"));
  return idx >= 0 ? token.slice(idx + 1) : token;
}

function isDashCFlag(token: string | undefined): boolean {
  return token !== undefined && token.length >= 2 && token.startsWith("-") && token.endsWith("c");
}

interface ScriptSegment {
  tokens: string[];
  backgrounded: boolean;
}

function splitScript(script: string): ScriptSegment[] {
  const segments: ScriptSegment[] = [];
  const separatorRe = /&&|\|\||[;|\n\r]|(?<![>&])&(?![&>])/g;
  const push = (text: string, backgrounded: boolean): void => {
    const tokens = text.split(/\s+/).filter(Boolean);
    if (tokens.length > 0) segments.push({ tokens, backgrounded });
  };
  let start = 0;
  for (;;) {
    const match = separatorRe.exec(script);
    if (match === null) break;
    push(script.slice(start, match.index), match[0] === "&");
    start = match.index + match[0].length;
  }
  push(script.slice(start), false);
  return segments;
}

const REDIRECT_OPERATOR_RE = /^(?:\d+)?(?:>>?|<)$|^&>$/;
const ATTACHED_REDIRECT_RE = /^(?:\d+)?(?:>>?|<)/;

function normalizeRedirections(tokens: readonly string[]): string[] {
  const normalized: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] ?? "";
    if (REDIRECT_OPERATOR_RE.test(token)) {
      i++;
      continue;
    }
    if (token.startsWith("&>") || ATTACHED_REDIRECT_RE.test(token)) continue;
    const redirectIndex = token.search(/[<>]/);
    if (redirectIndex >= 0) {
      const prefix = token.slice(0, redirectIndex);
      if (prefix.length > 0 && !/^\d+$/.test(prefix)) normalized.push(prefix);
      continue;
    }
    normalized.push(token);
  }
  return normalized;
}

const SCRIPT_CLASS = new Map<string, HeavyCommandClass>([
  ["lint", "lint"],
  ["typecheck", "typecheck"],
  ["type-check", "typecheck"],
  ["tsc", "typecheck"],
  ["check", "typecheck"],
  ["test", "test"],
  ["build", "build"],
]);

function mapScriptName(script: string | undefined): HeavyCommandClass | null {
  if (script === undefined) return null;
  return SCRIPT_CLASS.get(script.split(":")[0] ?? "") ?? null;
}

interface WrapperInspection {
  index: number;
  nohup: boolean;
  setsid: boolean;
}

/** Advances past one leading wrapper token pair; returns -1 when none matches. */
function stripStep(tokens: readonly string[], i: number, wrappers: WrapperInspection): number {
  const t = tokens[i] ?? "";
  if (ASSIGNMENT_RE.test(t) || SINGLE_WRAPPERS.has(t)) {
    if (t === "nohup") wrappers.nohup = true;
    if (t === "setsid") wrappers.setsid = true;
    return i + 1;
  }
  if (t === "timeout") {
    const next = tokens[i + 1];
    return next !== undefined && DURATION_RE.test(next) ? i + 2 : i + 1;
  }
  const next = tokens[i + 1];
  if (next !== undefined && (TWO_TOKEN_WRAPPERS.get(t)?.has(next) ?? false)) return i + 2;
  return -1;
}

function inspectWrappers(tokens: readonly string[]): WrapperInspection {
  const wrappers: WrapperInspection = { index: 0, nohup: false, setsid: false };
  for (;;) {
    const next = stripStep(tokens, wrappers.index, wrappers);
    if (next < 0) return wrappers;
    wrappers.index = next;
  }
}

function matchBunOrNpm(head: string, rest: string[]): HeavyCommandClass | null {
  if (head !== "bun" && head !== "npm") return null;
  if (rest[1] === "test") return "test";
  if (rest[1] !== undefined) {
    const direct = DIRECT_CLASS.get(rest[1]);
    if (direct !== undefined) return direct;
  }
  return rest[1] === "run" ? mapScriptName(rest[2]) : null;
}

function matchPackageRunner(head: string, rest: string[]): HeavyCommandClass | null {
  if (head !== "pnpm" && head !== "yarn") return null;
  const sub = rest[1];
  if (sub === undefined) return null;
  return mapScriptName(sub === "run" ? rest[2] : sub);
}

function matchRunner(head: string, rest: string[]): HeavyCommandClass | null {
  return matchBunOrNpm(head, rest) ?? matchPackageRunner(head, rest);
}

function classifySegment(
  tokens: readonly string[],
): { jobClass: HeavyCommandClass; nohup: boolean; setsid: boolean } | null {
  const normalized = normalizeRedirections(tokens);
  const wrappers = inspectWrappers(normalized);
  const rest = normalized.slice(wrappers.index);
  if (rest.length === 0 || rest.some((tok) => INFO_FLAGS.has(tok))) return null;
  const head = basename(rest[0] ?? "");
  const jobClass = DIRECT_CLASS.get(head) ?? matchRunner(head, rest);
  return jobClass === null ? null : { jobClass, nohup: wrappers.nohup, setsid: wrappers.setsid };
}

function segmentsOf(argv: readonly string[]): readonly ScriptSegment[] {
  const first = argv[0];
  if (first === undefined || !SHELL_BASENAMES.has(basename(first)) || !isDashCFlag(argv[1])) {
    return [{ tokens: [...argv], backgrounded: false }];
  }
  return splitScript(argv[2] ?? "");
}

export interface HeavyCommandAnalysis {
  jobClass: HeavyCommandClass;
  background: boolean;
  newSession: boolean;
}

export function analyzeHeavyCommand(argv: readonly string[]): HeavyCommandAnalysis | null {
  for (const seg of segmentsOf(argv)) {
    const classification = classifySegment(seg.tokens);
    if (classification !== null) {
      return {
        jobClass: classification.jobClass,
        background: seg.backgrounded || classification.nohup || classification.setsid,
        newSession: classification.setsid,
      };
    }
  }
  return null;
}

/**
 * Classify a spawn argv as a heavy repo command (lint / typecheck / test /
 * build) or null. Pure: no I/O. Shell `-c` scripts are split into segments on
 * `&&`, `||`, `;`, `|`, a lone background `&`, and newlines; the first heavy
 * segment wins.
 */
export function classifyHeavyCommand(argv: readonly string[]): HeavyCommandClass | null {
  return analyzeHeavyCommand(argv)?.jobClass ?? null;
}

const PROJECT_BUILD_TOOLS = new Set(["tsc", "vue-tsc"]);
const PROJECT_BUILD_FLAGS = new Set(["-b", "--build"]);

function segmentIsProjectBuild(tokens: readonly string[]): boolean {
  const toolIndex = tokens.findIndex((token) => PROJECT_BUILD_TOOLS.has(basename(token)));
  if (toolIndex < 0) return false;
  return tokens.slice(toolIndex + 1).some((token) => PROJECT_BUILD_FLAGS.has(token));
}

/**
 * DEC-6: whether argv is a project-build typecheck (`tsc -b` / `tsc --build`,
 * including runner- and shell-wrapped forms) rather than a typecheck-without-emit.
 * Project builds stay on the local heavy path when the cell sandbox backend is
 * configured; only typecheck-without-emit, test and lint route to it.
 */
export function isProjectBuildTypecheck(argv: readonly string[]): boolean {
  return segmentsOf(argv).some((segment) => segmentIsProjectBuild(segment.tokens));
}
