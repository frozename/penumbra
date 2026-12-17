import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type WorktreeGitHooksStatus = "empty" | "installed" | "missing" | "not_configured";

export interface WorktreeGitHooks {
  status: WorktreeGitHooksStatus;
  /** The core.hooksPath value exactly as git reports it; null when unset. */
  configured: string | null;
}

const BARE_HUSKY_PREPARE = /^\s*husky(?:\s+(install))?\s*$/;

/**
 * Read a worktree's package.json and return the argv to run husky directly,
 * only when the `prepare` script is a bare husky bootstrap (`husky` or
 * `husky install`). The legacy v8 `husky install` form keeps its `install`
 * argument, since husky run without it prints usage and installs no hooks.
 * Returns `null` when the file is missing, not valid JSON, or the prepare
 * script is anything else — including mixed scripts like
 * `husky && bun run build` — so callers never execute arbitrary user code.
 * Prefers the worktree's own `node_modules/.bin/husky` when present, since
 * the isolated install runs with `--ignore-scripts` and husky is then
 * already on disk; falls back to `bun x husky` otherwise.
 */
export function detectHookInstallerArgv(wtPath: string): string[] | null {
  const packageJsonPath = path.join(wtPath, "package.json");
  try {
    const raw = fs.readFileSync(packageJsonPath, "utf8");
    const pkg = JSON.parse(raw) as { scripts?: { prepare?: unknown } };
    const prepare = pkg.scripts?.prepare;
    if (typeof prepare !== "string") return null;
    const match = BARE_HUSKY_PREPARE.exec(prepare);
    if (match === null) return null;
    const legacyArgs: string[] = match[1] === "install" ? ["install"] : [];
    const localBin = path.join(wtPath, "node_modules", ".bin", "husky");
    return isExecutableFile(localBin)
      ? [localBin, ...legacyArgs]
      : ["bun", "x", "husky", ...legacyArgs];
  } catch {
    return null;
  }
}

export function resolveGitHooksDir(wtPath: string, configured: string): string {
  if (configured === "~" || configured.startsWith("~/")) {
    return path.join(os.homedir(), configured.slice(1));
  }
  // git runs hooks from the working-tree root (githooks(5)), so a relative
  // core.hooksPath resolves inside each worktree, never in the main checkout.
  return path.isAbsolute(configured) ? configured : path.resolve(wtPath, configured);
}

const CLIENT_HOOK_NAMES: ReadonlySet<string> = new Set([
  "applypatch-msg",
  "commit-msg",
  "fsmonitor-watchman",
  "p4-changelist",
  "p4-post-changelist",
  "p4-pre-submit",
  "p4-prepare-changelist",
  "post-applypatch",
  "post-checkout",
  "post-commit",
  "post-index-change",
  "post-merge",
  "post-rewrite",
  "pre-applypatch",
  "pre-auto-gc",
  "pre-commit",
  "pre-merge-commit",
  "pre-push",
  "pre-rebase",
  "prepare-commit-msg",
  "reference-transaction",
  "sendemail-validate",
]);

function isExecutableFile(filePath: string): boolean {
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function classifyGitHooks(wtPath: string, configured: string | null): WorktreeGitHooks {
  if (configured === null) return { status: "not_configured", configured: null };
  // git treats an empty core.hooksPath as set and then runs no hooks at all.
  if (configured === "") return { status: "missing", configured };
  const dir = resolveGitHooksDir(wtPath, configured);
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return { status: "missing", configured };
  }
  const installed: boolean = entries.some(
    (name: string): boolean =>
      CLIENT_HOOK_NAMES.has(name) && isExecutableFile(path.join(dir, name)),
  );
  return { status: installed ? "installed" : "empty", configured };
}

/**
 * Environment that disables every git hook AND any fsmonitor helper for the
 * child process through the GIT_CONFIG_* config-injection mechanism (git >=
 * 2.31). Worktree plumbing that materialises agent-owned refs uses it instead
 * of an argv `-c` prefix: the hook fence must not change the argv shape
 * callers and fixtures match. core.fsmonitor is fenced with the hooksPath
 * entry because git executes a configured fsmonitor command (agent-writable
 * and possibly relative to the worktree) on every status/diff.
 */
export function hooklessGitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // An inherited GIT_CONFIG_COUNT (operator credential or safe.directory
  // injection) must survive: the fence appends its entries after the
  // inherited ones instead of resetting the count and dropping them.
  // GIT_CONFIG_PARAMETERS is the exception: git applies it AFTER the
  // GIT_CONFIG_* entries, so an inherited value could re-point core.hooksPath
  // or core.fsmonitor and defeat the fence; it is dropped instead.
  const inherited = Number(env.GIT_CONFIG_COUNT ?? "");
  const startIndex = Number.isInteger(inherited) && inherited >= 0 ? inherited : 0;
  const inheritedEnv: NodeJS.ProcessEnv = { ...env };
  delete inheritedEnv.GIT_CONFIG_PARAMETERS;
  return {
    ...inheritedEnv,
    GIT_CONFIG_COUNT: String(startIndex + 2),
    [`GIT_CONFIG_KEY_${String(startIndex)}`]: "core.hooksPath",
    [`GIT_CONFIG_VALUE_${String(startIndex)}`]: "/dev/null",
    [`GIT_CONFIG_KEY_${String(startIndex + 1)}`]: "core.fsmonitor",
    [`GIT_CONFIG_VALUE_${String(startIndex + 1)}`]: "false",
  };
}

/**
 * argv form of the same fence: prepend `-c core.hooksPath=/dev/null` AND
 * `-c core.fsmonitor=false` for call sites that build a minimal env of their
 * own (where the GIT_CONFIG_* keys would have to be added by hand) or that
 * match the argv shape directly. git executes a configured fsmonitor command
 * (agent-writable and possibly relative to the worktree) on every
 * status/diff, so the argv fence must neutralize it exactly like the env
 * fence does; the two forms may not drift apart. Penumbra's own host-side
 * git never runs repository hooks or fsmonitor helpers.
 */
export function hooklessGitArgv(args: readonly string[]): string[] {
  return ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args];
}
