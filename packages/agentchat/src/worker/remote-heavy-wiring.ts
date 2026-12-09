import type { HeavyJobsConfig } from "@penumbra/config";
import type { Logger } from "@penumbra/core";

import { resolveStorageDbPath } from "@penumbra/core";
import { Database } from "bun:sqlite";

import { createShadowPairRecorder, ShadowHeavyRunner } from "./shadow-heavy.js";
import {
  createTesthostRunner,
  type RemoteHeavyRunner,
  remoteHeavyRunnerForConfig,
  type RemoteHeavyRunResult,
  type ResolvedRemoteHeavyConfig,
  resolveRemoteHeavyConfig,
} from "./testhost-executor.js";

/** The remote heavy-job hooks agentchat-worker hands to terminals and the merge reconciler. */
export interface AgentchatWorkerRemoteHeavy {
  /** Terminal (spawnSandboxed) remote config; null while heavy_jobs.remote is off. */
  terminalConfig: () => ResolvedRemoteHeavyConfig | null;
  /** Merge-reconciler runner; null while heavy_jobs.remote or its reconciler flag is off. */
  reconcilerRunner: () => RemoteHeavyRunner | null;
  shadow: ShadowHeavyRunner;
}

export interface AgentchatWorkerRemoteHeavyDeps {
  log: Pick<Logger, "info" | "warn">;
  /** Test seam for the testhost-run client spawn. */
  spawn?: typeof Bun.spawn;
  storageRoot?: string;
  shadow?: ShadowHeavyRunner;
}

/**
 * Builds the worker's remote heavy-job wiring. `getHeavyJobs` is read on every call so a
 * config reload takes effect without restarting the worker.
 */
export function createAgentchatWorkerRemoteHeavy(
  getHeavyJobs: () => HeavyJobsConfig,
  deps: AgentchatWorkerRemoteHeavyDeps,
): AgentchatWorkerRemoteHeavy {
  const dbPath =
    deps.storageRoot === undefined ? undefined : resolveStorageDbPath(deps.storageRoot);
  let db: Database | undefined;
  const shadow =
    deps.shadow ??
    new ShadowHeavyRunner({
      log: deps.log,
      record: createShadowPairRecorder(() => {
        if (dbPath === undefined) throw new Error("worker storage root is not configured");
        db ??= new Database(dbPath, { create: false, readwrite: true });
        return db;
      }, deps.log),
    });
  const runClient = (
    config: ResolvedRemoteHeavyConfig | null,
    req: Parameters<RemoteHeavyRunner["run"]>[0],
  ): Promise<RemoteHeavyRunResult> =>
    createTesthostRunner(() => config, { log: deps.log, spawn: deps.spawn }).run(req);
  const testhostRunner: RemoteHeavyRunner = {
    run(req) {
      const resolved = resolveRemoteHeavyConfig(getHeavyJobs());
      const config = resolved?.reconciler === true ? resolved : null;
      const primary = runClient(config, req);
      return config === null
        ? primary
        : shadow.observe(config, req, primary, runClient, (result) => result);
    },
  };
  return {
    terminalConfig: () => resolveRemoteHeavyConfig(getHeavyJobs()),
    reconcilerRunner: () => remoteHeavyRunnerForConfig(getHeavyJobs(), testhostRunner),
    shadow,
  };
}
