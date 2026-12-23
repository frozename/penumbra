import type { HeavyJobsConfig } from "@penumbra/config";

import { homedir } from "node:os";
import { join } from "node:path";

import type { ShardCwdMode } from "./shard-pilot-plan.js";

import { type ResolvedRemoteHeavyConfig, resolveRemoteHeavyConfig } from "./testhost-executor.js";

export interface ResolvedShardPilotConfig {
  remote: ResolvedRemoteHeavyConfig;
  projects: readonly string[];
  lanes: number;
  reserveSlots: number;
  cwdMode: ShardCwdMode;
  host: string;
  requireOs: string;
  slotLockDir: string;
  timingsPath: string | null;
  timingsMaxAgeMs: number;
  fallbackFileMs: number;
  outputMaxBytes: number;
  slotProbeTimeoutMs: number;
}

export const SHARD_PILOT_DEFAULTS = {
  lanes: 3,
  reserveSlots: 0,
  cwdMode: "root" as ShardCwdMode,
  host: "macbook",
  requireOs: "darwin",
  slotLockDir: "~/.penumbra/locks",
  timingsMaxAgeH: 14 * 24,
  fallbackFileMs: 1000,
  outputMaxBytes: 32 * 1024 * 1024,
  slotProbeTimeoutMs: 20_000,
};

function expandHome(path: string, home: string): string {
  if (path === "~") return home;
  return path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

/** Null unless remote heavy jobs run the reconciler through the testhost command and the pilot is on. */
export function resolveShardPilotConfig(
  heavyJobs: HeavyJobsConfig,
  home: string = homedir(),
): ResolvedShardPilotConfig | null {
  const pilot = heavyJobs?.remote?.shard_pilot;
  if (pilot?.enabled !== true) return null;
  const remote = resolveRemoteHeavyConfig(heavyJobs);
  if (remote === null || !remote.reconciler || remote.backend === "llamactl") return null;
  if (remote.command.length === 0) return null;
  const projects = pilot.projects ?? [];
  if (projects.length === 0) return null;
  return {
    remote,
    projects: [...projects],
    lanes: pilot.lanes ?? SHARD_PILOT_DEFAULTS.lanes,
    reserveSlots: pilot.reserve_slots ?? SHARD_PILOT_DEFAULTS.reserveSlots,
    cwdMode: pilot.cwd_mode ?? SHARD_PILOT_DEFAULTS.cwdMode,
    host: pilot.host ?? SHARD_PILOT_DEFAULTS.host,
    requireOs: pilot.require_os ?? SHARD_PILOT_DEFAULTS.requireOs,
    slotLockDir: expandHome(pilot.slot_lock_dir ?? SHARD_PILOT_DEFAULTS.slotLockDir, home),
    timingsPath: pilot.timings_path === undefined ? null : expandHome(pilot.timings_path, home),
    timingsMaxAgeMs: (pilot.timings_max_age_h ?? SHARD_PILOT_DEFAULTS.timingsMaxAgeH) * 3_600_000,
    fallbackFileMs: pilot.fallback_file_ms ?? SHARD_PILOT_DEFAULTS.fallbackFileMs,
    outputMaxBytes: pilot.output_max_bytes ?? SHARD_PILOT_DEFAULTS.outputMaxBytes,
    slotProbeTimeoutMs: pilot.slot_probe_timeout_ms ?? SHARD_PILOT_DEFAULTS.slotProbeTimeoutMs,
  };
}

export function pilotEnabledFor(
  cfg: ResolvedShardPilotConfig | null,
  projectId: string | undefined,
): boolean {
  return cfg !== null && projectId !== undefined && cfg.projects.includes(projectId);
}
