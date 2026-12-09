import type { HeavyJobsConfig } from "@penumbra/config";
import type { Logger } from "@penumbra/core";
import type { WriteShadowPairInput } from "@penumbra/core/db/shadow-pairs";

import { ShadowHeavyRunner } from "./shadow-heavy.js";
import {
  createTesthostRunner,
  type RemoteHeavyRunner,
  type RemoteHeavyRunResult,
  type ResolvedRemoteHeavyConfig,
  resolveRemoteHeavyConfig,
} from "./testhost-executor.js";

interface ShadowChannel {
  available: (signal: AbortSignal) => Promise<boolean>;
  record: (pair: WriteShadowPairInput, signal: AbortSignal) => Promise<void>;
}

export interface AgentchatWorkerRemoteHeavy {
  terminalConfig: () => ResolvedRemoteHeavyConfig | null;
  reconcilerRunner: () => RemoteHeavyRunner | null;
  refreshShadowStorage: () => Promise<void>;
  shadow: ShadowHeavyRunner;
}

export interface AgentchatWorkerRemoteHeavyDeps {
  log: Pick<Logger, "info" | "warn">;
  spawn?: typeof Bun.spawn;
  channel?: ShadowChannel;
  shadow?: ShadowHeavyRunner;
  clock?: () => number;
}

export function createAgentchatWorkerRemoteHeavy(
  getHeavyJobs: () => HeavyJobsConfig,
  deps: AgentchatWorkerRemoteHeavyDeps,
): AgentchatWorkerRemoteHeavy {
  const clock = deps.clock ?? Date.now;
  const channel = deps.channel;
  let readyUntil = -Infinity;
  let warned = false;
  let refresh: Promise<void> | undefined;
  const refreshShadowStorage = (): Promise<void> => {
    if (channel === undefined || resolveRemoteHeavyConfig(getHeavyJobs())?.backend !== "shadow") {
      readyUntil = -Infinity;
      return Promise.resolve();
    }
    refresh ??= channel
      .available(AbortSignal.timeout(6000))
      .catch(() => false)
      .then((available) => {
        readyUntil = available ? clock() + 30_000 : -Infinity;
        if (!available && !warned)
          deps.log.warn({}, "shadow comparisons disabled: daemon storage unavailable");
        warned = !available;
      })
      .finally(() => {
        refresh = undefined;
      });
    return refresh;
  };

  const shadow =
    deps.shadow ??
    new ShadowHeavyRunner({
      log: deps.log,
      available: (): boolean => clock() < readyUntil,
      async record(pair): Promise<void> {
        if (!channel) throw new Error("shadow telemetry channel unavailable");
        for (let attempt = 1; ; attempt++) {
          try {
            await channel.record(pair, AbortSignal.timeout(6000));
            return;
          } catch (error) {
            if (attempt >= 3) throw error;
            await Bun.sleep(100 * attempt);
          }
        }
      },
    });
  return {
    terminalConfig: (): ResolvedRemoteHeavyConfig | null =>
      resolveRemoteHeavyConfig(getHeavyJobs()),
    reconcilerRunner(): RemoteHeavyRunner | null {
      const cfg = resolveRemoteHeavyConfig(getHeavyJobs());
      if (cfg?.reconciler !== true) return null;
      const runner = createTesthostRunner(() => cfg, deps);
      let preparation: ReturnType<typeof shadow.prepare>;
      return {
        prepare(root, signal) {
          const active = shadow.prepare(cfg, root, signal);
          preparation = active;
          return (): void => {
            if (preparation === active) preparation = undefined;
            active?.dispose();
          };
        },
        run(req): Promise<RemoteHeavyRunResult> {
          return shadow.runPrimaryWithShadow(
            cfg,
            req,
            () => runner.run(req),
            (_cfg, request, leg) => runner.run(request, leg),
            (result) => result,
            preparation,
          );
        },
      };
    },
    refreshShadowStorage,
    shadow,
  };
}
