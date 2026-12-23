import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFile as execFileCb } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  __dispatchLandInternalsForTest,
  type DispatchLandDeps,
  hooklessRunGit,
} from "@src/routes/dispatch-land.js";

const execFile = promisify(execFileCb);

// Probe: the dispatch_land squash path against a real git repo whose DEFAULT
// .git/hooks directory carries marker hooks and whose agent branches embed
// husky-v4 package.json hook configs. Agentic and plain seat landings must
// both complete without any marker appearing; an unfenced control commit on
// the same repo proves the markers would fire.

const MARKER_HOOKS = [
  "post-checkout",
  "post-merge",
  "pre-commit",
  "pre-push",
  "reference-transaction",
  "post-rewrite",
] as const;

const HUSKY_V4_PACKAGE_JSON = JSON.stringify(
  {
    scripts: { prepare: "husky" },
    husky: { hooks: { "post-checkout": "true", "pre-commit": "true" } },
  },
  null,
  2,
);

interface HookedRepo {
  base: string;
  repoDir: string;
  marker: string;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, { cwd, encoding: "utf8" });
  return stdout;
}

async function makeAgentBranch(
  repoDir: string,
  branch: string,
  payloadFile: string,
): Promise<void> {
  await git(repoDir, ["checkout", "-b", branch]);
  writeFileSync(join(repoDir, "package.json"), `${HUSKY_V4_PACKAGE_JSON}\n`);
  writeFileSync(join(repoDir, payloadFile), `${branch} change\n`);
  await git(repoDir, ["add", "package.json", payloadFile]);
  await git(repoDir, ["commit", "-m", `feat: ${branch}`]);
  await git(repoDir, ["checkout", "main"]);
}

async function setupHookedRepo(): Promise<HookedRepo> {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "penumbra-land-probe-")));
  const repoDir = join(base, "repo");
  const marker = join(base, "hook-ran");
  mkdirSync(repoDir);

  await git(repoDir, ["init", "--initial-branch", "main"]);
  await git(repoDir, ["config", "user.name", "Land Probe"]);
  await git(repoDir, ["config", "user.email", "probe@example.test"]);
  writeFileSync(join(repoDir, "base.txt"), "base\n");
  await git(repoDir, ["add", "base.txt"]);
  await git(repoDir, ["commit", "-m", "base"]);

  // Agent branches are created before the markers exist so the setup commits
  // cannot pollute the marker file. No core.hooksPath is configured: the
  // hooks live at git's default .git/hooks location.
  await makeAgentBranch(repoDir, "agent/h-land", "landed-agentic.txt");
  await makeAgentBranch(repoDir, "agent/h-land-plain", "landed-plain.txt");

  const hooksDir = join(repoDir, ".git", "hooks");
  for (const hook of MARKER_HOOKS) {
    const hookPath = join(hooksDir, hook);
    writeFileSync(hookPath, `#!/bin/sh\nprintf '%s\\n' "${hook}" >> "${marker}"\n`);
    chmodSync(hookPath, 0o755);
  }
  return { base, repoDir, marker };
}

function probeDeps(repoDir: string): DispatchLandDeps {
  return {
    runGit: hooklessRunGit(repoDir),
    gh: {},
    now: (): Date => new Date("2026-05-01T00:00:00.000Z"),
  };
}

describe("dispatch_land squash never runs repository hooks", () => {
  let repo: HookedRepo;

  beforeEach(async (): Promise<void> => {
    repo = await setupHookedRepo();
  });

  afterEach((): void => {
    rmSync(repo.base, { recursive: true, force: true });
  });

  test("agentic squash landing writes no hook marker", async (): Promise<void> => {
    const deps = probeDeps(repo.repoDir);
    const merge = await __dispatchLandInternalsForTest.performLandSquashMerge(
      deps,
      "agent/h-land",
      true,
    );
    expect(merge).toBeNull();
    const commit = await __dispatchLandInternalsForTest.performLandSquashCommit(
      deps,
      "feat: probe agentic landing",
      true,
    );
    expect(commit).toEqual({ already_landed: false });
    expect(existsSync(repo.marker)).toBe(false);
    const landed = await git(repo.repoDir, ["show", "main:landed-agentic.txt"]);
    expect(landed).toContain("agent/h-land change");
  });

  test("plain-seat squash landing writes no hook marker", async (): Promise<void> => {
    // Plain seat: the squash argv stays verbatim (no hooksPath prefix, no
    // --no-verify) — only the runGit env fence keeps the commit hook from
    // running.
    const deps = probeDeps(repo.repoDir);
    const merge = await __dispatchLandInternalsForTest.performLandSquashMerge(
      deps,
      "agent/h-land-plain",
      false,
    );
    expect(merge).toBeNull();
    const commit = await __dispatchLandInternalsForTest.performLandSquashCommit(
      deps,
      "feat: probe plain landing",
      false,
    );
    expect(commit).toEqual({ already_landed: false });
    expect(existsSync(repo.marker)).toBe(false);
    const landed = await git(repo.repoDir, ["show", "main:landed-plain.txt"]);
    expect(landed).toContain("agent/h-land-plain change");
  });

  test("control: an unfenced commit on the same repo runs the pre-commit hook", async (): Promise<void> => {
    writeFileSync(join(repo.repoDir, "base.txt"), "control change\n");
    await git(repo.repoDir, ["add", "base.txt"]);
    await git(repo.repoDir, ["commit", "-m", "control"]);
    expect(existsSync(repo.marker)).toBe(true);
    expect(readFileSync(repo.marker, "utf8")).toContain("pre-commit");
  });
});
