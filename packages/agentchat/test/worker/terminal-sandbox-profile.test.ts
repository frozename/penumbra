import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { createTerminalSandboxProfile } from "@src/worker/terminal-sandbox.js";

let fixtureRoot: string;

beforeAll(async () => {
  fixtureRoot = await mkdtemp(join(tmpdir(), "terminal-sb-profile-"));
});

afterAll(async () => {
  await rm(fixtureRoot, { recursive: true, force: true });
});

describe("createTerminalSandboxProfile", () => {
  test("read_confined renders a deny-default profile whose paths are only parameters", async () => {
    const worktreeRoot = join(fixtureRoot, "worktree-read");
    const toolchainBin = join(fixtureRoot, "toolchain", "bin");
    await mkdir(worktreeRoot, { recursive: true });
    await mkdir(toolchainBin, { recursive: true });

    const spec = await createTerminalSandboxProfile({
      mode: "read_confined",
      worktreeRoot,
      terminalPath: `${toolchainBin}:/usr/bin:/bin`,
      tmpDir: fixtureRoot,
    });
    try {
      expect(spec.profile).toContain("(version 1)");
      expect(spec.profile).toContain("(deny default)");
      expect(spec.profile).toContain("(deny network*)");
      expect(spec.profile).toContain("(allow process-exec)");
      expect(spec.profile).toContain("(allow process-fork)");
      expect(spec.profile).toContain("(allow process-info* (target same-sandbox))");
      expect(spec.profile).toContain("(allow signal (target same-sandbox))");
      expect(spec.profile).toContain("(allow sysctl-read)");
      expect(spec.profile).toContain("(allow file-map-executable)");
      expect(spec.profile).toContain("(allow file-read-metadata)");
      expect(spec.profile).toContain('(subpath (param "WORKTREE"))');
      expect(spec.profile).toContain('(subpath (param "SEAT_TMP"))');
      expect(spec.profile).toContain('(subpath (param "TOOLCHAIN_ROOT_0"))');
      expect(spec.profile).not.toMatch(/"\/[^"]*"/);

      const realWorktree = await realpath(worktreeRoot);
      const realToolchainBin = await realpath(toolchainBin);
      expect(spec.params.WORKTREE).toBe(realWorktree);
      expect(spec.params.SEAT_TMP).toBeDefined();
      expect(spec.params.TOOLCHAIN_ROOT_0).toBe(dirname(realToolchainBin));
      expect(spec.envOverride.TMPDIR).toBe(spec.params.SEAT_TMP);
      expect(spec.localOnly).toBe(true);
    } finally {
      await spec.cleanup();
    }
  });

  test("write_confined keeps an allow-default profile and no per-command tmpdir", async () => {
    const worktreeRoot = join(fixtureRoot, "worktree-write");
    await mkdir(worktreeRoot, { recursive: true });

    const spec = await createTerminalSandboxProfile({
      mode: "write_confined",
      worktreeRoot,
      terminalPath: "/usr/bin:/bin",
      tmpDir: fixtureRoot,
    });

    expect(spec.profile).toContain("(allow default)");
    expect(spec.profile).toContain("require-not");
    expect(spec.profile).toContain('(subpath (param "WORKTREE"))');
    expect(spec.profile).not.toContain("network*");
    expect(spec.profile).not.toMatch(/"\/[^"]*"/);
    expect(spec.params.WORKTREE).toBe(await realpath(worktreeRoot));
    expect(spec.params.SEAT_TMP).toBeUndefined();
    expect(spec.envOverride.TMPDIR).toBeUndefined();
    expect(spec.localOnly).toBe(false);
  });

  test("toolchain derivation never widens a bin directory to all of the home directory", async () => {
    const worktreeRoot = join(fixtureRoot, "worktree-home-guard");
    const homeDir = join(fixtureRoot, "fake-home");
    const homeBin = join(homeDir, "bin");
    const bunBin = join(homeDir, ".bun", "bin");
    await mkdir(worktreeRoot, { recursive: true });
    await mkdir(homeBin, { recursive: true });
    await mkdir(bunBin, { recursive: true });

    const spec = await createTerminalSandboxProfile({
      mode: "read_confined",
      worktreeRoot,
      terminalPath: `${homeBin}:${bunBin}:/usr/bin`,
      homeDir,
      tmpDir: fixtureRoot,
    });
    try {
      const toolchainParams = Object.entries(spec.params)
        .filter(([key]) => key.startsWith("TOOLCHAIN_ROOT_"))
        .map(([, value]) => value);
      expect(toolchainParams).toEqual([await realpath(homeBin), dirname(await realpath(bunBin))]);
      expect(toolchainParams).not.toContain(await realpath(homeDir));
    } finally {
      await spec.cleanup();
    }
  });

  test("permission deny roots are parameters appended to the selected terminal profile", async () => {
    const worktreeRoot = join(fixtureRoot, "worktree-profiled");
    const denyRoot = join(fixtureRoot, "caller-root");
    await mkdir(worktreeRoot, { recursive: true });
    await mkdir(denyRoot, { recursive: true });

    const spec = await createTerminalSandboxProfile({
      mode: "write_confined",
      worktreeRoot,
      terminalPath: "/usr/bin:/bin",
      permissionDenyRoots: [denyRoot],
      tmpDir: fixtureRoot,
    });

    expect(spec.profile).toContain('(deny file-write* (subpath (param "DENY_ROOT_0")))');
    expect(spec.params.DENY_ROOT_0).toBe(await realpath(denyRoot));
    expect(spec.profile).not.toContain(await realpath(denyRoot));
  });
});
