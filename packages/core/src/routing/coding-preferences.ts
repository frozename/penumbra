import { TaskClassSchema } from "@penumbra/api-contract";
import { CodingSeatTaskTypeSchema } from "@penumbra/config";

import type { HardConstraintFilterResult } from "./constraint-filter.js";
import type { DecideInput, RouterDependencies } from "./router.js";
import type { RoutingDecision } from "./schemas.js";

export function codingSeatPreferences(input: DecideInput): readonly string[] | undefined {
  const { taskClass, dispatchKind, permissionProfile, toolFree } = input.harnessContext;
  const config = input.routerConfig.coding_seat_preferences;
  if (
    !config ||
    input.mode !== "auto" ||
    input.role !== "executor" ||
    dispatchKind !== undefined ||
    permissionProfile !== undefined ||
    toolFree === true
  ) {
    return undefined;
  }
  const task = CodingSeatTaskTypeSchema.safeParse(input.codingSeatTaskType);
  if (!task.success) return undefined;

  const lane = TaskClassSchema.safeParse(taskClass);
  const classPreference = lane.success ? config[lane.data]?.[task.data] : undefined;
  return classPreference ?? config.default?.[task.data];
}

export function applyCodingSeatAvailability(
  preferred: readonly string[] | undefined,
  constraints: HardConstraintFilterResult,
  passesPressure: (agent: string) => boolean,
  unavailableSeats: RouterDependencies["unavailableCodingSeats"],
): {
  agents: string[];
  constraints: HardConstraintFilterResult;
  factors: RoutingDecision["factors"];
} {
  if (!preferred) return { agents: [], constraints, factors: [] };

  const eligible = preferred.filter(
    (agent) => constraints.admitted.includes(agent) && passesPressure(agent),
  );
  const unavailable = unavailableSeats?.(eligible) ?? new Set<string>();
  const agents = eligible.filter((agent) => !unavailable.has(agent));
  return {
    agents,
    constraints: {
      admitted: constraints.admitted.filter((agent) => !unavailable.has(agent)),
      excluded: [
        ...constraints.excluded,
        ...[...unavailable].map((agent) => ({ agent, reasons: ["coding_seat_unavailable"] })),
      ],
    },
    factors: [
      {
        name: "coding_seat_preference",
        rawValue: agents[0] ?? "no eligible preferred seat",
        source: "config",
      },
      ...[...unavailable].map((agent) => ({
        name: "coding_seat_unavailable",
        rawValue: agent,
        source: "harness" as const,
      })),
    ],
  };
}
