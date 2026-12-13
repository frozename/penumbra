import { createHash } from "node:crypto";
import { z } from "zod";

import {
  calibrateFleetMeasurements,
  FleetCalibrationObservationSchema,
} from "./fleet-evidence-calibrate.js";

const id = z.string().min(1).max(128);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const ms = z.number().int().nonnegative();
const identity = {
  seat: id,
  owner: id,
  model: z.string().min(1).max(512),
  runtimeRevision: id,
  profileDigest: digest,
};
const attemptIdentity = {
  ...identity,
  generationId: id,
  handoff: id,
  claim: digest,
};
const gradeSchema = z.strictObject({
  ...attemptIdentity,
  requestIds: z.array(id).min(1).max(256),
  submittedAtMs: ms,
  finishedAtMs: ms,
  cancelledAtMs: ms.optional(),
  observation: FleetCalibrationObservationSchema,
});
const terminalSchema = z.strictObject({
  ...attemptIdentity,
  requestId: id,
  startedAtMs: ms,
  endedAtMs: ms,
  status: z.enum(["completed", "backend_failure", "timeout", "cancelled"]),
});

const gradesSchema = z.strictObject({
  schemaVersion: z.literal(1),
  attempts: z.array(gradeSchema).max(10_000),
});
const terminalsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  terminals: z.array(terminalSchema).max(50_000),
});
type Grade = z.infer<typeof gradeSchema>;
type Terminal = z.infer<typeof terminalSchema>;
type Observation = Grade["observation"];
type Refusal =
  | "cancelled_attempt"
  | "incomplete_request_set"
  | "identity_mismatch"
  | "outside_attempt"
  | "incompatible_terminal";

interface JoinedFleetEvidence {
  schemaVersion: 1;
  acceptedAttempts: number;
  observations: Observation[];
  measurements: ReturnType<typeof calibrateFleetMeasurements>;
  rejected: { attempt: string; reason: Refusal }[];
}

function dispatchKey({ handoff, claim }: { handoff: string; claim: string }): string {
  return JSON.stringify([handoff, claim]);
}

function ownerEvents(terminals: Terminal[]): Map<string, Map<string, Terminal>> {
  const events = new Map<string, Map<string, Terminal>>();
  for (const terminal of terminals) {
    const key = dispatchKey(terminal);
    const requests = events.get(key) ?? new Map<string, Terminal>();
    if (requests.has(terminal.requestId)) throw new Error("duplicate owner terminal");
    requests.set(terminal.requestId, terminal);
    events.set(key, requests);
  }
  return events;
}

function matchesBinding(
  left: Pick<Observation, keyof typeof identity>,
  right: Terminal | Grade,
): boolean {
  return (
    left.seat === right.seat &&
    left.owner === right.owner &&
    left.model === right.model &&
    left.runtimeRevision === right.runtimeRevision &&
    left.profileDigest === right.profileDigest
  );
}

function compatibleTerminals(grade: Grade, terminals: Terminal[]): boolean {
  const outcome = grade.observation.outcome;
  if (outcome === "backend_failure" || outcome === "timeout") {
    return (
      terminals.some(({ status }) => status === outcome) &&
      terminals.every(({ status }) => status === "completed" || status === outcome)
    );
  }
  return terminals.every(({ status }) => status === "completed");
}

function verifyAttempt(
  grade: Grade,
  events: Map<string, Terminal> | undefined,
): { reason: Refusal } | { observation: Observation } {
  // Owner completion can precede a dispatch cancellation during independent grading.
  if (grade.cancelledAtMs !== undefined) return { reason: "cancelled_attempt" };
  const ids = new Set(grade.requestIds);
  if (
    !events ||
    ids.size !== grade.requestIds.length ||
    events.size !== ids.size ||
    Array.from(ids).some((id) => !events.has(id))
  )
    return { reason: "incomplete_request_set" };
  const terminals = grade.requestIds.flatMap((id) => {
    const terminal = events.get(id);
    return terminal ? [terminal] : [];
  });
  if (
    !matchesBinding(grade.observation, grade) ||
    terminals.some(
      (event) => !matchesBinding(grade, event) || event.generationId !== grade.generationId,
    )
  )
    return { reason: "identity_mismatch" };
  if (
    grade.finishedAtMs - grade.submittedAtMs !== grade.observation.elapsedMs ||
    terminals.some(
      ({ startedAtMs, endedAtMs }) =>
        startedAtMs < grade.submittedAtMs ||
        endedAtMs > grade.finishedAtMs ||
        startedAtMs >= endedAtMs,
    )
  )
    return { reason: "outside_attempt" };
  if (
    terminals.some(
      (terminal, index) =>
        terminal.startedAtMs < (terminals[index - 1]?.endedAtMs ?? grade.submittedAtMs),
    )
  )
    return { reason: "outside_attempt" };
  if (!compatibleTerminals(grade, terminals)) return { reason: "incompatible_terminal" };

  const proof = createHash("sha256").update(JSON.stringify({ grade, terminals })).digest("hex");
  return { observation: { ...grade.observation, artifact: "terminal-join:" + proof } };
}

export function joinFleetTerminalEvidence(grades: unknown, owners: unknown): JoinedFleetEvidence {
  const { attempts } = gradesSchema.parse(grades);
  const events = ownerEvents(terminalsSchema.parse(owners).terminals);
  const gradedClaims = new Set<string>();
  const gradedAttempts = new Set<string>();
  const observations: Observation[] = [];
  const rejected: JoinedFleetEvidence["rejected"] = [];
  for (const grade of attempts.toSorted((a, b) =>
    a.observation.attempt.localeCompare(b.observation.attempt, "en"),
  )) {
    const key = dispatchKey(grade);
    const attempt = grade.observation.attempt;
    if (gradedClaims.has(key)) throw new Error("duplicate dispatch claim");
    if (gradedAttempts.has(attempt)) throw new Error("duplicate graded attempt");
    gradedClaims.add(key);
    gradedAttempts.add(attempt);
    const result = verifyAttempt(grade, events.get(key));
    if ("reason" in result) rejected.push({ attempt, reason: result.reason });
    else observations.push(result.observation);
  }
  return {
    schemaVersion: 1,
    acceptedAttempts: observations.filter(({ outcome }) => outcome === "accepted").length,
    observations,
    measurements:
      observations.length === 0
        ? { schemaVersion: 1, workloads: {} }
        : calibrateFleetMeasurements({ schemaVersion: 1, observations }),
    rejected,
  };
}

async function readInput(path: string): Promise<unknown> {
  const file = Bun.file(path);
  if (file.size > 8 * 1024 * 1024) throw new Error("fleet evidence exceeds 8 MiB");
  return (await file.json()) as unknown;
}

if (import.meta.main) {
  const [grading, owner] = Bun.argv.slice(2);
  if (!grading || !owner || Bun.argv.length !== 4)
    throw new Error("usage: bun scripts/fleet-evidence-join.ts GRADES.json TERMINALS.json");
  const result = joinFleetTerminalEvidence(await readInput(grading), await readInput(owner));
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  if (result.rejected.length > 0) process.exitCode = 2;
}
