import { type HandoffRow, type Logger, WorktreeManager } from "@penumbra/core";
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createMergeReconciler,
  type MergeResult,
  type ReconcilerDeps,
  type ReconcilerVerdict,
} from "@src/worker/merge-reconciler.js";
import {
  ReconcilerShardPilot,
  type ShardPilotHandle,
  type ShardPilotPort,
} from "@src/worker/reconciler-shard-pilot.js";
import { type ResolvedShardPilotConfig } from "@src/worker/shard-pilot-config.js";
import type { ShardPilotRecord } from "@src/worker/shard-pilot-evidence.js";
import type { SlotProbeResult, TimingsLoad } from "@src/worker/shard-pilot-io.js";
import type { RemoteHeavyRunRequest, RemoteHeavyRunResult } from "@src/worker/testhost-executor.js";

class ExecCommandError extends Error {
  constructor(
    readonly stdout: string,
    readonly code: number,
    readonly stderr = "",
  ) {
    super(stderr || stdout);
  }
}

const HEAD = "b".repeat(40);
const TIP = "a".repeat(40);
const SCOPED = "bun test packages/daemon/test/";
type Scenario =
  | "pass"
  | "new-fail"
  | "pre-existing"
  | "timeout"
  | "missing-summary"
  | "defer-local";

let mergeBase = "c".repeat(40);
let scenario: Scenario = "pass";
let diffOutput = "packages/daemon/src/routes/handoffs.ts\n";
let tempRoot = "";
let mainRepo = "";
let branchRoot = "";
let scratchRoot = "";
let execHistory: string[] = [];

function summary(pass: number, fail: number): string {
  return `\n ${String(pass)} pass\n ${String(fail)} fail\n 0 error\nRan ${String(pass + fail)} tests across 1 files. [5.00ms]\n`;
}

const PASS = `(pass) daemon suite > works [1.00ms]\n${summary(1, 0)}`;
const failWith = (name: string): string =>
  `(pass) daemon suite > works [1.00ms]\nerror: expect(received).toBe(expected)\n(fail) ${name} [2.00ms]\n${summary(1, 1)}`;

function ensureRepo(root: string): void {
  for (const pkg of ["core", "config"]) {
    mkdirSync(join(root, "packages", pkg), { recursive: true });
    writeFileSync(
      join(root, "packages", pkg, "package.json"),
      JSON.stringify({ name: `@penumbra/${pkg}` }),
    );
  }
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "fixture",
      workspaces: ["packages/*"],
      devDependencies: { "@penumbra/core": "workspace:*", "@penumbra/config": "workspace:*" },
    }),
  );
  writeFileSync(join(root, "bun.lock"), "");
}

function linkModules(root: string): void {
  const scope = join(root, "node_modules", "@penumbra");
  mkdirSync(scope, { recursive: true });
  for (const pkg of ["core", "config"]) {
    rmSync(join(scope, pkg), { recursive: true, force: true });
    symlinkSync(join(root, "packages", pkg), join(scope, pkg), "dir");
  }
}

function branchTest(): Promise<{ stdout: string; stderr: string }> {
  switch (scenario) {
    case "new-fail":
      return Promise.reject(new ExecCommandError(failWith("daemon suite > newly fails"), 1));
    case "pre-existing":
      return Promise.reject(new ExecCommandError(failWith("daemon suite > already fails"), 1));
    case "timeout":
      return new Promise(() => undefined);
    case "missing-summary":
      return Promise.reject(new ExecCommandError("(pass) daemon suite > works\n", 1));
    case "pass":
    case "defer-local":
      return Promise.resolve({ stdout: PASS, stderr: "" });
  }
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- one fixture dispatcher for every command the reconcile issues
function execMock(
  argv: string[],
  opts: { cwd: string },
): Promise<{ stdout: string; stderr: string }> {
  const cmd = argv.join(" ");
  execHistory.push(`${cmd} @ ${opts.cwd}`);
  if (cmd === "git rev-parse HEAD") return Promise.resolve({ stdout: `${HEAD}\n`, stderr: "" });
  if (cmd === "git rev-parse main") return Promise.resolve({ stdout: `${TIP}\n`, stderr: "" });
  if (cmd === `git merge-base ${TIP} ${HEAD}`)
    return Promise.resolve({ stdout: `${mergeBase}\n`, stderr: "" });
  if (cmd.startsWith("git diff --name-only"))
    return Promise.resolve({ stdout: diffOutput, stderr: "" });
  if (cmd.startsWith("git diff") && cmd.includes("--shortstat")) {
    return Promise.resolve({ stdout: " 1 file changed, 1 insertion(+)\n", stderr: "" });
  }
  if (cmd.startsWith("git worktree remove --force ")) {
    rmSync(argv.at(-1) ?? "", { recursive: true, force: true });
    return Promise.resolve({ stdout: "", stderr: "" });
  }
  if (cmd.startsWith("git worktree add --detach ")) {
    ensureRepo(argv[4] ?? "");
    return Promise.resolve({ stdout: "", stderr: "" });
  }
  if (cmd === "bun install --ignore-scripts --frozen-lockfile") {
    linkModules(opts.cwd);
    return Promise.resolve({ stdout: "", stderr: "" });
  }
  if (cmd === SCOPED && opts.cwd.includes("test-baseline")) {
    return scenario === "pre-existing"
      ? Promise.reject(new ExecCommandError(failWith("daemon suite > already fails"), 1))
      : Promise.resolve({ stdout: PASS, stderr: "" });
  }
  if (cmd === SCOPED) return branchTest();
  if (cmd.startsWith("bun scripts/bun-test-gate.ts "))
    return Promise.resolve({ stdout: PASS, stderr: "" });
  return Promise.resolve({ stdout: "", stderr: "" });
}

function makeLogger(): Logger {
  const noop = (): undefined => undefined;
  return { info: noop, warn: noop, debug: noop, error: noop } as unknown as Logger;
}

function handoffRow(): HandoffRow {
  return {
    handoff_id: "h-pilot",
    project_id: "alpha",
    conversation_id: "c-pilot",
    status: "completed",
    branch_name: null,
  } as unknown as HandoffRow;
}

const getWorktreeSpy = spyOn(WorktreeManager.prototype, "getWorktree").mockImplementation(
  (handoffId: string) => ({
    handoffId,
    path: branchRoot,
    branchName: `agent/${handoffId}`,
    storageRoot: join(branchRoot, ".test-storage"),
    createdAt: "",
    status: "created" as const,
    worktreeMode: "isolated_install" as const,
  }),
);

afterAll(() => {
  getWorktreeSpy.mockRestore();
});

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "penumbra-reconciler-pilot-"));
  mainRepo = join(tempRoot, "main");
  branchRoot = join(tempRoot, "branch");
  scratchRoot = join(tempRoot, "scratch");
  ensureRepo(mainRepo);
  ensureRepo(branchRoot);
  linkModules(mainRepo);
  linkModules(branchRoot);
  scenario = "pass";
  diffOutput = "packages/daemon/src/routes/handoffs.ts\n";
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function pilotConfig(): ResolvedShardPilotConfig {
  return {
    remote: {
      backend: "testhost",
      command: ["testhost-run-fake"],
      terminals: true,
      reconciler: true,
      deadlineSlackMs: 0,
    },
    projects: ["alpha"],
    lanes: 2,
    reserveSlots: 0,
    cwdMode: "root",
    host: "macbook",
    requireOs: "darwin",
    slotLockDir: "/locks",
    timingsPath: null,
    timingsMaxAgeMs: 1,
    fallbackFileMs: 1000,
    outputMaxBytes: 1024,
    slotProbeTimeoutMs: 1000,
  };
}

interface PilotProbe {
  pilot: ReconcilerShardPilot;
  records: ShardPilotRecord[];
  requests: RemoteHeavyRunRequest[];
}

function realPilot(
  shardOutput: { stdout: string; exitCode: number } = { stdout: PASS, exitCode: 0 },
): PilotProbe {
  const records: ShardPilotRecord[] = [];
  const requests: RemoteHeavyRunRequest[] = [];
  const pilot = new ReconcilerShardPilot({
    config: pilotConfig,
    runner: {
      run: (req): Promise<RemoteHeavyRunResult> => {
        requests.push(req);
        return Promise.resolve({
          ran: true,
          ...shardOutput,
          stderr: "",
          timedOut: false,
          durationMs: 1,
        });
      },
    },
    slotProbe: (): Promise<SlotProbeResult> =>
      Promise.resolve({ admitted: 3, busy: 0, down: false }),
    listTestFiles: (): Promise<string[]> =>
      Promise.resolve(["packages/daemon/test/a.test.ts", "packages/daemon/test/b.test.ts"]),
    fingerprint: (): Promise<{ digest: string }> => Promise.resolve({ digest: "same" }),
    readText: (): Promise<null> => Promise.resolve(null),
    readTimings: (): Promise<TimingsLoad> =>
      Promise.resolve({ status: "unconfigured", timingsMs: {} }),
    recordPair: (): Promise<void> => Promise.resolve(),
    emit: (record): Promise<void> => {
      records.push(record);
      return Promise.resolve();
    },
    log: makeLogger(),
  });
  return { pilot, records, requests };
}

/** Waits for the pilot's one record, so nothing it does can land after a snapshot is taken. */
async function pilotRecord(probe: PilotProbe): Promise<ShardPilotRecord> {
  for (let i = 0; i < 400 && probe.records.length === 0; i++) await Bun.sleep(5);
  const record = probe.records[0];
  if (record === undefined) throw new Error("the shard pilot emitted no record");
  return record;
}

interface RunCapture {
  result: MergeResult;
  progress: string;
  verdicts: string;
  exec: string[];
}

function remoteDeferRunner(): ReconcilerDeps["remoteHeavyRunner"] {
  return () => ({
    backend: "testhost",
    run: ({ jobClass }): Promise<RemoteHeavyRunResult> =>
      Promise.resolve(
        jobClass === "test"
          ? { ran: false, reason: "defer:saturated", durationMs: 1 }
          : { ran: true, exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1 },
      ),
  });
}

async function reconcileOnce(
  shardPilot: ReconcilerDeps["shardPilot"],
  sha: string,
  extra: Partial<ReconcilerDeps> = {},
  drain: () => Promise<unknown> = (): Promise<void> => Promise.resolve(),
): Promise<RunCapture> {
  mergeBase = sha;
  execHistory = [];
  const progress: unknown[] = [];
  const verdicts: ReconcilerVerdict[] = [];
  const deps: ReconcilerDeps = {
    worktreeManager: new WorktreeManager(),
    postProgress: mock((_id: string, payload: Record<string, unknown>) => {
      progress.push(payload);
      return Promise.resolve();
    }),
    emitVerdict: (verdict) => {
      verdicts.push(verdict);
    },
    log: makeLogger(),
    mainRepoDir: mainRepo,
    rebaseScratchRoot: scratchRoot,
    getHandoff: () => Promise.resolve(handoffRow()),
    exec: execMock,
    settings: {
      reconcileTypecheckTimeoutSec: 5,
      reconcileTestTimeoutSec: scenario === "timeout" ? 0.05 : 5,
    },
    ...(scenario === "defer-local" ? { remoteHeavyRunner: remoteDeferRunner() } : {}),
    ...(shardPilot === undefined ? {} : { shardPilot }),
    ...extra,
  };
  const result = await createMergeReconciler(deps)("h-pilot");
  await drain();
  const normalize = (value: unknown): string =>
    JSON.stringify(value).replaceAll(sha, "<merge-base>");
  return {
    result,
    progress: normalize(progress),
    verdicts: normalize(verdicts.map(({ verified_at: _v, duration_ms: _d, ...rest }) => rest)),
    exec: execHistory.map((line) => line.replaceAll(sha, "<merge-base>")),
  };
}

let shaCounter = 0;
function nextSha(): string {
  shaCounter += 1;
  return shaCounter.toString(16).padStart(40, "0");
}

describe("the shard pilot never changes the authoritative reconcile", () => {
  test.each<[Scenario, MergeResult["status"]]>([
    ["pass", "verified"],
    ["new-fail", "test_failed"],
    ["pre-existing", "verified"],
    ["timeout", "test_failed"],
    ["missing-summary", "test_failed"],
    ["defer-local", "verified"],
  ])(
    "%s: result, progress, verdict and exec history are identical with the pilot on or off",
    async (name, status) => {
      scenario = name;
      const off = await reconcileOnce(undefined, nextSha());
      const probe = realPilot();
      const on = await reconcileOnce(
        () => probe.pilot,
        nextSha(),
        {},
        () => pilotRecord(probe),
      );
      await probe.pilot.close();

      // The pilot must really have run, or the comparison below proves nothing.
      expect(probe.records[0]?.skip_reason).toBeNull();
      expect(probe.requests.length).toBeGreaterThan(0);
      expect(off.result.status).toBe(status);
      expect(JSON.stringify(on.result)).toBe(JSON.stringify(off.result));
      expect(on.progress).toBe(off.progress);
      expect(on.verdicts).toBe(off.verdicts);
      expect(on.exec).toEqual(off.exec);
      expect(probe.records).toHaveLength(1);
      expect(probe.records[0]?.handoff_id).toBe("h-pilot");
      expect(on.exec.filter((line) => line.startsWith("bun test"))).toEqual(
        off.exec.filter((line) => line.startsWith("bun test")),
      );
      for (const req of probe.requests) {
        expect(req.placement).toEqual({ prefer: "macbook", requireOs: "darwin" });
      }
    },
  );

  test("a pilot whose begin, settle or getter throws changes nothing", async () => {
    scenario = "new-fail";
    const off = await reconcileOnce(undefined, nextSha());
    const throwingHandle: ShardPilotHandle = {
      settle: () => {
        throw new Error("settle boom");
      },
      abandon: () => {
        throw new Error("abandon boom");
      },
    };
    const ports: ReconcilerDeps["shardPilot"][] = [
      (): never => {
        throw new Error("getter boom");
      },
      (): ShardPilotPort => ({
        begin: (): never => {
          throw new Error("begin boom");
        },
      }),
      (): ShardPilotPort => ({ begin: (): ShardPilotHandle => throwingHandle }),
    ];
    for (const port of ports) {
      const on = await reconcileOnce(port, nextSha());
      expect(JSON.stringify(on.result)).toBe(JSON.stringify(off.result));
      expect(on.progress).toBe(off.progress);
      expect(on.verdicts).toBe(off.verdicts);
      expect(on.exec).toEqual(off.exec);
    }
  });
});

// Kills: a baseline peek that misses the reconcile's cached baseline, which leaves every failing
// pilot job fail_unbaselined instead of comparing it against the merge-base failures.
describe("the pilot reuses the reconcile's cached baseline", () => {
  test.each<[Scenario, string, string]>([
    ["pre-existing", "daemon suite > already fails", "pass_preexisting"],
    ["new-fail", "daemon suite > newly fails", "fail"],
  ])("%s: a failing pilot job is judged against the baseline", async (name, failing, verdict) => {
    scenario = name;
    const probe = realPilot({ stdout: failWith(failing), exitCode: 1 });
    const on = await reconcileOnce(
      () => probe.pilot,
      nextSha(),
      {},
      () => pilotRecord(probe),
    );
    await probe.pilot.close();
    // The reconcile ran the baseline itself; the pilot only peeked at its cache entry.
    expect(
      on.exec.filter((line) => line.startsWith(SCOPED) && line.includes("test-baseline")),
    ).not.toHaveLength(0);
    expect(probe.requests.length).toBeGreaterThan(0);
    expect(probe.records[0]).toMatchObject({ skip_reason: null, shadow_verdict: verdict });
  });
});

describe("pilot scope", () => {
  interface PortState {
    scopes: string[];
    abandoned: unknown[];
    settled: number;
  }

  function recordingPort(): { port: ShardPilotPort; state: PortState } {
    const state: PortState = { scopes: [], abandoned: [], settled: 0 };
    const port: ShardPilotPort = {
      begin: (input): ShardPilotHandle => {
        state.scopes.push(input.scope);
        return {
          settle: (): void => {
            state.settled++;
          },
          abandon: (err): void => {
            state.abandoned.push(err);
          },
        };
      },
    };
    return { port, state };
  }

  test("a full-suite diff begins with scope full and a root-shard diff with scope root_shard", async () => {
    diffOutput = "bun.lock\n";
    const full = recordingPort();
    await reconcileOnce(() => full.port, nextSha());
    expect(full.state.scopes).toEqual(["full"]);

    diffOutput = "scripts/foo.ts\npackages/daemon/src/routes/handoffs.ts\n";
    const root = recordingPort();
    await reconcileOnce(() => root.port, nextSha());
    expect(root.state.scopes).toEqual(["root_shard"]);
    expect(root.state.settled).toBe(1);
  });

  test("declared verify commands begin with scope declared", async () => {
    const declared = recordingPort();
    await reconcileOnce(() => declared.port, nextSha(), {
      verifyCommandsFor: () => ({ typecheck: [["bun", "x", "tsc"]], tests: [["bun", "test"]] }),
    });
    expect(declared.state.scopes).toEqual(["declared"]);
  });

  test("a real pilot records unsupported_scope for a full-suite diff without changing the result", async () => {
    diffOutput = "bun.lock\n";
    const off = await reconcileOnce(undefined, nextSha());
    const probe = realPilot();
    const on = await reconcileOnce(() => probe.pilot, nextSha());
    await probe.pilot.close();
    expect(JSON.stringify(on.result)).toBe(JSON.stringify(off.result));
    expect(probe.records.map((r) => r.skip_reason)).toEqual(["unsupported_scope"]);
    expect(probe.requests).toEqual([]);
  });

  test("reconcile cancellation abandons the pilot", async () => {
    scenario = "timeout";
    const port = recordingPort();
    const controller = new AbortController();
    mergeBase = nextSha();
    const reconcile = createMergeReconciler({
      worktreeManager: new WorktreeManager(),
      postProgress: () => Promise.resolve(),
      log: makeLogger(),
      mainRepoDir: mainRepo,
      rebaseScratchRoot: scratchRoot,
      getHandoff: () => Promise.resolve(handoffRow()),
      exec: (argv, opts) => {
        if (argv.join(" ") === SCOPED)
          setTimeout(() => {
            controller.abort();
          }, 10);
        return execMock(argv, opts);
      },
      settings: { reconcileTypecheckTimeoutSec: 5, reconcileTestTimeoutSec: 5 },
      shardPilot: () => port.port,
    });
    const result = await reconcile("h-pilot", controller.signal);
    expect(result.status).toBe("cancelled");
    expect(port.state.scopes).toEqual(["scoped"]);
    expect(port.state.abandoned).toHaveLength(1);
    expect(port.state.settled).toBe(0);
  });
});
