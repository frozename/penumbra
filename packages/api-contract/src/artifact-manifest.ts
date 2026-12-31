import { z } from "zod";

import { AttributionSchema } from "./attribution.js";

// PENUMBRA_ARTIFACT_MANIFEST: the files an attempt left in its workspace,
// emitted once at the attempt's end and served by
// GET /handoffs/:id/artifact-manifest; each listed file's bytes are served by
// GET /handoffs/:id/artifact-blob?sha256=<hex>.

export const ARTIFACT_MANIFEST_SCHEMA = "penumbra.artifact-manifest/v1" as const;
export const ARTIFACT_MANIFEST_MAX_ENTRIES = 256;
export const ARTIFACT_MANIFEST_MAX_EXCLUDED = 256;
export const ARTIFACT_MANIFEST_EVENT_KIND = "artifact.manifest" as const;

export const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);

// Workspace-relative POSIX: no leading "/", no empty, "." or ".." segment, no
// backslash, no C0 control character or U+007F.
function hasControlOrBackslash(path: string): boolean {
  for (const char of path) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f || char === "\\") return true;
  }
  return false;
}

export const ArtifactManifestPathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((path) => !hasControlOrBackslash(path), "control character or backslash")
  .refine(
    (path) =>
      path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== ".."),
    "empty, '.' or '..' segment",
  );

export const ArtifactManifestMediaTypeSchema = z
  .string()
  .max(127)
  .regex(/^[a-z0-9][a-z0-9.+-]{0,62}\/[a-z0-9][a-z0-9.+-]{0,62}$/);

export const ArtifactAttemptOutcomeSchema = z.enum(["completed", "failed", "cancelled"]);
export type ArtifactAttemptOutcome = z.infer<typeof ArtifactAttemptOutcomeSchema>;

export const ArtifactManifestSourceSchema = z.enum(["workspace", "cell_export"]);
export type ArtifactManifestSource = z.infer<typeof ArtifactManifestSourceSchema>;

export const ARTIFACT_MANIFEST_EXCLUSION_REASONS = [
  "symlink",
  "outside_workspace",
  "too_large",
  "credential_content",
] as const;
export const ArtifactManifestExclusionReasonSchema = z.enum(ARTIFACT_MANIFEST_EXCLUSION_REASONS);
export type ArtifactManifestExclusionReason = z.infer<typeof ArtifactManifestExclusionReasonSchema>;

export const ArtifactManifestEntrySchema = z.object({
  path: ArtifactManifestPathSchema,
  kind: z.literal("file"),
  bytes: z.number().int().nonnegative(),
  sha256: Sha256HexSchema,
  media_type: ArtifactManifestMediaTypeSchema,
  declared_type: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,63}$/)
    .nullable(),
  title: z.string().max(200).optional(),
  produced_by_step: z.string().max(128).nullable(),
  declared_checks: z.array(z.unknown()).max(16).optional(),
  source: ArtifactManifestSourceSchema,
});
export type ArtifactManifestEntry = z.infer<typeof ArtifactManifestEntrySchema>;

export const ArtifactManifestExclusionSchema = z.object({
  path: z.string().max(512),
  reason: ArtifactManifestExclusionReasonSchema,
});
export type ArtifactManifestExclusion = z.infer<typeof ArtifactManifestExclusionSchema>;

export const ArtifactWorkspaceRefSchema = z.object({
  kind: z.string().min(1).max(32),
  id: z.string(),
  head_rev: z
    .string()
    .regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/)
    .nullable(),
});

export const ArtifactManifestDigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);

export const ArtifactManifestV1Schema = z.object({
  schema: z.literal(ARTIFACT_MANIFEST_SCHEMA),
  handoff_id: z.string(),
  attribution: AttributionSchema.nullable(),
  workspace_ref: ArtifactWorkspaceRefSchema,
  attempt_outcome: ArtifactAttemptOutcomeSchema,
  emitted_at: z.iso.datetime(),
  // SHA-256 of the RFC 8785 (JCS) serialisation of `entries`, UTF-8.
  manifest_digest: ArtifactManifestDigestSchema,
  entries: z.array(ArtifactManifestEntrySchema).max(ARTIFACT_MANIFEST_MAX_ENTRIES),
  truncated: z.boolean(),
  excluded: z.array(ArtifactManifestExclusionSchema).max(ARTIFACT_MANIFEST_MAX_EXCLUDED),
});
export type ArtifactManifestV1 = z.infer<typeof ArtifactManifestV1Schema>;

// The artifact.manifest dispatch event, recorded at emission; `entries` is the count.
export const ArtifactManifestEventMetaSchema = z.strictObject({
  handoff_id: z.string(),
  manifest_digest: ArtifactManifestDigestSchema,
  attempt_outcome: ArtifactAttemptOutcomeSchema,
  entries: z.number().int().nonnegative().max(ARTIFACT_MANIFEST_MAX_ENTRIES),
  truncated: z.boolean(),
});
export type ArtifactManifestEventMeta = z.infer<typeof ArtifactManifestEventMetaSchema>;
