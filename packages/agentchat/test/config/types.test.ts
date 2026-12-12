import {
  ADAPTER_SPECIFIC_OPTION_KEYS,
  AgentOptionsSchema as ConfigAgentOptionsSchema,
} from "@penumbra/config";
import { describe, expect, test } from "bun:test";

import { BUILT_IN_ADAPTER_KINDS } from "@src/adapters/registry.js";
import {
  AgentChatConfigSchema,
  AgentConfigSchema,
  AgentOptionsSchema,
  PlannerPersonaSchema,
  PlanSynthesizerSchema,
  ReviewPersonaSchema,
  ReviewSynthesizerSchema,
} from "@src/config/types.js";
import { createDispatchGuard } from "@src/worker/dispatch-guard.js";

describe("AgentOptionsSchema — config single source of truth", () => {
  test("agentchat re-exports the canonical config schema object", () => {
    expect(AgentOptionsSchema).toBe(ConfigAgentOptionsSchema);
    expect(() => AgentOptionsSchema.parse({ warm_pool_siez: true })).toThrow(/warm_pool_siez/);
  });

  test("adapter-specific option mapping covers every built-in adapter kind", () => {
    expect(Object.keys(ADAPTER_SPECIFIC_OPTION_KEYS).sort()).toEqual(
      [...BUILT_IN_ADAPTER_KINDS].sort(),
    );
  });

  test("agentchat rejects options not consumed by a known adapter", () => {
    expect(() =>
      AgentConfigSchema.parse({
        name: "opencode",
        adapter: "opencode-acp",
        options: { model: "gpt-5", warm_pool: true },
      }),
    ).toThrow(/warm_pool.*opencode-acp/);
  });

  test("agentchat accepts an optional per-seat max_in_flight as a positive integer (#257)", () => {
    expect(
      AgentConfigSchema.parse({ name: "a", adapter: "stdio-acp", max_in_flight: 1 }).max_in_flight,
    ).toBe(1);
    expect(
      AgentConfigSchema.parse({ name: "a", adapter: "stdio-acp" }).max_in_flight,
    ).toBeUndefined();
    for (const bad of [0, -2, 2.5, "1"]) {
      expect(() =>
        AgentConfigSchema.parse({ name: "a", adapter: "stdio-acp", max_in_flight: bad }),
      ).toThrow();
    }
  });

  test("agentchat parses optional per-seat dispatch bounds", () => {
    const parsed = AgentConfigSchema.parse({
      name: "a",
      adapter: "stdio-acp",
      max_wall_clock_ms: 300_000,
      max_tokens: 12_000,
      tool_failure_loop: {
        consecutive_identical: 5,
        window_failures: 20,
        window_ms: 60_000,
      },
      no_progress_loop: {
        consecutive_identical_replies: 8,
        repeated_tool_signatures: 6,
        window_ms: 120_000,
        wait_idle_ms: 300_000,
      },
    });
    expect(parsed.max_wall_clock_ms).toBe(300_000);
    expect(parsed.max_tokens).toBe(12_000);
    expect(parsed.tool_failure_loop).toEqual({
      consecutive_identical: 5,
      window_failures: 20,
      window_ms: 60_000,
    });
    expect(parsed.no_progress_loop).toEqual({
      consecutive_identical_replies: 8,
      repeated_tool_signatures: 6,
      window_ms: 120_000,
      wait_idle_ms: 300_000,
    });

    const unset = AgentConfigSchema.parse({ name: "a", adapter: "stdio-acp" });
    expect(unset.max_wall_clock_ms).toBeUndefined();
    expect(unset.max_tokens).toBeUndefined();
    expect(unset.tool_failure_loop).toBeUndefined();
    expect(unset.no_progress_loop).toBeUndefined();

    for (const bad of [0, -1, 1.5, "1000"]) {
      expect(() =>
        AgentConfigSchema.parse({ name: "a", adapter: "stdio-acp", max_wall_clock_ms: bad }),
      ).toThrow();
      expect(() =>
        AgentConfigSchema.parse({ name: "a", adapter: "stdio-acp", max_tokens: bad }),
      ).toThrow();
    }
    expect(() =>
      AgentConfigSchema.parse({
        name: "a",
        adapter: "stdio-acp",
        tool_failure_loop: { consecutive_identical: 0 },
      }),
    ).toThrow();
    expect(() =>
      AgentConfigSchema.parse({
        name: "a",
        adapter: "stdio-acp",
        no_progress_loop: { consecutive_identical_replies: 0 },
      }),
    ).toThrow();
    expect(() =>
      AgentConfigSchema.parse({
        name: "a",
        adapter: "stdio-acp",
        no_progress_loop: { window_ms: 1.5 },
      }),
    ).toThrow();
    expect(() =>
      AgentConfigSchema.parse({
        name: "a",
        adapter: "stdio-acp",
        no_progress_loop: { repeated_tool_signatures: 0 },
      }),
    ).toThrow();
    expect(() =>
      AgentConfigSchema.parse({
        name: "a",
        adapter: "stdio-acp",
        no_progress_loop: { wait_idle_ms: 0 },
      }),
    ).toThrow();
    expect(() =>
      AgentConfigSchema.parse({
        name: "a",
        adapter: "stdio-acp",
        no_progress_loop: { wait_idle_ms: 1.5 },
      }),
    ).toThrow();
    expect(() =>
      AgentConfigSchema.parse({
        name: "a",
        adapter: "stdio-acp",
        no_progress_loop: { consecutive_identical_replies: 5, typo_threshold: 2 },
      }),
    ).toThrow(/typo_threshold/);

    expect(
      AgentConfigSchema.parse({
        name: "a",
        adapter: "stdio-acp",
        max_wall_clock_ms: 2_147_483_647,
      }).max_wall_clock_ms,
    ).toBe(2_147_483_647);
    expect(() =>
      AgentConfigSchema.parse({
        name: "a",
        adapter: "stdio-acp",
        max_wall_clock_ms: 2_147_483_648,
      }),
    ).toThrow();
  });

  test("parsed no_progress_loop values reach the dispatch guard", () => {
    const parsed = AgentConfigSchema.parse({
      name: "a",
      adapter: "stdio-acp",
      no_progress_loop: { consecutive_identical_replies: 2, window_ms: 120_000 },
    });
    const parent = new AbortController();
    const guard = createDispatchGuard(parent.signal, parsed);
    const reply = "assembled configured reply ".repeat(6);
    const deltaCount = 10;
    const deltaSize = Math.ceil(reply.length / deltaCount);

    for (let i = 0; i < 2; i += 1) {
      for (let offset = 0; offset < reply.length; offset += deltaSize) {
        guard.observe({
          kind: "agent_message_chunk",
          content: reply.slice(offset, offset + deltaSize),
        });
      }
      guard.observe({ kind: "usage_update", used: 100, size: 200 });
    }

    expect(guard.error?.code).toBe("no_progress_loop");
    expect(guard.error?.message).toContain("2 consecutive identical");
    guard.dispose();
  });

  test("agentchat keeps the optional capacity_group on parsed agents", () => {
    const capacityGroup = { id: "local-llm", max_in_flight: 2 };
    expect(
      AgentConfigSchema.parse({ name: "a", adapter: "stdio-acp", capacity_group: capacityGroup })
        .capacity_group,
    ).toEqual(capacityGroup);
    expect(
      AgentConfigSchema.parse({ name: "a", adapter: "stdio-acp" }).capacity_group,
    ).toBeUndefined();
  });

  test("agentchat keeps the declared health target on parsed agents", () => {
    const health = {
      url: "https://gw.example.invalid:7843/v1",
      bearer_file: "/etc/penumbra/token",
      ca_file: "~/certs/gw-ca.pem",
      expect_model: "qwen",
    };
    const parsed = AgentConfigSchema.parse({ name: "a", adapter: "stdio-acp", health });
    expect(parsed.health).toEqual(health);
  });
});

describe("AgentOptionsSchema — Phase 1d boolean opt-ins", () => {
  test("fsReadTextFile defaults to undefined", () => {
    const result = AgentOptionsSchema.parse({});
    expect(result.fsReadTextFile).toBeUndefined();
  });

  test("fsReadTextFile parses true", () => {
    const result = AgentOptionsSchema.parse({ fsReadTextFile: true });
    expect(result.fsReadTextFile).toBe(true);
  });

  test("fsReadTextFile rejects non-boolean", () => {
    expect(() => AgentOptionsSchema.parse({ fsReadTextFile: "yes" })).toThrow();
  });

  test("fsWriteTextFile defaults to undefined", () => {
    const result = AgentOptionsSchema.parse({});
    expect(result.fsWriteTextFile).toBeUndefined();
  });

  test("fsWriteTextFile parses true", () => {
    const result = AgentOptionsSchema.parse({ fsWriteTextFile: true });
    expect(result.fsWriteTextFile).toBe(true);
  });

  test("fsWriteTextFile rejects non-boolean", () => {
    expect(() => AgentOptionsSchema.parse({ fsWriteTextFile: 1 })).toThrow();
  });

  test("terminal defaults to undefined", () => {
    const result = AgentOptionsSchema.parse({});
    expect(result.terminal).toBeUndefined();
  });

  test("terminal parses true", () => {
    const result = AgentOptionsSchema.parse({ terminal: true });
    expect(result.terminal).toBe(true);
  });

  test("terminal rejects non-boolean", () => {
    expect(() => AgentOptionsSchema.parse({ terminal: "yes" })).toThrow();
  });

  test("mcpWriteTools defaults to undefined", () => {
    const result = AgentOptionsSchema.parse({});
    expect(result.mcpWriteTools).toBeUndefined();
  });

  test("mcpWriteTools parses true", () => {
    const result = AgentOptionsSchema.parse({ mcpWriteTools: true });
    expect(result.mcpWriteTools).toBe(true);
  });

  test("mcpWriteTools rejects non-boolean", () => {
    expect(() => AgentOptionsSchema.parse({ mcpWriteTools: 0 })).toThrow();
  });

  test("requestTimeoutMs parses a positive millisecond timeout", () => {
    const result = AgentOptionsSchema.parse({ requestTimeoutMs: 300_000 });
    expect(result.requestTimeoutMs).toBe(300_000);
  });

  test("requestTimeoutMs rejects sub-second values", () => {
    expect(() => AgentOptionsSchema.parse({ requestTimeoutMs: 999 })).toThrow();
  });
});

describe("AgentOptionsSchema — Phase 1d sandbox knobs", () => {
  test("terminal_path parses a string", () => {
    const result = AgentOptionsSchema.parse({ terminal_path: "/usr/bin:/bin" });
    expect(result.terminal_path).toBe("/usr/bin:/bin");
  });

  test("terminal_timeout_s — 30 parses", () => {
    const result = AgentOptionsSchema.parse({ terminal_timeout_s: 30 });
    expect(result.terminal_timeout_s).toBe(30);
  });

  test("terminal_timeout_s — 0 throws", () => {
    expect(() => AgentOptionsSchema.parse({ terminal_timeout_s: 0 })).toThrow();
  });

  test("terminal_timeout_s — 301 throws", () => {
    expect(() => AgentOptionsSchema.parse({ terminal_timeout_s: 301 })).toThrow();
  });

  test("terminal_output_max_bytes — 1048576 parses", () => {
    const result = AgentOptionsSchema.parse({ terminal_output_max_bytes: 1048576 });
    expect(result.terminal_output_max_bytes).toBe(1048576);
  });

  test("terminal_output_max_bytes — 8388609 throws", () => {
    expect(() => AgentOptionsSchema.parse({ terminal_output_max_bytes: 8388609 })).toThrow();
  });

  test("terminal_output_max_bytes — 1023 throws", () => {
    expect(() => AgentOptionsSchema.parse({ terminal_output_max_bytes: 1023 })).toThrow();
  });

  test("terminal_max_concurrent — 3 parses", () => {
    const result = AgentOptionsSchema.parse({ terminal_max_concurrent: 3 });
    expect(result.terminal_max_concurrent).toBe(3);
  });

  test("terminal_max_concurrent — 9 throws", () => {
    expect(() => AgentOptionsSchema.parse({ terminal_max_concurrent: 9 })).toThrow();
  });

  test("terminal_max_concurrent — 0 throws", () => {
    expect(() => AgentOptionsSchema.parse({ terminal_max_concurrent: 0 })).toThrow();
  });
});

describe("AgentChatConfigSchema — adversarial review config blocks", () => {
  const baseConfig = {
    agents: [
      { name: "claude", adapter: "claude-cli" },
      { name: "gemini", adapter: "gemini-cli" },
    ],
  };

  test("config without review_personas parses", () => {
    const parsed = AgentChatConfigSchema.parse(baseConfig);
    expect(parsed.review_personas).toBeUndefined();
  });

  test("config with valid review_personas parses", () => {
    const parsed = AgentChatConfigSchema.parse({
      ...baseConfig,
      review_personas: {
        architect: {
          name: "architect",
          bias: "long-term architecture and modularity",
          system_prompt: "Review with architecture lens.",
          preferred_agent: "claude",
          category_hints: ["design", "maintainability"],
          optional: true,
          description: "Checks structural integrity.",
        },
        security: {
          name: "security",
          bias: "threat modeling and hardening",
          system_prompt: "Review with security lens.",
          preferred_agent: "gemini",
        },
      },
    });

    expect(parsed.review_personas?.architect?.preferred_agent).toBe("claude");
    expect(parsed.review_personas?.architect?.optional).toBe(true);
    expect(parsed.review_personas?.security?.category_hints).toBeUndefined();
  });

  test("review_personas reject legacy blocking marker", () => {
    expect(() =>
      AgentChatConfigSchema.parse({
        ...baseConfig,
        review_personas: {
          architect: {
            name: "architect",
            bias: "long-term architecture and modularity",
            system_prompt: "Review with architecture lens.",
            preferred_agent: "claude",
            blocking: false,
          },
        },
      }),
    ).toThrow(/blocking/);
  });

  test("review_personas rejects missing required fields", () => {
    expect(() =>
      AgentChatConfigSchema.parse({
        ...baseConfig,
        review_personas: {
          architect: {
            name: "architect",
            bias: "long-term architecture and modularity",
            system_prompt: "Review with architecture lens.",
          },
        },
      }),
    ).toThrow();
  });

  test("review_synthesizer parses valid shape and rejects missing fields", () => {
    const parsed = AgentChatConfigSchema.parse({
      ...baseConfig,
      review_synthesizer: {
        preferred_agent: "claude",
        system_prompt: "Synthesize persona findings into one decision.",
      },
    });
    expect(parsed.review_synthesizer?.preferred_agent).toBe("claude");

    expect(() =>
      AgentChatConfigSchema.parse({
        ...baseConfig,
        review_synthesizer: {
          preferred_agent: "claude",
        },
      }),
    ).toThrow();
  });

  test("review and plan synthesizers accept preferred_agent pools without coercion", () => {
    const reviewPool = ReviewSynthesizerSchema.parse({
      preferred_agent: ["claude", "gemini"],
      system_prompt: "Synthesize persona findings.",
    });
    expect(reviewPool.preferred_agent).toEqual(["claude", "gemini"]);

    const reviewSingle = ReviewSynthesizerSchema.parse({
      preferred_agent: "claude",
      system_prompt: "Synthesize persona findings.",
    });
    expect(reviewSingle.preferred_agent).toBe("claude");

    const planPool = PlanSynthesizerSchema.parse({
      preferred_agent: ["claude", "gemini"],
      system_prompt: "Synthesize plan findings.",
    });
    expect(planPool.preferred_agent).toEqual(["claude", "gemini"]);

    const planSingle = PlanSynthesizerSchema.parse({
      preferred_agent: "gemini",
      system_prompt: "Synthesize plan findings.",
    });
    expect(planSingle.preferred_agent).toBe("gemini");
  });

  test("review and planner personas accept preferred_agent pools and reject empty strings", () => {
    const reviewPool = ReviewPersonaSchema.parse({
      name: "architect",
      bias: "architecture",
      system_prompt: "Review with architecture lens.",
      preferred_agent: ["claude", "gemini"],
    });
    expect(reviewPool.preferred_agent).toEqual(["claude", "gemini"]);

    const plannerPool = PlannerPersonaSchema.parse({
      name: "risk",
      bias: "risk",
      system_prompt: "Review with risk lens.",
      preferred_agent: ["claude", "gemini"],
    });
    expect(plannerPool.preferred_agent).toEqual(["claude", "gemini"]);

    expect(() =>
      ReviewPersonaSchema.parse({
        name: "architect",
        bias: "architecture",
        system_prompt: "Review with architecture lens.",
        preferred_agent: "",
      }),
    ).toThrow();
    expect(() =>
      PlannerPersonaSchema.parse({
        name: "risk",
        bias: "risk",
        system_prompt: "Review with risk lens.",
        preferred_agent: "",
      }),
    ).toThrow();
  });
});

describe("AgentConfigSchema — tool-capable seats cannot opt into global recall", () => {
  const base = { name: "a", adapter: "stdio-acp" };

  test("terminal=true + recall_context.scope='global' is rejected", () => {
    expect(() =>
      AgentConfigSchema.parse({
        ...base,
        options: { terminal: true },
        recall_context: { enabled: true, scope: "global" },
      }),
    ).toThrow(/recall_context.*global.*tool-capable/i);
  });

  test("fsWriteTextFile=true + recall_context.scope='global' is rejected", () => {
    expect(() =>
      AgentConfigSchema.parse({
        ...base,
        options: { fsWriteTextFile: true },
        recall_context: { enabled: true, scope: "global" },
      }),
    ).toThrow(/recall_context.*global.*tool-capable/i);
  });

  test("terminal=true + recall_context.scope='project' is accepted", () => {
    const parsed = AgentConfigSchema.parse({
      ...base,
      options: { terminal: true },
      recall_context: { enabled: true, scope: "project" },
    });
    expect(parsed.recall_context?.scope).toBe("project");
  });

  test("terminal=true + recall_context.scope='corpus:x' is accepted", () => {
    const parsed = AgentConfigSchema.parse({
      ...base,
      options: { terminal: true },
      recall_context: { enabled: true, scope: "corpus:acp-work" },
    });
    expect(parsed.recall_context?.scope).toBe("corpus:acp-work");
  });

  test("global scope is accepted on a seat without terminal/fsWriteTextFile", () => {
    const parsed = AgentConfigSchema.parse({
      ...base,
      options: {},
      recall_context: { enabled: true, scope: "global" },
    });
    expect(parsed.recall_context?.scope).toBe("global");
  });

  test("global scope is accepted when recall is disabled (dormant config, no runtime risk)", () => {
    const parsed = AgentConfigSchema.parse({
      ...base,
      options: { terminal: true },
      recall_context: { enabled: false, scope: "global" },
    });
    expect(parsed.recall_context?.scope).toBe("global");
  });
});

describe("AgentConfigSchema — canonical provider values (fail-closed at config load)", () => {
  const base = { name: "a", adapter: "stdio-acp" };

  test("accepts a canonical api_provider", () => {
    expect(AgentConfigSchema.parse({ ...base, api_provider: "nvidia-nim" }).api_provider).toBe(
      "nvidia-nim",
    );
  });

  test("accepts a canonical subscription provider", () => {
    const parsed = AgentConfigSchema.parse({
      ...base,
      pricing_mode: "subscription",
      subscription_provider: "anthropic",
    });
    expect(parsed.subscription_provider).toBe("anthropic");
  });

  test("rejects a non-canonical api_provider (would silently never match a bias)", () => {
    expect(() => AgentConfigSchema.parse({ ...base, api_provider: "OpenAI" })).toThrow();
    expect(() => AgentConfigSchema.parse({ ...base, api_provider: "nvidia_nim" })).toThrow();
  });

  test("rejects a non-canonical subscription_provider", () => {
    expect(() =>
      AgentConfigSchema.parse({
        ...base,
        pricing_mode: "subscription",
        subscription_provider: "Anthropic",
      }),
    ).toThrow();
  });
});
