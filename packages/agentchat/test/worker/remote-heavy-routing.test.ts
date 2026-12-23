import { describe, expect, test } from "bun:test";
import { dirname } from "node:path";

import { analyzeHeavyCommand } from "@src/worker/heavy-command-classifier.js";
import { routeRemoteHeavy } from "@src/worker/remote-heavy-routing.js";
import type { ResolvedRemoteHeavyConfig } from "@src/worker/testhost-executor.js";

const HEAVY_ARGV = ["bun", "test"];
const LIGHT_ARGV = ["echo", "hi"];
const HEAVY_ANALYSIS = analyzeHeavyCommand(HEAVY_ARGV);

if (HEAVY_ANALYSIS === null) {
  throw new Error("test fixture broken: bun test must classify as heavy");
}

function resolvedCfg(terminals: boolean): ResolvedRemoteHeavyConfig {
  return {
    terminals,
    backend: "llamactl",
    command: [],
    deadlineSlackMs: 0,
    reconciler: false,
  };
}

const routingOpts = { argv: LIGHT_ARGV, cwd: "/tmp", worktreeRoot: "/tmp" };

describe("routeRemoteHeavy under a disabled or missing remote config", () => {
  test("a null analysis is not_heavy even when cfg is null (must not read as remote_disabled)", async () => {
    const verdict = await routeRemoteHeavy({ ...routingOpts, argv: LIGHT_ARGV }, null, null);
    expect(verdict.kind).toBe("local");
    if (verdict.kind === "local") {
      expect(verdict.reason).toBe("not_heavy");
    }
  });

  test("a non-heavy command stays local with terminals disabled", async () => {
    const verdict = await routeRemoteHeavy(
      { ...routingOpts, argv: LIGHT_ARGV },
      null,
      resolvedCfg(false),
    );
    expect(verdict.kind).toBe("local");
    if (verdict.kind === "local") {
      expect(verdict.reason).toBe("not_heavy");
    }
  });

  test("a heavy command with terminals disabled is remote_disabled, not local execution", async () => {
    const verdict = await routeRemoteHeavy(
      { ...routingOpts, argv: HEAVY_ARGV },
      HEAVY_ANALYSIS,
      resolvedCfg(false),
    );
    expect(verdict.kind).toBe("local");
    if (verdict.kind === "local") {
      expect(verdict.reason).toBe("remote_disabled");
    }
  });

  test("a heavy command with cfg null is remote_disabled", async () => {
    const verdict = await routeRemoteHeavy(
      { ...routingOpts, argv: HEAVY_ARGV },
      HEAVY_ANALYSIS,
      null,
    );
    expect(verdict.kind).toBe("local");
    if (verdict.kind === "local") {
      expect(verdict.reason).toBe("remote_disabled");
    }
  });

  test("a heavy in-worktree command with terminals enabled routes remote", async () => {
    const bunDir = Bun.which("bun");
    const verdict = await routeRemoteHeavy(
      {
        ...routingOpts,
        argv: HEAVY_ARGV,
        ...(bunDir !== null ? { path: dirname(bunDir) } : {}),
      },
      HEAVY_ANALYSIS,
      resolvedCfg(true),
    );
    expect(verdict.kind).toBe("remote");
  });
});
