import { describe, expect, test } from "bun:test";

import { AgentConfigSchema, AgentsConfigSchema } from "@src/files/agents.js";

type CapacityGroup = { id: string; max_in_flight: number };

function agent(
  name: string,
  capacityGroup?: CapacityGroup,
): { name: string; adapter: string; capacity_group?: CapacityGroup } {
  return {
    name,
    adapter: "stdio-acp",
    ...(capacityGroup === undefined ? {} : { capacity_group: capacityGroup }),
  };
}

describe("agent capacity_group schema", () => {
  test("parses capacity_group and leaves it undefined when absent", () => {
    const parsed = AgentConfigSchema.parse(
      agent("grouped-seat", { id: "local-llm", max_in_flight: 2 }),
    );
    expect(parsed.capacity_group).toEqual({ id: "local-llm", max_in_flight: 2 });

    const ungrouped = AgentConfigSchema.parse(agent("plain-seat"));
    expect(ungrouped.capacity_group).toBeUndefined();
    expect("capacity_group" in ungrouped).toBe(false);
  });

  test("accepts seats in one capacity group when they declare the same max_in_flight", () => {
    const parsed = AgentsConfigSchema.parse({
      agents: [
        agent("seat-a", { id: "shared-local", max_in_flight: 2 }),
        agent("seat-b", { id: "shared-local", max_in_flight: 2 }),
        agent("seat-c", { id: "other-local", max_in_flight: 3 }),
      ],
    });

    expect(parsed.agents.map((seat) => seat.capacity_group)).toEqual([
      { id: "shared-local", max_in_flight: 2 },
      { id: "shared-local", max_in_flight: 2 },
      { id: "other-local", max_in_flight: 3 },
    ]);
  });

  test("rejects mismatched max_in_flight within one capacity group and names both seats", () => {
    const result = AgentsConfigSchema.safeParse({
      agents: [
        agent("seat-a", { id: "shared-local", max_in_flight: 2 }),
        agent("seat-b", { id: "shared-local", max_in_flight: 3 }),
      ],
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find((candidate) =>
        candidate.path.join(".").endsWith("capacity_group.max_in_flight"),
      );
      expect(issue).toBeDefined();
      expect(issue?.path).toEqual(["agents", 1, "capacity_group", "max_in_flight"]);
      expect(issue?.message).toContain("seat-a");
      expect(issue?.message).toContain("seat-b");
    }
  });

  test("rejects invalid max_in_flight values and unknown keys inside capacity_group", () => {
    for (const maxInFlight of [0, 1.5, "2"]) {
      expect(() =>
        AgentConfigSchema.parse(
          agent("bad-seat", {
            id: "shared-local",
            max_in_flight: maxInFlight as number,
          }),
        ),
      ).toThrow();
    }

    expect(() =>
      AgentConfigSchema.parse({
        ...agent("bad-seat", { id: "shared-local", max_in_flight: 2 }),
        capacity_group: { id: "shared-local", max_in_flight: 2, surprise: true },
      }),
    ).toThrow(/surprise/);
  });
});
