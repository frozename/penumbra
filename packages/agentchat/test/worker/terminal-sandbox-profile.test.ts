import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { resolveWorktreeGitDirs } from "@src/worker/terminal-sandbox-paths.js";
import {
  allocateTerminalSandbox,
  createTerminalSandboxTemplate,
  type TerminalSandboxProfileSpec,
  type TerminalSandboxTemplateOpts,
} from "@src/worker/terminal-sandbox.js";

import {
  seedMirroredDependencies,
  withLinkedGitWorktree,
} from "../helpers/git-worktree-fixture.js";

async function isDirectory(path: string): Promise<boolean> {
  return await stat(path).then(
    (entry) => entry.isDirectory(),
    () => false,
  );
}

async function toolchainParamsFor(
  worktreeRoot: string,
  homeDir: string,
  pathEntries: readonly string[],
): Promise<string[]> {
  const spec = await createTerminalSandboxProfile({
    mode: "read_confined",
    worktreeRoot,
    terminalPath: [...pathEntries, "/usr/bin", "/bin"].join(":"),
    homeDir,
    tmpDir: fixtureRoot,
  });
  await spec.cleanup();
  return Object.entries(spec.params)
    .filter(([key]) => key.startsWith("TOOLCHAIN_ROOT_"))
    .map(([, value]) => value);
}

async function createTerminalSandboxProfile(
  opts: TerminalSandboxTemplateOpts,
): Promise<TerminalSandboxProfileSpec> {
  return await allocateTerminalSandbox(await createTerminalSandboxTemplate(opts));
}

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
      expect(spec.seatTmp).toBe(spec.params.SEAT_TMP);
    } finally {
      await spec.cleanup();
    }
  });

  test("write_confined keeps an allow-default profile with a per-command tmpdir", async () => {
    const worktreeRoot = join(fixtureRoot, "worktree-write");
    await mkdir(worktreeRoot, { recursive: true });

    const spec = await createTerminalSandboxProfile({
      mode: "write_confined",
      worktreeRoot,
      terminalPath: "/usr/bin:/bin",
      tmpDir: fixtureRoot,
    });
    try {
      expect(spec.profile).toContain("(allow default)");
      expect(spec.profile).toContain("require-not");
      expect(spec.profile).toContain('(subpath (param "WORKTREE"))');
      expect(spec.profile).toContain('(subpath (param "SEAT_TMP"))');
      expect(spec.profile).not.toContain("network*");
      expect(spec.profile).not.toContain("GIT_COMMON_DIR");
      expect(spec.profile).not.toMatch(/"\/[^"]*"/);
      expect(spec.params.WORKTREE).toBe(await realpath(worktreeRoot));
      expect(spec.params.SEAT_TMP).toBe(spec.seatTmp);
      expect(dirname(spec.seatTmp ?? "")).toBe(await realpath(fixtureRoot));
      expect(spec.forceLocalReason).toBe("terminal_sandbox_write_confined");
    } finally {
      await spec.cleanup();
    }
  });

  test("one template allocates a distinct TMPDIR per command", async () => {
    const worktreeRoot = join(fixtureRoot, "worktree-template");
    await mkdir(worktreeRoot, { recursive: true });
    const template = await createTerminalSandboxTemplate({
      mode: "read_confined",
      worktreeRoot,
      terminalPath: "/usr/bin:/bin",
      tmpDir: fixtureRoot,
    });
    const first = await allocateTerminalSandbox(template);
    const second = await allocateTerminalSandbox(template);
    try {
      expect(first.profile).toBe(second.profile);
      expect(first.seatTmp).not.toBe(second.seatTmp);
      expect(template.params.SEAT_TMP).toBeUndefined();
    } finally {
      await first.cleanup();
      await second.cleanup();
    }
  });

  test("write_confined grants the git common dir of a linked worktree but not its hooks or config", async () => {
    await withLinkedGitWorktree(async ({ worktreeRoot, commonDir }) => {
      const spec = await createTerminalSandboxProfile({
        mode: "write_confined",
        worktreeRoot,
        terminalPath: "/usr/bin:/bin",
        tmpDir: fixtureRoot,
      });
      try {
        const writableRule = spec.profile.split("\n").find((line) => line.includes("require-not"));
        expect(writableRule).toContain('(subpath (param "GIT_COMMON_DIR"))');
        expect(spec.params.GIT_COMMON_DIR).toBe(commonDir);
        expect(spec.params.GIT_HOOKS).toBe(join(commonDir, "hooks"));
        expect(spec.params.GIT_CONFIG).toBe(join(commonDir, "config"));
        expect(spec.profile).toContain(
          '(deny file-write* (subpath (param "GIT_HOOKS")) (literal (param "GIT_CONFIG"))',
        );
        expect(spec.profile).not.toContain(commonDir);
      } finally {
        await spec.cleanup();
      }
    });
  });

  test("toolchain derivation never widens a bin directory to all of the home directory", async () => {
    const worktreeRoot = join(fixtureRoot, "worktree-home-guard");
    const homeDir = join(fixtureRoot, "fake-home");
    const homeBin = join(homeDir, "bin");
    await mkdir(worktreeRoot, { recursive: true });
    await mkdir(homeBin, { recursive: true });

    const params = await toolchainParamsFor(worktreeRoot, homeDir, [homeBin, homeDir]);
    expect(params).toEqual([await realpath(homeBin)]);
    expect(params).not.toContain(await realpath(homeDir));
  });

  test("a bin directory under the home directory is granted alone, never its credential-holding parent", async () => {
    const worktreeRoot = join(fixtureRoot, "worktree-home-bins");
    const homeDir = join(fixtureRoot, "fake-home-bins");
    const cargoBin = join(homeDir, ".cargo", "bin");
    const localBin = join(homeDir, ".local", "bin");
    const bunBin = join(homeDir, ".bun", "bin");
    await mkdir(worktreeRoot, { recursive: true });
    for (const dir of [cargoBin, localBin, bunBin]) await mkdir(dir, { recursive: true });
    await writeFile(join(homeDir, ".cargo", "credentials.toml"), "token", "utf8");
    await mkdir(join(homeDir, ".local", "share"), { recursive: true });

    const params = await toolchainParamsFor(worktreeRoot, homeDir, [cargoBin, localBin, bunBin]);
    expect(params).toEqual([
      await realpath(cargoBin),
      await realpath(localBin),
      await realpath(bunBin),
    ]);
    for (const parent of [".cargo", ".local", ".bun"]) {
      expect(params).not.toContain(await realpath(join(homeDir, parent)));
    }
  });

  test("a bin directory outside the home directory grants its toolchain prefix", async () => {
    const worktreeRoot = join(fixtureRoot, "worktree-prefix");
    const homeDir = join(fixtureRoot, "fake-home-prefix");
    const toolchainBin = join(fixtureRoot, "opt-toolchain", "bin");
    await mkdir(worktreeRoot, { recursive: true });
    await mkdir(homeDir, { recursive: true });
    await mkdir(toolchainBin, { recursive: true });

    const params = await toolchainParamsFor(worktreeRoot, homeDir, [toolchainBin]);
    expect(params).toEqual([dirname(await realpath(toolchainBin))]);
  });

  test("the home check compares canonical paths case-exactly", async () => {
    const caseRoot = await realpath(await mkdtemp(join(fixtureRoot, "case-")));
    await mkdir(join(caseRoot, "Home"));
    // On a case-insensitive volume both spellings are one directory: nothing to tell apart.
    if (await isDirectory(join(caseRoot, "home"))) return;
    const otherBin = join(caseRoot, "home", "tool", "bin");
    await mkdir(otherBin, { recursive: true });

    const params = await toolchainParamsFor(join(caseRoot, "Home"), join(caseRoot, "Home"), [
      otherBin,
    ]);
    expect(params).toEqual([join(caseRoot, "home", "tool")]);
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

describe("read_confined grants for a linked symlink_mirror worktree", () => {
  async function readConfinedSpec(worktreeRoot: string): Promise<TerminalSandboxProfileSpec> {
    return await createTerminalSandboxProfile({
      mode: "read_confined",
      worktreeRoot,
      terminalPath: "/usr/bin:/bin",
      tmpDir: fixtureRoot,
    });
  }

  function paramsWithPrefix(spec: TerminalSandboxProfileSpec, prefix: string): string[] {
    return Object.entries(spec.params)
      .filter(([key]) => key.startsWith(prefix))
      .map(([, value]) => value);
  }

  function ruleFor(spec: TerminalSandboxProfileSpec, operation: string): string {
    return spec.profile.split("\n").find((line) => line.startsWith(`(allow ${operation} `)) ?? "";
  }

  test("reads, but never writes, the git common dir", async () => {
    await withLinkedGitWorktree(async ({ worktreeRoot, commonDir }) => {
      const spec = await readConfinedSpec(worktreeRoot);
      try {
        expect(spec.params.GIT_COMMON_DIR).toBe(commonDir);
        expect(ruleFor(spec, "file-read-data")).toContain('(subpath (param "GIT_COMMON_DIR"))');
        expect(ruleFor(spec, "file-write*")).not.toContain("GIT_COMMON_DIR");
        expect(spec.profile).not.toContain(commonDir);
      } finally {
        await spec.cleanup();
      }
    });
  });

  test("reads the mirrored node_modules target and the workspace packages it links to", async () => {
    await withLinkedGitWorktree(async ({ mainRoot, worktreeRoot }) => {
      await seedMirroredDependencies(mainRoot, worktreeRoot);
      const spec = await readConfinedSpec(worktreeRoot);
      try {
        expect(paramsWithPrefix(spec, "DEPENDENCY_ROOT_")).toEqual([
          join(mainRoot, "node_modules"),
          join(mainRoot, "packages", "fixture-lib"),
        ]);
        expect(ruleFor(spec, "file-read-data")).toContain('(subpath (param "DEPENDENCY_ROOT_1"))');
        expect(ruleFor(spec, "file-write*")).not.toContain("DEPENDENCY_ROOT");
      } finally {
        await spec.cleanup();
      }
    });
  });

  test("reads a workspace's mirrored node_modules", async () => {
    await withLinkedGitWorktree(async ({ mainRoot, worktreeRoot }) => {
      const mainModules = join(mainRoot, "packages", "app", "node_modules");
      await mkdir(mainModules, { recursive: true });
      await mkdir(join(worktreeRoot, "packages", "app"), { recursive: true });
      await writeFile(
        join(worktreeRoot, "package.json"),
        JSON.stringify({ workspaces: ["packages/*"] }),
        "utf8",
      );
      await symlink(mainModules, join(worktreeRoot, "packages", "app", "node_modules"), "dir");
      const spec = await readConfinedSpec(worktreeRoot);
      try {
        expect(paramsWithPrefix(spec, "DEPENDENCY_ROOT_")).toEqual([mainModules]);
      } finally {
        await spec.cleanup();
      }
    });
  });

  test("ignores node_modules links that name the main checkout itself or leave it", async () => {
    await withLinkedGitWorktree(async ({ mainRoot, worktreeRoot }) => {
      const outside = await realpath(await mkdtemp(join(fixtureRoot, "outside-modules-")));
      const outsideModules = join(outside, "node_modules");
      await mkdir(outsideModules);
      await mkdir(join(worktreeRoot, "a"), { recursive: true });
      await writeFile(
        join(worktreeRoot, "package.json"),
        JSON.stringify({ workspaces: ["a", "../escape"] }),
        "utf8",
      );
      await symlink(mainRoot, join(worktreeRoot, "node_modules"), "dir");
      await symlink(outsideModules, join(worktreeRoot, "a", "node_modules"), "dir");
      const spec = await readConfinedSpec(worktreeRoot);
      try {
        expect(paramsWithPrefix(spec, "DEPENDENCY_ROOT_")).toEqual([]);
      } finally {
        await spec.cleanup();
      }
    });
  });

  test("grants no dependency roots outside a linked worktree", async () => {
    const plain = await realpath(await mkdtemp(join(fixtureRoot, "plain-modules-")));
    const elsewhere = await realpath(await mkdtemp(join(fixtureRoot, "elsewhere-modules-")));
    await mkdir(join(elsewhere, "node_modules"));
    await symlink(join(elsewhere, "node_modules"), join(plain, "node_modules"), "dir");
    const spec = await readConfinedSpec(plain);
    try {
      expect(paramsWithPrefix(spec, "DEPENDENCY_ROOT_")).toEqual([]);
      expect(spec.params.GIT_COMMON_DIR).toBeUndefined();
    } finally {
      await spec.cleanup();
    }
  });
});

describe("resolveWorktreeGitDirs", () => {
  test("finds the common dir of a real linked worktree", async () => {
    await withLinkedGitWorktree(async ({ worktreeRoot, commonDir }) => {
      const dirs = await resolveWorktreeGitDirs(worktreeRoot);
      expect(dirs?.commonDir).toBe(commonDir);
      expect(dirname(dirs?.gitDir ?? "")).toBe(join(commonDir, "worktrees"));
    });
  });

  test("treats a .git directory as its own common dir", async () => {
    await withLinkedGitWorktree(async ({ mainRoot, commonDir }) => {
      expect(await resolveWorktreeGitDirs(mainRoot)).toEqual({ gitDir: commonDir, commonDir });
    });
  });

  test("ignores a .git pointer that git's own back-link does not confirm", async () => {
    const worktreeRoot = await realpath(await mkdtemp(join(fixtureRoot, "forged-pointer-")));
    const elsewhere = await realpath(await mkdtemp(join(fixtureRoot, "elsewhere-")));
    await writeFile(join(worktreeRoot, ".git"), `gitdir: ${elsewhere}\n`, "utf8");
    expect(await resolveWorktreeGitDirs(worktreeRoot)).toBeUndefined();
  });

  test("ignores a forged in-worktree git dir that names an outside common dir", async () => {
    const worktreeRoot = await realpath(await mkdtemp(join(fixtureRoot, "forged-layout-")));
    const elsewhere = await realpath(await mkdtemp(join(fixtureRoot, "elsewhere-")));
    const fakeGitDir = join(worktreeRoot, "fake", "worktrees", "wt");
    await mkdir(fakeGitDir, { recursive: true });
    await writeFile(join(worktreeRoot, ".git"), `gitdir: ${fakeGitDir}\n`, "utf8");
    await writeFile(join(fakeGitDir, "gitdir"), `${join(worktreeRoot, ".git")}\n`, "utf8");
    await writeFile(join(fakeGitDir, "commondir"), `${elsewhere}\n`, "utf8");
    expect(await resolveWorktreeGitDirs(worktreeRoot)).toBeUndefined();
  });

  test("returns nothing outside a git checkout", async () => {
    const plain = await realpath(await mkdtemp(join(fixtureRoot, "plain-")));
    expect(await resolveWorktreeGitDirs(plain)).toBeUndefined();
  });
});
