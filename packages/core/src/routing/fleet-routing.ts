import type { FleetSeatEvidence } from "./fleet-evidence.js";
import type { FleetPolicyDecision } from "./fleet-policy.js";
import type { DecideInput, RouterDependencies } from "./router.js";
import type { RoutingDecision } from "./schemas.js";

import { resolveProvider } from "../services/agent-routing.js";
import { type applyCodingSeatAvailability, codingSeatPreferences } from "./coding-preferences.js";
import { selectFleetPolicy } from "./fleet-policy.js";

type CodingAvailability = ReturnType<typeof applyCodingSeatAvailability>;
type FleetOrdering = CodingAvailability & { defer?: true; applied?: true };
type Factors = RoutingDecision["factors"];
type FleetConfig = NonNullable<DecideInput["routerConfig"]["experimental_fleet"]>;
type SeatBinding = NonNullable<FleetConfig["seat_bindings"]>[string];
type EvidenceAssessment = { evidence: FleetSeatEvidence; unavailableReason: string | undefined };

function requestedOutput(input: DecideInput): number {
  return input.harnessContext.estimatedOutputTokens ?? input.taskProfile.expectedOutputTokens ?? 0;
}

function fitFailure(input: DecideInput, evidence: FleetSeatEvidence): string | undefined {
  const context =
    (input.harnessContext.estimatedInputTokens ?? input.taskProfile.expectedInputTokens ?? 0) +
    requestedOutput(input) +
    input.routerConfig.thresholds.context_safety_margin_tokens;
  if (context > evidence.contextWindowTokens) return "context_fit";
  if (requestedOutput(input) > evidence.maxOutputTokens) return "output_limit";
  const required = ["tool_use", ...input.taskProfile.requiredCapabilities];
  if (required.some((cap) => !evidence.capabilities.includes(cap))) {
    return "missing_tool_capability";
  }
  return undefined;
}

function unavailableEvidence(
  evidence: FleetSeatEvidence,
  expectedModel: string | undefined,
  binding: SeatBinding | undefined,
): string | undefined {
  if (expectedModel === undefined) return "model_identity_unavailable";
  if (expectedModel !== evidence.provenance.model) {
    return "model_identity_mismatch";
  }
  if (
    binding &&
    (binding.owner !== evidence.provenance.owner ||
      binding.runtime_revision !== evidence.provenance.runtimeRevision ||
      binding.profile_digest !== evidence.provenance.profileDigest)
  ) {
    return "profile_identity_mismatch";
  }
  if (evidence.provenance.verificationOutcome === undefined) return "generation_unverified";
  if (evidence.generationHealthy && evidence.admission === "unknown") {
    return "physical_admission_unverified";
  }
  return undefined;
}

function liveExclusion(input: DecideInput, assessment: EvidenceAssessment): string | undefined {
  const { evidence, unavailableReason } = assessment;
  if (unavailableReason) return unavailableReason;
  if (!evidence.generationHealthy) return "generation_unhealthy";
  if (evidence.admission !== "available" || evidence.queueMs > 0) {
    return "physical_admission_unavailable";
  }
  return fitFailure(input, evidence);
}

function selectedFactors(mode: string, decision: FleetPolicyDecision): Factors {
  return [
    { name: "experimental_fleet_mode", rawValue: mode, source: "config" },
    ...(decision.selected === null
      ? []
      : [
          {
            name: "experimental_fleet_proposed",
            rawValue: decision.selected,
            source: "local_history" as const,
          },
        ]),
    ...decision.evaluations.map((evaluation) => ({
      name: "experimental_fleet_candidate",
      rawValue: JSON.stringify(evaluation),
      source: "local_history" as const,
    })),
  ];
}

function appliedOrdering(
  coding: CodingAvailability,
  decision: FleetPolicyDecision,
  factors: Factors,
): FleetOrdering {
  const excluded = decision.evaluations
    .filter((row) => !row.eligible)
    .map((row) => ({ agent: row.seat, reasons: [...row.reasonCodes] }));
  const admitted = coding.constraints.admitted.filter(
    (agent) => !excluded.some((row) => row.agent === agent),
  );
  const others = coding.agents.filter(
    (agent) => admitted.includes(agent) && agent !== decision.selected,
  );
  const constraints = { admitted, excluded: [...coding.constraints.excluded, ...excluded] };
  if (decision.selected === null) {
    return { agents: [], constraints, factors, defer: true };
  }
  return { agents: [decision.selected, ...others], constraints, factors, applied: true };
}

function unavailable(
  coding: CodingAvailability,
  reason = "missing_stale_or_incomplete",
): FleetOrdering {
  return {
    ...coding,
    factors: [
      ...coding.factors,
      {
        name: "experimental_fleet_evidence_unavailable",
        rawValue: reason,
        source: "local_history",
      },
    ],
  };
}

export function refineFleetOrdering(
  input: DecideInput,
  coding: CodingAvailability,
  now: Date,
  deps: Pick<RouterDependencies, "fleetPolicySnapshot" | "expectedFleetModel">,
  baseline = coding.agents[0] ?? null,
): FleetOrdering {
  const config = input.routerConfig.experimental_fleet;
  const task = input.codingSeatTaskType;
  if (!config || config.mode === "off" || !task || coding.agents.length === 0) return coding;

  const snapshot = deps.fleetPolicySnapshot?.();
  const workload = snapshot?.workloads[task];
  const nowMs = now.getTime();
  const age = snapshot ? nowMs - snapshot.observedAtMs : Infinity;
  if (!workload || age < 0 || age > config.max_age_seconds * 1000) return unavailable(coding);

  const locals = new Set(
    input.agentchatConfig.agents
      .filter((agent) => resolveProvider(agent) === "local")
      .map((agent) => agent.name),
  );
  const bySeat = new Map(workload.candidates.map((candidate) => [candidate.seat, candidate]));
  const cohort = coding.agents.filter((seat) => locals.has(seat));
  const missingSeats = cohort.filter((seat) => !bySeat.has(seat));
  if (cohort.length === 0 || (config.mode === "apply" && missingSeats.length > 0)) {
    return unavailable(coding);
  }
  const candidates = cohort.flatMap((seat): EvidenceAssessment[] => {
    const evidence = bySeat.get(seat);
    if (!evidence) return [];
    return [
      {
        evidence,
        unavailableReason: unavailableEvidence(
          evidence,
          deps.expectedFleetModel?.(seat),
          config.seat_bindings?.[seat],
        ),
      },
    ];
  });
  if (
    candidates.some(
      ({ evidence: { provenance } }) =>
        provenance.ownerObservedAtMs > nowMs || (provenance.verificationObservedAtMs ?? 0) > nowMs,
    )
  )
    return unavailable(coding, "future_observation");
  const incomplete = candidates.find(({ unavailableReason }) => unavailableReason !== undefined);
  if (config.mode === "apply" && incomplete)
    return unavailable(coding, incomplete.unavailableReason);

  const decision = selectFleetPolicy({
    mode: config.policy,
    baseline,
    fresh: true,
    deadlineMs: workload.deadlineMs,
    candidates: candidates.map((assessment) => ({
      ...assessment.evidence,
      excluded: liveExclusion(input, assessment),
    })),
  });
  const factors: Factors = [
    ...coding.factors,
    ...selectedFactors(config.mode, decision),
    ...missingSeats.map((seat) => ({
      name: "experimental_fleet_missing_seat",
      rawValue: seat,
      source: "local_history" as const,
    })),
  ];
  return config.mode === "shadow"
    ? { ...coding, factors }
    : appliedOrdering(coding, decision, factors);
}

export function workflowShadowFactors(
  input: DecideInput,
  now: Date,
  deps: Pick<RouterDependencies, "fleetPolicySnapshot" | "expectedFleetModel">,
  baseline: string | null,
  availableCoding: (preferred: readonly string[]) => CodingAvailability,
): Factors {
  if (
    input.routerConfig.experimental_fleet?.mode !== "shadow" ||
    input.harnessContext.dispatchKind !== "workflow"
  ) {
    return [];
  }
  const preferred = codingSeatPreferences({
    ...input,
    harnessContext: { ...input.harnessContext, dispatchKind: undefined },
  });
  if (!preferred) return [];

  try {
    return refineFleetOrdering(
      input,
      { ...availableCoding(preferred), factors: [] },
      now,
      deps,
      baseline,
    ).factors;
  } catch {
    return [
      {
        name: "experimental_fleet_evidence_unavailable",
        rawValue: "workflow_shadow_evaluation_failed",
        source: "local_history",
      },
    ];
  }
}
