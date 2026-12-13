import { buildServices, loadSqliteVec, migrate, type Services } from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDaemonFetchHandler, type DaemonHandle, serve } from "../src/serve.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  // already loaded in this process
}

export interface TempDaemon {
  services: Services;
  handle: DaemonHandle;
  url: string;
  token: string;
  dir: string;
  stop(): void;
}

// Keep background jobs and provider discovery out of HTTP-only measurements.
function serveRoutes(services: Services, token: string): DaemonHandle {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: createDaemonFetchHandler({ services, token }),
  });
  if (!server.port) throw new Error("no loopback port");
  return { port: server.port, stop: () => server.stop(true) };
}

export function makeTempDaemon(opts: { token?: string; routesOnly?: boolean } = {}): TempDaemon {
  const dir = mkdtempSync(join(tmpdir(), "penumbra-daemon-"));
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  const services = buildServices({
    env: {},
    input: {},
    storageRoot: dir,
    db,
    embedder: new TestEmbedder({ dim: 384 }),
    clock: () => new Date("2026-04-23T12:00:00Z"),
    uuid: ((): (() => string) => {
      let n = 0;
      return (): string => `00000000-0000-4000-8000-${String((n += 1)).padStart(12, "0")}`;
    })(),
    mainRepoDir: dir,
    worktreeRootDir: join(dir, "worktrees"),
  });
  const token = opts.token ?? "test-token";
  const handle = opts.routesOnly
    ? serveRoutes(services, token)
    : serve({ services, token, port: 0 });
  return {
    services,
    handle,
    token,
    url: `http://${opts.routesOnly ? "127.0.0.1" : "localhost"}:${String(handle.port)}`,
    dir,
    stop(): void {
      services.supervisor.stopAll();
      void handle.stop();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
