import type { DecideInput } from "./router.js";
import type { HarnessContext, TaskProfile } from "./schemas.js";

import { agentEnforcesPermissionProfile } from "../permissions/review-readonly.js";
import { isTextOnlyAdapter } from "../services/agent-routing.js";

export type CandidateConstraintFacts = {
  healthy?: boolean;
  contextWindowTokens?: number;
  capabilities?: readonly string[];
  isRemote?: boolean;
  predictedCostUsd?: number;
  quotaExhausted?: boolean;
  deniedByConfig?: boolean;
  roleRoutingRolesEmpty?: boolean;
  textOnlyAdapter?: boolean;
  enforcesProfile?: boolean;
};

export function buildCandidateFacts(
  input: DecideInput,
  preferred: readonly string[] | undefined,
  predictedCostFor: (agent: string) => number | undefined,
): Record<string, CandidateConstraintFacts> {
  const facts = Object.create(null) as Record<string, CandidateConstraintFacts>;
  for (const agent of input.agentRegistry) {
    const supplied = Object.hasOwn(input.perCandidateFacts ?? {}, agent)
      ? (input.perCandidateFacts?.[agent] ?? {})
      : {};
    const agentConfig = input.agentchatConfig.agents.find((candidate) => candidate.name === agent);
    facts[agent] = {
      ...supplied,
      // healthy undefined means not probed and intentionally remains fail-open.
      healthy: input.unhealthyAgents?.has(agent) ? false : supplied.healthy,
      // Unknown predicted cost intentionally passes the budget cap; unknown is never zero.
      predictedCostUsd: supplied.predictedCostUsd ?? predictedCostFor(agent),
      roleRoutingRolesEmpty:
        supplied.roleRoutingRolesEmpty ??
        (input.role
          ? agentConfig === undefined ||
            (agentConfig.roles.length === 0 && !preferred?.includes(agent))
          : false),
      textOnlyAdapter: supplied.textOnlyAdapter ?? isTextOnlyAdapter(agentConfig?.adapter),
      enforcesProfile:
        supplied.enforcesProfile ??
        (input.harnessContext.permissionProfile === undefined
          ? undefined
          : agentEnforcesPermissionProfile(agentConfig, input.harnessContext.permissionProfile)),
    };
  }
  return facts;
}

export type HardConstraintConfig = {
  context_safety_margin_tokens?: number;
  max_predicted_cost_usd_per_dispatch?: number;
};

export type HardConstraintFilterResult = {
  admitted: string[];
  excluded: { agent: string; reasons: string[] }[];
};

export function constrainRoutingSeats(
  input: DecideInput,
  preferred: readonly string[] | undefined,
  predictedCostFor: (agent: string) => number | undefined,
  constrain = applyHardConstraints,
): HardConstraintFilterResult {
  return constrain(
    input.agentRegistry,
    input.taskProfile,
    input.harnessContext,
    buildCandidateFacts(input, preferred, predictedCostFor),
    {
      context_safety_margin_tokens: input.routerConfig.thresholds.context_safety_margin_tokens,
      max_predicted_cost_usd_per_dispatch: input.routerConfig.max_predicted_cost_usd_per_dispatch,
    },
  );
}

/**
 * Applies non-re-admitting eligibility constraints. An empty result is intentional
 * and must never be refilled with excluded candidates.
 */
// eslint-disable-next-line sonarjs/cognitive-complexity -- Preserve the existing routing constraint filter while grandfathering its pre-existing complexity.
export function applyHardConstraints(
  candidates: readonly string[],
  taskProfile: TaskProfile,
  harnessContext: HarnessContext,
  perCandidateFacts: Readonly<Record<string, CandidateConstraintFacts | undefined>>,
  config: HardConstraintConfig,
): HardConstraintFilterResult {
  const admitted: string[] = [];
  const excluded: { agent: string; reasons: string[] }[] = [];
  const estimatedInputTokens =
    harnessContext.estimatedInputTokens ?? taskProfile.expectedInputTokens;
  const expectedOutputTokens =
    harnessContext.estimatedOutputTokens ?? taskProfile.expectedOutputTokens;
  const contextSafetyMargin = config.context_safety_margin_tokens ?? 0;

  for (const agent of candidates) {
    const facts = perCandidateFacts[agent] ?? {};
    const reasons: string[] = [];

    if (facts.healthy === false) {
      reasons.push("unhealthy_or_unavailable");
    }

    if (harnessContext.role !== undefined && facts.roleRoutingRolesEmpty === true) {
      reasons.push("role_routing_roles_empty");
    }

    if (harnessContext.toolFree !== true && facts.textOnlyAdapter === true) {
      reasons.push("requires_tools_text_only_adapter");
    }

    const capabilities = facts.capabilities;
    if (
      taskProfile.requiredCapabilities.length > 0 &&
      capabilities !== undefined &&
      taskProfile.requiredCapabilities.some((capability) => !capabilities.includes(capability))
    ) {
      reasons.push("missing_required_capability_or_modality");
    }

    if (
      facts.contextWindowTokens !== undefined &&
      estimatedInputTokens !== undefined &&
      facts.contextWindowTokens <
        estimatedInputTokens + (expectedOutputTokens ?? 0) + contextSafetyMargin
    ) {
      reasons.push("context_fit");
    }

    // Privacy fails closed on unknown remoteness; other constraints keep the
    // usual fail-open-on-unknown behavior.
    if (harnessContext.localOnly === true) {
      if (facts.isRemote === true) {
        reasons.push("privacy_local_only");
      } else if (facts.isRemote === undefined) {
        reasons.push("privacy_local_only_unknown_remoteness");
      }
    }

    if (
      facts.predictedCostUsd !== undefined &&
      config.max_predicted_cost_usd_per_dispatch !== undefined &&
      facts.predictedCostUsd > config.max_predicted_cost_usd_per_dispatch
    ) {
      reasons.push("hard_budget");
    }

    if (facts.quotaExhausted === true) {
      reasons.push("quota_exhausted");
    }

    // Denial is enumerated by operator config; absence means "not denied"
    // rather than unknown here.
    if (facts.deniedByConfig === true) {
      reasons.push("denied_by_config");
    }

    // Profiled dispatches fail closed like privacy: a seat must prove it can
    // enforce the profile, so anything short of enforcesProfile === true is
    // an exclusion.
    if (harnessContext.permissionProfile !== undefined && facts.enforcesProfile !== true) {
      reasons.push("permission_profile_unenforceable");
    }

    if (reasons.length === 0) {
      admitted.push(agent);
    } else {
      excluded.push({ agent, reasons });
    }
  }

  return { admitted, excluded };
}
