import { describe, expect, test } from "bun:test";
import { execFile as execFileCb } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { collectLiveProcessCwds, gitStatusIsDirty } from "@src/commands/worktree-gc.js";

const execFileAsync = promisify(execFileCb);

// Prepends a directory holding fake executables to PATH for the duration of
// fn, then always restores the original PATH.
async function withShimmedBinDir<T>(
  files: Record<string, string>,
  fn: () => Promise<T>,
): Promise<T> {
  const originalPath = process.env.PATH;
  const shimDir = mkdtempSync(join(tmpdir(), "penumbra-gc-r5-shim-"));
  for (const [name, body] of Object.entries(files)) {
    const target = join(shimDir, name);
    writeFileSync(target, body);
    chmodSync(target, 0o755);
  }
  process.env.PATH = `${shimDir}:${originalPath ?? ""}`;
  try {
    return await fn();
  } finally {
    process.env.PATH = originalPath;
    rmSync(shimDir, { recursive: true, force: true });
  }
}

const HANGING_LSOF = "#!/bin/sh\nsleep 30\n";

describe("D2: the live-cwd lsof scan is bounded and fails closed", () => {
  test("collectLiveProcessCwds rejects when lsof hangs past the timeout", async () => {
    await withShimmedBinDir({ lsof: HANGING_LSOF }, async () => {
      let caught: unknown;
      try {
        await collectLiveProcessCwds(300);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeDefined();
      // execFile reports a timeout as a killed child with no exit code.
      expect((caught as { killed?: boolean }).killed).toBe(true);
      expect((caught as { code?: number | null }).code).toBeNull();
    });
  });
});

async function git(dir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", dir, ...args], { encoding: "utf8" });
  return stdout.trim();
}

async function initGitRepo(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "test@example.com"]);
  await git(dir, ["config", "user.name", "test"]);
  writeFileSync(join(dir, "README.md"), "# test\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "init"]);
}

// A shim git that appends every invocation's argv to a log file, then exits
// clean, so the probe's exact call shape can be inspected.
function argvLoggingGit(logPath: string): string {
  return `#!/bin/sh\nprintf '%s\\n' "$*" >> "${logPath}"\nexit 0\n`;
}

describe("D3: the dirty probe splits tracked/untracked from ignored output", () => {
  test("no single status call combines --untracked-files=all with --ignored", async () => {
    const repo = join(tmpdir(), `penumbra-gc-r5-repo-${randomUUID()}`);
    await initGitRepo(repo);
    const logPath = join(tmpdir(), `penumbra-gc-r5-argv-${randomUUID()}.log`);
    try {
      await withShimmedBinDir({ git: argvLoggingGit(logPath) }, async () => {
        expect(await gitStatusIsDirty(repo)).toBe(false);
      });
      const invocations = readFileSync(logPath, "utf8")
        .split("\n")
        .filter((line) => line.length > 0);
      const statusCalls = invocations.filter((line) => line.includes("status"));
      const allUntracked = statusCalls.filter((line) => line.includes("--untracked-files=all"));
      const ignoredCalls = statusCalls.filter((line) => line.includes("--ignored"));
      // (a) tracked+untracked, (b) ignored entries at directory level.
      expect(allUntracked).toHaveLength(1);
      expect(ignoredCalls).toHaveLength(1);
      expect(allUntracked[0]).not.toContain("--ignored");
      expect(ignoredCalls[0]).toContain("--ignored=traditional");
      expect(ignoredCalls[0]).toContain("--untracked-files=normal");
      expect(allUntracked[0]).toContain("status.showUntrackedFiles=all");
      expect(allUntracked[0]).toContain("--ignore-submodules=none");
      // The hidden-index-bit check is unchanged.
      expect(invocations.some((line) => line.includes("ls-files") && line.includes("-v"))).toBe(
        true,
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(logPath, { force: true });
    }
  });

  test("a clean worktree with a large ignored tree is still not dirty", async () => {
    const repo = join(tmpdir(), `penumbra-gc-r5-big-${randomUUID()}`);
    await initGitRepo(repo);
    try {
      writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
      await git(repo, ["add", ".gitignore"]);
      await git(repo, ["commit", "-m", "ignore node_modules"]);
      const nmDir = join(repo, "node_modules", "pkg");
      mkdirSync(nmDir, { recursive: true });
      for (let i = 0; i < 2000; i += 1) {
        writeFileSync(join(nmDir, `file-${String(i)}.js`), `module.exports = ${String(i)};\n`);
      }
      expect(await gitStatusIsDirty(repo)).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a tracked edit next to a large ignored tree is still dirty", async () => {
    const repo = join(tmpdir(), `penumbra-gc-r5-bigdirty-${randomUUID()}`);
    await initGitRepo(repo);
    try {
      writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
      await git(repo, ["add", ".gitignore"]);
      await git(repo, ["commit", "-m", "ignore node_modules"]);
      const nmDir = join(repo, "node_modules", "pkg");
      mkdirSync(nmDir, { recursive: true });
      for (let i = 0; i < 2000; i += 1) {
        writeFileSync(join(nmDir, `file-${String(i)}.js`), `module.exports = ${String(i)};\n`);
      }
      writeFileSync(join(repo, "README.md"), "# changed\n");
      expect(await gitStatusIsDirty(repo)).toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
