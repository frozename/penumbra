import { describe, expect, test } from "bun:test";
import { join, relative } from "node:path";
import { parse as parseYaml } from "yaml";

import {
  AgentConfigSchema,
  AgentOptionsSchema,
  FLEET_REASONING_EFFORTS,
} from "../src/files/agents.js";
import { listDir, lstatInfo, readUtf8 } from "../src/files/node-fs.js";

const fullAgentOptions = {
  agent: "local-exec",
  agentName: "codex-acp-fast",
  allowed_tools: ["mcp__penumbra__memory_recall"],
  apiKey: "test-key",
  apiKeyEnv: "TEST_API_KEY",
  apiKeyFile: "/tmp/test-api-key",
  apiKeyKeychain: "service/account",
  api_key_env: "TEST_API_KEY",
  args: ["exec"],
  authMethodId: "auth-method",
  autoApprovePermissions: ["doom_loop"],
  baseUrl: "http://127.0.0.1:8080/v1",
  binary: "codex",
  bootTimeoutMs: 1000,
  caPath: "/tmp/test-ca.pem",
  candidateSelection: "ordered",
  capturePort: {},
  claudeCodeAllowedTools: ["mcp__penumbra__memory_recall"],
  claudeCodeDisallowedTools: ["Bash"],
  claudeCodeSettingSources: ["user"],
  claudeCodeStrictMcpConfig: true,
  claudeCodeTools: ["Read"],
  command: "codex",
  cwd: "/tmp/worktree",
  emit_stdout_thoughts: true,
  env: { TEST_ENV: "1" },
  env_by_project: { llamactl: { PENUMBRA_WORKER_INSTRUCTIONS: "/abs/WORKER-llamactl.md" } },
  extraBody: { temperature: 0 },
  firstEventTimeoutMs: 120000,
  framing: "newline",
  fsReadTextFile: true,
  fsWriteTextFile: true,
  hostEnvPolicy: { claude: true },
  inactivityTimeoutMs: 300000,
  maxTokens: 1024,
  mcpServers: [{ name: "penumbra", command: "bun", args: ["penumbra-mcp.ts"] }],
  mcpWriteTools: true,
  model: "test-model",
  modelWarmupPrompt: "Reply READY.",
  model_warmup_prompt: "Reply READY.",
  openSessionTimeoutMs: 60000,
  opencodeBinary: "opencode",
  pass_via: "argv",
  permission_ttl_s: 60,
  provider: "openai-compat",
  repoRoot: "/tmp/repo",
  requestExtras: { chat_template_kwargs: { enable_thinking: false } },
  requestTimeoutMs: 60000,
  sanitizeClaudeHostEnv: true,
  strip_patterns: ["secret"],
  systemPrompt: "You are concise.",
  terminal: true,
  terminal_max_concurrent: 3,
  terminal_output_max_bytes: 1048576,
  terminal_path: "/usr/bin:/bin",
  terminal_sandbox: "read_confined",
  terminal_timeout_s: 30,
  unsetEnv: ["SECRET"],
  unset_env: ["SECRET"],
  warmPool: true,
  warmPoolIdleGraceMs: 1000,
  warmPoolMaxAgeMs: 20000,
  warmPoolMaxEntries: 2,
  warmPoolSize: 2,
  warm_pool: true,
  warm_pool_health_ping: false,
  warm_pool_idle_grace_ms: 1000,
  warm_pool_max_age_ms: 20000,
  warm_pool_max_entries: 2,
  warm_pool_prewarm: true,
  warm_pool_prewarm_max_targets: 2,
  warm_pool_size: 2,
} as const;

const fullAgentOptionKeys = Object.keys(fullAgentOptions).sort();
const repoRoot = join(import.meta.dir, "../../..");

function collectYamlFixtures(dir: string): string[] {
  const out: string[] = [];
  for (const entry of listDir(dir)) {
    if (entry === "node_modules" || entry === "dist") continue;
    const abs = join(dir, entry);
    const info = lstatInfo(abs);
    if (info.isSymbolicLink) continue;
    if (info.isDirectory) {
      out.push(...collectYamlFixtures(abs));
      continue;
    }
    if (/\.ya?ml$/.test(entry) && relative(repoRoot, abs).includes("/test/")) {
      out.push(abs);
    }
  }
  return out;
}

function agentOptionsBlocksFromYamlFixture(path: string): unknown[] {
  const parsed: unknown = parseYaml(readUtf8(path));
  if (!parsed || typeof parsed !== "object") return [];
  const agents = (parsed as { agents?: unknown }).agents;
  if (!Array.isArray(agents)) return [];
  return agents
    .map((agent) =>
      agent && typeof agent === "object" ? (agent as { options?: unknown }).options : undefined,
    )
    .filter((options) => options !== undefined);
}

describe("AgentOptionsSchema strict key coverage", () => {
  test("accepts the complete declared option-key union", () => {
    const parsed = AgentOptionsSchema.parse(fullAgentOptions);
    expect(Object.keys(parsed).sort()).toEqual(fullAgentOptionKeys);
  });

  test("full-options fixture covers the exact declared schema keys", () => {
    const schemaKeys = Object.keys(AgentOptionsSchema.shape).sort();
    expect(fullAgentOptionKeys).toEqual(schemaKeys);
  });

  test("rejects typoed option keys", () => {
    expect(() => AgentOptionsSchema.parse({ warm_pool_siez: true })).toThrow(/warm_pool_siez/);
  });

  test("rejects an unknown terminal_sandbox mode", () => {
    expect(AgentOptionsSchema.safeParse({ terminal_sandbox: "off" }).success).toBe(false);
  });

  test("accepts every repo config fixture agent options block", () => {
    const fixtureOptions = collectYamlFixtures(join(repoRoot, "packages")).flatMap(
      agentOptionsBlocksFromYamlFixture,
    );
    expect(fixtureOptions.length).toBeGreaterThan(0);
    for (const options of fixtureOptions) {
      expect(() => AgentOptionsSchema.parse(options)).not.toThrow();
    }
  });
});

describe("AgentOptionsSchema request payload extras", () => {
  const payloadKeys = ["extraBody", "requestExtras"] as const;

  test("exports the fleet reasoning-effort values", () => {
    expect(FLEET_REASONING_EFFORTS).toEqual([
      "none",
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });

  for (const key of payloadKeys) {
    test(`${key} rejects non-object shapes`, () => {
      for (const value of ["x", []]) {
        expect(AgentOptionsSchema.safeParse({ [key]: value }).success).toBe(false);
      }
    });

    test(`${key} rejects unsupported reasoning efforts`, () => {
      for (const payload of [
        { reasoning_effort: "turbo" },
        { chat_template_kwargs: { reasoning_effort: "turbo" } },
      ]) {
        expect(AgentOptionsSchema.safeParse({ [key]: payload }).success).toBe(false);
      }
    });

    test(`${key} accepts max and off reasoning efforts`, () => {
      for (const reasoning_effort of ["max", "off"]) {
        expect(AgentOptionsSchema.safeParse({ [key]: { reasoning_effort } }).success).toBe(true);
        expect(
          AgentOptionsSchema.safeParse({
            [key]: { chat_template_kwargs: { reasoning_effort } },
          }).success,
        ).toBe(true);
      }
    });

    test(`${key} rejects malformed chat_template_kwargs`, () => {
      for (const payload of [
        { chat_template_kwargs: "x" },
        { chat_template_kwargs: { enable_thinking: "no" } },
      ]) {
        expect(AgentOptionsSchema.safeParse({ [key]: payload }).success).toBe(false);
      }
    });
  }

  test("accepts the live judge-seat requestExtras shape", () => {
    expect(
      AgentOptionsSchema.safeParse({
        requestExtras: { chat_template_kwargs: { enable_thinking: false } },
      }).success,
    ).toBe(true);
  });

  test("accepts extraBody temperature as a passthrough key", () => {
    expect(AgentOptionsSchema.safeParse({ extraBody: { temperature: 0 } }).success).toBe(true);
  });
});

describe("AgentConfigSchema adapter-aware options", () => {
  test("accepts agent on opencode-acp", () => {
    expect(() =>
      AgentConfigSchema.parse({
        name: "opencode",
        adapter: "opencode-acp",
        options: { model: "gpt-5", agent: "local-exec" },
      }),
    ).not.toThrow();
  });

  test("rejects agent on claude-cli because that adapter does not consume it", () => {
    expect(() =>
      AgentConfigSchema.parse({
        name: "claude",
        adapter: "claude-cli",
        options: { command: "claude", agent: "local-exec" },
      }),
    ).toThrow(/agent.*claude-cli/);
  });

  test("accepts openSessionTimeoutMs and firstEventTimeoutMs on opencode-acp", () => {
    expect(() =>
      AgentConfigSchema.parse({
        name: "opencode",
        adapter: "opencode-acp",
        options: {
          model: "gpt-5",
          openSessionTimeoutMs: 60000,
          firstEventTimeoutMs: 120000,
        },
      }),
    ).not.toThrow();
  });

  test("rejects firstEventTimeoutMs on claude-cli because that adapter does not consume it", () => {
    expect(() =>
      AgentConfigSchema.parse({
        name: "claude",
        adapter: "claude-cli",
        options: { command: "claude", firstEventTimeoutMs: 120000 },
      }),
    ).toThrow(/firstEventTimeoutMs.*claude-cli/);
  });

  test("accepts inactivityTimeoutMs on opencode-acp", () => {
    expect(() =>
      AgentConfigSchema.parse({
        name: "opencode",
        adapter: "opencode-acp",
        options: { model: "gpt-5", inactivityTimeoutMs: 300000 },
      }),
    ).not.toThrow();
  });

  test("rejects inactivityTimeoutMs on claude-cli because that adapter does not consume it", () => {
    expect(() =>
      AgentConfigSchema.parse({
        name: "claude",
        adapter: "claude-cli",
        options: { command: "claude", inactivityTimeoutMs: 300000 },
      }),
    ).toThrow(/inactivityTimeoutMs.*claude-cli/);
  });

  test("rejects warm_pool on opencode-acp because that adapter does not consume it", () => {
    expect(() =>
      AgentConfigSchema.parse({
        name: "opencode",
        adapter: "opencode-acp",
        options: { model: "gpt-5", warm_pool: true },
      }),
    ).toThrow(/warm_pool.*opencode-acp/);
  });

  test("accepts warm_pool on stdio-acp", () => {
    expect(() =>
      AgentConfigSchema.parse({
        name: "stdio",
        adapter: "stdio-acp",
        options: { binary: "codex", warm_pool: true },
      }),
    ).not.toThrow();
  });

  test("leaves unknown adapters forward-compatible", () => {
    expect(() =>
      AgentConfigSchema.parse({
        name: "future",
        adapter: "future-acp",
        options: { model: "future", warm_pool: true },
      }),
    ).not.toThrow();
  });
});

describe("AgentConfigSchema env_by_project", () => {
  test("accepts env_by_project on stdio-acp", () => {
    const res = AgentConfigSchema.safeParse({
      name: "s",
      adapter: "stdio-acp",
      options: {
        binary: "opencode",
        env_by_project: {
          llamactl: { PENUMBRA_WORKER_INSTRUCTIONS: "/a.md" },
          penumbra: {
            PENUMBRA_WORKER_INSTRUCTIONS: "/b.md",
            OPENCODE_DISABLE_PROJECT_CONFIG: "1",
          },
        },
      },
    });
    expect(res.success).toBe(true);
  });

  test("rejects non-string env_by_project values", () => {
    const res = AgentConfigSchema.safeParse({
      name: "s",
      adapter: "stdio-acp",
      options: { binary: "opencode", env_by_project: { llamactl: { X: 1 } } },
    });
    expect(res.success).toBe(false);
  });

  test("rejects non-object env_by_project project entries", () => {
    const res = AgentConfigSchema.safeParse({
      name: "s",
      adapter: "stdio-acp",
      options: { binary: "opencode", env_by_project: { llamactl: "x" } },
    });
    expect(res.success).toBe(false);
  });

  test("rejects empty env_by_project project keys", () => {
    const res = AgentConfigSchema.safeParse({
      name: "s",
      adapter: "stdio-acp",
      options: { binary: "opencode", env_by_project: { "": { X: "1" } } },
    });
    expect(res.success).toBe(false);
  });

  test("rejects env_by_project on adapters that do not consume it", () => {
    const res = AgentConfigSchema.safeParse({
      name: "claude",
      adapter: "claude-cli",
      options: { command: "claude", env_by_project: { p: { X: "1" } } },
    });
    expect(res.success).toBe(false);
  });
});
