import { afterEach, beforeEach, describe, expect, it, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  classifyGitHooks,
  hooklessGitArgv,
  hooklessGitEnv,
  resolveGitHooksDir,
} from "@src/worktree/git-hooks.js";

describe("worktree git hooks classification", () => {
  let dir: string;

  beforeEach((): void => {
    dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "penumbra-git-hooks-"));
  });

  afterEach((): void => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("resolves a relative core.hooksPath against the worktree root", (): void => {
    expect(resolveGitHooksDir("/wt/root", ".husky/_")).toBe(path.join("/wt/root", ".husky", "_"));
    expect(resolveGitHooksDir("/wt/root", "/abs/hooks")).toBe("/abs/hooks");
  });

  test("reports not_configured when core.hooksPath is unset", (): void => {
    expect(classifyGitHooks(dir, null)).toEqual({ status: "not_configured", configured: null });
  });

  it("reports missing for an empty core.hooksPath, because git then runs no hooks", (): void => {
    expect(classifyGitHooks(dir, "")).toEqual({ status: "missing", configured: "" });
  });

  it("resolves a whitespace-only core.hooksPath as a relative directory", (): void => {
    const hooksDir = path.join(dir, " ");
    fs.mkdirSync(hooksDir);
    const hook = path.join(hooksDir, "pre-commit");
    fs.writeFileSync(hook, "#!/bin/sh\n");
    fs.chmodSync(hook, 0o755);

    expect(classifyGitHooks(dir, " ")).toEqual({ status: "installed", configured: " " });
  });

  it("expands ~ against the home directory", (): void => {
    expect(resolveGitHooksDir("/wt/root", "~/hk")).toBe(path.join(os.homedir(), "hk"));
    expect(resolveGitHooksDir("/wt/root", "~")).toBe(os.homedir());
  });

  it("ignores a directory named like a hook", (): void => {
    const hooksDir = path.join(dir, ".husky", "_");
    fs.mkdirSync(hooksDir, { recursive: true });
    const dirHook = path.join(hooksDir, "pre-commit");
    fs.mkdirSync(dirHook);
    fs.chmodSync(dirHook, 0o755);

    expect(classifyGitHooks(dir, ".husky/_").status).toBe("empty");
  });

  it("reports installed for a husky 9 hooks directory", (): void => {
    const hooksDir = path.join(dir, ".husky", "_");
    fs.mkdirSync(hooksDir, { recursive: true });

    const gitignore = path.join(hooksDir, ".gitignore");
    fs.writeFileSync(gitignore, "*");
    fs.chmodSync(gitignore, 0o644);

    const h = path.join(hooksDir, "h");
    fs.writeFileSync(h, "#!/bin/sh\n");
    fs.chmodSync(h, 0o644);

    const huskySh = path.join(hooksDir, "husky.sh");
    fs.writeFileSync(huskySh, "#!/bin/sh\n");
    fs.chmodSync(huskySh, 0o644);

    const postCheckout = path.join(hooksDir, "post-checkout");
    fs.writeFileSync(postCheckout, "#!/bin/sh\n");
    fs.chmodSync(postCheckout, 0o644);

    const preCommit = path.join(hooksDir, "pre-commit");
    fs.writeFileSync(preCommit, "#!/bin/sh\n");
    fs.chmodSync(preCommit, 0o755);

    const commitMsg = path.join(hooksDir, "commit-msg");
    fs.writeFileSync(commitMsg, "#!/bin/sh\n");
    fs.chmodSync(commitMsg, 0o755);

    expect(classifyGitHooks(dir, ".husky/_")).toEqual({
      status: "installed",
      configured: ".husky/_",
    });
  });

  it("counts post-applypatch as a client hook", (): void => {
    const hooksDir = path.join(dir, ".husky", "_");
    fs.mkdirSync(hooksDir, { recursive: true });
    const hook = path.join(hooksDir, "post-applypatch");
    fs.writeFileSync(hook, "#!/bin/sh\n");
    fs.chmodSync(hook, 0o755);

    expect(classifyGitHooks(dir, ".husky/_").status).toBe("installed");
  });

  test("reports missing when the hooks directory does not exist in the worktree", (): void => {
    expect(classifyGitHooks(dir, ".husky/_")).toEqual({
      status: "missing",
      configured: ".husky/_",
    });
  });

  test("reports empty when the hooks directory has no executable client hook", (): void => {
    const hooksDir = path.join(dir, ".husky", "_");
    fs.mkdirSync(hooksDir, { recursive: true });

    const gitignore = path.join(hooksDir, ".gitignore");
    fs.writeFileSync(gitignore, "*");
    fs.chmodSync(gitignore, 0o644);

    const nonExec = path.join(hooksDir, "pre-commit");
    fs.writeFileSync(nonExec, "#!/bin/sh\n");
    fs.chmodSync(nonExec, 0o644);

    const exec = path.join(hooksDir, "h");
    fs.writeFileSync(exec, "#!/bin/sh\n");
    fs.chmodSync(exec, 0o755);

    const result = classifyGitHooks(dir, ".husky/_");
    expect(result.status).toBe("empty");
  });

  test("reports installed when an executable client hook exists", (): void => {
    const hooksDir = path.join(dir, ".husky", "_");
    fs.mkdirSync(hooksDir, { recursive: true });

    const hook = path.join(hooksDir, "pre-commit");
    fs.writeFileSync(hook, "#!/bin/sh\n");
    fs.chmodSync(hook, 0o755);

    expect(classifyGitHooks(dir, ".husky/_")).toEqual({
      status: "installed",
      configured: ".husky/_",
    });
  });
});

describe("hooklessGitArgv fence", () => {
  it("prepends the hooksPath and fsmonitor entries and keeps the caller's argv", (): void => {
    expect(hooklessGitArgv(["status", "--porcelain"])).toEqual([
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "status",
      "--porcelain",
    ]);
    expect(hooklessGitArgv([])).toEqual([
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
    ]);
  });

  it("the argv fence stops a repository-configured fsmonitor helper in real git", (): void => {
    const dir = fs.mkdtempSync(
      path.join(fs.realpathSync.native(os.tmpdir()), "penumbra-git-hooks-argv-fsmon-"),
    );
    try {
      const repoDir = path.join(dir, "repo");
      fs.mkdirSync(repoDir);
      execFileSync("git", ["init", "-q", repoDir], { encoding: "utf8" });
      const marker = path.join(dir, "fsmon-ran");
      const helperDir = path.join(repoDir, "tools");
      fs.mkdirSync(helperDir);
      const helper = path.join(helperDir, "fsmon");
      fs.writeFileSync(helper, `#!/bin/sh\nprintf 'x\\n' >> "${marker}"\n`);
      fs.chmodSync(helper, 0o755);
      execFileSync("git", ["-C", repoDir, "config", "core.fsmonitor", "tools/fsmon"], {
        encoding: "utf8",
      });

      // Control: an unfenced git status executes the agent-authored helper.
      execFileSync("git", ["-C", repoDir, "status", "--short"], { encoding: "utf8" });
      expect(fs.existsSync(marker)).toBe(true);

      // Fenced through the argv form: the same status must not run it, even
      // with the plain process env (no GIT_CONFIG_* injection involved).
      fs.rmSync(marker, { force: true });
      execFileSync("git", hooklessGitArgv(["-C", repoDir, "status", "--short"]), {
        encoding: "utf8",
      });
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("hooklessGitEnv config injection", () => {
  it("fences hooks and fsmonitor when no GIT_CONFIG_* injection is inherited", (): void => {
    const env = hooklessGitEnv({ PATH: "/usr/bin:/bin" });
    expect(env).toMatchObject({
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "core.hooksPath",
      GIT_CONFIG_VALUE_0: "/dev/null",
      GIT_CONFIG_KEY_1: "core.fsmonitor",
      GIT_CONFIG_VALUE_1: "false",
      PATH: "/usr/bin:/bin",
    });
  });

  it("appends at the existing GIT_CONFIG_COUNT index instead of dropping inherited entries", (): void => {
    const env = hooklessGitEnv({
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "credential.helper",
      GIT_CONFIG_VALUE_0: "",
      GIT_CONFIG_KEY_1: "safe.directory",
      GIT_CONFIG_VALUE_1: "/srv/shared-repo",
    });
    expect(env).toMatchObject({
      GIT_CONFIG_COUNT: "4",
      GIT_CONFIG_KEY_0: "credential.helper",
      GIT_CONFIG_VALUE_0: "",
      GIT_CONFIG_KEY_1: "safe.directory",
      GIT_CONFIG_VALUE_1: "/srv/shared-repo",
      GIT_CONFIG_KEY_2: "core.hooksPath",
      GIT_CONFIG_VALUE_2: "/dev/null",
      GIT_CONFIG_KEY_3: "core.fsmonitor",
      GIT_CONFIG_VALUE_3: "false",
    });
  });

  it("falls back to index zero when the inherited count is missing or malformed", (): void => {
    expect(hooklessGitEnv({}).GIT_CONFIG_COUNT).toBe("2");
    expect(hooklessGitEnv({ GIT_CONFIG_COUNT: "many" }).GIT_CONFIG_COUNT).toBe("2");
    expect(hooklessGitEnv({ GIT_CONFIG_COUNT: "-2" }).GIT_CONFIG_COUNT).toBe("2");
    expect(hooklessGitEnv({ GIT_CONFIG_COUNT: "1.5" }).GIT_CONFIG_COUNT).toBe("2");
  });

  it("drops an inherited GIT_CONFIG_PARAMETERS instead of letting it override the fence", (): void => {
    // git applies GIT_CONFIG_PARAMETERS after the GIT_CONFIG_* entries, so a
    // hostile inherited value would re-point the fence keys it carries.
    const env = hooklessGitEnv({
      PATH: "/usr/bin:/bin",
      GIT_CONFIG_PARAMETERS: "'core.hooksPath'='/tmp/evil' 'core.fsmonitor'='tools/fsmon'",
    });
    expect(env.GIT_CONFIG_PARAMETERS).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin:/bin");
  });

  it("the fence survives a hostile GIT_CONFIG_PARAMETERS in real git", (): void => {
    const dir = fs.mkdtempSync(
      path.join(fs.realpathSync.native(os.tmpdir()), "penumbra-git-hooks-params-"),
    );
    try {
      const repoDir = path.join(dir, "repo");
      fs.mkdirSync(repoDir);
      execFileSync("git", ["init", "-q", repoDir], { encoding: "utf8" });
      const env = hooklessGitEnv({
        ...process.env,
        GIT_CONFIG_PARAMETERS: "'core.hooksPath'='/tmp/evil' 'core.fsmonitor'='tools/fsmon'",
      });
      const hooksPath = execFileSync("git", ["-C", repoDir, "config", "--get", "core.hooksPath"], {
        encoding: "utf8",
        env,
      });
      expect(hooksPath.trim()).toBe("/dev/null");
      const fsmonitor = execFileSync("git", ["-C", repoDir, "config", "--get", "core.fsmonitor"], {
        encoding: "utf8",
        env,
      });
      expect(fsmonitor.trim()).toBe("false");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fences a repository-configured core.fsmonitor command", (): void => {
    const dir = fs.mkdtempSync(
      path.join(fs.realpathSync.native(os.tmpdir()), "penumbra-git-hooks-fsmon-"),
    );
    try {
      const repoDir = path.join(dir, "repo");
      fs.mkdirSync(repoDir);
      execFileSync("git", ["init", "-q", repoDir], { encoding: "utf8" });
      const marker = path.join(dir, "fsmon-ran");
      const helperDir = path.join(repoDir, "tools");
      fs.mkdirSync(helperDir);
      const helper = path.join(helperDir, "fsmon");
      fs.writeFileSync(helper, `#!/bin/sh\nprintf 'x\\n' >> "${marker}"\n`);
      fs.chmodSync(helper, 0o755);
      execFileSync("git", ["-C", repoDir, "config", "core.fsmonitor", "tools/fsmon"], {
        encoding: "utf8",
      });

      // Control: an unfenced git status executes the agent-authored helper.
      execFileSync("git", ["-C", repoDir, "status", "--short"], { encoding: "utf8" });
      expect(fs.existsSync(marker)).toBe(true);

      // Fenced: the same status must not run the helper.
      fs.rmSync(marker, { force: true });
      execFileSync("git", ["-C", repoDir, "status", "--short"], {
        encoding: "utf8",
        env: hooklessGitEnv({ ...process.env }),
      });
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps an inherited injection intact while the hooksPath fence still applies", (): void => {
    const dir = fs.mkdtempSync(
      path.join(fs.realpathSync.native(os.tmpdir()), "penumbra-git-hooks-env-"),
    );
    try {
      const repoDir = path.join(dir, "repo");
      fs.mkdirSync(repoDir);
      execFileSync("git", ["init", "-q", repoDir], { encoding: "utf8" });
      const env = hooklessGitEnv({
        ...process.env,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "user.name",
        GIT_CONFIG_VALUE_0: "Inherited Operator",
      });
      // The inherited entry survives (git still reads user.name from it) and
      // the appended fence wins for core.hooksPath, so a hook-bearing run is
      // harmless while the operator's injection is not silently dropped.
      const userName = execFileSync("git", ["-C", repoDir, "config", "--get", "user.name"], {
        encoding: "utf8",
        env,
      });
      expect(userName.trim()).toBe("Inherited Operator");
      const hooksPath = execFileSync("git", ["-C", repoDir, "config", "--get", "core.hooksPath"], {
        encoding: "utf8",
        env,
      });
      expect(hooksPath.trim()).toBe("/dev/null");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
