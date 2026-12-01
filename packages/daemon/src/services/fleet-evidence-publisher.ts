import { AgentTaskTypeSchema } from "@penumbra/api-contract";
import {
  type FleetMeasurement,
  FleetMeasurementFeedSchema,
  FleetOwnerFeedSchema,
  type FleetOwnerObservation,
  type FleetPolicySnapshot,
  FleetPolicySnapshotSchema,
  type FleetSeatEvidence,
  MAX_FLEET_EVIDENCE_BYTES,
} from "@penumbra/core";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

const MAX_INPUT_BYTES = 8 * MAX_FLEET_EVIDENCE_BYTES;

interface PublisherOptions {
  ownerPath: string;
  measurementsPath: string;
  outputPath: string;
  nowMs: number;
  maxAgeMs: number;
}

type PublishIssue = {
  seat: string;
  workload: string;
  reason:
    | "owner_missing"
    | "stale_owner"
    | "measurement_identity_mismatch"
    | "generation_unverified"
    | "generation_failed"
    | "cold_switch_unmeasured";
};

interface PublishResult {
  snapshot: FleetPolicySnapshot;
  issues: PublishIssue[];
}

function withinAge(observedAtMs: number, nowMs: number, maxAgeMs: number): boolean {
  const age = nowMs - observedAtMs;
  return age >= 0 && age <= maxAgeMs;
}

function sameIdentity(
  owner: FleetOwnerObservation,
  observation: Pick<FleetMeasurement, "owner" | "model" | "runtimeRevision" | "profileDigest">,
): boolean {
  return (
    observation.owner === owner.owner &&
    observation.model === owner.model &&
    observation.runtimeRevision === owner.runtimeRevision &&
    observation.profileDigest === owner.profileDigest
  );
}

function proofFor(
  owner: FleetOwnerObservation,
  nowMs: number,
  maxAgeMs: number,
):
  | Pick<NonNullable<FleetOwnerObservation["generation"]>, "artifact" | "observedAtMs" | "outcome">
  | undefined {
  const proof = owner.residency === "resident" ? owner.generation : owner.qualification;
  if (
    !proof ||
    !withinAge(proof.observedAtMs, nowMs, maxAgeMs) ||
    proof.observedAtMs > owner.observedAtMs ||
    !sameIdentity(owner, proof)
  ) {
    return undefined;
  }
  if (owner.residency === "resident") {
    return owner.generation?.generationId === owner.generationId ? proof : undefined;
  }
  return owner.admission === "available" ? proof : undefined;
}

function toCandidate(
  owner: FleetOwnerObservation,
  measurement: FleetMeasurement,
  proof: ReturnType<typeof proofFor>,
): FleetSeatEvidence {
  const {
    seat,
    owner: ownerId,
    model,
    runtimeRevision,
    profileDigest,
    artifact,
    ...timings
  } = measurement;
  const { resourceGroup, residency, contextWindowTokens, maxOutputTokens, capabilities } = owner;
  const switchMs = residency === "resident" ? 0 : timings.switchMs;
  return {
    seat,
    provider: "local",
    resourceGroup,
    residency,
    ...timings,
    switchMs,
    contextWindowTokens,
    maxOutputTokens,
    capabilities,
    generationHealthy: proof?.outcome === "passed",
    admission:
      residency === "cold" && switchMs === 0 && owner.admission === "available"
        ? "unknown"
        : owner.admission,
    provenance: {
      seat,
      owner: ownerId,
      model,
      runtimeRevision,
      profileDigest,
      ownerObservedAtMs: owner.observedAtMs,
      ownerArtifact: owner.artifact,
      generationId: owner.generationId,
      generationArtifact: residency === "resident" ? proof?.artifact : undefined,
      qualificationArtifact: residency === "cold" ? proof?.artifact : undefined,
      verificationObservedAtMs: proof?.observedAtMs,
      verificationOutcome: proof?.outcome,
      measurementArtifact: artifact,
    },
  };
}

function rejectReason(
  owner: FleetOwnerObservation,
  measurement: FleetMeasurement,
  nowMs: number,
  maxAgeMs: number,
): PublishIssue["reason"] | undefined {
  if (!withinAge(owner.observedAtMs, nowMs, maxAgeMs)) return "stale_owner";
  if (!sameIdentity(owner, measurement)) {
    return "measurement_identity_mismatch";
  }
  return undefined;
}

export function buildFleetSnapshot(
  ownerInput: unknown,
  measurementsInput: unknown,
  nowMs: number,
  maxAgeMs: number,
): PublishResult {
  const owners = FleetOwnerFeedSchema.parse(ownerInput);
  const measurements = FleetMeasurementFeedSchema.parse(measurementsInput);
  const bySeat = new Map(owners.candidates.map((candidate) => [candidate.seat, candidate]));
  const snapshot: FleetPolicySnapshot = { schemaVersion: 1, observedAtMs: nowMs, workloads: {} };
  const issues: PublishIssue[] = [];
  for (const task of AgentTaskTypeSchema.options) {
    const workload = measurements.workloads[task];
    if (!workload) continue;
    const candidates = workload.candidates.flatMap((measurement) => {
      const { seat } = measurement;
      const owner = bySeat.get(seat);
      if (!owner) {
        issues.push({ seat, workload: task, reason: "owner_missing" });
        return [];
      }
      const rejection = rejectReason(owner, measurement, nowMs, maxAgeMs);
      if (rejection) {
        issues.push({ seat, workload: task, reason: rejection });
        return [];
      }
      const proof = proofFor(owner, nowMs, maxAgeMs);
      if (!proof) issues.push({ seat, workload: task, reason: "generation_unverified" });
      if (proof?.outcome === "failed")
        issues.push({ seat, workload: task, reason: "generation_failed" });
      if (proof?.outcome === "passed" && owner.residency === "cold" && measurement.switchMs === 0) {
        issues.push({ seat, workload: task, reason: "cold_switch_unmeasured" });
      }
      snapshot.observedAtMs = Math.min(
        snapshot.observedAtMs,
        owner.observedAtMs,
        proof?.observedAtMs ?? nowMs,
      );
      return [toCandidate(owner, measurement, proof)];
    });
    if (candidates.length > 0) {
      snapshot.workloads[task] = { candidates, deadlineMs: workload.deadlineMs };
    }
  }
  return { snapshot: FleetPolicySnapshotSchema.parse(snapshot), issues };
}

async function readJSON(path: string): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size === 0 || info.size > MAX_INPUT_BYTES) {
      throw new Error("Fleet evidence inputs must be regular files between 1 byte and 2 MiB");
    }
    const bytes = Buffer.alloc(info.size);
    let read = 0;
    while (read < bytes.length) {
      const { bytesRead } = await file.read(bytes, read, bytes.length - read, read);
      if (bytesRead === 0) throw new Error("Fleet evidence input changed while reading");
      read += bytesRead;
    }
    if ((await file.stat()).size !== info.size) {
      throw new Error("Fleet evidence input changed while reading");
    }
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } finally {
    await file.close();
  }
}

export async function publishFleetEvidence(options: PublisherOptions): Promise<PublishResult> {
  const { ownerPath, measurementsPath, outputPath, nowMs, maxAgeMs } = options;
  const target = resolve(outputPath);
  if ([ownerPath, measurementsPath].some((path) => resolve(path) === target)) {
    throw new Error("The fleet evidence output must be separate from its inputs");
  }
  const [owner, measurements] = await Promise.all([
    readJSON(ownerPath),
    readJSON(measurementsPath),
  ]);
  const result = buildFleetSnapshot(owner, measurements, nowMs, maxAgeMs);
  const content = JSON.stringify(result.snapshot) + "\n";
  if (Buffer.byteLength(content) > MAX_FLEET_EVIDENCE_BYTES) {
    throw new Error("Fleet evidence exceeds the snapshot size limit");
  }
  const temp = join(dirname(target), "." + basename(target) + "." + randomUUID());
  try {
    await writeFile(temp, content, { flag: "wx", mode: 0o600 });
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true });
  }
  return result;
}
