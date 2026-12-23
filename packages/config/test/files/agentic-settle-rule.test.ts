import { describe, expect, test } from "bun:test";

import {
  AGENTIC_SETTLE_MARGIN_MS,
  evaluateAgenticSettleRule,
  resolveAgenticPostWindow,
} from "@src/files/agentic-settle-rule.js";
import { AgentConfigSchema } from "@src/files/agents.js";
import { mergeSpawnEnvLayers, stdioAcpUnsetEnv } from "@src/files/spawn-env.js";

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

  describe("the post window is read from every place it can be set", () => {
    const KEY = "PENUMBRA_AGENTIC_POST_WINDOW_MS";

    test("env -i clears the spawn environment: only the leading assignment counts", () => {
      const options = {
        binary: "/usr/bin/env",
        args: ["-i", "HOME=/nonexistent", `${KEY}=1000000`, "/bin/sh", "launch.sh"],
        env: { [KEY]: "9999999" },
        env_by_project: { p: { [KEY]: "9999999" } },
      };
      expect(resolveAgenticPostWindow(options, { [KEY]: "9999999" })).toEqual({
        ok: true,
        windowMs: 1_000_000,
      });
      // No assignment under env -i: the preload default, whatever the worker env holds.
      expect(
        resolveAgenticPostWindow(
          { binary: "/usr/bin/env", args: ["-i", "/bin/sh"] },
          {
            [KEY]: "9999999",
          },
        ),
      ).toEqual({ ok: true, windowMs: 1_200_000 });
    });

    test("a window in options.env or any env_by_project overlay is checked, widest wins", () => {
      const viaEnv = agenticSeat({ window: null });
      const viaEnvOptions = viaEnv["options"] as Record<string, unknown>;
      viaEnvOptions["args"] = ["HOME=/nonexistent", "/bin/sh", "launch.sh"];
      viaEnvOptions["env"] = { [KEY]: "1450000" };
      expect(issues(viaEnv).join("\n")).toContain("settle-before-kill");
      viaEnvOptions["env"] = { [KEY]: "1000000" };
      expect(issues(viaEnv)).toEqual([]);
      viaEnvOptions["env_by_project"] = { a: { [KEY]: "900000" }, b: { [KEY]: "1450000" } };
      expect(issues(viaEnv).join("\n")).toContain("settle-before-kill");
      expect(evaluateAgenticSettleRule(viaEnv)).toMatchObject({ ok: false });
    });

    test("a window that could come from the inherited worker environment is refused at load", () => {
      const inheriting = agenticSeat({ window: null });
      const options = inheriting["options"] as Record<string, unknown>;
      options["args"] = ["HOME=/nonexistent", "/bin/sh", "launch.sh"];
      expect(issues(inheriting).join("\n")).toContain("cannot be determined");
      // At dispatch time the inherited environment is known and is checked.
      expect(evaluateAgenticSettleRule(inheriting, { [KEY]: "1450000" })).toMatchObject({
        ok: false,
      });
      expect(evaluateAgenticSettleRule(inheriting, {})).toMatchObject({
        ok: true,
        windowMs: 1_200_000,
      });
      // A non-env binary never applies an argv assignment, so one is refused.
      const nonEnv = agenticSeat();
      (nonEnv["options"] as Record<string, unknown>)["binary"] = "/bin/sh";
      expect(issues(nonEnv).join("\n")).toContain(
        "only applied when the seat launches through env",
      );
    });

    describe("the unset list is read exactly as the stdio-acp adapter reads it", () => {
      // The round-2 reproduction: a non-env(1) launch, a 1450000 window in
      // options.env and the window key in an unset list.
      function unsetSeat(unset: Record<string, unknown>): Record<string, unknown> {
        return {
          read_policy: "deny_sensitive",
          max_wall_clock_ms: 1_500_000,
          options: {
            binary: "bun",
            args: ["x", "launch"],
            requestTimeoutMs: 85_000,
            env: { [KEY]: "1450000" },
            ...unset,
          },
        };
      }

      test("unset_env is ignored by the adapter, so the options.env window still applies", () => {
        const verdict = evaluateAgenticSettleRule(unsetSeat({ unset_env: [KEY] }), {});
        expect(verdict).toMatchObject({ ok: false });
        expect(verdict.ok ? "" : verdict.message).toContain("1450000");
      });

      test("unsetEnv strips the window from every layer, as the adapter merge does", () => {
        expect(evaluateAgenticSettleRule(unsetSeat({ unsetEnv: [KEY] }), {})).toEqual({
          ok: true,
          applies: true,
          windowMs: 1_200_000,
          requestTimeoutMs: 85_000,
          wallClockMs: 1_500_000,
        });
        // Overlays and the inherited environment are stripped as well.
        const seat = unsetSeat({
          unsetEnv: [KEY],
          env_by_project: { p: { [KEY]: "1450000" } },
        });
        expect(evaluateAgenticSettleRule(seat, { [KEY]: "1450000" })).toMatchObject({
          ok: true,
          windowMs: 1_200_000,
        });
        // At config load, unsetEnv also settles what the inherited env could supply.
        const { env: _env, ...noEnv } = unsetSeat({ unsetEnv: [KEY] })["options"] as Record<
          string,
          unknown
        >;
        expect(resolveAgenticPostWindow(noEnv)).toEqual({ ok: true, windowMs: 1_200_000 });
      });

      test("unset_env does not stop an inherited or overlay window either", () => {
        const options = (unsetSeat({ unset_env: [KEY] })["options"] ?? {}) as Record<
          string,
          unknown
        >;
        const { env: _env, ...noEnv } = options;
        expect(resolveAgenticPostWindow(noEnv)).toMatchObject({ ok: false });
        expect(resolveAgenticPostWindow(noEnv, { [KEY]: "1450000" })).toEqual({
          ok: true,
          windowMs: 1_450_000,
        });
        expect(
          resolveAgenticPostWindow({ ...noEnv, env_by_project: { p: { [KEY]: "1450000" } } }, {}),
        ).toEqual({ ok: true, windowMs: 1_450_000 });
      });

      test("the adapter and the rule share one merge helper", () => {
        const seatOptions: Record<string, unknown> = { unsetEnv: [KEY, 7], unset_env: ["OTHER"] };
        const unset = stdioAcpUnsetEnv(seatOptions);
        expect([...unset]).toEqual([KEY]);
        expect(
          mergeSpawnEnvLayers(
            [{ [KEY]: "1", A: "inherited" }, { [KEY]: "2", A: "env" }, { A: "overlay" }],
            unset,
          ),
        ).toEqual({ A: "overlay" });
      });
    });

    test("a non-env launch refuses the window key anywhere in an argument", () => {
      const wrapped = {
        binary: "/bin/sh",
        args: ["-c", `exec env ${KEY}=1000000 bun x launch`],
        env: { [KEY]: "1000000" },
      };
      expect(resolveAgenticPostWindow(wrapped, {})).toMatchObject({
        ok: false,
        path: ["options", "args"],
      });
    });

    test("an env launch refuses the window key anywhere after the command word", () => {
      const wrapped = {
        binary: "/usr/bin/env",
        args: ["-i", "PATH=/usr/bin:/bin", "/bin/sh", "-c", `exec env ${KEY}=1450000 bun x`],
      };
      expect(resolveAgenticPostWindow(wrapped)).toMatchObject({ ok: false });
      const nested = {
        binary: "/usr/bin/env",
        args: ["-i", "/usr/bin/env", "-S", `A=1 ${KEY}=1450000 bun`],
      };
      expect(resolveAgenticPostWindow(nested)).toMatchObject({ ok: false });
    });

    test("an assignment env(1) never applies, or unparseable env options, are refused", () => {
      const late = {
        binary: "/usr/bin/env",
        args: ["-i", "/bin/sh", "launch.sh", `${KEY}=1000000`],
      };
      expect(resolveAgenticPostWindow(late)).toMatchObject({ ok: false });
      const split = { binary: "/usr/bin/env", args: ["-S", `${KEY}=1 /bin/sh`] };
      expect(resolveAgenticPostWindow(split)).toMatchObject({ ok: false });
      // Last leading assignment wins, as in env(1).
      const twice = {
        binary: "env",
        args: ["-i", `${KEY}=1000000`, `${KEY}=1100000`, "/bin/sh"],
      };
      expect(resolveAgenticPostWindow(twice)).toEqual({ ok: true, windowMs: 1_100_000 });
    });
  });
});
