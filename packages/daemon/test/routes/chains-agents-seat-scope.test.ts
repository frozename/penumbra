import type { Services } from "@penumbra/core";

import { ChainAgentsResponseSchema } from "@penumbra/api-contract";
import { expect, test } from "bun:test";

import { chainsListAgentsRoute } from "@src/routes/chains.js";

type ChainAgentsConfig = NonNullable<Services["agentchatConfig"]>;
type SeatScopeFields = {
  name: string;
  project_scope?: unknown;
  text_only?: unknown;
  tool_allowlist_empty?: unknown;
};

function servicesWith(registry: string[], config: ChainAgentsConfig): Services {
  return { agentRegistry: registry, agentchatConfig: config } as unknown as Services;
}

async function listed(services: Services): Promise<SeatScopeFields[]> {
  const res = chainsListAgentsRoute(new Request("http://x/chains/agents"), services);
  expect(res.status).toBe(200);
  const body: unknown = await res.json();
  expect(ChainAgentsResponseSchema.safeParse(body).success).toBe(true);
  return (body as { agents: SeatScopeFields[] }).agents.map((row) => ({
    name: row.name,
    ...("project_scope" in row ? { project_scope: row.project_scope } : {}),
    ...("text_only" in row ? { text_only: row.text_only } : {}),
    ...("tool_allowlist_empty" in row ? { tool_allowlist_empty: row.tool_allowlist_empty } : {}),
  }));
}

test("GET /chains/agents reports each configured seat's project scope, text-only flag and empty tool allowlist", async () => {
  const services = servicesWith(
    [
      "ask-seat",
      "scoped-seat",
      "empty-scope-seat",
      "tool-seat",
      "empty-tools-seat",
      "registry-only",
    ],
    {
      agents: [
        { name: "ask-seat", roles: [], adapter: "openai-compat-http" },
        {
          name: "scoped-seat",
          roles: [],
          adapter: "openai-compat-http",
          allowed_project_ids: ["proj-a"],
        },
        { name: "empty-scope-seat", roles: [], adapter: "stdio-acp", allowed_project_ids: [] },
        {
          name: "tool-seat",
          roles: [],
          adapter: "stdio-acp",
          options: { allowed_tools: ["fs.read_text_file"] },
        },
        {
          name: "empty-tools-seat",
          roles: [],
          adapter: "claude-cli",
          options: { allowed_tools: [] },
        },
      ],
    },
  );
  expect(await listed(services)).toEqual([
    { name: "ask-seat", project_scope: "ambient", text_only: true, tool_allowlist_empty: true },
    { name: "scoped-seat", project_scope: "scoped", text_only: true, tool_allowlist_empty: true },
    {
      name: "empty-scope-seat",
      project_scope: "scoped",
      text_only: false,
      tool_allowlist_empty: true,
    },
    { name: "tool-seat", project_scope: "ambient", text_only: false, tool_allowlist_empty: false },
    {
      name: "empty-tools-seat",
      project_scope: "ambient",
      text_only: false,
      tool_allowlist_empty: true,
    },
    { name: "registry-only" },
  ]);
});

test("GET /chains/agents never exposes the project ids, adapter or tool names behind the flags", async () => {
  const services = servicesWith(["scoped-tool-seat"], {
    agents: [
      {
        name: "scoped-tool-seat",
        roles: [],
        adapter: "stdio-acp",
        allowed_project_ids: ["secret-project"],
        options: { allowed_tools: ["secret-tool"] },
      },
    ],
  });
  const res = chainsListAgentsRoute(new Request("http://x/chains/agents"), services);
  const text = await res.text();
  expect(text).not.toContain("secret-project");
  expect(text).not.toContain("secret-tool");
  expect(text).not.toContain("stdio-acp");
  expect(text).not.toContain("allowed_project_ids");
  expect(text).not.toContain("allowed_tools");
});
