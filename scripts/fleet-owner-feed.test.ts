import { expect, test } from "bun:test";

import { projectFleetOwnerFeed } from "./fleet-owner-feed.js";

const digest = "a".repeat(64);
const binding = {
  seat: "local-test-acp",
  owner: "isolated",
  model: "test-checkpoint",
  runtimeRevision: "test-runtime",
  profileDigest: digest,
  contextWindowTokens: 4096,
  maxOutputTokens: 512,
  capabilities: ["tool_use"],
  resourceGroup: "same-device",
  profile: "test-profile",
  workload: "worker-a",
  slots: 2,
};
const status = {
  node: binding.owner,
  managed: {
    ownerNodeId: binding.owner,
    ledger: "available",
    profile: { kind: "selected", profile: binding.profile },
    claims: [{ workload: binding.workload, state: "resident" }],
  },
  leases: {
    status: "available",
    scope: "serving-process",
    workloads: [{ workload: binding.workload, phase: "open", activeLeaseCount: 1, waiters: 0 }],
  },
};
const generation = {
  owner: binding.owner,
  model: binding.model,
  runtimeRevision: binding.runtimeRevision,
  profileDigest: digest,
  generationId: "boot-8-process-9",
  observedAtMs: 3_999,
  outcome: "passed",
  artifact: "test-generation-proof",
};
const receipt = {
  seat: binding.seat,
  generation,
};
const currentGeneration = {
  workload: binding.workload,
  kind: "ModelHost",
  specDigest: digest,
  generationId: generation.generationId,
};
const currentRuntime = {
  workload: binding.workload,
  model: binding.model,
  runtimeRevision: binding.runtimeRevision,
  profileDigest: digest,
};

function project(
  state: Record<string, unknown>,
  receipts: unknown[] = [receipt],
  nativeGenerations: unknown[] = [currentGeneration],
): ReturnType<typeof projectFleetOwnerFeed>["candidates"][number] | undefined {
  return projectFleetOwnerFeed({
    schemaVersion: 1,
    bindings: [binding],
    owners: [
      {
        observedAtMs: 4_000,
        artifact: "owner-state",
        status: { ...state, nativeGenerations, nativeGenerationsObservedAtMs: 4_000 },
        runtimeBindings: [currentRuntime],
      },
    ],
    receipts,
  }).candidates[0];
}

test("projects a positively verified resident through the existing owner and lease observation", () => {
  expect(project(status)).toMatchObject({
    seat: binding.seat,
    model: binding.model,
    generationId: generation.generationId,
    generation,
    residency: "resident",
    admission: "available",
  });
});

test("refuses to use owner status or an unrelated incarnation alone as a generation receipt", () => {
  expect(project(status, [])).toMatchObject({ residency: "resident", admission: "unknown" });
  expect(project(status, [])?.generation).toBeUndefined();
  expect(project(status, [receipt], [])?.generation).toBeUndefined();
  expect(
    project(status, [receipt], [{ ...currentGeneration, generationId: "replacement" }])?.generation,
  ).toBeUndefined();
  expect(
    project(status, [{ ...receipt, generation: { ...generation, runtimeRevision: "old-runtime" } }])
      ?.generation,
  ).toBeUndefined();
});

test("does not count cold, busy or mismatched claims as available", () => {
  expect(project({ ...status, managed: { ...status.managed, claims: [] } })).toMatchObject({
    residency: "cold",
    admission: "unknown",
  });
  expect(
    project({
      ...status,
      leases: {
        ...status.leases,
        workloads: [{ workload: binding.workload, phase: "open", activeLeaseCount: 2, waiters: 0 }],
      },
    }),
  ).toMatchObject({ residency: "resident", admission: "blocked" });
  expect(
    project({ ...status, managed: { ...status.managed, ownerNodeId: "other" } }),
  ).toMatchObject({
    admission: "unknown",
  });
});
