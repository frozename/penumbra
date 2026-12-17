import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { IsolationEvent } from "@src/worker/isolation-policy.js";
import { spawnSandboxed, type SpawnSandboxedResult } from "@src/worker/sandbox-spawn.js";
import { ShadowHeavyRunner } from "@src/worker/shadow-heavy.js";
import type { ResolvedRemoteHeavyConfig } from "@src/worker/testhost-executor.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "penumbra-isolation-spawn-"));
  tempDirs.push(dir);
  return dir;
}

function writeFakeClient(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
}

const deferNoRetryClient = (dir: string): string =>
  writeFakeClient(
    dir,
    "defer-no-retry",
    'echo "testhost-run: DEFER kill switch engaged" >&2\nexit 75',
  );

const deferThenRunClient = (dir: string): string => {
  const countFile = join(dir, "client-count");
  return writeFakeClient(
    dir,
    "defer-then-run",
    `n=$(cat "${countFile}" 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" > "${countFile}"
if [ "$n" -lt 2 ]; then
  echo "testhost-run: DEFER warming retry_after_ms=1" >&2
  exit 75
fi
echo "all checks passed"
exit 0`,
  );
};

const successClient = (dir: string): string =>
  writeFakeClient(dir, "success", 'echo "all checks passed"\nexit 0');

const deferWithHintClient = (dir: string, hintMs: number): string =>
  writeFakeClient(
    dir,
    `defer-hint-${String(hintMs)}`,
    `echo "testhost-run: DEFER engaged retry_after_ms=${String(hintMs)}" >&2\nexit 75`,
  );

const drainThenUndrainClient = (dir: string, hintMs: number): string => {
  const countFile = join(dir, "drain-count");
  return writeFakeClient(
    dir,
    "drain-then-undrain",
    `n=$(cat "${countFile}" 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" > "${countFile}"
if [ "$n" -lt 2 ]; then
  echo "testhost-run: DEFER draining retry_after_ms=${String(hintMs)}" >&2
  exit 75
fi
echo "all checks passed"
exit 0`,
  );
};

function fakeClock(): { nowMs: () => number; sleepMs: (ms: number) => Promise<void> } {
  let now = 0;
  return {
    nowMs: (): number => now,
    sleepMs: (ms: number): Promise<void> => {
      now += ms;
      return Promise.resolve();
    },
  };
}

/** A clock that reads the budget as spent the first time it is asked again. */
function deadlineReachedClock(): { nowMs: () => number; sleepMs: (ms: number) => Promise<void> } {
  let reads = 0;
  return {
    nowMs: (): number => {
      reads += 1;
      return reads <= 1 ? 0 : 300_000;
    },
    sleepMs: (): Promise<void> => Promise.resolve(),
  };
}

const quietLog = { info: (): void => undefined, warn: (): void => undefined };

/** A shadow runner that counts the snapshot work it was asked to prepare. */
class CountingShadowRunner extends ShadowHeavyRunner {
  prepares = 0;

  override prepare(
    ...args: Parameters<ShadowHeavyRunner["prepare"]>
  ): ReturnType<ShadowHeavyRunner["prepare"]> {
    this.prepares += 1;
    return super.prepare(...args);
  }
}

function countingShadow(): CountingShadowRunner {
  return new CountingShadowRunner({
    available: (): boolean => true,
    record: (): void => undefined,
    log: quietLog,
  });
}

function cfgFor(
  command: string[],
  overrides: Partial<ResolvedRemoteHeavyConfig> = {},
): ResolvedRemoteHeavyConfig {
  return {
    backend: "testhost",
    command,
    terminals: true,
    reconciler: true,
    deadlineSlackMs: 0,
    ...overrides,
  };
}

async function spawnTerminal(
  dir: string,
  argv: string[],
  cfg: ResolvedRemoteHeavyConfig | null,
  extra: {
    isolationRequirement?: "none" | "t1_required";
    events?: IsolationEvent[];
    timeoutMs?: number;
    timing?: { nowMs: () => number; sleepMs: (ms: number) => Promise<void> };
    shadow?: ShadowHeavyRunner;
  } = {},
): Promise<SpawnSandboxedResult> {
  const events = extra.events ?? [];
  return await spawnSandboxed({
    argv,
    cwd: dir,
    timeoutMs: extra.timeoutMs ?? 10_000,
    outputMaxBytes: 65_536,
    ...(Bun.env["PATH"] !== undefined ? { path: Bun.env["PATH"] } : {}),
    worktreeRoot: dir,
    remoteHeavy: () => cfg,
    ...(extra.isolationRequirement !== undefined
      ? { isolationRequirement: extra.isolationRequirement }
      : {}),
    isolationEvents: (event: IsolationEvent): void => {
      events.push(event);
    },
    ...(extra.timing !== undefined ? { isolationRetryTiming: extra.timing } : {}),
    ...(extra.shadow !== undefined ? { remoteShadow: extra.shadow } : {}),
  });
}

const testArgv = ["bun", "test"];
const buildArgv = ["bun", "run", "build"];

describe("spawnSandboxed isolation enforcement (default off)", () => {
  test("without an isolation requirement a defer verdict still falls back to local", async () => {
    const dir = realpathSync(tempDir());
    const client = deferNoRetryClient(dir);
    const events: IsolationEvent[] = [];
    const result = await spawnTerminal(dir, testArgv, cfgFor([client]), { events });
    expect(result.executor).toBe("local");
    expect(result.executorFallbackReason).toBe("defer:kill switch engaged");
    expect(result.isolationState).toBeUndefined();
    expect(events).toEqual([]);
  });

  test("a requirement-less handoff with on_refusal local is untouched", async () => {
    const dir = realpathSync(tempDir());
    const client = deferNoRetryClient(dir);
    const result = await spawnTerminal(dir, testArgv, cfgFor([client], { onRefusal: "local" }), {
      isolationRequirement: "none",
    });
    expect(result.executor).toBe("local");
    expect(result.executorFallbackReason).toBe("defer:kill switch engaged");
  });
});

describe("spawnSandboxed isolation enforcement (t1_required)", () => {
  test("a defer refusal with no retry hint blocks instead of running on the host", async () => {
    const dir = realpathSync(tempDir());
    const client = deferNoRetryClient(dir);
    const cfg = cfgFor([client], { backend: "llamactl", sandboxCommand: [client] });
    const events: IsolationEvent[] = [];
    const result = await spawnTerminal(dir, testArgv, cfg, {
      isolationRequirement: "t1_required",
      events,
    });
    expect(result.exitCode).toBe(75);
    expect(result.isolationState).toBe("blocked_isolation");
    expect(result.isolationBlockReason).toBe("defer:kill switch engaged");
    expect(result.output).toContain("defer:kill switch engaged");
    expect(result.executor).toBeUndefined();
    expect(events).toEqual([
      { kind: "sandbox.refused", meta: { reason: "defer:kill switch engaged" } },
      {
        kind: "sandbox.blocked",
        meta: { reason: "defer:kill switch engaged", state: "blocked_isolation" },
      },
    ]);
  });

  test("the testhost backend cannot satisfy t1_required even before a refusal", async () => {
    const dir = realpathSync(tempDir());
    const client = successClient(dir);
    const events: IsolationEvent[] = [];
    const result = await spawnTerminal(dir, testArgv, cfgFor([client]), {
      isolationRequirement: "t1_required",
      events,
    });
    expect(result.isolationState).toBe("blocked_isolation");
    expect(result.isolationBlockReason).toBe("no_t1_backend");
    expect(result.output).toContain("no_t1_backend");
    expect(result.executor).toBeUndefined();
    expect(events).toEqual([
      { kind: "sandbox.blocked", meta: { reason: "no_t1_backend", state: "blocked_isolation" } },
    ]);
  });

  test("a build-class command blocks naming the missing build class", async () => {
    const dir = realpathSync(tempDir());
    const client = successClient(dir);
    const events: IsolationEvent[] = [];
    const result = await spawnTerminal(dir, buildArgv, cfgFor([client]), {
      isolationRequirement: "t1_required",
      events,
    });
    expect(result.isolationState).toBe("blocked_isolation");
    expect(result.isolationBlockReason).toBe("no_build_class_offered");
    expect(result.output).toContain("no_build_class_offered");
    expect(events).toEqual([
      {
        kind: "sandbox.blocked",
        meta: { reason: "no_build_class_offered", state: "blocked_isolation" },
      },
    ]);
  });

  test("remote routing disabled blocks instead of falling back to the host", async () => {
    const dir = realpathSync(tempDir());
    const events: IsolationEvent[] = [];
    const result = await spawnTerminal(dir, testArgv, null, {
      isolationRequirement: "t1_required",
      events,
    });
    expect(result.isolationState).toBe("blocked_isolation");
    expect(result.isolationBlockReason).toBe("remote_disabled");
    expect(events).toEqual([
      { kind: "sandbox.blocked", meta: { reason: "remote_disabled", state: "blocked_isolation" } },
    ]);
  });

  test("a non-heavy command still runs locally under enforcement", async () => {
    const dir = realpathSync(tempDir());
    const result = await spawnTerminal(dir, ["echo", "plain"], cfgFor([deferNoRetryClient(dir)]), {
      isolationRequirement: "t1_required",
    });
    expect(result.executor).toBe("local");
    expect(result.executorFallbackReason).toBe("not_heavy");
    expect(result.output).toContain("plain");
    expect(result.isolationState).toBeUndefined();
  });

  test("the llamactl backend satisfies t1_required and runs the check remotely", async () => {
    const dir = realpathSync(tempDir());
    const client = successClient(dir);
    const cfg = cfgFor([client], {
      backend: "llamactl",
      sandboxCommand: [client],
    });
    const result = await spawnTerminal(dir, testArgv, cfg, {
      isolationRequirement: "t1_required",
    });
    expect(result.isolationState).toBeUndefined();
    expect(result.executor).toBe("cell");
    expect(result.exitCode).toBe(0);
  });

  test("on_refusal block enforces even a requirement-none handoff", async () => {
    const dir = realpathSync(tempDir());
    const client = deferNoRetryClient(dir);
    const result = await spawnTerminal(dir, testArgv, cfgFor([client], { onRefusal: "block" }), {
      isolationRequirement: "none",
    });
    expect(result.isolationState).toBe("blocked_isolation");
    expect(result.isolationBlockReason).toBe("defer:kill switch engaged");
  });

  test("a defer with a retry hint retries and reports the attempt that ran", async () => {
    const dir = realpathSync(tempDir());
    const client = deferThenRunClient(dir);
    const cfg = cfgFor([client], { backend: "llamactl", sandboxCommand: [client] });
    const events: IsolationEvent[] = [];
    const result = await spawnTerminal(dir, testArgv, cfg, {
      isolationRequirement: "t1_required",
      events,
    });
    expect(result.exitCode).toBe(0);
    expect(result.executor).toBe("cell");
    expect(result.isolationState).toBeUndefined();
    expect(events.every((event) => event.kind === "sandbox.refused")).toBe(true);
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events.at(-1)).toEqual({
      kind: "sandbox.refused",
      meta: { reason: "defer:warming retry_after_ms=1", retry_after_ms: 1 },
    });
  });
});

test("a blocked spawn leaves no host-side side effects", async () => {
  const dir = realpathSync(tempDir());
  const marker = join(dir, "host-ran");
  const client = writeFakeClient(
    dir,
    "touch-marker",
    `echo "testhost-run: DEFER engaged" >&2\nexit 75`,
  );
  const result = await spawnTerminal(dir, ["bun", "test"], cfgFor([client]), {
    isolationRequirement: "t1_required",
  });
  expect(result.isolationState).toBe("blocked_isolation");
  expect(existsSync(marker)).toBe(false);
});

describe("isolation retry budget (fake clock)", () => {
  test("retries run until the attempt's wall-clock deadline, past the per-command timeout", async () => {
    const dir = realpathSync(tempDir());
    const client = deferWithHintClient(dir, 20_000);
    const cfg = cfgFor([client], {
      backend: "llamactl",
      sandboxCommand: [client],
      deadlineSlackMs: 30_000,
    });
    const events: IsolationEvent[] = [];
    const result = await spawnTerminal(dir, testArgv, cfg, {
      isolationRequirement: "t1_required",
      events,
      timeoutMs: 10_000,
      timing: fakeClock(),
    });
    expect(result.isolationState).toBe("blocked_isolation_timeout");
    expect(result.exitCode).toBe(75);
    const refused = events.filter((event) => event.kind === "sandbox.refused");
    // The deadline is timeoutMs + slack = 40s: the refusal at t=0 retries and
    // its wait lands exactly on the deadline, so nothing is launched after it.
    // A budget of timeoutMs alone would have blocked after the first refusal.
    expect(refused).toHaveLength(2);
    expect(events.at(-1)).toEqual({
      kind: "sandbox.blocked",
      meta: {
        reason: "defer:engaged retry_after_ms=20000",
        state: "blocked_isolation_timeout",
      },
    });
  });

  test("a retry that would start past the deadline is never launched", async () => {
    const dir = realpathSync(tempDir());
    const countFile = join(dir, "slow-count");
    // The retry would run for 30s and pass: only the wall clock stops it.
    const client = writeFakeClient(
      dir,
      "slow-after-defer",
      `n=$(cat "${countFile}" 2>/dev/null || echo 0)\nn=$((n + 1))\necho "$n" > "${countFile}"\nif [ "$n" -lt 2 ]; then\n  echo "testhost-run: DEFER engaged retry_after_ms=1" >&2\n  exit 75\nfi\nsleep 30\necho "all checks passed"\nexit 0`,
    );
    const cfg = cfgFor([client], {
      backend: "llamactl",
      sandboxCommand: [client],
      deadlineSlackMs: 10_000,
    });
    const events: IsolationEvent[] = [];
    const result = await spawnTerminal(dir, testArgv, cfg, {
      isolationRequirement: "t1_required",
      events,
      timeoutMs: 10_000,
      timing: deadlineReachedClock(),
    });
    expect(result.isolationState).toBe("blocked_isolation_timeout");
    expect(result.exitCode).toBe(75);
    expect(events.filter((event) => event.kind === "sandbox.refused")).toHaveLength(1);
    expect(readFileSync(countFile, "utf8").trim()).toBe("1");
  });

  test("drain-then-undrain: a hinted refusal retries and the undrained attempt runs", async () => {
    const dir = realpathSync(tempDir());
    const client = drainThenUndrainClient(dir, 45_000);
    const cfg = cfgFor([client], { backend: "llamactl", sandboxCommand: [client] });
    const events: IsolationEvent[] = [];
    const result = await spawnTerminal(dir, testArgv, cfg, {
      isolationRequirement: "t1_required",
      events,
      timeoutMs: 60_000,
      timing: fakeClock(),
    });
    expect(result.exitCode).toBe(0);
    expect(result.executor).toBe("cell");
    expect(result.isolationState).toBeUndefined();
    expect(events).toEqual([
      {
        kind: "sandbox.refused",
        meta: { reason: "defer:draining retry_after_ms=45000", retry_after_ms: 45_000 },
      },
    ]);
  });
});

test("the isolation gate runs before any shadow preparation", async () => {
  const dir = realpathSync(tempDir());
  const client = successClient(dir);
  const shadow = countingShadow();
  const cfg = cfgFor([client], {
    backend: "shadow",
    sandboxCommand: [client],
  });
  const result = await spawnTerminal(dir, testArgv, cfg, {
    isolationRequirement: "t1_required",
    shadow,
  });
  expect(result.isolationState).toBe("blocked_isolation");
  expect(shadow.prepares).toBe(0);
});
