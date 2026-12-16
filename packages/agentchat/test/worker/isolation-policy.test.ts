import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  ISOLATION_BLOCKED_EXIT_CODE,
  isolationBlockedResult,
  isolationEnforcementActive,
  type IsolationEvent,
  isolationGateBlock,
  NO_BUILD_CLASS_OFFERED_REASON,
  NO_T1_BACKEND_REASON,
  parseRetryAfterMs,
  refusalDecision,
  runIsolationRetries,
} from "@src/worker/isolation-policy.js";

describe("isolationEnforcementActive", () => {
  test("off by default: absent requirement and absent policy never enforce", () => {
    expect(isolationEnforcementActive(undefined, undefined)).toBe(false);
    expect(isolationEnforcementActive(null, null)).toBe(false);
    expect(isolationEnforcementActive("none", "local")).toBe(false);
    expect(isolationEnforcementActive("none", undefined)).toBe(false);
  });

  test("a t1_required handoff enforces regardless of the configured policy", () => {
    expect(isolationEnforcementActive("t1_required", undefined)).toBe(true);
    expect(isolationEnforcementActive("t1_required", "local")).toBe(true);
    expect(isolationEnforcementActive("t1_required", "block")).toBe(true);
  });

  test("on_refusal block enforces every handoff, including requirement-less ones", () => {
    expect(isolationEnforcementActive(undefined, "block")).toBe(true);
    expect(isolationEnforcementActive("none", "block")).toBe(true);
  });
});

describe("isolationGateBlock", () => {
  test("enforcement off never blocks, whatever the routing", () => {
    expect(
      isolationGateBlock({
        enforcement: false,
        t1Required: true,
        routing: { kind: "local", reason: "remote_disabled" },
        jobClass: null,
      }),
    ).toBeNull();
    expect(
      isolationGateBlock({
        enforcement: false,
        t1Required: false,
        routing: { kind: "remote", backend: "testhost" },
        jobClass: "test",
      }),
    ).toBeNull();
  });

  test("not_heavy is the one local route that stays local under enforcement", () => {
    expect(
      isolationGateBlock({
        enforcement: true,
        t1Required: true,
        routing: { kind: "local", reason: "not_heavy" },
        jobClass: null,
      }),
    ).toBeNull();
  });

  test("every other pre-lease local route blocks with its routing reason", () => {
    for (const reason of [
      "remote_disabled",
      "remote_ineligible",
      "env_not_forwarded",
      "argv_not_remote_safe",
      "cwd_outside_worktree",
      "bun_unavailable",
    ]) {
      expect(
        isolationGateBlock({
          enforcement: true,
          t1Required: true,
          routing: { kind: "local", reason },
          jobClass: "test",
        }),
      ).toBe(reason);
    }
  });

  test("build-class and project-build-typecheck commands name the missing build class", () => {
    expect(
      isolationGateBlock({
        enforcement: true,
        t1Required: true,
        routing: { kind: "local", reason: "remote_ineligible" },
        jobClass: "build",
      }),
    ).toBe(NO_BUILD_CLASS_OFFERED_REASON);
    expect(
      isolationGateBlock({
        enforcement: true,
        t1Required: true,
        routing: { kind: "local", reason: "tsc_build_local" },
        jobClass: "typecheck",
      }),
    ).toBe(NO_BUILD_CLASS_OFFERED_REASON);
  });

  test("a remote attempt only satisfies t1_required on the llamactl backend", () => {
    expect(
      isolationGateBlock({
        enforcement: true,
        t1Required: true,
        routing: { kind: "remote", backend: "llamactl" },
        jobClass: "test",
      }),
    ).toBeNull();
    expect(
      isolationGateBlock({
        enforcement: true,
        t1Required: true,
        routing: { kind: "remote", backend: "testhost" },
        jobClass: "test",
      }),
    ).toBe(NO_T1_BACKEND_REASON);
    expect(
      isolationGateBlock({
        enforcement: true,
        t1Required: true,
        routing: { kind: "remote", backend: "shadow" },
        jobClass: "typecheck",
      }),
    ).toBe(NO_T1_BACKEND_REASON);
  });

  test("on_refusal block alone does not demand a T1 backend", () => {
    expect(
      isolationGateBlock({
        enforcement: true,
        t1Required: false,
        routing: { kind: "remote", backend: "testhost" },
        jobClass: "test",
      }),
    ).toBeNull();
  });
});

describe("parseRetryAfterMs", () => {
  test("extracts a retry_after_ms token from a refusal reason", () => {
    expect(parseRetryAfterMs("defer:operator pause retry_after_ms=20000")).toBe(20_000);
    expect(parseRetryAfterMs("defer:draining retry_after_ms=0")).toBe(0);
  });

  test("reasons without a retry hint parse to undefined", () => {
    expect(parseRetryAfterMs("defer:kill switch engaged")).toBeUndefined();
    expect(parseRetryAfterMs("not_run")).toBeUndefined();
    expect(parseRetryAfterMs("lock_not_acquired")).toBeUndefined();
  });
});

describe("refusalDecision", () => {
  test("enforcement off keeps the historical local fallback", () => {
    expect(
      refusalDecision({
        enforcement: false,
        retryAfterMs: undefined,
        elapsedMs: 0,
        budgetMs: 60_000,
      }),
    ).toEqual({ action: "local" });
  });

  test("a refusal without a retry hint blocks immediately under enforcement", () => {
    expect(
      refusalDecision({
        enforcement: true,
        retryAfterMs: undefined,
        elapsedMs: 1_000,
        budgetMs: 60_000,
      }),
    ).toEqual({ action: "block", timedOut: false });
  });

  test("a retry inside the remaining budget retries", () => {
    expect(
      refusalDecision({
        enforcement: true,
        retryAfterMs: 5_000,
        elapsedMs: 10_000,
        budgetMs: 60_000,
      }),
    ).toEqual({ action: "retry", retryAfterMs: 5_000 });
  });

  test("a retry that would exceed the budget blocks as a timeout", () => {
    expect(
      refusalDecision({
        enforcement: true,
        retryAfterMs: 5_000,
        elapsedMs: 58_000,
        budgetMs: 60_000,
      }),
    ).toEqual({ action: "block", timedOut: true });
  });
});

interface FakeClock {
  nowMs: () => number;
  sleepMs: (ms: number) => Promise<void>;
  advances: number[];
}

function fakeClock(startMs = 0): FakeClock {
  let now = startMs;
  const advances: number[] = [];
  return {
    nowMs: (): number => now,
    sleepMs: (ms: number): Promise<void> => {
      advances.push(ms);
      now += ms;
      return Promise.resolve();
    },
    advances,
  };
}

function recordingEmit(): { events: IsolationEvent[]; emit: (event: IsolationEvent) => void } {
  const events: IsolationEvent[] = [];
  return {
    events,
    emit: (event: IsolationEvent): void => {
      events.push(event);
    },
  };
}

describe("runIsolationRetries", () => {
  test("a refusal without a retry hint blocks immediately, refused-then-blocked", async () => {
    const clock = fakeClock();
    const { events, emit } = recordingEmit();
    let retries = 0;
    const outcome = await runIsolationRetries<string>({
      reason: "defer:kill switch engaged",
      budgetMs: 60_000,
      nowMs: clock.nowMs,
      sleepMs: clock.sleepMs,
      isAborted: () => false,
      emit,
      retry: (): Promise<string> => {
        retries += 1;
        return Promise.resolve("attempt");
      },
      observe: (): { ran: true } | { ran: false; reason: string } => ({
        ran: false,
        reason: "x",
      }),
    });
    expect(retries).toBe(0);
    expect(outcome).toEqual({
      kind: "blocked",
      reason: "defer:kill switch engaged",
      state: "blocked_isolation",
    });
    expect(events).toEqual([
      { kind: "sandbox.refused", meta: { reason: "defer:kill switch engaged" } },
      {
        kind: "sandbox.blocked",
        meta: { reason: "defer:kill switch engaged", state: "blocked_isolation" },
      },
    ]);
  });

  test("retries within the budget and returns the first attempt that ran", async () => {
    const clock = fakeClock(1_000);
    const { events, emit } = recordingEmit();
    const attempts: string[] = [];
    const outcome = await runIsolationRetries<string>({
      reason: "defer:draining retry_after_ms=5000",
      budgetMs: 60_000,
      nowMs: clock.nowMs,
      sleepMs: clock.sleepMs,
      isAborted: () => false,
      emit,
      retry: (): Promise<string> => {
        attempts.push("call");
        return Promise.resolve(attempts.length >= 3 ? "ran-on-third" : "deferred");
      },
      observe: (attempt: string): { ran: true } | { ran: false; reason: string } =>
        attempt === "ran-on-third"
          ? { ran: true }
          : { ran: false, reason: "defer:still draining retry_after_ms=5000" },
    });
    expect(attempts).toHaveLength(3);
    expect(outcome).toEqual({ kind: "ran", attempt: "ran-on-third" });
    expect(clock.advances).toEqual([5_000, 5_000, 5_000]);
    expect(events.map((event) => event.kind)).toEqual([
      "sandbox.refused",
      "sandbox.refused",
      "sandbox.refused",
    ]);
    expect(events[0]).toEqual({
      kind: "sandbox.refused",
      meta: { reason: "defer:draining retry_after_ms=5000", retry_after_ms: 5_000 },
    });
  });

  test("every retry launch is clamped to the wall clock left in the budget", async () => {
    const clock = fakeClock(10_000);
    const { emit } = recordingEmit();
    const clamps: number[] = [];
    const outcome = await runIsolationRetries<string>({
      reason: "defer:draining retry_after_ms=5000",
      budgetMs: 30_000,
      nowMs: clock.nowMs,
      sleepMs: clock.sleepMs,
      isAborted: () => false,
      emit,
      retry: (maxDurationMs: number): Promise<string> => {
        clamps.push(maxDurationMs);
        return Promise.resolve("deferred");
      },
      observe: (): { ran: true } | { ran: false; reason: string } => ({
        ran: false,
        reason: "defer:draining retry_after_ms=5000",
      }),
    });
    // t=10s, 15s, 20s when each launch starts: each gets what is left of the
    // 30s budget, never the full one, and the launch after the last wait has no
    // runway at all so it is blocked instead of started.
    expect(clamps).toEqual([15_000, 10_000, 5_000]);
    expect(outcome.kind).toBe("blocked");
  });

  test("budget exhaustion ends in blocked_isolation_timeout after refused events", async () => {
    const clock = fakeClock(50_000);
    const { events, emit } = recordingEmit();
    const outcome = await runIsolationRetries<string>({
      reason: "defer:draining retry_after_ms=5000",
      budgetMs: 60_000,
      nowMs: clock.nowMs,
      sleepMs: clock.sleepMs,
      isAborted: () => false,
      emit,
      retry: (): Promise<string> => Promise.resolve("deferred"),
      observe: (): { ran: true } | { ran: false; reason: string } => ({
        ran: false,
        reason: "defer:draining retry_after_ms=5000",
      }),
    });
    expect(outcome).toEqual({
      kind: "blocked",
      reason: "defer:draining retry_after_ms=5000",
      state: "blocked_isolation_timeout",
    });
    expect(clock.advances.length).toBeGreaterThan(0);
    expect(events.at(-1)).toEqual({
      kind: "sandbox.blocked",
      meta: { reason: "defer:draining retry_after_ms=5000", state: "blocked_isolation_timeout" },
    });
  });

  test("an abort during the retry wait ends without a blocked event", async () => {
    const clock = fakeClock();
    const { events, emit } = recordingEmit();
    let aborted = false;
    const outcome = await runIsolationRetries<string>({
      reason: "defer:draining retry_after_ms=1000",
      budgetMs: 60_000,
      nowMs: clock.nowMs,
      sleepMs: async (ms: number): Promise<void> => {
        aborted = true;
        await clock.sleepMs(ms);
      },
      isAborted: () => aborted,
      emit,
      retry: (): Promise<string> => Promise.resolve("deferred"),
      observe: (): { ran: true } | { ran: false; reason: string } => ({
        ran: false,
        reason: "defer:draining",
      }),
    });
    expect(outcome).toEqual({ kind: "aborted" });
    expect(events).toEqual([
      {
        kind: "sandbox.refused",
        meta: { reason: "defer:draining retry_after_ms=1000", retry_after_ms: 1_000 },
      },
    ]);
  });
});

describe("isolationBlockedResult", () => {
  test("carries the visible reason, the additive state, and emits sandbox.blocked", () => {
    const { events, emit } = recordingEmit();
    const result = isolationBlockedResult({
      reason: NO_BUILD_CLASS_OFFERED_REASON,
      jobClass: "build",
      state: "blocked_isolation",
      durationMs: 3,
      argv: ["bun", "run", "build"],
      envKeys: ["PATH"],
      emit,
    });
    expect(result.exitCode).toBe(ISOLATION_BLOCKED_EXIT_CODE);
    expect(result.isolationState).toBe("blocked_isolation");
    expect(result.isolationBlockReason).toBe(NO_BUILD_CLASS_OFFERED_REASON);
    expect(result.output).toContain(NO_BUILD_CLASS_OFFERED_REASON);
    expect(result.output).toContain("build");
    expect(result.truncated).toBe(false);
    expect(events).toEqual([
      {
        kind: "sandbox.blocked",
        meta: { reason: NO_BUILD_CLASS_OFFERED_REASON, state: "blocked_isolation" },
      },
    ]);
  });

  test("the blocked output is visible for non-build classifications too", () => {
    const result = isolationBlockedResult({
      reason: NO_T1_BACKEND_REASON,
      jobClass: "typecheck",
      state: "blocked_isolation_timeout",
      durationMs: 0,
      argv: ["tsc", "--noEmit"],
      envKeys: ["PATH"],
      emit: undefined,
    });
    expect(result.output).toContain(NO_T1_BACKEND_REASON);
    expect(result.output).toContain("typecheck");
    expect(result.isolationState).toBe("blocked_isolation_timeout");
  });
});

describe("decision-module reachability invariant", () => {
  test("isolation-policy.ts cannot reach the local executor", () => {
    const source = readFileSync(
      new URL("../../src/worker/isolation-policy.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toContain("runLocalHeavySpawn");
    expect(source).not.toContain("sandbox-spawn");
  });

  test("every runLocalHeavySpawn call site in sandbox-spawn sits behind an isolation check", () => {
    const source = readFileSync(
      new URL("../../src/worker/sandbox-spawn.ts", import.meta.url),
      "utf8",
    );
    const lines = source.split("\n");
    const callSites = lines
      .map((line, index) => ({ line, index }))
      .filter(
        ({ line }) => line.includes("runLocalHeavySpawn(") && !line.includes("async function"),
      );
    expect(callSites.length).toBeGreaterThan(0);
    for (const { index } of callSites) {
      const preceding = lines.slice(Math.max(0, index - 45), index).join("\n");
      expect(preceding.toLowerCase()).toContain("isolation");
    }
  });
});
