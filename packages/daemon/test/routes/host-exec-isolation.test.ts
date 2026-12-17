import { applySchema, buildServices, loadSqliteVec, type Services } from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { worktreesExecRoute } from "@src/routes/fs.js";
import { permissionsDecideRoute } from "@src/routes/permissions.js";
import { createDaemonFetchHandler } from "@src/serve.js";
import {
  type RunCommandInput,
  type RunCommandResult,
  ShellSessionPool,
} from "@src/services/shell-session-pool.js";

process.env["PENUMBRA_DAEMON_REQUIRE_EXPLICIT_PROJECT_ID"] = "";

if (process.platform === "darwin") {
  try {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  } catch {
    // best-effort: fall back to default sqlite when the homebrew build is missing
  }
}

type RuntimeShellConfig = ConstructorParameters<typeof ShellSessionPool>[0]["config"];

interface ShellErrorBody {
  error: { code: string };
}

async function readError<T extends ShellErrorBody>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

function makeShellConfig(): RuntimeShellConfig {
  return {
    enabled: true,
    maxSessionsPerHandoff: 4,
    maxConcurrentRunsPerSession: 1,
    maxSessionIdleMs: 600000,
    maxCommandDurationMs: 5000,
    outputByteLimit: 16384,
    redactOutput: true,
    unsetEnv: [],
    dangerousCommandsForAgent: (): string[] => [],
    redactOutputForAgent: (): boolean => true,
  };
}

const START_ISO = "2026-05-20T00:00:00Z";

function insertHandoff(
  db: Database,
  opts: { handoff_id: string; to_agent: string; status: string; conversation_id: string },
): void {
  db.prepare(
    `INSERT INTO handoffs (handoff_id, ts, conversation_id, from_agent, to_agent, message, status)
     VALUES (?, ?, ?, 'maestro', ?, 'task', ?)`,
  ).run(opts.handoff_id, START_ISO, opts.conversation_id, opts.to_agent, opts.status);
}

function recordRequirement(
  services: Services,
  handoff_id: string,
  requirement: "none" | "t1_required",
): void {
  services.dispatchEventLog.record({
    handoff_id,
    source: "daemon",
    kind: "dispatch.isolation_requirement",
    ts: START_ISO,
    meta: { requirement },
  });
}

const cleanups: (() => void)[] = [];
const pools: ShellSessionPool[] = [];

afterEach(async () => {
  await Promise.allSettled(pools.map((pool) => pool.shutdown()));
  pools.length = 0;
  for (const cleanup of cleanups.splice(0)) cleanup();
});

interface Setup {
  db: Database;
  services: Services;
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  commandsRun: string[];
  worktreeDir: string;
}

function makeSetup(): Setup {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  applySchema(db);
  const worktreeDir = mkdtempSync(join(tmpdir(), "host-exec-isolation-"));
  cleanups.push(() => {
    rmSync(worktreeDir, { recursive: true, force: true });
  });
  const services = buildServices({
    env: {},
    input: {},
    storageRoot: join(worktreeDir, "storage"),
    db,
    embedder: new TestEmbedder({ dim: 384 }),
  });

  const commandsRun: string[] = [];
  const pool = new ShellSessionPool({
    config: makeShellConfig(),
    uuid: (() => {
      let i = 0;
      return (): string => `sess-${String(++i)}`;
    })(),
  });
  pools.push(pool);
  const originalRun = pool.runCommand.bind(pool);
  pool.runCommand = async (input: RunCommandInput): Promise<RunCommandResult> => {
    commandsRun.push(input.command);
    return await originalRun(input);
  };

  const testServices = services as unknown as {
    shellSessionPool: ShellSessionPool;
    shellConfig: RuntimeShellConfig;
    agentchatConfig: unknown;
    worktreeManager: unknown;
  };
  testServices.shellSessionPool = pool;
  testServices.shellConfig = makeShellConfig();
  testServices.agentchatConfig = {
    agents: [{ name: "claude-acp-sonnet", auto_approve_to: ["shell_run"] }],
  };
  testServices.worktreeManager = {
    getWorktree: (): { path: string } | null => ({ path: worktreeDir }),
  };

  const handler = createDaemonFetchHandler({ services, token: "tok" });
  return {
    db,
    services,
    commandsRun,
    worktreeDir,
    fetch: (input, init) => handler(new Request(input, init)),
  };
}

const AUTH: Record<string, string> = { authorization: "Bearer tok" };
const BASE = "http://x";

function ambient(header: Record<string, string>): Record<string, string> {
  return { ...AUTH, ...header };
}

describe("shell/run — #713 isolation enforcement", () => {
  it("refuses a t1_required handoff with 409 and never spawns", async () => {
    const { db, services, fetch, commandsRun } = makeSetup();
    insertHandoff(db, {
      handoff_id: "h-t1",
      to_agent: "claude-acp-sonnet",
      status: "dispatched",
      conversation_id: "conv-t1",
    });
    recordRequirement(services, "h-t1", "t1_required");

    const res = await fetch(`${BASE}/shell/run`, {
      method: "POST",
      headers: AUTH,
      body: JSON.stringify({
        handoff_id: "h-t1",
        agent_name: "claude-acp-sonnet",
        command: "echo HOSTEXEC",
      }),
    });

    expect(res.status).toBe(409);
    const body = await readError<ShellErrorBody>(res);
    expect(body.error.code).toBe("isolation_required");
    expect(commandsRun).toHaveLength(0);
  });

  it("refuses a t1 ambient header targeting an unconstrained handoff", async () => {
    const { db, services, fetch, commandsRun } = makeSetup();
    insertHandoff(db, {
      handoff_id: "h-t1",
      to_agent: "claude-acp-sonnet",
      status: "dispatched",
      conversation_id: "conv-t1",
    });
    insertHandoff(db, {
      handoff_id: "h-free",
      to_agent: "claude-acp-sonnet",
      status: "dispatched",
      conversation_id: "conv-free",
    });
    recordRequirement(services, "h-t1", "t1_required");

    const res = await fetch(`${BASE}/shell/run`, {
      method: "POST",
      headers: ambient({ "x-penumbra-handoff-id": "h-t1" }),
      body: JSON.stringify({
        handoff_id: "h-free",
        agent_name: "claude-acp-sonnet",
        command: "echo HOSTEXEC",
      }),
    });

    expect(res.status).toBe(409);
    const body = await readError<ShellErrorBody>(res);
    expect(body.error.code).toBe("isolation_required");
    expect(commandsRun).toHaveLength(0);
  });

  it("control: an unconstrained handoff with no ambient header still runs", async () => {
    const { db, fetch, commandsRun } = makeSetup();
    insertHandoff(db, {
      handoff_id: "h-free",
      to_agent: "claude-acp-sonnet",
      status: "dispatched",
      conversation_id: "conv-free",
    });

    const res = await fetch(`${BASE}/shell/run`, {
      method: "POST",
      headers: AUTH,
      body: JSON.stringify({
        handoff_id: "h-free",
        agent_name: "claude-acp-sonnet",
        command: "echo ok",
      }),
    });

    expect(res.status).toBe(200);
    expect(commandsRun).toEqual(["echo ok"]);
  });

  it("control: a 'none' ambient header does not constrain shell_run", async () => {
    const { db, services, fetch, commandsRun } = makeSetup();
    insertHandoff(db, {
      handoff_id: "h-none",
      to_agent: "claude-acp-sonnet",
      status: "dispatched",
      conversation_id: "conv-none",
    });
    insertHandoff(db, {
      handoff_id: "h-free",
      to_agent: "claude-acp-sonnet",
      status: "dispatched",
      conversation_id: "conv-free",
    });
    recordRequirement(services, "h-none", "none");

    const res = await fetch(`${BASE}/shell/run`, {
      method: "POST",
      headers: ambient({ "x-penumbra-handoff-id": "h-none" }),
      body: JSON.stringify({
        handoff_id: "h-free",
        agent_name: "claude-acp-sonnet",
        command: "echo ok",
      }),
    });

    expect(res.status).toBe(200);
    expect(commandsRun).toEqual(["echo ok"]);
  });
});

describe("worktrees exec — #713 isolation enforcement", () => {
  function execRequest(command: string, headers: Record<string, string> = {}): Request {
    return new Request(`${BASE}/worktrees/h-free/exec`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ command }),
    });
  }

  it("refuses a t1_required handoff with 409 and never spawns", async () => {
    const { db, services, worktreeDir } = makeSetup();
    insertHandoff(db, {
      handoff_id: "h-free",
      to_agent: "claude-acp-sonnet",
      status: "dispatched",
      conversation_id: "conv-free",
    });
    recordRequirement(services, "h-free", "t1_required");
    const marker = join(worktreeDir, "host-exec-marker");

    const res = await worktreesExecRoute(execRequest(`touch ${marker}`), "h-free", services);

    expect(res.status).toBe(409);
    const body = await readError<ShellErrorBody>(res);
    expect(body.error.code).toBe("isolation_required");
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses a t1 ambient header targeting an unconstrained handoff", async () => {
    const { db, services, worktreeDir } = makeSetup();
    insertHandoff(db, {
      handoff_id: "h-t1",
      to_agent: "claude-acp-sonnet",
      status: "dispatched",
      conversation_id: "conv-t1",
    });
    insertHandoff(db, {
      handoff_id: "h-free",
      to_agent: "claude-acp-sonnet",
      status: "dispatched",
      conversation_id: "conv-free",
    });
    recordRequirement(services, "h-t1", "t1_required");
    const marker = join(worktreeDir, "host-exec-marker");

    const res = await worktreesExecRoute(
      execRequest(`touch ${marker}`, { "x-penumbra-handoff-id": "h-t1" }),
      "h-free",
      services,
    );

    expect(res.status).toBe(409);
    const body = await readError<ShellErrorBody>(res);
    expect(body.error.code).toBe("isolation_required");
    expect(existsSync(marker)).toBe(false);
  });

  it("control: an unconstrained exec still runs", async () => {
    const { db, services, worktreeDir } = makeSetup();
    insertHandoff(db, {
      handoff_id: "h-free",
      to_agent: "claude-acp-sonnet",
      status: "dispatched",
      conversation_id: "conv-free",
    });
    const marker = join(worktreeDir, "host-exec-marker");

    const res = await worktreesExecRoute(execRequest(`touch ${marker}`), "h-free", services);

    expect(res.status).toBe(200);
    expect(existsSync(marker)).toBe(true);
  });

  it("control: a 'none' ambient header does not constrain exec", async () => {
    const { db, services, worktreeDir } = makeSetup();
    insertHandoff(db, {
      handoff_id: "h-none",
      to_agent: "claude-acp-sonnet",
      status: "dispatched",
      conversation_id: "conv-none",
    });
    insertHandoff(db, {
      handoff_id: "h-free",
      to_agent: "claude-acp-sonnet",
      status: "dispatched",
      conversation_id: "conv-free",
    });
    recordRequirement(services, "h-none", "none");
    const marker = join(worktreeDir, "host-exec-marker");

    const res = await worktreesExecRoute(
      execRequest(`touch ${marker}`, { "x-penumbra-handoff-id": "h-none" }),
      "h-free",
      services,
    );

    expect(res.status).toBe(200);
    expect(existsSync(marker)).toBe(true);
  });
});

describe("permissions decide — #713 self-approval refusal", () => {
  function seedPermission(
    services: Services,
    opts: { permission_id: string; parent_handoff_id: string; conversation_id: string },
  ): void {
    services.permissionWriter.create({
      permission_id: opts.permission_id,
      parent_handoff_id: opts.parent_handoff_id,
      conversation_id: opts.conversation_id,
      agent_name: "claude-acp-sonnet",
      tool_name: "shell_run",
      raw_input: { command: "echo hi" },
      ttl_seconds: 300,
      now: new Date(START_ISO),
    });
  }

  function decideRequest(headers: Record<string, string> = {}): Request {
    return new Request(`${BASE}/permissions/perm-1/decide`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ decision: "approve" }),
    });
  }

  it("refuses a t1 ambient deciding a permission for its own handoff", async () => {
    const { db, services } = makeSetup();
    insertHandoff(db, {
      handoff_id: "h-t1",
      to_agent: "claude-acp-sonnet",
      status: "dispatched",
      conversation_id: "conv-t1",
    });
    recordRequirement(services, "h-t1", "t1_required");
    seedPermission(services, {
      permission_id: "perm-1",
      parent_handoff_id: "h-t1",
      conversation_id: "conv-t1",
    });

    const res = await permissionsDecideRoute(
      decideRequest({ "x-penumbra-handoff-id": "h-t1" }),
      "perm-1",
      services,
    );

    expect(res.status).toBe(409);
    const body = await readError<ShellErrorBody>(res);
    expect(body.error.code).toBe("isolation_required");
    expect(services.permissionReader.get("perm-1")?.status).toBe("pending");
  });

  it("refuses a t1 ambient deciding a permission in its own conversation", async () => {
    const { db, services } = makeSetup();
    insertHandoff(db, {
      handoff_id: "h-t1",
      to_agent: "claude-acp-sonnet",
      status: "dispatched",
      conversation_id: "conv-t1",
    });
    recordRequirement(services, "h-t1", "t1_required");
    seedPermission(services, {
      permission_id: "perm-1",
      parent_handoff_id: "h-other",
      conversation_id: "conv-t1",
    });

    const res = await permissionsDecideRoute(
      decideRequest({ "x-penumbra-handoff-id": "h-t1" }),
      "perm-1",
      services,
    );

    expect(res.status).toBe(409);
    expect(services.permissionReader.get("perm-1")?.status).toBe("pending");
  });

  it("control: a caller with no ambient header still decides", async () => {
    const { db, services } = makeSetup();
    insertHandoff(db, {
      handoff_id: "h-t1",
      to_agent: "claude-acp-sonnet",
      status: "dispatched",
      conversation_id: "conv-t1",
    });
    recordRequirement(services, "h-t1", "t1_required");
    seedPermission(services, {
      permission_id: "perm-1",
      parent_handoff_id: "h-t1",
      conversation_id: "conv-t1",
    });

    const res = await permissionsDecideRoute(decideRequest(), "perm-1", services);

    expect(res.status).toBe(200);
    expect(services.permissionReader.get("perm-1")?.status).toBe("approved");
  });

  it("control: an ambient header for an unrelated unconstrained handoff still decides", async () => {
    const { db, services } = makeSetup();
    insertHandoff(db, {
      handoff_id: "h-t1",
      to_agent: "claude-acp-sonnet",
      status: "dispatched",
      conversation_id: "conv-t1",
    });
    insertHandoff(db, {
      handoff_id: "h-free",
      to_agent: "claude-acp-sonnet",
      status: "dispatched",
      conversation_id: "conv-free",
    });
    recordRequirement(services, "h-t1", "t1_required");
    seedPermission(services, {
      permission_id: "perm-1",
      parent_handoff_id: "h-t1",
      conversation_id: "conv-t1",
    });

    const res = await permissionsDecideRoute(
      decideRequest({ "x-penumbra-handoff-id": "h-free" }),
      "perm-1",
      services,
    );

    expect(res.status).toBe(200);
    expect(services.permissionReader.get("perm-1")?.status).toBe("approved");
  });
});
