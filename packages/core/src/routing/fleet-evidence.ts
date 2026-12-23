import { AgentTaskTypeSchema } from "@penumbra/api-contract";
import { z } from "zod";

export const MAX_FLEET_EVIDENCE_BYTES = 256 * 1024;
const MillisecondsSchema = z.number().int().nonnegative().max(86_400_000);
const TokensSchema = z.number().int().positive();
const SeatSchema = z.string().min(1).max(128);
const TimestampSchema = z.number().int().nonnegative();
const ArtifactSchema = z.string().min(1).max(1024);
const FleetIdentitySchema = z.strictObject({
  seat: SeatSchema,
  owner: SeatSchema,
  model: z.string().min(1).max(512),
  runtimeRevision: z.string().min(1).max(256),
  profileDigest: z.string().regex(/^[\da-f]{64}$/u),
});
const QualitySchema = z
  .object({
    accepted: z.number().int().nonnegative(),
    attempted: z.number().int().positive(),
  })
  .strict()
  .refine((quality) => quality.accepted <= quality.attempted);

const FleetAdmissionSchema = z.enum(["available", "blocked", "unknown"]);

const FleetLimitsSchema = z.strictObject({
  contextWindowTokens: TokensSchema,
  maxOutputTokens: TokensSchema,
  capabilities: z.array(SeatSchema).max(32),
});

const FleetTimingsSchema = z.strictObject({
  queueMs: MillisecondsSchema,
  switchMs: MillisecondsSchema,
  prefillMs: MillisecondsSchema,
  executionMs: MillisecondsSchema,
  validationMs: MillisecondsSchema,
  retryMs: MillisecondsSchema,
  quality: QualitySchema.optional(),
});

const FleetProvenanceSchema = FleetIdentitySchema.extend({
  ownerObservedAtMs: TimestampSchema,
  ownerArtifact: ArtifactSchema,
  generationId: SeatSchema.optional(),
  generationArtifact: ArtifactSchema.optional(),
  qualificationArtifact: ArtifactSchema.optional(),
  verificationObservedAtMs: TimestampSchema.optional(),
  verificationOutcome: z.enum(["passed", "failed"]).optional(),
  measurementArtifact: ArtifactSchema,
});

const FleetSeatEvidenceSchema = z
  .strictObject({
    seat: SeatSchema,
    provider: z.literal("local"),
    resourceGroup: SeatSchema,
    residency: z.enum(["resident", "cold"]),
    ...FleetTimingsSchema.shape,
    ...FleetLimitsSchema.shape,
    generationHealthy: z.boolean(),
    admission: FleetAdmissionSchema,
    provenance: FleetProvenanceSchema,
  })
  .refine(({ seat, residency, generationHealthy, provenance }) => {
    if (seat !== provenance.seat) return false;
    const { verificationOutcome, verificationObservedAtMs } = provenance;
    if (verificationOutcome === undefined) {
      return !generationHealthy && verificationObservedAtMs === undefined;
    }
    if (generationHealthy !== (verificationOutcome === "passed")) return false;
    return (
      verificationObservedAtMs !== undefined &&
      verificationObservedAtMs <= provenance.ownerObservedAtMs &&
      (residency === "resident"
        ? provenance.generationId !== undefined && provenance.generationArtifact !== undefined
        : provenance.qualificationArtifact !== undefined)
    );
  }, "Known fleet generation outcomes require matching provenance and verification");

const FleetWorkloadEvidenceSchema = z
  .object({
    candidates: z.array(FleetSeatEvidenceSchema).min(1).max(128),
    deadlineMs: MillisecondsSchema.optional(),
  })
  .strict()
  .refine(
    (workload) =>
      new Set(workload.candidates.map(({ seat }) => seat)).size === workload.candidates.length,
  );

export const FleetPolicySnapshotSchema = z
  .object({
    schemaVersion: z.literal(1),
    observedAtMs: TimestampSchema,
    workloads: z.partialRecord(AgentTaskTypeSchema, FleetWorkloadEvidenceSchema),
  })
  .strict()
  .refine(({ observedAtMs, workloads }) => {
    const times = Object.values(workloads).flatMap(({ candidates }) =>
      candidates.flatMap(({ provenance }) => [
        provenance.ownerObservedAtMs,
        provenance.verificationObservedAtMs ?? provenance.ownerObservedAtMs,
      ]),
    );
    return times.length === 0 || observedAtMs === Math.min(...times);
  }, "Snapshot must preserve the earliest accepted evidence timestamp");

export type FleetPolicySnapshot = z.infer<typeof FleetPolicySnapshotSchema>;
export type FleetSeatEvidence = z.infer<typeof FleetSeatEvidenceSchema>;

const FleetVerificationSchema = FleetIdentitySchema.pick({
  owner: true,
  model: true,
  runtimeRevision: true,
  profileDigest: true,
}).extend({
  observedAtMs: TimestampSchema,
  outcome: z.enum(["passed", "failed"]),
  artifact: ArtifactSchema,
});

const FleetOwnerObservationSchema = FleetIdentitySchema.extend({
  generationId: SeatSchema.optional(),
  resourceGroup: SeatSchema,
  residency: z.enum(["resident", "cold"]),
  observedAtMs: TimestampSchema,
  admission: FleetAdmissionSchema,
  ...FleetLimitsSchema.shape,
  artifact: ArtifactSchema,
  generation: FleetVerificationSchema.extend({ generationId: SeatSchema }).optional(),
  qualification: FleetVerificationSchema.optional(),
});

function uniqueSeats(candidates: readonly { seat: string }[]): boolean {
  return new Set(candidates.map(({ seat }) => seat)).size === candidates.length;
}

export const FleetOwnerFeedSchema = z.strictObject({
  schemaVersion: z.literal(1),
  candidates: z
    .array(FleetOwnerObservationSchema)
    .max(128)
    .refine(uniqueSeats, "Duplicate owner seat"),
});

const FleetMeasurementSchema = FleetIdentitySchema.extend({
  ...FleetTimingsSchema.shape,
  artifact: ArtifactSchema,
});

export const FleetMeasurementFeedSchema = z.strictObject({
  schemaVersion: z.literal(1),
  workloads: z.partialRecord(
    AgentTaskTypeSchema,
    z.strictObject({
      deadlineMs: MillisecondsSchema.optional(),
      candidates: z
        .array(FleetMeasurementSchema)
        .min(1)
        .max(128)
        .refine(uniqueSeats, "Duplicate measurement seat"),
    }),
  ),
});

export type FleetOwnerObservation = z.infer<typeof FleetOwnerObservationSchema>;
export type FleetMeasurement = z.infer<typeof FleetMeasurementSchema>;
