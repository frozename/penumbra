import { describe, expect, test } from "bun:test";

import { DEFAULT_SANDBOX_CONFIG, resolveSandboxConfig } from "@src/worker/sandbox-config.js";

describe("resolveSandboxConfig", () => {
  test("all defaults applied when options empty", () => {
    const c = resolveSandboxConfig({});
    expect(c.path).toBe("/usr/bin:/bin");
    expect(c.timeoutMs).toBe(30_000);
    expect(c.outputMaxBytes).toBe(1_048_576);
    expect(c.maxConcurrent).toBe(3);
    expect(c.terminalSandbox).toBeUndefined();
    expect("terminalSandbox" in c).toBe(false);
  });
  test("overrides win", () => {
    const c = resolveSandboxConfig({
      terminal_path: "/usr/bin:/bin:/usr/local/bin",
      terminal_timeout_s: 60,
      terminal_output_max_bytes: 2_097_152,
      terminal_sandbox: "read_confined",
    });
    expect(c.path).toBe("/usr/bin:/bin:/usr/local/bin");
    expect(c.timeoutMs).toBe(60_000);
    expect(c.outputMaxBytes).toBe(2_097_152);
    expect(c.terminalSandbox).toBe("read_confined");
  });
  test("DEFAULT_SANDBOX_CONFIG matches resolveSandboxConfig({})", () => {
    expect(resolveSandboxConfig({})).toEqual(DEFAULT_SANDBOX_CONFIG);
  });
  test("an explicit write_confined is kept distinct from unset", () => {
    expect(resolveSandboxConfig({ terminal_sandbox: "write_confined" }).terminalSandbox).toBe(
      "write_confined",
    );
  });
});
