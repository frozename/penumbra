import type { HeavyJobsConfig } from "@penumbra/config";
import type { WriteShadowPairInput } from "@penumbra/core/db/shadow-pairs";

import { ensureShadowPairsTable, readShadowPairs } from "@penumbra/core/db/shadow-pairs";
import { Database } from "bun:sqlite";
import { expect, type Mock, mock, test, vi } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { createAgentchatWorkerRemoteHeavy } from "@src/worker/remote-heavy-wiring.js";
import { spawnSandboxed, type SpawnSandboxedResult } from "@src/worker/sandbox-spawn.js";
import { createShadowPairRecorder, ShadowHeavyRunner } from "@src/worker/shadow-heavy.js";
import { captureShadowSnapshot, type ShadowSnapshot } from "@src/worker/shadow-snapshot.js";
import {
  type RemoteHeavyRunRequest,
  type RemoteHeavyRunResult,
  type ResolvedRemoteHeavyConfig,
  resolveRemoteHeavyConfig,
} from "@src/worker/testhost-executor.js";

const cfg = resolveRemoteHeavyConfig({
  remote: { enabled: true, backend: "shadow", command: ["testhost"], sandbox_command: ["cell"] },
});
if (cfg === null) throw new Error("missing shadow config");

const req = {
  worktreeRoot: "/live",
  cwd: "/live/packages/a",
  argv: ["bun", "test"],
  tag: "penumbra:reconcile:h1:tests",
  repo: "my-repo",
  jobClass: "test",
} as const;
const request = { ...req, argv: [...req.argv] };
const primary = {
  ran: true,
  exitCode: 1,
  timedOut: false,
  durationMs: 17,
  stdout: "",
  stderr: "\x1b[31m(fail) actual assertion [2.00ms]\x1b[0m\n1 fail\ntesthost-run: CACHE_HIT 1\n",
} as const;

const quietLog = { info: (): void => undefined, warn: (): void => undefined };

async function git(cwd: string, ...args: string[]): Promise<string> {
  const cmd = Bun.spawn(["git", ...args], { cwd, stderr: "pipe", stdout: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    cmd.exited,
    new Response(cmd.stdout).text(),
    new Response(cmd.stderr).text(),
  ]);
  if (code !== 0) throw new Error(stderr);
  return stdout.trimEnd();
}

test("the private Git snapshot keeps staged, unstaged and untracked inputs after the live tree changes", async () => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "d37-snapshot-test-"));
  const repo = join(fixtureRoot, "repo");
  const root = join(fixtureRoot, "linked");
  const signal = new AbortController().signal;
  try {
    await mkdir(join(repo, "packages", "a"), { recursive: true });
    await git(repo, "init", "-q");
    await writeFile(join(repo, ".gitignore"), "ignored.txt\n");
    await writeFile(join(repo, "packages/a/tracked.ts"), "commit\n");
    await writeFile(join(repo, "packages/a/deleted.ts"), "delete me\n");
    await git(repo, "add", ".");
    await git(
      repo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.net",
      "commit",
      "-qm",
      "fixture",
    );
    await git(repo, "remote", "add", "origin", "https://example.net/test/repo.git");
    await git(repo, "worktree", "add", "--detach", root);
    const pkg = join(root, "packages", "a");
    const tracked = join(pkg, "tracked.ts");
    const deleted = join(pkg, "deleted.ts");
    const untracked = join(pkg, "untracked.ts");
    await writeFile(tracked, "staged\n");
    await git(root, "add", "packages/a/tracked.ts");
    await writeFile(tracked, "unstaged\n");
    await writeFile(untracked, "untracked\n");
    await rm(deleted);
    await writeFile(join(root, "ignored.txt"), "not sent\n");
    await symlink("tracked.ts", join(pkg, "link.ts"));
    const snapshot = await captureShadowSnapshot(
      { ...request, worktreeRoot: root, cwd: pkg },
      signal,
    );
    try {
      await writeFile(tracked, "next stage\n");
      await rm(untracked);
      expect(await readFile(join(snapshot.root, "packages/a/tracked.ts"), "utf8")).toBe(
        "unstaged\n",
      );
      expect(await readFile(join(snapshot.root, "packages/a/link.ts"), "utf8")).toBe("unstaged\n");
      expect(await readFile(join(snapshot.root, "packages/a/untracked.ts"), "utf8")).toBe(
        "untracked\n",
      );
      expect(await git(snapshot.root, "show", ":packages/a/tracked.ts")).toBe("staged");
      expect(await git(snapshot.root, "remote", "get-url", "origin")).toBe(
        "https://example.net/test/repo.git",
      );
      expect(await Bun.file(join(snapshot.root, "ignored.txt")).exists()).toBe(false);
      expect(await Bun.file(join(snapshot.root, "packages/a/deleted.ts")).exists()).toBe(false);
    } finally {
      await snapshot.dispose();
    }
    await symlink(tracked, join(pkg, "unsafe.ts"));
    const rejected = await captureShadowSnapshot(
      { ...request, worktreeRoot: root, cwd: pkg },
      signal,
    ).then(
      async (unsafeSnapshot) => {
        await unsafeSnapshot.dispose();
        return null;
      },
      (error: unknown) => String(error),
    );
    expect(rejected).toContain("shadow symlink leaves the snapshot");
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test("reloading one worker toggles comparisons for the reconciler and terminal without changing primary verdicts", async () => {
  const root = await mkdtemp(join(tmpdir(), "d37-reload-test-"));
  const pairs: WriteShadowPairInput[] = [];
  const shadow = new ShadowHeavyRunner({
    capture: (): Promise<ShadowSnapshot> =>
      Promise.resolve({ root, dispose: () => Promise.resolve() }),
    record: (pair): void => {
      pairs.push(pair);
    },
    log: quietLog,
  });
  try {
    const testhost = join(root, "testhost");
    const cell = join(root, "cell");
    await writeFile(testhost, "#!/bin/sh\necho '1 pass'\n", { mode: 0o700 });
    await writeFile(
      cell,
      "#!/bin/sh\n[ \"$9\" = defer ] || exit 66\necho 'llamactl sandbox: DEFER occupied' >&2\nexit 75\n",
      { mode: 0o700 },
    );
    const base: HeavyJobsConfig = { remote: { enabled: true, command: [testhost] } };
    let config = base;
    const wiring = createAgentchatWorkerRemoteHeavy(() => config, { log: quietLog, shadow });
    const runReconciler = async (): Promise<RemoteHeavyRunResult | undefined> =>
      await wiring.reconcilerRunner()?.run({ ...request, worktreeRoot: root, cwd: root });
    const runTerminal = (): Promise<SpawnSandboxedResult> =>
      spawnSandboxed({
        argv: ["bun", "test"],
        cwd: root,
        worktreeRoot: root,
        remoteHeavy: wiring.terminalConfig,
        remoteShadow: wiring.shadow,
        remoteRepo: "my-repo",
        timeoutMs: 500,
        outputMaxBytes: 1024,
        path: dirname(process.execPath) + ":/bin:/usr/bin",
      });
    expect(await runReconciler()).toMatchObject({ ran: true, exitCode: 0, stdout: "1 pass\n" });
    config = { remote: { ...base.remote, backend: "shadow", sandbox_command: [cell] } };
    expect(wiring.terminalConfig()).toMatchObject({ shadowRate: 1, shadowMaxConcurrent: 2 });
    expect(await runReconciler()).toMatchObject({ ran: true, exitCode: 0, stdout: "1 pass\n" });
    expect(await runTerminal()).toMatchObject({
      exitCode: 0,
      executor: "testhost",
      output: "1 pass\n",
    });
    config = base;
    expect(await runTerminal()).toMatchObject({
      exitCode: 0,
      executor: "testhost",
      output: "1 pass\n",
    });
    await shadow.flush();
    expect(pairs).toHaveLength(2);
    for (const pair of pairs) {
      expect(pair).toMatchObject({
        repo: "my-repo",
        testhost: { outcome: "pass", resultCounts: { pass: 1 } },
        sandbox: { outcome: "not_run", deferReason: "defer:occupied" },
      });
    }
  } finally {
    await shadow.stop();
    await rm(root, { recursive: true, force: true });
  }
});

function fixture(): {
  runner: ShadowHeavyRunner;
  capture: Mock<() => Promise<ShadowSnapshot>>;
  pairs: WriteShadowPairInput[];
  recorded: Promise<undefined>;
} {
  const pairs: WriteShadowPairInput[] = [];
  const pending = Promise.withResolvers<undefined>();
  const capture = mock(() =>
    Promise.resolve({
      root: "/private",
      dispose: mock(() => Promise.resolve()),
    }),
  );
  const runner = new ShadowHeavyRunner({
    capture,
    record: (pair): void => {
      pairs.push(pair);
      pending.resolve(undefined);
    },
    now: (): number => 1_000,
    random: (): number => 0.5,
    log: quietLog,
  });
  return { runner, capture, pairs, recorded: pending.promise };
}

test("a hung shadow neither delays nor changes the primary and shutdown cancels it", async () => {
  const { runner, pairs, recorded } = fixture();
  const entered = Promise.withResolvers<undefined>();
  const completions: number[] = [];
  const cancelled = mock(() => undefined);
  vi.useFakeTimers();
  try {
    let elapsed = 0;
    const advance = (ms: number): void => {
      elapsed += ms;
      vi.advanceTimersByTime(ms);
    };
    const runPrimary = (): Promise<RemoteHeavyRunResult> =>
      new Promise((resolve) => {
        setTimeout(() => {
          resolve({ ...primary, durationMs: elapsed });
        }, primary.durationMs);
      });
    const markCompleted = (): void => {
      completions.push(elapsed);
    };
    const runShadow = mock(
      (sandboxCfg: ResolvedRemoteHeavyConfig, sandboxReq: RemoteHeavyRunRequest) => {
        expect(sandboxCfg.command).toEqual(["cell"]);
        expect(sandboxCfg.backend).toBe("llamactl");
        expect(sandboxReq).toMatchObject({ cwd: "/private/packages/a", worktreeRoot: "/private" });
        entered.resolve(undefined);
        return new Promise<RemoteHeavyRunResult>((resolve) => {
          sandboxReq.signal?.addEventListener("abort", () => {
            cancelled();
            resolve({
              ran: true,
              exitCode: 130,
              stdout: "",
              stderr: "",
              durationMs: 7,
              timedOut: false,
            });
          });
        });
      },
    );
    const baseline = runner.observe(
      { ...cfg, backend: "testhost" },
      request,
      runPrimary(),
      runShadow,
      (result) => result,
    );
    const finished = runPrimary();
    const result = runner.observe(cfg, request, finished, runShadow, (result) => result);
    void baseline.then(markCompleted);
    void result.then(markCompleted);

    await entered.promise;
    expect(runShadow).toHaveBeenCalledTimes(1);
    expect(result).toBe(finished);
    advance(primary.durationMs - 1);
    await Promise.resolve();
    expect(completions).toEqual([]);
    advance(1);
    await Promise.resolve();
    expect(completions).toEqual([primary.durationMs, primary.durationMs]);
    expect(await result).toBe(await finished);
    expect(await result).toEqual(await baseline);
    expect(await result).toEqual(primary);
    expect(cancelled).not.toHaveBeenCalled();
    expect(pairs).toEqual([]);
  } finally {
    vi.useRealTimers();
    await runner.stop();
  }
  expect(cancelled).toHaveBeenCalledTimes(1);
  await recorded;
  expect(pairs[0]).toMatchObject({
    repo: "my-repo",
    class: "test",
    tag: req.tag,
    createdAt: "1970-01-01T00:00:01.000Z",
    testhost: {
      rc: 1,
      outcome: "fail",
      durationMs: 17,
      cacheHit: true,
      failureSet: ["actual assertion"],
      resultCounts: { fail: 1 },
    },
    sandbox: { rc: null, outcome: "not_run", deferReason: "shutdown" },
  });
});

test.each([
  [
    {
      ran: true,
      exitCode: 0,
      timedOut: false,
      durationMs: 41,
      stdout: "",
      stderr: "2 pass\nllamactl sandbox: CACHE_HIT 0\n",
    },
    {
      rc: 0,
      outcome: "pass",
      durationMs: 41,
      cacheHit: false,
      failureSet: [],
      resultCounts: { pass: 2 },
    },
  ],
  [
    { ran: false, reason: "defer:saturated", durationMs: 12 },
    { rc: null, outcome: "not_run", deferReason: "defer:saturated", durationMs: 12 },
  ],
  [
    { ran: true, exitCode: 124, timedOut: true, durationMs: 50, stdout: "", stderr: "" },
    { rc: 124, outcome: "timeout", durationMs: 50 },
  ],
] as const)("records a complete pair for secondary evidence %#", async (sandbox, expected) => {
  const { runner, pairs, recorded } = fixture();
  const finished = Promise.withResolvers<typeof primary>();
  await runner.observe(
    cfg,
    request,
    finished.promise,
    () => {
      finished.resolve(primary);
      return Promise.resolve(sandbox);
    },
    (result) => result,
  );
  await recorded;
  expect(pairs[0]).toMatchObject({ sandbox: expected, testhost: { outcome: "fail" } });
});

test("counts saturated skips without queueing and observes sampling on the next call", async () => {
  const { runner, capture, pairs } = fixture();
  const first = Promise.withResolvers<typeof primary>();
  const second = Promise.withResolvers<typeof primary>();
  const entered = Promise.withResolvers<undefined>();
  const sandbox = mock(() => {
    entered.resolve(undefined);
    return second.promise;
  });
  const config = { ...cfg, shadowMaxConcurrent: 1 };
  const started = runner.observe(
    config,
    { ...request, tag: "first" },
    first.promise,
    sandbox,
    (result) => result,
  );
  await entered.promise;
  const timedOut = { ...primary, exitCode: 124, timedOut: true };
  await runner.observe(
    config,
    { ...request, tag: "cap" },
    Promise.resolve(timedOut),
    sandbox,
    (result) => result,
  );
  await runner.observe(
    { ...config, shadowRate: 0 },
    { ...request, tag: "sampled" },
    Promise.resolve(primary),
    sandbox,
    (result) => result,
  );
  await runner.observe(
    { ...config, backend: "testhost" },
    request,
    Promise.resolve(primary),
    sandbox,
    (result) => result,
  );
  first.resolve(primary);
  second.resolve(primary);
  await started;
  await runner.stop();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(runner.skippedAtCapacity).toBe(1);
  expect(capture).toHaveBeenCalledTimes(1);
  expect(sandbox).toHaveBeenCalledTimes(1);
  expect(pairs.find((pair) => pair.tag === "cap")).toMatchObject({
    testhost: { outcome: "timeout", rc: 124 },
    sandbox: { outcome: "not_run", deferReason: "capacity" },
  });
  expect(pairs.find((pair) => pair.tag === "sampled")?.sandbox.deferReason).toBe("sampled_out");
  expect(pairs).toHaveLength(3);
});

test("never runs against a snapshot that finished after the primary released the worktree", async () => {
  const ready = Promise.withResolvers<{ root: string; dispose: () => Promise<void> }>();
  const dispose = mock(() => Promise.resolve());
  const pairs: WriteShadowPairInput[] = [];
  const runner = new ShadowHeavyRunner({
    capture: (): Promise<ShadowSnapshot> => ready.promise,
    record: (pair): void => {
      pairs.push(pair);
    },
    log: quietLog,
  });
  const sandbox = mock(() => Promise.resolve(primary));
  expect(
    await runner.observe(cfg, request, Promise.resolve(primary), sandbox, (result) => result),
  ).toBe(primary);
  ready.resolve({ root: "/private", dispose });
  await runner.flush();
  expect(dispose).toHaveBeenCalledTimes(1);
  expect(sandbox).not.toHaveBeenCalled();
  expect(pairs[0]?.sandbox.deferReason).toBe("snapshot_not_ready");
});

test("missing storage warns at most once per interval and a later migration enables recording", () => {
  const db = new Database(":memory:");
  try {
    const warn = mock(quietLog.warn);
    let now = 0;
    const record = createShadowPairRecorder(
      () => db,
      { warn },
      () => now,
    );
    const side = { rc: null, outcome: "not_run", failureSet: [], resultCounts: {} } as const;
    const pair = {
      pairId: "d37",
      class: "lint",
      repo: "test-repo",
      tag: "gate",
      createdAt: new Date(now).toISOString(),
      testhost: side,
      sandbox: side,
    } as const;
    expect(() => {
      record(pair);
    }).not.toThrow();
    record(pair);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(db.query("SELECT * FROM sqlite_master WHERE name = 'shadow_pairs'").get()).toBeNull();
    now += 300_000;
    record(pair);
    expect(warn).toHaveBeenCalledTimes(2);
    ensureShadowPairsTable(db);
    record(pair);
    expect(readShadowPairs(db)).toHaveLength(1);
    expect(db.query("SELECT normalization_version FROM shadow_pairs").get()).toEqual({
      normalization_version: 1,
    });
  } finally {
    db.close();
  }
});
