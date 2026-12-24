import {
  createHeavyJobGate,
  createLogger,
  type HandoffRow,
  type HeavyJobGate,
  HeavyJobLock,
  isNeutralPerformanceOutcome,
  type Logger,
  mapMergeStatusToAgentOutcome,
  type VerifyArgv,
  WorktreeManager,
} from "@penumbra/core";
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { getEventListeners } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createMergeReconciler,
  type MergeResult,
  type ReconcilerDeps,
} from "@src/worker/merge-reconciler.js";
import { createAgentchatWorkerRemoteHeavy } from "@src/worker/remote-heavy-wiring.js";
import {
  createTesthostRunner,
  type RemoteHeavyRunner,
  type RemoteHeavyRunRequest,
  type RemoteHeavyRunResult,
} from "@src/worker/testhost-executor.js";

interface ExecResult {
  stdout: string;
  stderr: string;
}

// Shapes a child_process error: a numeric code, or a null code plus the signal.
class ExecCommandError extends Error {
  public readonly stderr: string;
  public readonly stdout: string;
  public readonly code: number | null;
  public readonly signal: string | null;
  constructor(init: { stderr?: string; stdout?: string; code?: number | null; signal?: string }) {
    super(init.stderr ?? "");
    this.name = "ExecCommandError";
    this.stderr = init.stderr ?? "";
    this.stdout = init.stdout ?? "";
    this.code = init.code ?? null;
    this.signal = init.signal ?? null;
  }
}

const root = mkdtempSync(join(tmpdir(), "penumbra-reconcile-resources-"));
const quietLog = createLogger({ component: "reconcile-resources-test", level: "silent" });
const execHistory: string[] = [];
const executionOrder: string[] = [];
const worktreePaths = new Map<string, string>();
let bunTestBehaviour: () => Promise<ExecResult> = () => Promise.resolve({ stdout: "", stderr: "" });
let tscBehaviour: (handoffId: string) => Promise<ExecResult> = () =>
  Promise.resolve({ stdout: "", stderr: "" });
let observedBaselineInstallTimeout: number | undefined;
let fakeNowMs: number | null = null;
let restoreDateNow: (() => void) | null = null;

function useFakeNow(startMs: number): void {
  fakeNowMs = startMs;
  const dateNowSpy = spyOn(Date, "now").mockImplementation(() => fakeNowMs ?? startMs);
  restoreDateNow = (): void => {
    dateNowSpy.mockRestore();
  };
}

function advanceFakeNow(ms: number): void {
  if (fakeNowMs !== null) fakeNowMs += ms;
}

function makeHandoffRow(handoffId: string): HandoffRow {
  return {
    handoff_id: handoffId,
    ts: "2026-10-21T00:00:00.000Z",
    project_id: null,
    conversation_id: `c-${handoffId}`,
    from_agent: "user",
    to_agent: "codex",
    to_role: null,
    message: "resource limits",
    status: "completed",
    resolved_by: null,
    resolved_at: null,
    redirected_to: null,
    resolution_reason: null,
    triggered_by_event_id: null,
    chain_max_hops: null,
    chain_trust_mode: null,
    chain_task_type: null,
    use_worktree: null,
    open_pr_on_review: false,
    error_message: null,
    cancel_requested_at: null,
    worker_id: null,
    parent_handoff_id: null,
    dispatch_attempts: 0,
    max_dispatch_attempts: 3,
  } as unknown as HandoffRow;
}

function makeTestLogger(): Logger {
  const stub = {
    info: mock((..._args: unknown[]) => undefined),
    warn: mock((..._args: unknown[]) => undefined),
    debug: mock((..._args: unknown[]) => undefined),
    error: mock((..._args: unknown[]) => undefined),
  };
  return stub as unknown as Logger;
}

const execMock = mock(
  (argv: string[], opts: { cwd: string; timeout?: number }): Promise<ExecResult> => {
    const cmd = argv.join(" ");
    execHistory.push(cmd);
    executionOrder.push(`exec:${cmd}`);
    if (cmd.startsWith("git diff --name-only")) {
      return Promise.resolve({ stdout: "packages/daemon/src/routes/handoffs.ts\n", stderr: "" });
    }
    if (cmd === "git rev-parse HEAD")
      return Promise.resolve({ stdout: "branch-head\n", stderr: "" });
    if (cmd === "git rev-parse main") return Promise.resolve({ stdout: "base-head\n", stderr: "" });
    if (cmd === "git merge-base base-head branch-head") {
      return Promise.resolve({ stdout: "merge-base\n", stderr: "" });
    }
    if (cmd.startsWith("git worktree add --detach ")) {
      const scratchPath = argv[4];
      if (scratchPath !== undefined) {
        mkdirSync(join(scratchPath, "node_modules", "@penumbra", "core"), { recursive: true });
        writeFileSync(
          join(scratchPath, "package.json"),
          '{"name":"baseline-fixture","private":true}\n',
        );
      }
      return Promise.resolve({ stdout: "", stderr: "" });
    }
    if (cmd.startsWith("bun install")) {
      if (opts.cwd.includes("test-baseline")) observedBaselineInstallTimeout = opts.timeout;
      return Promise.resolve({ stdout: "", stderr: "" });
    }
    if (cmd.startsWith("bun tsc -b")) {
      return tscBehaviour(opts.cwd.replace("/worktree/", ""));
    }
    if (cmd.startsWith("bun test")) return bunTestBehaviour();
    return Promise.resolve({ stdout: "", stderr: "" });
  },
);

const captured: { handoffId: string; result: MergeResult }[] = [];

function makeDeps(
  heavyStageGate?: HeavyJobGate,
  remoteHeavyRunner?: () => RemoteHeavyRunner | null,
): ReconcilerDeps {
  return {
    worktreeManager: new WorktreeManager(),
    postProgress: mock(() => Promise.resolve()),
    captureResult: mock((handoffId: string, result: MergeResult) => {
      captured.push({ handoffId, result });
      return Promise.resolve();
    }),
    emitVerdict: mock(() => Promise.resolve()),
    log: makeTestLogger(),
    mainRepoDir: "/main/repo",
    getHandoff: mock((handoffId: string) => Promise.resolve(makeHandoffRow(handoffId))),
    exec: execMock,
    settings: { reconcileTypecheckTimeoutSec: 120, reconcileTestTimeoutSec: 300 },
    rebaseScratchRoot: join(root, "rebase-scratch"),
    ...(heavyStageGate ? { heavyStageGate } : {}),
    ...(remoteHeavyRunner ? { remoteHeavyRunner } : {}),
  };
}

const getWorktreeSpy = spyOn(WorktreeManager.prototype, "getWorktree").mockImplementation(
  (id: string) => ({
    handoffId: id,
    path: worktreePaths.get(id) ?? `/worktree/${id}`,
    branchName: `agent/${id}`,
    storageRoot: `/worktree/${id}/.test-storage`,
    createdAt: "",
    status: "created" as const,
    worktreeMode: "symlink_mirror" as const,
  }),
);

afterAll(() => {
  getWorktreeSpy.mockRestore();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  execHistory.length = 0;
  executionOrder.length = 0;
  captured.length = 0;
  observedBaselineInstallTimeout = undefined;
  fakeNowMs = null;
  tscBehaviour = (): Promise<ExecResult> => Promise.resolve({ stdout: "", stderr: "" });
  bunTestBehaviour = (): Promise<ExecResult> => Promise.resolve({ stdout: "", stderr: "" });
});

afterEach(() => {
  restoreDateNow?.();
  restoreDateNow = null;
});

const PASSING_BUN_OUTPUT = " 1 pass\n 0 fail\nRan 1 tests across 1 files.\n";
const FAILING_BUN_OUTPUT =
  "packages/daemon/test/a.test.ts:\n(fail) a > b\n 0 pass\n 1 fail\nRan 1 tests across 1 files.\n";

function prepareOwnedWorktree(handoffId: string): string {
  const wt = join(root, `wt-${handoffId}`);
  mkdirSync(join(wt, "node_modules", "@penumbra", "core"), { recursive: true });
  writeFileSync(join(wt, "package.json"), '{"name":"branch-fixture","private":true}\n');
  worktreePaths.set(handoffId, wt);
  return wt;
}

function recordingRemoteRunner(handle: (req: RemoteHeavyRunRequest) => RemoteHeavyRunResult): {
  runner: RemoteHeavyRunner;
  requests: RemoteHeavyRunRequest[];
} {
  const requests: RemoteHeavyRunRequest[] = [];
  return {
    requests,
    runner: {
      backend: "testhost",
      run: (req: RemoteHeavyRunRequest): Promise<RemoteHeavyRunResult> => {
        requests.push({ ...req, argv: [...req.argv] });
        return Promise.resolve(handle(req));
      },
    },
  };
}

function remotePassthroughOrTypecheckDefer(
  testResult: (req: RemoteHeavyRunRequest) => RemoteHeavyRunResult,
): (req: RemoteHeavyRunRequest) => RemoteHeavyRunResult {
  return (req) => {
    if (req.argv.slice(0, 3).join(" ") === "bun tsc -b") {
      return { ran: false, reason: "defer:class:tsc_build_emits", durationMs: 1 };
    }
    return testResult(req);
  };
}

function remoteSuccess(req: RemoteHeavyRunRequest): RemoteHeavyRunResult {
  void req;
  return {
    ran: true,
    exitCode: 0,
    stdout: PASSING_BUN_OUTPUT,
    stderr: "",
    timedOut: false,
    durationMs: 1,
  };
}

function countingGate(failReason?: string): {
  gate: HeavyJobGate;
  labels: string[];
  releases: string[];
} {
  const labels: string[] = [];
  const releases: string[] = [];
  return {
    labels,
    releases,
    gate: {
      enter: (label: string): ReturnType<HeavyJobGate["enter"]> => {
        labels.push(label);
        if (failReason !== undefined) return Promise.resolve({ ok: false, reason: failReason });
        return Promise.resolve({
          ok: true,
          admission: { admitted: true, availableGiB: 30, waitedMs: 0 },
          release: (): Promise<void> => {
            releases.push(label);
            return Promise.resolve();
          },
        });
      },
    },
  };
}

test("a SIGKILLed typecheck is a resource kill, not a typecheck failure charged to the agent", async () => {
  tscBehaviour = (): Promise<ExecResult> =>
    Promise.reject(
      new ExecCommandError({ stdout: "Building project…\n", code: null, signal: "SIGKILL" }),
    );
  const result = await createMergeReconciler(makeDeps())("h-oom");
  expect(result).toMatchObject({
    status: "typecheck_failed",
    verification_environment_error: true,
    resource_killed: true,
  });
  expect(result.regression_summary).toContain("job scope MemoryMax or host OOM");
  expect(captured[0]?.result.resource_killed).toBe(true);
});

test("exit 137 from a shell wrapper counts as a resource kill too", async () => {
  tscBehaviour = (): Promise<ExecResult> =>
    Promise.reject(new ExecCommandError({ stdout: "partial", stderr: "Killed\n", code: 137 }));
  const result = await createMergeReconciler(makeDeps())("h-137");
  expect(result).toMatchObject({ resource_killed: true, verification_environment_error: true });
});

test("systemd-run failing to start the scope is an environment failure", async () => {
  tscBehaviour = (): Promise<ExecResult> =>
    Promise.reject(
      new ExecCommandError({
        stderr: "Failed to start transient scope unit: Connection timed out\n",
        code: 1,
      }),
    );
  const result = await createMergeReconciler(makeDeps())("h-scope");
  expect(result).toMatchObject({
    status: "typecheck_failed",
    verification_environment_error: true,
  });
  expect(result.resource_killed).toBeUndefined();
});

test("an ordinary typecheck failure is still charged to the agent", async () => {
  tscBehaviour = (): Promise<ExecResult> =>
    Promise.reject(
      new ExecCommandError({
        stdout:
          "packages/daemon/src/routes/handoffs.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'.\n",
        code: 2,
      }),
    );
  const result = await createMergeReconciler(makeDeps())("h-real");
  expect(result.status).toBe("typecheck_failed");
  expect(result.verification_environment_error).toBeUndefined();
  expect(result.resource_killed).toBeUndefined();
});

test("an admission timeout skips the stage and reports a resource environment failure", async () => {
  const gate: HeavyJobGate = {
    enter: (): ReturnType<HeavyJobGate["enter"]> =>
      Promise.resolve({
        ok: false,
        reason: "host memory admission timeout: MemAvailable 9.0 GiB < 20 GiB after 900s",
      }),
  };
  const result = await createMergeReconciler(makeDeps(gate))("h-admit");
  expect(result).toMatchObject({
    status: "typecheck_failed",
    verification_environment_error: true,
    resource_admission_timeout: true,
  });
  expect(execHistory.some((cmd) => cmd.startsWith("bun tsc"))).toBe(false);
});

test("heavy stages are serialized across concurrent reconciles", async () => {
  const lock = new HeavyJobLock({
    path: join(root, "heavy.lock"),
    flockBin: null,
    crossProcessFallback: "none",
    log: quietLog,
  });
  const gate = createHeavyJobGate({ lock, admitMinGiB: 0, waitMs: 10_000, log: quietLog });
  let inFlight = 0;
  let maxInFlight = 0;
  const releases = new Map<string, () => void>();
  tscBehaviour = (handoffId): Promise<ExecResult> => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    return new Promise((resolve) => {
      releases.set(handoffId, () => {
        inFlight--;
        resolve({ stdout: "", stderr: "" });
      });
    });
  };
  const reconcile = createMergeReconciler(makeDeps(gate));
  const first = reconcile("h-a");
  const second = reconcile("h-b");
  const until = async (cond: () => boolean): Promise<void> => {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  };
  await until(() => releases.size === 1);
  await new Promise((r) => setTimeout(r, 50));
  expect(releases.size).toBe(1);
  const [firstId] = [...releases.keys()];
  releases.get(firstId ?? "")?.();
  await until(() => releases.size === 2);
  for (const [id, release] of releases) if (id !== firstId) release();
  await Promise.all([first, second]);
  expect(maxInFlight).toBe(1);
});

test("a bun test run SIGKILLed after printing output is a resource kill, not test_failed", async () => {
  const wt = join(root, "wt-tests-oom");
  mkdirSync(join(wt, "node_modules", "@penumbra", "core"), { recursive: true });
  worktreePaths.set("h-tests-oom", wt);
  bunTestBehaviour = (): Promise<ExecResult> =>
    Promise.reject(
      new ExecCommandError({
        stdout: "packages/daemon/test/a.test.ts:\n(pass) a > b [3.00ms]\n",
        code: null,
        signal: "SIGKILL",
      }),
    );
  const result = await createMergeReconciler(makeDeps())("h-tests-oom");
  expect(execHistory).toContain("bun test packages/daemon/test/");
  expect(result).toMatchObject({
    status: "test_failed",
    verification_environment_error: true,
    resource_killed: true,
  });
});

test("a disabled heavy_jobs config uses the eager gate and emits no remote logs", async () => {
  prepareOwnedWorktree("h-remote-disabled");
  bunTestBehaviour = (): Promise<ExecResult> =>
    Promise.resolve({ stdout: PASSING_BUN_OUTPUT, stderr: "" });
  const gateState = countingGate();
  const gate: HeavyJobGate = {
    enter: (label: string): ReturnType<HeavyJobGate["enter"]> => {
      executionOrder.push(`enter:${label}`);
      return gateState.gate.enter(label);
    },
  };
  // The real agentchat-worker wiring with its spawn seam: heavy_jobs absent (the default)
  // must never start the testhost-run client.
  const clientSpawns: string[][] = [];
  const spawnSpy = ((argv: string[]): never => {
    clientSpawns.push(argv);
    throw new Error("testhost-run must not be spawned while heavy_jobs.remote is off");
  }) as unknown as typeof Bun.spawn;
  const workerRemoteHeavy = createAgentchatWorkerRemoteHeavy(() => undefined, {
    log: quietLog,
    spawn: spawnSpy,
  });
  expect(workerRemoteHeavy.terminalConfig()).toBeNull();
  expect(workerRemoteHeavy.reconcilerRunner()).toBeNull();
  const deps = makeDeps(gate, workerRemoteHeavy.reconcilerRunner);
  const infoMessages: string[] = [];
  deps.log = {
    ...deps.log,
    info: mock((obj: unknown, msg?: unknown) => {
      if (typeof msg === "string") infoMessages.push(msg);
      else if (typeof obj === "string") infoMessages.push(obj);
    }),
  };

  const result = await createMergeReconciler(deps)("h-remote-disabled");

  expect(result.status).toBe("verified");
  expect(clientSpawns).toEqual([]);
  expect(gateState.labels).toEqual(["reconcile-typecheck", "reconcile-tests"]);
  const typecheckGateIndex = executionOrder.indexOf("enter:reconcile-typecheck");
  const firstTypecheckExec = executionOrder.findIndex((entry) =>
    entry.startsWith("exec:bun tsc -b"),
  );
  expect(typecheckGateIndex).toBeGreaterThanOrEqual(0);
  expect(firstTypecheckExec).toBeGreaterThan(typecheckGateIndex);
  expect(infoMessages).not.toContain(
    "remote heavy check did not run; falling back to local execution",
  );
  expect(infoMessages.some((message) => message.includes("remote heavy execution"))).toBe(false);
});

async function waitForPath(path: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${path}`);
}

function processGroupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

// An abort settles the reconcile at once while the kernel may still be reaping the killed
// group, so callers wait a short, bounded time. The bound must stay well below any test
// child's own lifetime, otherwise a reconciler that never kills the group would still pass.
async function processGroupGoneWithin(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!processGroupExists(pid)) return true;
    await Bun.sleep(10);
  }
  return !processGroupExists(pid);
}

test.skipIf(process.platform === "win32")(
  "aborting a reconcile terminates the remote client process group within five seconds",
  async () => {
    // Kills mutation: "drop signal from the runner.run({...}) object".
    prepareOwnedWorktree("h-remote-abort");
    const dir = mkdtempSync(join(root, "remote-abort-client-"));
    const pidFile = join(dir, "client.pid");
    const client = join(dir, "fake-client");
    writeFileSync(client, `#!/bin/sh\necho $$ > "${pidFile}"\nsleep 30\n`, { mode: 0o755 });
    const runner = createTesthostRunner(
      () => ({
        backend: "testhost",
        command: [client],
        terminals: true,
        reconciler: true,
        deadlineSlackMs: 30_000,
      }),
      { env: { PATH: "/bin:/usr/bin" }, home: dir, log: quietLog },
    );
    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = createMergeReconciler(
      makeDeps(undefined, () => ({ ...runner, backend: "testhost" })),
    )("h-remote-abort", controller.signal);
    let result: MergeResult | undefined;
    const settled = pending.then(
      (value) => {
        result = value;
        return "settled" as const;
      },
      () => "rejected" as const,
    );
    await waitForPath(pidFile);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    controller.abort();
    const outcome = await Promise.race([
      settled,
      Bun.sleep(5_000).then(() => "still-running" as const),
    ]);
    if (outcome === "still-running") {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // already gone
      }
      await settled;
    }
    expect(outcome).toBe("settled");
    expect(await processGroupGoneWithin(pid, 1_000)).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(result?.status).toBe("cancelled");
  },
  9_000,
);

test("a remote bun test pass skips the tests-stage gate and local exec", async () => {
  prepareOwnedWorktree("h-remote-pass");
  const { runner, requests } = recordingRemoteRunner(
    remotePassthroughOrTypecheckDefer((req) => remoteSuccess(req)),
  );
  const gateState = countingGate();
  const result = await createMergeReconciler(makeDeps(gateState.gate, () => runner))(
    "h-remote-pass",
  );

  expect(result.status).toBe("verified");
  expect(gateState.labels).toEqual(["reconcile-typecheck"]);
  expect(gateState.releases).toEqual(["reconcile-typecheck"]);
  expect(execHistory.some((cmd) => cmd === "bun test packages/daemon/test/")).toBe(false);
  const branchTest = requests.find(
    (req) => req.argv.join(" ") === "bun test packages/daemon/test/",
  );
  expect(branchTest).toBeDefined();
  expect(branchTest?.tag).toBe("penumbra:reconcile:h-remote-pass:tests");
  expect(requests.some((req) => req.tag === "penumbra:reconcile:h-remote-pass:typecheck")).toBe(
    true,
  );
});

test("a remote fallback records how long local gate admission waited", async () => {
  // Kills mutation: "omit gate_wait_ms from the remote-fallback local-admission log".
  useFakeNow(1_000_000);
  prepareOwnedWorktree("h-remote-fallback-gate-wait");
  const { runner } = recordingRemoteRunner(
    remotePassthroughOrTypecheckDefer((req) => remoteSuccess(req)),
  );
  const gateState = countingGate();
  const gate: HeavyJobGate = {
    enter: (label: string): ReturnType<HeavyJobGate["enter"]> => {
      if (label === "reconcile-typecheck") advanceFakeNow(275);
      return gateState.gate.enter(label);
    },
  };
  const deps = makeDeps(gate, () => runner);
  const infos: unknown[] = [];
  deps.log = {
    ...deps.log,
    info: mock((meta: unknown) => {
      infos.push(meta);
    }),
  };

  const result = await createMergeReconciler(deps)("h-remote-fallback-gate-wait");

  expect(result.status).toBe("verified");
  expect(infos).toContainEqual(
    expect.objectContaining({
      handoffId: "h-remote-fallback-gate-wait",
      stage: "typecheck",
      reason: "defer:class:tsc_build_emits",
      gate_wait_ms: 275,
    }),
  );
});

test("lazy typecheck admission failure is a resource environment error, not agent typecheck failure", async () => {
  prepareOwnedWorktree("h-remote-typecheck-admit");
  const { runner, requests } = recordingRemoteRunner(
    remotePassthroughOrTypecheckDefer((req) => remoteSuccess(req)),
  );
  const gateState = countingGate("host memory admission timeout: test fixture");
  const result = await createMergeReconciler(makeDeps(gateState.gate, () => runner))(
    "h-remote-typecheck-admit",
  );

  expect(requests.length).toBeGreaterThan(0);
  expect(gateState.labels).toEqual(["reconcile-typecheck"]);
  expect(execHistory.some((cmd) => cmd.startsWith("bun tsc -b"))).toBe(false);
  expect(result).toMatchObject({
    status: "typecheck_failed",
    verification_environment_error: true,
    resource_admission_timeout: true,
  });
  expect(result.regression_summary).toContain("verification environment error");
});

test("lazy baseline admission failure is a resource environment error, not agent test failure", async () => {
  prepareOwnedWorktree("h-remote-baseline-admit");
  const { runner } = recordingRemoteRunner((req) => {
    if (req.argv.slice(0, 3).join(" ") === "bun tsc -b") {
      return {
        ran: true,
        exitCode: 0,
        stdout: "",
        stderr: "",
        timedOut: false,
        durationMs: 1,
      };
    }
    return {
      ran: true,
      exitCode: 1,
      stdout: FAILING_BUN_OUTPUT,
      stderr: "",
      timedOut: false,
      durationMs: 1,
    };
  });
  const gateState = countingGate("host memory admission timeout: test fixture");
  const result = await createMergeReconciler(makeDeps(gateState.gate, () => runner))(
    "h-remote-baseline-admit",
  );

  expect(gateState.labels).toEqual(["reconcile-tests"]);
  expect(execHistory.some((cmd) => cmd.startsWith("git worktree add --detach"))).toBe(false);
  expect(result).toMatchObject({
    status: "test_failed",
    verification_environment_error: true,
    resource_admission_timeout: true,
  });
  expect(result.regression_summary).toContain("verification environment error");
});

test("a failing remote branch test enters the lazy gate once for the baseline", async () => {
  prepareOwnedWorktree("h-remote-baseline");
  const { runner } = recordingRemoteRunner(
    remotePassthroughOrTypecheckDefer((req) => {
      void req;
      return {
        ran: true,
        exitCode: 1,
        stdout: FAILING_BUN_OUTPUT,
        stderr: "",
        timedOut: false,
        durationMs: 1,
      };
    }),
  );
  bunTestBehaviour = (): Promise<ExecResult> =>
    Promise.resolve({ stdout: PASSING_BUN_OUTPUT, stderr: "" });
  const gateState = countingGate();
  const result = await createMergeReconciler(makeDeps(gateState.gate, () => runner))(
    "h-remote-baseline",
  );

  expect(result.status).toBe("test_failed");
  expect(result.verification_environment_error).toBeUndefined();
  expect(result.regression_summary).toContain("new test failures");
  expect(gateState.labels.filter((label) => label === "reconcile-tests")).toHaveLength(1);
  expect(gateState.releases.filter((label) => label === "reconcile-tests")).toHaveLength(1);
  expect(execHistory.some((cmd) => cmd === "bun test packages/daemon/test/")).toBe(true);
});

test("the baseline deadline starts after lazy tests-gate admission", async () => {
  useFakeNow(1_000_000);
  prepareOwnedWorktree("h-remote-baseline-full-budget");
  const { runner } = recordingRemoteRunner((req) => {
    if (req.argv.slice(0, 3).join(" ") === "bun tsc -b") return remoteSuccess(req);
    return {
      ran: true,
      exitCode: 1,
      stdout: FAILING_BUN_OUTPUT,
      stderr: "",
      timedOut: false,
      durationMs: 1,
    };
  });
  const gateState = countingGate();
  const gate: HeavyJobGate = {
    enter: (label: string): ReturnType<HeavyJobGate["enter"]> => {
      if (label === "reconcile-tests") advanceFakeNow(800);
      return gateState.gate.enter(label);
    },
  };
  const deps = makeDeps(gate, () => runner);
  deps.mainRepoDir = "/main/repo-baseline-full-budget";
  deps.settings = { reconcileTypecheckTimeoutSec: 120, reconcileTestTimeoutSec: 1 };
  bunTestBehaviour = (): Promise<ExecResult> =>
    Promise.resolve({ stdout: PASSING_BUN_OUTPUT, stderr: "" });

  const result = await createMergeReconciler(deps)("h-remote-baseline-full-budget");

  expect(result.status).toBe("test_failed");
  expect(observedBaselineInstallTimeout).toBeGreaterThan(900);
  expect(observedBaselineInstallTimeout).toBeLessThanOrEqual(1000);
});

test("a remote test timeout has the same verdict shape as a local timeout", async () => {
  prepareOwnedWorktree("h-remote-timeout");
  const { runner } = recordingRemoteRunner(
    remotePassthroughOrTypecheckDefer((req) => {
      void req;
      return {
        ran: true,
        exitCode: 124,
        stdout: "",
        stderr: "",
        timedOut: true,
        durationMs: 1,
      };
    }),
  );
  const gateState = countingGate();
  const result = await createMergeReconciler(makeDeps(gateState.gate, () => runner))(
    "h-remote-timeout",
  );

  expect(result).toMatchObject({
    status: "test_failed",
    timed_out: true,
    verification_environment_error: true,
  });
  expect(result.regression_summary).toBe("verification environment error (tests): tests timed out");
  expect(gateState.labels).not.toContain("reconcile-tests");
});

test("an exhausted remote fallback deadline skips local execution as an environment error", async () => {
  useFakeNow(1_000_000);
  prepareOwnedWorktree("h-remote-crash-fallback-expired");
  const { runner } = recordingRemoteRunner((req) => {
    if (req.argv.slice(0, 3).join(" ") === "bun tsc -b") return remoteSuccess(req);
    advanceFakeNow(1_100);
    return { ran: false, reason: "unexpected_exit:133", durationMs: 1_100 };
  });
  const gateState = countingGate();
  const deps = makeDeps(gateState.gate, () => runner);
  deps.settings = { reconcileTypecheckTimeoutSec: 120, reconcileTestTimeoutSec: 1 };

  const result = await createMergeReconciler(deps)("h-remote-crash-fallback-expired");

  expect(execHistory.some((cmd) => cmd === "bun test packages/daemon/test/")).toBe(false);
  expect(result).toMatchObject({
    status: "test_failed",
    verification_environment_error: true,
  });
  expect(result.regression_summary).toContain("deadline exhausted before local fallback");
});

test("local fallback admission wait does not consume the remaining test deadline", async () => {
  useFakeNow(1_000_000);
  prepareOwnedWorktree("h-remote-crash-fallback-admission");
  const { runner } = recordingRemoteRunner((req) => {
    if (req.argv.slice(0, 3).join(" ") === "bun tsc -b") return remoteSuccess(req);
    advanceFakeNow(800);
    return { ran: false, reason: "unexpected_exit:133", durationMs: 800 };
  });
  const gateState = countingGate();
  const gate: HeavyJobGate = {
    enter: (label: string): ReturnType<HeavyJobGate["enter"]> => {
      if (label === "reconcile-tests") advanceFakeNow(300);
      return gateState.gate.enter(label);
    },
  };
  const originalSetTimeout = globalThis.setTimeout;
  const timeoutDelaysMs: number[] = [];
  const setTimeoutImplementation = (
    ...args: Parameters<typeof setTimeout>
  ): ReturnType<typeof setTimeout> => {
    timeoutDelaysMs.push(args[1] ?? 0);
    return originalSetTimeout(...args);
  };
  const setTimeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(
    setTimeoutImplementation as typeof setTimeout,
  );

  try {
    bunTestBehaviour = async (): Promise<ExecResult> => {
      await new Promise<void>((resolve) => {
        originalSetTimeout(() => {
          resolve();
        }, 25);
      });
      return { stdout: PASSING_BUN_OUTPUT, stderr: "" };
    };
    const deps = makeDeps(gate, () => runner);
    deps.settings = { reconcileTypecheckTimeoutSec: 120, reconcileTestTimeoutSec: 1 };

    const result = await createMergeReconciler(deps)("h-remote-crash-fallback-admission");

    expect(execHistory).toContain("bun test packages/daemon/test/");
    expect(timeoutDelaysMs.some((ms) => ms > 180 && ms < 220)).toBe(true);
    expect(result.status).toBe("verified");
    expect(result.timed_out).toBeUndefined();
    expect(result.regression_summary ?? "").not.toContain("deadline exhausted");
  } finally {
    setTimeoutSpy.mockRestore();
  }
});

test("a remote rc 133 local fallback is bounded by the remaining deadline after gate admission", async () => {
  useFakeNow(1_000_000);
  prepareOwnedWorktree("h-remote-crash-fallback-budget");
  const { runner } = recordingRemoteRunner((req) => {
    if (req.argv.slice(0, 3).join(" ") === "bun tsc -b") return remoteSuccess(req);
    advanceFakeNow(950);
    return { ran: false, reason: "unexpected_exit:133", durationMs: 950 };
  });
  const gateState = countingGate();
  const gate: HeavyJobGate = {
    enter: (label: string): ReturnType<HeavyJobGate["enter"]> => {
      if (label === "reconcile-tests") advanceFakeNow(200);
      return gateState.gate.enter(label);
    },
  };
  let localTestStartedAt = -1;
  bunTestBehaviour = (): Promise<ExecResult> => {
    localTestStartedAt = performance.now();
    return new Promise<ExecResult>(() => undefined);
  };
  const deps = makeDeps(gate, () => runner);
  deps.settings = { reconcileTypecheckTimeoutSec: 120, reconcileTestTimeoutSec: 1 };

  const result = await createMergeReconciler(deps)("h-remote-crash-fallback-budget");

  expect(localTestStartedAt).toBeGreaterThanOrEqual(0);
  expect(performance.now() - localTestStartedAt).toBeLessThan(500);
  expect(result).toMatchObject({
    status: "test_failed",
    timed_out: true,
    verification_environment_error: true,
  });
});

test("a typecheck DEFER uses reconcile-typecheck once and preserves local typecheck semantics", async () => {
  prepareOwnedWorktree("h-remote-tsc-defer");
  const { runner, requests } = recordingRemoteRunner(
    remotePassthroughOrTypecheckDefer((req) => remoteSuccess(req)),
  );
  const gateState = countingGate();
  const result = await createMergeReconciler(makeDeps(gateState.gate, () => runner))(
    "h-remote-tsc-defer",
  );

  expect(result.status).toBe("verified");
  expect(gateState.labels.filter((label) => label === "reconcile-typecheck")).toHaveLength(1);
  expect(gateState.releases.filter((label) => label === "reconcile-typecheck")).toHaveLength(1);
  expect(execHistory.some((cmd) => cmd.startsWith("bun tsc -b"))).toBe(true);
  expect(
    requests.some(
      (req) =>
        req.argv.slice(0, 3).join(" ") === "bun tsc -b" &&
        req.tag === "penumbra:reconcile:h-remote-tsc-defer:typecheck",
    ),
  ).toBe(true);
});

function recordCancellationDeps(): {
  deps: ReconcilerDeps;
  progress: Record<string, unknown>[];
} {
  const deps = makeDeps();
  const progress: Record<string, unknown>[] = [];
  deps.postProgress = (_id, payload): Promise<void> => {
    progress.push(payload);
    return Promise.resolve();
  };
  return { deps, progress };
}

function expectCancelled(
  handoffId: string,
  result: MergeResult,
  progress: Record<string, unknown>[],
): void {
  expect(result).toEqual({ status: "cancelled", progressReported: true });
  expect(progress).toEqual([{ type: "merge-result", handoff_id: handoffId, status: "cancelled" }]);
  expect(captured).toEqual([{ handoffId, result }]);
  const outcome = mapMergeStatusToAgentOutcome(captured[0]?.result.status ?? "");
  expect(outcome).toBe("cancelled");
  expect(isNeutralPerformanceOutcome({ outcome })).toBe(true);
}

test("kills mutation bypassing emitResult on the pre-aborted entry path", async () => {
  prepareOwnedWorktree("h-cancel-before");
  const { deps, progress } = recordCancellationDeps();
  const controller = new AbortController();
  controller.abort();
  const result = await createMergeReconciler(deps)("h-cancel-before", controller.signal);
  expectCancelled("h-cancel-before", result, progress);
  expect(execHistory).toEqual([]);
});

test("kills mutations bypassing emitResult during checks or treating remote exit 130 as failure", async () => {
  prepareOwnedWorktree("h-cancel-remote");
  const { deps, progress } = recordCancellationDeps();
  const controller = new AbortController();
  const readExitCode = mock(() => 130);
  const runner: RemoteHeavyRunner = {
    backend: "testhost",
    run: () => {
      controller.abort();
      return Promise.resolve({
        ran: true,
        get exitCode(): number {
          return readExitCode();
        },
        stdout: "",
        stderr: "",
        timedOut: false,
        durationMs: 0,
      });
    },
  };
  deps.remoteHeavyRunner = (): RemoteHeavyRunner => runner;
  const result = await createMergeReconciler(deps)("h-cancel-remote", controller.signal);
  expectCancelled("h-cancel-remote", result, progress);
  expect(readExitCode).not.toHaveBeenCalled();
  expect(execHistory.some((cmd) => cmd.startsWith("bun tsc") || cmd.startsWith("bun test"))).toBe(
    false,
  );
});

test.each(["typecheck", "tests"] as const)(
  "kills mutation interpreting a local %s failure after abort",
  async (stage) => {
    const handoffId = `h-local-cancel-${stage}`;
    prepareOwnedWorktree(handoffId);
    const { deps, progress } = recordCancellationDeps();
    const controller = new AbortController();
    const checks: string[] = [];
    const afterAbort: string[] = [];
    const readDiagnostic = mock(() => FAILING_BUN_OUTPUT);
    let checkSignal: AbortSignal | undefined;
    deps.exec = async (argv, opts): Promise<ExecResult> => {
      const command = argv.slice(0, 2).join(" ");
      if (controller.signal.aborted) afterAbort.push(argv.join(" "));
      if (command === "bun tsc" || command === "bun test") {
        checks.push(command);
        if (command === (stage === "typecheck" ? "bun tsc" : "bun test")) {
          checkSignal = opts.signal;
          controller.abort();
          const failure = new ExecCommandError({ code: 1 });
          Object.defineProperty(failure, "stderr", { get: readDiagnostic });
          throw failure;
        }
      }
      return await execMock(argv, opts);
    };

    const result = await createMergeReconciler(deps)(handoffId, controller.signal);
    expectCancelled(handoffId, result, progress);
    expect(checks).toEqual(stage === "typecheck" ? ["bun tsc"] : ["bun tsc", "bun test"]);
    expect(afterAbort).toEqual([]);
    expect(checkSignal).toBe(controller.signal);
    expect(readDiagnostic).not.toHaveBeenCalled();
  },
);

test.each(["initial diff", "PR diff"] as const)(
  "kills mutation treating the docs-only %s result as success after abort",
  async (abortAt) => {
    const handoffId = `h-docs-cancel-${abortAt === "initial diff" ? "initial" : "pr"}`;
    prepareOwnedWorktree(handoffId);
    const { deps, progress } = recordCancellationDeps();
    const controller = new AbortController();
    const commands: string[] = [];
    const afterAbort: string[] = [];
    const readAbortedDiff = mock(() => "docs/guide.md\n");
    let diffs = 0;
    deps.exec = async (argv, opts): Promise<ExecResult> => {
      const command = argv.join(" ");
      commands.push(command);
      if (controller.signal.aborted) afterAbort.push(command);
      if (command.startsWith("git diff --name-only")) {
        diffs += 1;
        if (diffs === (abortAt === "initial diff" ? 1 : 2)) {
          controller.abort();
          return {
            get stdout(): string {
              return readAbortedDiff();
            },
            stderr: "",
          };
        }
        return { stdout: "docs/guide.md\n", stderr: "" };
      }
      return await execMock(argv, opts);
    };
    deps.getHandoff = (id): Promise<HandoffRow> =>
      Promise.resolve({ ...makeHandoffRow(id), open_pr_on_review: abortAt === "PR diff" });
    const createPr = mock(() => Promise.resolve({ url: "https://example.test/pull/1", number: 1 }));
    deps.createDispatchPR = createPr;

    const result = await createMergeReconciler(deps)(handoffId, controller.signal);
    expectCancelled(handoffId, result, progress);
    expect(afterAbort).toEqual([]);
    expect(readAbortedDiff).not.toHaveBeenCalled();
    expect(commands.every((command) => command.startsWith("git "))).toBe(true);
    expect(createPr).not.toHaveBeenCalled();
  },
);

test.each(["local", "remote fallback"] as const)(
  "kills mutation omitting the signal from the %s heavy gate",
  async (mode) => {
    const handoffId = `h-gate-cancel-${mode === "local" ? "local" : "fallback"}`;
    prepareOwnedWorktree(handoffId);
    const { deps, progress } = recordCancellationDeps();
    const controller = new AbortController();
    const entered = Promise.withResolvers<undefined>();
    const releaseWait = Promise.withResolvers<undefined>();
    const enter = mock(
      async (label: string, signal?: AbortSignal): ReturnType<HeavyJobGate["enter"]> => {
        const aborted = Promise.withResolvers<undefined>();
        signal?.addEventListener(
          "abort",
          () => {
            aborted.resolve(undefined);
          },
          { once: true },
        );
        const wait = signal ? aborted.promise : releaseWait.promise;
        entered.resolve(undefined);
        await wait;
        return { ok: false as const, reason: label };
      },
    );
    deps.heavyStageGate = { enter };
    if (mode === "remote fallback") {
      const { runner } = recordingRemoteRunner(remotePassthroughOrTypecheckDefer(remoteSuccess));
      deps.remoteHeavyRunner = (): RemoteHeavyRunner => runner;
    }

    const pending = createMergeReconciler(deps)(handoffId, controller.signal);
    await entered.promise;
    controller.abort();
    releaseWait.resolve(undefined);
    const result = await pending;
    expect(enter.mock.calls).toEqual([["reconcile-typecheck", controller.signal]]);
    expectCancelled(handoffId, result, progress);
    expect(execHistory.every((command) => command.startsWith("git "))).toBe(true);
  },
);

test("kills mutations omitting the baseline install signal or cancelling its git cleanup", async () => {
  const handoffId = "h-cancel-baseline-install";
  prepareOwnedWorktree(handoffId);
  const { deps, progress } = recordCancellationDeps();
  const controller = new AbortController();
  const afterAbort: { command: string; signal?: AbortSignal }[] = [];
  let installSignal: AbortSignal | undefined;
  bunTestBehaviour = (): Promise<ExecResult> =>
    Promise.reject(new ExecCommandError({ stderr: FAILING_BUN_OUTPUT, code: 1 }));
  deps.exec = async (argv, opts): Promise<ExecResult> => {
    const command = argv.join(" ");
    if (controller.signal.aborted) afterAbort.push({ command, signal: opts.signal });
    if (command.startsWith("git show ")) return { stdout: handoffId, stderr: "" };
    if (command.startsWith("bun install")) {
      installSignal = opts.signal;
      controller.abort();
    }
    return await execMock(argv, opts);
  };

  const result = await createMergeReconciler(deps)(handoffId, controller.signal);
  const scratchPath = join(root, "rebase-scratch", "test-baseline", handoffId);
  expectCancelled(handoffId, result, progress);
  expect(installSignal).toBe(controller.signal);
  expect(afterAbort).toEqual([
    { command: `git worktree remove --force ${scratchPath}`, signal: undefined },
  ]);
  expect(existsSync(scratchPath)).toBe(false);
});

function prepareSharedBaseline(
  ownerId: string,
  waiterId: string,
): {
  reconcile: ReturnType<typeof createMergeReconciler>;
  owner: AbortController;
  waiter: AbortController;
  ownerTesting: Promise<undefined>;
  waitForWaiterLookup: () => Promise<void>;
  releaseOwner: () => void;
  baselineRuns: string[];
  progress: Record<string, unknown>[];
} {
  prepareOwnedWorktree(ownerId);
  prepareOwnedWorktree(waiterId);
  const { deps, progress } = recordCancellationDeps();
  const owner = new AbortController();
  const waiter = new AbortController();
  const ownerTesting = Promise.withResolvers<undefined>();
  const waiterKeyRead = Promise.withResolvers<undefined>();
  const releaseOwner = Promise.withResolvers<undefined>();
  const baselineRuns: string[] = [];
  deps.exec = async (argv, opts): Promise<ExecResult> => {
    if (argv[0] === "git" && argv[1] === "show") {
      if (opts.signal === waiter.signal) waiterKeyRead.resolve(undefined);
      return { stdout: ownerId, stderr: "" };
    }
    if (argv[0] === "bun" && argv[1] === "test") {
      if (opts.cwd.includes("test-baseline")) {
        baselineRuns.push(opts.cwd);
        if (opts.cwd.endsWith(ownerId)) {
          ownerTesting.resolve(undefined);
          await releaseOwner.promise;
        }
      }
      throw new ExecCommandError({ stderr: FAILING_BUN_OUTPUT, code: 1 });
    }
    return await execMock(argv, opts);
  };

  return {
    reconcile: createMergeReconciler(deps),
    owner,
    waiter,
    ownerTesting: ownerTesting.promise,
    waitForWaiterLookup: async (): Promise<void> => {
      await waiterKeyRead.promise;
      // Let the waiter reach the pending cache entry after its final key lookup.
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
    releaseOwner: (): void => {
      releaseOwner.resolve(undefined);
    },
    baselineRuns,
    progress,
  };
}

test("kills mutations directly awaiting the shared baseline, evicting it on waiter abort, or skipping abort listener removal", async () => {
  const ownerId = "h-baseline-live-owner";
  const waiterId = "h-baseline-aborted-waiter";
  const nextId = "h-baseline-next-waiter";
  const {
    reconcile,
    owner,
    waiter,
    ownerTesting,
    waitForWaiterLookup,
    releaseOwner,
    baselineRuns,
  } = prepareSharedBaseline(ownerId, waiterId);
  prepareOwnedWorktree(nextId);
  const ownerBaseline = join(root, "rebase-scratch", "test-baseline", ownerId);
  const removeListener = spyOn(waiter.signal, "removeEventListener");
  const ownerRun = reconcile(ownerId, owner.signal);
  try {
    await ownerTesting;
    const waiterRun = reconcile(waiterId, waiter.signal);
    try {
      await waitForWaiterLookup();
      expect(baselineRuns).toEqual([ownerBaseline]);
      const listeners = getEventListeners(waiter.signal, "abort");
      waiter.abort();
      const timeout = Promise.withResolvers<never>();
      const timer = setTimeout(() => {
        timeout.reject(new Error("waiter stayed blocked"));
      }, 1000);
      try {
        expect((await Promise.race([waiterRun, timeout.promise])).status).toBe("cancelled");
      } finally {
        clearTimeout(timer);
      }
      expect(listeners).toHaveLength(1);
      expect(removeListener).toHaveBeenCalledWith("abort", listeners[0]);
      expect(getEventListeners(waiter.signal, "abort")).toEqual([]);
      expect(owner.signal.aborted).toBe(false);
      expect(captured.map(({ handoffId }) => handoffId)).toEqual([waiterId]);
    } finally {
      releaseOwner();
      await waiterRun;
    }

    expect((await ownerRun).status).toBe("verified");
    expect((await reconcile(nextId)).status).toBe("verified");
    expect(baselineRuns).toEqual([ownerBaseline]);
  } finally {
    releaseOwner();
    await ownerRun;
    removeListener.mockRestore();
  }
});

test("kills mutations rethrowing the shared baseline owner's cancellation in a live waiter or leaking its abort listener on rejection", async () => {
  const ownerId = "h-baseline-aborted-owner";
  const waiterId = "h-baseline-live-waiter";
  const {
    reconcile,
    owner,
    waiter,
    ownerTesting,
    waitForWaiterLookup,
    releaseOwner,
    baselineRuns,
    progress,
  } = prepareSharedBaseline(ownerId, waiterId);
  const ownerRun = reconcile(ownerId, owner.signal);
  try {
    await ownerTesting;
    const waiterRun = reconcile(waiterId, waiter.signal);
    try {
      await waitForWaiterLookup();
      expect(baselineRuns).toEqual([join(root, "rebase-scratch", "test-baseline", ownerId)]);
      expect(captured).toEqual([]);

      owner.abort();
      releaseOwner();
      const [ownerResult, waiterResult] = await Promise.all([ownerRun, waiterRun]);
      expect(ownerResult.status).toBe("cancelled");
      expect(waiterResult.status).toBe("verified");
      expect(baselineRuns).toEqual([
        join(root, "rebase-scratch", "test-baseline", ownerId),
        join(root, "rebase-scratch", "test-baseline", waiterId),
      ]);
      expect(getEventListeners(waiter.signal, "abort")).toEqual([]);
      expect(progress.filter((event) => event.status === "cancelled")).toEqual([
        { type: "merge-result", handoff_id: ownerId, status: "cancelled" },
      ]);
    } finally {
      releaseOwner();
      await waiterRun;
    }
  } finally {
    releaseOwner();
    await ownerRun;
  }
});

test.skipIf(process.platform === "win32")(
  "kills mutation leaving the local typecheck process group alive after abort",
  async () => {
    const handoffId = "h-cancel-local-group";
    const wt = prepareOwnedWorktree(handoffId);
    const pidFile = join(wt, "pid");
    const finished = join(wt, "finished");
    const originalPath = process.env.PATH;
    writeFileSync(
      join(wt, "git"),
      '#!/bin/sh\ncase "$1" in\nrev-parse) echo "$2";;\nmerge-base) echo merge-base;;\ndiff) echo tsconfig.json;;\nesac\n',
      { mode: 0o755 },
    );
    writeFileSync(
      join(wt, "bun"),
      `#!/bin/sh\n(sleep 3; touch "${finished}") &\necho $$ > "${pidFile}"\nwait\nexit 1\n`,
      { mode: 0o755 },
    );
    const { deps, progress } = recordCancellationDeps();
    delete deps.exec;
    deps.mainRepoDir = wt;
    const controller = new AbortController();
    process.env.PATH = `${wt}:/bin:/usr/bin`;
    const pending = createMergeReconciler(deps)(handoffId, controller.signal);
    try {
      await waitForPath(pidFile);
      const pid = Number(readFileSync(pidFile, "utf8"));
      controller.abort();
      const result = await pending;
      expect(existsSync(finished)).toBe(false);
      expect(await processGroupGoneWithin(pid, 1_000)).toBe(true);
      expectCancelled(handoffId, result, progress);
    } finally {
      controller.abort();
      await pending;
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  },
  8000,
);

test.skipIf(process.platform === "win32")(
  "kills mutation waiting for inherited stdout and stderr to close after abort",
  async () => {
    const handoffId = "h-cancel-escaped-pipe-holder";
    const wt = prepareOwnedWorktree(handoffId);
    const pidFile = join(wt, "escaped-pid");
    const fixture = join(wt, "pipe-holder.js");
    const originalPath = process.env.PATH;
    writeFileSync(
      fixture,
      `import { renameSync, writeFileSync } from "node:fs";
if (process.argv[2] === "hold") {
  const pidFile = ${JSON.stringify(pidFile)};
  writeFileSync(pidFile + ".tmp", String(process.pid));
  renameSync(pidFile + ".tmp", pidFile);
} else {
  Bun.spawn([process.execPath, import.meta.path, "hold"], {
    detached: true, stdout: "inherit", stderr: "inherit",
  });
}
setTimeout(() => process.exit(0), 8000);
`,
    );
    writeFileSync(join(wt, "git"), `#!/bin/sh\nexec "${process.execPath}" "${fixture}"\n`, {
      mode: 0o755,
    });
    const { deps, progress } = recordCancellationDeps();
    delete deps.exec;
    deps.mainRepoDir = wt;
    const controller = new AbortController();
    process.env.PATH = `${wt}:/bin:/usr/bin`;
    const pending = createMergeReconciler(deps)(handoffId, controller.signal);
    try {
      await waitForPath(pidFile);
      const escapedPid = Number(readFileSync(pidFile, "utf8"));
      expect(processGroupExists(escapedPid)).toBe(true);
      controller.abort();
      const result = await Promise.race([
        pending,
        Bun.sleep(2_000).then(() => "still-running" as const),
      ]);
      expect(result).not.toBe("still-running");
      if (result !== "still-running") expectCancelled(handoffId, result, progress);
      expect(processGroupExists(escapedPid)).toBe(true);
    } finally {
      controller.abort();
      if (existsSync(pidFile)) {
        try {
          process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
        } catch {
          // The fixture may have exited on its own.
        }
      }
      await pending;
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  },
  10_000,
);

test.skipIf(process.platform === "win32")(
  "kills mutation exiting shutdown before a SIGTERM-ignoring client group is gone",
  async () => {
    const { createWorkerShutdown } = await import("@src/worker/shutdown.js");
    prepareOwnedWorktree("h-shutdown-stubborn");
    const dir = mkdtempSync(join(root, "shutdown-client-"));
    const pidFile = join(dir, "pid");
    const client = join(dir, "client");
    writeFileSync(
      client,
      `#!/bin/sh\ntrap '' TERM\necho $$ > "${pidFile}"\nwhile :; do sleep 1; done\n`,
      { mode: 0o755 },
    );
    const runner = createTesthostRunner(
      () => ({
        backend: "testhost",
        command: [client],
        terminals: true,
        reconciler: true,
        deadlineSlackMs: 30000,
      }),
      { env: { PATH: "/bin:/usr/bin" }, home: dir, log: quietLog },
    );
    const controller = new AbortController();
    const pending = createMergeReconciler(
      makeDeps(undefined, () => ({ ...runner, backend: "testhost" })),
    )("h-shutdown-stubborn", controller.signal);
    await waitForPath(pidFile);
    const pid = Number(readFileSync(pidFile, "utf8"));
    const noop = (): void => {
      /* test stub */
    };
    const shutdown = createWorkerShutdown({
      log: { info: noop },
      controlAbort: { abort: noop },
      prewarmAbort: { abort: noop },
      reconcileAbort: controller,
      reconcileIdle: async () => {
        await pending;
      },
      heartbeatLoop: { stop: noop },
      shutdownAllAcpWarmPools: noop,
      eventSource: { stop: noop },
      permissionDaemonClient: { stop: noop },
      dispatcher: { stop: noop, idle: noop },
      eventQueue: { stop: noop },
      exit: noop,
      shutdownTimeoutMs: 4000,
    });
    try {
      await shutdown("SIGTERM");
      expect(processGroupExists(pid)).toBe(false);
    } finally {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        /* already gone */
      }
      await pending;
    }
  },
  8000,
);

function backendRemoteRunner(backend: "llamactl" | "shadow" | "testhost"): {
  runner: RemoteHeavyRunner;
  requests: RemoteHeavyRunRequest[];
} {
  const recording = recordingRemoteRunner((req) => remoteSuccess(req));
  return { requests: recording.requests, runner: { ...recording.runner, backend } };
}

function collectInfos(deps: ReconcilerDeps): unknown[] {
  const infos: unknown[] = [];
  deps.log = {
    ...deps.log,
    info: mock((meta: unknown) => {
      infos.push(meta);
    }),
  };
  return infos;
}

function hasTscBuildLocalFallback(infos: unknown[], handoffId?: string): boolean {
  return infos.some((meta) => {
    if (typeof meta !== "object" || meta === null) return false;
    const fields = meta as Record<string, unknown>;
    return (
      fields.stage === "typecheck" &&
      fields.reason === "tsc_build_local" &&
      (handoffId === undefined || fields.handoffId === handoffId)
    );
  });
}

test("under llamactl the typecheck-stage bun tsc -b stays local with reason tsc_build_local", async () => {
  prepareOwnedWorktree("h-llamactl-tsc-build");
  const { runner, requests } = backendRemoteRunner("llamactl");
  const gateState = countingGate();
  const deps = makeDeps(gateState.gate, () => runner);
  const infos = collectInfos(deps);

  const result = await createMergeReconciler(deps)("h-llamactl-tsc-build");

  expect(result.status).toBe("verified");
  expect(requests.some((req) => req.tag.endsWith(":typecheck"))).toBe(false);
  expect(execHistory.some((cmd) => cmd.startsWith("bun tsc -b"))).toBe(true);
  expect(gateState.labels).toEqual(["reconcile-typecheck"]);
  expect(hasTscBuildLocalFallback(infos, "h-llamactl-tsc-build")).toBe(true);
  const branchTest = requests.find(
    (req) => req.argv.join(" ") === "bun test packages/daemon/test/",
  );
  expect(branchTest?.tag).toBe("penumbra:reconcile:h-llamactl-tsc-build:tests");
  expect(execHistory.some((cmd) => cmd === "bun test packages/daemon/test/")).toBe(false);
});

test("under llamactl a shell-wrapped declared tsc -b typecheck stays local too", async () => {
  prepareOwnedWorktree("h-llamactl-sh-tsc-build");
  const { runner, requests } = backendRemoteRunner("llamactl");
  const deps = makeDeps(countingGate().gate, () => runner);
  deps.verifyCommandsFor = (): VerifyArgv => ({
    typecheck: [["sh", "-c", "bun tsc -b packages/core"]],
    tests: [["bun", "test", "packages/core/test/"]],
  });
  const infos = collectInfos(deps);

  const result = await createMergeReconciler(deps)("h-llamactl-sh-tsc-build");

  expect(result.status).toBe("verified");
  expect(requests.some((req) => req.tag.endsWith(":typecheck"))).toBe(false);
  expect(execHistory).toContain("sh -c bun tsc -b packages/core");
  expect(hasTscBuildLocalFallback(infos)).toBe(true);
  expect(
    requests.some(
      (req) =>
        req.argv.join(" ") === "bun test packages/core/test/" &&
        req.tag === "penumbra:reconcile:h-llamactl-sh-tsc-build:tests",
    ),
  ).toBe(true);
});

test.each([["testhost"], ["shadow"]] as const)(
  "under backend %p the typecheck-stage bun tsc -b still routes remotely",
  async (backend) => {
    const handoffId = `h-${backend}-tsc-build`;
    prepareOwnedWorktree(handoffId);
    const { runner, requests } = backendRemoteRunner(backend);
    const deps = makeDeps(countingGate().gate, () => runner);
    const infos = collectInfos(deps);

    const result = await createMergeReconciler(deps)(handoffId);

    expect(result.status).toBe("verified");
    expect(
      requests.some(
        (req) =>
          req.argv.slice(0, 3).join(" ") === "bun tsc -b" &&
          req.tag === `penumbra:reconcile:${handoffId}:typecheck`,
      ),
    ).toBe(true);
    expect(execHistory.some((cmd) => cmd.startsWith("bun tsc -b"))).toBe(false);
    expect(hasTscBuildLocalFallback(infos)).toBe(false);
  },
);

test.each([
  ["missing", undefined],
  ["unknown", "future-backend"],
] as const)(
  "a runner with a %p backend keeps the typecheck-stage bun tsc -b local (DEC-6 fails closed)",
  async (label, backend) => {
    const handoffId = `h-${label}-backend-tsc-build`;
    prepareOwnedWorktree(handoffId);
    const recording = recordingRemoteRunner((req) => remoteSuccess(req));
    // A wrapper that drops or mangles the backend at runtime must not route a project build remotely.
    const runner = { ...recording.runner, backend } as unknown as RemoteHeavyRunner;
    const deps = makeDeps(countingGate().gate, () => runner);
    const infos = collectInfos(deps);

    const result = await createMergeReconciler(deps)(handoffId);

    expect(result.status).toBe("verified");
    expect(recording.requests.some((req) => req.tag.endsWith(":typecheck"))).toBe(false);
    expect(execHistory.some((cmd) => cmd.startsWith("bun tsc -b"))).toBe(true);
    expect(hasTscBuildLocalFallback(infos, handoffId)).toBe(true);
    expect(
      recording.requests.some((req) => req.tag === `penumbra:reconcile:${handoffId}:tests`),
    ).toBe(true);
  },
);
