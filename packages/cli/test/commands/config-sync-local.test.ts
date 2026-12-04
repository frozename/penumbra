import type { LlamactlInventory, LlamactlModelInventory } from "@penumbra/core";

import { AgentsConfigSchema } from "@penumbra/config";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import YAML from "yaml";

import { runConfigSyncLocal } from "@src/commands/config-sync-local.js";

const repoRoot = resolve(import.meta.dir, "../../../..");

let tempDirs: string[] = [];

beforeEach(() => {
  tempDirs = [];
});

afterEach(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "penumbra-config-sync-local-"));
  tempDirs.push(dir);
  return dir;
}

function writeAgents(dir: string, agents: unknown[]): void {
  writeFileSync(join(dir, "agents.yaml"), YAML.stringify({ agents }), "utf8");
}

function readAgents(dir: string): ReturnType<typeof AgentsConfigSchema.parse> {
  return AgentsConfigSchema.parse(YAML.parse(readFileSync(join(dir, "agents.yaml"), "utf8")));
}

function requireSeat(
  agents: ReturnType<typeof AgentsConfigSchema.parse>["agents"],
  name: string,
): ReturnType<typeof AgentsConfigSchema.parse>["agents"][number] {
  const seat = agents.find((agent) => agent.name === name);
  if (!seat) throw new Error(`missing generated seat ${name}`);
  return seat;
}

function logicalInventoryFixture(
  opts: { caps?: boolean; physicalOnly?: boolean } = {},
): LlamactlInventory {
  const includeCaps = opts.caps !== false;
  const rel = "models/qwen4-35b-a3b";
  const alias = "qwen4-35b-a3b";
  const backend = "deploy/z13/qwen4-35b-a3b";
  const allowedEfforts = ["off", "low", "high", "xhigh"];
  const node = { name: "z13", endpoint: "https://z13.local:7945", healthy: true };
  const logicalFor = (
    reasoningEffort: string,
    isDefault = false,
  ): NonNullable<LlamactlModelInventory["logical"]> => ({
    of: rel,
    backend,
    reasoningEffort,
    ...(isDefault ? { default: true } : {}),
    allowedEfforts,
    ...(includeCaps ? { maxConcurrency: 2, maxSessions: 6 } : {}),
  });
  const shared = { owned_by: "z13", created: 700, runtime: "gufo", node };
  return {
    status: "ok",
    messages: [],
    nodes: [node],
    models: [
      { id: alias, ...shared },
      ...allowedEfforts.map((effort) => ({
        id: `${alias}@${effort}`,
        ...shared,
        logical: logicalFor(effort),
      })),
      { id: alias, ...shared, logical: logicalFor("high", true) },
      ...(opts.physicalOnly === true ? [{ id: "granite-4.1-3b-Q8_0.gguf", node }] : []),
    ],
  };
}

describe("penumbra config sync-local", () => {
  test("dry run plans local seat upserts without writing", async () => {
    const dir = await makeTempDir();
    writeAgents(dir, [{ name: "manual", adapter: "stdio-acp" }]);
    const before = readFileSync(join(dir, "agents.yaml"), "utf8");

    const result = await runConfigSyncLocal({
      configDir: dir,
      dryRun: true,
      inventory: (): Promise<LlamactlInventory> =>
        Promise.resolve({
          status: "ok",
          messages: [],
          nodes: [{ name: "mac-mini", endpoint: "https://mac-mini.local:7945", healthy: true }],
          models: [
            {
              id: "granite-4.1-3b-Q8_0.gguf",
              node: { name: "mac-mini", endpoint: "https://mac-mini.local:7945", healthy: true },
            },
          ],
        }),
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.join("\n")).toContain("would upsert local-granite-4-1-3b-q8-0-http");
    expect(readFileSync(join(dir, "agents.yaml"), "utf8")).toBe(before);
  });

  test("uses slashless model name for seat slug and keeps full model id in options", async () => {
    const dir = await makeTempDir();
    writeAgents(dir, [{ name: "manual", adapter: "stdio-acp" }]);

    await runConfigSyncLocal({
      configDir: dir,
      apply: true,
      inventory: (): Promise<LlamactlInventory> =>
        Promise.resolve({
          status: "ok",
          messages: [],
          nodes: [{ name: "llm-node", endpoint: "https://llm-node.local:7945", healthy: true }],
          models: [
            {
              id: "LFM2.5-8B-A1B-MoQ/MoQ-4.25.gguf",
              node: { name: "llm-node", endpoint: "https://llm-node.local:7945", healthy: true },
            },
          ],
        }),
      reloadConfig: (): Promise<unknown> => Promise.resolve({ ok: true }),
    });

    const seat = readAgents(dir).agents.find(
      (agent) => agent.name === "local-lfm2-5-8b-a1b-moq-http",
    );
    expect(seat).toBeDefined();
    if (!seat) throw new Error("generated seat was missing");
    expect(seat.options.model).toBe("LFM2.5-8B-A1B-MoQ/MoQ-4.25.gguf");
  });

  test("apply upserts generated seats, preserves hand tuned fields, and uses keychain secrets", async () => {
    const dir = await makeTempDir();
    writeAgents(dir, [
      {
        name: "local-granite-4-1-3b-q8-0-http",
        adapter: "openai-compat-http",
        api_provider: "local",
        roles: ["reviewer"],
        tags: ["curated"],
        quirks: ["keep me"],
        options: {
          baseUrl: "http://old",
          model: "old-model",
          maxTokens: 4096,
          extraBody: { temperature: 0 },
        },
      },
    ]);
    const reloads: string[] = [];

    const result = await runConfigSyncLocal({
      configDir: dir,
      apply: true,
      inventory: (): Promise<LlamactlInventory> =>
        Promise.resolve({
          status: "ok",
          messages: [],
          nodes: [{ name: "mac-mini", endpoint: "https://mac-mini.local:7945", healthy: true }],
          models: [
            {
              id: "granite-4.1-3b-Q8_0.gguf",
              node: { name: "mac-mini", endpoint: "https://mac-mini.local:7945", healthy: true },
            },
          ],
        }),
      reloadConfig: () => {
        reloads.push("reload");
        return Promise.resolve({ ok: true });
      },
    });

    expect(result.exitCode).toBe(0);
    expect(reloads).toEqual(["reload"]);
    const seat = readAgents(dir).agents[0]!;
    expect(seat.roles).toEqual(["reviewer"]);
    expect(seat.tags).toEqual(["curated"]);
    expect(seat.quirks).toEqual(["keep me"]);
    expect(seat.options).toMatchObject({
      baseUrl: "https://mac-mini.local:7945",
      model: "granite-4.1-3b-Q8_0.gguf",
      maxTokens: 4096,
      extraBody: { temperature: 0 },
      apiKeyKeychain: "llamactl/mac-mini",
    });
    expect(JSON.stringify(seat)).not.toContain("ll_agt_");
    expect(seat.provenance).toBeUndefined();
  });

  test("stamps a freshly generated seat's provenance.managed_fields with the original 3-field list", async () => {
    const dir = await makeTempDir();
    writeAgents(dir, [{ name: "manual", adapter: "stdio-acp" }]);

    await runConfigSyncLocal({
      configDir: dir,
      apply: true,
      inventory: (): Promise<LlamactlInventory> =>
        Promise.resolve({
          status: "ok",
          messages: [],
          nodes: [],
          models: [
            {
              id: "fresh-model.gguf",
              node: { name: "mac-mini", endpoint: "https://mac-mini.local:7945", healthy: true },
            },
          ],
        }),
      reloadConfig: (): Promise<unknown> => Promise.resolve({ ok: true }),
    });

    const seat = readAgents(dir).agents.find((agent) => agent.name === "local-fresh-model-http");
    expect(seat?.provenance).toEqual({
      source: "llamactl-sync-local",
      managed_fields: ["options.baseUrl", "options.model", "options.apiKeyKeychain"],
    });
  });

  test("aborts a prune without writing when routing.yaml still references the pruned seat", async () => {
    const dir = await makeTempDir();
    writeAgents(dir, [
      {
        name: "local-vanished-http",
        adapter: "openai-compat-http",
        api_provider: "local",
        options: { baseUrl: "http://old", model: "vanished" },
        provenance: { source: "llamactl-sync-local" },
      },
    ]);
    writeFileSync(
      join(dir, "routing.yaml"),
      YAML.stringify({
        default_roles: {},
        workloads: {
          review_adversarial: {
            eligible_roles: ["reviewer"],
            synthesizer: "local-vanished-http",
          },
        },
      }),
      "utf8",
    );
    const before = readFileSync(join(dir, "agents.yaml"), "utf8");

    const result = await runConfigSyncLocal({
      configDir: dir,
      apply: true,
      inventory: (): Promise<LlamactlInventory> =>
        Promise.resolve({
          status: "ok",
          messages: [],
          nodes: [],
          models: [
            {
              id: "new-model.gguf",
              node: { name: "mac-mini", endpoint: "https://mac-mini.local:7945", healthy: true },
            },
          ],
        }),
      reloadConfig: (): Promise<unknown> => Promise.resolve({ ok: true }),
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr.join("\n")).toContain("local-vanished-http");
    expect(readFileSync(join(dir, "agents.yaml"), "utf8")).toBe(before);
  });

  test("prunes only vanished generator-owned seats and keeps hand-authored seats", async () => {
    const dir = await makeTempDir();
    writeAgents(dir, [
      {
        name: "local-vanished-http",
        adapter: "openai-compat-http",
        api_provider: "local",
        options: { baseUrl: "http://old", model: "vanished" },
        provenance: { source: "llamactl-sync-local" },
      },
      {
        name: "local-hand-authored-http",
        adapter: "openai-compat-http",
        api_provider: "local",
        options: { baseUrl: "http://old", model: "vanished" },
      },
    ]);

    await runConfigSyncLocal({
      configDir: dir,
      apply: true,
      inventory: (): Promise<LlamactlInventory> =>
        Promise.resolve({
          status: "ok",
          messages: [],
          nodes: [],
          models: [
            {
              id: "new-model.gguf",
              node: { name: "mac-mini", endpoint: "https://mac-mini.local:7945", healthy: true },
            },
          ],
        }),
      reloadConfig: (): Promise<unknown> => Promise.resolve({ ok: true }),
    });

    expect(
      readAgents(dir)
        .agents.map((agent) => agent.name)
        .sort(),
    ).toEqual(["local-hand-authored-http", "local-new-model-http"]);
  });

  test("skips models already covered by a hand-authored same-model seat and prunes generator-owned duplicates", async () => {
    const dir = await makeTempDir();
    writeAgents(dir, [
      {
        name: "local-lfm2-5-8b-a1b-moq-http",
        adapter: "openai-compat-http",
        api_provider: "local",
        roles: ["executor", "reviewer"],
        tags: ["curated"],
        description: "Hand-authored local seat",
        quirks: ["manual"],
        options: {
          baseUrl: "http://hand-authored.local",
          model: "LFM2.5-8B-A1B-MoQ/MoQ-4.25.gguf",
        },
      },
      {
        name: "local-lfm2-5-8b-a1b-moq-moq-4-25-http",
        adapter: "openai-compat-http",
        api_provider: "local",
        options: {
          baseUrl: "http://generated.local",
          model: "LFM2.5-8B-A1B-MoQ/MoQ-4.25.gguf",
        },
        provenance: { source: "llamactl-sync-local" },
      },
    ]);

    await runConfigSyncLocal({
      configDir: dir,
      apply: true,
      inventory: (): Promise<LlamactlInventory> =>
        Promise.resolve({
          status: "ok",
          messages: [],
          nodes: [{ name: "llm-node", endpoint: "https://llm-node.local:7945", healthy: true }],
          models: [
            {
              id: "LFM2.5-8B-A1B-MoQ/MoQ-4.25.gguf",
              node: { name: "llm-node", endpoint: "https://llm-node.local:7945", healthy: true },
            },
            {
              id: "new-model.gguf",
              node: { name: "llm-node", endpoint: "https://llm-node.local:7945", healthy: true },
            },
          ],
        }),
      reloadConfig: (): Promise<unknown> => Promise.resolve({ ok: true }),
    });

    const agents = readAgents(dir).agents;
    expect(agents.map((agent) => agent.name).sort()).toEqual([
      "local-lfm2-5-8b-a1b-moq-http",
      "local-new-model-http",
    ]);
    const handAuthored = agents.find((agent) => agent.name === "local-lfm2-5-8b-a1b-moq-http");
    expect(handAuthored?.roles).toEqual(["executor", "reviewer"]);
    expect(handAuthored?.tags).toEqual(["curated"]);
    expect(handAuthored?.description).toBe("Hand-authored local seat");
    expect(handAuthored?.quirks).toEqual(["manual"]);
    expect(handAuthored?.options.baseUrl).toBe("http://hand-authored.local");
    expect(handAuthored?.provenance).toBeUndefined();
  });

  test("apply is idempotent", async () => {
    const dir = await makeTempDir();
    writeAgents(dir, [{ name: "manual", adapter: "stdio-acp" }]);
    const opts = {
      configDir: dir,
      apply: true,
      inventory: (): Promise<LlamactlInventory> =>
        Promise.resolve({
          status: "ok" as const,
          messages: [],
          nodes: [],
          models: [
            {
              id: "new-model.gguf",
              node: { name: "mac-mini", endpoint: "https://mac-mini.local:7945", healthy: true },
            },
          ],
        }),
      reloadConfig: (): Promise<unknown> => Promise.resolve({ ok: true }),
    };

    await runConfigSyncLocal(opts);
    const once = readFileSync(join(dir, "agents.yaml"), "utf8");
    await runConfigSyncLocal(opts);

    expect(readFileSync(join(dir, "agents.yaml"), "utf8")).toBe(once);
  });

  test("empty inventory exits cleanly without modifying agents.yaml", async () => {
    const dir = await makeTempDir();
    writeAgents(dir, [{ name: "manual", adapter: "stdio-acp" }]);
    const before = readFileSync(join(dir, "agents.yaml"), "utf8");

    const result = await runConfigSyncLocal({
      configDir: dir,
      apply: true,
      inventory: (): Promise<LlamactlInventory> =>
        Promise.resolve({
          status: "unavailable",
          messages: ["llamactl unavailable"],
          nodes: [],
          models: [],
        }),
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.join("\n")).toContain("llamactl unavailable");
    expect(readFileSync(join(dir, "agents.yaml"), "utf8")).toBe(before);
  });

  test("flags a suspiciously empty inventory when nodes are configured but zero models were found", async () => {
    const dir = await makeTempDir();
    writeAgents(dir, [{ name: "manual", adapter: "stdio-acp" }]);
    const before = readFileSync(join(dir, "agents.yaml"), "utf8");

    const result = await runConfigSyncLocal({
      configDir: dir,
      apply: true,
      inventory: (): Promise<LlamactlInventory> =>
        Promise.resolve({
          status: "unavailable",
          messages: [],
          nodes: [{ name: "mac-mini", endpoint: "https://mac-mini.local:7945", healthy: true }],
          models: [],
        }),
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.join("\n")).toContain("configured node");
    expect(readFileSync(join(dir, "agents.yaml"), "utf8")).toBe(before);
  });

  test("partial inventory skips prunes but still applies upserts", async () => {
    const dir = await makeTempDir();
    writeAgents(dir, [
      {
        name: "local-vanished-http",
        adapter: "openai-compat-http",
        api_provider: "local",
        options: { baseUrl: "http://old", model: "vanished" },
        provenance: { source: "llamactl-sync-local" },
      },
    ]);

    const result = await runConfigSyncLocal({
      configDir: dir,
      apply: true,
      inventory: (): Promise<LlamactlInventory> =>
        Promise.resolve({
          status: "partial",
          messages: ["served models unavailable: node-b timed out"],
          nodes: [{ name: "mac-mini", endpoint: "https://mac-mini.local:7945", healthy: true }],
          models: [
            {
              id: "new-model.gguf",
              node: { name: "mac-mini", endpoint: "https://mac-mini.local:7945", healthy: true },
            },
          ],
        }),
      reloadConfig: () => Promise.resolve({ ok: true }),
    });

    expect(result.exitCode).toBe(0);
    expect(
      readAgents(dir)
        .agents.map((agent) => agent.name)
        .sort(),
    ).toEqual(["local-new-model-http", "local-vanished-http"]);
    expect(result.stdout.join("\n")).toContain("skipping prune");
  });

  test("aborts without writing when schema validation fails", async () => {
    const dir = await makeTempDir();
    writeAgents(dir, [{ name: "manual", adapter: "stdio-acp" }]);
    const before = readFileSync(join(dir, "agents.yaml"), "utf8");

    const result = await runConfigSyncLocal({
      configDir: dir,
      apply: true,
      inventory: (): Promise<LlamactlInventory> =>
        Promise.resolve({
          status: "ok",
          messages: [],
          nodes: [],
          models: [
            {
              id: "new-model.gguf",
              node: { name: "mac-mini", endpoint: "https://mac-mini.local:7945", healthy: true },
            },
          ],
        }),
      validateAgentsConfig: () => {
        throw new Error("schema fail");
      },
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr.join("\n")).toContain("schema fail");
    expect(readFileSync(join(dir, "agents.yaml"), "utf8")).toBe(before);
  });

  test("does not pull llamactl into config-load path", () => {
    const loadSource = readFileSync(join(repoRoot, "packages/config/src/files/load.ts"), "utf8");
    expect(loadSource).not.toContain("llamactl");
    expect(loadSource).not.toContain("sync-local");
  });

  test("cli subcommand resolves deployed split dir from PENUMBRA_CONFIG_DIR", async () => {
    const dir = await makeTempDir();
    writeAgents(dir, [{ name: "manual", adapter: "stdio-acp" }]);

    const proc = Bun.spawn(
      ["bun", join(repoRoot, "packages/cli/bin/penumbra.ts"), "config", "sync-local"],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          PENUMBRA_CONFIG_DIR: dir,
          PENUMBRA_LLAMACTL_PROXY_BASE_URL: "http://127.0.0.1:9",
          DEV_STORAGE: join(dir, "missing-dev-storage"),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const stdout = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;

    expect(exitCode).toBe(0);
    expect(stdout).toContain("no local models discovered");
    expect(existsSync(join(dir, "agents.yaml"))).toBe(true);
  });

  test("experimental model gets a roleless pinned-only seat", async () => {
    const dir = await makeTempDir();
    writeAgents(dir, [{ name: "manual", adapter: "stdio-acp" }]);
    const node = { name: "z13", endpoint: "https://z13.local:7945", healthy: true };
    const experimentalModel = { id: "glm-5.3-flash.gguf", experimental: true, node };

    const result = await runConfigSyncLocal({
      configDir: dir,
      apply: true,
      inventory: (): Promise<LlamactlInventory> =>
        Promise.resolve({
          status: "ok",
          messages: [],
          nodes: [node],
          models: [experimentalModel],
        }),
      reloadConfig: (): Promise<unknown> => Promise.resolve({ ok: true }),
    });

    expect(result.exitCode).toBe(0);
    const seat = readAgents(dir).agents.find((agent) => agent.name === "local-glm-5-3-flash-http");
    if (!seat) throw new Error("generated seat was missing");
    expect(seat.roles).toEqual([]);
    expect(seat.auto_approve_to).toEqual([]);
    const tags = seat.tags ?? [];
    expect(tags).toContain("local");
    expect(tags).toContain("experimental");
    expect(tags).toContain("pinned-only");
    expect(seat.quirks?.some((quirk) => quirk.toLowerCase().includes("experimental"))).toBe(true);
    expect(seat.options.model).toBe("glm-5.3-flash.gguf");
  });

  test("experimental coder model gets no executor/reviewer roles", async () => {
    const dir = await makeTempDir();
    writeAgents(dir, [{ name: "manual", adapter: "stdio-acp" }]);
    const node = { name: "z13", endpoint: "https://z13.local:7945", healthy: true };
    const experimentalModel = {
      id: "deepseek-v4.1-flash-coder.gguf",
      experimental: true,
      node,
    };

    const result = await runConfigSyncLocal({
      configDir: dir,
      apply: true,
      inventory: (): Promise<LlamactlInventory> =>
        Promise.resolve({
          status: "ok",
          messages: [],
          nodes: [node],
          models: [experimentalModel],
        }),
      reloadConfig: (): Promise<unknown> => Promise.resolve({ ok: true }),
    });

    expect(result.exitCode).toBe(0);
    const seat = readAgents(dir).agents.find(
      (agent) => agent.name === "local-deepseek-v4-1-flash-coder-http",
    );
    if (!seat) throw new Error("generated seat was missing");
    expect(seat.roles).toEqual([]);
  });

  test("experimental qualification strips hand-tuned roles from an existing seat", async () => {
    const dir = await makeTempDir();
    writeAgents(dir, [
      {
        name: "local-glm-5-3-flash-http",
        adapter: "openai-compat-http",
        api_provider: "local",
        roles: ["executor", "reviewer"],
        tags: ["curated"],
        quirks: ["keep me"],
        provenance: {
          source: "llamactl-sync-local",
          managed_fields: ["options.baseUrl", "options.model", "options.apiKeyKeychain"],
        },
        options: { baseUrl: "http://old", model: "glm-5.3-flash.gguf", maxTokens: 4096 },
      },
    ]);
    const node = { name: "z13", endpoint: "https://z13.local:7945", healthy: true };
    const experimentalModel = { id: "glm-5.3-flash.gguf", experimental: true, node };

    const result = await runConfigSyncLocal({
      configDir: dir,
      apply: true,
      inventory: (): Promise<LlamactlInventory> =>
        Promise.resolve({
          status: "ok",
          messages: [],
          nodes: [node],
          models: [experimentalModel],
        }),
      reloadConfig: (): Promise<unknown> => Promise.resolve({ ok: true }),
    });

    expect(result.exitCode).toBe(0);
    const seat = readAgents(dir).agents.find((agent) => agent.name === "local-glm-5-3-flash-http");
    if (!seat) throw new Error("generated seat was missing");
    expect(seat.roles).toEqual([]);
    const tags = seat.tags ?? [];
    expect(tags).toContain("curated");
    expect(tags).toContain("pinned-only");
    expect(tags).toContain("experimental");
    expect(seat.quirks).toEqual(["keep me"]);
    expect(seat.options.maxTokens).toBe(4096);
  });

  test("a model promoted out of experimental regains default roles and loses pinned-only", async () => {
    const dir = await makeTempDir();
    writeAgents(dir, [
      {
        name: "local-glm-5-3-flash-http",
        adapter: "openai-compat-http",
        api_provider: "local",
        roles: [],
        tags: ["local", "experimental", "pinned-only", "curated"],
        provenance: {
          source: "llamactl-sync-local",
          managed_fields: ["options.baseUrl", "options.model", "options.apiKeyKeychain"],
        },
        options: { baseUrl: "http://old", model: "glm-5.3-flash.gguf" },
      },
    ]);
    const node = { name: "z13", endpoint: "https://z13.local:7945", healthy: true };

    const result = await runConfigSyncLocal({
      configDir: dir,
      apply: true,
      inventory: (): Promise<LlamactlInventory> =>
        Promise.resolve({
          status: "ok",
          messages: [],
          nodes: [node],
          models: [{ id: "glm-5.3-flash.gguf", node }],
        }),
      reloadConfig: (): Promise<unknown> => Promise.resolve({ ok: true }),
    });

    expect(result.exitCode).toBe(0);
    const seat = readAgents(dir).agents.find((agent) => agent.name === "local-glm-5-3-flash-http");
    if (!seat) throw new Error("generated seat was missing");
    expect(seat.roles).toEqual(["executor"]);
    expect(seat.tags).toEqual(["local", "curated"]);
  });

  test("experimental embedding model gets a roleless seat with embedding tags", async () => {
    const dir = await makeTempDir();
    writeAgents(dir, [{ name: "manual", adapter: "stdio-acp" }]);
    const node = { name: "z13", endpoint: "https://z13.local:7945", healthy: true };
    const experimentalModel = { id: "bge-embed.gguf", experimental: true, node };

    const result = await runConfigSyncLocal({
      configDir: dir,
      apply: true,
      inventory: (): Promise<LlamactlInventory> =>
        Promise.resolve({
          status: "ok",
          messages: [],
          nodes: [node],
          models: [experimentalModel],
        }),
      reloadConfig: (): Promise<unknown> => Promise.resolve({ ok: true }),
    });

    expect(result.exitCode).toBe(0);
    const seat = readAgents(dir).agents.find((agent) => agent.name === "local-bge-embed-http");
    if (!seat) throw new Error("generated seat was missing");
    expect(seat.roles).toEqual([]);
    expect(seat.tags).toEqual(["local", "embedding", "experimental", "pinned-only"]);
  });

  test("a hand-pinned seat without the experimental marker keeps its pin and stays roleless", async () => {
    const dir = await makeTempDir();
    writeAgents(dir, [
      {
        name: "local-glm-5-3-flash-http",
        adapter: "openai-compat-http",
        api_provider: "local",
        roles: [],
        tags: ["pinned-only"],
        provenance: {
          source: "llamactl-sync-local",
          managed_fields: ["options.baseUrl", "options.model", "options.apiKeyKeychain"],
        },
        options: { baseUrl: "http://old", model: "glm-5.3-flash.gguf" },
      },
    ]);
    const node = { name: "z13", endpoint: "https://z13.local:7945", healthy: true };

    const result = await runConfigSyncLocal({
      configDir: dir,
      apply: true,
      inventory: (): Promise<LlamactlInventory> =>
        Promise.resolve({
          status: "ok",
          messages: [],
          nodes: [node],
          models: [{ id: "glm-5.3-flash.gguf", node }],
        }),
      reloadConfig: (): Promise<unknown> => Promise.resolve({ ok: true }),
    });

    expect(result.exitCode).toBe(0);
    const seat = readAgents(dir).agents.find((agent) => agent.name === "local-glm-5-3-flash-http");
    if (!seat) throw new Error("generated seat was missing");
    expect(seat.tags).toEqual(["pinned-only"]);
    expect(seat.roles).toEqual([]);
  });

  test("dry run reports experimental qualification for generated seats", async () => {
    const dir = await makeTempDir();
    writeAgents(dir, [{ name: "manual", adapter: "stdio-acp" }]);
    const node = { name: "z13", endpoint: "https://z13.local:7945", healthy: true };
    const experimentalModel = { id: "glm-5.3-flash.gguf", experimental: true, node };

    const result = await runConfigSyncLocal({
      configDir: dir,
      dryRun: true,
      inventory: (): Promise<LlamactlInventory> =>
        Promise.resolve({
          status: "ok",
          messages: [],
          nodes: [node],
          models: [experimentalModel],
        }),
    });

    const output = result.stdout.join("\n").toLowerCase();
    expect(output).toContain("would upsert local-glm-5-3-flash-http");
    expect(output).toContain("experimental");
  });

  test("logical variants share a backend capacity group and suppress the duplicate bare default alias", async () => {
    const dir = await makeTempDir();
    writeAgents(dir, [{ name: "manual", adapter: "stdio-acp" }]);

    const result = await runConfigSyncLocal({
      configDir: dir,
      apply: true,
      inventory: (): Promise<LlamactlInventory> => Promise.resolve(logicalInventoryFixture()),
      reloadConfig: (): Promise<unknown> => Promise.resolve({ ok: true }),
    });

    expect(result.exitCode).toBe(0);
    const agents = readAgents(dir).agents;
    const capacityGroup = { id: "llamactl:deploy/z13/qwen4-35b-a3b", max_in_flight: 6 };
    const high = requireSeat(agents, "local-models-qwen4-35b-a3b-high-http");
    expect(high.options.model).toBe("qwen4-35b-a3b@high");
    expect(high.roles).toEqual(["executor"]);
    expect(high.capacity_group).toEqual(capacityGroup);
    expect(high.tags).toContain("runtime:gufo");
    expect(high.tags).not.toContain("pinned-only");

    for (const effort of ["off", "low", "xhigh"]) {
      const seat = requireSeat(agents, `local-models-qwen4-35b-a3b-${effort}-http`);
      expect(seat.options.model).toBe(`qwen4-35b-a3b@${effort}`);
      expect(seat.roles).toEqual([]);
      expect(seat.capacity_group).toEqual(capacityGroup);
      expect(seat.tags).toContain("local");
      expect(seat.tags).toContain("pinned-only");
      expect(seat.tags).toContain(`effort:${effort}`);
      expect(seat.tags).toContain("runtime:gufo");
    }

    const physical = requireSeat(agents, "local-models-qwen4-35b-a3b-http");
    expect(physical.options.model).toBe("models/qwen4-35b-a3b");
    expect(physical.roles).toEqual([]);
    expect(physical.capacity_group).toEqual(capacityGroup);
    expect(physical.tags).toContain("pinned-only");
    expect(agents.some((agent) => agent.name === "local-qwen4-35b-a3b-http")).toBe(false);
    expect(agents.filter((agent) => agent.roles.length > 0).map((agent) => agent.name)).toEqual([
      "local-models-qwen4-35b-a3b-high-http",
    ]);
  });

  test("logical duplicate-id fixture resolves the bare alias as the default effort marker", async () => {
    const dir = await makeTempDir();
    writeAgents(dir, [{ name: "manual", adapter: "stdio-acp" }]);
    const inventory = logicalInventoryFixture();

    const result = await runConfigSyncLocal({
      configDir: dir,
      apply: true,
      inventory: (): Promise<LlamactlInventory> => Promise.resolve(inventory),
      reloadConfig: (): Promise<unknown> => Promise.resolve({ ok: true }),
    });

    expect(result.exitCode).toBe(0);
    const agents = readAgents(dir).agents;
    const highSeats = agents.filter((agent) => agent.options.model === "qwen4-35b-a3b@high");
    expect(highSeats).toHaveLength(1);
    expect(highSeats[0]?.name).toBe("local-models-qwen4-35b-a3b-high-http");
    expect(highSeats[0]?.roles).toEqual(["executor"]);
    expect(agents.some((agent) => agent.options.model === "qwen4-35b-a3b")).toBe(false);
  });

  test("logical re-sync is idempotent, preserves hand-edited pinned roles, and leaves physical-only models unchanged", async () => {
    const dir = await makeTempDir();
    writeAgents(dir, [{ name: "manual", adapter: "stdio-acp" }]);
    const opts = {
      configDir: dir,
      apply: true,
      inventory: (): Promise<LlamactlInventory> =>
        Promise.resolve(logicalInventoryFixture({ physicalOnly: true })),
      reloadConfig: (): Promise<unknown> => Promise.resolve({ ok: true }),
    };

    await runConfigSyncLocal(opts);
    const once = readFileSync(join(dir, "agents.yaml"), "utf8");
    await runConfigSyncLocal(opts);
    expect(readFileSync(join(dir, "agents.yaml"), "utf8")).toBe(once);

    const parsed = YAML.parse(once) as {
      agents: {
        name: string;
        roles?: string[];
        capacity_group?: { id: string; max_in_flight: number };
      }[];
    };
    const xhigh = parsed.agents.find(
      (agent) => agent.name === "local-models-qwen4-35b-a3b-xhigh-http",
    );
    if (!xhigh) throw new Error("missing xhigh seat");
    xhigh.roles = ["reviewer"];
    xhigh.capacity_group = { id: "hand-edited", max_in_flight: 1 };
    writeFileSync(join(dir, "agents.yaml"), YAML.stringify(parsed), "utf8");

    await runConfigSyncLocal(opts);
    const agents = readAgents(dir).agents;
    const resyncedXhigh = requireSeat(agents, "local-models-qwen4-35b-a3b-xhigh-http");
    expect(resyncedXhigh.roles).toEqual(["reviewer"]);
    expect(resyncedXhigh.capacity_group).toEqual({
      id: "llamactl:deploy/z13/qwen4-35b-a3b",
      max_in_flight: 6,
    });
    const physicalOnly = requireSeat(agents, "local-granite-4-1-3b-q8-0-http");
    expect(physicalOnly.options.model).toBe("granite-4.1-3b-Q8_0.gguf");
    expect(physicalOnly.roles).toEqual(["executor"]);
    expect(physicalOnly.capacity_group).toBeUndefined();
  });

  test("logical variants without advertised caps are roleless pinned-only seats without capacity groups", async () => {
    const dir = await makeTempDir();
    writeAgents(dir, [{ name: "manual", adapter: "stdio-acp" }]);

    const result = await runConfigSyncLocal({
      configDir: dir,
      apply: true,
      inventory: (): Promise<LlamactlInventory> =>
        Promise.resolve(logicalInventoryFixture({ caps: false })),
      reloadConfig: (): Promise<unknown> => Promise.resolve({ ok: true }),
    });

    expect(result.exitCode).toBe(0);
    const agents = readAgents(dir).agents;
    for (const effort of ["off", "low", "high", "xhigh"]) {
      const seat = requireSeat(agents, `local-models-qwen4-35b-a3b-${effort}-http`);
      expect(seat.roles).toEqual([]);
      expect(seat.capacity_group).toBeUndefined();
      expect(seat.tags).toContain("pinned-only");
    }
    const physical = requireSeat(agents, "local-models-qwen4-35b-a3b-http");
    expect(physical.roles).toEqual([]);
    expect(physical.capacity_group).toBeUndefined();
    expect(physical.tags).toContain("pinned-only");
  });
});
