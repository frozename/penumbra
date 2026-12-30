import { z } from "zod";

import {
  ArtifactAttemptOutcomeSchema,
  ArtifactManifestDigestSchema,
  ArtifactManifestEntrySchema,
  ArtifactManifestExclusionSchema,
  ArtifactManifestV1Schema,
  ArtifactWorkspaceRefSchema,
} from "./artifact-manifest.js";
import { AttributionSchema, StartIdempotencyModeSchema } from "./attribution.js";
import { ConversationTurnContinuationSchema } from "./conversation-turns.js";
import { ExpiringCreditSchema } from "./expiring-credit.js";
import { HandoffStatusSchema } from "./handoffs.js";
import { type ContractFeature, HealthBuildSchema, HealthContractSchema } from "./health.js";
import { OnDemandReviewResponseSchema } from "./reviews.js";
import { TaskKindSchema, TaskStatusSchema } from "./tasks.js";

// The response fields the platform adapter reads, route by route. Every field
// is required: the daemon sends each one when every contract flag is on, and a
// daemon test replays these routes against the real handlers, so dropping or
// retyping one fails CI. A change here changes fixtures/platform/manifest.json
// and needs an API_CONTRACT_VERSION bump.

const PlatformHealthSchema = z
  .object({
    status: z.literal("ok"),
    build: HealthBuildSchema,
    features: z
      .object({
        attribution: z.boolean(),
        start_idempotency: StartIdempotencyModeSchema,
        chain_continue: z.boolean(),
        expiring_credit_withhold: z.boolean(),
        isolation_requirement: z.boolean(),
        on_demand_review: z.boolean(),
        on_demand_review_isolation: z.boolean(),
        inference_scope: z.boolean(),
        sandbox_lease_events: z.boolean(),
        artifact_manifest: z.boolean(),
        content_review: z.boolean(),
      })
      .loose(),
    contract: HealthContractSchema,
  })
  .loose();

const PlatformChainStartSchema = z
  .object({
    conversation_id: z.string().min(1),
    handoff_id: z.string().min(1),
    attribution: AttributionSchema,
  })
  .loose();

// POST /conversations/:id/turns answers the chain start body plus the plan.
const PlatformConversationTurnSchema = PlatformChainStartSchema.extend({
  continuation: ConversationTurnContinuationSchema.loose(),
});

const PlatformChainsListSchema = z
  .object({
    chains: z.array(
      z
        .object({
          conversation_id: z.string().min(1),
          root_handoff_id: z.string().nullable(),
          latest_status: HandoffStatusSchema,
          latest_ts: z.string(),
          earliest_ts: z.string(),
          handoff_count: z.number().int().nonnegative(),
          attribution: AttributionSchema,
        })
        .loose(),
    ),
    limit: z.number().int().positive(),
    offset: z.number().int().nonnegative(),
  })
  .loose();

const PlatformHandoffGetSchema = z
  .object({
    handoff: z
      .object({
        handoff_id: z.string().min(1),
        conversation_id: z.string().min(1),
        parent_handoff_id: z.string().nullable(),
        status: HandoffStatusSchema,
        to_agent: z.string(),
        ts: z.string(),
        resolved_at: z.string().nullable(),
        error_message: z.string().nullable(),
        attribution: AttributionSchema,
        expiring_credit: ExpiringCreditSchema.nullable(),
      })
      .loose(),
  })
  .loose();

const PlatformTaskCreateSchema = z.object({ task_id: z.string().min(1) }).loose();

// GET /tasks/:id returns the task row with its id as `id`.
const PlatformTaskGetSchema = z
  .object({
    id: z.string().min(1),
    kind: TaskKindSchema,
    status: TaskStatusSchema,
    chain_id: z.string().nullable(),
    created_at: z.number().int(),
    attribution: AttributionSchema,
  })
  .loose();

const PlatformAdhocSessionSchema = z
  .object({
    status: z.literal("dispatched"),
    conversation_id: z.string().min(1),
    chain_handoff_id: z.string().min(1),
    session: z.object({ task_id: z.string().min(1), chain_handoff_id: z.string().min(1) }).loose(),
  })
  .loose();

const PlatformReviewRequestSchema = OnDemandReviewResponseSchema.loose();

// The manifest fields an ingest reads; an entry's optional title and declared
// checks are read when present and are not part of the subset.
const PlatformArtifactManifestSchema = z
  .object({
    schema: ArtifactManifestV1Schema.shape.schema,
    handoff_id: z.string().min(1),
    attribution: AttributionSchema.nullable(),
    workspace_ref: ArtifactWorkspaceRefSchema.loose(),
    attempt_outcome: ArtifactAttemptOutcomeSchema,
    emitted_at: z.iso.datetime(),
    manifest_digest: ArtifactManifestDigestSchema,
    entries: z.array(
      ArtifactManifestEntrySchema.omit({ title: true, declared_checks: true }).loose(),
    ),
    truncated: z.boolean(),
    excluded: z.array(ArtifactManifestExclusionSchema.loose()),
  })
  .loose();

const Replay = { idempotent: z.literal(true) };

export interface PlatformRoute {
  readonly id: string;
  readonly method: "GET" | "POST";
  /** Route template; `:name` marks a value the caller supplies. */
  readonly path: string;
  readonly status: number;
  /** Contract features this response needs; listed in /health contract.features. */
  readonly features: readonly ContractFeature[];
  /** Fixture file name in packages/api-contract/fixtures/platform. */
  readonly fixture: string;
  readonly schema: z.ZodType;
}

export const PLATFORM_SUBSET: readonly PlatformRoute[] = [
  {
    id: "health",
    method: "GET",
    path: "/health",
    status: 200,
    features: [],
    fixture: "health.json",
    schema: PlatformHealthSchema,
  },
  {
    id: "chains.start",
    method: "POST",
    path: "/chains/start",
    status: 200,
    features: ["attribution", "isolation_requirement", "inference_scope", "sandbox_lease_events"],
    fixture: "chains-start.json",
    schema: PlatformChainStartSchema,
  },
  {
    id: "chains.start.replay",
    method: "POST",
    path: "/chains/start",
    status: 200,
    features: ["attribution", "start_idempotency"],
    fixture: "chains-start-replay.json",
    schema: PlatformChainStartSchema.extend(Replay),
  },
  {
    id: "chains.list",
    method: "GET",
    path: "/chains?attribution.session=:session",
    status: 200,
    features: ["attribution"],
    fixture: "chains-list.json",
    schema: PlatformChainsListSchema,
  },
  {
    id: "handoffs.get",
    method: "GET",
    path: "/handoffs/:id",
    status: 200,
    features: ["attribution", "expiring_credit_withhold"],
    fixture: "handoffs-get.json",
    schema: PlatformHandoffGetSchema,
  },
  {
    id: "handoffs.artifact_manifest",
    method: "GET",
    path: "/handoffs/:id/artifact-manifest",
    status: 200,
    features: ["artifact_manifest"],
    fixture: "artifact-manifest.json",
    schema: PlatformArtifactManifestSchema,
  },
  {
    id: "conversations.turns",
    method: "POST",
    path: "/conversations/:id/turns",
    status: 201,
    features: ["attribution", "chain_continue"],
    fixture: "conversations-turns.json",
    schema: PlatformConversationTurnSchema,
  },
  {
    id: "conversations.turns.replay",
    method: "POST",
    path: "/conversations/:id/turns",
    status: 200,
    features: ["attribution", "start_idempotency", "chain_continue"],
    fixture: "conversations-turns-replay.json",
    schema: PlatformConversationTurnSchema.extend(Replay),
  },
  {
    id: "tasks.create",
    method: "POST",
    path: "/tasks",
    status: 201,
    features: ["inference_scope"],
    fixture: "tasks-create.json",
    schema: PlatformTaskCreateSchema,
  },
  {
    id: "tasks.create.replay",
    method: "POST",
    path: "/tasks",
    status: 200,
    features: ["start_idempotency"],
    fixture: "tasks-create-replay.json",
    schema: PlatformTaskCreateSchema.extend(Replay),
  },
  {
    id: "tasks.get",
    method: "GET",
    path: "/tasks/:id",
    status: 200,
    features: ["attribution"],
    fixture: "tasks-get.json",
    schema: PlatformTaskGetSchema,
  },
  {
    id: "maestro.sessions.adhoc",
    method: "POST",
    path: "/maestro/sessions/adhoc",
    status: 201,
    features: [],
    fixture: "maestro-sessions-adhoc.json",
    schema: PlatformAdhocSessionSchema,
  },
  {
    id: "maestro.sessions.adhoc.replay",
    method: "POST",
    path: "/maestro/sessions/adhoc",
    status: 200,
    features: ["start_idempotency"],
    fixture: "maestro-sessions-adhoc-replay.json",
    schema: PlatformAdhocSessionSchema.extend(Replay),
  },
  {
    id: "reviews.create",
    method: "POST",
    path: "/reviews",
    status: 201,
    features: ["on_demand_review", "on_demand_review_isolation", "inference_scope"],
    fixture: "reviews-create.json",
    schema: PlatformReviewRequestSchema,
  },
  {
    id: "reviews.create.content",
    method: "POST",
    path: "/reviews",
    status: 201,
    features: [
      "on_demand_review",
      "on_demand_review_isolation",
      "inference_scope",
      "artifact_manifest",
      "content_review",
    ],
    fixture: "reviews-create-content.json",
    schema: PlatformReviewRequestSchema,
  },
  {
    id: "reviews.create.replay",
    method: "POST",
    path: "/reviews",
    status: 200,
    features: ["on_demand_review"],
    fixture: "reviews-create-replay.json",
    schema: PlatformReviewRequestSchema.extend(Replay),
  },
];

export interface PlatformSubsetManifest {
  readonly contract_version: string;
  readonly routes: readonly (Omit<PlatformRoute, "schema"> & {
    readonly schema: { $ref: string };
  })[];
  /** JSON Schema (2020-12) per route id, plus the shared Attribution envelope. */
  readonly $defs: Record<string, unknown>;
}

/** The published form of PLATFORM_SUBSET: fixtures/platform/manifest.json. */
export function platformSubsetManifest(contractVersion: string): PlatformSubsetManifest {
  const registry = z.registry<{ id: string }>();
  registry.add(AttributionSchema, { id: "Attribution" });
  for (const route of PLATFORM_SUBSET) registry.add(route.schema, { id: route.id });
  const { schemas } = z.toJSONSchema(registry, { uri: (id) => `#/$defs/${id}` });
  const $defs: Record<string, unknown> = {};
  for (const [id, schema] of Object.entries(schemas)) {
    const { $id: _id, $schema: _schema, ...body } = schema;
    $defs[id] = body;
  }
  return {
    contract_version: contractVersion,
    routes: PLATFORM_SUBSET.map(({ schema: _schema, ...route }) => ({
      ...route,
      schema: { $ref: `#/$defs/${route.id}` },
    })),
    $defs,
  };
}
