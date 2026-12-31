import type { HeavyJobsConfig } from "@penumbra/config";
import type { Logger } from "@penumbra/core";
import type { WriteShadowPairInput } from "@penumbra/core/db/shadow-pairs";

import type { SandboxLeaseRecords } from "./sandbox-lease-record.js";
import type { ShardPilotRecord } from "./shard-pilot-evidence.js";

import { ReconcilerShardPilot } from "./reconciler-shard-pilot.js";
import { ShadowHeavyRunner } from "./shadow-heavy.js";
import { resolveShardPilotConfig } from "./shard-pilot-config.js";
import { createSlotProbe, createTestFileLister } from "./shard-pilot-io.js";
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
  /** Null unless heavy_jobs.remote.shard_pilot resolves; the same pilot instance otherwise. */
  shardPilot: () => ReconcilerShardPilot | null;
  closePilot: () => Promise<void>;
}

export interface AgentchatWorkerRemoteHeavyDeps {
  log: Pick<Logger, "info" | "warn">;
  spawn?: typeof Bun.spawn;
  env?: Record<string, string | undefined>;
  home?: string;
  channel?: ShadowChannel;
  shadow?: ShadowHeavyRunner;
  clock?: () => number;
  emitShardPilot?: (record: ShardPilotRecord) => Promise<void>;
  pilotFingerprint?: (root: string, signal: AbortSignal) => Promise<{ digest: string }>;
  /** Lease records for a reconciled handoff's llamactl sandbox runs. */
  leaseRecordsForHandoff?: (handoffId: string) => SandboxLeaseRecords;
}

const RECONCILE_TAG_RE = /^penumbra:reconcile:(.+):(?:tests|typecheck)$/;

async function recordWithRetry(channel: ShadowChannel, pair: WriteShadowPairInput): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await channel.record(pair, AbortSignal.timeout(6000));
      return;
    } catch (error) {
      if (attempt >= 3) throw error;
      await Bun.sleep(100 * attempt);
    }
  }
}

function createPilot(
  getHeavyJobs: () => HeavyJobsConfig,
  deps: AgentchatWorkerRemoteHeavyDeps,
  clock: () => number,
): ReconcilerShardPilot {
  const channel = deps.channel;
  let readyUntil = -Infinity;
  const available = async (): Promise<boolean> => {
    if (channel === undefined) return false;
    if (clock() < readyUntil) return true;
    const ok = await channel.available(AbortSignal.timeout(6000)).catch(() => false);
    readyUntil = ok ? clock() + 30_000 : -Infinity;
    return ok;
  };
  const config = (): ReturnType<typeof resolveShardPilotConfig> =>
    resolveShardPilotConfig(getHeavyJobs(), deps.home);
  return new ReconcilerShardPilot({
    config,
    runner: createTesthostRunner(() => config()?.remote ?? null, deps),
    slotProbe: createSlotProbe(deps),
    listTestFiles: createTestFileLister(deps),
    ...(deps.pilotFingerprint === undefined ? {} : { fingerprint: deps.pilotFingerprint }),
    async recordPair(pair): Promise<void> {
      if (channel === undefined || !(await available())) {
        deps.log.warn({ tag: pair.tag }, "shard pilot pair dropped: daemon storage unavailable");
        return;
      }
      await recordWithRetry(channel, pair);
    },
    emit: deps.emitShardPilot ?? ((): Promise<void> => Promise.resolve()),
    log: deps.log,
  });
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
        await recordWithRetry(channel, pair);
      },
    });
  const pilot = createPilot(getHeavyJobs, deps, clock);
  return {
    terminalConfig: (): ResolvedRemoteHeavyConfig | null =>
      resolveRemoteHeavyConfig(getHeavyJobs()),
    reconcilerRunner(): RemoteHeavyRunner | null {
      const cfg = resolveRemoteHeavyConfig(getHeavyJobs());
      if (cfg?.reconciler !== true) return null;
      const runner = createTesthostRunner(() => cfg, {
        ...deps,
        leaseRecordsFor: (req) => {
          const handoffId = RECONCILE_TAG_RE.exec(req.tag)?.[1];
          return handoffId === undefined ? undefined : deps.leaseRecordsForHandoff?.(handoffId);
        },
      });
      let preparation: ReturnType<typeof shadow.prepare>;
      return {
        backend: cfg.backend,
        prepare(root, signal) {
          const active = shadow.prepare(cfg, root, signal);
          preparation = active;
          return (): void => {
            if (preparation === active) preparation = undefined;
            active?.dispose();
          };
        },
        run(req): Promise<RemoteHeavyRunResult> {
          const handoffId = RECONCILE_TAG_RE.exec(req.tag)?.[1];
          if (handoffId !== undefined) pilot.notifyAuthoritativeRemoteStart(handoffId);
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
    shardPilot: (): ReconcilerShardPilot | null =>
      resolveShardPilotConfig(getHeavyJobs(), deps.home) === null ? null : pilot,
    closePilot: () => pilot.close(),
  };
}
