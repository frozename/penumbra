import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ToolCallContext } from "@src/sdk/adapter.js";
import type { IsolationEvent } from "@src/worker/isolation-policy.js";
import { DEFAULT_SANDBOX_CONFIG } from "@src/worker/sandbox-config.js";
import type { ResolvedRemoteHeavyConfig } from "@src/worker/testhost-executor.js";
import {
  WriteToolsExecutor,
  type WriteToolsExecutorOpts,
} from "@src/worker/write-tools-executor.js";

const CTX: ToolCallContext = {
  toolName: "terminal.create",
  rawInput: {},
  dispatchId: "h1",
};

const noop = (): void => {
  // silent logger
};

const SILENT_LOGGER: WriteToolsExecutorOpts["logger"] = {
  warn: noop,
  info: noop,
  debug: noop,
  error: noop,
};

const HEAVY_ARGV = ["bash", "-c", "touch ran; eslint . ; exit 0"];

function terminalsDisabled(): ResolvedRemoteHeavyConfig {
  return {
    terminals: false,
    backend: "llamactl",
    command: [],
    deadlineSlackMs: 0,
    reconciler: false,
  };
}

async function withExecutor(
  fn: (ctx: {
    executor: WriteToolsExecutor;
    events: IsolationEvent[];
    worktreeRoot: string;
  }) => Promise<void>,
  extras: {
    isolationRequirement?: "t1_required";
    remoteHeavy?: () => ResolvedRemoteHeavyConfig | null;
  } = {},
): Promise<void> {
  const worktreeRoot = await mkdtemp(join(tmpdir(), "wte-isolation-"));
  const events: IsolationEvent[] = [];
  const opts: WriteToolsExecutorOpts = {
    worktreeRoot,
    permissionCallback: (): Promise<"approve"> => Promise.resolve("approve"),
    auditEmitter: {
      emit: (): Promise<void> => Promise.resolve(),
    },
    sandboxConfig: { ...DEFAULT_SANDBOX_CONFIG },
    logger: SILENT_LOGGER,
    handoffId: "h1",
    dispatchId: "h1",
    isolationEvents: (event) => {
      events.push(event);
    },
    ...(extras.isolationRequirement === undefined
      ? {}
      : { isolationRequirement: extras.isolationRequirement }),
    ...(extras.remoteHeavy === undefined ? {} : { remoteHeavy: extras.remoteHeavy }),
  };
  const executor = new WriteToolsExecutor(opts);
  try {
    await fn({ executor, events, worktreeRoot });
  } finally {
    await executor.dispose();
    await rm(worktreeRoot, { recursive: true, force: true });
  }
}

describe("WriteToolsExecutor isolation threading", () => {
  test("a t1_required handoff blocks a heavy command when no isolated lease exists", async () => {
    await withExecutor(
      async ({ executor, events, worktreeRoot }) => {
        const { terminal_id } = await executor.terminalCreate({ argv: HEAVY_ARGV }, CTX);
        const { exit_status } = await executor.terminalWaitForExit({ terminal_id });

        expect(exit_status.exitCode).toBe(75);
        expect(existsSync(join(worktreeRoot, "ran"))).toBe(false);
        const blocked = events.filter((e) => e.kind === "sandbox.blocked");
        expect(blocked.length).toBe(1);
        if (blocked[0]?.kind === "sandbox.blocked") {
          expect(typeof blocked[0].meta.reason).toBe("string");
          expect(blocked[0].meta.state).toBe("blocked_isolation");
        }
      },
      {
        isolationRequirement: "t1_required",
        remoteHeavy: (): ResolvedRemoteHeavyConfig | null => terminalsDisabled(),
      },
    );
  });

  test("a handoff without a requirement keeps the historical host fallback", async () => {
    await withExecutor(
      async ({ executor, events, worktreeRoot }) => {
        const { terminal_id } = await executor.terminalCreate({ argv: HEAVY_ARGV }, CTX);
        const { exit_status } = await executor.terminalWaitForExit({ terminal_id });

        expect(exit_status.exitCode).toBe(0);
        expect(existsSync(join(worktreeRoot, "ran"))).toBe(true);
        expect(events.filter((e) => e.kind === "sandbox.blocked")).toHaveLength(0);
      },
      { remoteHeavy: (): ResolvedRemoteHeavyConfig | null => terminalsDisabled() },
    );
  });

  test("a non-heavy command still runs locally under a t1_required handoff", async () => {
    await withExecutor(
      async ({ executor, events, worktreeRoot }) => {
        const { terminal_id } = await executor.terminalCreate(
          { argv: ["bash", "-c", "touch ran"] },
          CTX,
        );
        const { exit_status } = await executor.terminalWaitForExit({ terminal_id });

        expect(exit_status.exitCode).toBe(0);
        expect(existsSync(join(worktreeRoot, "ran"))).toBe(true);
        expect(events).toHaveLength(0);
      },
      {
        isolationRequirement: "t1_required",
        remoteHeavy: (): ResolvedRemoteHeavyConfig | null => terminalsDisabled(),
      },
    );
  });
});
