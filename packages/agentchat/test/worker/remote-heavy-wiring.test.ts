import type { HeavyJobsConfig } from "@penumbra/config";
import type { WriteShadowPairInput } from "@penumbra/core/db/shadow-pairs";

import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAgentchatWorkerRemoteHeavy } from "@src/worker/remote-heavy-wiring.js";
import type { ShardPilotRecord } from "@src/worker/shard-pilot-evidence.js";

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const quietLog = { info: (): void => undefined, warn: (): void => undefined };

function recordingSpawn(): { spawn: typeof Bun.spawn; calls: string[][] } {
  const calls: string[][] = [];
  const spawn = ((argv: string[]): never => {
    calls.push(argv);
    throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
  }) as unknown as typeof Bun.spawn;
  return { spawn, calls };
}

const ENABLED: HeavyJobsConfig = {
  remote: { enabled: true, command: ["testhost-run-fake"] },
};

describe("createAgentchatWorkerRemoteHeavy", () => {
  test.each([
    ["absent", undefined],
    ["empty", {}],
    ["remote without enabled", { remote: { command: ["testhost-run-fake"] } }],
    ["remote disabled", { remote: { enabled: false, command: ["testhost-run-fake"] } }],
  ] as const)("heavy_jobs %s is default-off for terminals and the reconciler", (_label, raw) => {
    const { spawn, calls } = recordingSpawn();
    const wiring = createAgentchatWorkerRemoteHeavy(() => raw as HeavyJobsConfig, {
      log: quietLog,
      spawn,
    });
    expect(wiring.terminalConfig()).toBeNull();
    expect(wiring.reconcilerRunner()).toBeNull();
    expect(calls).toEqual([]);
  });

  test("an enabled config routes the reconciler through the injected client spawn", async () => {
    const { spawn, calls } = recordingSpawn();
    const wiring = createAgentchatWorkerRemoteHeavy(() => ENABLED, { log: quietLog, spawn });
    expect(wiring.terminalConfig()).toMatchObject({
      command: ["testhost-run-fake"],
      terminals: true,
      reconciler: true,
    });
    const runner = wiring.reconcilerRunner();
    expect(runner).not.toBeNull();
    const dir = mkdtempSync(join(tmpdir(), "penumbra-remote-wiring-"));
    tempDirs.push(dir);
    const result = await runner?.run({
      argv: ["bun", "test", "x.test.ts"],
      cwd: dir,
      worktreeRoot: dir,
      jobClass: "test",
      tag: "wiring",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toBe("testhost-run-fake");
    expect(result).toMatchObject({ ran: false, reason: "spawn_failed" });
  });

  test.each([
    ["testhost", ENABLED],
    [
      "llamactl",
      { remote: { enabled: true, backend: "llamactl", sandbox_command: ["cell-fake"] } },
    ],
    [
      "shadow",
      {
        remote: {
          enabled: true,
          backend: "shadow",
          command: ["testhost-run-fake"],
          sandbox_command: ["cell-fake"],
        },
      },
    ],
  ] as const)("the reconciler runner reports the %s backend", (backend, raw) => {
    const wiring = createAgentchatWorkerRemoteHeavy(() => raw as HeavyJobsConfig, {
      log: quietLog,
    });
    expect(wiring.reconcilerRunner()?.backend).toBe(backend);
  });

  test("the reconciler flag gates only the reconciler runner", () => {
    const wiring = createAgentchatWorkerRemoteHeavy(
      () => ({ remote: { ...ENABLED.remote, reconciler: false } }),
      { log: quietLog },
    );
    expect(wiring.terminalConfig()).not.toBeNull();
    expect(wiring.reconcilerRunner()).toBeNull();
  });

  test("config reloads are read on every call", () => {
    let current: HeavyJobsConfig = undefined;
    const wiring = createAgentchatWorkerRemoteHeavy(() => current, { log: quietLog });
    expect(wiring.terminalConfig()).toBeNull();
    current = ENABLED;
    expect(wiring.terminalConfig()).not.toBeNull();
    expect(wiring.reconcilerRunner()).not.toBeNull();
    current = undefined;
    expect(wiring.terminalConfig()).toBeNull();
    expect(wiring.reconcilerRunner()).toBeNull();
  });
});

function fakeProc(stdout: string, exitCode = 0): unknown {
  return {
    pid: 2_147_483_000,
    stdout: new Response(stdout).body,
    stderr: new Response("").body,
    exited: Promise.resolve(exitCode),
    exitCode,
    signalCode: null,
    kill: (): void => undefined,
  };
}

function passOutputFor(argv: string[]): string {
  const files = argv.slice(argv.indexOf("--") + 3);
  const lines = files.map((file) => `(pass) ${file.replace(/^\.\//, "")} works [1.00ms]`);
  return `${lines.join("\n")}\n\n ${String(files.length)} pass\n 0 fail\n 0 error\nRan ${String(files.length)} tests across ${String(files.length)} files. [5.00ms]\n`;
}

function pilotSpawn(): { spawn: typeof Bun.spawn; calls: string[][] } {
  const calls: string[][] = [];
  const spawn = ((argv: string[]): unknown => {
    calls.push(argv);
    if (argv[0] === "git") return fakeProc("t/a.test.ts\0t/b.test.ts\0");
    if (argv.includes("-c")) return fakeProc("[false, false, false]\n");
    if (argv[1] === "probe") {
      return fakeProc(
        JSON.stringify({ macbook: { health: { protocol: 2 }, admitted: [3, null] } }),
      );
    }
    return fakeProc(passOutputFor(argv));
  }) as unknown as typeof Bun.spawn;
  return { spawn, calls };
}

const PILOT: HeavyJobsConfig = {
  remote: {
    enabled: true,
    command: ["testhost-run-fake"],
    shard_pilot: { enabled: true, projects: ["alpha"], lanes: 2 },
  },
};

describe("reconciler shard pilot wiring", () => {
  test("the pilot getter is null unless the pilot config resolves", () => {
    expect(
      createAgentchatWorkerRemoteHeavy(() => ENABLED, { log: quietLog }).shardPilot(),
    ).toBeNull();
    expect(
      createAgentchatWorkerRemoteHeavy(() => PILOT, { log: quietLog }).shardPilot(),
    ).not.toBeNull();
  });

  test("the pilot only probes its own host, never runs status, and pins every run", async () => {
    const root = mkdtempSync(join(tmpdir(), "penumbra-pilot-wiring-"));
    tempDirs.push(root);
    mkdirSync(join(root, "t"), { recursive: true });
    writeFileSync(join(root, "t", "a.test.ts"), "");
    writeFileSync(join(root, "t", "b.test.ts"), "");
    const { spawn, calls } = pilotSpawn();
    const pairs: WriteShadowPairInput[] = [];
    const records: ShardPilotRecord[] = [];
    const wiring = createAgentchatWorkerRemoteHeavy(() => PILOT, {
      log: quietLog,
      spawn,
      env: { PATH: "/bin:/usr/bin" },
      home: root,
      channel: {
        available: () => Promise.resolve(true),
        record: (pair) => {
          pairs.push(pair);
          return Promise.resolve();
        },
      },
      emitShardPilot: (record) => {
        records.push(record);
        return Promise.resolve();
      },
      pilotFingerprint: () => Promise.resolve({ digest: "same" }),
    });
    const handle = wiring.shardPilot()?.begin({
      handoffId: "h1",
      projectId: "alpha",
      worktreeRoot: root,
      testPaths: ["t/"],
      scope: "scoped",
      deadlineMs: 60_000,
    });
    handle?.settle({
      outcome: {
        timedOut: false,
        envFailure: false,
        resourceKilled: false,
        passed: true,
        exitCode: 0,
        stdout: passOutputFor(["--", "bun", "test", "./t/a.test.ts", "./t/b.test.ts"]),
        stderr: "",
      },
      result: null,
      baseline: () => Promise.resolve(null),
    });
    while (records.length === 0) await Bun.sleep(5);
    await wiring.closePilot();

    expect(calls.some((argv) => argv.includes("status"))).toBe(false);
    const probes = calls.filter((argv) => argv[1] === "probe");
    expect(probes).toEqual([["testhost-run-fake", "probe", "--host", "macbook"]]);
    // Hookless policy: every host-side git call carries `-c core.hooksPath=/dev/null`,
    // so the slot-lock check is matched by its own `python -I -c` shape, not by any `-c`.
    const lockChecks = calls.filter((argv) => argv[1] === "-I" && argv[2] === "-c");
    expect(lockChecks).toHaveLength(1);
    expect(lockChecks[0]?.slice(-3)).toEqual(
      [0, 1, 2].map((i) => join(root, ".penumbra", "locks", `remote-macbook-${String(i)}.lock`)),
    );
    const gitCalls = calls.filter((argv) => argv[0] === "git");
    expect(gitCalls.length).toBeGreaterThan(0);
    for (const argv of gitCalls) {
      expect(argv.slice(0, 3)).toEqual(["git", "-c", "core.hooksPath=/dev/null"]);
    }
    const runs = calls.filter((argv) => argv[1] === "run");
    expect(runs).toHaveLength(2);
    for (const argv of runs) {
      expect(argv[argv.indexOf("--prefer") + 1]).toBe("macbook");
      expect(argv[argv.indexOf("--require-os") + 1]).toBe("darwin");
      expect(argv.indexOf("--prefer")).toBeLessThan(argv.indexOf("--"));
      expect(argv[argv.indexOf("--local") + 1]).toBe("defer");
    }
    expect(records[0]).toMatchObject({ valid: true, skip_reason: null });
    expect(pairs).toHaveLength(1);
    expect(pairs[0]?.tag).toBe("reconciler-shard-pilot:h1");
  });

  test("a reconciler remote leg notifies the pilot of an authoritative start", async () => {
    const { spawn } = recordingSpawn();
    const wiring = createAgentchatWorkerRemoteHeavy(() => PILOT, { log: quietLog, spawn });
    const pilot = wiring.shardPilot();
    if (pilot === null) throw new Error("pilot expected");
    const notify = spyOn(pilot, "notifyAuthoritativeRemoteStart");
    const dir = mkdtempSync(join(tmpdir(), "penumbra-remote-wiring-"));
    tempDirs.push(dir);
    await wiring.reconcilerRunner()?.run({
      argv: ["bun", "test", "x.test.ts"],
      cwd: dir,
      worktreeRoot: dir,
      jobClass: "test",
      tag: "penumbra:reconcile:h-other:tests",
    });
    expect(notify).toHaveBeenCalledWith("h-other");
  });

  test("pilot pairs are dropped, not thrown, when daemon storage is unavailable", async () => {
    const warnings: string[] = [];
    const wiring = createAgentchatWorkerRemoteHeavy(() => PILOT, {
      log: { info: () => undefined, warn: (_o: unknown, msg?: string) => warnings.push(msg ?? "") },
      channel: {
        available: () => Promise.resolve(false),
        record: () => Promise.reject(new Error("must not be called")),
      },
    });
    wiring.shardPilot()?.begin({
      handoffId: "h1",
      projectId: "alpha",
      worktreeRoot: "/nonexistent",
      testPaths: [],
      scope: "full",
      deadlineMs: 1000,
    });
    await wiring.closePilot();
    expect(warnings).toContain("shard pilot pair dropped: daemon storage unavailable");
  });
});
