import type { HeavyJobsConfig } from "@penumbra/config";
import type { Logger } from "@penumbra/core";

import {
  createTesthostRunner,
  remoteHeavyRunnerForConfig,
  resolveRemoteHeavyConfig,
  type RemoteHeavyRunner,
  type ResolvedRemoteHeavyConfig,
} from "./testhost-executor.js";

/** The remote heavy-job hooks agentchat-worker hands to terminals and the merge reconciler. */
export interface AgentchatWorkerRemoteHeavy {
  /** Terminal (spawnSandboxed) remote config; null while heavy_jobs.remote is off. */
  terminalConfig: () => ResolvedRemoteHeavyConfig | null;
  /** Merge-reconciler runner; null while heavy_jobs.remote or its reconciler flag is off. */
  reconcilerRunner: () => RemoteHeavyRunner | null;
}

export interface AgentchatWorkerRemoteHeavyDeps {
  log: Pick<Logger, "info" | "warn">;
  /** Test seam for the testhost-run client spawn. */
  spawn?: typeof Bun.spawn;
}

/**
 * Builds the worker's remote heavy-job wiring. `getHeavyJobs` is read on every call so a
 * config reload takes effect without restarting the worker.
 */
export function createAgentchatWorkerRemoteHeavy(
  getHeavyJobs: () => HeavyJobsConfig,
  deps: AgentchatWorkerRemoteHeavyDeps,
): AgentchatWorkerRemoteHeavy {
  const testhostRunner = createTesthostRunner(
    () => {
      const resolved = resolveRemoteHeavyConfig(getHeavyJobs());
      return resolved?.reconciler === true ? resolved : null;
    },
    deps.spawn === undefined ? { log: deps.log } : { log: deps.log, spawn: deps.spawn },
  );
  return {
    terminalConfig: () => resolveRemoteHeavyConfig(getHeavyJobs()),
    reconcilerRunner: () => remoteHeavyRunnerForConfig(getHeavyJobs(), testhostRunner),
  };
}
