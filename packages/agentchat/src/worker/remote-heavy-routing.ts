import { accessSync, constants } from "node:fs";
import { realpath } from "node:fs/promises";
import { delimiter, isAbsolute, join, relative } from "node:path";

import { type HeavyCommandAnalysis, isProjectBuildTypecheck } from "./heavy-command-classifier.js";
import {
  remoteArgvFor,
  type RemoteHeavyClass,
  type ResolvedRemoteHeavyConfig,
  TESTHOST_FORWARDED_ENV,
} from "./testhost-executor.js";

/**
 * Remote-heavy routing for sandboxed spawns (#713 split-out): decides whether a
 * classified command runs through a remote heavy executor, and which local
 * reason applies when it does not. Pure routing — never spawns.
 */

export interface RemoteHeavyRoutingInput {
  argv: string[];
  cwd: string;
  /** Sandbox PATH used for the bun-on-path check; defaults to '/usr/bin:/bin'. */
  path?: string;
  worktreeRoot?: string;
  envOverride?: Record<string, string>;
}

export interface RemoteAttempt {
  cfg: ResolvedRemoteHeavyConfig;
  jobClass: RemoteHeavyClass;
  remoteArgv: string[];
  sandboxPath: string;
}

export type RemoteHeavyRouting =
  | { kind: "remote"; attempt: RemoteAttempt }
  | { kind: "local"; reason: string };

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function basename(token: string): string {
  const idx = Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\"));
  return idx >= 0 ? token.slice(idx + 1) : token;
}

function executableOnPath(binary: string, searchPath: string): boolean {
  return searchPath
    .split(delimiter)
    .filter(Boolean)
    .some((dir) => isExecutableFile(join(dir, binary)));
}

function bunAvailableForRemote(argv: readonly string[], searchPath: string): boolean {
  const first = argv[0];
  if (
    first !== undefined &&
    isAbsolute(first) &&
    (basename(first) === "bun" || basename(first) === "bunx")
  ) {
    return isExecutableFile(first);
  }
  return executableOnPath("bun", searchPath);
}

async function cwdInsideWorktreeRoot(worktreeRoot: string, cwd: string): Promise<boolean> {
  try {
    const [rootReal, cwdReal] = await Promise.all([realpath(worktreeRoot), realpath(cwd)]);
    const rel = relative(rootReal, cwdReal);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  } catch {
    return false;
  }
}

function envOverrideIsForwarded(envOverride: Record<string, string> | undefined): boolean {
  const forwarded: readonly string[] = TESTHOST_FORWARDED_ENV;
  return Object.keys(envOverride ?? {}).every((key) => forwarded.includes(key));
}

/**
 * Decides whether a spawned command runs through a remote heavy executor. When it does
 * not, `reason` says why the local path runs instead, so the spawn result carries an
 * executor fallback reason even without a remote attempt.
 */
export async function routeRemoteHeavy(
  opts: RemoteHeavyRoutingInput,
  analysis: HeavyCommandAnalysis | null,
  cfg: ResolvedRemoteHeavyConfig | null,
): Promise<RemoteHeavyRouting> {
  // not_heavy is classified before the remote config: a non-heavy command needs
  // no sandbox, so it stays local even when remote terminals are disabled and
  // the must-block gate must not read that as a refused lease.
  if (analysis === null) return { kind: "local", reason: "not_heavy" };
  if (!cfg?.terminals) return { kind: "local", reason: "remote_disabled" };
  if (analysis.jobClass === "build" || analysis.background || opts.worktreeRoot === undefined) {
    return { kind: "local", reason: "remote_ineligible" };
  }
  // DEC-6: at the first cutover the cell sandbox backend keeps project builds local;
  // only typecheck-without-emit, test and lint route to the cell client.
  if (cfg.backend === "llamactl" && isProjectBuildTypecheck(opts.argv)) {
    return { kind: "local", reason: "tsc_build_local" };
  }
  if (!envOverrideIsForwarded(opts.envOverride)) {
    return { kind: "local", reason: "env_not_forwarded" };
  }
  const remoteArgv = remoteArgvFor(opts.argv);
  if (remoteArgv === null) return { kind: "local", reason: "argv_not_remote_safe" };
  const sandboxPath = opts.path ?? "/usr/bin:/bin";
  if (!(await cwdInsideWorktreeRoot(opts.worktreeRoot, opts.cwd))) {
    return { kind: "local", reason: "cwd_outside_worktree" };
  }
  if (!bunAvailableForRemote(opts.argv, sandboxPath)) {
    return { kind: "local", reason: "bun_unavailable" };
  }
  return { kind: "remote", attempt: { cfg, jobClass: analysis.jobClass, remoteArgv, sandboxPath } };
}
