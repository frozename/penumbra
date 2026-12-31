import { expect, test } from "bun:test";

import { SettingsDefaults, type SettingsInput } from "../src/settings.js";

test("returns defaults when nothing is overridden", () => {
  const env: NodeJS.ProcessEnv = {};
  const s = SettingsDefaults.build({ env, input: {} });
  expect(s.t0RetentionDays).toBe(30);
  expect(s.t1RollupIntervalSec).toBe(60);
  expect(s.t1SessionIdleMinutes).toBe(10);
  expect(s.backupRetentionDays).toBe(7);
  expect(s.prOrphanSweeperDryRun).toBe(true);
  expect(s.prOrphanSweeperIntervalMs).toBe(21_600_000);
  expect(s.reconcileTypecheckTimeoutSec).toBe(120);
  expect(s.reconcileTestTimeoutSec).toBe(300);
});

test("env var override beats default", () => {
  const env: NodeJS.ProcessEnv = {
    PENUMBRA_T0_RETENTION_DAYS: "30",
    PENUMBRA_RECONCILE_TYPECHECK_TIMEOUT_S: "45",
    PENUMBRA_RECONCILE_TEST_TIMEOUT_S: "90",
  };
  const s = SettingsDefaults.build({ env, input: {} });
  expect(s.t0RetentionDays).toBe(30);
  expect(s.reconcileTypecheckTimeoutSec).toBe(45);
  expect(s.reconcileTestTimeoutSec).toBe(90);
});

test("explicit input beats env var", () => {
  const env: NodeJS.ProcessEnv = { PENUMBRA_T0_RETENTION_DAYS: "30" };
  const input: SettingsInput = { t0RetentionDays: 5 };
  const s = SettingsDefaults.build({ env, input });
  expect(s.t0RetentionDays).toBe(5);
});

test("invalid env var number falls back to default and is reported", () => {
  const env: NodeJS.ProcessEnv = { PENUMBRA_T0_RETENTION_DAYS: "banana" };
  const { settings, warnings } = SettingsDefaults.buildWithWarnings({ env, input: {} });
  expect(settings.t0RetentionDays).toBe(30);
  expect(warnings[0]).toMatch(/PENUMBRA_T0_RETENTION_DAYS/);
});

test("non-trivial orphan grace defaults to 1440 minutes and accepts an integer env override", () => {
  expect(SettingsDefaults.build({ env: {}, input: {} })).toHaveProperty(
    "laneOrphanSweeperNonTrivialGraceMinutes",
    1440,
  );
  expect(
    SettingsDefaults.build({
      env: { PENUMBRA_LANE_ORPHAN_SWEEPER_NON_TRIVIAL_GRACE_MINUTES: "360" },
      input: {},
    }),
  ).toHaveProperty("laneOrphanSweeperNonTrivialGraceMinutes", 360);
});

for (const raw of ["0", "-1", "1.5", "banana"]) {
  test(`invalid non-trivial orphan grace ${raw} warns and falls back`, () => {
    const { settings, warnings } = SettingsDefaults.buildWithWarnings({
      env: { PENUMBRA_LANE_ORPHAN_SWEEPER_NON_TRIVIAL_GRACE_MINUTES: raw },
      input: {},
    });
    expect(warnings).toEqual([
      `invalid PENUMBRA_LANE_ORPHAN_SWEEPER_NON_TRIVIAL_GRACE_MINUTES=${raw}, using default`,
    ]);
    expect(settings).toHaveProperty("laneOrphanSweeperNonTrivialGraceMinutes", 1440);
  });
}

test("the worker-held cool-down defaults to 15 minutes and accepts an env override", () => {
  expect(SettingsDefaults.build({ env: {}, input: {} }).workerHeldCooldownMinutes).toBe(15);
  expect(
    SettingsDefaults.build({
      env: { PENUMBRA_WORKER_HELD_COOLDOWN_MINUTES: "0" },
      input: {},
    }).workerHeldCooldownMinutes,
  ).toBe(0);
  const { settings, warnings } = SettingsDefaults.buildWithWarnings({
    env: { PENUMBRA_WORKER_HELD_COOLDOWN_MINUTES: "-5" },
    input: {},
  });
  expect(settings.workerHeldCooldownMinutes).toBe(15);
  expect(warnings[0]).toMatch(/PENUMBRA_WORKER_HELD_COOLDOWN_MINUTES/);
});

test("start attribution is off by default and only PENUMBRA_START_ATTRIBUTION=1 turns it on", () => {
  expect(SettingsDefaults.build({ env: {}, input: {} }).startAttribution).toBe(false);
  expect(
    SettingsDefaults.build({ env: { PENUMBRA_START_ATTRIBUTION: "1" }, input: {} })
      .startAttribution,
  ).toBe(true);
  expect(
    SettingsDefaults.build({ env: { PENUMBRA_START_ATTRIBUTION: "0" }, input: {} })
      .startAttribution,
  ).toBe(false);
  const { settings, warnings } = SettingsDefaults.buildWithWarnings({
    env: { PENUMBRA_START_ATTRIBUTION: "true" },
    input: {},
  });
  expect(settings.startAttribution).toBe(false);
  expect(warnings).toEqual(["invalid PENUMBRA_START_ATTRIBUTION=true, using default"]);
});

test("start idempotency is off by default and PENUMBRA_START_IDEMPOTENCY selects shadow or on", () => {
  expect(SettingsDefaults.build({ env: {}, input: {} }).startIdempotency).toBe("off");
  for (const mode of ["off", "shadow", "on"] as const) {
    expect(
      SettingsDefaults.build({ env: { PENUMBRA_START_IDEMPOTENCY: mode }, input: {} })
        .startIdempotency,
    ).toBe(mode);
  }
  const { settings, warnings } = SettingsDefaults.buildWithWarnings({
    env: { PENUMBRA_START_IDEMPOTENCY: "1" },
    input: {},
  });
  expect(settings.startIdempotency).toBe("off");
  expect(warnings).toEqual(["invalid PENUMBRA_START_IDEMPOTENCY=1, using default"]);
});

test("follow-up turns are off by default and only PENUMBRA_CHAIN_CONTINUE_ENABLED=1 turns them on", () => {
  expect(SettingsDefaults.build({ env: {}, input: {} }).chainContinue).toBe(false);
  expect(
    SettingsDefaults.build({ env: { PENUMBRA_CHAIN_CONTINUE_ENABLED: "1" }, input: {} })
      .chainContinue,
  ).toBe(true);
  const { settings, warnings } = SettingsDefaults.buildWithWarnings({
    env: { PENUMBRA_CHAIN_CONTINUE_ENABLED: "yes" },
    input: {},
  });
  expect(settings.chainContinue).toBe(false);
  expect(warnings).toEqual(["invalid PENUMBRA_CHAIN_CONTINUE_ENABLED=yes, using default"]);
});

test("on-demand reviews are off by default and only PENUMBRA_ON_DEMAND_REVIEW=1 turns them on", () => {
  expect(SettingsDefaults.build({ env: {}, input: {} }).onDemandReview).toBe(false);
  expect(
    SettingsDefaults.build({ env: { PENUMBRA_ON_DEMAND_REVIEW: "1" }, input: {} }).onDemandReview,
  ).toBe(true);
  const { settings, warnings } = SettingsDefaults.buildWithWarnings({
    env: { PENUMBRA_ON_DEMAND_REVIEW: "true" },
    input: {},
  });
  expect(settings.onDemandReview).toBe(false);
  expect(warnings).toEqual(["invalid PENUMBRA_ON_DEMAND_REVIEW=true, using default"]);
});

test("the contract handshake is off by default and only PENUMBRA_CONTRACT_HANDSHAKE=1 turns it on", () => {
  expect(SettingsDefaults.build({ env: {}, input: {} }).contractHandshake).toBe(false);
  expect(
    SettingsDefaults.build({ env: { PENUMBRA_CONTRACT_HANDSHAKE: "1" }, input: {} })
      .contractHandshake,
  ).toBe(true);
  expect(
    SettingsDefaults.build({ env: { PENUMBRA_CONTRACT_HANDSHAKE: "0" }, input: {} })
      .contractHandshake,
  ).toBe(false);
  const { settings, warnings } = SettingsDefaults.buildWithWarnings({
    env: { PENUMBRA_CONTRACT_HANDSHAKE: "on" },
    input: {},
  });
  expect(settings.contractHandshake).toBe(false);
  expect(warnings).toEqual(["invalid PENUMBRA_CONTRACT_HANDSHAKE=on, using default"]);
});

test("the artifact manifest is off by default and only PENUMBRA_ARTIFACT_MANIFEST=1 turns it on", () => {
  expect(SettingsDefaults.build({ env: {}, input: {} }).artifactManifest).toBe(false);
  expect(
    SettingsDefaults.build({ env: { PENUMBRA_ARTIFACT_MANIFEST: "1" }, input: {} })
      .artifactManifest,
  ).toBe(true);
  const { settings, warnings } = SettingsDefaults.buildWithWarnings({
    env: { PENUMBRA_ARTIFACT_MANIFEST: "on" },
    input: {},
  });
  expect(settings.artifactManifest).toBe(false);
  expect(warnings).toEqual(["invalid PENUMBRA_ARTIFACT_MANIFEST=on, using default"]);
});

test("the content review is off by default and only PENUMBRA_CONTENT_REVIEW=1 turns it on", () => {
  expect(SettingsDefaults.build({ env: {}, input: {} }).contentReview).toBe(false);
  expect(
    SettingsDefaults.build({ env: { PENUMBRA_CONTENT_REVIEW: "1" }, input: {} }).contentReview,
  ).toBe(true);
  const { settings, warnings } = SettingsDefaults.buildWithWarnings({
    env: { PENUMBRA_CONTENT_REVIEW: "on" },
    input: {},
  });
  expect(settings.contentReview).toBe(false);
  expect(warnings).toEqual(["invalid PENUMBRA_CONTENT_REVIEW=on, using default"]);
});
