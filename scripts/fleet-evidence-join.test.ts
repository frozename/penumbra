import { expect, test } from "bun:test";

import { joinFleetTerminalEvidence } from "./fleet-evidence-join.js";

const identity = {
  seat: "seat-a",
  owner: "owner-a",
  model: "model-a",
  runtimeRevision: "runtime-a",
  profileDigest: "a".repeat(64),
};
const ownerIdentity = {
  ...identity,
  generationId: "generation-a",
  handoff: "handoff-a",
  claim: "b".repeat(64),
};
const terminal = {
  ...ownerIdentity,
  requestId: "turn-1",
  startedAtMs: 1_010,
  endedAtMs: 1_030,
  status: "completed",
};
const later = { ...terminal, requestId: "turn-2", startedAtMs: 1_031, endedAtMs: 1_050 };
const grade = {
  ...ownerIdentity,
  requestIds: ["turn-1", "turn-2"],
  submittedAtMs: 1_000,
  finishedAtMs: 1_100,
  observation: {
    ...identity,
    attempt: "attempt-a",
    fixtureRevision: "fixture-a",
    protocolDigest: "c".repeat(64),
    taskType: "implement_small",
    artifact: "independent-test-output",
    outcome: "accepted",
    elapsedMs: 100,
    switchMs: 4,
    retryMs: 5,
  },
};
const outcomes = { schemaVersion: 1, attempts: [grade] };

test("qualifies one independently accepted task after both logical requests complete on the same exact generation", () => {
  const result = joinFleetTerminalEvidence(outcomes, {
    schemaVersion: 1,
    terminals: [later, terminal],
  });
  expect(result.rejected).toEqual([]);
  expect(result.acceptedAttempts).toBe(1);
  expect(result.measurements.workloads.implement_small?.candidates[0]).toMatchObject({
    ...identity,
    switchMs: 4,
    retryMs: 5,
    executionMs: 91,
    quality: { accepted: 1, attempted: 1 },
  });
});

test("missing, late, cancelled and mismatched terminals cannot qualify from the grading result alone", () => {
  for (const terminals of [
    [terminal],
    [terminal, { ...later, generationId: "wrong-generation" }],
    [terminal, { ...later, runtimeRevision: "wrong-runtime" }],
    [terminal, { ...later, profileDigest: "d".repeat(64) }],
    [terminal, { ...later, claim: "d".repeat(64) }],
    [terminal, { ...later, endedAtMs: 1_101 }],
    [terminal, { ...later, startedAtMs: 1_025 }],
    [terminal, { ...later, status: "cancelled" }],
  ]) {
    const result = joinFleetTerminalEvidence(outcomes, { schemaVersion: 1, terminals });
    expect(result.acceptedAttempts).toBe(0);
    expect(result.rejected[0]?.attempt).toBe("attempt-a");
    expect(result.measurements.workloads).toEqual({});
  }
});

test("rejects replay and duplicate grading, even when labels or input order differ", () => {
  expect(() =>
    joinFleetTerminalEvidence(outcomes, { schemaVersion: 1, terminals: [terminal, later, later] }),
  ).toThrow("duplicate owner terminal");
  expect(() =>
    joinFleetTerminalEvidence(
      {
        schemaVersion: 1,
        attempts: [
          grade,
          { ...grade, observation: { ...grade.observation, attempt: "attempt-b" } },
        ],
      },
      { schemaVersion: 1, terminals: [terminal, later] },
    ),
  ).toThrow("duplicate dispatch claim");
});

test("a cancellation after the final owner response excludes only that attempt", () => {
  const cancelled = {
    ...grade,
    cancelledAtMs: 1_080,
    observation: { ...grade.observation, attempt: "cancelled" },
  };
  const switched = {
    ...identity,
    profileDigest: "e".repeat(64),
    seat: "seat-b",
    model: "model-b",
  };
  const binding = {
    ...switched,
    generationId: "generation-b",
    handoff: "handoff-b",
    claim: "f".repeat(64),
  };
  const next = {
    ...grade,
    ...binding,
    submittedAtMs: 1_100,
    finishedAtMs: 1_200,
    observation: { ...grade.observation, ...switched, attempt: "switched" },
  };
  const terminals = [
    terminal,
    later,
    { ...terminal, ...binding, startedAtMs: 1_110, endedAtMs: 1_130 },
    { ...later, ...binding, startedAtMs: 1_131, endedAtMs: 1_150 },
  ];
  const join = (first: typeof grade): ReturnType<typeof joinFleetTerminalEvidence> =>
    joinFleetTerminalEvidence(
      { schemaVersion: 1, attempts: [first, next] },
      { schemaVersion: 1, terminals },
    );
  const paired = join(grade);
  expect(paired.acceptedAttempts).toBe(2);
  expect(paired.measurements.workloads.implement_small?.candidates.map((row) => row.seat)).toEqual([
    "seat-a",
    "seat-b",
  ]);
  const result = join(cancelled);
  expect(result.rejected).toEqual([{ attempt: "cancelled", reason: "cancelled_attempt" }]);
  expect(result.acceptedAttempts).toBe(1);
  expect(result.measurements.workloads.implement_small?.candidates.map((row) => row.seat)).toEqual([
    "seat-b",
  ]);
});
