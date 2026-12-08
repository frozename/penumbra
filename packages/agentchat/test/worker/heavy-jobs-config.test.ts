import { AgentsConfigSchema } from "@penumbra/config";
import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { loadConfigPathOrDir } from "@src/config/load.js";
import { AgentChatConfigSchema } from "@src/config/types.js";

import { createTempDirTracker } from "../helpers/temp-dirs.js";

const tmp = createTempDirTracker();
afterEach(() => {
  tmp.cleanup();
});

const baseAgents = [{ name: "a", adapter: "stdio-acp" }];

describe("heavy_jobs config schema parity", () => {
  test.each([
    ["absent", {}, true],
    ["empty", { heavy_jobs: {} }, true],
    ["disabled", { heavy_jobs: { remote: { enabled: false } } }, true],
    [
      "enabled with command",
      { heavy_jobs: { remote: { enabled: true, command: ["runner"] } } },
      true,
    ],
    ["enabled without command", { heavy_jobs: { remote: { enabled: true } } }, false],
    [
      "testhost backend with command",
      {
        heavy_jobs: {
          remote: { enabled: true, backend: "testhost", command: ["runner"] },
        },
      },
      true,
    ],
    [
      "llamactl backend with sandbox_command",
      {
        heavy_jobs: {
          remote: { enabled: true, backend: "llamactl", sandbox_command: ["sandbox-run"] },
        },
      },
      true,
    ],
    [
      "llamactl backend without sandbox_command",
      { heavy_jobs: { remote: { enabled: true, backend: "llamactl" } } },
      false,
    ],
    [
      "shadow backend with both commands",
      {
        heavy_jobs: {
          remote: {
            enabled: true,
            backend: "shadow",
            command: ["runner"],
            sandbox_command: ["sandbox-run"],
          },
        },
      },
      true,
    ],
    ["unknown backend", { heavy_jobs: { remote: { enabled: false, backend: "cell" } } }, false],
    ["unknown heavy_jobs key", { heavy_jobs: { surprise: true } }, false],
    ["unknown remote key", { heavy_jobs: { remote: { enabled: false, surprise: true } } }, false],
    [
      "negative deadline",
      { heavy_jobs: { remote: { enabled: false, deadline_slack_s: -1 } } },
      false,
    ],
    [
      "too-large deadline",
      { heavy_jobs: { remote: { enabled: false, deadline_slack_s: 3601 } } },
      false,
    ],
  ])("%s parses the same in worker and daemon schemas", (_name, extra, expected) => {
    const input = { agents: baseAgents, ...extra };
    const worker = AgentChatConfigSchema.safeParse(input);
    const daemon = AgentsConfigSchema.safeParse(input);
    expect(worker.success).toBe(expected);
    expect(daemon.success).toBe(expected);
  });
});

describe("heavy_jobs split config loading", () => {
  test("loadConfigPathOrDir exposes heavy_jobs.remote from agents.yaml", () => {
    const dir = tmp.make("penumbra-testhost-config-");
    writeFileSync(
      join(dir, "agents.yaml"),
      `agents:\n  - name: a\n    adapter: stdio-acp\nheavy_jobs:\n  remote:\n    enabled: true\n    command: ["/usr/bin/python3", "-I", "/opt/testhost-run"]\n    terminals: false\n    reconciler: true\n    deadline_slack_s: 30\n`,
    );
    writeFileSync(join(dir, "routing.yaml"), "default_roles: {}\n");
    writeFileSync(join(dir, "quotas.yaml"), "providers: []\n");

    const config = loadConfigPathOrDir(dir);
    expect(config.heavy_jobs?.remote).toMatchObject({
      enabled: true,
      command: ["/usr/bin/python3", "-I", "/opt/testhost-run"],
      terminals: false,
      reconciler: true,
      deadline_slack_s: 30,
    });
  });
});

test("kills mutation allowing shadow without either authoritative or comparison command", () => {
  for (const remote of [
    { enabled: true, backend: "shadow", command: ["runner"] },
    { enabled: true, backend: "shadow", sandbox_command: ["sandbox"] },
  ]) {
    expect(
      AgentsConfigSchema.safeParse({ agents: baseAgents, heavy_jobs: { remote } }).success,
    ).toBe(false);
  }
});
