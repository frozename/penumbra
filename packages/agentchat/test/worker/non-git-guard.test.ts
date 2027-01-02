import type { DispatchEventInput, Logger } from "@penumbra/core";
import type { ProjectKind } from "@penumbra/core/projects/kind";

import { afterEach, describe, expect, mock, test } from "bun:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DispatchHandoffResult } from "@src/cli/dispatch-handoff.js";
import { createWorkerDispatcher, type WorkerDispatcherDeps } from "@src/worker/dispatcher.js";
import { guardNonGitDispatch, WorkspaceContextMissingError } from "@src/worker/non-git-guard.js";
import {
  resolveDispatchCwd,
  resolveDispatchCwdWithReload,
  UnknownProjectError,
} from "@src/worker/project-cwd.js";
import { WorkerProjectRegistry } from "@src/worker/project-registry.js";

type Entry = { project_id: string; root_path: string; kind?: ProjectKind };

// A registry holder shaped like WorkerProjectRegistry: get() reads the current
// view, reload() swaps in the next one.
function registry(
  initial: Entry[],
  afterReload?: Entry[],
): {
  get: (id: string) => Entry | undefined;
  reload: ReturnType<typeof mock>;
} {
  let entries = initial;
  return {
    get: (id) => entries.find((e) => e.project_id === id),
    reload: mock(() => {
      if (afterReload) entries = afterReload;
      return Promise.resolve({ ok: true, count: entries.length });
    }),
  };
}

const git: Entry = { project_id: "app", root_path: "/srv/app" };
const directory: Entry = { project_id: "notes", root_path: "/srv/notes", kind: "directory" };
// A scratch entry has no root; the worker registry type still reads one, so
// the guard must refuse it before anything reads root_path.
const scratch = { project_id: "pad", kind: "scratch" } as unknown as Entry;

describe("guardNonGitDispatch", () => {
  test("a scratch handoff with no context fails with workspace_context_missing", async () => {
    const reg = registry([scratch]);
    const err = await guardNonGitDispatch({ project_id: "pad" }, reg).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceContextMissingError);
    expect((err as WorkspaceContextMissingError).code).toBe("workspace_context_missing");
    expect((err as Error).message).toStartWith("workspace_context_missing:");
    expect((err as Error).message).toContain("scratch");
  });

  test("a directory handoff with no context fails with workspace_context_missing", async () => {
    const reg = registry([directory]);
    const err = await guardNonGitDispatch({ project_id: "notes", workspace_context: null }, reg)
      .then(() => null)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceContextMissingError);
    expect(reg.reload).not.toHaveBeenCalled();
  });

  test("a handoff that carries a context takes the workspace branch without a registry read", async () => {
    const reg = registry([]);
    const get = mock(reg.get);
    const route = await guardNonGitDispatch(
      { project_id: "notes", workspace_context: { kind: "directory" } },
      { get, reload: reg.reload },
    );
    expect(route).toBe("workspace");
    expect(get).not.toHaveBeenCalled();
    expect(reg.reload).not.toHaveBeenCalled();
  });

  test("a git handoff and a project-less handoff pass unchanged", async () => {
    const reg = registry([git, { ...git, project_id: "app2", kind: "git" }]);
    expect(await guardNonGitDispatch({ project_id: "app" }, reg)).toBe("git");
    expect(await guardNonGitDispatch({ project_id: "app2" }, reg)).toBe("git");
    expect(await guardNonGitDispatch({ project_id: null }, reg)).toBe("git");
    expect(await guardNonGitDispatch({}, reg)).toBe("git");
    expect(reg.reload).not.toHaveBeenCalled();
  });

  test("a stale registry reloads on miss and refuses an id that is now non-git", async () => {
    const reg = registry([git], [git, directory]);
    const err = await guardNonGitDispatch({ project_id: "notes" }, reg).catch((e: unknown) => e);
    expect(reg.reload).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(WorkspaceContextMissingError);
  });

  test("a stale registry that reloads to a git entry passes, and the cwd resolves from cache", async () => {
    const reg = registry([], [git]);
    await guardNonGitDispatch({ project_id: "app" }, reg);
    const cwd = await resolveDispatchCwdWithReload({
      project_id: "app",
      defaultCwd: "/worker",
      projectRegistry: reg,
    });
    expect(cwd).toBe("/srv/app");
    expect(reg.reload).toHaveBeenCalledTimes(1);
  });

  test("an id still unknown after the reload throws UnknownProjectError without a second reload", async () => {
    const reg = registry([git]);
    const err = await guardNonGitDispatch({ project_id: "ghost" }, reg).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnknownProjectError);
    expect(reg.reload).toHaveBeenCalledTimes(1);
  });
});

function asLogger(): Logger {
  return { info: mock(), warn: mock(), debug: mock(), error: mock() } as unknown as Logger;
}

const okResult: DispatchHandoffResult = {
  next: null,
  terminatedReason: "no_mention",
  text: "done",
  agent: "executor",
};

// Mirrors runDispatch's order: the guard, then cwd resolution, then the
// worktree. The reconciler runs only from onChainEnd on a completed dispatch.
type DispatchHarness = {
  deps: WorkerDispatcherDeps;
  markFailed: ReturnType<typeof mock>;
  resolveCwd: ReturnType<typeof mock>;
  createWorktree: ReturnType<typeof mock>;
  reconcileWorktree: ReturnType<typeof mock>;
  chainEnds: string[];
};

function dispatchHarness(reg: ReturnType<typeof registry>, projectId: string): DispatchHarness {
  const markFailed = mock((_id: string, _reason: string) => Promise.resolve());
  const events: string[] = [];
  const resolveCwd = mock(resolveDispatchCwdWithReload);
  const createWorktree = mock(() => Promise.resolve({ path: "/wt" }));
  const reconcileWorktree = mock(() => Promise.resolve());
  const chainEnds: string[] = [];
  const deps: WorkerDispatcherDeps = {
    claim: mock().mockResolvedValue({ status: "dispatched" }),
    dispatch: async () => {
      await guardNonGitDispatch({ project_id: projectId }, reg);
      await resolveCwd({ project_id: projectId, defaultCwd: "/worker", projectRegistry: reg });
      await createWorktree();
      return okResult;
    },
    postProgress: mock().mockResolvedValue(undefined),
    complete: mock().mockResolvedValue(undefined),
    markFailed,
    log: asLogger(),
    concurrency: 1,
    onEvent: (event: DispatchEventInput): void => {
      events.push(event.kind);
    },
    onChainEnd: (_handoff, reason) => {
      chainEnds.push(reason);
      if (reason === "completed") void reconcileWorktree();
    },
  };
  return { deps, markFailed, resolveCwd, createWorktree, reconcileWorktree, chainEnds };
}

async function runOne(deps: WorkerDispatcherDeps, id: string, projectId: string): Promise<void> {
  const dispatcher = createWorkerDispatcher(deps);
  await dispatcher.handle({
    handoff_id: id,
    conversation_id: `conv-${id}`,
    to_agent: "executor",
    message: "m",
    project_id: projectId,
  });
  await dispatcher.idle();
}

describe("worker dispatch with the non-git guard", () => {
  for (const [label, entry] of [
    ["scratch", scratch],
    ["directory", directory],
  ] as const) {
    test(`a ${label} handoff fails before cwd, worktree or reconcile`, async () => {
      const reg = registry([entry]);
      const h = dispatchHarness(reg, entry.project_id);
      await runOne(h.deps, `h-${label}`, entry.project_id);
      expect(h.resolveCwd).not.toHaveBeenCalled();
      expect(h.createWorktree).not.toHaveBeenCalled();
      expect(h.reconcileWorktree).not.toHaveBeenCalled();
      expect(h.chainEnds).not.toContain("completed");
      expect(h.deps.complete).not.toHaveBeenCalled();
      expect(h.markFailed).toHaveBeenCalledTimes(1);
      expect(h.markFailed.mock.calls[0]?.[1]).toContain("workspace_context_missing");
    });
  }

  test("a git handoff still resolves its cwd, builds a worktree and reconciles", async () => {
    const reg = registry([git]);
    const h = dispatchHarness(reg, "app");
    await runOne(h.deps, "h-git", "app");
    expect(h.resolveCwd).toHaveBeenCalledTimes(1);
    expect(h.createWorktree).toHaveBeenCalledTimes(1);
    expect(h.reconcileWorktree).toHaveBeenCalledTimes(1);
    expect(h.markFailed).not.toHaveBeenCalled();
  });
});

// routeDispatch runs the guard before it resolves a cwd; workspace-dispatch-route.test.ts pins
// that order by behaviour. This pins where the worker calls it.
test("agentchat-worker routes through the guard before cwd resolution and worktree setup", () => {
  const source = fs.readFileSync(new URL("../../bin/agentchat-worker.ts", import.meta.url), "utf8");
  const runStart = source.indexOf("async function runDispatch(");
  expect(runStart).toBeGreaterThan(-1);
  const guardAt = source.indexOf("await routeDispatch(handoff, projectRegistry,", runStart);
  const cwdAt = source.indexOf("resolveDispatchCwdWithReload({", runStart);
  const setupAt = source.indexOf("await setUpDispatch(handoff, target,", runStart);
  expect(guardAt).toBeGreaterThan(runStart);
  expect(guardAt).toBeLessThan(cwdAt);
  expect(guardAt).toBeLessThan(setupAt);
});

describe("a projects.yaml with non-git entries, loaded by the worker registry", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  function loaded(): WorkerProjectRegistry {
    const dir = fs.mkdtempSync(join(tmpdir(), "non-git-guard-yaml-"));
    dirs.push(dir);
    const path = join(dir, "projects.yaml");
    fs.writeFileSync(
      path,
      [
        "projects:",
        "  - project_id: app",
        `    root_path: ${dir}`,
        "  - project_id: notes",
        "    kind: directory",
        `    root_path: ${dir}`,
        "  - project_id: pad",
        "    kind: scratch",
        "",
      ].join("\n"),
    );
    return new WorkerProjectRegistry(path);
  }

  for (const id of ["pad", "notes"]) {
    test(`the guard refuses ${id} with workspace_context_missing`, async () => {
      const err = await guardNonGitDispatch({ project_id: id }, loaded()).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(WorkspaceContextMissingError);
    });

    test(`the cwd resolver never returns a root for ${id}`, () => {
      expect(() =>
        resolveDispatchCwd({ project_id: id, defaultCwd: "/worker", projectRegistry: loaded() }),
      ).toThrow("project_kind_unsupported");
    });
  }

  test("a git entry passes the guard and resolves its root", async () => {
    const reg = loaded();
    await guardNonGitDispatch({ project_id: "app" }, reg);
    expect(
      resolveDispatchCwd({ project_id: "app", defaultCwd: "/worker", projectRegistry: reg }),
    ).toBe(reg.get("app")!.root_path!);
  });
});
