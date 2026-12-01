import { createHash } from "node:crypto";
import { z } from "zod";

import { CodingSeatTaskTypeSchema } from "../packages/config/src/files/task-router.js";

const identity = z.string().trim().min(1).max(128);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const duration = z.number().int().nonnegative().max(86_400_000);

function graded({ outcome }: { outcome: string }): boolean {
  return outcome === "accepted" || outcome === "incorrect_output";
}

export const FleetCalibrationObservationSchema = z
  .strictObject({
    attempt: identity,
    seat: identity,
    owner: identity,
    model: z.string().trim().min(1).max(512),
    runtimeRevision: identity,
    profileDigest: digest,
    fixtureRevision: identity,
    protocolDigest: digest,
    taskType: CodingSeatTaskTypeSchema,
    artifact: z.string().trim().min(1).max(512),
    deadlineMs: duration.positive().optional(),
    outcome: z.enum(["accepted", "incorrect_output", "backend_failure", "tool_failure", "timeout"]),
    elapsedMs: duration.positive(),
    switchMs: duration,
    retryMs: duration,
  })
  .refine((row) => row.elapsedMs >= row.switchMs + row.retryMs + Number(graded(row)), {
    message: "elapsed duration must cover switching, retry and completed service",
  });
const calibration = z.strictObject({
  schemaVersion: z.literal(1),
  observations: z.array(FleetCalibrationObservationSchema).min(1).max(10_000),
});
type Observation = z.infer<typeof FleetCalibrationObservationSchema>;
type TaskType = Observation["taskType"];
type Measurement = Pick<
  Observation,
  "seat" | "owner" | "model" | "runtimeRevision" | "profileDigest"
> & {
  queueMs: number;
  switchMs: number;
  prefillMs: number;
  executionMs: number;
  validationMs: number;
  retryMs: number;
  quality: { accepted: number; attempted: number };
  artifact: string;
};
type MeasurementDocument = {
  schemaVersion: 1;
  workloads: Partial<Record<TaskType, { candidates: Measurement[]; deadlineMs?: number }>>;
};

function median(values: readonly number[]): number {
  const ordered = values.toSorted((left, right) => left - right);
  return Math.round(
    ((ordered[Math.floor((ordered.length - 1) / 2)] ?? 0) +
      (ordered[Math.floor(ordered.length / 2)] ?? 0)) /
      2,
  );
}

function profile(row: Observation): string[] {
  return [row.owner, row.model, row.runtimeRevision, row.profileDigest];
}

function groupAttempts(rows: readonly Observation[]): Map<TaskType, Map<string, Observation[]>> {
  const attempts = new Set<string>();
  const group = new Map<TaskType, Map<string, Observation[]>>();
  for (const row of rows) {
    if (attempts.has(row.attempt)) throw new Error("duplicate attempt " + row.attempt);
    attempts.add(row.attempt);
    const cohort = group.get(row.taskType) ?? new Map<string, Observation[]>();
    group.set(row.taskType, cohort);
    const first = cohort.values().next().value?.[0];
    if (
      first &&
      (first.fixtureRevision !== row.fixtureRevision ||
        first.protocolDigest !== row.protocolDigest ||
        first.deadlineMs !== row.deadlineMs)
    ) {
      throw new Error("mixed calibration protocol for " + row.taskType);
    }
    const seat = cohort.get(row.seat) ?? [];
    const previous = seat[0];
    if (previous && profile(previous).some((value, index) => value !== profile(row)[index])) {
      throw new Error("mixed calibration identity for " + row.seat);
    }
    seat.push(row);
    cohort.set(row.seat, seat);
  }
  return group;
}

function serviceMs(row: Observation): number {
  return row.elapsedMs - row.switchMs - row.retryMs;
}

function candidate(unsorted: readonly Observation[]): Measurement[] {
  const rows = unsorted.toSorted((left, right) => left.attempt.localeCompare(right.attempt, "en"));
  const first = rows[0];
  const completed = rows.filter(graded);
  if (!first || completed.length === 0) return [];

  const { seat, owner, model, runtimeRevision, profileDigest } = first;
  const overhead = rows.reduce((sum, row) => sum + (graded(row) ? row.retryMs : row.elapsedMs), 0);
  const retryMs = Math.round(overhead / completed.length);
  if (!duration.safeParse(retryMs).success) return [];
  return [
    {
      seat,
      owner,
      model,
      runtimeRevision,
      profileDigest,
      queueMs: 0,
      switchMs: median(completed.map(({ switchMs }) => switchMs).filter((value) => value > 0)),
      prefillMs: 0,
      executionMs: median(completed.map(serviceMs)),
      validationMs: 0,
      retryMs,
      quality: {
        accepted: completed.filter(({ outcome }) => outcome === "accepted").length,
        attempted: completed.length,
      },
      artifact: "calibration:" + createHash("sha256").update(JSON.stringify(rows)).digest("hex"),
    },
  ];
}

export function calibrateFleetMeasurements(input: unknown): MeasurementDocument {
  const { observations } = calibration.parse(input);
  const groups = groupAttempts(observations);
  const workloads = Object.fromEntries(
    [...groups.keys()].sort().flatMap((taskType) => {
      const seats = groups.get(taskType);
      if (!seats) return [];
      const candidates = [...seats.keys()]
        .sort()
        .flatMap((seat) => candidate(seats.get(seat) ?? []));
      const deadlineMs = seats.values().next().value?.[0]?.deadlineMs;
      return candidates.length
        ? [[taskType, { candidates, ...(deadlineMs === undefined ? {} : { deadlineMs }) }]]
        : [];
    }),
  );
  return { schemaVersion: 1 as const, workloads };
}

if (import.meta.main) {
  const input = Bun.argv[2];
  if (!input || Bun.argv.length !== 3)
    throw new Error("usage: bun scripts/fleet-evidence-calibrate.ts OBSERVATIONS.json");
  const file = Bun.file(input);
  if (file.size > 8 * 1024 * 1024) throw new Error("calibration evidence exceeds 8 MiB");
  process.stdout.write(
    JSON.stringify(calibrateFleetMeasurements(await file.json()), null, 2) + "\n",
  );
}
