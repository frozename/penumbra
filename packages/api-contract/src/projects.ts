import { z } from "zod";

import { AttributionSchema } from "./attribution.js";

// Non-git project contexts and project registration (docs/non-git-project-contexts.md).
// Types only: nothing in the daemon reads or serves these yet.

export const ProjectKindSchema = z.enum(["git", "directory", "scratch"]);
export type ProjectKind = z.infer<typeof ProjectKindSchema>;

/** The v1 API registers no git project (decision D4). */
export const RegistrableProjectKindSchema = z.enum(["directory", "scratch"]);
export type RegistrableProjectKind = z.infer<typeof RegistrableProjectKindSchema>;

// Stricter than SafeProjectIdSchema: the id is a path segment under the workspaces root.
export const RegistryProjectIdSchema = z
  .string()
  .max(64)
  .regex(/^[a-z][a-z0-9_-]*$/);

export const ELIGIBLE_AGENTS_MAX = 32;
export const EXPECTED_OUTPUTS_MAX = 32;
export const RELATIVE_OUTPUT_PATH_MAX = 256;

export const WORKSPACE_SEED_LIMITS_DEFAULT = { max_bytes: 1073741824, max_files: 10000 } as const;

// A leading "/" yields an empty first segment, so the segment check refuses it.
function isExactRelativePath(path: string): boolean {
  if (/[\\\0*?[\]{}]/.test(path)) return false;
  return path.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

/**
 * An exact POSIX relative path; v1 takes no globs. Stricter than the design text:
 * the glob characters * ? [ ] { } are refused too, so `report[1].md` is refused.
 * Relaxing this later stays compatible.
 */
export const RelativeOutputPathSchema = z
  .string()
  .min(1)
  .max(RELATIVE_OUTPUT_PATH_MAX)
  .refine(isExactRelativePath, "must be an exact relative path with no glob characters");

export const ProjectRegistrationRequestSchema = z
  .strictObject({
    project_id: RegistryProjectIdSchema,
    kind: RegistrableProjectKindSchema,
    root_path: z.string().min(1).max(1024).optional(),
    display_name: z.string().trim().min(1).max(120).optional(),
    eligible_agents: z.array(z.string().min(1).max(128)).min(1).max(ELIGIBLE_AGENTS_MAX),
    attribution: AttributionSchema.optional(),
  })
  .superRefine((body, ctx) => {
    if (body.kind === "directory" && body.root_path === undefined) {
      ctx.addIssue({ code: "custom", path: ["root_path"], message: "directory needs root_path" });
    }
    if (body.kind === "scratch" && body.root_path !== undefined) {
      ctx.addIssue({ code: "custom", path: ["root_path"], message: "scratch takes no root_path" });
    }
  });
export type ProjectRegistrationRequest = z.infer<typeof ProjectRegistrationRequestSchema>;

export const PROJECT_NOT_DISPATCHABLE_REASONS = [
  "flag_off",
  "disabled",
  "shadowed",
  "root_unavailable",
] as const;
export const ProjectNotDispatchableReasonSchema = z.enum(PROJECT_NOT_DISPATCHABLE_REASONS);
export type ProjectNotDispatchableReason = z.infer<typeof ProjectNotDispatchableReasonSchema>;

export const ProjectReconcileModeSchema = z.enum(["off", "git-only", "full", "outputs"]);
export type ProjectReconcileMode = z.infer<typeof ProjectReconcileModeSchema>;

// A read shape: loose, so a reader keeps working when a later field is added.
export const ProjectViewSchema = z
  .object({
    project_id: z.string(),
    kind: ProjectKindSchema,
    source: z.enum(["projects_yaml", "registered"]),
    root_path: z.string().nullable(),
    display_name: z.string().nullable(),
    reconcile: z.object({ mode: ProjectReconcileModeSchema, explicit: z.boolean() }),
    verify_declared: z.boolean(),
    // null: every seat the seat rules allow.
    eligible_agents: z.array(z.string()).nullable(),
    dispatchable: z.boolean(),
    not_dispatchable_reason: ProjectNotDispatchableReasonSchema.nullable(),
    disabled_at: z.string().nullable(),
    created_at: z.string().nullable(),
    attribution: AttributionSchema.nullable().optional(),
  })
  .loose();
export type ProjectView = z.infer<typeof ProjectViewSchema>;

export const WorkspaceReconcileSchema = z.enum(["off", "outputs", "full"]);
export type WorkspaceReconcile = z.infer<typeof WorkspaceReconcileSchema>;

const seedLimitsShape = {
  max_bytes: z.number().int().positive(),
  max_files: z.number().int().positive(),
};

const workspaceContextShape = {
  v: z.literal(1),
  kind: RegistrableProjectKindSchema,
  project_id: RegistryProjectIdSchema,
  source_root: z.string().nullable(),
  workspaces_root: z.string(),
  expected_outputs: z.array(RelativeOutputPathSchema).max(EXPECTED_OUTPUTS_MAX),
  seed_limits: z.strictObject(seedLimitsShape),
  reconcile: WorkspaceReconcileSchema,
  verify_sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
};

type WorkspaceContextCore = z.infer<z.ZodObject<typeof workspaceContextShape>>;

function checkWorkspaceContext(ctx: WorkspaceContextCore, issues: z.RefinementCtx): void {
  if (ctx.reconcile === "full" && ctx.verify_sha256 === null) {
    issues.addIssue({ code: "custom", path: ["verify_sha256"], message: "full needs a digest" });
  }
  if ((ctx.kind === "directory") !== (ctx.source_root !== null)) {
    issues.addIssue({
      code: "custom",
      path: ["source_root"],
      message: "directory needs source_root; scratch has none",
    });
  }
}

/** What the daemon stores on a non-git handoff and the worker acts on. */
export const WorkspaceContextSchema = z
  .strictObject(workspaceContextShape)
  .superRefine(checkWorkspaceContext);
export type WorkspaceContext = z.infer<typeof WorkspaceContextSchema>;

/** `workspace_context` on a handoff read: the stored context plus daemon-derived fields. */
export const WorkspaceContextPresentedSchema = z
  .object({
    ...workspaceContextShape,
    // Loose all the way down, so a later seed_limits key does not break a reader.
    seed_limits: z.object(seedLimitsShape).loose(),
    attempt: z.number().int().positive(),
    attempt_dir: z.string(),
    ready_at: z.string().nullable(),
  })
  .loose()
  .superRefine(checkWorkspaceContext);
export type WorkspaceContextPresented = z.infer<typeof WorkspaceContextPresentedSchema>;

export const PROJECT_ERROR_CODES = [
  // registration routes
  "registration_disabled",
  "unknown_agent",
  "project_id_conflict",
  "project_managed_by_file",
  // start routes and hops
  "field_unsupported_for_kind",
  "project_not_dispatchable",
  "workspace_lineage_project_mismatch",
  "workspace_capable_worker_unavailable",
  "agent_not_eligible_for_project",
  // entry points and tools that stay git-only in v1
  "project_kind_unsupported",
  "land_unsupported_for_kind",
  "not_a_git_workspace",
  // claim gate
  "workspace_worker_not_capable",
  // worker-side workspace failures
  "workspace_context_missing",
  "workspace_root_mismatch",
  "workspace_source_changed",
  "workspace_root_unavailable",
  "workspace_disk_full",
  "workspace_seed_too_large",
] as const;
export const ProjectErrorCodeSchema = z.enum(PROJECT_ERROR_CODES);
export type ProjectErrorCode = z.infer<typeof ProjectErrorCodeSchema>;

export const ProjectRefusalSchema = z.object({
  error: z
    .object({
      code: ProjectErrorCodeSchema,
      message: z.string(),
      // project_not_dispatchable only.
      reason: ProjectNotDispatchableReasonSchema.optional(),
      // field_unsupported_for_kind only.
      field: z.string().optional(),
    })
    .loose(),
});
export type ProjectRefusal = z.infer<typeof ProjectRefusalSchema>;
