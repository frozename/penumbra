import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type ExecutorModule = typeof import("@src/worker/testhost-executor.js");

async function executor(): Promise<ExecutorModule> {
  return await import("@src/worker/testhost-executor.js");
}

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "penumbra-testhost-"));
  tempDirs.push(dir);
  return dir;
}

async function waitForFile(path: string, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await Bun.sleep(25);
  }
  throw new Error(`timed out waiting for ${path}`);
}

function resolvedConfig(
  command: string[],
): import("@src/worker/testhost-executor.js").ResolvedRemoteHeavyConfig {
  return {
    backend: "testhost",
    command,
    terminals: true,
    reconciler: true,
    deadlineSlackMs: 420_000,
  };
}

function writeFakeClient(dir: string, body: string, name = "fake-testhost"): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function recordingBody(
  recordPath: string,
  output: {
    stdout?: string;
    stderr?: string;
    exitCode?: number;
  },
): string {
  const lines = [
    `printf '%s\\n' "$@" > "${recordPath}"`,
    output.stdout === undefined ? "" : `printf '%s' ${shellSingleQuote(output.stdout)}`,
    output.stderr === undefined ? "" : `printf '%s' ${shellSingleQuote(output.stderr)} >&2`,
    `exit ${String(output.exitCode ?? 0)}`,
  ];
  return lines.filter((line) => line !== "").join("\n");
}

const quietLog = {
  info: (): void => undefined,
  warn: (): void => undefined,
};

describe("buildTesthostArgv", () => {
  test("builds the exact argv for a root cwd and ceils the timeout", async () => {
    const { buildTesthostArgv } = await executor();
    expect(
      buildTesthostArgv(resolvedConfig(["python3", "-I", "runner"]), {
        worktreeRoot: "/wt",
        cwd: "/wt",
        jobClass: "test",
        timeoutMs: 1500,
        tag: "penumbra:terminal:h1",
        argv: ["bun", "test", "packages/core"],
      }),
    ).toEqual([
      "python3",
      "-I",
      "runner",
      "run",
      "--worktree",
      "/wt",
      "--cwd",
      ".",
      "--class",
      "test",
      "--local",
      "defer",
      "--shadow",
      "never",
      "--timeout",
      "2",
      "--tag",
      "penumbra:terminal:h1",
      "--",
      "bun",
      "test",
      "packages/core",
    ]);
  });

  test("uses a relative nested cwd, a one-second minimum timeout, and omits timeout when absent", async () => {
    const { buildTesthostArgv } = await executor();
    const nested = buildTesthostArgv(resolvedConfig(["runner"]), {
      worktreeRoot: "/wt",
      cwd: "/wt/packages/core",
      jobClass: "typecheck",
      timeoutMs: 1,
      tag: "t",
      argv: ["bun", "x", "tsc", "--noEmit"],
    });
    expect(nested[nested.indexOf("--cwd") + 1]).toBe("packages/core");
    expect(nested[nested.indexOf("--timeout") + 1]).toBe("1");

    const untimed = buildTesthostArgv(resolvedConfig(["runner"]), {
      worktreeRoot: "/wt",
      cwd: "/wt/packages/core",
      jobClass: "lint",
      tag: "t",
      argv: ["bun", "x", "eslint", "src"],
    });
    expect(untimed).not.toContain("--timeout");
    const localIndex = untimed.indexOf("--local");
    expect(untimed.slice(localIndex, localIndex + 4)).toEqual([
      "--local",
      "defer",
      "--shadow",
      "never",
    ]);
    expect(untimed.slice(-3)).toEqual(["x", "eslint", "src"]);
  });
});

describe("buildTesthostEnv", () => {
  test("copies only PATH, HOME, forwarded keys, and testhost control keys", async () => {
    const { buildTesthostEnv } = await executor();
    const env = buildTesthostEnv(
      {
        PATH: "/source/bin",
        HOME: "/source-home",
        LANG: "en_US.UTF-8",
        LC_ALL: "C",
        TZ: "UTC",
        CI: "true",
        NO_COLOR: "1",
        FORCE_COLOR: "0",
        CLAUDECODE: "1",
        TESTHOST_CONFIG: "/cfg",
        TESTHOST_VAR: "/var",
        TESTHOST_DISABLE: "1",
        PENUMBRA_REMOTE_HEAVY: "0",
        PENUMBRA_STORAGE_ROOT: "secret",
        GH_TOKEN: "secret",
        ANTHROPIC_API_KEY: "secret",
        OPENAI_API_KEY: "secret",
      },
      { path: "/client/bin", home: "/real-home" },
    );
    expect(env).toEqual({
      PATH: "/client/bin",
      HOME: "/real-home",
      LANG: "en_US.UTF-8",
      LC_ALL: "C",
      TZ: "UTC",
      CI: "true",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
      CLAUDECODE: "1",
      TESTHOST_CONFIG: "/cfg",
      TESTHOST_VAR: "/var",
      TESTHOST_DISABLE: "1",
      PENUMBRA_REMOTE_HEAVY: "0",
    });
  });
});

describe("interpretTesthostExit", () => {
  test.each([
    [75, "testhost-run: DEFER saturated\n", { ran: false, reason: "defer:saturated" }],
    [
      75,
      "testhost-run: heavy-job lock /x not acquired within 1s\n",
      { ran: false, reason: "lock_not_acquired" },
    ],
    [75, "check output without a defer line\n", { ran: false, reason: "not_run" }],
    [64, "testhost-run: bad --worktree\n", { ran: false, reason: "usage" }],
    [64, "plain output without a testhost prefix\n", { ran: false, reason: "usage" }],
    [127, "", { ran: false, reason: "spawn_failed" }],
    [124, "testhost-exec: test timed out after 300s\n", { ran: true, timedOut: true }],
    [124, "the check itself exited 124\n", { ran: false, reason: "unexpected_exit:124" }],
    [1, "ordinary failure\n", { ran: true, timedOut: false }],
  ] as const)("exit %i interprets the testhost contract", async (exitCode, text, expected) => {
    const { interpretTesthostExit } = await executor();
    expect(interpretTesthostExit(exitCode, text)).toEqual(expected);
  });

  test("only exit codes documented for the check class count as a remote run", async () => {
    const { interpretTesthostExit } = await executor();
    expect(interpretTesthostExit(2, "type error\n", "typecheck")).toEqual({
      ran: true,
      timedOut: false,
    });
    expect(interpretTesthostExit(2, "lint error\n", "lint")).toEqual({
      ran: true,
      timedOut: false,
    });
    expect(interpretTesthostExit(2, "test failure\n", "test")).toEqual({
      ran: false,
      reason: "unexpected_exit:2",
    });
    expect(interpretTesthostExit(3, "unexpected\n", "typecheck")).toEqual({
      ran: false,
      reason: "unexpected_exit:3",
    });
  });

  test("python client startup failures and crashes are never check results", async () => {
    const { interpretTesthostExit } = await executor();
    expect(
      interpretTesthostExit(
        2,
        "/usr/bin/python3: can't open file '/missing/testhost-run': [Errno 2] No such file or directory\n",
        "typecheck",
      ),
    ).toEqual({ ran: false, reason: "spawn_failed" });
    expect(
      interpretTesthostExit(
        2,
        "python3: warning: confstr() failed with code 5: couldn't get path of DARWIN_USER_TEMP_DIR; using /tmp instead\n/usr/bin/python3: can't open file '/missing/testhost-run': [Errno 2] No such file or directory\n",
        "typecheck",
      ),
    ).toEqual({ ran: false, reason: "spawn_failed" });
    expect(
      interpretTesthostExit(
        1,
        'Traceback (most recent call last):\n  File "/x/testhost-run", line 1, in <module>\n',
        "test",
      ),
    ).toEqual({ ran: false, reason: "client_crashed" });
  });

  test("macOS permission startup failures are never typecheck or lint results", async () => {
    const { interpretTesthostExit } = await executor();
    const openFailure =
      "/usr/bin/python3: can't open file '/protected/testhost-run': [Errno 1] Operation not permitted\n";
    const permissionTraceback =
      "Traceback (most recent call last):\n  File \"/protected/testhost-run\", line 8, in <module>\n    main()\nPermissionError: [Errno 1] Operation not permitted: '/Users/x/Library'\n";
    const osTraceback =
      'Traceback (most recent call last):\n  File "/protected/testhost-run", line 8, in <module>\n    main()\nOSError: [Errno 1] Operation not permitted\n';
    const fatalStartup =
      "Fatal Python error: init_import_site: Failed to import the site module\nPython runtime state: initialized\nPermissionError: [Errno 1] Operation not permitted\n";
    const bareStartupDenial = "PermissionError: [Errno 1] Operation not permitted: '/Volumes/x'\n";
    const frozenSiteTraceback =
      'Traceback (most recent call last):\n  File "<frozen site>", line 626, in <module>\n  File "<frozen site>", line 609, in main\nPermissionError: [Errno 1] Operation not permitted\n';
    for (const jobClass of ["test", "typecheck", "lint"] as const) {
      for (const exitCode of [1, 2]) {
        expect(interpretTesthostExit(exitCode, openFailure, jobClass)).toEqual({
          ran: false,
          reason: "spawn_failed",
        });
        expect(interpretTesthostExit(exitCode, fatalStartup, jobClass)).toEqual({
          ran: false,
          reason: "spawn_failed",
        });
        expect(interpretTesthostExit(exitCode, bareStartupDenial, jobClass)).toEqual({
          ran: false,
          reason: "spawn_failed",
        });
        expect(interpretTesthostExit(exitCode, frozenSiteTraceback, jobClass)).toEqual({
          ran: false,
          reason: "spawn_failed",
        });
        expect(interpretTesthostExit(exitCode, permissionTraceback, jobClass)).toEqual({
          ran: false,
          reason: "client_crashed",
        });
        expect(interpretTesthostExit(exitCode, osTraceback, jobClass)).toEqual({
          ran: false,
          reason: "client_crashed",
        });
      }
    }
    expect(interpretTesthostExit(2, `testhost-run: starting\n${openFailure}`, "lint")).toEqual({
      ran: false,
      reason: "spawn_failed",
    });
    expect(
      interpretTesthostExit(
        2,
        'Traceback (most recent call last):\n  File "<frozen importlib._bootstrap>", line 1360, in _find_and_load\nPermissionError: [Errno 1] Operation not permitted\n',
        "typecheck",
      ),
    ).toEqual({ ran: false, reason: "spawn_failed" });
  });

  test("a client traceback after streamed check output is still a client crash", async () => {
    const { interpretTesthostExit } = await executor();
    expect(
      interpretTesthostExit(
        1,
        "remote check output\nTraceback (most recent call last):\n  File \"/x/testhost-run\", line 1287, in <module>\n    sys.exit(main())\nKeyError: 'rc'\n",
        "test",
      ),
    ).toEqual({ ran: false, reason: "client_crashed" });
  });

  test("colored (FORCE_COLOR) client tracebacks are still classified", async () => {
    const { interpretTesthostExit } = await executor();
    const m = (code: string, text: string): string => `\x1b[${code}m${text}\x1b[0m`;
    const coloredClientCrash =
      "remote check output\n" +
      `${m("1;35", "Traceback")} (most recent call last):\n` +
      `  File ${m("35", '"/x/testhost-run"')}, line ${m("35", "1287")}, in ${m("35", "<module>")}\n` +
      "    sys.exit(main())\n" +
      `${m("1;35", "KeyError")}: ${m("35", "'rc'")}\n`;
    const coloredFrozenStartup =
      "Traceback (most recent call last):\n" +
      `  File ${m("35", '"<frozen site>"')}, line ${m("35", "626")}, in ${m("35", "<module>")}\n` +
      `${m("1;35", "PermissionError")}: ${m("35", "[Errno 1] Operation not permitted")}\n`;
    const coloredBareDenial = `${m("1;35", "PermissionError")}: ${m("35", "[Errno 1] Operation not permitted: '/Volumes/x'")}\n`;
    for (const jobClass of ["test", "typecheck", "lint"] as const) {
      expect(interpretTesthostExit(1, coloredClientCrash, jobClass)).toEqual({
        ran: false,
        reason: "client_crashed",
      });
      expect(interpretTesthostExit(1, coloredFrozenStartup, jobClass)).toEqual({
        ran: false,
        reason: "spawn_failed",
      });
      expect(interpretTesthostExit(1, coloredBareDenial, jobClass)).toEqual({
        ran: false,
        reason: "spawn_failed",
      });
    }
  });

  test("a nested testhost-run traceback followed by check output is a check result", async () => {
    const { interpretTesthostExit } = await executor();
    const nested =
      "bun test v1.4.3\n(fail) runs the client\n" +
      "Traceback (most recent call last):\n  File \"/remote/scripts/testhost-run\", line 12, in <module>\n    main()\nKeyError: 'rc'\n" +
      "\n 0 pass\n 1 fail\nRan 1 test across 1 file. [40.00ms]\n";
    expect(interpretTesthostExit(1, nested, "test")).toEqual({ ran: true, timedOut: false });
  });

  test("a traceback emitted by the remote check itself is a check result", async () => {
    const { interpretTesthostExit } = await executor();
    const remoteTraceback =
      'Traceback (most recent call last):\n  File "/remote/tests/test_check.py", line 9, in test_check\n    assert False\nAssertionError\n';
    expect(interpretTesthostExit(1, remoteTraceback, "test")).toEqual({
      ran: true,
      timedOut: false,
    });
    expect(interpretTesthostExit(2, remoteTraceback, "typecheck")).toEqual({
      ran: true,
      timedOut: false,
    });
    expect(interpretTesthostExit(1, `check startup output\n${remoteTraceback}`, "test")).toEqual({
      ran: true,
      timedOut: false,
    });
    expect(
      interpretTesthostExit(
        1,
        'check output\nTraceback (most recent call last):\n  File "/remote/tests/run.py", line 3, in <module>\n  File "/remote/vendor/testhost-run", line 7, in helper\nOSError: boom\n',
        "test",
      ),
    ).toEqual({ ran: true, timedOut: false });
    expect(
      interpretTesthostExit(
        1,
        "check output\nPermissionError: [Errno 1] Operation not permitted: '/remote/fixture'\n",
        "test",
      ),
    ).toEqual({ ran: true, timedOut: false });
    expect(
      interpretTesthostExit(
        1,
        "check startup output\npython3: can't open file '/wt/missing.py': [Errno 2] No such file or directory\n",
        "test",
      ),
    ).toEqual({ ran: true, timedOut: false });
  });
});

describe("remoteArgvFor", () => {
  test.each([
    [
      ["bun", "test", "a.test.ts"],
      ["bun", "test", "a.test.ts"],
    ],
    [
      ["bash", "-lc", "bun test packages/core"],
      ["bun", "test", "packages/core"],
    ],
  ] as const)("allows %j", async (argv, expected) => {
    const { remoteArgvFor } = await executor();
    expect(remoteArgvFor(argv)).toEqual([...expected]);
  });

  test.each([
    [["env", "FOO=1", "bun", "test"]],
    [["nohup", "bun", "test"]],
    [["FOO=1", "bun", "test"]],
    [["timeout", "60", "bun", "test"]],
    [["bash", "-c", "cd x && bun test"]],
    [["bash", "-c", "bun test > /tmp/x.log"]],
    [["bash", "-c", "bun test $X"]],
    [["bash", "-c", 'bun test "a b"']],
  ] as const)("rejects %j", async (argv) => {
    const { remoteArgvFor } = await executor();
    expect(remoteArgvFor(argv)).toBeNull();
  });
});

describe("resolveRemoteHeavyConfig", () => {
  test("returns null when absent or disabled and defaults when enabled", async () => {
    const { resolveRemoteHeavyConfig } = await executor();
    expect(resolveRemoteHeavyConfig(undefined)).toBeNull();
    expect(resolveRemoteHeavyConfig({})).toBeNull();
    expect(
      resolveRemoteHeavyConfig({ remote: { enabled: false, command: ["runner"] } }),
    ).toBeNull();
    expect(resolveRemoteHeavyConfig({ remote: { enabled: true, command: ["runner"] } })).toEqual({
      backend: "testhost",
      command: ["runner"],
      terminals: true,
      reconciler: true,
      deadlineSlackMs: 420_000,
    });
  });

  test("a config without backend resolves exactly as the testhost backend", async () => {
    // Kills mutation: "default backend = llamactl".
    const { resolveRemoteHeavyConfig } = await executor();
    const resolved = resolveRemoteHeavyConfig({ remote: { enabled: true, command: ["runner"] } });
    expect(resolved).toMatchObject({ backend: "testhost", command: ["runner"] });
  });

  test("llamactl resolves sandbox_command as its client command", async () => {
    // Kills mutation: "llamactl resolves command instead of sandbox_command".
    const { resolveRemoteHeavyConfig } = await executor();
    expect(
      resolveRemoteHeavyConfig({
        remote: { enabled: true, backend: "llamactl", sandbox_command: ["sandbox-run"] },
      }),
    ).toMatchObject({
      backend: "llamactl",
      command: ["sandbox-run"],
      sandboxCommand: ["sandbox-run"],
    });
  });

  test("shadow keeps the testhost command authoritative and resolves the reserved sandbox command", async () => {
    // Kills mutation: "shadow resolves sandbox_command as the authoritative command".
    const { resolveRemoteHeavyConfig } = await executor();
    expect(
      resolveRemoteHeavyConfig({
        remote: {
          enabled: true,
          backend: "shadow",
          command: ["runner"],
          sandbox_command: ["sandbox-run"],
        },
      }),
    ).toMatchObject({
      backend: "shadow",
      command: ["runner"],
      sandboxCommand: ["sandbox-run"],
    });
  });
});

describe("createTesthostRunner", () => {
  test("keeps the primary output uncapped by default and caps the shadow leg", async () => {
    const { createTesthostRunner } = await executor();
    const dir = tempDir();
    const client = writeFakeClient(
      dir,
      "head -c 1100000 /dev/zero | tr '\\000' x\nprintf '\\n1 pass\\n'",
    );
    const runner = createTesthostRunner(
      () => ({ ...resolvedConfig([client]), backend: "shadow", sandboxCommand: [client] }),
      {
        env: { PATH: "/bin:/usr/bin" },
        home: dir,
        log: quietLog,
      },
    );
    const request = {
      argv: ["bun", "test"],
      cwd: dir,
      worktreeRoot: dir,
      jobClass: "test" as const,
      tag: "tag-output-cap",
    };
    const primary = await runner.run(request, "primary");
    expect(primary).toMatchObject({ ran: true });
    if (!primary.ran) throw new Error("expected primary check to run");
    expect(primary.truncated).not.toBe(true);
    expect(Buffer.byteLength(primary.stdout)).toBeGreaterThan(1024 * 1024);
    expect(primary.stdout.endsWith("1 pass\n")).toBe(true);

    const shadow = await runner.run(request, "shadow");
    expect(shadow).toMatchObject({ ran: true, truncated: true });
    if (!shadow.ran) throw new Error("expected shadow check to run");
    expect(Buffer.byteLength(shadow.stdout)).toBeLessThanOrEqual(1024 * 1024);
  });

  test("captures stdout and stderr separately and forwards the exact argv", async () => {
    const { createTesthostRunner } = await executor();
    const dir = tempDir();
    const record = join(dir, "argv.txt");
    const client = writeFakeClient(
      dir,
      recordingBody(record, { stdout: "out\n", stderr: "err\n", exitCode: 0 }),
    );
    const runner = createTesthostRunner(() => resolvedConfig([client]), {
      env: { PATH: "/bin:/usr/bin" },
      home: dir,
      log: quietLog,
    });
    const result = await runner.run({
      argv: ["bun", "test", "packages/core"],
      cwd: dir,
      worktreeRoot: dir,
      jobClass: "test",
      timeoutMs: 1500,
      tag: "tag-success",
    });
    expect(result).toMatchObject({ ran: true, exitCode: 0, stdout: "out\n", stderr: "err\n" });
    const recorded = readFileSync(record, "utf8").trim().split("\n");
    expect(recorded.slice(0, 4)).toEqual(["run", "--worktree", dir, "--cwd"]);
    expect(recorded.slice(-3)).toEqual(["bun", "test", "packages/core"]);
    expect(recorded).toContain("tag-success");
  });

  test("a DEFER is not a run and preserves the reason", async () => {
    const { createTesthostRunner } = await executor();
    const dir = tempDir();
    const client = writeFakeClient(dir, "echo 'testhost-run: DEFER saturated' >&2\nexit 75");
    const runner = createTesthostRunner(() => resolvedConfig([client]), {
      env: { PATH: "/bin:/usr/bin" },
      home: dir,
      log: quietLog,
    });
    const result = await runner.run({
      argv: ["bun", "test"],
      cwd: dir,
      worktreeRoot: dir,
      jobClass: "test",
      tag: "tag-defer",
    });
    expect(result).toMatchObject({ ran: false, reason: "defer:saturated" });
  });

  test("a usage error is not a run", async () => {
    const { createTesthostRunner } = await executor();
    const dir = tempDir();
    const client = writeFakeClient(dir, "echo 'testhost-run: bad --worktree' >&2\nexit 64");
    const runner = createTesthostRunner(() => resolvedConfig([client]), {
      env: { PATH: "/bin:/usr/bin" },
      home: dir,
      log: quietLog,
    });
    const result = await runner.run({
      argv: ["bun", "test"],
      cwd: dir,
      worktreeRoot: dir,
      jobClass: "test",
      tag: "tag-usage",
    });
    expect(result).toMatchObject({ ran: false, reason: "usage" });
  });

  test("the per-call log line includes the resolved backend", async () => {
    // Kills mutation: "omit backend from the testhost remote heavy execution log".
    const { createTesthostRunner } = await executor();
    const dir = tempDir();
    const client = writeFakeClient(dir, "exit 0");
    const infos: unknown[] = [];
    const runner = createTesthostRunner(() => resolvedConfig([client]), {
      env: { PATH: "/bin:/usr/bin" },
      home: dir,
      log: {
        info: (meta: unknown): void => {
          infos.push(meta);
        },
        warn: (): void => undefined,
      },
    });
    const result = await runner.run({
      argv: ["bun", "test"],
      cwd: dir,
      worktreeRoot: dir,
      jobClass: "test",
      tag: "tag-backend-log",
    });
    expect(result).toMatchObject({ ran: true, exitCode: 0 });
    expect(infos[0]).toMatchObject({ backend: "testhost", tag: "tag-backend-log" });
  });

  test.each([
    ["testhost", "testhost"],
    ["llamactl", "cell"],
    ["shadow", "testhost"],
  ] as const)(
    "the log line names the %s mode and the %s executor that ran the check",
    async (backend, executorLabel) => {
      // Kills mutations: "hard-code one mode/executor pair for every backend" and
      // "name the configured mode where the executor ran".
      const { createTesthostRunner } = await executor();
      const dir = tempDir();
      const client = writeFakeClient(dir, "exit 0");
      const messages: string[] = [];
      const runner = createTesthostRunner(() => ({ ...resolvedConfig([client]), backend }), {
        env: { PATH: "/bin:/usr/bin" },
        home: dir,
        log: {
          info: (_meta: unknown, msg?: string): void => {
            messages.push(msg ?? "");
          },
          warn: (_meta: unknown, msg?: string): void => {
            messages.push(msg ?? "");
          },
        },
      });
      const result = await runner.run({
        argv: ["bun", "test"],
        cwd: dir,
        worktreeRoot: dir,
        jobClass: "test",
        tag: `tag-backend-message-${backend}`,
      });
      expect(result).toMatchObject({ ran: true, exitCode: 0 });
      expect(messages).toEqual([
        `remote heavy execution (mode=${backend}, executor=${executorLabel})`,
      ]);
    },
  );

  test("a disabled config logs mode=none executor=none instead of naming testhost", async () => {
    // Kills mutation: "fabricate the testhost backend for a null (disabled) config".
    const { createTesthostRunner } = await executor();
    const dir = tempDir();
    const messages: string[] = [];
    const runner = createTesthostRunner(() => null, {
      env: { PATH: "/bin:/usr/bin" },
      home: dir,
      log: {
        info: (_meta: unknown, msg?: string): void => {
          messages.push(msg ?? "");
        },
        warn: (_meta: unknown, msg?: string): void => {
          messages.push(msg ?? "");
        },
      },
    });
    const result = await runner.run({
      argv: ["bun", "test"],
      cwd: dir,
      worktreeRoot: dir,
      jobClass: "test",
      tag: "tag-disabled-message",
    });
    expect(result).toMatchObject({ ran: false, reason: "disabled" });
    expect(messages).toEqual(["remote heavy execution (mode=none, executor=none)"]);
  });

  test("a missing client is a spawn failure", async () => {
    const { createTesthostRunner } = await executor();
    const dir = tempDir();
    const runner = createTesthostRunner(() => resolvedConfig([join(dir, "missing")]), {
      env: { PATH: "/bin:/usr/bin" },
      home: dir,
      log: quietLog,
    });
    const result = await runner.run({
      argv: ["bun", "test"],
      cwd: dir,
      worktreeRoot: dir,
      jobClass: "test",
      tag: "tag-missing",
    });
    expect(result).toMatchObject({ ran: false, reason: "spawn_failed" });
  });

  test("an EPERM spawning the client is a spawn failure", async () => {
    const { createTesthostRunner } = await executor();
    const dir = tempDir();
    const spawn = ((): never => {
      throw Object.assign(new Error("spawn EPERM"), { code: "EPERM" });
    }) as typeof Bun.spawn;
    const runner = createTesthostRunner(() => resolvedConfig(["python3"]), {
      spawn,
      env: { PATH: "/bin:/usr/bin" },
      home: dir,
      log: quietLog,
    });
    const result = await runner.run({
      argv: ["bun", "test"],
      cwd: dir,
      worktreeRoot: dir,
      jobClass: "test",
      tag: "tag-eperm",
    });
    expect(result).toMatchObject({ ran: false, reason: "spawn_failed" });
  });

  test("a missing python client script is a spawn failure, not exit 2 from the check", async () => {
    const { createTesthostRunner } = await executor();
    const dir = tempDir();
    const missingScript = join(dir, "missing-testhost-run");
    const runner = createTesthostRunner(
      () => resolvedConfig(["/usr/bin/python3", "-I", missingScript]),
      { env: { PATH: "/bin:/usr/bin" }, home: dir, log: quietLog },
    );
    const result = await runner.run({
      argv: ["bun", "x", "tsc", "--noEmit"],
      cwd: dir,
      worktreeRoot: dir,
      jobClass: "typecheck",
      tag: "tag-missing-python-script",
    });
    expect(result).toMatchObject({ ran: false, reason: "spawn_failed" });
  });

  test("a usage exit without a testhost prefix is not a run and logs a warning", async () => {
    const { createTesthostRunner } = await executor();
    const dir = tempDir();
    const client = writeFakeClient(dir, "echo 'plain usage text' >&2\nexit 64");
    const warnings: unknown[][] = [];
    const runner = createTesthostRunner(() => resolvedConfig([client]), {
      env: { PATH: "/bin:/usr/bin" },
      home: dir,
      log: {
        info: (): void => undefined,
        warn: (...args: unknown[]): void => {
          warnings.push(args);
        },
      },
    });
    const result = await runner.run({
      argv: ["bun", "test"],
      cwd: dir,
      worktreeRoot: dir,
      jobClass: "test",
      tag: "tag-plain-usage",
    });
    expect(result).toMatchObject({ ran: false, reason: "usage" });
    expect(warnings).toHaveLength(1);
  });

  test.skipIf(process.platform === "win32")(
    "an externally killed client is a fallback, not a check failure",
    async () => {
      const { createTesthostRunner } = await executor();
      const dir = tempDir();
      const pidFile = join(dir, "client.pid");
      const client = writeFakeClient(dir, `echo $$ > "${pidFile}"\nsleep 10`);
      const runner = createTesthostRunner(() => resolvedConfig([client]), {
        env: { PATH: "/bin:/usr/bin" },
        home: dir,
        log: quietLog,
      });
      const pending = runner.run({
        argv: ["bun", "test"],
        cwd: dir,
        worktreeRoot: dir,
        jobClass: "test",
        tag: "tag-external-kill",
      });
      await waitForFile(pidFile);
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      process.kill(-pid, "SIGKILL");
      const result = await pending;
      expect(result).toMatchObject({ ran: false, reason: "client_signaled" });
    },
    7000,
  );

  test.skipIf(process.platform === "win32")(
    "the deadline escalates to SIGKILL even when a grandchild holds the pipes after the leader exits",
    async () => {
      const { createTesthostRunner } = await executor();
      const dir = tempDir();
      const childPidFile = join(dir, "grandchild.pid");
      const client = writeFakeClient(
        dir,
        `(sh -c 'trap "" TERM; echo $$ > "${childPidFile}"; exec sleep 10') &\nexit 0`,
      );
      const runner = createTesthostRunner(
        () => ({
          backend: "testhost",
          command: [client],
          terminals: true,
          reconciler: true,
          deadlineSlackMs: 50,
        }),
        { env: { PATH: "/bin:/usr/bin" }, home: dir, log: quietLog },
      );
      const startedAt = Date.now();
      const result = await runner.run({
        argv: ["bun", "test"],
        cwd: dir,
        worktreeRoot: dir,
        jobClass: "test",
        timeoutMs: 300,
        tag: "tag-grandchild-deadline",
      });
      expect(result).toMatchObject({ ran: true, exitCode: 124, timedOut: true });
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(4800);
      const childPid = Number(readFileSync(childPidFile, "utf8").trim());
      // SIGKILL delivery and reaping are asynchronous; poll briefly instead of racing them.
      const deathDeadline = Date.now() + 1_000;
      let alive = true;
      while (alive && Date.now() < deathDeadline) {
        try {
          process.kill(childPid, 0);
          await Bun.sleep(20);
        } catch {
          alive = false;
        }
      }
      expect(alive).toBe(false);
    },
    8000,
  );

  test.skipIf(process.platform === "win32")(
    "pipe readers are cancelled when a grandchild outside the process group holds the pipes",
    async () => {
      const { createTesthostRunner } = await executor();
      const dir = tempDir();
      const childPidFile = join(dir, "escaped.pid");
      const client = writeFakeClient(
        dir,
        `perl -e 'use POSIX; POSIX::setsid(); open(my $f, ">", "${childPidFile}"); print $f "$$\\n"; close $f; exec "sleep", "20"' &\necho done-out\nexit 0`,
      );
      const runner = createTesthostRunner(
        () => ({
          backend: "testhost",
          command: [client],
          terminals: true,
          reconciler: true,
          deadlineSlackMs: 50,
        }),
        { env: { PATH: "/bin:/usr/bin" }, home: dir, log: quietLog },
      );
      const startedAt = Date.now();
      try {
        const result = await runner.run({
          argv: ["bun", "test"],
          cwd: dir,
          worktreeRoot: dir,
          jobClass: "test",
          timeoutMs: 20_000,
          tag: "tag-escaped-grandchild",
        });
        expect(result).toMatchObject({ ran: true, exitCode: 0, stdout: "done-out\n" });
        expect(Date.now() - startedAt).toBeLessThan(6000);
      } finally {
        await waitForFile(childPidFile);
        try {
          process.kill(Number(readFileSync(childPidFile, "utf8").trim()), "SIGKILL");
        } catch {
          /* already gone */
        }
      }
    },
    12_000,
  );

  test("the outer deadline kills a stuck client and reports timed out", async () => {
    const { createTesthostRunner } = await executor();
    const dir = tempDir();
    const client = writeFakeClient(dir, "sleep 10");
    const runner = createTesthostRunner(
      () => ({
        backend: "testhost",
        command: [client],
        terminals: true,
        reconciler: true,
        deadlineSlackMs: 50,
      }),
      { env: { PATH: "/bin:/usr/bin" }, home: dir, log: quietLog },
    );
    const result = await runner.run({
      argv: ["bun", "test"],
      cwd: dir,
      worktreeRoot: dir,
      jobClass: "test",
      timeoutMs: 1000,
      tag: "tag-deadline",
    });
    expect(result).toMatchObject({ ran: true, exitCode: 124, timedOut: true });
  }, 7000);

  test("an abort signal stops the client and reports exit 130", async () => {
    const { createTesthostRunner } = await executor();
    const dir = tempDir();
    const client = writeFakeClient(dir, "sleep 10");
    const runner = createTesthostRunner(
      () => ({
        backend: "testhost",
        command: [client],
        terminals: true,
        reconciler: true,
        deadlineSlackMs: 50,
      }),
      { env: { PATH: "/bin:/usr/bin" }, home: dir, log: quietLog },
    );
    const controller = new AbortController();
    const pending = runner.run({
      argv: ["bun", "test"],
      cwd: dir,
      worktreeRoot: dir,
      jobClass: "test",
      tag: "tag-abort",
      signal: controller.signal,
    });
    setTimeout(() => {
      controller.abort();
    }, 50);
    const result = await pending;
    expect(result).toMatchObject({ ran: true, exitCode: 130, timedOut: false });
  }, 7000);

  test("a null config never spawns the client", async () => {
    const { createTesthostRunner } = await executor();
    const dir = tempDir();
    const marker = join(dir, "ran");
    const client = writeFakeClient(dir, `touch "${marker}"\nexit 0`);
    const runner = createTesthostRunner(() => null, {
      env: { PATH: "/bin:/usr/bin" },
      home: dir,
      log: quietLog,
    });
    const result = await runner.run({
      argv: ["bun", "test"],
      cwd: dir,
      worktreeRoot: dir,
      jobClass: "test",
      tag: "tag-disabled",
    });
    expect(result).toMatchObject({ ran: false, reason: "disabled" });
    expect(existsSync(marker)).toBe(false);
    expect(client).not.toBe("");
  });
});

test("kills mutations changing legacy precedence and accepting malformed sandbox markers", async () => {
  const { interpretTesthostExit, resolveRemoteHeavyConfig } = await executor();
  expect(
    interpretTesthostExit(
      75,
      "llamactl sandbox: DEFER new\ntesthost-run: heavy-job lock x not acquired\n",
    ),
  ).toEqual({ ran: false, reason: "lock_not_acquired" });
  expect(
    interpretTesthostExit(75, "llamactl sandbox: DEFER new\ntesthost-run: DEFER old\n"),
  ).toEqual({ ran: false, reason: "defer:old" });
  expect(interpretTesthostExit(75, "llamactl sandbox: DEFER busy\n")).toEqual({
    ran: false,
    reason: "defer:busy",
  });
  expect(interpretTesthostExit(124, "sandbox-exec: bun timed out after 3s\n")).toEqual({
    ran: true,
    timedOut: true,
  });
  expect(interpretTesthostExit(124, "sandbox-exec: bun timed out after 3s\n", "test", "")).toEqual({
    ran: false,
    reason: "unexpected_exit:124",
  });
  expect(interpretTesthostExit(75, " llamactl sandbox: DEFER bad\n")).toEqual({
    ran: false,
    reason: "not_run",
  });
  expect(interpretTesthostExit(124, "sandbox-exec: bun timed out afterwards\n")).toEqual({
    ran: false,
    reason: "unexpected_exit:124",
  });
  expect(interpretTesthostExit(124, " sandbox-exec: bun timed out after 3s\n")).toEqual({
    ran: false,
    reason: "unexpected_exit:124",
  });
  expect(
    resolveRemoteHeavyConfig({
      remote: {
        enabled: true,
        backend: "shadow",
        command: ["runner"],
        sandbox_command: ["sandbox"],
      },
    })?.command,
  ).toEqual(["runner"]);
});

test("kills mutation resolving an invalid shadow without a comparison command", async () => {
  const { resolveRemoteHeavyConfig } = await executor();
  expect(
    resolveRemoteHeavyConfig({ remote: { enabled: true, backend: "shadow", command: ["runner"] } }),
  ).toBeNull();
});

describe("pilot placement and timings", () => {
  const baseReq = {
    worktreeRoot: "/wt",
    cwd: "/wt",
    jobClass: "test" as const,
    timeoutMs: 1000,
    tag: "t",
    argv: ["bun", "test", "./a.test.ts"],
  };

  test("placement inserts --prefer and --require-os before the tag and the argv", async () => {
    const { buildTesthostArgv } = await executor();
    const placed = buildTesthostArgv(resolvedConfig(["runner"]), {
      ...baseReq,
      placement: { prefer: "macbook", requireOs: "darwin" },
    });
    const plain = buildTesthostArgv(resolvedConfig(["runner"]), baseReq);
    const tagAt = plain.indexOf("--tag");
    expect(placed).toEqual([
      ...plain.slice(0, tagAt),
      "--prefer",
      "macbook",
      "--require-os",
      "darwin",
      ...plain.slice(tagAt),
    ]);
    expect(placed.indexOf("--prefer")).toBeLessThan(placed.indexOf("--"));
  });

  test("an absent placement leaves the argv byte-identical", async () => {
    const { buildTesthostArgv } = await executor();
    const plain = buildTesthostArgv(resolvedConfig(["runner"]), baseReq);
    expect(plain).not.toContain("--prefer");
    expect(plain).not.toContain("--require-os");
    expect(
      buildTesthostArgv(resolvedConfig(["runner"]), { ...baseReq, placement: undefined }),
    ).toEqual(plain);
  });

  test("recordTimings adds firstOutputAtMs only when requested", async () => {
    const { createTesthostRunner } = await executor();
    const dir = tempDir();
    const record = join(dir, "argv.txt");
    const client = writeFakeClient(dir, recordingBody(record, { stdout: "out\n", exitCode: 0 }));
    const runner = createTesthostRunner(() => resolvedConfig([client]), {
      env: { PATH: "/bin:/usr/bin" },
      home: dir,
      log: quietLog,
    });
    const req = { ...baseReq, cwd: dir, worktreeRoot: dir };
    const before = Date.now();
    const timed = await runner.run({
      ...req,
      recordTimings: true,
      placement: { prefer: "macbook", requireOs: "darwin" },
    });
    expect(timed.ran).toBe(true);
    expect(typeof timed.firstOutputAtMs).toBe("number");
    expect(timed.firstOutputAtMs ?? 0).toBeGreaterThanOrEqual(before);
    const recorded = readFileSync(record, "utf8").trim().split("\n");
    expect(recorded).toContain("--prefer");
    expect(recorded[recorded.indexOf("--require-os") + 1]).toBe("darwin");

    const untimed = await runner.run(req);
    expect("firstOutputAtMs" in untimed).toBe(false);
  });

  test("recordTimings reports a null first output for a silent not-run client", async () => {
    const { createTesthostRunner } = await executor();
    const dir = tempDir();
    const client = writeFakeClient(dir, "exit 75");
    const runner = createTesthostRunner(() => resolvedConfig([client]), {
      env: { PATH: "/bin:/usr/bin" },
      home: dir,
      log: quietLog,
    });
    const result = await runner.run({
      ...baseReq,
      cwd: dir,
      worktreeRoot: dir,
      recordTimings: true,
    });
    expect(result).toMatchObject({ ran: false, firstOutputAtMs: null });
  });
});
