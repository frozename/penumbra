import type { HeavyJobsConfig } from "@penumbra/config";

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAgentchatWorkerRemoteHeavy } from "@src/worker/remote-heavy-wiring.js";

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
