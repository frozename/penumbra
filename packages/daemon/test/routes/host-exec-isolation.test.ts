import { applySchema, buildServices, loadSqliteVec, type Services } from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { setPrincipalForTest } from "@src/auth.js";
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
  opts: {
    handoff_id: string;
    to_agent: string;
    status: string;
    conversation_id: string;
    parent_handoff_id?: string | null;
    worker_id?: string | null;
  },
): void {
  db.prepare(
    `INSERT INTO handoffs (handoff_id, ts, conversation_id, from_agent, to_agent, message, status,
                           parent_handoff_id, worker_id)
     VALUES (?, ?, ?, 'maestro', ?, 'task', ?, ?, ?)`,
  ).run(
    opts.handoff_id,
    START_ISO,
    opts.conversation_id,
    opts.to_agent,
    opts.status,
    opts.parent_handoff_id ?? null,
    opts.worker_id ?? null,
  );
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
    agents: [{ name: "test-acp-agent", auto_approve_to: ["shell_run"] }],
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
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-t1",
    });
    recordRequirement(services, "h-t1", "t1_required");

    const res = await fetch(`${BASE}/shell/run`, {
      method: "POST",
      headers: AUTH,
      body: JSON.stringify({
        handoff_id: "h-t1",
        agent_name: "test-acp-agent",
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
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-t1",
    });
    insertHandoff(db, {
      handoff_id: "h-free",
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-free",
    });
    recordRequirement(services, "h-t1", "t1_required");

    const res = await fetch(`${BASE}/shell/run`, {
      method: "POST",
      headers: ambient({ "x-penumbra-handoff-id": "h-t1" }),
      body: JSON.stringify({
        handoff_id: "h-free",
        agent_name: "test-acp-agent",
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
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-free",
    });

    const res = await fetch(`${BASE}/shell/run`, {
      method: "POST",
      headers: AUTH,
      body: JSON.stringify({
        handoff_id: "h-free",
        agent_name: "test-acp-agent",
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
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-none",
    });
    insertHandoff(db, {
      handoff_id: "h-free",
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-free",
    });
    recordRequirement(services, "h-none", "none");

    const res = await fetch(`${BASE}/shell/run`, {
      method: "POST",
      headers: ambient({ "x-penumbra-handoff-id": "h-none" }),
      body: JSON.stringify({
        handoff_id: "h-free",
        agent_name: "test-acp-agent",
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
      to_agent: "test-acp-agent",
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
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-t1",
    });
    insertHandoff(db, {
      handoff_id: "h-free",
      to_agent: "test-acp-agent",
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
      to_agent: "test-acp-agent",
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
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-none",
    });
    insertHandoff(db, {
      handoff_id: "h-free",
      to_agent: "test-acp-agent",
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
      agent_name: "test-acp-agent",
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
      to_agent: "test-acp-agent",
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
      to_agent: "test-acp-agent",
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

  // #713 r10: chain_start gives a child handoff a fresh conversation, so the
  // conversation check alone misses parent/child self-approval. The guard now
  // walks the parent_handoff_id chain in both directions.
  it("refuses a t1 ambient deciding a permission for its parent's child in another conversation", async () => {
    const { db, services } = makeSetup();
    insertHandoff(db, {
      handoff_id: "h-parent",
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-parent",
    });
    insertHandoff(db, {
      handoff_id: "h-child",
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-child",
      parent_handoff_id: "h-parent",
    });
    recordRequirement(services, "h-parent", "t1_required");
    // chain_start inherits the parent's requirement onto the child, so the
    // child ambient is t1 too.
    recordRequirement(services, "h-child", "t1_required");
    // The row's conversation is the PARENT's, not the ambient's own, so the
    // lineage walk — not sameConversation — is what refuses this decision.
    seedPermission(services, {
      permission_id: "perm-1",
      parent_handoff_id: "h-parent",
      conversation_id: "conv-parent",
    });

    const res = await permissionsDecideRoute(
      decideRequest({ "x-penumbra-handoff-id": "h-child" }),
      "perm-1",
      services,
    );

    expect(res.status).toBe(409);
    const body = await readError<ShellErrorBody>(res);
    expect(body.error.code).toBe("isolation_required");
    expect(services.permissionReader.get("perm-1")?.status).toBe("pending");
  });

  it("refuses a t1 ambient deciding a permission several generations down its chain", async () => {
    const { db, services } = makeSetup();
    insertHandoff(db, {
      handoff_id: "h-root",
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-root",
    });
    insertHandoff(db, {
      handoff_id: "h-child",
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-child",
      parent_handoff_id: "h-root",
    });
    insertHandoff(db, {
      handoff_id: "h-grandchild",
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-grandchild",
      parent_handoff_id: "h-child",
    });
    recordRequirement(services, "h-root", "t1_required");
    seedPermission(services, {
      permission_id: "perm-1",
      parent_handoff_id: "h-grandchild",
      conversation_id: "conv-grandchild",
    });

    const res = await permissionsDecideRoute(
      decideRequest({ "x-penumbra-handoff-id": "h-root" }),
      "perm-1",
      services,
    );

    expect(res.status).toBe(409);
    expect(services.permissionReader.get("perm-1")?.status).toBe("pending");
  });

  // #713 r11: siblings share the chain root even though neither is an
  // ancestor of the other — a sibling must not decide the other's row.
  it("refuses a t1 ambient deciding a permission for a sibling handoff in another conversation", async () => {
    const { db, services } = makeSetup();
    insertHandoff(db, {
      handoff_id: "h-parent",
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-parent",
    });
    insertHandoff(db, {
      handoff_id: "h-sib-a",
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-a",
      parent_handoff_id: "h-parent",
    });
    insertHandoff(db, {
      handoff_id: "h-sib-b",
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-b",
      parent_handoff_id: "h-parent",
    });
    recordRequirement(services, "h-sib-a", "t1_required");
    seedPermission(services, {
      permission_id: "perm-1",
      parent_handoff_id: "h-sib-b",
      conversation_id: "conv-b",
    });

    const res = await permissionsDecideRoute(
      decideRequest({ "x-penumbra-handoff-id": "h-sib-a" }),
      "perm-1",
      services,
    );

    expect(res.status).toBe(409);
    const body = await readError<ShellErrorBody>(res);
    expect(body.error.code).toBe("isolation_required");
    expect(services.permissionReader.get("perm-1")?.status).toBe("pending");
  });

  it("control: a t1 ambient still decides an unrelated handoff's permission", async () => {
    const { db, services } = makeSetup();
    insertHandoff(db, {
      handoff_id: "h-t1",
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-t1",
    });
    insertHandoff(db, {
      handoff_id: "h-other",
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-other",
    });
    recordRequirement(services, "h-t1", "t1_required");
    seedPermission(services, {
      permission_id: "perm-1",
      parent_handoff_id: "h-other",
      conversation_id: "conv-other",
    });

    const res = await permissionsDecideRoute(
      decideRequest({ "x-penumbra-handoff-id": "h-t1" }),
      "perm-1",
      services,
    );

    expect(res.status).toBe(200);
    expect(services.permissionReader.get("perm-1")?.status).toBe("approved");
  });

  // #713 r10: the worker-held requirement counts too — a worker principal
  // that holds one t1 dispatch is constrained even when the request declares
  // a different, unconstrained ambient handoff.
  it("refuses a worker holding a t1 dispatch deciding a permission for its other held handoff", async () => {
    const { db, services } = makeSetup();
    insertHandoff(db, {
      handoff_id: "h-held-t1",
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-held-t1",
      worker_id: "w-holder",
    });
    insertHandoff(db, {
      handoff_id: "h-held-free",
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-held-free",
      worker_id: "w-holder",
    });
    recordRequirement(services, "h-held-t1", "t1_required");
    seedPermission(services, {
      permission_id: "perm-1",
      parent_handoff_id: "h-held-t1",
      conversation_id: "conv-held-t1",
    });

    const req = decideRequest({ "x-penumbra-handoff-id": "h-held-free" });
    setPrincipalForTest(req, { kind: "worker", worker_id: "w-holder", token_hash: "h" });
    const res = await permissionsDecideRoute(req, "perm-1", services);

    expect(res.status).toBe(409);
    const body = await readError<ShellErrorBody>(res);
    expect(body.error.code).toBe("isolation_required");
    expect(services.permissionReader.get("perm-1")?.status).toBe("pending");
  });

  it("control: a worker holding a t1 dispatch still decides an unrelated permission", async () => {
    const { db, services } = makeSetup();
    insertHandoff(db, {
      handoff_id: "h-held-t1",
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-held-t1",
      worker_id: "w-holder",
    });
    insertHandoff(db, {
      handoff_id: "h-held-free",
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-held-free",
      worker_id: "w-holder",
    });
    recordRequirement(services, "h-held-t1", "t1_required");
    seedPermission(services, {
      permission_id: "perm-1",
      parent_handoff_id: "h-unrelated",
      conversation_id: "conv-unrelated",
    });

    const req = decideRequest({ "x-penumbra-handoff-id": "h-held-free" });
    setPrincipalForTest(req, { kind: "worker", worker_id: "w-holder", token_hash: "h" });
    const res = await permissionsDecideRoute(req, "perm-1", services);

    expect(res.status).toBe(200);
    expect(services.permissionReader.get("perm-1")?.status).toBe("approved");
  });

  it("control: a caller with no ambient header still decides", async () => {
    const { db, services } = makeSetup();
    insertHandoff(db, {
      handoff_id: "h-t1",
      to_agent: "test-acp-agent",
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
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-t1",
    });
    insertHandoff(db, {
      handoff_id: "h-free",
      to_agent: "test-acp-agent",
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

  // #713 r12: chain_start.parent_handoff_id is caller-chosen, so a t1 ambient
  // could unlink its own child and approve its permission through the side
  // door. The row's own recorded requirement now decides, whatever the
  // lineage.
  it("refuses a t1 ambient deciding an unlinked t1 child's permission", async () => {
    const { db, services } = makeSetup();
    insertHandoff(db, {
      handoff_id: "h-amb",
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-amb",
    });
    // The child deliberately carries no parent link — chain_start accepts
    // that, and the lineage walk cannot see it.
    insertHandoff(db, {
      handoff_id: "h-unlinked",
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-unlinked",
      parent_handoff_id: null,
    });
    recordRequirement(services, "h-amb", "t1_required");
    recordRequirement(services, "h-unlinked", "t1_required");
    seedPermission(services, {
      permission_id: "perm-1",
      parent_handoff_id: "h-unlinked",
      conversation_id: "conv-unlinked",
    });

    const res = await permissionsDecideRoute(
      decideRequest({ "x-penumbra-handoff-id": "h-amb" }),
      "perm-1",
      services,
    );

    expect(res.status).toBe(409);
    const body = await readError<ShellErrorBody>(res);
    expect(body.error.code).toBe("isolation_required");
    expect(services.permissionReader.get("perm-1")?.status).toBe("pending");
  });

  it("refuses a t1 ambient deciding a t1 row under an unrelated parent", async () => {
    const { db, services } = makeSetup();
    insertHandoff(db, {
      handoff_id: "h-amb",
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-amb",
    });
    insertHandoff(db, {
      handoff_id: "h-t0-parent",
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-t0-parent",
    });
    insertHandoff(db, {
      handoff_id: "h-t1-child",
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-t1-child",
      parent_handoff_id: "h-t0-parent",
    });
    recordRequirement(services, "h-amb", "t1_required");
    recordRequirement(services, "h-t1-child", "t1_required");
    seedPermission(services, {
      permission_id: "perm-1",
      parent_handoff_id: "h-t1-child",
      conversation_id: "conv-t1-child",
    });

    const res = await permissionsDecideRoute(
      decideRequest({ "x-penumbra-handoff-id": "h-amb" }),
      "perm-1",
      services,
    );

    expect(res.status).toBe(409);
    expect(services.permissionReader.get("perm-1")?.status).toBe("pending");
  });

  it("control: a t0 ambient still approves a t1 child's permission", async () => {
    const { db, services } = makeSetup();
    insertHandoff(db, {
      handoff_id: "h-maestro",
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-maestro",
    });
    insertHandoff(db, {
      handoff_id: "h-child",
      to_agent: "test-acp-agent",
      status: "dispatched",
      conversation_id: "conv-child",
      parent_handoff_id: "h-maestro",
    });
    // The maestro's own ambient records no requirement (t0); only its child
    // is constrained.
    recordRequirement(services, "h-child", "t1_required");
    seedPermission(services, {
      permission_id: "perm-1",
      parent_handoff_id: "h-child",
      conversation_id: "conv-child",
    });

    const res = await permissionsDecideRoute(
      decideRequest({ "x-penumbra-handoff-id": "h-maestro" }),
      "perm-1",
      services,
    );

    expect(res.status).toBe(200);
    expect(services.permissionReader.get("perm-1")?.status).toBe("approved");
  });
});

// #713 r12: rows written before the draft-id canonicalization landed can
// sit in t0_events with an uppercase draft id, while the canonical reader,
// the observations route and the recovery sweeper all resolve ids by their
// lowercase form. These tests pin the case-insensitive lookups: removing
// the canonicalization in either the sweeper or the writer fails here.
const UPPER_DRAFT_ID = "AAAAAAAA-1111-4111-8111-111111111111";
const CANONICAL_DRAFT_ID = UPPER_DRAFT_ID.toLowerCase();

function insertLegacyDraftRow(
  db: Database,
  input: { event_id: string; ts: string; ingest_ts: string; event_type: string; payload: unknown },
): void {
  db.run(
    `INSERT INTO t0_events(event_id, ts, ingest_ts, source, project_id, user_id, machine_id, event_type, lane, payload_json)
     VALUES (?, ?, ?, 'mcp', 'p1', 'u', 'm', ?, 'unknown', ?)`,
    [input.event_id, input.ts, input.ingest_ts, input.event_type, JSON.stringify(input.payload)],
  );
}

describe("case-insensitive draft id recovery (#713 r12)", () => {
  it("a lowercase canonical post finds and is refused against an uppercase stored draft", async () => {
    const { db, services } = makeSetup();
    recordRequirement(services, "h-t1", "t1_required");
    insertLegacyDraftRow(db, {
      event_id: "legacy-upper-draft",
      ts: START_ISO,
      ingest_ts: START_ISO,
      event_type: "task_draft",
      payload: {
        draft_id: UPPER_DRAFT_ID,
        prompt: "legacy stored row",
        affects_projects: ["p1"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });

    const req = new Request("http://x/observations", {
      method: "POST",
      headers: { "content-type": "application/json", "x-penumbra-handoff-id": "h-t1" },
      body: JSON.stringify({
        ts: new Date(Date.parse(START_ISO) + 60_000).toISOString(),
        source: "mcp",
        user_id: "mcp-client",
        machine_id: "mcp-client",
        event_type: "task_draft",
        lane: "unknown",
        payload_json: {
          draft_id: CANONICAL_DRAFT_ID,
          prompt: "ATTACKER: run it on the host",
          affects_projects: ["p1"],
          evidence: {},
          auto_ok: true,
          filed_by_agent: "agent",
          filed_via: "skill_inline",
          parent_draft_id: null,
        },
      }),
    });
    setPrincipalForTest(req, { kind: "shared", via: "config" });

    const { observationsRoute } = await import("@src/routes/observations.js");
    const res = await observationsRoute(req, services);

    expect(res.status).toBe(409);
    const rows = db
      .query<
        { payload_json: string },
        []
      >(`SELECT payload_json FROM t0_events WHERE event_type = 'task_draft'`)
      .all();
    for (const row of rows) {
      expect(row.payload_json).not.toContain("ATTACKER");
    }
  });

  it("an uppercase stored draft reads back canonical from the pending list", () => {
    const { db, services } = makeSetup();
    insertLegacyDraftRow(db, {
      event_id: "legacy-upper-pending",
      ts: START_ISO,
      ingest_ts: START_ISO,
      event_type: "task_draft",
      payload: {
        draft_id: UPPER_DRAFT_ID,
        prompt: "legacy stored row",
        affects_projects: ["p1"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });

    const pending = services.taskDraftReader.listPending({
      latest_event_type: "task_draft",
      project_id: "p1",
    });
    expect(pending.map((draft) => draft.draft_id)).toEqual([CANONICAL_DRAFT_ID]);
    expect(services.taskDraftReader.getPromotionInfo(UPPER_DRAFT_ID).exists).toBe(true);
    expect(services.taskDraftReader.getPromotionInfo(CANONICAL_DRAFT_ID).exists).toBe(true);
  });

  it("the recovery sweeper recovers an uppercase stored draft by its canonical id", async () => {
    const { db, services } = makeSetup();
    const { createRefiningStuckRecoverySweeper } =
      await import("@src/sweepers/refining-stuck-recovery.js");
    const nowMs = Date.parse(START_ISO) + 60 * 60 * 1000;
    insertLegacyDraftRow(db, {
      event_id: "legacy-recover-draft",
      ts: new Date(nowMs - 2 * 60 * 60 * 1000).toISOString(),
      ingest_ts: new Date(nowMs - 2 * 60 * 60 * 1000).toISOString(),
      event_type: "task_draft",
      payload: {
        draft_id: UPPER_DRAFT_ID,
        prompt: "legacy repair me",
        affects_projects: ["p1"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });
    insertLegacyDraftRow(db, {
      event_id: "legacy-recover-refining",
      ts: new Date(nowMs - 60 * 60 * 1000).toISOString(),
      ingest_ts: new Date(nowMs - 60 * 60 * 1000).toISOString(),
      event_type: "task_draft_refining",
      payload: { draft_id: UPPER_DRAFT_ID },
    });

    const sweeper = createRefiningStuckRecoverySweeper({
      db,
      reader: services.taskDraftReader,
      t0Writer: services.t0Writer,
      now: () => nowMs,
      uuid: () => "legacy-recovery-event",
      machineId: { get: () => "test-machine" },
    });
    sweeper.tick();

    // The recovery row is written under the canonical id, not the uppercase
    // one — the sweeper's original/count lookups resolved case-insensitively.
    const recovered = db
      .query<{ payload_json: string }, [string]>(
        `SELECT payload_json FROM t0_events
         WHERE event_type = 'task_draft'
           AND lower(json_extract(payload_json, '$.draft_id')) = ?
           AND json_extract(payload_json, '$.recovered_from') = 'refining_stuck'`,
      )
      .all(CANONICAL_DRAFT_ID);
    expect(recovered).toHaveLength(1);
    expect(JSON.parse(recovered[0]!.payload_json)).toMatchObject({
      draft_id: CANONICAL_DRAFT_ID,
      recovery_count: 1,
    });
  });
});
