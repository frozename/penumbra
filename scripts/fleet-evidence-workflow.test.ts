import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readFleetPolicySnapshot } from "../packages/daemon/src/routes/fleet-evidence-reader.js";
import { publishFleetEvidence } from "../packages/daemon/src/services/fleet-evidence-publisher.js";
import { calibrateFleetMeasurements } from "./fleet-evidence-calibrate.js";
import { projectFleetOwnerFeed } from "./fleet-owner-feed.js";

const profileDigest = "f".repeat(64);
const identity = {
  seat: "test-bun-owner-acp",
  owner: "test-bun-owner",
  model: "test-model.gguf",
  runtimeRevision: "runtime-test-commit",
  profileDigest,
};
const nowMs = 70_000;

function ownerFixture(): Record<string, unknown> {
  const profile = "test-profile";
  const workload = "test-model-workload";
  const generationId = "verified-test-process-generation";
  return {
    schemaVersion: 1,
    bindings: [
      {
        ...identity,
        profile,
        workload,
        slots: 1,
        resourceGroup: "test-physical-mac",
        contextWindowTokens: 32_768,
        maxOutputTokens: 4096,
        capabilities: ["tool_use"],
      },
    ],
    owners: [
      {
        observedAtMs: nowMs - 100,
        artifact: "test-native-owner-status",
        runtimeBindings: [
          {
            workload,
            model: identity.model,
            runtimeRevision: identity.runtimeRevision,
            profileDigest,
          },
        ],
        status: {
          node: identity.owner,
          managed: {
            ownerNodeId: identity.owner,
            ledger: "available",
            profile: { kind: "selected", profile },
            claims: [{ state: "resident", workload }],
          },
          leases: {
            status: "available",
            scope: "serving-process",
            workloads: [{ workload, phase: "open", activeLeaseCount: 0, waiters: 0 }],
          },
          nativeGenerationsObservedAtMs: nowMs - 150,
          nativeGenerations: [
            { workload, kind: "ModelHost", specDigest: profileDigest, generationId },
          ],
        },
      },
    ],
    receipts: [
      {
        seat: identity.seat,
        generation: {
          owner: identity.owner,
          model: identity.model,
          runtimeRevision: identity.runtimeRevision,
          profileDigest,
          generationId,
          observedAtMs: nowMs - 200,
          artifact: "independent-exact-model-test-receipt",
          outcome: "passed",
        },
      },
    ],
  };
}

test("joins pinned work and observed owner state into the exact daemon snapshot reader", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fleet-evidence-workflow-"));
  const ownerPath = join(dir, "owner.json");
  const measurementsPath = join(dir, "measurement.json");
  const outputPath = join(dir, "snapshot.json");
  try {
    const observations = {
      schemaVersion: 1,
      observations: [
        {
          ...identity,
          attempt: "grader-attempt-terminal",
          taskType: "implement_small",
          fixtureRevision: "fixture-r1",
          protocolDigest: "a".repeat(64),
          artifact: "independent-executable-grade",
          outcome: "accepted",
          elapsedMs: 20_000,
          switchMs: 15_000,
          retryMs: 0,
        },
      ],
    };
    await Promise.all([
      Bun.write(ownerPath, JSON.stringify(projectFleetOwnerFeed(ownerFixture()))),
      Bun.write(measurementsPath, JSON.stringify(calibrateFleetMeasurements(observations))),
    ]);
    const options = { ownerPath, measurementsPath, outputPath, nowMs, maxAgeMs: 30_000 };
    expect((await publishFleetEvidence(options)).issues).toEqual([]);
    const snapshot = readFleetPolicySnapshot(outputPath);
    expect(snapshot?.observedAtMs).toBe(nowMs - 200);
    expect(snapshot?.workloads.implement_small?.candidates[0]).toMatchObject({
      seat: identity.seat,
      generationHealthy: true,
      admission: "available",
      executionMs: 5_000,
      switchMs: 0,
      quality: { accepted: 1, attempted: 1 },
      provenance: { profileDigest, generationArtifact: "independent-exact-model-test-receipt" },
    });
    await publishFleetEvidence({ ...options, nowMs: nowMs + 30_001 });
    expect(readFleetPolicySnapshot(outputPath)?.workloads.implement_small).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
