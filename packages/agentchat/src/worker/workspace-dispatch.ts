import type { WorkspaceContext } from "@penumbra/api-contract";

import { resolveOperatorConfigPath } from "@penumbra/config";
import { type DispatchEventInput, resolveSandboxDenyRoots } from "@penumbra/core";
import * as path from "node:path";

import type { AgentChatConfig } from "../config/types.js";
import type { MergeResult } from "./merge-reconciler.js";
import type { WriteToolsExecutor } from "./write-tools-executor.js";

import {
  guardNonGitDispatch,
  type NonGitGuardHandoff,
  type NonGitGuardRegistry,
  workspaceContextOf,
} from "./non-git-guard.js";
import { diffWorkspace } from "./workspace-close.js";
import {
  checkWorkspaceVolume,
  validateWorkspaceContext,
  type VolumeDeps,
  type WorkspaceFailureCode,
  type WorkspaceFailureReason,
  type WorkspaceLayout,
} from "./workspace-context.js";
import { type SeedFailureCode, type SeedListing, seedWorkspace } from "./workspace-seed.js";

// The worker's non-git dispatch branch (docs/non-git-project-contexts.md section 6.1): validate
// the handoff's workspace context, seed attempt-<n>, and run the agent there. Nothing here runs
// git, creates .git, records a branch or uses the ACP warm pool. Until the files reconciler
// lands, every completed context dispatch reports the interim result below, never merged.

export interface WorkspaceDispatchHandoff {
  handoff_id: string;
  to_agent: string;
  message: string;
  project_id?: string | null;
  /** The row's pre-claim count; the attempt being run is this plus one. */
  dispatch_attempts?: number | null;
  permission_profile?: string | null;
  branch_name?: string | null;
  /** The caller's checkout, denied under a profile exactly as on the git path. */
  caller_cwd?: string | null;
  workspace_context?: unknown;
}

export interface WorkspaceDispatchDeps {
  /** The worker's workspaces root. Injected: no env var is read for it yet. */
  workspacesRoot: string | undefined;
  storageRoot: string;
  /** The operator config directory (projects.yaml, agents.yaml). */
  configDir: string;
  /** The worker's own checkout. */
  workerCwd: string;
  workerId: string;
  onEvent: (event: DispatchEventInput) => void;
  volume?: VolumeDeps;
  /** Other spellings of the source, such as the registry's pre-realpath root_path. */
  sourceSpellings?: readonly (string | null | undefined)[];
}

/** The directory holding projects.yaml and agents.yaml. */
export function operatorConfigDir(env: Record<string, string | undefined> = process.env): string {
  return path.dirname(resolveOperatorConfigPath("agents.yaml", env));
}

export type WorkspaceDispatchFailureReason = WorkspaceFailureReason | "project_mismatch";

export class WorkspaceDispatchError extends Error {
  constructor(
    readonly code: WorkspaceFailureCode | SeedFailureCode,
    detail: string,
    readonly reason?: WorkspaceDispatchFailureReason,
  ) {
    super(`${code}: ${detail}`);
    this.name = "WorkspaceDispatchError";
  }
}

export interface WorkspaceDispatch<H extends WorkspaceDispatchHandoff> {
  context: WorkspaceContext;
  layout: WorkspaceLayout;
  overrideConfig: AgentChatConfig;
  dispatchedHandoff: H;
  executorRoot: string;
  sandboxDenyRoots?: readonly string[];
  /** Walks the attempt again and emits dispatch.workspace_closed. Never throws. */
  close: () => Promise<void>;
}

// A path-name character: a match followed or preceded by one is part of a longer name
// (/data/notes-archive, /x/data/notes), so it is not the source.
const PATH_NAME_CHAR = String.raw`[\w.@+~-]`;

function escapeRegExp(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

// macOS links /tmp, /var and /etc to /private, so a path under them has two spellings.
const PRIVATE_LINKED = /^\/(?:private\/)?(?:tmp|var|etc)(?:\/|$)/;

// Each spelling, and its other form when it is under a directory macOS links to /private.
function sourceForms(spellings: readonly (string | null | undefined)[]): string[] {
  const forms = new Set<string>();
  for (const raw of spellings) {
    if (typeof raw !== "string" || !path.isAbsolute(raw)) continue;
    const form = path.resolve(raw);
    if (form === path.parse(form).root) continue;
    forms.add(form);
    if (!PRIVATE_LINKED.test(form)) continue;
    forms.add(form.startsWith("/private/") ? form.slice("/private".length) : `/private${form}`);
  }
  // Longest first, so a longer spelling wins over its own prefix.
  return [...forms].sort((a, b) => b.length - a.length);
}

/**
 * Rewrites each occurrence of the source, in any of its spellings, to the attempt directory.
 * Only a whole path matches: it must end the text or be followed by a separator or a character
 * that cannot be part of a path name.
 */
export function rewriteSourcePath(
  message: string,
  spellings: readonly (string | null | undefined)[],
  attemptDir: string,
): string {
  const forms = sourceForms(spellings);
  if (forms.length === 0) return message;
  const pattern = new RegExp(
    `(?<!${PATH_NAME_CHAR}|/)(?:${forms.map(escapeRegExp).join("|")})(?!${PATH_NAME_CHAR})`,
    "g",
  );
  return message.replace(pattern, () => attemptDir);
}

export const WORKSPACE_GUARD_TEXT_HEAD = "This dispatch runs in a workspace directory.";

function guardText(attemptDir: string, kind: WorkspaceContext["kind"]): string {
  return [
    WORKSPACE_GUARD_TEXT_HEAD,
    `Work only in: ${attemptDir}`,
    "This directory is not a git repository and there is no branch to commit to.",
    "Do not run git, create a .git directory or open a pull request; your files are collected from this directory.",
    ...(kind === "directory"
      ? [
          "The project's source directory is read-only input: it was copied here, so do not read or write it.",
        ]
      : []),
  ].join("\n");
}

// The stored context's keys. A presented context (GET /handoffs/:id) adds attempt, attempt_dir
// and ready_at; reading non-strictly drops them, so no path is ever taken from the payload.
function storedContext(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const c = raw as Record<string, unknown>;
  const limits = c.seed_limits as Record<string, unknown> | null | undefined;
  return {
    v: c.v,
    kind: c.kind,
    project_id: c.project_id,
    source_root: c.source_root,
    workspaces_root: c.workspaces_root,
    expected_outputs: c.expected_outputs,
    seed_limits:
      typeof limits === "object" && limits !== null
        ? { max_bytes: limits.max_bytes, max_files: limits.max_files }
        : limits,
    reconcile: c.reconcile,
    verify_sha256: c.verify_sha256,
  };
}

function event(
  deps: WorkspaceDispatchDeps,
  handoffId: string,
  kind: DispatchEventInput["kind"],
  meta: Record<string, unknown>,
): void {
  deps.onEvent({
    handoff_id: handoffId,
    worker_id: deps.workerId,
    source: "worker",
    kind,
    ts: new Date().toISOString(),
    meta,
  });
}

function refuse(
  deps: WorkspaceDispatchDeps,
  handoffId: string,
  attempt: number,
  failure: {
    code: WorkspaceFailureCode | SeedFailureCode;
    message: string;
    reason?: WorkspaceDispatchFailureReason;
  },
): never {
  event(deps, handoffId, "dispatch.workspace_failed", {
    code: failure.code,
    attempt,
    message: failure.message,
    ...(failure.reason === undefined ? {} : { reason: failure.reason }),
  });
  throw new WorkspaceDispatchError(failure.code, failure.message, failure.reason);
}

function workspaceConfig(
  config: AgentChatConfig,
  agent: string,
  layout: WorkspaceLayout,
): AgentChatConfig {
  return {
    ...config,
    agents: config.agents.map((a) => {
      if (a.name !== agent) return a;
      const opts = a.options ?? {};
      return {
        ...a,
        options: {
          ...opts,
          cwd: layout.attemptDir,
          repoRoot: layout.attemptDir,
          // Warm processes are keyed by repo root and keep their first dispatch's environment.
          warm_pool: false,
          warmPool: false,
          env: { ...opts.env, PENUMBRA_STORAGE_ROOT: layout.stateDir },
        },
      };
    }),
  };
}

async function closeWorkspace(
  deps: WorkspaceDispatchDeps,
  handoffId: string,
  layout: WorkspaceLayout,
  listing: SeedListing,
): Promise<void> {
  const started = performance.now();
  try {
    const changes = await diffWorkspace(layout.attemptDir, listing);
    event(deps, handoffId, "dispatch.workspace_closed", {
      attempt: layout.attempt,
      ...changes,
      duration_ms: Math.round(performance.now() - started),
    });
  } catch (err) {
    event(deps, handoffId, "dispatch.workspace_closed", {
      attempt: layout.attempt,
      error: (err as NodeJS.ErrnoException).code ?? "walk_failed",
      duration_ms: Math.round(performance.now() - started),
    });
  }
}

/**
 * Validate, check the volume and seed attempt-<n>, where n is the row's pre-claim
 * dispatch_attempts plus one, so a requeued handoff gets a fresh attempt directory. Emits
 * dispatch.workspace_ready, or dispatch.workspace_failed and throws WorkspaceDispatchError.
 */
export async function setUpWorkspaceDispatch<H extends WorkspaceDispatchHandoff>(
  handoff: H,
  config: AgentChatConfig,
  deps: WorkspaceDispatchDeps,
): Promise<WorkspaceDispatch<H>> {
  const id = handoff.handoff_id;
  const attempt = (handoff.dispatch_attempts ?? 0) + 1;
  const validation = await validateWorkspaceContext({
    context: storedContext(workspaceContextOf(handoff)),
    workerRoot: deps.workspacesRoot,
    handoffId: id,
    dispatchAttempts: attempt,
  });
  if (!validation.ok) refuse(deps, id, attempt, validation);
  const { context, layout } = validation;
  if (context.project_id !== handoff.project_id) {
    refuse(deps, id, attempt, {
      code: "workspace_context_missing",
      message: "the context names a different project than the handoff",
      reason: "project_mismatch",
    });
  }
  const seedBytes = context.kind === "directory" ? context.seed_limits.max_bytes : 0;
  const volume = await checkWorkspaceVolume(layout.root, seedBytes, deps.volume);
  if (!volume.ok) refuse(deps, id, attempt, volume);
  const seed = await seedWorkspace({ context, layout });
  if (!seed.ok) refuse(deps, id, attempt, seed);
  event(deps, id, "dispatch.workspace_ready", {
    kind: context.kind,
    attempt,
    files: seed.files,
    directories: seed.directories,
    bytes: seed.bytes,
    skipped: seed.skipped,
    duration_ms: Math.round(seed.durationMs),
  });

  const sourced =
    context.source_root === null
      ? handoff.message
      : rewriteSourcePath(
          handoff.message,
          [context.source_root, ...(deps.sourceSpellings ?? [])],
          layout.attemptDir,
        );
  const sandboxDenyRoots =
    handoff.permission_profile !== undefined && handoff.permission_profile !== null
      ? resolveSandboxDenyRoots(layout.attemptDir, [
          context.source_root,
          deps.storageRoot,
          deps.configDir,
          // Covers every sibling attempt and state directory.
          layout.root,
          deps.workerCwd,
          handoff.caller_cwd ?? null,
        ])
      : undefined;
  return {
    context,
    layout,
    overrideConfig: workspaceConfig(config, handoff.to_agent, layout),
    dispatchedHandoff: {
      ...handoff,
      branch_name: null,
      message: `${sourced}\n\n${guardText(layout.attemptDir, context.kind)}`,
    },
    executorRoot: layout.attemptDir,
    ...(sandboxDenyRoots === undefined ? {} : { sandboxDenyRoots }),
    close: () => closeWorkspace(deps, id, layout, seed.listing),
  };
}

export const FILES_RECONCILE_UNAVAILABLE = "files_reconcile_unavailable";

export interface InterimResultDeps {
  postProgress: (handoffId: string, payload: Record<string, unknown>) => Promise<void>;
  captureResult?: (handoffId: string, result: MergeResult) => Promise<void> | void;
  notifyResult?: (handoffId: string, result: MergeResult) => Promise<void> | void;
  log: { warn: (obj: object, msg: string) => void };
}

/**
 * The terminal result of a completed context dispatch until the files reconciler replaces it:
 * test_failed with verification_environment_error, never merged. It runs no command.
 */
export async function reportInterimFilesResult(
  handoffId: string,
  deps: InterimResultDeps,
): Promise<MergeResult> {
  const result: MergeResult = {
    status: "test_failed",
    verification_environment_error: true,
    regression_summary: JSON.stringify({ code: FILES_RECONCILE_UNAVAILABLE }),
  };
  try {
    await deps.postProgress(handoffId, { type: "merge-result", handoff_id: handoffId, ...result });
    result.progressReported = true;
  } catch (err) {
    result.progressReported = false;
    deps.log.warn({ handoffId, err: String(err) }, "interim files result post failed");
  }
  for (const sink of [deps.captureResult, deps.notifyResult]) {
    try {
      await sink?.(handoffId, result);
    } catch (err) {
      deps.log.warn({ handoffId, err: String(err) }, "interim files result sink failed");
    }
  }
  return result;
}

// The worker's routing between the two dispatch paths. Each choice lives here, behind a small
// helper, so the worker holds only the calls and the choice is pinned by behavioural tests.

/** Where runDispatch sends a handoff: its attempt directory, or a resolved git cwd. */
export type DispatchTarget = { route: "workspace" } | { route: "git"; cwd: string };

/** Routes before any cwd resolution: a context handoff never reaches the cwd resolver. */
export async function routeDispatch(
  handoff: NonGitGuardHandoff,
  registry: NonGitGuardRegistry,
  resolveCwd: () => Promise<string>,
): Promise<DispatchTarget> {
  if ((await guardNonGitDispatch(handoff, registry)) === "workspace") return { route: "workspace" };
  return { route: "git", cwd: await resolveCwd() };
}

export interface DispatchSetup<H> {
  overrideConfig: AgentChatConfig;
  dispatchedHandoff: H;
  executor: WriteToolsExecutor;
  sandboxDenyRoots?: readonly string[];
  /** Set by the workspace path only: emits dispatch.workspace_closed. */
  close?: () => Promise<void>;
}

export function setUpRoutedDispatch<S>(
  target: DispatchTarget,
  routes: { workspace: () => Promise<S>; git: (cwd: string) => Promise<S> },
): Promise<S> {
  return target.route === "workspace" ? routes.workspace() : routes.git(target.cwd);
}

export interface WorkspaceWorkerDeps extends WorkspaceDispatchDeps {
  buildExecutor: (root: string, sandboxDenyRoots?: readonly string[]) => WriteToolsExecutor;
  registerExecutor: (handoffId: string, executor: WriteToolsExecutor) => void;
  /** The worker's last per-dispatch config edit (the orchestrate tools). */
  finishConfig: (config: AgentChatConfig) => AgentChatConfig;
}

/** The workspace path's setup: no worktree, cwd resolution, branch or warm pool. */
export async function setUpWorkspaceWorker<H extends WorkspaceDispatchHandoff>(
  handoff: H,
  config: AgentChatConfig,
  deps: WorkspaceWorkerDeps,
): Promise<DispatchSetup<H>> {
  const workspace = await setUpWorkspaceDispatch(handoff, config, deps);
  const { executorRoot, sandboxDenyRoots, dispatchedHandoff, close } = workspace;
  const executor = deps.buildExecutor(executorRoot, sandboxDenyRoots);
  deps.registerExecutor(handoff.handoff_id, executor);
  return {
    overrideConfig: deps.finishConfig(workspace.overrideConfig),
    dispatchedHandoff,
    executor,
    ...(sandboxDenyRoots === undefined ? {} : { sandboxDenyRoots }),
    close,
  };
}

/** A workspace dispatch has no repo affinity (its attempt directory is new), so no grace. */
export function claimGraceMsFor(handoff: NonGitGuardHandoff, compute: () => number): number {
  return workspaceContextOf(handoff) === undefined ? compute() : 0;
}

export interface InterimResultClient {
  postProgress: (handoffId: string, event: Record<string, unknown>) => Promise<void>;
  captureAgentPerformanceFromReconciler: (body: {
    handoff_id: string;
    result: Record<string, unknown>;
  }) => Promise<void>;
}

export function interimResultDepsFor(
  client: InterimResultClient,
  notifyResult: (handoffId: string, result: MergeResult) => Promise<void>,
  log: InterimResultDeps["log"],
): InterimResultDeps {
  return {
    postProgress: (id, payload) => client.postProgress(id, payload),
    captureResult: (id, result) =>
      client.captureAgentPerformanceFromReconciler({ handoff_id: id, result: { ...result } }),
    notifyResult,
    log,
  };
}

/**
 * The reconciler for a completed dispatch. A workspace dispatch bypasses the merge reconciler
 * and reports the interim result, so it never merges; a git dispatch is reconciled as before.
 */
export function reconcileCompletedDispatch(
  handoff: NonGitGuardHandoff & { handoff_id: string },
  deps: {
    reconcileWorktree: (handoffId: string) => Promise<MergeResult>;
    interim: InterimResultDeps;
  },
): Promise<MergeResult> {
  return workspaceContextOf(handoff) === undefined
    ? deps.reconcileWorktree(handoff.handoff_id)
    : reportInterimFilesResult(handoff.handoff_id, deps.interim);
}
