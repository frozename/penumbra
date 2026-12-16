import {
  buildServices,
  createLogger,
  type HandoffRow,
  loadSqliteVec,
  migrate,
  type Services,
} from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { createDaemonFetchHandler } from "@penumbra/daemon/test-utils";
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DispatchHandoffResult } from "@src/cli/dispatch-handoff.js";
import { PenumbraClient } from "@src/penumbra-client.js";
import { buildDispatchExecutorOptions } from "@src/worker/dispatch-executor.js";
import { createWorkerDispatcher } from "@src/worker/dispatcher.js";
import type { WriteToolsExecutorOpts } from "@src/worker/write-tools-executor.js";

import { serviceTest } from "../helpers/service-gates.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  /* best-effort: custom SQLite path may not exist on every dev machine */
}

serviceTest(
  "chain_start with t1_required reaches the dispatch executor through the worker list path",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "penumbra-int-iso-"));
    const db = new Database(":memory:");
    loadSqliteVec(db);
    migrate(db, { embeddingDim: 384 });
    let n = 0;
    const services: Services = buildServices({
      env: {},
      input: {},
      storageRoot: dir,
      db,
      embedder: new TestEmbedder({ dim: 384 }),
      clock: () => new Date("2026-04-26T00:00:00Z"),
      uuid: () => `id-${String(++n)}`,
    });
    services.agentRegistry = ["planner"];
    services.watchdog.hasActiveWorker = (): boolean => true;
    const token = "tok";
    const handler = createDaemonFetchHandler({ services, token });
    const fetchImpl = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      return await handler(req);
    }) as typeof fetch;
    writeFileSync(join(dir, "port"), "1");
    writeFileSync(join(dir, "token"), token);

    const client = new PenumbraClient({ storageRoot: dir, fetch: fetchImpl });
    await client.registerWorker({ worker_id: "iso-worker" });
    const log = createLogger({ component: "int-iso-test" });

    let capturedOptions: WriteToolsExecutorOpts | undefined;
    const dispatcher = createWorkerDispatcher({
      log,
      concurrency: 1,
      claim: (id) => client.claimHandoff(id, "iso-worker"),
      postProgress: (id: string, payload: Record<string, unknown>) =>
        client.postProgress(id, payload),
      complete: async (id) => {
        await client.completeHandoff(id);
      },
      markFailed: async (id, reason): Promise<void> => {
        await client.markFailed(id, reason);
      },
      dispatch: (h: HandoffRow): Promise<DispatchHandoffResult> => {
        // The worker bin builds its executor through buildDispatchExecutorOptions
        // from the row it dispatched from — run that exact construction here so
        // the list-path row is proven to carry the requirement to the executor.
        capturedOptions = buildDispatchExecutorOptions(
          h,
          {},
          dir,
          (): Promise<never> => Promise.reject(new Error("permission callback must not run here")),
          undefined,
          {
            workerId: "iso-worker",
            log,
            observeAudit: (): Promise<undefined> => Promise.resolve(undefined),
            postDispatchEvents: (): Promise<void> => Promise.resolve(),
          },
        );
        return Promise.resolve({
          next: null,
          terminatedReason: "no_mention",
          text: "done",
          agent: h.to_agent,
        });
      },
    });

    try {
      const start = await client.startChain({
        initial_agent: "planner",
        message: "run the heavy suite",
        use_worktree: false,
        task_type: "implement_substantial",
        isolation_requirement: "t1_required",
      });

      // The worker discovers dispatches through the list route — never
      // GET /handoffs/:id — so the list row must carry the requirement.
      const { handoffs } = await client.listHandoffs({
        statuses: ["approved", "redirected"],
        conversation_id: start.conversation_id,
      });
      const row = handoffs.find((h) => h.handoff_id === start.handoff_id);
      if (!row) throw new Error(`handoff ${start.handoff_id} missing from the list route`);
      expect(row.isolation_requirement).toBe("t1_required");

      await dispatcher.handle(row);
      await dispatcher.idle();

      expect(capturedOptions?.isolationRequirement).toBe("t1_required");
      expect(capturedOptions?.handoffId).toBe(start.handoff_id);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
