import { describe, expect, test } from "bun:test";

import { calibrateFleetMeasurements } from "./fleet-evidence-calibrate.js";

const digest = "a".repeat(64);
const identity = {
  seat: "mac-test",
  owner: "test-owner",
  model: "test-model",
  runtimeRevision: "runtime-r1",
  profileDigest: digest,
};
const ready = {
  ...identity,
  taskType: "debug_diagnose",
  fixtureRevision: "taskset-r1",
  protocolDigest: digest,
  artifact: "campaign/fixture-grade.json",
  deadlineMs: 240_000,
};
const observations = [
  { ...ready, attempt: "a", outcome: "accepted", elapsedMs: 470, switchMs: 300, retryMs: 20 },
  { ...ready, attempt: "b", outcome: "incorrect_output", elapsedMs: 100, switchMs: 0, retryMs: 0 },
  { ...ready, attempt: "c", outcome: "backend_failure", elapsedMs: 600, switchMs: 300, retryMs: 0 },
];

describe("fleet workload calibration", () => {
  test("keeps model acceptance separate from failed-run overhead", () => {
    const result = calibrateFleetMeasurements({ schemaVersion: 1, observations });
    expect(result.workloads.debug_diagnose?.deadlineMs).toBe(240_000);
    expect(result.workloads.debug_diagnose?.candidates[0]).toMatchObject({
      ...identity,
      queueMs: 0,
      switchMs: 300,
      prefillMs: 0,
      executionMs: 125,
      validationMs: 0,
      retryMs: 310,
      quality: { accepted: 1, attempted: 2 },
    });
  });

  test("does not blend changed model or matched-protocol identity", () => {
    for (const changed of [
      { ...observations[1], runtimeRevision: "runtime-r2" },
      { ...observations[1], protocolDigest: "b".repeat(64) },
      { ...observations[1], deadlineMs: 480_000 },
    ]) {
      expect(() =>
        calibrateFleetMeasurements({ schemaVersion: 1, observations: [observations[0], changed] }),
      ).toThrow("mixed calibration");
    }
  });

  test("rejects duplicate and invalid attempts", () => {
    expect(() =>
      calibrateFleetMeasurements({
        schemaVersion: 1,
        observations: [observations[0], observations[0]],
      }),
    ).toThrow("duplicate attempt");
    expect(() =>
      calibrateFleetMeasurements({
        schemaVersion: 1,
        observations: [{ ...observations[0], elapsedMs: 1 }],
      }),
    ).toThrow();
  });

  test("leaves quality and latency unknown until some independent grades exist", () => {
    expect(
      calibrateFleetMeasurements({ schemaVersion: 1, observations: [observations[2]] }).workloads,
    ).toEqual({});
  });

  test("retains a classified failure that consumed its entire window switching", () => {
    const failure = { ...observations[2], elapsedMs: 600, switchMs: 600 };
    expect(
      calibrateFleetMeasurements({ schemaVersion: 1, observations: [observations[0], failure] })
        .workloads.debug_diagnose?.candidates[0],
    ).toMatchObject({ quality: { accepted: 1, attempted: 1 }, retryMs: 620 });
  });
});
