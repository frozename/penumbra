import { loadSqliteVec, migrate, type Services } from "@penumbra/core";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { WorkflowCtx } from "../src/ctx.js";
import type { WorkflowSpec } from "../src/schema.js";

import { buildWorkflowCtx } from "../src/ctx.js";
import { executeWorkflow } from "../src/exec.js";

if (process.platform === "darwin") {
  try {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  } catch {
    // already loaded
  }
}

function fakeServices(): Services {
  return {
    handoffReader: {
      getRootForConversation: () => null,
      getLatestForConversation: () => null,
    },
    chainReader: {
      getResponses: () => [],
    },
  } as unknown as Services;
}

test("markdown spec renders body with bundle and writes to file", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "exec-"));
  try {
    const spec: WorkflowSpec = {
      name: "demo",
      description: "demo",
      triggers: [{ kind: "manual" }],
      recall: [],
      output: [{ kind: "file", path: join(tmp, "out.md") }],
      run: { kind: "markdown-template", template: "# Out\n\n{{recall.git.log}}\n" },
    };
    const result = await executeWorkflow({
      spec,
      bundle: { byKey: { "git.log": "abc commit msg" }, warnings: [], estimatedTokens: 0 },
      storageRoot: tmp,
    });
    expect(result.outcome).toBe("success");
    expect(result.artifacts).toContain(join(tmp, "out.md"));
    expect(readFileSync(join(tmp, "out.md"), "utf8")).toContain("abc commit msg");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("ts spec runs fn and surfaces result", async () => {
  const spec: WorkflowSpec = {
    name: "tsdemo",
    description: "tsdemo",
    triggers: [{ kind: "manual" }],
    recall: [],
    output: [],
    run: { kind: "ts-function" },
  };
  const fn = (): Promise<{ note: string }> => Promise.resolve({ note: "ran" });
  const result = await executeWorkflow({
    spec,
    bundle: { byKey: {}, warnings: [], estimatedTokens: 0 },
    fn,
    storageRoot: "/tmp",
  });
  expect(result.outcome).toBe("success");
  expect(result.runResult).toEqual({ note: "ran" });
});

test("ts spec closes ctx.db handle after run", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "exec-"));
  let capturedDb: Database | null = null;
  try {
    const initialDb = new Database(join(tmp, "db.sqlite"));
    initialDb.close();
    const spec: WorkflowSpec = {
      name: "ts-db-close",
      description: "ts-db-close",
      triggers: [{ kind: "manual" }],
      recall: [],
      output: [],
      run: { kind: "ts-function" },
    };
    const ctx = buildWorkflowCtx({
      services: fakeServices(),
      cwd: tmp,
      storageRoot: tmp,
      project: "proj",
      agentchatConfig: {},
      chainStart: () =>
        new Response(JSON.stringify({ conversation_id: "conv", handoff_id: "hid" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    const fn = (workflowCtx: WorkflowCtx): Promise<{ ok: boolean }> => {
      const db = workflowCtx.db?.();
      expect(db?.query("SELECT 1 AS ok").get()).toEqual({ ok: 1 });
      capturedDb = db ?? null;
      return { ok: true } as unknown as Promise<{ ok: boolean }>;
    };

    const result = await executeWorkflow({
      spec,
      bundle: { byKey: {}, warnings: [], estimatedTokens: 0 },
      fn,
      ctx,
      storageRoot: tmp,
    });

    expect(result.outcome).toBe("success");
    expect(capturedDb).not.toBeNull();
    expect(() => capturedDb?.query("SELECT 1").get()).toThrow();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("ts fn throw → outcome=run_error", async () => {
  const spec: WorkflowSpec = {
    name: "tsdemo2",
    description: "tsdemo2",
    triggers: [{ kind: "manual" }],
    recall: [],
    output: [],
    run: { kind: "ts-function" },
  };
  const fn = (): Promise<never> => {
    throw new Error("boom");
  };
  const result = await executeWorkflow({
    spec,
    bundle: { byKey: {}, warnings: [], estimatedTokens: 0 },
    fn,
    storageRoot: "/tmp",
  });
  expect(result.outcome).toBe("run_error");
  expect(result.errorMessage).toContain("boom");
});

test("ts ctx.fileWrite result is captured as artifact", async () => {
  const spec: WorkflowSpec = {
    name: "ts-write",
    description: "ts-write",
    triggers: [{ kind: "manual" }],
    recall: [],
    output: [],
    run: { kind: "ts-function" },
  };

  const ctx = {
    dispatch: () => Promise.resolve({ conversation_id: "conv", handoff_id: "hid" }),
    awaitChain: () =>
      Promise.resolve({
        status: "completed" as const,
        final_agent: "codex",
        response_text: "ok",
      }),
    fileWrite: () => Promise.resolve("/tmp/workflow-out.txt"),
    config: {},
    cwd: "/tmp",
    storageRoot: "/tmp",
    project: "proj",
    args: {},
  } as unknown as WorkflowCtx;

  const fn = async (workflowCtx: WorkflowCtx): Promise<{ ok: boolean }> => {
    await workflowCtx.fileWrite("ignored.txt", "body");
    return { ok: true };
  };

  const result = await executeWorkflow({
    spec,
    bundle: { byKey: {}, warnings: [], estimatedTokens: 0 },
    fn,
    ctx,
    storageRoot: "/tmp",
  });

  expect(result.outcome).toBe("success");
  expect(result.artifacts).toContain("/tmp/workflow-out.txt");
});

test("blocking gate failure → outcome=gated_failure with evidence", async () => {
  const spec: WorkflowSpec = {
    name: "gated",
    description: "gated",
    triggers: [{ kind: "manual" }],
    recall: [],
    output: [],
    process_gates: ["verification-before-complete"],
    run: { kind: "markdown-template", template: "I think this works. Done." },
  };
  const result = await executeWorkflow({
    spec,
    bundle: { byKey: {}, warnings: [], estimatedTokens: 0 },
    storageRoot: "/tmp",
  });
  expect(result.outcome).toBe("gated_failure");
  expect(result.gateEvidence?.["verification-before-complete"]).toContain("think");
});

test("passing gate keeps success outcome", async () => {
  const spec: WorkflowSpec = {
    name: "gated-ok",
    description: "gated-ok",
    triggers: [{ kind: "manual" }],
    recall: [],
    output: [],
    process_gates: ["verification-before-complete"],
    run: { kind: "markdown-template", template: "I ran `bun test` and saw 12 pass. Done." },
  };
  const result = await executeWorkflow({
    spec,
    bundle: { byKey: {}, warnings: [], estimatedTokens: 0 },
    storageRoot: "/tmp",
  });
  expect(result.outcome).toBe("success");
});

test("spec listing unsatisfiable output kind → outcome=run_error (fail-closed)", async () => {
  for (const output of [{ kind: "commit" as const, message: "x" }, { kind: "dispatch" as const }]) {
    const spec: WorkflowSpec = {
      name: `unsat-${output.kind}`,
      description: "u",
      triggers: [{ kind: "manual" }],
      recall: [],
      output: [output],
      run: { kind: "markdown-template", template: "anything" },
    };
    const result = await executeWorkflow({
      spec,
      bundle: { byKey: {}, warnings: [], estimatedTokens: 0 },
      storageRoot: "/tmp",
    });
    expect(result.outcome).toBe("run_error");
    expect(result.errorMessage).toContain("output kinds the executor cannot satisfy");
    expect(result.errorMessage).toContain(output.kind);
    expect(result.artifacts).toEqual([]);
  }
});

test("spec listing unsatisfiable process_gate → outcome=run_error (fail-closed)", async () => {
  for (const gate of ["tdd", "brainstorm-first", "worktree-isolation"] as const) {
    const spec: WorkflowSpec = {
      name: `unsat-${gate}`,
      description: "u",
      triggers: [{ kind: "manual" }],
      recall: [],
      output: [],
      process_gates: [gate],
      run: { kind: "markdown-template", template: "anything" },
    };
    const result = await executeWorkflow({
      spec,
      bundle: { byKey: {}, warnings: [], estimatedTokens: 0 },
      storageRoot: "/tmp",
    });
    expect(result.outcome).toBe("run_error");
    expect(result.errorMessage).toContain("executor cannot satisfy");
    expect(result.errorMessage).toContain(gate);
    expect(result.artifacts).toEqual([]);
  }
});

test("required task sink failure → outcome=run_error (daemon unreachable)", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "exec-"));
  try {
    const spec: WorkflowSpec = {
      name: "task-required-fail",
      description: "t",
      triggers: [{ kind: "manual" }],
      recall: [],
      output: [{ kind: "task", prompt: "do thing" }],
      run: { kind: "markdown-template", template: "body" },
    };
    const result = await executeWorkflow({
      spec,
      bundle: { byKey: {}, warnings: [], estimatedTokens: 0 },
      storageRoot: tmp,
    });
    expect(result.outcome).toBe("run_error");
    expect(result.errorMessage).toContain("required output sink");
    expect(result.warnings.some((w) => w.includes("daemon port/token not found"))).toBe(true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("next-session-prompt with an empty body completes success with warnings preserved", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "exec-"));
  try {
    const spec: WorkflowSpec = {
      name: "next-session-prompt-empty",
      description: "n",
      triggers: [{ kind: "manual" }],
      recall: [],
      output: [{ kind: "next-session-prompt" }],
      run: { kind: "markdown-template", template: " \n\t " },
    };

    const result = await executeWorkflow({
      spec,
      bundle: { byKey: {}, warnings: [], estimatedTokens: 0 },
      storageRoot: tmp,
    });

    expect(result.outcome).toBe("success");
    expect(result.artifacts).toEqual([]);
    expect(result.warnings).toEqual([
      "output next-session-prompt: empty body — skipped write to preserve existing artifact",
    ]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("next-session-prompt write failure still returns outcome=run_error", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "exec-"));
  try {
    const storageRootFile = join(tmp, "not-a-directory");
    writeFileSync(storageRootFile, "occupied");
    const spec: WorkflowSpec = {
      name: "next-session-prompt-write-failure",
      description: "n",
      triggers: [{ kind: "manual" }],
      recall: [],
      output: [{ kind: "next-session-prompt" }],
      run: { kind: "markdown-template", template: "non-empty" },
    };

    const result = await executeWorkflow({
      spec,
      bundle: { byKey: {}, warnings: [], estimatedTokens: 0 },
      storageRoot: storageRootFile,
    });

    expect(result.outcome).toBe("run_error");
    expect(result.errorMessage).toContain("required output sink");
    expect(result.errorMessage).toContain("next-session-prompt");
    expect(result.warnings.length).toBeGreaterThan(0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("optional task sink failure → outcome=success with warning preserved", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "exec-"));
  try {
    const spec: WorkflowSpec = {
      name: "task-optional-fail",
      description: "t",
      triggers: [{ kind: "manual" }],
      recall: [],
      output: [{ kind: "task", prompt: "do thing", optional: true }],
      run: { kind: "markdown-template", template: "body" },
    };
    const result = await executeWorkflow({
      spec,
      bundle: { byKey: {}, warnings: [], estimatedTokens: 0 },
      storageRoot: tmp,
    });
    expect(result.outcome).toBe("success");
    expect(result.warnings.some((w) => w.includes("daemon port/token not found"))).toBe(true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("required observation sink failure → outcome=run_error", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "exec-"));
  try {
    const spec: WorkflowSpec = {
      name: "obs-required-fail",
      description: "o",
      triggers: [{ kind: "manual" }],
      recall: [],
      output: [{ kind: "observation" }],
      run: { kind: "markdown-template", template: "body" },
    };
    const result = await executeWorkflow({
      spec,
      bundle: { byKey: {}, warnings: [], estimatedTokens: 0 },
      storageRoot: tmp,
    });
    expect(result.outcome).toBe("run_error");
    expect(result.errorMessage).toContain("required output sink");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("optional observation sink failure → outcome=success", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "exec-"));
  try {
    const spec: WorkflowSpec = {
      name: "obs-optional-fail",
      description: "o",
      triggers: [{ kind: "manual" }],
      recall: [],
      output: [{ kind: "observation", optional: true }],
      run: { kind: "markdown-template", template: "body" },
    };
    const result = await executeWorkflow({
      spec,
      bundle: { byKey: {}, warnings: [], estimatedTokens: 0 },
      storageRoot: tmp,
    });
    expect(result.outcome).toBe("success");
    expect(result.warnings.some((w) => w.includes("daemon port/token not found"))).toBe(true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("required file sink blocked outside repo root → outcome=run_error", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "exec-"));
  try {
    const repoRoot = join(tmp, "repo");
    const spec: WorkflowSpec = {
      name: "file-required-fail",
      description: "f",
      triggers: [{ kind: "manual" }],
      recall: [],
      output: [{ kind: "file", path: join(tmp, "outside.md") }],
      run: { kind: "markdown-template", template: "body" },
    };
    const result = await executeWorkflow({
      spec,
      bundle: { byKey: {}, warnings: [], estimatedTokens: 0 },
      storageRoot: tmp,
      repoRoot,
    });
    expect(result.outcome).toBe("run_error");
    expect(result.errorMessage).toContain("required output sink");
    expect(result.errorMessage).toContain("file");
    expect(result.warnings.some((w) => w.includes("outside the allowed root"))).toBe(true);
    expect(result.artifacts).toEqual([]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("captureCtx wires capture and writes t0 + workflow_stats rows", async () => {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  const spec: WorkflowSpec = {
    name: "capture-demo",
    description: "d",
    triggers: [{ kind: "manual" }],
    recall: [],
    output: [],
    run: { kind: "markdown-template", template: "OK" },
  };
  await executeWorkflow({
    spec,
    bundle: { byKey: {}, warnings: [], estimatedTokens: 0 },
    storageRoot: "/tmp",
    captureCtx: { db, project: "p", sessionId: "s", userId: "u", machineId: "m" },
  });
  const stats = db
    .query("SELECT samples, successes FROM workflow_stats WHERE workflow_name='capture-demo'")
    .get() as { samples: number; successes: number };
  expect(stats.samples).toBe(1);
  expect(stats.successes).toBe(1);
});

// #713: executeWorkflow must forward the run's ambient isolation context onto
// the task sink so the daemon task-file route can inherit the requirement.
test("ambient isolation context reaches the task sink's task-file POST", async () => {
  const realFetch = globalThis.fetch;
  const tmp = mkdtempSync(join(tmpdir(), "exec-"));
  try {
    writeFileSync(join(tmp, "port"), "54321");
    writeFileSync(join(tmp, "token"), "test-token");
    let capturedHeaders: Record<string, string> | null = null;
    globalThis.fetch = ((
      _input: Parameters<typeof globalThis.fetch>[0],
      init?: Parameters<typeof globalThis.fetch>[1],
    ) => {
      capturedHeaders = init?.headers as Record<string, string> | null;
      return Promise.resolve(
        new Response(JSON.stringify({ task_id: "task-1" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
      );
    }) as typeof globalThis.fetch;

    const spec: WorkflowSpec = {
      name: "task-ambient",
      description: "t",
      triggers: [{ kind: "manual" }],
      recall: [],
      output: [{ kind: "task", prompt: "do thing" }],
      run: { kind: "markdown-template", template: "body" },
    };
    const result = await executeWorkflow({
      spec,
      bundle: { byKey: {}, warnings: [], estimatedTokens: 0 },
      storageRoot: tmp,
      ambientHandoffId: "h-ambient",
      ambientIsolationRequirement: "t1_required",
    });
    expect(result.outcome).toBe("success");
    const headers = capturedHeaders as Record<string, string> | null;
    expect(headers?.["x-penumbra-handoff-id"]).toBe("h-ambient");
  } finally {
    globalThis.fetch = realFetch;
    rmSync(tmp, { recursive: true, force: true });
  }
});
