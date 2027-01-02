import type { WorkspaceContext } from "@penumbra/api-contract";
import type { DispatchEventInput } from "@penumbra/core";

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { AgentChatConfig } from "@src/config/types.js";
import { DEFAULT_SANDBOX_CONFIG } from "@src/worker/sandbox-config.js";
import { diffWorkspace } from "@src/worker/workspace-close.js";
import type { VolumeDeps } from "@src/worker/workspace-context.js";
import {
  FILES_RECONCILE_UNAVAILABLE,
  reportInterimFilesResult,
  rewriteSourcePath,
  setUpWorkspaceDispatch,
  WORKSPACE_GUARD_TEXT_HEAD,
  type WorkspaceDispatchDeps,
  WorkspaceDispatchError,
  type WorkspaceDispatchHandoff,
} from "@src/worker/workspace-dispatch.js";
import type { SeedListing } from "@src/worker/workspace-seed.js";
import { OutsideWorktreeError } from "@src/worker/write-tools-errors.js";
import { WriteToolsExecutor } from "@src/worker/write-tools-executor.js";

const HANDOFF_ID = "h-d15p0001";
const bigVolume: VolumeDeps = {
  statfs: () => Promise.resolve({ bavail: 1n << 40n, bsize: 1 }),
};

let base: string;
let root: string;
let source: string;
let storage: string;
let configDir: string;
let events: DispatchEventInput[];
let shimLog: string;
let savedPath: string | undefined;

function context(overrides: Partial<WorkspaceContext> = {}): WorkspaceContext {
  return {
    v: 1,
    kind: "directory",
    project_id: "q4-timings",
    source_root: source,
    workspaces_root: root,
    expected_outputs: [],
    seed_limits: { max_bytes: 1024 ** 2, max_files: 100 },
    reconcile: "outputs",
    verify_sha256: null,
    ...overrides,
  };
}

function handoff(overrides: Partial<WorkspaceDispatchHandoff> = {}): WorkspaceDispatchHandoff {
  return {
    handoff_id: HANDOFF_ID,
    to_agent: "executor",
    project_id: "q4-timings",
    message: `Summarise ${source}/timings.csv into report.md`,
    dispatch_attempts: 0,
    branch_name: null,
    workspace_context: context(),
    ...overrides,
  };
}

function config(): AgentChatConfig {
  return {
    agents: [
      {
        name: "executor",
        adapter: "stdio-acp",
        options: { warm_pool: true, env: { KEEP: "1" }, cwd: "/elsewhere" },
      },
      { name: "other", adapter: "stdio-acp", options: { cwd: "/other" } },
    ],
  };
}

function deps(overrides: Partial<WorkspaceDispatchDeps> = {}): WorkspaceDispatchDeps {
  return {
    workspacesRoot: root,
    storageRoot: storage,
    configDir,
    workerCwd: base,
    workerId: "w-1",
    onEvent: (event): void => {
      events.push(event);
    },
    volume: bigVolume,
    ...overrides,
  };
}

function attemptDir(n: number): string {
  return path.join(root, "q4-timings", HANDOFF_ID, `attempt-${String(n)}`);
}

function writeShim(dir: string, name: string): void {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\necho "${name} $*" >> "${shimLog}"\nexit 1\n`);
  fs.chmodSync(file, 0o755);
}

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-wsdisp-")));
  root = path.join(base, "workspaces");
  source = path.join(base, "source");
  storage = path.join(base, "storage");
  configDir = path.join(base, "config");
  for (const dir of [root, source, storage, configDir]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(source, "timings.csv"), "a,b\n1,2\n");
  fs.writeFileSync(path.join(source, "notes.md"), "notes\n");
  fs.writeFileSync(path.join(source, "stale.txt"), "old\n");
  events = [];
  const shims = path.join(base, "shims");
  fs.mkdirSync(shims);
  shimLog = path.join(base, "shim.log");
  writeShim(shims, "git");
  writeShim(shims, "gh");
  savedPath = process.env.PATH;
  process.env.PATH = `${shims}${path.delimiter}${savedPath ?? ""}`;
});

afterEach(() => {
  process.env.PATH = savedPath;
  fs.rmSync(base, { recursive: true, force: true });
});

describe("setUpWorkspaceDispatch", () => {
  test("seeds attempt-1 and points cwd, repoRoot, storage and the executor at it", async () => {
    const setup = await setUpWorkspaceDispatch(handoff(), config(), deps());
    const attempt = attemptDir(1);
    expect(setup.layout.attemptDir).toBe(attempt);
    expect(setup.executorRoot).toBe(attempt);
    expect(fs.readFileSync(path.join(attempt, "timings.csv"), "utf8")).toBe("a,b\n1,2\n");
    expect(fs.existsSync(path.join(attempt, ".git"))).toBe(false);

    const [executor, other] = setup.overrideConfig.agents;
    expect(executor?.options).toMatchObject({
      cwd: attempt,
      repoRoot: attempt,
      warm_pool: false,
      warmPool: false,
      env: { KEEP: "1", PENUMBRA_STORAGE_ROOT: setup.layout.stateDir },
    });
    expect(other?.options).toEqual({ cwd: "/other" });
  });

  test("records no branch and rewrites the source path in the prompt, with the guard", async () => {
    const setup = await setUpWorkspaceDispatch(
      handoff({ branch_name: "agent/stale" }),
      config(),
      deps(),
    );
    const message = setup.dispatchedHandoff.message;
    expect(setup.dispatchedHandoff.branch_name).toBeNull();
    expect(message).toStartWith(`Summarise ${attemptDir(1)}/timings.csv into report.md`);
    expect(message).not.toContain(`${source}/`);
    expect(message).toContain(WORKSPACE_GUARD_TEXT_HEAD);
    expect(message).toContain("not a git repository");
    expect(message).toContain("no branch to commit to");
  });

  test("rewrites only whole source paths, in every spelling of the source", async () => {
    const message = [
      source,
      `${source}/timings.csv`,
      `${source}-archive/x`,
      `${source}.bak`,
      `/x${source}/y`,
      `"${source}", (${source})`,
      `/registered/notes/a.md`,
    ].join("\n");
    const setup = await setUpWorkspaceDispatch(
      handoff({ message }),
      config(),
      deps({ sourceSpellings: ["/registered/notes/", undefined, null, "relative/notes", "/"] }),
    );
    const attempt = attemptDir(1);
    expect(setup.dispatchedHandoff.message.split("\n\n")[0]).toBe(
      [
        attempt,
        `${attempt}/timings.csv`,
        `${source}-archive/x`,
        `${source}.bak`,
        `/x${source}/y`,
        `"${attempt}", (${attempt})`,
        `${attempt}/a.md`,
      ].join("\n"),
    );
  });

  test("rewrites the /tmp spelling of a source under /private, and the reverse", () => {
    expect(
      rewriteSourcePath(
        "read /tmp/notes/a and /private/tmp/notes/b",
        ["/private/tmp/notes"],
        "/w/a-1",
      ),
    ).toBe("read /w/a-1/a and /w/a-1/b");
    expect(rewriteSourcePath("read /private/var/n/a", ["/var/n"], "/w/a-1")).toBe("read /w/a-1/a");
    // Only macOS's /private links get a second spelling.
    expect(rewriteSourcePath("read /private/data/n", ["/data/n"], "/w")).toBe(
      "read /private/data/n",
    );
    expect(rewriteSourcePath("no source", [], "/w")).toBe("no source");
  });

  test("a scratch context starts empty and keeps the prompt's paths", async () => {
    const setup = await setUpWorkspaceDispatch(
      handoff({
        message: "Draft a plan",
        workspace_context: context({ kind: "scratch", source_root: null }),
      }),
      config(),
      deps(),
    );
    expect(fs.readdirSync(setup.layout.attemptDir)).toEqual([]);
    expect(setup.dispatchedHandoff.message).toStartWith("Draft a plan\n\n");
  });

  test("a requeued handoff gets attempt-2 and leaves attempt-1 untouched", async () => {
    const first = await setUpWorkspaceDispatch(handoff(), config(), deps());
    fs.writeFileSync(path.join(first.layout.attemptDir, "partial.md"), "half");
    // The orphan requeue returns the row to approved after one claim.
    const second = await setUpWorkspaceDispatch(
      handoff({ dispatch_attempts: 1 }),
      config(),
      deps(),
    );
    expect(second.layout.attemptDir).toBe(attemptDir(2));
    expect(second.layout.stateDir).toEndWith("state-2");
    expect(fs.existsSync(path.join(attemptDir(2), "partial.md"))).toBe(false);
    expect(fs.readFileSync(path.join(attemptDir(1), "partial.md"), "utf8")).toBe("half");
  });

  test("a profiled dispatch denies the attempt, source, storage, config, sibling attempts and caller cwd", async () => {
    const callerCwd = path.join(base, "caller");
    const workerDir = path.join(base, "worker");
    for (const dir of [callerCwd, workerDir]) fs.mkdirSync(dir);
    const setup = await setUpWorkspaceDispatch(
      handoff({ permission_profile: "review_readonly", caller_cwd: callerCwd }),
      config(),
      deps({ workerCwd: workerDir }),
    );
    expect(setup.sandboxDenyRoots).toEqual(
      [attemptDir(1), source, storage, configDir, root, workerDir, callerCwd].sort(),
    );
    const plain = await setUpWorkspaceDispatch(handoff({ dispatch_attempts: 1 }), config(), deps());
    expect(plain.sandboxDenyRoots).toBeUndefined();
  });

  test("a context presented with daemon fields takes its paths from the worker root only", async () => {
    const presented = {
      ...context(),
      attempt: 7,
      attempt_dir: path.join(base, "elsewhere"),
      ready_at: null,
    };
    const setup = await setUpWorkspaceDispatch(
      handoff({ workspace_context: presented }),
      config(),
      deps(),
    );
    expect(setup.layout.attemptDir).toBe(attemptDir(1));
    expect(fs.existsSync(path.join(base, "elsewhere"))).toBe(false);
  });

  test("emits workspace_ready with the seed counts", async () => {
    fs.symlinkSync("/etc", path.join(source, "link"));
    await setUpWorkspaceDispatch(handoff(), config(), deps());
    expect(events.map((e) => e.kind)).toEqual(["dispatch.workspace_ready"]);
    expect(events[0]).toMatchObject({
      handoff_id: HANDOFF_ID,
      worker_id: "w-1",
      source: "worker",
      meta: {
        kind: "directory",
        attempt: 1,
        files: 3,
        directories: 0,
        bytes: 18,
        skipped: { symlink: 1, special: 0, git_metadata: 0, other_device: 0, hard_link: 0 },
      },
    });
    expect(typeof events[0]?.meta?.duration_ms).toBe("number");
  });
});

describe("workspace dispatch failures", () => {
  async function refusal(
    h: WorkspaceDispatchHandoff,
    d: WorkspaceDispatchDeps = deps(),
  ): Promise<WorkspaceDispatchError> {
    const err = await setUpWorkspaceDispatch(h, config(), d).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceDispatchError);
    return err as WorkspaceDispatchError;
  }

  test("no injected root fails closed with workspace_root_unavailable and workspace_failed", async () => {
    const err = await refusal(handoff(), deps({ workspacesRoot: undefined }));
    expect(err.code).toBe("workspace_root_unavailable");
    expect(err.message).toStartWith("workspace_root_unavailable:");
    expect(events.map((e) => e.kind)).toEqual(["dispatch.workspace_failed"]);
    expect(events[0]?.meta).toMatchObject({ code: "workspace_root_unavailable", attempt: 1 });
    expect(fs.readdirSync(root)).toEqual([]);
  });

  test("a context for another project is refused before anything is created", async () => {
    const err = await refusal(handoff({ project_id: "other-project" }));
    expect(err.code).toBe("workspace_context_missing");
    expect(err.reason).toBe("project_mismatch");
    expect(events[0]?.meta).toMatchObject({
      code: "workspace_context_missing",
      reason: "project_mismatch",
    });
    expect(fs.readdirSync(root)).toEqual([]);
  });

  test("a layout refusal carries its reason onto the event", async () => {
    const err = await refusal(handoff({ handoff_id: "../escape" }));
    expect(err.reason).toBe("layout_refused");
    expect(events[0]?.meta).toMatchObject({ reason: "layout_refused" });
  });

  test("too little free space is workspace_disk_full before the seed", async () => {
    const err = await refusal(
      handoff(),
      deps({ volume: { statfs: () => Promise.resolve({ bavail: 1, bsize: 1 }) } }),
    );
    expect(err.code).toBe("workspace_disk_full");
    expect(fs.readdirSync(root)).toEqual([]);
  });

  test("a seed over its limits is workspace_seed_too_large", async () => {
    const err = await refusal(
      handoff({ workspace_context: context({ seed_limits: { max_bytes: 1, max_files: 100 } }) }),
    );
    expect(err.code).toBe("workspace_seed_too_large");
    expect(events.map((e) => e.kind)).toEqual(["dispatch.workspace_failed"]);
  });

  test("a source swapped for a symlink is workspace_source_changed", async () => {
    fs.renameSync(source, `${source}-real`);
    fs.symlinkSync(`${source}-real`, source);
    const err = await refusal(handoff());
    expect(err.code).toBe("workspace_source_changed");
  });
});

describe("the attempt directory during and after the run", () => {
  function executorFor(rootDir: string): WriteToolsExecutor {
    return new WriteToolsExecutor({
      worktreeRoot: rootDir,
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
      dispatchId: "d-1",
    });
  }

  test("an agent's writes land in the attempt; the source and a sibling attempt are refused", async () => {
    await setUpWorkspaceDispatch(handoff(), config(), deps());
    const setup = await setUpWorkspaceDispatch(handoff({ dispatch_attempts: 1 }), config(), deps());
    const executor = executorFor(setup.executorRoot);
    const ctx = { toolName: "fs/write_text_file", rawInput: {}, dispatchId: "d-1" };
    try {
      await executor.writeTextFile({ path: "report.md", content: "# Report\n" }, ctx);
      expect(fs.readFileSync(path.join(setup.executorRoot, "report.md"), "utf8")).toBe(
        "# Report\n",
      );
      for (const target of [
        path.join(source, "timings.csv"),
        path.join(attemptDir(1), "timings.csv"),
        path.join(storage, "x"),
      ]) {
        const err = await executor
          .writeTextFile({ path: target, content: "tampered" }, ctx)
          .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(OutsideWorktreeError);
      }
    } finally {
      await executor.dispose();
    }
    expect(fs.readFileSync(path.join(source, "timings.csv"), "utf8")).toBe("a,b\n1,2\n");
    expect(fs.readFileSync(path.join(attemptDir(1), "timings.csv"), "utf8")).toBe("a,b\n1,2\n");
  });

  test("close emits workspace_closed with created, modified and deleted counts, in order", async () => {
    const setup = await setUpWorkspaceDispatch(handoff(), config(), deps());
    const attempt = setup.layout.attemptDir;
    fs.writeFileSync(path.join(attempt, "report.md"), "12345");
    fs.mkdirSync(path.join(attempt, "out"));
    fs.writeFileSync(path.join(attempt, "out", "summary.csv"), "abc");
    fs.writeFileSync(path.join(attempt, "notes.md"), "notes, longer\n");
    fs.rmSync(path.join(attempt, "stale.txt"));
    await setup.close();
    expect(events.map((e) => e.kind)).toEqual([
      "dispatch.workspace_ready",
      "dispatch.workspace_closed",
    ]);
    expect(events[1]?.meta).toMatchObject({
      attempt: 1,
      files_created: 2,
      files_modified: 1,
      files_deleted: 1,
      bytes_written: 5 + 3 + 14,
      truncated: false,
    });
  });

  test("an unchanged attempt closes with zero counts", async () => {
    const setup = await setUpWorkspaceDispatch(handoff(), config(), deps());
    await setup.close();
    expect(events[1]?.meta).toMatchObject({
      files_created: 0,
      files_modified: 0,
      files_deleted: 0,
      bytes_written: 0,
    });
  });

  test("close counts a planted symlink as created and never follows it", async () => {
    const setup = await setUpWorkspaceDispatch(handoff(), config(), deps());
    fs.symlinkSync(source, path.join(setup.layout.attemptDir, "escape"));
    await setup.close();
    expect(events[1]?.meta).toMatchObject({ files_created: 1, files_deleted: 0 });
  });

  test("a walk stopped at its cap is truncated and reports no deletions", async () => {
    const setup = await setUpWorkspaceDispatch(handoff(), config(), deps());
    const listing = JSON.parse(
      fs.readFileSync(path.join(setup.layout.stateDir, "seed.json"), "utf8"),
    ) as SeedListing;
    fs.rmSync(path.join(setup.layout.attemptDir, "timings.csv"));
    expect(await diffWorkspace(setup.layout.attemptDir, listing, 1)).toMatchObject({
      files_deleted: 0,
      truncated: true,
    });
    expect(await diffWorkspace(setup.layout.attemptDir, listing)).toMatchObject({
      files_deleted: 1,
      truncated: false,
    });
  });

  test("close refuses an attempt directory swapped for a symlink and counts nothing", async () => {
    const setup = await setUpWorkspaceDispatch(handoff(), config(), deps());
    fs.rmSync(setup.layout.attemptDir, { recursive: true });
    fs.symlinkSync(source, setup.layout.attemptDir);
    await setup.close();
    expect(events[1]).toMatchObject({
      kind: "dispatch.workspace_closed",
      meta: { attempt: 1, error: "attempt_not_directory" },
    });
    expect(events[1]?.meta).not.toHaveProperty("files_created");
  });

  test("close reports an attempt directory that vanished instead of throwing", async () => {
    const setup = await setUpWorkspaceDispatch(handoff(), config(), deps());
    fs.rmSync(setup.layout.attemptDir, { recursive: true });
    await setup.close();
    expect(events[1]).toMatchObject({
      kind: "dispatch.workspace_closed",
      meta: { attempt: 1, error: "ENOENT" },
    });
  });
});

describe("reportInterimFilesResult", () => {
  test("pins test_failed with verification_environment_error, never merged", async () => {
    const postProgress = mock((_id: string, _payload: Record<string, unknown>) =>
      Promise.resolve(),
    );
    const captureResult = mock(() => Promise.resolve());
    const notifyResult = mock(() => Promise.resolve());
    const result = await reportInterimFilesResult(HANDOFF_ID, {
      postProgress,
      captureResult,
      notifyResult,
      log: { warn: () => undefined },
    });
    const expected = {
      status: "test_failed" as const,
      verification_environment_error: true as const,
      regression_summary: JSON.stringify({ code: FILES_RECONCILE_UNAVAILABLE }),
    };
    expect(FILES_RECONCILE_UNAVAILABLE).toBe("files_reconcile_unavailable");
    expect(result).toEqual({ ...expected, progressReported: true });
    expect(postProgress.mock.calls).toEqual([
      [HANDOFF_ID, { type: "merge-result", handoff_id: HANDOFF_ID, ...expected }],
    ]);
    expect(captureResult).toHaveBeenCalledTimes(1);
    expect(notifyResult).toHaveBeenCalledTimes(1);
  });

  test("a failed progress post is logged and still reports the result", async () => {
    const warn = mock();
    const result = await reportInterimFilesResult(HANDOFF_ID, {
      postProgress: () => Promise.reject(new Error("daemon down")),
      log: { warn },
    });
    expect(result.status).toBe("test_failed");
    expect(result.progressReported).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

test("no step of a workspace dispatch runs git or gh", async () => {
  const setup = await setUpWorkspaceDispatch(
    handoff({ permission_profile: "review_readonly" }),
    config(),
    deps(),
  );
  fs.writeFileSync(path.join(setup.layout.attemptDir, "report.md"), "done");
  await setup.close();
  await reportInterimFilesResult(HANDOFF_ID, {
    postProgress: () => Promise.resolve(),
    log: { warn: () => undefined },
  });
  await refusalFree();
  expect(fs.existsSync(shimLog)).toBe(false);

  async function refusalFree(): Promise<void> {
    await setUpWorkspaceDispatch(handoff(), config(), deps({ workspacesRoot: undefined })).catch(
      () => undefined,
    );
  }
});

test("agentchat-worker routes before cwd resolution and leaves the choices to the helpers", () => {
  const source = fs.readFileSync(new URL("../../bin/agentchat-worker.ts", import.meta.url), "utf8");
  const runStart = source.indexOf("async function runDispatch(");
  const routeAt = source.indexOf("await routeDispatch(handoff, projectRegistry,", runStart);
  const cwdAt = source.indexOf("resolveDispatchCwdWithReload({", runStart);
  expect(routeAt).toBeGreaterThan(runStart);
  expect(routeAt).toBeLessThan(cwdAt);
  expect(source.indexOf("await setUpDispatch(handoff, target,", runStart)).toBeGreaterThan(routeAt);
  expect(source).toContain("return setUpRoutedDispatch(target, {");
  expect(source).toContain("await setup.close?.()");
  expect(source).toContain("return claimGraceMsFor(handoff,");
  const chainEnd = source.indexOf("onChainEnd: (");
  expect(source.indexOf("reconcileCompletedDispatch(typedHandoff,", chainEnd)).toBeGreaterThan(
    chainEnd,
  );
  // The choices themselves are not made in the worker.
  expect(source).not.toContain("workspaceContextOf(");
  expect(source).not.toContain('route === "workspace"');
});
