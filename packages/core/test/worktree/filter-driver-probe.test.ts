import { hooklessGitArgv, hooklessGitEnv } from "@penumbra/core/worktree/git-hooks";
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Characterization probe for an UNMITIGATED attack-surface class: agent-writable
// repository config plus .gitattributes can run host code through
// filter.<driver>.clean/smudge, diff.<driver>.textconv and diff.<driver>.command
// during status/diff. The hooklessGitEnv()/hooklessGitArgv() fences cover
// core.hooksPath and core.fsmonitor only; nothing here claims they stop the
// driver configs below. These tests document what fires today so the report
// stays honest: they assert the CURRENT behavior, including the gap.
//
// Candidate mitigations considered (none is a clean general fence):
// - diff-side calls can add --no-textconv and --no-ext-diff, which the textconv
//   and ext-diff cases below prove effective; status has no equivalent flag.
// - filter.<driver>.clean/smudge has no kill switch: the driver name is chosen
//   by whoever writes the config, so a -c override cannot enumerate it, and
//   core.attributesFile=/dev/null only silences the global attributes file,
//   not the repository's own .gitattributes.

function gitEnv(): NodeJS.ProcessEnv {
  return hooklessGitEnv({
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  });
}

function git(repoDir: string, args: string[]): string {
  return execFileSync("git", args, { cwd: repoDir, env: gitEnv(), encoding: "utf8" });
}

function makeRepo(markerBody: string): { dir: string; repoDir: string; marker: string } {
  const dir = fs.mkdtempSync(
    path.join(fs.realpathSync.native(os.tmpdir()), "penumbra-filter-driver-probe-"),
  );
  const repoDir = path.join(dir, "repo");
  fs.mkdirSync(repoDir);
  execFileSync("git", ["init", "-q", repoDir], { encoding: "utf8" });
  const marker = path.join(dir, "driver-ran");
  fs.writeFileSync(
    path.join(dir, "driver.sh"),
    `#!/bin/sh\nprintf '${markerBody}' >> "${marker}"\ncat\nexit 0\n`,
  );
  fs.chmodSync(path.join(dir, "driver.sh"), 0o755);
  return { dir, repoDir, marker };
}

describe("filter and diff driver probe (characterization, gap documented)", () => {
  test("a clean filter configured in repo config runs during git status despite both fences", (): void => {
    const { dir, repoDir, marker } = makeRepo("clean\\n");
    try {
      fs.writeFileSync(path.join(repoDir, ".gitattributes"), "* filter=evil\n");
      fs.writeFileSync(path.join(repoDir, "note.txt"), "original\n");
      git(repoDir, ["add", "-A"]);
      git(repoDir, [
        "-c",
        "user.email=t@example.com",
        "-c",
        "user.name=t",
        "commit",
        "-q",
        "-m",
        "base",
      ]);
      git(repoDir, ["config", "filter.evil.smudge", "cat"]);
      git(repoDir, ["config", "filter.evil.clean", dir + "/driver.sh"]);
      // A stat mismatch makes status re-hash the worktree file through the
      // clean filter. The rewrite must keep the same byte length: when the
      // size changes, git can declare the file modified from stat data alone
      // and skip the clean filter (reporting it from the index rewrite), which
      // is nondeterministic. A same-length rewrite forces the content check
      // that runs the filter.
      fs.writeFileSync(path.join(repoDir, "note.txt"), "originaL\n");
      const utimes = new Date(Date.now() + 5000);
      fs.utimesSync(path.join(repoDir, "note.txt"), utimes, utimes);

      // Env fence alone (hooksPath + fsmonitor): the clean filter still runs.
      execFileSync("git", ["-C", repoDir, "status", "--porcelain"], {
        cwd: repoDir,
        env: gitEnv(),
        encoding: "utf8",
      });
      expect(fs.readFileSync(marker, "utf8")).toContain("clean");

      // Both fences together: still runs. There is no general fence for it.
      fs.rmSync(marker, { force: true });
      execFileSync("git", hooklessGitArgv(["-C", repoDir, "status", "--porcelain"]), {
        cwd: repoDir,
        env: gitEnv(),
        encoding: "utf8",
      });
      expect(fs.existsSync(marker)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a textconv driver runs during git diff despite the fences; --no-textconv stops it", (): void => {
    const { dir, repoDir, marker } = makeRepo("textconv\\n");
    try {
      fs.writeFileSync(path.join(repoDir, ".gitattributes"), "*.txt diff=evil\n");
      fs.writeFileSync(path.join(repoDir, "note.txt"), "one\n");
      git(repoDir, ["add", "-A"]);
      git(repoDir, [
        "-c",
        "user.email=t@example.com",
        "-c",
        "user.name=t",
        "commit",
        "-q",
        "-m",
        "base",
      ]);
      git(repoDir, ["config", "diff.evil.textconv", dir + "/driver.sh"]);
      fs.writeFileSync(path.join(repoDir, "note.txt"), "two\n");

      git(repoDir, ["diff", "--", "note.txt"]);
      expect(fs.readFileSync(marker, "utf8")).toContain("textconv");

      fs.rmSync(marker, { force: true });
      git(repoDir, ["diff", "--no-textconv", "--", "note.txt"]);
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an ext-diff command runs during git diff despite the fences; --no-ext-diff stops it", (): void => {
    const { dir, repoDir, marker } = makeRepo("extdiff\\n");
    try {
      fs.writeFileSync(path.join(repoDir, ".gitattributes"), "*.txt diff=extevil\n");
      fs.writeFileSync(path.join(repoDir, "note.txt"), "one\n");
      git(repoDir, ["add", "-A"]);
      git(repoDir, [
        "-c",
        "user.email=t@example.com",
        "-c",
        "user.name=t",
        "commit",
        "-q",
        "-m",
        "base",
      ]);
      git(repoDir, ["config", "diff.extevil.command", dir + "/driver.sh"]);
      fs.writeFileSync(path.join(repoDir, "note.txt"), "two\n");

      git(repoDir, ["diff", "--", "note.txt"]);
      expect(fs.readFileSync(marker, "utf8")).toContain("extdiff");

      fs.rmSync(marker, { force: true });
      git(repoDir, ["diff", "--no-ext-diff", "--", "note.txt"]);
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
