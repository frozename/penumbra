import { describe, expect, expectTypeOf, test } from "bun:test";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

import { type AgentChatConfig } from "@src/files/agentchat-types.js";
import { AgentConfigSchema, type AgentsConfig, AgentsConfigSchema } from "@src/files/agents.js";
import { readUtf8 } from "@src/files/node-fs.js";
import { type QuotasConfig, QuotasConfigSchema } from "@src/files/quotas.js";
import { type RoutingConfig, RoutingConfigSchema } from "@src/files/routing.js";

import type { ParsedAgentChatConfig as LegacyParsedAgentChatConfig } from "../../../agentchat/src/config/types.js";

function loadFixture(name: "agents" | "routing" | "quotas"): string {
  return readUtf8(join(import.meta.dir, "fixtures", `${name}.yaml`));
}

describe("AgentsConfigSchema", () => {
  test("valid fixture parses", () => {
    const parsed = AgentsConfigSchema.parse(parseYaml(loadFixture("agents")));
    expect(parsed).toMatchObject({
      agents: [
        {
          name: "claude-acp-sonnet",
          adapter: "stdio-acp",
          options: { requestTimeoutMs: 60000 },
          roles: ["executor", "reviewer"],
          auto_approve_to: [],
          pricing_mode: "api",
        },
      ],
      thoughts: { enabled: true },
      shell: { enabled: true },
    } satisfies Partial<Omit<AgentsConfig, "shell">> & {
      shell?: Partial<NonNullable<AgentsConfig["shell"]>>;
    });
  });

  test("unknown top-level key throws", () => {
    expect(() =>
      AgentsConfigSchema.parse(parseYaml(`${loadFixture("agents")}\nfoo: bar\n`)),
    ).toThrow(/foo/);
  });

  test("missing required field throws", () => {
    const parsed = parseYaml(loadFixture("agents")) as { agents: Record<string, unknown>[] };
    delete parsed.agents[0]?.name;
    expect(() => AgentsConfigSchema.parse(parsed)).toThrow(/name/);
  });

  test("malformed type throws", () => {
    const parsed = parseYaml(loadFixture("agents")) as { agents: Record<string, unknown>[] };
    parsed.agents[0]!.options = { requestTimeoutMs: "60000" };
    expect(() => AgentsConfigSchema.parse(parsed)).toThrow(/requestTimeoutMs/);
  });

  test("rejects unknown keys in nested config objects (strict)", () => {
    expect(() =>
      AgentConfigSchema.parse({
        name: "a",
        adapter: "stdio-acp",
        long_lived: true,
        long_lived_config: {
          standing_brief: "sb",
          bounds: { wall_clock_ms: 1, cost_cents: 0, max_sub_dispatches: 0 },
          typo_field: "x",
        },
      }),
    ).toThrow(/typo_field/);

    expect(() =>
      AgentConfigSchema.parse({
        name: "a",
        adapter: "stdio-acp",
        long_lived: true,
        long_lived_config: {
          standing_brief: "sb",
          bounds: {
            wall_clock_ms: 1,
            cost_cents: 0,
            max_sub_dispatches: 0,
            walll_clock_ms: 2,
          },
        },
      }),
    ).toThrow(/walll_clock_ms/);

    expect(() =>
      AgentConfigSchema.parse({
        name: "a",
        adapter: "stdio-acp",
        recall_context: { enabledd: true },
      }),
    ).toThrow(/enabledd/);

    expect(() =>
      AgentConfigSchema.parse({
        name: "a",
        adapter: "stdio-acp",
        rogue_top_level_field: 1,
      }),
    ).toThrow(/rogue_top_level_field/);

    expect(() =>
      AgentsConfigSchema.parse({
        agents: [{ name: "a", adapter: "stdio-acp" }],
        shell: { enabled: true, dangerous_commandz: [] },
      }),
    ).toThrow(/dangerous_commandz/);

    expect(() =>
      AgentsConfigSchema.parse({
        agents: [{ name: "a", adapter: "stdio-acp" }],
        thoughts: {
          enabled: true,
          analyze: { enabled: true, signals: { enabledd: true } },
        },
      }),
    ).toThrow(/enabledd/);
  });

  test("accepts optional per-seat max_in_flight as a positive integer (#257)", () => {
    const parsed = AgentConfigSchema.parse({
      name: "capped-seat",
      adapter: "stdio-acp",
      max_in_flight: 2,
    });
    expect(parsed.max_in_flight).toBe(2);

    expect(
      AgentConfigSchema.parse({ name: "plain", adapter: "stdio-acp" }).max_in_flight,
    ).toBeUndefined();

    for (const bad of [0, -1, 1.5, "2", true]) {
      expect(() =>
        AgentConfigSchema.parse({ name: "a", adapter: "stdio-acp", max_in_flight: bad }),
      ).toThrow();
    }
  });

  test("accepts optional per-seat dispatch bounds and loop-breaker overrides", () => {
    const parsed = AgentConfigSchema.parse({
      name: "bounded-seat",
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

    const unset = AgentConfigSchema.parse({ name: "plain", adapter: "stdio-acp" });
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
    expect(() =>
      AgentConfigSchema.parse({
        name: "a",
        adapter: "stdio-acp",
        tool_failure_loop: { consecutive_identical: 5, typo_threshold: 2 },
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

  test("accepts strict agent provenance metadata", () => {
    const parsed = AgentsConfigSchema.parse({
      agents: [
        {
          name: "local-granite-http",
          adapter: "openai-compat-http",
          api_provider: "local",
          options: {
            baseUrl: "https://mac-mini.local:7945",
            model: "granite-4.1-3b-Q8_0.gguf",
            apiKeyKeychain: "llamactl/mac-mini",
          },
          provenance: {
            source: "llamactl-sync-local",
            managed_fields: ["options.baseUrl", "options.model"],
          },
        },
      ],
    });

    expect(parsed.agents[0]?.provenance?.source).toBe("llamactl-sync-local");
  });

  test("rejects unknown keys inside agent provenance metadata", () => {
    expect(() =>
      AgentsConfigSchema.parse({
        agents: [
          {
            name: "local-granite-http",
            adapter: "openai-compat-http",
            provenance: {
              source: "llamactl-sync-local",
              surprise: true,
            },
          },
        ],
      }),
    ).toThrow(/surprise/);
  });

  test("rejects duplicate agent names (would silently collapse in routing scorer)", () => {
    const result = AgentsConfigSchema.safeParse({
      agents: [
        { name: "dup-name", adapter: "stdio-acp" },
        { name: "other", adapter: "stdio-acp" },
        { name: "dup-name", adapter: "claude-cli" },
      ],
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const dupIssue = result.error.issues.find((i) => i.message.includes("duplicate agent name"));
      expect(dupIssue).toBeDefined();
      expect(dupIssue?.path).toEqual(["agents", 2, "name"]);
      expect(dupIssue?.message).toContain("'dup-name'");
    }
  });

  test("accepts agents with all-unique names (regression: refine should not false-positive)", () => {
    expect(() =>
      AgentsConfigSchema.parse({
        agents: [
          { name: "a", adapter: "stdio-acp" },
          { name: "b", adapter: "stdio-acp" },
          { name: "c", adapter: "stdio-acp" },
        ],
      }),
    ).not.toThrow();
  });

  test("thought analyzer agents accept scalar, array, and structured pools", () => {
    const parsed = AgentsConfigSchema.parse({
      agents: [{ name: "claude-acp-sonnet", adapter: "stdio-acp" }],
      thoughts: {
        enabled: true,
        analyze: {
          enabled: true,
          digest: {
            enabled: true,
            agent: {
              members: [
                { agent: "local-a", tier: "local" },
                { agent: "cloud-b", tier: "cloud" },
              ],
            },
          },
          signals: {
            enabled: true,
            agent: ["local-a", "cloud-b"],
            definitions: [{ name: "uncertainty", prompt: "list doubts" }],
          },
        },
      },
    });

    expect(parsed.thoughts?.analyze?.digest?.agent).toEqual({
      members: [
        { agent: "local-a", tier: "local" },
        { agent: "cloud-b", tier: "cloud" },
      ],
      select: "order",
      fallback_to_cloud: true,
    });
    expect(parsed.thoughts?.analyze?.signals?.agent).toEqual(["local-a", "cloud-b"]);
  });

  test("accepts absent, empty, and disabled heavy_jobs config", () => {
    const agents = [{ name: "a", adapter: "stdio-acp" }];
    expect(() => AgentsConfigSchema.parse({ agents })).not.toThrow();
    expect(() => AgentsConfigSchema.parse({ agents, heavy_jobs: {} })).not.toThrow();
    expect(() =>
      AgentsConfigSchema.parse({ agents, heavy_jobs: { remote: { enabled: false } } }),
    ).not.toThrow();
  });

  test("accepts enabled remote heavy jobs with a command and requires command when enabled", () => {
    const agents = [{ name: "a", adapter: "stdio-acp" }];
    const parsed = AgentsConfigSchema.parse({
      agents,
      heavy_jobs: { remote: { enabled: true, command: ["/usr/bin/python3", "-I", "runner"] } },
    });
    expect(parsed.heavy_jobs?.remote?.command).toEqual(["/usr/bin/python3", "-I", "runner"]);

    expect(() =>
      AgentsConfigSchema.parse({ agents, heavy_jobs: { remote: { enabled: true } } }),
    ).toThrow(/heavy_jobs\.remote\.command is required when heavy_jobs\.remote\.enabled is true/);
  });

  test("rejects unknown heavy_jobs keys and out-of-range deadline slack", () => {
    const agents = [{ name: "a", adapter: "stdio-acp" }];
    expect(() => AgentsConfigSchema.parse({ agents, heavy_jobs: { surprise: true } })).toThrow(
      /surprise/,
    );
    expect(() =>
      AgentsConfigSchema.parse({
        agents,
        heavy_jobs: { remote: { enabled: false, surprise: true } },
      }),
    ).toThrow(/surprise/);
    for (const slack of [-1, 3601]) {
      expect(() =>
        AgentsConfigSchema.parse({
          agents,
          heavy_jobs: {
            remote: { enabled: false, command: ["runner"], deadline_slack_s: slack },
          },
        }),
      ).toThrow(/deadline_slack_s/);
    }
  });

  test("validates shadow sampling and concurrency settings", () => {
    const agents = [{ name: "a", adapter: "stdio-acp" }];
    const remote = {
      enabled: true,
      backend: "shadow" as const,
      command: ["testhost"],
      sandbox_command: ["cell"],
      shadow_rate: 0,
      shadow_max_concurrent: 2,
      shadow_fingerprint_wait_ms: 250,
    };
    expect(AgentsConfigSchema.parse({ agents, heavy_jobs: { remote } }).heavy_jobs?.remote).toEqual(
      remote,
    );
    for (const invalid of [
      { shadow_rate: -0.01 },
      { shadow_rate: 1.01 },
      { shadow_max_concurrent: 0 },
      { shadow_max_concurrent: 1.5 },
      { shadow_fingerprint_wait_ms: -1 },
      { shadow_fingerprint_wait_ms: 5_001 },
    ]) {
      expect(
        AgentsConfigSchema.safeParse({ agents, heavy_jobs: { remote: { ...remote, ...invalid } } })
          .success,
      ).toBe(false);
    }
  });
});

describe("heavy_jobs.remote.shard_pilot", () => {
  const agents = [{ name: "a", adapter: "stdio-acp" }];
  const remote = { enabled: true, command: ["testhost"] };
  const parsePilot = (shard_pilot: unknown): ReturnType<typeof AgentsConfigSchema.safeParse> =>
    AgentsConfigSchema.safeParse({ agents, heavy_jobs: { remote: { ...remote, shard_pilot } } });

  test("is optional and absent by default", () => {
    const parsed = AgentsConfigSchema.parse({ agents, heavy_jobs: { remote } });
    expect(parsed.heavy_jobs?.remote?.shard_pilot).toBeUndefined();
  });

  test("accepts a full opt-in block unchanged", () => {
    const pilot = {
      enabled: true,
      projects: ["alpha"],
      lanes: 2,
      reserve_slots: 1,
      cwd_mode: "package" as const,
      host: "macbook",
      require_os: "darwin",
      slot_lock_dir: "~/.penumbra/locks",
      timings_path: "~/.config/penumbra/shard-timings.json",
      timings_max_age_h: 72,
      fallback_file_ms: 1500,
      output_max_bytes: 1024,
      slot_probe_timeout_ms: 20_000,
    };
    const parsed = parsePilot(pilot);
    expect(parsed.success).toBe(true);
    expect(parsed.data?.heavy_jobs?.remote?.shard_pilot).toEqual(pilot);
  });

  test("a disabled block needs no projects", () => {
    expect(parsePilot({ enabled: false }).success).toBe(true);
    expect(parsePilot({}).success).toBe(true);
  });

  test("enabled requires a non-empty project list", () => {
    const missing = parsePilot({ enabled: true });
    expect(missing.success).toBe(false);
    expect(JSON.stringify(missing.error?.issues)).toContain("projects");
    expect(parsePilot({ enabled: true, projects: [] }).success).toBe(false);
    expect(parsePilot({ enabled: true, projects: [""] }).success).toBe(false);
  });

  test("lanes plus reserve_slots may not exceed three slots", () => {
    expect(parsePilot({ enabled: true, projects: ["a"], lanes: 3, reserve_slots: 0 }).success).toBe(
      true,
    );
    expect(parsePilot({ enabled: true, projects: ["a"], lanes: 2, reserve_slots: 1 }).success).toBe(
      true,
    );
    const over = parsePilot({ enabled: true, projects: ["a"], lanes: 3, reserve_slots: 1 });
    expect(over.success).toBe(false);
    expect(JSON.stringify(over.error?.issues)).toContain("reserve_slots");
  });

  test.each([
    { lanes: 0 },
    { lanes: 4 },
    { lanes: 1.5 },
    { reserve_slots: -1 },
    { cwd_mode: "workspace" },
    { fallback_file_ms: 0 },
    { output_max_bytes: 0 },
    { slot_probe_timeout_ms: 0 },
    { slot_probe_timeout_ms: 30_001 },
    { timings_path: "" },
    { timings_max_age_h: 0 },
    { host: "" },
    { surprise: true },
  ])("rejects %p", (invalid) => {
    expect(parsePilot({ enabled: true, projects: ["a"], ...invalid }).success).toBe(false);
  });
});

describe("RoutingConfigSchema", () => {
  test("valid fixture parses", () => {
    const parsed = RoutingConfigSchema.parse(parseYaml(loadFixture("routing")));
    const expected: RoutingConfig = {
      default_roles: {
        executor: "claude-acp-sonnet",
        reviewer: "codex-acp-deep",
        planner: "gemini-acp-pro",
      },
      role_routing: { exploration_policy: "unsampled-first" },
      personas: {
        architect: {
          preferred_agent: "claude-acp-sonnet",
          bias: "architect",
          system_prompt: "Focus on architecture boundaries and sequencing risk.",
        },
        simplifier: {
          preferred_agent: "codex-acp-deep",
          bias: "simplifier",
          system_prompt: "Prefer the smallest coherent implementation.",
        },
        "test-first": {
          preferred_agent: "codex-acp-deep",
          bias: "test-first",
          system_prompt: "Force explicit red-green-refactor progression.",
        },
        risk: {
          preferred_agent: "claude-acp-sonnet",
          bias: "risk",
          system_prompt: "Prioritize rollback and failure-mode controls.",
        },
        integration: {
          preferred_agent: "gemini-acp-pro",
          bias: "integration",
          system_prompt: "Validate integration boundaries and operational fit.",
        },
        security: {
          preferred_agent: "claude-acp-sonnet",
          bias: "security",
          system_prompt: "Prioritize exploitability and boundary correctness.",
          category_hints: ["security", "auth", "secrets"],
        },
        performance: {
          preferred_agent: "gemini-acp-pro",
          bias: "performance",
          system_prompt: "Focus on throughput and latency hazards.",
          category_hints: ["performance", "scaling"],
        },
        maintainability: {
          preferred_agent: "codex-acp-deep",
          bias: "maintainability",
          system_prompt: "Minimize long-term complexity and brittle coupling.",
        },
        devils_advocate: {
          preferred_agent: "gemini-acp-pro",
          bias: "devils_advocate",
          system_prompt: "Challenge assumptions and expose blind spots.",
        },
        simplicity: {
          preferred_agent: "codex-acp-deep",
          bias: "simplicity",
          system_prompt: "Reduce unnecessary moving parts.",
        },
        naming_clarity: {
          preferred_agent: "claude-acp-sonnet",
          bias: "naming_clarity",
          system_prompt: "Prioritize naming precision and semantic clarity.",
        },
        data_correctness: {
          preferred_agent: "gemini-acp-pro",
          bias: "data_correctness",
          system_prompt: "Validate invariants and data-shape correctness.",
        },
        vision_verify: {
          preferred_agent: "google-gemini-pro-acp",
          bias: "vision_verify",
          system_prompt:
            "You review UI-touching diffs for SILENT regressions text-focused reviewers miss. Compare removed (-) vs added (+) hunks for: dropped user-visible copy (labels, button text, tooltips, aria-labels, placeholders), removed interactive affordances (onClick/onChange handlers, buttons, links, inputs), and deleted style props or className entries. For each, state whether the removal is intentional (clearly replaced/moved nearby) or a likely silent drop from a refactor; flag silent drops as HIGH. Do not pixel-diff or comment on non-UI logic.",
          category_hints: ["ui", "frontend", "styles", "copy"],
          optional: true,
        },
      },
      workloads: {
        review_adversarial: {
          eligible_roles: ["reviewer"],
          eligible_agents: ["architect", "security", "performance"],
          fan_out: 3,
          synthesizer: ["google-gemini-cli", "deepseek-v4-flash-http"],
        },
        plan_refine: {
          eligible_roles: ["planner"],
          eligible_agents: ["architect", "simplifier"],
          fan_out: 2,
          synthesizer: "claude-acp-sonnet",
        },
      },
    };
    expect(parsed).toEqual(expected);
  });

  test("unknown top-level key throws", () => {
    expect(() =>
      RoutingConfigSchema.parse(parseYaml(`${loadFixture("routing")}\nfoo: bar\n`)),
    ).toThrow(/foo/);
  });

  test("accepts the worker's reconcilerAutoRebase key", () => {
    const parsed = RoutingConfigSchema.parse(
      parseYaml(`${loadFixture("routing")}\nreconcilerAutoRebase: false\n`),
    );
    expect(parsed.reconcilerAutoRebase).toBe(false);
  });

  test("rejects a non-boolean reconcilerAutoRebase", () => {
    const result = RoutingConfigSchema.safeParse(
      parseYaml(`${loadFixture("routing")}\nreconcilerAutoRebase: sometimes\n`),
    );
    if (result.success) throw new Error("expected a non-boolean reconcilerAutoRebase to fail");
    const typeIssue = result.error.issues.find(
      (i) => i.code === "invalid_type" && String(i.path[0]) === "reconcilerAutoRebase",
    );
    expect(typeIssue).toMatchObject({ code: "invalid_type", path: ["reconcilerAutoRebase"] });
  });

  test("missing required field throws", () => {
    const parsed = parseYaml(loadFixture("routing")) as {
      workloads: { review_adversarial: Record<string, unknown> };
    };
    delete parsed.workloads.review_adversarial.eligible_roles;
    expect(() => RoutingConfigSchema.parse(parsed)).toThrow(/eligible_roles/);
  });

  test("malformed type throws", () => {
    const parsed = parseYaml(loadFixture("routing")) as { role_routing: Record<string, unknown> };
    parsed.role_routing.exploration_policy = 1;
    expect(() => RoutingConfigSchema.parse(parsed)).toThrow(/exploration_policy/);
  });

  test("role_routing accepts optional headroom_weighting", () => {
    const parsed = RoutingConfigSchema.parse({
      default_roles: {},
      role_routing: {
        exploration_policy: "unsampled-first",
        headroom_weighting: true,
      },
    });
    expect(parsed.role_routing?.headroom_weighting).toBe(true);
  });

  test("role_routing unknown keys throw", () => {
    expect(() =>
      RoutingConfigSchema.parse({
        default_roles: {},
        role_routing: {
          exploration_policy: "unsampled-first",
          typo_weighting: true,
        },
      }),
    ).toThrow(/typo_weighting/);
  });

  test("workloads persona keys must exist in personas map", () => {
    const parsed = parseYaml(loadFixture("routing")) as {
      personas: Record<string, unknown>;
      workloads: { review_adversarial: { eligible_agents: string[] } };
    };
    delete parsed.personas.architect;
    expect(() => RoutingConfigSchema.parse(parsed)).toThrow(/unknown persona 'architect'/);
  });

  test("legacy top-level persona keys are rejected", () => {
    expect(() =>
      RoutingConfigSchema.parse({
        default_roles: {},
        review_personas: {},
      }),
    ).toThrow(/review_personas/);
  });

  test("personas accept preferred_agent pools without coercing strings", () => {
    const pooled = RoutingConfigSchema.parse({
      default_roles: {},
      personas: {
        architect: {
          preferred_agent: ["claude-acp-sonnet", "codex-acp-deep"],
          bias: "architect",
          system_prompt: "Focus on architecture.",
        },
      },
    });
    expect(pooled.personas?.architect?.preferred_agent).toEqual([
      "claude-acp-sonnet",
      "codex-acp-deep",
    ]);

    const single = RoutingConfigSchema.parse({
      default_roles: {},
      personas: {
        architect: {
          preferred_agent: "claude-acp-sonnet",
          bias: "architect",
          system_prompt: "Focus on architecture.",
        },
      },
    });
    expect(single.personas?.architect?.preferred_agent).toBe("claude-acp-sonnet");
  });

  test("personas accept optional marker and reject legacy blocking marker", () => {
    const optional = RoutingConfigSchema.parse({
      default_roles: {},
      personas: {
        ui_regression: {
          preferred_agent: "google-gemini-pro-acp",
          bias: "ui_regression",
          system_prompt: "Review UI regressions.",
          optional: true,
        },
      },
    });
    expect(optional.personas?.ui_regression?.optional).toBe(true);
    expect(() =>
      RoutingConfigSchema.parse({
        default_roles: {},
        personas: {
          ui_regression: {
            preferred_agent: "google-gemini-pro-acp",
            bias: "ui_regression",
            system_prompt: "Review UI regressions.",
            blocking: false,
          },
        },
      }),
    ).toThrow(/blocking/);
  });
});

describe("QuotasConfigSchema", () => {
  test("valid fixture parses", () => {
    const parsed = QuotasConfigSchema.parse(parseYaml(loadFixture("quotas")));
    const expected: QuotasConfig = {
      providers: [
        {
          name: "anthropic",
          model: "claude-acp-sonnet",
          quota_usd_per_24h: 50,
          quota_tokens_per_24h: 5000000,
          quota_tokens_per_5h: 1000000,
          pressure_caps: {
            five_hour: { warn: null, refuse: 80 },
          },
        },
      ],
    };
    expect(parsed).toEqual(expected);
  });

  test("unknown top-level key throws", () => {
    expect(() =>
      QuotasConfigSchema.parse(parseYaml(`${loadFixture("quotas")}\nfoo: bar\n`)),
    ).toThrow(/foo/);
  });

  test("missing required field throws", () => {
    const parsed = parseYaml(loadFixture("quotas")) as {
      providers: Record<string, unknown>[];
    };
    delete parsed.providers[0]?.name;
    expect(() => QuotasConfigSchema.parse(parsed)).toThrow(/name/);
  });

  test("malformed type throws", () => {
    const parsed = parseYaml(loadFixture("quotas")) as {
      providers: Record<string, unknown>[];
    };
    parsed.providers[0]!.quota_usd_per_24h = "50";
    expect(() => QuotasConfigSchema.parse(parsed)).toThrow(/quota_usd_per_24h/);
  });

  test("accepts an opencode_console block under a provider", () => {
    const parsed = QuotasConfigSchema.parse(
      parseYaml(
        `providers:\n  - name: opencode-go\n    opencode_console:\n      workspace_id: "ws-abc"\n      base_url: "https://opencode.ai"\n      cookie_file: "~/.config/penumbra/secrets/opencode-go.cookie"\n`,
      ),
    );
    expect(parsed.providers[0]?.opencode_console?.workspace_id).toBe("ws-abc");
    expect(parsed.providers[0]?.opencode_console?.cookie_file).toContain("cookie");
  });

  test("rejects an inline cookie inside opencode_console", () => {
    expect(() =>
      QuotasConfigSchema.parse(
        parseYaml(
          `providers:\n  - name: opencode-go\n    opencode_console:\n      workspace_id: "ws"\n      cookie_file: "x"\n      cookie: "secret"\n`,
        ),
      ),
    ).toThrow();
  });

  test("live-shaped config with multiple canonical providers parses", () => {
    const live = {
      providers: [
        { name: "anthropic", model: "claude-sonnet-4-20250514", quota_usd_per_24h: 100 },
        { name: "openai", model: "gpt-4o", quota_usd_per_24h: 50 },
        {
          name: "google",
          model: "gemini-2.5-pro-preview-06-05",
          quota_usd_per_24h: 80,
          pressure_caps: { five_hour: { warn: 70, refuse: 90 } },
        },
        {
          name: "opencode-go",
          opencode_console: {
            workspace_id: "ws-live",
            base_url: "https://opencode.ai",
            cookie_file: "~/.config/penumbra/secrets/opencode-go.cookie",
          },
        },
      ],
    };
    expect(() => QuotasConfigSchema.parse(live)).not.toThrow();
  });

  test("accepts quota_tokens_per_7d when present", () => {
    const parsed = QuotasConfigSchema.parse({
      providers: [{ name: "alibaba", quota_tokens_per_7d: 7_000_000 }],
    });

    expect(parsed.providers[0]?.quota_tokens_per_7d).toBe(7_000_000);
  });

  test("accepts max_in_flight on provider quotas while preserving strict provider keys", () => {
    const parsed = QuotasConfigSchema.parse({
      providers: [{ name: "anthropic", max_in_flight: 3 }],
    });

    expect(parsed.providers[0]?.max_in_flight).toBe(3);
    expect(() =>
      QuotasConfigSchema.parse({
        providers: [{ name: "anthropic", max_in_flight: 3, max_inflight: 3 }],
      }),
    ).toThrow(/max_inflight/);
  });

  test("rejects model-scoped max_in_flight because max_in_flight is provider-wide", () => {
    const result = QuotasConfigSchema.safeParse({
      providers: [{ name: "google", model: "gemini-x", max_in_flight: 1 }],
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find((i) => i.message.includes("max_in_flight"));
      expect(issue).toBeDefined();
      expect(issue?.path).toEqual(["providers", 0]);
      expect(issue?.message).toContain("'google'");
      expect(issue?.message).toContain("provider-wide");
    }
  });

  test("rejects multiple max_in_flight rows for the same provider", () => {
    const result = QuotasConfigSchema.safeParse({
      providers: [
        { name: "google", max_in_flight: 2 },
        { name: "google", model: "gemini-x", max_in_flight: 1 },
      ],
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find((i) => i.message.includes("more than once"));
      expect(issue).toBeDefined();
      expect(issue?.path).toEqual(["providers", 1]);
      expect(issue?.message).toContain("'google'");
      expect(issue?.message).toContain("max_in_flight");
      expect(issue?.message).toContain("provider-wide");
    }
  });

  test("accepts provider-wide max_in_flight with model-scoped rows that do not define it", () => {
    const parsed = QuotasConfigSchema.parse({
      providers: [
        { name: "google", max_in_flight: 2 },
        { name: "google", model: "gemini-x", quota_tokens_per_24h: 1_000_000 },
        { name: "google", model: "gemini-y", quota_tokens_per_7d: 7_000_000 },
      ],
    });

    expect(parsed.providers.map((provider) => provider.max_in_flight)).toEqual([
      2,
      undefined,
      undefined,
    ]);
  });

  test("accepts quota_tokens_per_7d when absent", () => {
    const parsed = QuotasConfigSchema.parse({
      providers: [{ name: "alibaba" }],
    });

    expect(parsed.providers[0]?.quota_tokens_per_7d).toBeUndefined();
  });

  test.each([
    ["zero", 0],
    ["negative", -1],
    ["non-integer", 7_000_000.5],
  ])("rejects %s quota_tokens_per_7d", (_label, quota) => {
    expect(() =>
      QuotasConfigSchema.parse({
        providers: [{ name: "alibaba", quota_tokens_per_7d: quota }],
      }),
    ).toThrow(/quota_tokens_per_7d/);
  });

  test("rejects unknown pressure cap window labels", () => {
    expect(() =>
      QuotasConfigSchema.parse({
        providers: [
          {
            name: "google",
            pressure_caps: { throttle_at: { warn: 70, refuse: 90 } },
          },
        ],
      }),
    ).toThrow(/throttle_at/);
  });

  test("accepts synthetic_cap and cost_budget fields (legacy compat)", () => {
    const withLegacy = {
      providers: [
        {
          name: "anthropic",
          synthetic_cap: { max_dispatches: 10, window_seconds: 3600 },
          cost_budget_usd_per_5h: 5.0,
          cost_budget_usd_per_week: 50.0,
          cost_budget_usd_per_month: 150.0,
        },
      ],
    };
    const parsed = QuotasConfigSchema.parse(withLegacy);
    expect(parsed.providers[0]?.synthetic_cap?.max_dispatches).toBe(10);
    expect(parsed.providers[0]?.cost_budget_usd_per_5h).toBe(5.0);
    expect(parsed.providers[0]?.cost_budget_usd_per_week).toBe(50.0);
    expect(parsed.providers[0]?.cost_budget_usd_per_month).toBe(150.0);
  });

  test("rejects unknown/typo'd key on provider (strict)", () => {
    expect(() =>
      QuotasConfigSchema.parse({
        providers: [{ name: "anthropic", quota_usd_per_24h: 50, typo_field: 123 }],
      }),
    ).toThrow(/typo_field/);
  });

  test("rejects duplicate (name, model) composite — same name + same model collide", () => {
    const result = QuotasConfigSchema.safeParse({
      providers: [
        { name: "google", model: "gemini-3-flash-preview", quota_usd_per_24h: 50 },
        { name: "openai", quota_usd_per_24h: 25 },
        { name: "google", model: "gemini-3-flash-preview", quota_usd_per_24h: 100 },
      ],
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const dupIssue = result.error.issues.find((i) => i.message.includes("duplicate provider"));
      expect(dupIssue).toBeDefined();
      expect(dupIssue?.path).toEqual(["providers", 2]);
      expect(dupIssue?.message).toContain("'google'");
      expect(dupIssue?.message).toContain("gemini-3-flash-preview");
    }
  });

  test("rejects duplicate provider-level entries (same name, both model-absent)", () => {
    const result = QuotasConfigSchema.safeParse({
      providers: [
        { name: "anthropic", quota_usd_per_24h: 50 },
        { name: "anthropic", quota_usd_per_24h: 100 },
      ],
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const dupIssue = result.error.issues.find((i) => i.message.includes("duplicate provider"));
      expect(dupIssue).toBeDefined();
      expect(dupIssue?.path).toEqual(["providers", 1]);
      expect(dupIssue?.message).toContain("(no model)");
    }
  });

  test("accepts same name with different models plus a provider-level entry (deployed pattern)", () => {
    expect(() =>
      QuotasConfigSchema.parse({
        providers: [
          { name: "google", quota_usd_per_24h: 25 },
          {
            name: "google",
            model: "gemini-3-flash-preview",
            quota_tokens_per_24h: 30000000,
          },
          {
            name: "google",
            model: "gemini-3.1-pro-preview",
            quota_tokens_per_24h: 450000000,
          },
        ],
      }),
    ).not.toThrow();
  });

  test("accepts providers with all-unique names (regression: refine should not false-positive)", () => {
    expect(() =>
      QuotasConfigSchema.parse({
        providers: [
          { name: "anthropic", quota_usd_per_24h: 50 },
          { name: "openai", quota_usd_per_24h: 25 },
          { name: "google", quota_usd_per_24h: 80 },
        ],
      }),
    ).not.toThrow();
  });

  test("rejects non-canonical name 'OpenAI' with name-path error", () => {
    const result = QuotasConfigSchema.safeParse({
      providers: [{ name: "OpenAI", quota_usd_per_24h: 50 }],
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const nameIssue = result.error.issues.find((i) => i.path[i.path.length - 1] === "name");
      expect(nameIssue).toBeDefined();
    }
  });
});

describe("AgentChatConfig type compatibility", () => {
  test("composite type remains structurally compatible with legacy AgentChatConfig", () => {
    type LegacyComparable = Pick<
      LegacyParsedAgentChatConfig,
      "agents" | "default_roles" | "role_routing" | "providers" | "thoughts" | "shell"
    >;

    expectTypeOf<AgentChatConfig>().toExtend<Omit<LegacyComparable, "role_routing">>();
    // The split role_routing config widened headroom/latency weighting to optional
    // and added new keys, so the legacy parsed shape extends the split shape.
    expectTypeOf<LegacyParsedAgentChatConfig["role_routing"]>().toExtend<
      AgentChatConfig["role_routing"]
    >();
  });
});

describe("AgentConfigSchema — canonical provider values (daemon config-load boundary)", () => {
  const base = { name: "a", adapter: "stdio-acp" };

  test("accepts a canonical api_provider", () => {
    expect(AgentConfigSchema.parse({ ...base, api_provider: "nvidia-nim" }).api_provider).toBe(
      "nvidia-nim",
    );
  });

  test("rejects a non-canonical api_provider (the daemon scorer would silently never match it)", () => {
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
