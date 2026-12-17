import { describe, expect, test } from "bun:test";

import {
  AGENTIC_SETTLE_MARGIN_MS,
  evaluateAgenticSettleRule,
} from "../../src/files/agentic-settle-rule.js";
import { AgentConfigSchema } from "../../src/files/agents.js";

// The documented included-agentic seat shape (agentic-seats.yaml): 20 min
// post window, 85 s wire watchdog, 25 min wall clock.
function agenticSeat(
  overrides: {
    window?: string | null;
    requestTimeoutMs?: number | null;
    max_wall_clock_ms?: number | null;
    read_policy?: "deny_sensitive" | null;
  } = {},
): Record<string, unknown> {
  const args = ["-i", "HOME=/nonexistent", "PENUMBRA_AGENTIC_POST_CAP=25"];
  const window = overrides.window === undefined ? "1200000" : overrides.window;
  if (window !== null) args.push(`PENUMBRA_AGENTIC_POST_WINDOW_MS=${window}`);
  const options: Record<string, unknown> = { binary: "/usr/bin/env", args };
  const timeout = overrides.requestTimeoutMs === undefined ? 85_000 : overrides.requestTimeoutMs;
  if (timeout !== null) options["requestTimeoutMs"] = timeout;
  const seat: Record<string, unknown> = {
    name: "included-fixture-agent-acp",
    adapter: "stdio-acp",
    options,
    roles: ["included-agent"],
    max_in_flight: 1,
  };
  const wall = overrides.max_wall_clock_ms === undefined ? 1_500_000 : overrides.max_wall_clock_ms;
  if (wall !== null) seat["max_wall_clock_ms"] = wall;
  const policy = overrides.read_policy === undefined ? "deny_sensitive" : overrides.read_policy;
  if (policy !== null) seat["read_policy"] = policy;
  return seat;
}

function issues(seat: Record<string, unknown>): string[] {
  const parsed = AgentConfigSchema.safeParse(seat);
  return parsed.success ? [] : parsed.error.issues.map((issue) => issue.message);
}

describe("agentic settle-before-kill rule", () => {
  test("the documented seat shape passes with room to spare", () => {
    expect(issues(agenticSeat())).toEqual([]);
    const verdict = evaluateAgenticSettleRule(agenticSeat());
    expect(verdict).toEqual({
      ok: true,
      applies: true,
      windowMs: 1_200_000,
      requestTimeoutMs: 85_000,
      wallClockMs: 1_500_000,
    });
  });

  test("refuses a seat whose window + timeout + 30 s margin reaches the wall clock", () => {
    expect(AGENTIC_SETTLE_MARGIN_MS).toBe(30_000);
    // Exactly equal is refused: the margin must leave the kill strictly after.
    const equal = issues(agenticSeat({ max_wall_clock_ms: 1_200_000 + 85_000 + 30_000 }));
    expect(equal.join("\n")).toContain("settle-before-kill");
    // One millisecond above the sum passes.
    expect(issues(agenticSeat({ max_wall_clock_ms: 1_200_000 + 85_000 + 30_001 }))).toEqual([]);
    // A wider window with the same wall clock is refused.
    expect(issues(agenticSeat({ window: "1400000" })).join("\n")).toContain("settle-before-kill");
  });

  test("an omitted window or timeout is checked at the runtime default and fails closed", () => {
    // Preload default window 1,200,000 ms is assumed when the arg is absent.
    expect(issues(agenticSeat({ window: null }))).toEqual([]);
    // Adapter default watchdog (1,200,000 ms) pushes the sum past 25 minutes.
    expect(issues(agenticSeat({ requestTimeoutMs: null })).join("\n")).toContain(
      "settle-before-kill",
    );
  });

  test("a read_policy seat without a wall clock or with a malformed window is refused", () => {
    expect(issues(agenticSeat({ max_wall_clock_ms: null })).join("\n")).toContain(
      "max_wall_clock_ms",
    );
    expect(issues(agenticSeat({ window: "20m" })).join("\n")).toContain(
      "PENUMBRA_AGENTIC_POST_WINDOW_MS",
    );
  });

  test("seats without read_policy are not subject to the rule", () => {
    expect(
      issues(agenticSeat({ read_policy: null, max_wall_clock_ms: null, requestTimeoutMs: null })),
    ).toEqual([]);
    expect(evaluateAgenticSettleRule(agenticSeat({ read_policy: null }))).toEqual({
      ok: true,
      applies: false,
    });
  });
});
