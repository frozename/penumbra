import type { HeavyJobsConfig } from "@penumbra/config";
import type { WriteShadowPairInput } from "@penumbra/core/db/shadow-pairs";

import { expect, type Mock, mock, test, vi } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { createAgentchatWorkerRemoteHeavy } from "@src/worker/remote-heavy-wiring.js";
import { spawnSandboxed, type SpawnSandboxedResult } from "@src/worker/sandbox-spawn.js";
import { ShadowHeavyRunner } from "@src/worker/shadow-heavy.js";
import {
  captureShadowSnapshot,
  DEFAULT_SNAPSHOT_BUDGET,
  fingerprintShadowInputs,
  type ShadowFingerprint,
  type ShadowSnapshot,
  ShadowSnapshotError,
} from "@src/worker/shadow-snapshot.js";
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

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return await promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (error: unknown) => error,
  );
}

const emptyFingerprint = { source: "/live", entries: [], digest: "fake" };
function fingerprint(): ShadowFingerprint {
  return emptyFingerprint;
}

test("the private file snapshot keeps staged, unstaged and untracked inputs after the live tree changes", async () => {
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
      await fingerprintShadowInputs(root, signal, DEFAULT_SNAPSHOT_BUDGET),
      DEFAULT_SNAPSHOT_BUDGET,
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
      expect(await rejection(lstat(join(snapshot.root, ".git")))).toMatchObject({ code: "ENOENT" });
      expect(await rejection(git(snapshot.root, "remote", "get-url", "origin"))).toBeInstanceOf(
        Error,
      );
      expect(await git(root, "show", ":packages/a/tracked.ts")).toBe("staged");
      expect(await git(root, "remote", "get-url", "origin")).toBe(
        "https://example.net/test/repo.git",
      );
      expect(await Bun.file(join(snapshot.root, "ignored.txt")).exists()).toBe(false);
      expect(await Bun.file(join(snapshot.root, "packages/a/deleted.ts")).exists()).toBe(false);
    } finally {
      await snapshot.dispose();
    }
    await symlink(tracked, join(pkg, "unsafe.ts"));
    expect(
      await rejection(fingerprintShadowInputs(root, signal, DEFAULT_SNAPSHOT_BUDGET)),
    ).toMatchObject({
      reason: "unrepresentable_symlink",
      message: "shadow symlink leaves the snapshot",
    });
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test("reloading one worker toggles comparisons for the reconciler and terminal without changing primary verdicts", async () => {
  const root = await mkdtemp(join(tmpdir(), "d37-reload-test-"));
  const pairs: WriteShadowPairInput[] = [];
  const recorded = Promise.withResolvers<undefined>();
  const shadow = new ShadowHeavyRunner({
    fingerprint,
    available: (): boolean => true,
    capture: (): Promise<ShadowSnapshot> =>
      Promise.resolve({ root, dispose: () => Promise.resolve() }),
    record: (pair): void => {
      pairs.push(pair);
      if (pairs.length === 2) recorded.resolve(undefined);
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
    await recorded.promise;
    await shadow.close();
    expect(pairs).toHaveLength(2);
    for (const pair of pairs) {
      expect(pair).toMatchObject({
        repo: "my-repo",
        testhost: { outcome: "pass", resultCounts: { pass: 1 } },
        sandbox: { outcome: "not_run", deferReason: "defer:occupied" },
      });
    }
  } finally {
    await shadow.close();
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
    fingerprint,
    available: (): boolean => true,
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
      (sandboxCfg: ResolvedRemoteHeavyConfig, sandboxReq: RemoteHeavyRunRequest, leg: string) => {
        expect(sandboxCfg.sandboxCommand).toEqual(["cell"]);
        expect(sandboxCfg.command).toEqual(["testhost"]);
        expect(sandboxCfg.backend).toBe("shadow");
        expect(leg).toBe("shadow");
        expect(sandboxReq.tag).toBe(`${req.tag}:shadow`);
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
    const baseline = runner.runPrimaryWithShadow(
      { ...cfg, backend: "testhost" },
      request,
      runPrimary,
      runShadow,
      (result) => result,
    );
    const finished = runPrimary();
    const result = runner.runPrimaryWithShadow(
      cfg,
      request,
      () => finished,
      runShadow,
      (result) => result,
    );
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
    await runner.close();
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
    sandbox: { rc: null, outcome: "not_run", skipReason: "shutdown" },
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
  [
    {
      ran: true,
      exitCode: 0,
      timedOut: false,
      durationMs: 50,
      stdout: "1 pass",
      stderr: "",
      truncated: true,
    },
    { rc: null, outcome: "not_run", skipReason: "output_truncated", outputTruncated: true },
  ],
  [
    { ran: false, reason: "spawn_failed", durationMs: 12 },
    { rc: null, outcome: "not_run", skipReason: "spawn_failed" },
  ],
  [
    { ran: false, reason: "unexpected_exit:124", durationMs: 12 },
    { rc: null, outcome: "not_run", skipReason: "unexpected_exit" },
  ],
] as const)("records a complete pair for secondary evidence %#", async (sandbox, expected) => {
  const { runner, pairs, recorded } = fixture();
  const finished = Promise.withResolvers<RemoteHeavyRunResult>();
  await runner.runPrimaryWithShadow(
    cfg,
    request,
    () => finished.promise,
    () => {
      finished.resolve(primary);
      return Promise.resolve(sandbox);
    },
    (result) => result,
  );
  await recorded;
  expect(pairs[0]).toMatchObject({ sandbox: expected, testhost: { outcome: "fail" } });
});

test("absolute argv paths receive the dedicated unrepresentable reason before fingerprinting", async () => {
  const { runner, capture, pairs, recorded } = fixture();
  await runner.runPrimaryWithShadow(
    cfg,
    { ...request, argv: ["bun", "test", "/tmp/spec.test.ts"] },
    () => Promise.resolve(primary),
    () => Promise.resolve(primary),
    (result) => result,
  );
  await recorded;
  await runner.close();
  expect(capture).not.toHaveBeenCalled();
  expect(pairs[0]?.sandbox).toMatchObject({
    outcome: "not_run",
    skipReason: "unrepresentable_argv",
  });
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
  const started = runner.runPrimaryWithShadow(
    config,
    { ...request, tag: "first" },
    () => first.promise,
    sandbox,
    (result) => result,
  );
  await entered.promise;
  const timedOut = { ...primary, exitCode: 124, timedOut: true };
  await runner.runPrimaryWithShadow(
    config,
    { ...request, tag: "cap" },
    () => Promise.resolve(timedOut),
    sandbox,
    (result) => result,
  );
  await runner.runPrimaryWithShadow(
    { ...config, shadowRate: 0 },
    { ...request, tag: "sampled" },
    () => Promise.resolve(primary),
    sandbox,
    (result) => result,
  );
  await runner.runPrimaryWithShadow(
    { ...config, backend: "testhost" },
    request,
    () => Promise.resolve(primary),
    sandbox,
    (result) => result,
  );
  first.resolve(primary);
  second.resolve(primary);
  await started;
  await runner.close();
  expect(runner.skippedAtCapacity).toBe(1);
  expect(capture).toHaveBeenCalledTimes(1);
  expect(sandbox).toHaveBeenCalledTimes(1);
  expect(pairs.find((pair) => pair.tag === "cap")).toMatchObject({
    testhost: { outcome: "timeout", rc: 124 },
    sandbox: { outcome: "not_run", skipReason: "capacity" },
  });
  expect(pairs.find((pair) => pair.tag === "sampled")?.sandbox.skipReason).toBe("sampled_out");
  expect(pairs).toHaveLength(3);
});

test("never runs against a snapshot that finished after the primary released the worktree", async () => {
  const ready = Promise.withResolvers<{ root: string; dispose: () => Promise<void> }>();
  const dispose = mock(() => Promise.resolve());
  const pairs: WriteShadowPairInput[] = [];
  const recorded = Promise.withResolvers<undefined>();
  const runner = new ShadowHeavyRunner({
    fingerprint,
    available: (): boolean => true,
    capture: (): Promise<ShadowSnapshot> => ready.promise,
    record: (pair): void => {
      pairs.push(pair);
      recorded.resolve(undefined);
    },
    log: quietLog,
  });
  const sandbox = mock(() => Promise.resolve(primary));
  expect(
    await runner.runPrimaryWithShadow(
      cfg,
      request,
      () => Promise.resolve(primary),
      sandbox,
      (result) => result,
    ),
  ).toBe(primary);
  ready.resolve({ root: "/private", dispose });
  await recorded.promise;
  await runner.close();
  expect(dispose).toHaveBeenCalledTimes(1);
  expect(sandbox).not.toHaveBeenCalled();
  expect(pairs[0]?.sandbox.skipReason).toBe("snapshot_not_ready");
});

test("missing storage warns once, suppresses secondary work and enables after the next probe", async () => {
  const run = mock(() => Promise.resolve(primary));
  const record = mock(() => Promise.resolve());
  const warn = mock(quietLog.warn);
  let available = false;
  const wiring = createAgentchatWorkerRemoteHeavy(
    () => ({
      remote: {
        enabled: true,
        backend: "shadow",
        command: ["testhost"],
        sandbox_command: ["cell"],
      },
    }),
    {
      channel: { available: (): Promise<boolean> => Promise.resolve(available), record },
      log: { ...quietLog, warn },
    },
  );
  await wiring.refreshShadowStorage();
  await wiring.refreshShadowStorage();
  expect(
    await wiring.shadow.runPrimaryWithShadow(
      cfg,
      request,
      () => Promise.resolve(primary),
      run,
      (r) => r,
    ),
  ).toEqual(primary);
  expect(run).not.toHaveBeenCalled();
  expect(record).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledTimes(1);
  available = true;
  await wiring.refreshShadowStorage();
  expect(
    await wiring.shadow.runPrimaryWithShadow(
      { ...cfg, shadowRate: 0 },
      request,
      () => Promise.resolve(primary),
      run,
      (r) => r,
    ),
  ).toEqual(primary);
  await wiring.shadow.close();
  expect(record).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledTimes(1);
});

test("a changed fingerprint records input_changed instead of running cell", async () => {
  const pairs: WriteShadowPairInput[] = [];
  const recorded = Promise.withResolvers<undefined>();
  const runner = new ShadowHeavyRunner({
    capture: (): Promise<ShadowSnapshot> =>
      Promise.reject(new ShadowSnapshotError("input_changed")),
    fingerprint,
    available: (): boolean => true,
    record: (pair): void => {
      pairs.push(pair);
      recorded.resolve(undefined);
    },
    log: quietLog,
  });
  const sandbox = mock(() => Promise.resolve(primary));
  expect(
    await runner.runPrimaryWithShadow(
      cfg,
      request,
      () => Promise.resolve(primary),
      sandbox,
      (r) => r,
    ),
  ).toEqual(primary);
  await recorded.promise;
  await runner.close();
  expect(sandbox).not.toHaveBeenCalled();
  expect(pairs[0]?.sandbox).toMatchObject({ outcome: "not_run", skipReason: "input_changed" });
});

test("snapshots detect a new untracked file added after the pre-launch fingerprint", async () => {
  const root = await mkdtemp(join(tmpdir(), "d37-fingerprint-"));
  const signal = new AbortController().signal;
  try {
    await git(root, "init", "-q");
    await writeFile(join(root, "one"), "first");
    const before = await fingerprintShadowInputs(root, signal, DEFAULT_SNAPSHOT_BUDGET);
    await writeFile(join(root, "two"), "second");
    expect(
      await rejection(
        captureShadowSnapshot(
          { worktreeRoot: root, cwd: root },
          signal,
          before,
          DEFAULT_SNAPSHOT_BUDGET,
        ),
      ),
    ).toMatchObject({ reason: "input_changed" });
    expect(
      await rejection(
        fingerprintShadowInputs(root, signal, { ...DEFAULT_SNAPSHOT_BUDGET, files: 1 }),
      ),
    ).toMatchObject({ reason: "budget_files" });
    expect(
      await rejection(
        fingerprintShadowInputs(root, signal, { ...DEFAULT_SNAPSHOT_BUDGET, bytes: 1 }),
      ),
    ).toMatchObject({ reason: "budget_bytes" });

    await git(
      root,
      "update-index",
      "--add",
      "--cacheinfo",
      "160000,0123456789012345678901234567890123456789,vendor",
    );
    expect(
      await rejection(fingerprintShadowInputs(root, signal, DEFAULT_SNAPSHOT_BUDGET)),
    ).toMatchObject({ reason: "unrepresentable_gitlink" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unready preflight does not gate launch and cannot later admit the secondary", async () => {
  const pending = Promise.withResolvers<typeof emptyFingerprint>();
  const pairs: WriteShadowPairInput[] = [];
  const captured = mock(() =>
    Promise.resolve({ root: "/private", dispose: () => Promise.resolve() }),
  );
  const run = mock(() => Promise.resolve(primary));
  const runner = new ShadowHeavyRunner({
    fingerprint: (): Promise<ShadowFingerprint> => pending.promise,
    capture: captured,
    available: (): boolean => true,
    log: quietLog,
    record: (pair): void => {
      pairs.push(pair);
    },
  });
  const launch = mock(() => Promise.resolve(primary));
  const comparison = runner.runPrimaryWithShadow(
    cfg,
    { ...request, repo: "" },
    launch,
    run,
    (r) => r,
  );
  expect(launch).toHaveBeenCalledTimes(1);
  expect(await comparison).toBe(primary);
  pending.resolve(emptyFingerprint);
  await runner.close();
  expect(run).not.toHaveBeenCalled();
  expect(captured).not.toHaveBeenCalled();
  expect(pairs[0]).toMatchObject({
    repo: "unassigned",
    sandbox: { skipReason: "budget_preflight" },
  });
});

test("close drains a blocked write and does not start new shadow work", async () => {
  const entered = Promise.withResolvers<undefined>();
  const write = Promise.withResolvers<undefined>();
  const record = mock(() => {
    entered.resolve(undefined);
    return write.promise;
  });
  const runner = new ShadowHeavyRunner({
    available: (): boolean => true,
    fingerprint,
    log: quietLog,
    record,
  });
  const launch = mock(() => Promise.resolve(primary));
  const cell = mock(() => Promise.resolve(primary));
  const sampledOut = { ...cfg, shadowRate: 0 };
  await runner.runPrimaryWithShadow(sampledOut, request, launch, cell, (r) => r);
  await entered.promise;
  let closed = false;
  const closing = runner.close().then((): void => {
    closed = true;
  });
  await runner.runPrimaryWithShadow(cfg, request, launch, cell, (r) => r);
  expect(closed).toBe(false);
  expect(launch).toHaveBeenCalledTimes(2);
  expect(cell).not.toHaveBeenCalled();
  expect(record).toHaveBeenCalledTimes(1);
  write.resolve(undefined);
  await closing;
  expect(closed).toBe(true);
});

test("the shadow terminal uses the same output cap and audits the cell without changing mode", async () => {
  const root = await mkdtemp(join(tmpdir(), "d37-output-"));
  const pair = Promise.withResolvers<WriteShadowPairInput>();
  const log = { info: mock(quietLog.info), warn: mock(quietLog.warn) };
  const shadow = new ShadowHeavyRunner({
    fingerprint,
    available: (): boolean => true,
    capture: (): Promise<ShadowSnapshot> =>
      Promise.resolve({ root, dispose: () => Promise.resolve() }),
    log,
    record: pair.resolve,
  });
  try {
    const host = join(root, "host");
    const cell = join(root, "cell");
    await writeFile(host, "#!/bin/sh\nsleep 0.1\nexit 0\n", { mode: 0o700 });
    await writeFile(
      cell,
      "#!/bin/sh\ni=0; while [ \"$i\" -lt 100 ]; do printf '你好'; i=$((i+1)); done\n",
      { mode: 0o700 },
    );
    const remoteHeavy = (): ResolvedRemoteHeavyConfig => ({
      ...cfg,
      command: [host],
      sandboxCommand: [cell],
    });
    const launch = await spawnSandboxed({
      argv: ["bun", "test"],
      cwd: root,
      worktreeRoot: root,
      timeoutMs: 2000,
      outputMaxBytes: 17,
      path: dirname(process.execPath) + ":/bin:/usr/bin",
      remoteHeavy,
      remoteShadow: shadow,
      remoteLog: log,
      remoteTag: "cap-check",
    });
    expect(launch).toMatchObject({ exitCode: 0, executor: "testhost", truncated: false });
    expect(await pair.promise).toMatchObject({
      tag: "cap-check",
      sandbox: {
        outcome: "not_run",
        rc: null,
        outputTruncated: true,
        skipReason: "output_truncated",
      },
    });
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        tag: "cap-check:shadow",
        backend: "shadow",
        output_truncated: true,
      }),
      "remote heavy execution (mode=shadow, executor=cell)",
    );
  } finally {
    await shadow.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("terminal preparation waits briefly for a real input fingerprint", async () => {
  const root = await mkdtemp(join(tmpdir(), "d37-real-fingerprint-"));
  const pair = Promise.withResolvers<WriteShadowPairInput>();
  const shadow = new ShadowHeavyRunner({
    available: (): boolean => true,
    record: pair.resolve,
    log: quietLog,
  });
  try {
    await git(root, "init", "-q");
    await writeFile(join(root, "input.ts"), "export const value = 1;\n");
    const host = join(root, "host");
    const cell = join(root, "cell");
    await writeFile(host, "#!/bin/sh\nsleep 0.2\nprintf '1 pass\\n'\n", { mode: 0o700 });
    await writeFile(cell, "#!/bin/sh\nprintf '1 pass\\n'\n", { mode: 0o700 });
    const launch = await spawnSandboxed({
      argv: ["bun", "test"],
      cwd: root,
      worktreeRoot: root,
      timeoutMs: 2000,
      outputMaxBytes: 1024,
      path: dirname(process.execPath) + ":/bin:/usr/bin",
      remoteHeavy: () => ({ ...cfg, command: [host], sandboxCommand: [cell] }),
      remoteShadow: shadow,
      remoteTag: "real-fingerprint",
    });
    expect(launch).toMatchObject({ exitCode: 0, executor: "testhost" });
    expect(await pair.promise).toMatchObject({
      tag: "real-fingerprint",
      testhost: { outcome: "pass" },
      sandbox: { outcome: "pass" },
    });
  } finally {
    await shadow.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a regular input replaced by a FIFO is rejected instead of wedging snapshot copy", async () => {
  const root = await mkdtemp(join(tmpdir(), "d37-fifo-"));
  const signal = AbortSignal.timeout(2000);
  try {
    await git(root, "init", "-q");
    const file = join(root, "input");
    await writeFile(file, "regular");
    await git(root, "add", "input");
    const before = await fingerprintShadowInputs(root, signal, DEFAULT_SNAPSHOT_BUDGET);
    await rm(file);
    const mkfifo = Bun.spawn(["mkfifo", file], { stdin: "ignore", stderr: "inherit" });
    expect(await mkfifo.exited).toBe(0);
    expect(
      await rejection(
        captureShadowSnapshot(
          { worktreeRoot: root, cwd: root },
          signal,
          before,
          DEFAULT_SNAPSHOT_BUDGET,
        ),
      ),
    ).toMatchObject({ reason: "input_changed" });
    expect(
      await rejection(fingerprintShadowInputs(root, signal, DEFAULT_SNAPSHOT_BUDGET)),
    ).toMatchObject({ reason: "unrepresentable_file_kind" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a snapshot deadline records budget_time while leaving the primary running", async () => {
  const pair = Promise.withResolvers<WriteShadowPairInput>();
  const primaryResult = Promise.withResolvers<typeof primary>();
  const shadow = new ShadowHeavyRunner({
    fingerprint,
    available: (): boolean => true,
    capture: (_req, signal): Promise<ShadowSnapshot> =>
      new Promise((_, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            reject(new Error("snapshot deadline expired"));
            primaryResult.resolve(primary);
          },
          { once: true },
        );
      }),
    record: pair.resolve,
    log: quietLog,
  });
  const launch = mock(() => primaryResult.promise);
  const cell = mock(() => Promise.resolve(primary));
  const result = shadow.runPrimaryWithShadow(
    { ...cfg, shadowSnapshotBudget: { timeMs: 10 } },
    request,
    launch,
    cell,
    (r) => r,
  );
  expect(launch).toHaveBeenCalledTimes(1);
  expect(result).toBe(primaryResult.promise);
  expect(await result).toBe(primary);
  expect(await pair.promise).toMatchObject({ sandbox: { skipReason: "budget_time" } });
  expect(cell).not.toHaveBeenCalled();
  await shadow.close();
});
