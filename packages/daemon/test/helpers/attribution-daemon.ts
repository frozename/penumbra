import type { Attribution } from "@penumbra/api-contract";

import { buildServices, loadSqliteVec, migrate, type Services } from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { registerWorkerForTest } from "@penumbra/daemon/test-utils";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDaemonFetchHandler } from "@src/serve.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  /* already loaded */
}

export const ROOT_ATTRIBUTION: Attribution = {
  v: 1,
  workspace: "wsp_1",
  project: "prj_1",
  session: "ses_a",
  run: "run_a",
  task: "tsk_a",
  attempt: "att_a",
};
export const OTHER_ATTRIBUTION: Attribution = { v: 1, workspace: "wsp_9", session: "ses_b" };
export const MAESTRO_AGENT = "planner";

export interface AttributionDaemon {
  fetch: (path: string, init?: RequestInit) => Promise<Response>;
  /** JSON request with the shared token (or a worker token when given). */
  call: (
    method: string,
    path: string,
    body?: unknown,
    bearer?: string,
    headers?: Record<string, string>,
  ) => Promise<Response>;
  workerToken: (workerId: string) => Promise<string>;
  services: Services;
  token: string;
  stop: () => void;
}

/**
 * A daemon fetch handler over a schema-50 store (in memory unless dbPath), with the
 * PENUMBRA_START_ATTRIBUTION flag set through the same Settings env path the
 * real daemon reads. One maestro-capable agent, a live-worker stub.
 */
export function startAttributionDaemon(opts: {
  flag: boolean;
  /** Further daemon env (e.g. PENUMBRA_START_IDEMPOTENCY), read through the same Settings path. */
  env?: Record<string, string>;
  /** A store file that outlives this daemon, for restart tests (default: in memory). */
  dbPath?: string;
  /** Id source; restart tests over one store need ids that do not repeat. */
  uuid?: () => string;
}): AttributionDaemon {
  const db = new Database(opts.dbPath ?? ":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  const root = mkdtempSync(join(tmpdir(), "attribution-daemon-"));
  const mainRepoDir = join(root, "main");
  mkdirSync(mainRepoDir, { recursive: true });
  let n = 0;
  const services = buildServices({
    env: { ...(opts.flag ? { PENUMBRA_START_ATTRIBUTION: "1" } : {}), ...opts.env },
    input: {},
    storageRoot: root,
    db,
    embedder: new TestEmbedder({ dim: 384 }),
    clock: () => new Date("2026-12-01T12:00:00.000Z"),
    uuid:
      opts.uuid ??
      ((): string => {
        n += 1;
        return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
      }),
    agentRegistry: [MAESTRO_AGENT],
    worktreeRootDir: join(root, "worktrees"),
    mainRepoDir,
  });
  services.watchdog = {
    recordHeartbeat: (): void => undefined,
    hasActiveWorker: (): boolean => true,
    getStaleWorkers: (): string[] => [],
    getStaleHeartbeatAges: (): { worker_id: string; last_seen_age_ms: number }[] => [],
    tick: (): Promise<void> => Promise.resolve(),
  };
  // Fixture agent shape (maestro_capable) sits outside the strict config schema.
  Object.assign(services, {
    mainRepoDir,
    agentchatConfig: {
      agents: [
        { name: MAESTRO_AGENT, adapter: "noop", options: {}, roles: [], maestro_capable: true },
      ],
      default_roles: {},
    },
  });
  const token = "shared-attribution-token";
  const handler = createDaemonFetchHandler({ services, token });
  const fetchPath = (path: string, init?: RequestInit): Promise<Response> =>
    handler(new Request(`http://x${path}`, init));
  return {
    fetch: fetchPath,
    call: (method, path, body, bearer = token, headers = {}) =>
      fetchPath(path, {
        method,
        headers: {
          ...headers,
          authorization: `Bearer ${bearer}`,
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    workerToken: async (workerId) =>
      (
        await registerWorkerForTest({
          baseUrl: "http://x",
          sharedBearer: token,
          worker_id: workerId,
          fetcher: ((input: string | URL | Request, init?: RequestInit) =>
            handler(new Request(input as string, init))) as typeof fetch,
        })
      ).worker_token,
    services,
    token,
    stop: (): void => {
      try {
        services.supervisor.stopAll();
      } catch {
        /* already stopped */
      }
      try {
        db.close();
      } catch {
        /* already closed */
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export interface StoredAttributionColumns {
  attribution_json: string | null;
  attribution_session: string | null;
  attribution_run: string | null;
}

export function storedHandoffColumns(
  services: Services,
  handoffId: string,
): StoredAttributionColumns | null {
  return services.db
    .query<
      StoredAttributionColumns,
      [string]
    >("SELECT attribution_json, attribution_session, attribution_run FROM handoffs WHERE handoff_id = ?")
    .get(handoffId);
}

export function storedTaskColumns(
  services: Services,
  taskId: string,
): StoredAttributionColumns | null {
  return services.db
    .query<
      StoredAttributionColumns,
      [string]
    >("SELECT attribution_json, attribution_session, attribution_run FROM tasks WHERE id = ?")
    .get(taskId);
}

export async function startChain(
  daemon: AttributionDaemon,
  body: Record<string, unknown>,
  bearer?: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await daemon.call(
    "POST",
    "/chains/start",
    { initial_agent: MAESTRO_AGENT, message: "hi", ...body },
    bearer,
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
