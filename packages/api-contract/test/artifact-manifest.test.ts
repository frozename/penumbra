import { describe, expect, test } from "bun:test";

import {
  API_CONTRACT_VERSION,
  ARTIFACT_MANIFEST_EVENT_KIND,
  ARTIFACT_MANIFEST_EXCLUSION_REASONS,
  ArtifactManifestEventMetaSchema,
  ArtifactManifestPathSchema,
  ArtifactManifestV1Schema,
  CONTRACT_FEATURES,
  DispatchEventKindSchema,
  HealthFeaturesSchema,
  PLATFORM_SUBSET,
} from "../src/index.js";

const SHA = "a".repeat(64);

const entry = {
  path: "outputs/table.csv",
  kind: "file",
  bytes: 12,
  sha256: SHA,
  media_type: "text/csv",
  declared_type: null,
  produced_by_step: null,
  source: "workspace",
};

const manifest = {
  schema: "penumbra.artifact-manifest/v1",
  handoff_id: "11111111-1111-4111-8111-111111111111",
  attribution: null,
  workspace_ref: { kind: "git", id: "agent/x", head_rev: "b".repeat(40) },
  attempt_outcome: "completed",
  emitted_at: "2026-12-01T12:00:00.000Z",
  manifest_digest: `sha256:${SHA}`,
  entries: [entry],
  truncated: false,
  excluded: [{ path: "link.txt", reason: "symlink" }],
};

const healthBody = {
  status: "ok",
  build: { source: "git", commit: "0123456789abcdef0123456789abcdef01234567", schemaVersion: 50 },
  features: {
    attribution: true,
    start_idempotency: "on",
    chain_continue: true,
    expiring_credit_withhold: true,
    isolation_requirement: true,
    on_demand_review: true,
    on_demand_review_isolation: true,
    inference_scope: true,
    sandbox_lease_events: true,
    content_review: true,
  },
  contract: { version: API_CONTRACT_VERSION, features: [] },
};

describe("ArtifactManifestV1Schema", () => {
  test("parses a manifest with an entry and an exclusion", () => {
    const parsed: unknown = ArtifactManifestV1Schema.parse(manifest);
    expect(parsed).toEqual(manifest);
  });

  test("accepts every attempt outcome and refuses any other", () => {
    for (const outcome of ["completed", "failed", "cancelled"]) {
      expect(
        ArtifactManifestV1Schema.safeParse({ ...manifest, attempt_outcome: outcome }).success,
      ).toBe(true);
    }
    expect(
      ArtifactManifestV1Schema.safeParse({ ...manifest, attempt_outcome: "expired" }).success,
    ).toBe(false);
  });

  test("bounds entries and exclusions at 256 each", () => {
    const many = Array.from({ length: 257 }, (_, i) => ({ ...entry, path: `f${String(i)}` }));
    expect(ArtifactManifestV1Schema.safeParse({ ...manifest, entries: many }).success).toBe(false);
    expect(
      ArtifactManifestV1Schema.safeParse({ ...manifest, entries: many.slice(0, 256) }).success,
    ).toBe(true);
    const excluded = Array.from({ length: 257 }, (_, i) => ({
      path: `x${String(i)}`,
      reason: "too_large",
    }));
    expect(ArtifactManifestV1Schema.safeParse({ ...manifest, excluded }).success).toBe(false);
  });

  test("refuses a media type with upper case or parameters", () => {
    for (const mediaType of ["Text/CSV", "text/csv; charset=utf-8", "text", ""]) {
      const bad = { ...manifest, entries: [{ ...entry, media_type: mediaType }] };
      expect(ArtifactManifestV1Schema.safeParse(bad).success).toBe(false);
    }
  });

  test("names the four exclusion reasons", () => {
    expect(ARTIFACT_MANIFEST_EXCLUSION_REASONS).toEqual([
      "symlink",
      "outside_workspace",
      "too_large",
      "credential_content",
    ]);
  });
});

describe("ArtifactManifestPathSchema", () => {
  test("accepts workspace-relative POSIX paths", () => {
    for (const path of ["a", "outputs/table.csv", "dir/sub/file.tar.gz", "x".repeat(512)]) {
      expect(ArtifactManifestPathSchema.safeParse(path).success).toBe(true);
    }
  });

  test("refuses absolute paths, dot segments, empty segments, backslashes and control characters", () => {
    const bad = [
      "",
      "/etc/passwd",
      "../up",
      "a/../b",
      "a/./b",
      ".",
      "a//b",
      "a/",
      "a\\b",
      "tab\there",
      "nul\u0000",
      "del\u007F",
      "x".repeat(513),
    ];
    for (const path of bad) {
      expect({ path, ok: ArtifactManifestPathSchema.safeParse(path).success }).toEqual({
        path,
        ok: false,
      });
    }
  });
});

describe("artifact.manifest dispatch event", () => {
  test("is a dispatch event kind with the summary payload", () => {
    expect(ARTIFACT_MANIFEST_EVENT_KIND).toBe("artifact.manifest");
    expect(DispatchEventKindSchema.options).toContain("artifact.manifest");
    const meta = {
      handoff_id: manifest.handoff_id,
      manifest_digest: manifest.manifest_digest,
      attempt_outcome: "failed",
      entries: 1,
      truncated: false,
    };
    const parsedMeta: unknown = ArtifactManifestEventMetaSchema.parse(meta);
    expect(parsedMeta).toEqual(meta);
    expect(ArtifactManifestEventMetaSchema.safeParse({ ...meta, entries: -1 }).success).toBe(false);
    expect(ArtifactManifestEventMetaSchema.safeParse({ ...meta, extra: 1 }).success).toBe(false);
  });
});

describe("artifact_manifest contract feature", () => {
  test("is a contract feature name and a /health features key", () => {
    expect(CONTRACT_FEATURES).toContain("artifact_manifest");
    expect(HealthFeaturesSchema.parse({ artifact_manifest: false })).toEqual({
      artifact_manifest: false,
    });
    expect(HealthFeaturesSchema.safeParse({ artifact_manifest: "on" }).success).toBe(false);
  });

  test("the contract version is at least 0.10.0, the version that added the artifact manifest", () => {
    const [major = 0, minor = 0] = API_CONTRACT_VERSION.split(".").map(Number);
    expect(major > 0 || minor >= 10).toBe(true);
  });

  test("the /health subset requires features.artifact_manifest", () => {
    const health = PLATFORM_SUBSET.find((route) => route.id === "health");
    expect(health?.schema.safeParse(healthBody).success).toBe(false);
    expect(
      health?.schema.safeParse({
        ...healthBody,
        features: { ...healthBody.features, artifact_manifest: true },
      }).success,
    ).toBe(true);
  });

  test("the manifest route is in the platform subset, gated by artifact_manifest", () => {
    const route = PLATFORM_SUBSET.find((r) => r.id === "handoffs.artifact_manifest");
    expect(route).toMatchObject({
      method: "GET",
      path: "/handoffs/:id/artifact-manifest",
      status: 200,
      features: ["artifact_manifest"],
      fixture: "artifact-manifest.json",
    });
    expect(route?.schema.safeParse(manifest).success).toBe(true);
    expect(route?.schema.safeParse({ ...manifest, manifest_digest: "sha256:x" }).success).toBe(
      false,
    );
  });
});
