import { z } from "zod";

export const SHARD_PILOT_MAX_SLOTS = 3;

export const ShardPilotConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    projects: z.array(z.string().min(1)).optional(),
    lanes: z.number().int().min(1).max(SHARD_PILOT_MAX_SLOTS).optional(),
    reserve_slots: z.number().int().min(0).max(SHARD_PILOT_MAX_SLOTS).optional(),
    cwd_mode: z.enum(["root", "package"]).optional(),
    host: z.string().min(1).optional(),
    require_os: z.string().min(1).optional(),
    slot_lock_dir: z.string().min(1).optional(),
    timings_path: z.string().min(1).optional(),
    timings_max_age_h: z.number().int().positive().optional(),
    fallback_file_ms: z.number().int().positive().optional(),
    output_max_bytes: z.number().int().positive().optional(),
    slot_probe_timeout_ms: z.number().int().positive().max(30_000).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.enabled === true && (data.projects === undefined || data.projects.length === 0)) {
      ctx.addIssue({
        code: "custom",
        path: ["projects"],
        message:
          "heavy_jobs.remote.shard_pilot.projects must list at least one project when enabled",
      });
    }
    if ((data.lanes ?? SHARD_PILOT_MAX_SLOTS) + (data.reserve_slots ?? 0) > SHARD_PILOT_MAX_SLOTS) {
      ctx.addIssue({
        code: "custom",
        path: ["reserve_slots"],
        message: `heavy_jobs.remote.shard_pilot lanes + reserve_slots must not exceed ${String(SHARD_PILOT_MAX_SLOTS)}`,
      });
    }
  });
export type ShardPilotConfig = z.infer<typeof ShardPilotConfigSchema>;
