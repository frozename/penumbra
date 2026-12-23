import type { FleetSeatEvidence } from "@penumbra/core";

import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readFleetPolicySnapshot } from "@src/routes/fleet-evidence-reader.js";
import {
  buildFleetSnapshot,
  publishFleetEvidence,
} from "@src/services/fleet-evidence-publisher.js";

const NOW = 1_700_000_000_000;
const IDENTITY = {
  seat: "isolated-owner-acp",
  owner: "isolated-owner",
  model: "fixture.gguf",
  runtimeRevision: "runtime-rev",
  profileDigest: "a".repeat(64),
};
const GENERATION = {
  owner: IDENTITY.owner,
  model: IDENTITY.model,
  runtimeRevision: IDENTITY.runtimeRevision,
  profileDigest: IDENTITY.profileDigest,
  generationId: "current-instance",
  observedAtMs: NOW - 2_000,
  outcome: "passed",
  artifact: "owner-completion-receipt.json",
};
const OWNER = {
  ...IDENTITY,
  generationId: "current-instance",
  generation: GENERATION,
  resourceGroup: "owner-a",
  residency: "resident",
  observedAtMs: NOW - 1_000,
  admission: "available",
  contextWindowTokens: 131_072,
  maxOutputTokens: 8_192,
  capabilities: ["tool_use"],
  artifact: "owner-observation.json",
};
const MEASUREMENT = {
  ...IDENTITY,
  queueMs: 0,
  switchMs: 0,
  prefillMs: 1_000,
  executionMs: 10_000,
  validationMs: 2_000,
  retryMs: 1_000,
  quality: { accepted: 7, attempted: 10 },
  artifact: "matched-cohort.json",
};

function ownerFeed(...candidates: unknown[]): unknown {
  return { schemaVersion: 1, candidates };
}

function evidenceFeed(...candidates: unknown[]): unknown {
  return { schemaVersion: 1, workloads: { implement_substantial: { candidates } } };
}

test("joins exact owner generation and measured quality with provenance and the oldest observation", () => {
  const result = buildFleetSnapshot(
    ownerFeed(OWNER),
    evidenceFeed({ ...MEASUREMENT, switchMs: 99_000 }),
    NOW,
    30_000,
  );
  expect(result.snapshot.observedAtMs).toBe(GENERATION.observedAtMs);
  expect(result.snapshot.workloads.implement_substantial?.candidates[0]).toMatchObject({
    seat: IDENTITY.seat,
    generationHealthy: true,
    admission: "available",
    switchMs: 0,
    quality: MEASUREMENT.quality,
    provenance: {
      ...IDENTITY,
      generationId: GENERATION.generationId,
      ownerArtifact: OWNER.artifact,
      generationArtifact: GENERATION.artifact,
      measurementArtifact: MEASUREMENT.artifact,
    },
  });
  expect(result.issues).toEqual([]);
});

test.each([
  ["missing", undefined],
  ["mismatched incarnation", { ...GENERATION, generationId: "previous-instance" }],
  ["mismatched model", { ...GENERATION, model: "other-model" }],
  ["mismatched runtime", { ...GENERATION, runtimeRevision: "old-engine" }],
  ["stale", { ...GENERATION, observedAtMs: NOW - 31_000 }],
  ["future", { ...GENERATION, observedAtMs: NOW + 1 }],
  ["newer than owner capture", { ...GENERATION, observedAtMs: OWNER.observedAtMs + 1 }],
])(
  "treats %s readiness receipt as unverified even if owner claims available",
  (_name, generation) => {
    const result = buildFleetSnapshot(
      ownerFeed({ ...OWNER, generation }),
      evidenceFeed(MEASUREMENT),
      NOW,
      30_000,
    );
    expect(result.snapshot.workloads.implement_substantial?.candidates[0]?.generationHealthy).toBe(
      false,
    );
    expect(result.issues.map(({ reason }) => reason)).toEqual(["generation_unverified"]);
  },
);

test.each(["blocked", "unknown"])(
  "does not convert %s owner admission to available",
  (admission) => {
    const result = buildFleetSnapshot(
      ownerFeed({ ...OWNER, admission }),
      evidenceFeed(MEASUREMENT),
      NOW,
      30_000,
    );
    const candidate = result.snapshot.workloads.implement_substantial?.candidates[0];
    expect(candidate?.generationHealthy).toBe(true);
    expect(candidate?.admission).toBe(admission);
  },
);

test("a cold observation requires exact prior qualification and a current owner admission", () => {
  const qualification = {
    owner: IDENTITY.owner,
    model: IDENTITY.model,
    runtimeRevision: IDENTITY.runtimeRevision,
    profileDigest: IDENTITY.profileDigest,
    observedAtMs: NOW - 2_000,
    outcome: "passed",
    artifact: "cold-qualification.json",
  };
  const cold = { ...OWNER, residency: "cold", generation: undefined, generationId: undefined };
  const from = (owner: unknown, switchMs = 90_000): FleetSeatEvidence | undefined =>
    buildFleetSnapshot(ownerFeed(owner), evidenceFeed({ ...MEASUREMENT, switchMs }), NOW, 30_000)
      .snapshot.workloads.implement_substantial?.candidates[0];
  expect(from(cold)?.generationHealthy).toBe(false);
  expect(
    from({ ...cold, qualification: { ...qualification, profileDigest: "b".repeat(64) } })
      ?.generationHealthy,
  ).toBe(false);
  expect(from({ ...cold, qualification, admission: "unknown" })?.generationHealthy).toBe(false);
  expect(from({ ...cold, qualification }, 0)?.admission).toBe("unknown");
  expect(from({ ...cold, qualification })).toMatchObject({
    residency: "cold",
    generationHealthy: true,
    admission: "available",
    switchMs: 90_000,
    provenance: { qualificationArtifact: qualification.artifact },
  });
});

test("retains a fresh failed receipt from the same incarnation as a verified negative", () => {
  const result = buildFleetSnapshot(
    ownerFeed({ ...OWNER, generation: { ...GENERATION, outcome: "failed" } }),
    evidenceFeed(MEASUREMENT),
    NOW,
    30_000,
  );
  expect(result.snapshot.workloads.implement_substantial?.candidates[0]).toMatchObject({
    generationHealthy: false,
    provenance: { verificationOutcome: "failed", generationArtifact: GENERATION.artifact },
  });
  expect(result.issues.map(({ reason }) => reason)).toEqual(["generation_failed"]);
});

test.each([
  ["stale_owner", { ...OWNER, observedAtMs: NOW - 31_000 }, MEASUREMENT],
  ["stale_owner", { ...OWNER, observedAtMs: NOW + 1 }, MEASUREMENT],
  ["measurement_identity_mismatch", OWNER, { ...MEASUREMENT, runtimeRevision: "old-version" }],
  ["measurement_identity_mismatch", OWNER, { ...MEASUREMENT, profileDigest: "b".repeat(64) }],
  ["owner_missing", { ...OWNER, seat: "another-seat" }, MEASUREMENT],
] as const)("reports %s and omits unjoinable rows", (reason, owner, measurement) => {
  const result = buildFleetSnapshot(ownerFeed(owner), evidenceFeed(measurement), NOW, 30_000);
  expect(result.snapshot.workloads).toEqual({});
  expect(result.issues.map((issue) => issue.reason)).toEqual([reason]);
});

test("rejects duplicate owner rows and mismatched measurement counts", () => {
  expect(() =>
    buildFleetSnapshot(ownerFeed(OWNER, OWNER), evidenceFeed(MEASUREMENT), NOW, 30_000),
  ).toThrow();
  expect(() =>
    buildFleetSnapshot(
      ownerFeed(OWNER),
      evidenceFeed({ ...MEASUREMENT, quality: { accepted: 11, attempted: 10 } }),
      NOW,
      30_000,
    ),
  ).toThrow();
});

test("publication is atomic, readable by the live adapter and keeps its old observation on failed inputs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "penumbra-publish-evidence-"));
  const ownerPath = join(dir, "owner.json");
  const measurementsPath = join(dir, "measurements.json");
  const outputPath = join(dir, "snapshot.json");
  const options = { ownerPath, measurementsPath, outputPath, nowMs: NOW, maxAgeMs: 30_000 };
  try {
    await writeFile(ownerPath, JSON.stringify(ownerFeed(OWNER)));
    await writeFile(measurementsPath, JSON.stringify(evidenceFeed(MEASUREMENT)));
    const result = await publishFleetEvidence(options);
    expect(readFleetPolicySnapshot(outputPath)).toEqual(result.snapshot);
    const original = await readFile(outputPath, "utf8");
    await writeFile(outputPath, JSON.stringify({ ...result.snapshot, observedAtMs: NOW }));
    expect(readFleetPolicySnapshot(outputPath)).toBeUndefined();
    await writeFile(outputPath, original);
    await writeFile(ownerPath, "invalid-json");
    const failure = await publishFleetEvidence({ ...options, nowMs: NOW + 5_000 }).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(SyntaxError);
    expect(await readFile(outputPath, "utf8")).toBe(original);
    await truncate(ownerPath, 2 * 1024 * 1024 + 1);
    for (const badInput of [dir, ownerPath]) {
      const rejection = await publishFleetEvidence({ ...options, ownerPath: badInput }).catch(
        (error: unknown) => error,
      );
      expect(String(rejection)).toContain("inputs must be regular files between 1 byte and 2 MiB");
      expect(await readFile(outputPath, "utf8")).toBe(original);
    }
    expect((await readdir(dir)).toSorted()).toEqual([
      "measurements.json",
      "owner.json",
      "snapshot.json",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
