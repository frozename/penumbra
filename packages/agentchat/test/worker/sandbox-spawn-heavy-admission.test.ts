import type { HeavyJobGate, HeavyJobGateEntry } from "@penumbra/core";

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import * as sb from "@src/worker/sandbox-spawn.js";
import type { ResolvedRemoteHeavyConfig } from "@src/worker/testhost-executor.js";

const cwd = mkdtempSync(join(tmpdir(), "sandbox-heavy-admission-"));

afterAll(() => {
  rmSync(cwd, { recursive: true, force: true });
});

// classifyHeavyCommand does not exist at this base — read it off the module
// namespace so the RED failure is the typeof assertion below, not a
// missing-export link error.
const classify = (sb as Record<string, unknown>).classifyHeavyCommand as
  | ((argv: readonly string[]) => string | null)
  | undefined;

interface GateCalls {
  enterLabels: string[];
  order: string[];
  releases: number;
}

function gateCalls(): GateCalls {
  return { enterLabels: [], order: [], releases: 0 };
}

function spawnOpts(opts: {
  argv: string[];
  signal?: AbortSignal;
  heavyJobGate?: HeavyJobGate;
  worktreeRoot?: string;
  remoteHeavy?: () => ResolvedRemoteHeavyConfig | null;
  remoteTag?: string;
  path?: string;
  envOverride?: Record<string, string>;
  timeoutMs?: number;
  cwd?: string;
}): sb.SpawnSandboxedOpts & { heavyJobGate?: unknown } {
  return { cwd, timeoutMs: 10_000, outputMaxBytes: 1_048_576, ...opts };
}

function writeExecutable(path: string, body: string): string {
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
}

function makeBinDir(name: string, bunBody = "echo local-bun\nexit 7"): string {
  const dir = join(cwd, name);
  mkdirSync(dir, { recursive: true });
  writeExecutable(join(dir, "bun"), bunBody);
  return `${dir}${delimiter}/usr/bin${delimiter}/bin`;
}

function makeRemoteConfig(client: string): ResolvedRemoteHeavyConfig {
  return {
    backend: "testhost",
    command: [client],
    terminals: true,
    reconciler: true,
    deadlineSlackMs: 100,
  };
}

async function expectProcessDead(pid: number, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await Bun.sleep(20);
  }
  throw new Error(`process ${String(pid)} is still alive`);
}

function admittedGate(calls: GateCalls): HeavyJobGate {
  return {
    enter: (label: string): ReturnType<HeavyJobGate["enter"]> => {
      calls.enterLabels.push(label);
      calls.order.push(`enter:${label}`);
      return Promise.resolve({
        ok: true,
        admission: { admitted: true, availableGiB: 30, waitedMs: 0 },
        release: (): Promise<void> => {
          calls.releases++;
          calls.order.push("release");
          return Promise.resolve();
        },
      });
    },
  };
}

describe("classifyHeavyCommand", () => {
  test.each([
    [["eslint", "."], "lint"],
    [["npx", "eslint", "src"], "lint"],
    [["bun", "x", "tsc", "--noEmit", "-p", "packages/core"], "typecheck"],
    [["tsc", "-b"], "typecheck"],
    [["bun", "test", "packages/core"], "test"],
    [["bun", "run", "lint:strict"], "lint"],
    [["npm", "run", "typecheck"], "typecheck"],
    [["bun", "tsc", "-b"], "typecheck"],
    [["npm", "tsc", "--noEmit"], "typecheck"],
    [["bun", "eslint", "."], "lint"],
    [["npm", "eslint", "."], "lint"],
    [["bun", "vitest", "run"], "test"],
    [["npm", "vitest", "run"], "test"],
    [["bun", "jest"], "test"],
    [["npm", "jest"], "test"],
    [["bun", "vue-tsc", "--noEmit"], "typecheck"],
    [["npm", "vue-tsc", "--noEmit"], "typecheck"],
    [["pnpm", "test"], "test"],
    [["bun", "run", "build"], "build"],
    [["bash", "-c", "cd pkg && bun test"], "test"],
    [["bash", "-lc", "FOO=1 timeout 600 eslint --max-warnings=0 ."], "lint"],
    [["sh", "-c", "git status; tsc --noEmit"], "typecheck"],
    [["nohup", "bun", "test", "x"], "test"],
    [["setsid", "tsc", "--noEmit"], "typecheck"],
    [["bash", "-c", "nohup bun test > /tmp/t.log 2>&1 &"], "test"],
    [["bash", "-c", "bun run lint>/tmp/l.log"], "lint"],
    [["bash", "-c", "sleep 1 & bun test"], "test"],
    [["bash", "-c", "echo a && bun test &> /tmp/x"], "test"],
  ])("argv %j -> %s", (argv, expected) => {
    expect(typeof classify).toBe("function");
    if (typeof classify !== "function") return;
    expect(classify(argv)).toBe(expected);
  });

  test.each([
    [["git", "status"]],
    [["ls", "-la"]],
    [["bun", "--version"]],
    [["tsc", "--version"]],
    [["eslint", "--help"]],
    [["bun", "run", "dev"]],
    [["bash", "-c", "echo test && cat lint.txt"]],
    [["bash", "-c", "git status & echo ok"]],
    [["rg", "eslint"]],
    [[]],
  ])("argv %j -> null", (argv) => {
    expect(typeof classify).toBe("function");
    if (typeof classify !== "function") return;
    expect(classify(argv)).toBeNull();
  });
});

describe("spawnSandboxed heavy-job admission", () => {
  test("a denied gate runs nothing and reports a resource kill", async () => {
    const calls = gateCalls();
    const gate: HeavyJobGate = {
      enter: (label: string): ReturnType<HeavyJobGate["enter"]> => {
        calls.enterLabels.push(label);
        calls.order.push(`enter:${label}`);
        return Promise.resolve({
          ok: false,
          reason: "host memory admission timeout: MemAvailable 4.0 GiB < 20 GiB after 900s",
        });
      },
    };
    const marker = join(cwd, "ran");
    const result = await sb.spawnSandboxed(
      spawnOpts({ argv: ["bash", "-c", `touch "${marker}"; eslint .`], heavyJobGate: gate }),
    );

    expect(calls.enterLabels).toEqual(["terminal-lint"]);
    expect(existsSync(marker)).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.signal).toBeNull();
    expect(result.killReason).toBe("resource");
    expect(result.output).toContain("host memory admission timeout");
    expect(calls.releases).toBe(0);
  });

  test("an admitted gate is held across the run and released exactly once", async () => {
    const calls = gateCalls();
    const gate: HeavyJobGate = {
      enter: (label: string): ReturnType<HeavyJobGate["enter"]> => {
        calls.enterLabels.push(label);
        calls.order.push(`enter:${label}`);
        return Promise.resolve({
          ok: true,
          admission: { admitted: true, availableGiB: 30, waitedMs: 0 },
          release: (): Promise<void> => {
            calls.releases++;
            calls.order.push("release");
            return Promise.resolve();
          },
        });
      },
    };
    const done = sb.spawnSandboxed(
      spawnOpts({
        argv: ["bash", "-c", "echo hi; tsc -p nope >/dev/null 2>&1; exit 0"],
        heavyJobGate: gate,
      }),
    );
    const result = await done;

    // release pushes into order inside the spawn's cleanup, so done resolving
    // means it ran after the process exited.
    expect(calls.order).toEqual(["enter:terminal-typecheck", "release"]);
    expect(calls.releases).toBe(1);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("hi");
  });

  test("aborting while the gate waits reports cancelled, not resource", async () => {
    const calls = gateCalls();
    let receivedSignal: AbortSignal | undefined;
    const gate: HeavyJobGate = {
      enter: (label: string, signal?: AbortSignal): Promise<HeavyJobGateEntry> => {
        calls.enterLabels.push(label);
        calls.order.push(`enter:${label}`);
        receivedSignal = signal;
        return new Promise<HeavyJobGateEntry>((resolve) => {
          signal?.addEventListener(
            "abort",
            () => {
              resolve({ ok: false, reason: "heavy-job lock /x not acquired within 0s" });
            },
            { once: true },
          );
        });
      },
    };
    const controller = new AbortController();
    const marker = join(cwd, "ran2");
    const done = sb.spawnSandboxed(
      spawnOpts({
        argv: ["bash", "-c", `touch "${marker}"; bun test`],
        signal: controller.signal,
        heavyJobGate: gate,
      }),
    );
    const abortTimer = setTimeout(() => {
      controller.abort();
    }, 20);
    const result = await done;
    clearTimeout(abortTimer);

    expect(calls.enterLabels).toEqual(["terminal-test"]);
    expect(receivedSignal).toBe(controller.signal);
    expect(result.killReason).toBe("cancelled");
    expect(existsSync(marker)).toBe(false);
  });

  test("a gate is never consulted for argv that is not heavy", async () => {
    const calls = gateCalls();
    const gate: HeavyJobGate = {
      enter: (label: string): ReturnType<HeavyJobGate["enter"]> => {
        calls.enterLabels.push(label);
        return Promise.resolve({ ok: false, reason: "unreachable" });
      },
    };
    const result = await sb.spawnSandboxed(
      spawnOpts({ argv: ["bash", "-c", "echo ok"], heavyJobGate: gate }),
    );

    expect(calls.enterLabels).toEqual([]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("ok");
  });

  test("without a gate a heavy argv runs ungated", async () => {
    const result = await sb.spawnSandboxed(
      spawnOpts({ argv: ["bash", "-c", "eslint --version >/dev/null 2>&1; echo fine"] }),
    );

    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("fine");
  });
});

describe("analyzeHeavyCommand", () => {
  test.each([
    [["nohup", "bun", "test", "x"], { jobClass: "test", background: true, newSession: false }],
    [["setsid", "tsc", "--noEmit"], { jobClass: "typecheck", background: true, newSession: true }],
    [
      ["bash", "-c", "nohup bun test > /tmp/t.log 2>&1 &"],
      { jobClass: "test", background: true, newSession: false },
    ],
    [
      ["bash", "-c", "bun test > /tmp/t.log 2>&1"],
      { jobClass: "test", background: false, newSession: false },
    ],
    [
      ["bash", "-c", "sleep 1 & bun test"],
      { jobClass: "test", background: false, newSession: false },
    ],
    [["bash", "-c", "bun test &"], { jobClass: "test", background: true, newSession: false }],
  ] as const)("argv %j analyzes wrapper and background state", (argv, expected) => {
    expect(sb.analyzeHeavyCommand(argv)).toEqual(expected);
  });

  test("returns null for a non-heavy command", () => {
    expect(sb.analyzeHeavyCommand(["bash", "-c", "git status & echo ok"])).toBeNull();
  });
});

describe("spawnSandboxed remote heavy execution", () => {
  test("an eligible check runs through testhost without entering the local gate", async () => {
    const record = join(cwd, "remote-success-args.txt");
    const client = writeExecutable(
      join(cwd, "fake-testhost-success"),
      `printf '%s\\n' "$@" > "${record}"\necho remote-out\necho remote-err >&2\nexit 1`,
    );
    const calls = gateCalls();
    const result = await sb.spawnSandboxed(
      spawnOpts({
        argv: ["bun", "test", "x"],
        heavyJobGate: admittedGate(calls),
        worktreeRoot: cwd,
        remoteHeavy: () => makeRemoteConfig(client),
        remoteTag: "penumbra:terminal:h-remote",
        path: makeBinDir("bin-remote-success"),
      }),
    );

    expect(calls.enterLabels).toEqual([]);
    expect(result.executor).toBe("testhost");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("remote-out");
    expect(result.output).toContain("remote-err");
    expect(result.argv[0]).toBe(client);
    const recorded = readFileSync(record, "utf8").trim().split("\n");
    expect(recorded.slice(-3)).toEqual(["bun", "test", "x"]);
    expect(recorded).toContain("penumbra:terminal:h-remote");
  });

  test("a llamactl backend remote run is labelled executor cell", async () => {
    // Kills mutation: "label every remote backend testhost".
    const client = writeExecutable(join(cwd, "fake-cell-success"), "echo cell-out\nexit 0");
    const result = await sb.spawnSandboxed(
      spawnOpts({
        argv: ["bun", "test", "x"],
        worktreeRoot: cwd,
        remoteHeavy: () => ({ ...makeRemoteConfig(client), backend: "llamactl" }),
        path: makeBinDir("bin-remote-cell"),
      }),
    );

    expect(result.executor).toBe("cell");
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("cell-out");
  });

  test("a shadow backend remote run keeps the testhost executor label", async () => {
    // Kills mutation: "label the shadow backend cell".
    const client = writeExecutable(join(cwd, "fake-shadow-success"), "echo shadow-out\nexit 0");
    const result = await sb.spawnSandboxed(
      spawnOpts({
        argv: ["bun", "test", "x"],
        worktreeRoot: cwd,
        remoteHeavy: () => ({ ...makeRemoteConfig(client), backend: "shadow" }),
        path: makeBinDir("bin-remote-shadow"),
      }),
    );

    expect(result.executor).toBe("testhost");
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("shadow-out");
  });

  test("a cell backend DEFER falls back labelled local", async () => {
    // Kills mutation: "keep the remote executor label after a local fallback".
    const client = writeExecutable(
      join(cwd, "fake-cell-defer"),
      "echo 'llamactl sandbox: DEFER saturated' >&2\nexit 75",
    );
    const calls = gateCalls();
    const result = await sb.spawnSandboxed(
      spawnOpts({
        argv: ["bun", "test", "x"],
        heavyJobGate: admittedGate(calls),
        worktreeRoot: cwd,
        remoteHeavy: () => ({ ...makeRemoteConfig(client), backend: "llamactl" }),
        remoteTag: "penumbra:terminal:h-cell-defer",
        path: makeBinDir("bin-remote-cell-defer"),
      }),
    );

    expect(calls.enterLabels).toEqual(["terminal-test"]);
    expect(result.executor).toBe("local");
    expect(result.executorFallbackReason).toBe("defer:saturated");
    expect(result.output).toContain("local-bun");
  });

  test("a DEFER falls back to the unchanged gated local path without remote output", async () => {
    const client = writeExecutable(
      join(cwd, "fake-testhost-defer"),
      "echo 'testhost-run: DEFER saturated' >&2\nexit 75",
    );
    const calls = gateCalls();
    const result = await sb.spawnSandboxed(
      spawnOpts({
        argv: ["bun", "test", "x"],
        heavyJobGate: admittedGate(calls),
        worktreeRoot: cwd,
        remoteHeavy: () => makeRemoteConfig(client),
        remoteTag: "penumbra:terminal:h-defer",
        path: makeBinDir("bin-remote-defer"),
      }),
    );

    expect(calls.enterLabels).toEqual(["terminal-test"]);
    expect(calls.releases).toBe(1);
    expect(result.executor).toBe("local");
    expect(result.executorFallbackReason).toBe("defer:saturated");
    expect(result.exitCode).toBe(7);
    expect(result.output).toContain("local-bun");
    expect(result.output).not.toContain("DEFER");
  });

  test("a remote testhost timeout is final and maps to killReason timeout", async () => {
    const client = writeExecutable(
      join(cwd, "fake-testhost-timeout"),
      "echo 'testhost-exec: test timed out after 300s' >&2\nexit 124",
    );
    const calls = gateCalls();
    const result = await sb.spawnSandboxed(
      spawnOpts({
        argv: ["bun", "test", "x"],
        heavyJobGate: admittedGate(calls),
        worktreeRoot: cwd,
        remoteHeavy: () => makeRemoteConfig(client),
        path: makeBinDir("bin-remote-timeout"),
      }),
    );

    expect(calls.enterLabels).toEqual([]);
    expect(result.executor).toBe("testhost");
    expect(result.exitCode).toBe(124);
    expect(result.killReason).toBe("timeout");
  });

  test("forwarded envOverride values reach the remote client environment", async () => {
    const envRecord = join(cwd, "remote-forwarded-env.txt");
    const client = writeExecutable(
      join(cwd, "fake-testhost-env"),
      `printf 'CI=%s\\nTZ=%s\\n' "$CI" "$TZ" > "${envRecord}"\nexit 0`,
    );
    const previousCI = process.env.CI;
    const previousTZ = process.env.TZ;
    process.env.CI = "worker-ci";
    process.env.TZ = "worker-tz";
    try {
      const result = await sb.spawnSandboxed(
        spawnOpts({
          argv: ["bun", "test", "x"],
          worktreeRoot: cwd,
          remoteHeavy: () => makeRemoteConfig(client),
          path: makeBinDir("bin-remote-env"),
          envOverride: { CI: "override-ci", TZ: "UTC" },
        }),
      );
      expect(result.executor).toBe("testhost");
    } finally {
      if (previousCI === undefined) Reflect.deleteProperty(process.env, "CI");
      else process.env.CI = previousCI;
      if (previousTZ === undefined) Reflect.deleteProperty(process.env, "TZ");
      else process.env.TZ = previousTZ;
    }
    expect(readFileSync(envRecord, "utf8")).toBe("CI=override-ci\nTZ=UTC\n");
  });

  test("an undocumented remote exit falls back locally instead of becoming a check result", async () => {
    const client = writeExecutable(join(cwd, "fake-testhost-exit3"), "exit 3");
    const calls = gateCalls();
    const result = await sb.spawnSandboxed(
      spawnOpts({
        argv: ["bun", "test", "x"],
        heavyJobGate: admittedGate(calls),
        worktreeRoot: cwd,
        remoteHeavy: () => makeRemoteConfig(client),
        path: makeBinDir("bin-remote-exit3"),
      }),
    );

    expect(calls.enterLabels).toEqual(["terminal-test"]);
    expect(result.executor).toBe("local");
    expect(result.executorFallbackReason).toBe("unexpected_exit:3");
    expect(result.exitCode).toBe(7);
    expect(result.output).toContain("local-bun");
  });

  test("a missing python client script falls back locally instead of failing the check", async () => {
    const missingScript = join(cwd, "missing-testhost-run");
    const remoteConfig = {
      ...makeRemoteConfig("unused"),
      command: ["/usr/bin/python3", "-I", missingScript],
    };
    const calls = gateCalls();
    const result = await sb.spawnSandboxed(
      spawnOpts({
        argv: ["bun", "x", "tsc", "--noEmit"],
        heavyJobGate: admittedGate(calls),
        worktreeRoot: cwd,
        remoteHeavy: () => remoteConfig,
        path: makeBinDir("bin-remote-missing-script"),
      }),
    );

    expect(calls.enterLabels).toEqual(["terminal-typecheck"]);
    expect(result.executor).toBe("local");
    expect(result.executorFallbackReason).toBe("spawn_failed");
    expect(result.exitCode).toBe(7);
    expect(result.output).toContain("local-bun");
  });

  test("a macOS Python startup denial falls back instead of counting as a typecheck exit 2", async () => {
    const client = writeExecutable(
      join(cwd, "fake-testhost-tcc-denied"),
      "echo \"/usr/bin/python3: can't open file '/protected/testhost-run': [Errno 1] Operation not permitted\" >&2\nexit 2",
    );
    const calls = gateCalls();
    const result = await sb.spawnSandboxed(
      spawnOpts({
        argv: ["bun", "x", "tsc", "--noEmit"],
        heavyJobGate: admittedGate(calls),
        worktreeRoot: cwd,
        remoteHeavy: () => makeRemoteConfig(client),
        path: makeBinDir("bin-remote-tcc-denied"),
      }),
    );

    expect(calls.enterLabels).toEqual(["terminal-typecheck"]);
    expect(result.executor).toBe("local");
    expect(result.executorFallbackReason).toBe("spawn_failed");
    expect(result.exitCode).toBe(7);
    expect(result.output).toContain("local-bun");
  });

  test("a traceback printed by the remote check remains a testhost check result", async () => {
    const client = writeExecutable(
      join(cwd, "fake-testhost-remote-traceback"),
      "printf '%s\\n' 'Traceback (most recent call last):' '  File \"/remote/tests/test_check.py\", line 9, in test_check' '    assert False' 'AssertionError' >&2\nexit 2",
    );
    const calls = gateCalls();
    const result = await sb.spawnSandboxed(
      spawnOpts({
        argv: ["bun", "x", "tsc", "--noEmit"],
        heavyJobGate: admittedGate(calls),
        worktreeRoot: cwd,
        remoteHeavy: () => makeRemoteConfig(client),
        path: makeBinDir("bin-remote-check-traceback"),
      }),
    );

    expect(calls.enterLabels).toEqual([]);
    expect(result.executor).toBe("testhost");
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain('File "/remote/tests/test_check.py"');
  });

  test.skipIf(process.platform === "win32")(
    "the remote deadline SIGKILLs a pipe-holding grandchild after the client leader exits",
    async () => {
      const pidFile = join(cwd, "remote-pipe-grandchild.pid");
      const client = writeExecutable(
        join(cwd, "fake-testhost-pipe-grandchild"),
        `(sh -c 'trap "" TERM; echo $$ > "${pidFile}"; while :; do sleep 5; done') &\nwhile [ ! -s "${pidFile}" ]; do sleep 0.01; done\nexit 0`,
      );
      const calls = gateCalls();
      const startedAt = Date.now();
      const result = await sb.spawnSandboxed(
        spawnOpts({
          argv: ["bun", "test", "x"],
          heavyJobGate: admittedGate(calls),
          worktreeRoot: cwd,
          remoteHeavy: () => ({ ...makeRemoteConfig(client), deadlineSlackMs: 50 }),
          path: makeBinDir("bin-remote-pipe-grandchild"),
          timeoutMs: 400,
        }),
      );

      expect(calls.enterLabels).toEqual([]);
      expect(result.executor).toBe("testhost");
      expect(result.exitCode).toBe(124);
      expect(result.killReason).toBe("timeout");
      expect(result.durationMs).toBeLessThan(1800);
      const childPid = Number(readFileSync(pidFile, "utf8").trim());
      await expectProcessDead(childPid);
      expect(Date.now() - startedAt).toBeLessThan(1800);
    },
    4000,
  );

  test.skipIf(process.platform === "win32")(
    "aborting after the remote client leader exits still kills a pipe-holding grandchild",
    async () => {
      const pidFile = join(cwd, "remote-pipe-abort-grandchild.pid");
      const client = writeExecutable(
        join(cwd, "fake-testhost-pipe-abort-grandchild"),
        `(sh -c 'trap "" TERM; echo $$ > "${pidFile}"; while :; do sleep 5; done') &\nwhile [ ! -s "${pidFile}" ]; do sleep 0.01; done\nexit 0`,
      );
      const controller = new AbortController();
      const calls = gateCalls();
      const done = sb.spawnSandboxed(
        spawnOpts({
          argv: ["bun", "test", "x"],
          heavyJobGate: admittedGate(calls),
          worktreeRoot: cwd,
          remoteHeavy: () => makeRemoteConfig(client),
          path: makeBinDir("bin-remote-pipe-abort-grandchild"),
          timeoutMs: 10_000,
          signal: controller.signal,
        }),
      );
      const waitDeadline = Date.now() + 1500;
      while (!existsSync(pidFile) && Date.now() < waitDeadline) await Bun.sleep(20);
      if (!existsSync(pidFile)) throw new Error("pipe-holding grandchild did not start");
      await Bun.sleep(100);
      controller.abort();
      const result = await done;

      expect(result.executor).toBe("testhost");
      expect(result.exitCode).toBe(130);
      expect(result.killReason).toBe("cancelled");
      expect(result.durationMs).toBeLessThan(1800);
      const childPid = Number(readFileSync(pidFile, "utf8").trim());
      await expectProcessDead(childPid);
    },
    4000,
  );

  test.skipIf(process.platform === "win32")(
    "an externally killed remote client falls back locally",
    async () => {
      const pidFile = join(cwd, "signaled-testhost.pid");
      const client = writeExecutable(
        join(cwd, "fake-testhost-signaled"),
        `echo $$ > "${pidFile}"\nsleep 10`,
      );
      const calls = gateCalls();
      const done = sb.spawnSandboxed(
        spawnOpts({
          argv: ["bun", "test", "x"],
          heavyJobGate: admittedGate(calls),
          worktreeRoot: cwd,
          remoteHeavy: () => makeRemoteConfig(client),
          path: makeBinDir("bin-remote-signaled"),
        }),
      );
      const deadline = Date.now() + 1000;
      while (!existsSync(pidFile) && Date.now() < deadline) await Bun.sleep(20);
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      process.kill(-pid, "SIGKILL");
      const result = await done;

      expect(calls.enterLabels).toEqual(["terminal-test"]);
      expect(result.executor).toBe("local");
      expect(result.executorFallbackReason).toBe("client_signaled");
      expect(result.exitCode).toBe(7);
      expect(result.output).toContain("local-bun");
    },
  );

  test("remote is not attempted when disabled, ineligible, unsafe, or missing bun", async () => {
    const marker = join(cwd, "remote-should-not-run");
    const client = writeExecutable(
      join(cwd, "fake-testhost-ineligible"),
      `touch "${marker}"\nexit 0`,
    );
    const outside = mkdtempSync(join(tmpdir(), "sandbox-outside-worktree-"));
    const pathWithBun = makeBinDir("bin-ineligible");
    const cases: {
      name: string;
      argv: string[];
      remoteHeavy?: () => ResolvedRemoteHeavyConfig | null;
      cwd?: string;
      path?: string;
      envOverride?: Record<string, string>;
    }[] = [
      { name: "null getter", argv: ["bun", "test", "x"], remoteHeavy: () => null },
      {
        name: "terminals false",
        argv: ["bun", "test", "x"],
        remoteHeavy: () => ({ ...makeRemoteConfig(client), terminals: false }),
      },
      {
        name: "build class",
        argv: ["bun", "run", "build"],
        remoteHeavy: () => makeRemoteConfig(client),
      },
      {
        name: "backgrounded",
        argv: ["bash", "-c", "nohup bun test x >/dev/null 2>&1 &"],
        remoteHeavy: () => makeRemoteConfig(client),
      },
      {
        name: "cwd outside worktree",
        argv: ["bun", "test", "x"],
        remoteHeavy: () => makeRemoteConfig(client),
        cwd: outside,
      },
      {
        name: "non-forwarded env override",
        argv: ["bun", "test", "x"],
        remoteHeavy: () => makeRemoteConfig(client),
        envOverride: { EXTRA_UNFORWARDED: "1" },
      },
      {
        name: "no bun on path",
        argv: ["bun", "test", "x"],
        remoteHeavy: () => makeRemoteConfig(client),
        path: `/usr/bin${delimiter}/bin`,
      },
    ];

    try {
      for (const item of cases) {
        const calls = gateCalls();
        await sb.spawnSandboxed(
          spawnOpts({
            argv: item.argv,
            heavyJobGate: admittedGate(calls),
            worktreeRoot: cwd,
            remoteHeavy: item.remoteHeavy,
            path: item.path ?? pathWithBun,
            cwd: item.cwd,
            envOverride: item.envOverride,
          }),
        );
        expect(calls.enterLabels.length, item.name).toBe(1);
      }
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("a pure-local run with remote disabled is labelled local remote_disabled", async () => {
    // Kills mutation: "leave executor unset on the pure-local path".
    const result = await sb.spawnSandboxed(
      spawnOpts({ argv: ["bun", "test", "x"], path: makeBinDir("bin-local-disabled") }),
    );

    expect(result.executor).toBe("local");
    expect(result.executorFallbackReason).toBe("remote_disabled");
  });

  test("a non-heavy command with remote enabled is labelled local not_heavy", async () => {
    const result = await sb.spawnSandboxed(
      spawnOpts({
        argv: ["echo", "hi"],
        remoteHeavy: () => makeRemoteConfig(join(cwd, "never-invoked-client")),
        path: makeBinDir("bin-local-not-heavy"),
      }),
    );

    expect(result.executor).toBe("local");
    expect(result.executorFallbackReason).toBe("not_heavy");
  });

  test("an aborted remote attempt with no verdict is labelled local cancelled", async () => {
    // Kills mutation: "leave executor unset when an abort discards the remote attempt".
    // The missing remote client ends the attempt without a verdict (exit 127) and no
    // process is spawned, so the pre-aborted signal deterministically reaches the
    // abort branch instead of engaging termination.
    const controller = new AbortController();
    controller.abort();
    const result = await sb.spawnSandboxed(
      spawnOpts({
        argv: ["bun", "test", "x"],
        signal: controller.signal,
        worktreeRoot: cwd,
        remoteHeavy: () => makeRemoteConfig(join(cwd, "missing-client-xyz")),
        path: makeBinDir("bin-remote-aborted"),
      }),
    );

    expect(result.exitCode).toBe(127);
    expect(result.executor).toBe("local");
    expect(result.executorFallbackReason).toBe("cancelled");
  });
});

describe("isProjectBuildTypecheck", () => {
  test.each([
    [["tsc", "-b"], true],
    [["tsc", "--build"], true],
    [["bun", "tsc", "-b", "packages/core"], true],
    [["bun", "x", "tsc", "--build"], true],
    [["bash", "-c", "tsc -b"], true],
    [["bash", "-c", "tsc --build packages/core && bun test"], true],
    [["bun", "x", "tsc", "--noEmit", "-p", "packages/core"], false],
    [["tsc", "--noEmit"], false],
    [["npm", "vue-tsc", "--noEmit"], false],
    [["bun", "test", "x"], false],
    [["bun", "eslint", "."], false],
    [["bun", "run", "lint:strict"], false],
  ] as const)("argv %j -> %s", (argv, expected) => {
    expect(sb.isProjectBuildTypecheck(argv)).toBe(expected);
  });
});

describe("spawnSandboxed project-build typecheck routing (DEC-6)", () => {
  test("tsc -b project builds stay local on the cell backend and never reach the client", async () => {
    // Kills mutation: "route every typecheck-classified command through the cell client".
    for (const argv of [
      ["tsc", "-b"],
      ["tsc", "--build", "packages/core"],
      ["bun", "tsc", "-b"],
      ["bun", "x", "tsc", "--build"],
      ["bash", "-c", "tsc -b"],
    ] as const) {
      const label = argv.join(" ");
      const marker = join(cwd, `dec6-${label.replaceAll(/[^a-z0-9]+/gi, "-")}.ran`);
      const client = writeExecutable(
        join(cwd, `fake-cell-dec6-${label.replaceAll(/[^a-z0-9]+/gi, "-")}`),
        `touch "${marker}"\nexit 0`,
      );
      const calls = gateCalls();
      const result = await sb.spawnSandboxed(
        spawnOpts({
          argv: [...argv],
          heavyJobGate: admittedGate(calls),
          worktreeRoot: cwd,
          remoteHeavy: () => ({ ...makeRemoteConfig(client), backend: "llamactl" }),
          path: makeBinDir(`bin-dec6-${label.replaceAll(/[^a-z0-9]+/gi, "-")}`),
        }),
      );
      expect(calls.enterLabels, label).toEqual(["terminal-typecheck"]);
      expect(result.executor, label).toBe("local");
      expect(result.executorFallbackReason, label).toBe("tsc_build_local");
      expect(existsSync(marker), label).toBe(false);
    }
  });

  test("typecheck-without-emit, test and lint route remotely on the cell backend", async () => {
    // Kills mutation: "keep DEC-6 local routing for every remote-heavy class".
    const client = writeExecutable(join(cwd, "fake-cell-dec6-remote"), "echo cell-out\nexit 0");
    for (const argv of [
      ["bun", "x", "tsc", "--noEmit", "-p", "packages/core"],
      ["bun", "test", "x"],
      ["bun", "eslint", "."],
    ] as const) {
      const label = argv.join(" ");
      const result = await sb.spawnSandboxed(
        spawnOpts({
          argv: [...argv],
          worktreeRoot: cwd,
          remoteHeavy: () => ({ ...makeRemoteConfig(client), backend: "llamactl" }),
          path: makeBinDir(`bin-dec6-remote-${label.replaceAll(/[^a-z0-9]+/gi, "-")}`),
        }),
      );
      expect(result.executor, label).toBe("cell");
      expect(result.exitCode, label).toBe(0);
      expect(result.output, label).toContain("cell-out");
    }
  });

  test("the testhost backend still routes tsc -b remotely (DEC-6 is cell-backend scoped)", async () => {
    // Kills mutation: "apply the DEC-6 local rule to every backend".
    const client = writeExecutable(join(cwd, "fake-testhost-dec6"), "echo testhost-out\nexit 0");
    const result = await sb.spawnSandboxed(
      spawnOpts({
        argv: ["bun", "tsc", "-b"],
        worktreeRoot: cwd,
        remoteHeavy: () => makeRemoteConfig(client),
        path: makeBinDir("bin-dec6-testhost"),
      }),
    );
    expect(result.executor).toBe("testhost");
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("testhost-out");
  });
});

describe("spawnSandboxed background heavy gating", () => {
  test("a lone backgrounded sleep is not heavy", () => {
    expect(classify?.(["bash", "-c", "sleep 2 > /dev/null 2>&1 &"])).toBeNull();
  });

  test.skipIf(process.platform === "win32")(
    "the gate stays held until a backgrounded heavy child exits",
    async () => {
      let releaseAt = 0;
      const gate: HeavyJobGate = {
        enter: (): ReturnType<HeavyJobGate["enter"]> =>
          Promise.resolve({
            ok: true,
            admission: { admitted: true, availableGiB: 30, waitedMs: 0 },
            release: (): Promise<void> => {
              releaseAt = Date.now();
              return Promise.resolve();
            },
          }),
      };
      const startedAt = Date.now();
      const result = await sb.spawnSandboxed(
        spawnOpts({
          argv: ["bash", "-c", "nohup bun test x >/dev/null 2>&1 &"],
          heavyJobGate: gate,
          path: makeBinDir("bin-background-hold", "sleep 2\nexit 0"),
        }),
      );

      expect(result.exitCode).toBe(0);
      expect(releaseAt).toBeGreaterThan(0);
      expect(releaseAt - startedAt).toBeGreaterThanOrEqual(1400);
    },
    7000,
  );

  test.skipIf(process.platform === "win32")(
    "the background hold is bounded by the command timeout",
    async () => {
      const result = await sb.spawnSandboxed(
        spawnOpts({
          argv: ["bash", "-c", "nohup bun test x >/dev/null 2>&1 &"],
          heavyJobGate: admittedGate(gateCalls()),
          path: makeBinDir("bin-background-timeout", "sleep 5\nexit 0"),
          timeoutMs: 1000,
        }),
      );

      expect(result.killReason).toBe("timeout");
    },
    7000,
  );

  test.skipIf(process.platform === "win32")(
    "aborting during the background hold kills the group and releases the gate",
    async () => {
      let releaseAt = 0;
      const gate: HeavyJobGate = {
        enter: (): ReturnType<HeavyJobGate["enter"]> =>
          Promise.resolve({
            ok: true,
            admission: { admitted: true, availableGiB: 30, waitedMs: 0 },
            release: (): Promise<void> => {
              releaseAt = Date.now();
              return Promise.resolve();
            },
          }),
      };
      const controller = new AbortController();
      const startedAt = Date.now();
      const done = sb.spawnSandboxed(
        spawnOpts({
          argv: ["bash", "-c", "nohup bun test x >/dev/null 2>&1 &"],
          heavyJobGate: gate,
          path: makeBinDir("bin-background-abort", "sleep 5\nexit 0"),
          timeoutMs: 3000,
          signal: controller.signal,
        }),
      );
      const abortTimer = setTimeout(() => {
        controller.abort();
      }, 500);
      const result = await done;
      clearTimeout(abortTimer);

      expect(result.killReason).toBe("cancelled");
      expect(releaseAt).toBeGreaterThan(0);
      expect(releaseAt - startedAt).toBeLessThan(1800);
    },
    7000,
  );

  test("a setsid heavy command is refused before the gate or spawn", async () => {
    const calls = gateCalls();
    const result = await sb.spawnSandboxed(
      spawnOpts({
        argv: ["setsid", "bun", "test", "x"],
        heavyJobGate: admittedGate(calls),
        path: makeBinDir("bin-setsid"),
      }),
    );

    expect(calls.enterLabels).toEqual([]);
    expect(result.exitCode).toBe(1);
    expect(result.signal).toBeNull();
    expect(result.durationMs).toBe(0);
    expect(result.killReason).toBeUndefined();
    expect(result.output).toBe(
      "penumbra: test command refused: setsid detaches it from the heavy-job gate; run it in the foreground\n",
    );
  });
});

test("kills mutation interpreting a stdout-only sandbox marker as stderr evidence", async () => {
  const client = writeExecutable(
    join(cwd, "fake-stdout-marker"),
    "echo 'sandbox-exec: bun timed out after 3s'\nexit 124",
  );
  const result = await sb.spawnSandboxed(
    spawnOpts({
      argv: ["bun", "test", "x"],
      worktreeRoot: cwd,
      remoteHeavy: () => makeRemoteConfig(client),
      path: makeBinDir("bin-stdout-marker"),
    }),
  );
  expect(result.executor).toBe("local");
  expect(result.executorFallbackReason).toBe("unexpected_exit:124");
});
