import type { WorkspaceContext } from "@penumbra/api-contract";
import type { DispatchEventInput } from "@penumbra/core";

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { AgentChatConfig } from "@src/config/types.js";
import type { MergeResult } from "@src/worker/merge-reconciler.js";
import { WorkspaceContextMissingError } from "@src/worker/non-git-guard.js";
import { DEFAULT_SANDBOX_CONFIG } from "@src/worker/sandbox-config.js";
import {
  claimGraceMsFor,
  FILES_RECONCILE_UNAVAILABLE,
  interimResultDepsFor,
  reconcileCompletedDispatch,
  routeDispatch,
  setUpRoutedDispatch,
  setUpWorkspaceWorker,
  type WorkspaceWorkerDeps,
} from "@src/worker/workspace-dispatch.js";
import { WriteToolsExecutor } from "@src/worker/write-tools-executor.js";

// The worker's choices between the git path and the workspace path, pinned by behaviour.

const HANDOFF_ID = "h-route0001";
let base: string;
let source: string;

function context(): WorkspaceContext {
  return {
    v: 1,
    kind: "directory",
    project_id: "notes",
    source_root: source,
    workspaces_root: path.join(base, "workspaces"),
    expected_outputs: [],
    seed_limits: { max_bytes: 1024 ** 2, max_files: 100 },
    reconcile: "outputs",
    verify_sha256: null,
  };
}

const gitHandoff = { handoff_id: HANDOFF_ID, project_id: "app" };
const registry = {
  get: (id: string): { kind: "git" | "directory" } | undefined =>
    id === "app"
      ? { kind: "git" as const }
      : id === "notes"
        ? { kind: "directory" as const }
        : undefined,
  reload: mock(() => Promise.resolve()),
};

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-wsroute-")));
  source = path.join(base, "source");
  fs.mkdirSync(source);
  fs.mkdirSync(path.join(base, "workspaces"));
  fs.writeFileSync(path.join(source, "a.md"), "a\n");
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

describe("routeDispatch", () => {
  test("a handoff with a context routes to the workspace and never resolves a cwd", async () => {
    const resolveCwd = mock(() => Promise.resolve("/srv/notes"));
    const target = await routeDispatch(
      { project_id: "notes", workspace_context: context() },
      registry,
      resolveCwd,
    );
    expect(target).toEqual({ route: "workspace" });
    expect(resolveCwd).not.toHaveBeenCalled();
  });

  test("a git handoff routes to git with the resolved cwd", async () => {
    const resolveCwd = mock(() => Promise.resolve("/srv/app"));
    expect(await routeDispatch(gitHandoff, registry, resolveCwd)).toEqual({
      route: "git",
      cwd: "/srv/app",
    });
    expect(resolveCwd).toHaveBeenCalledTimes(1);
  });

  test("a null context is no context: a non-git project still fails closed", async () => {
    const resolveCwd = mock(() => Promise.resolve("/srv/notes"));
    const err = await routeDispatch(
      { project_id: "notes", workspace_context: null },
      registry,
      resolveCwd,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceContextMissingError);
    expect(resolveCwd).not.toHaveBeenCalled();
  });
});

describe("setUpRoutedDispatch", () => {
  test("runs only the workspace setup for a workspace target", async () => {
    const git = mock((_cwd: string) => Promise.resolve("git"));
    const workspace = mock(() => Promise.resolve("workspace"));
    expect(await setUpRoutedDispatch({ route: "workspace" }, { workspace, git })).toBe("workspace");
    expect(git).not.toHaveBeenCalled();
  });

  test("runs only the git setup, with the cwd, for a git target", async () => {
    const git = mock((_cwd: string) => Promise.resolve("git"));
    const workspace = mock(() => Promise.resolve("workspace"));
    expect(await setUpRoutedDispatch({ route: "git", cwd: "/srv/app" }, { workspace, git })).toBe(
      "git",
    );
    expect(git.mock.calls).toEqual([["/srv/app"]]);
    expect(workspace).not.toHaveBeenCalled();
  });
});

describe("claimGraceMsFor", () => {
  test("a context handoff has no claim grace and skips the affinity computation", () => {
    const compute = mock(() => 30_000);
    expect(claimGraceMsFor({ workspace_context: context() }, compute)).toBe(0);
    expect(compute).not.toHaveBeenCalled();
  });

  test("a git handoff keeps the computed grace", () => {
    expect(claimGraceMsFor(gitHandoff, () => 30_000)).toBe(30_000);
    expect(claimGraceMsFor({ ...gitHandoff, workspace_context: null }, () => 30_000)).toBe(30_000);
  });
});

describe("reconcileCompletedDispatch", () => {
  const merged: MergeResult = { status: "merged" };

  function reconcilers(): {
    reconcileWorktree: ReturnType<typeof mock<(id: string) => Promise<MergeResult>>>;
    postProgress: ReturnType<typeof mock<() => Promise<void>>>;
    deps: Parameters<typeof reconcileCompletedDispatch>[1];
  } {
    const reconcileWorktree = mock((_id: string) => Promise.resolve(merged));
    const postProgress = mock(() => Promise.resolve());
    return {
      reconcileWorktree,
      postProgress,
      deps: { reconcileWorktree, interim: { postProgress, log: { warn: () => undefined } } },
    };
  }

  test("a git dispatch goes to the merge reconciler and reports no interim result", async () => {
    const r = reconcilers();
    expect(await reconcileCompletedDispatch(gitHandoff, r.deps)).toBe(merged);
    expect(r.reconcileWorktree.mock.calls).toEqual([[HANDOFF_ID]]);
    expect(r.postProgress).not.toHaveBeenCalled();
  });

  test("a context dispatch bypasses the merge reconciler and is never merged", async () => {
    const r = reconcilers();
    const result = await reconcileCompletedDispatch(
      { ...gitHandoff, workspace_context: context() },
      r.deps,
    );
    expect(result).toMatchObject({
      status: "test_failed",
      verification_environment_error: true,
      regression_summary: JSON.stringify({ code: FILES_RECONCILE_UNAVAILABLE }),
    });
    expect(r.reconcileWorktree).not.toHaveBeenCalled();
    expect(r.postProgress).toHaveBeenCalledTimes(1);
  });

  test("the interim deps post progress, capture the result and notify", async () => {
    const postProgress = mock((_id: string, _event: Record<string, unknown>) => Promise.resolve());
    const capture = mock((_body: { handoff_id: string; result: Record<string, unknown> }) =>
      Promise.resolve(),
    );
    const notify = mock((_id: string, _result: MergeResult) => Promise.resolve());
    const deps = interimResultDepsFor(
      { postProgress, captureAgentPerformanceFromReconciler: capture },
      notify,
      { warn: () => undefined },
    );
    await reconcileCompletedDispatch(
      { handoff_id: HANDOFF_ID, workspace_context: context() },
      { reconcileWorktree: () => Promise.resolve(merged), interim: deps },
    );
    expect(postProgress.mock.calls[0]?.[1]).toMatchObject({
      type: "merge-result",
      status: "test_failed",
    });
    expect(capture.mock.calls[0]?.[0]).toMatchObject({
      handoff_id: HANDOFF_ID,
      result: { status: "test_failed", progressReported: true },
    });
    expect(notify.mock.calls[0]?.[1]).toMatchObject({ status: "test_failed" });
  });
});

describe("setUpWorkspaceWorker", () => {
  function executorFor(root: string): WriteToolsExecutor {
    return new WriteToolsExecutor({
      worktreeRoot: root,
      permissionCallback: () => Promise.resolve("approve"),
      auditEmitter: { emit: () => Promise.resolve() },
      sandboxConfig: DEFAULT_SANDBOX_CONFIG,
      logger: {
        warn: () => undefined,
        info: () => undefined,
        debug: () => undefined,
        error: () => undefined,
      },
      handoffId: HANDOFF_ID,
      dispatchId: HANDOFF_ID,
      gitWorktree: false,
    });
  }

  test("builds and registers the executor on the attempt and finishes the config", async () => {
    const events: DispatchEventInput[] = [];
    const registered: string[] = [];
    const built: { root: string; deny: readonly string[] | undefined }[] = [];
    const config: AgentChatConfig = { agents: [{ name: "executor", adapter: "stdio-acp" }] };
    const deps: WorkspaceWorkerDeps = {
      workspacesRoot: path.join(base, "workspaces"),
      storageRoot: path.join(base, "storage"),
      configDir: path.join(base, "config"),
      workerCwd: base,
      workerId: "w-1",
      onEvent: (e) => {
        events.push(e);
      },
      volume: { statfs: () => Promise.resolve({ bavail: 1n << 40n, bsize: 1 }) },
      buildExecutor: (root, deny) => {
        built.push({ root, deny });
        return executorFor(root);
      },
      registerExecutor: (id) => {
        registered.push(id);
      },
      finishConfig: (c) => ({ ...c, agents: [...c.agents, { name: "added", adapter: "x" }] }),
    };
    const setup = await setUpWorkspaceWorker(
      {
        handoff_id: HANDOFF_ID,
        to_agent: "executor",
        project_id: "notes",
        message: `Read ${source}/a.md`,
        workspace_context: context(),
      },
      config,
      deps,
    );
    const attempt = path.join(base, "workspaces", "notes", HANDOFF_ID, "attempt-1");
    expect(built).toEqual([{ root: attempt, deny: undefined }]);
    expect(setup.executor.worktreeRoot).toBe(attempt);
    expect(setup.executor.gitWorktree).toBe(false);
    expect(registered).toEqual([HANDOFF_ID]);
    expect(setup).not.toHaveProperty("sandboxDenyRoots");
    expect(setup.overrideConfig.agents.map((a) => a.name)).toEqual(["executor", "added"]);
    expect(setup.dispatchedHandoff.message).toStartWith(`Read ${attempt}/a.md`);
    await setup.close?.();
    expect(events.map((e) => e.kind)).toEqual([
      "dispatch.workspace_ready",
      "dispatch.workspace_closed",
    ]);
    await setup.executor.dispose();
  });
});
