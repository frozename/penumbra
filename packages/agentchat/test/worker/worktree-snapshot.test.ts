import { type WorktreeCommandRunner, WorktreeManager } from "@penumbra/core";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFile as execFileCb } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

import { getWorktreeSnapshot } from "@src/worker/worktree-snapshot.js";

const execFile = promisify(execFileCb);

const HANDOFF_ID = "77777777-7777-4777-8777-777777777777";
const OWNER = { name: "Parent Author", email: "parent@example.com" };

const FIXTURE_ENV: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

const fixtureRunner: WorktreeCommandRunner = async (cmd, args, opts) => {
  const res = await execFile(cmd, args, {
    ...opts,
    env: FIXTURE_ENV,
    encoding: opts?.encoding ?? "utf8",
  });
  return { stdout: res.stdout, stderr: res.stderr };
};

async function git(cwd: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<string> {
  const res = await execFile("git", args, {
    cwd,
    env: { ...FIXTURE_ENV, ...extraEnv },
    encoding: "utf8",
  });
  return res.stdout.trim();
}

describe("getWorktreeSnapshot against a WorktreeManager worktree", () => {
  let repoDir: string;
  let rootDir: string;
  let manager: WorktreeManager;

  beforeEach(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-snapshot-repo-"));
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-snapshot-root-"));
    await git(repoDir, ["init", "-b", "main"]);
    await git(repoDir, ["config", "user.name", OWNER.name]);
    await git(repoDir, ["config", "user.email", OWNER.email]);
    await git(repoDir, ["config", "commit.gpgsign", "false"]);
    fs.writeFileSync(path.join(repoDir, "README.md"), "# fixture\n");
    await git(repoDir, ["add", "README.md"]);
    await git(repoDir, ["commit", "-m", "init"]);
    manager = new WorktreeManager({ rootDir, mainRepoDir: repoDir, runner: fixtureRunner });
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  function snapshot(handoffId = HANDOFF_ID): ReturnType<typeof getWorktreeSnapshot> {
    return getWorktreeSnapshot(handoffId, {
      getWorktree: (id) => manager.getWorktree(id),
      env: FIXTURE_ENV,
    });
  }

  it("reports a fresh worktree as unchanged with clean evidence at the recorded base", async () => {
    const baseSha = await git(repoDir, ["rev-parse", "HEAD"]);
    await manager.createWorktree(HANDOFF_ID);

    expect(await snapshot()).toEqual({
      worktreeChanged: false,
      dirty: false,
      committed: false,
      commitIntegrity: {
        base_sha: baseSha,
        head_sha: baseSha,
        base_is_ancestor: true,
        identity: OWNER,
        mismatched_commits: [],
        mismatched_total: 0,
      },
    });
  });

  it("reports a commit on the dispatch branch as committed with clean evidence", async () => {
    const handle = await manager.createWorktree(HANDOFF_ID);
    fs.writeFileSync(path.join(handle.path, "work.txt"), "work\n");
    await git(handle.path, ["add", "work.txt"]);
    await git(handle.path, ["commit", "-m", "work"]);
    const headSha = await git(handle.path, ["rev-parse", `refs/heads/${handle.branchName}`]);

    const result = await snapshot();
    expect(result).toMatchObject({ worktreeChanged: true, dirty: false, committed: true });
    expect(result.commitIntegrity?.head_sha).toBe(headSha);
    expect(result.commitIntegrity?.mismatched_commits).toEqual([]);
  });

  it("reports untracked work and a foreign-identity commit on the dispatch branch", async () => {
    const handle = await manager.createWorktree(HANDOFF_ID);
    await git(handle.path, [
      "commit",
      "--allow-empty",
      "--author=Human Operator <human@example.com>",
      "-m",
      "foreign",
    ]);
    const foreignSha = await git(handle.path, ["rev-parse", "HEAD"]);
    fs.writeFileSync(path.join(handle.path, "untracked.txt"), "scratch\n");

    const result = await snapshot();
    expect(result).toMatchObject({ worktreeChanged: true, dirty: true, committed: true });
    expect(result.commitIntegrity?.mismatched_commits).toEqual([foreignSha]);
    expect(result.commitIntegrity?.mismatched_total).toBe(1);
  });

  it("probes the branch HEAD is attached to after the agent switches branches", async () => {
    const handle = await manager.createWorktree(HANDOFF_ID);
    await git(handle.path, ["checkout", "-q", "-b", "agent/renamed"]);
    await git(handle.path, [
      "commit",
      "--allow-empty",
      "--author=Human Operator <human@example.com>",
      "-m",
      "foreign on renamed",
    ]);
    const foreignSha = await git(handle.path, ["rev-parse", "HEAD"]);

    const result = await snapshot();
    expect(result.commitIntegrity?.head_sha).toBe(foreignSha);
    expect(result.commitIntegrity?.mismatched_commits).toEqual([foreignSha]);
    expect(result.commitIntegrity?.mismatched_total).toBe(1);
    expect(result.committed).toBe(true);
  });

  it("keeps the stored dispatch branch when HEAD is detached", async () => {
    const handle = await manager.createWorktree(HANDOFF_ID);
    fs.writeFileSync(path.join(handle.path, "work.txt"), "work\n");
    await git(handle.path, ["add", "work.txt"]);
    await git(handle.path, ["commit", "-m", "work"]);
    const headSha = await git(handle.path, ["rev-parse", `refs/heads/${handle.branchName}`]);
    await git(handle.path, ["checkout", "-q", "--detach", "HEAD~1"]);

    const result = await snapshot();
    expect(result.commitIntegrity?.head_sha).toBe(headSha);
  });

  it("uses the provisioned base and identity after worktree configuration changes (#237)", async () => {
    const base = await git(repoDir, ["rev-parse", "HEAD"]);
    const { path: cwd } = await manager.createWorktree(HANDOFF_ID);
    await git(cwd, ["config", "--worktree", "user.name", "Other Author"]);
    await git(cwd, ["commit", "--allow-empty", "-m", "different author"]);
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    await git(cwd, ["config", "--worktree", "penumbra.dispatchBase", head]);
    expect((await snapshot()).commitIntegrity).toMatchObject({
      base_sha: base,
      identity: OWNER,
      mismatched_total: 1,
      mismatched_commits: [head],
    });
  });

  it("includes foreign commits shared by a new local side branch (#237)", async () => {
    const { path: cwd } = await manager.createWorktree(HANDOFF_ID);
    await git(cwd, ["commit", "--allow-empty", "-m", "different author"], {
      GIT_AUTHOR_NAME: "Other Author",
    });
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    await git(cwd, ["branch", "extra-local-ref"]);
    expect((await snapshot()).commitIntegrity).toMatchObject({
      identity: OWNER,
      mismatched_total: 1,
      mismatched_commits: [head],
    });
  });

  it("uses Git's normalized spelling of the provisioned identity (#237)", async () => {
    await git(repoDir, ["config", "user.name", OWNER.name + ","]);
    const { path: cwd } = await manager.createWorktree(HANDOFF_ID);
    await git(cwd, ["commit", "--allow-empty", "-m", "normal spelling"]);
    expect((await snapshot()).commitIntegrity).toMatchObject({
      identity: OWNER,
      mismatched_total: 0,
    });
  });

  it("marks evidence without a retained baseline for manual review (#237)", async () => {
    const handle = await manager.createWorktree(HANDOFF_ID);
    const result = await getWorktreeSnapshot(HANDOFF_ID, {
      getWorktree: () => ({ path: handle.path, branchName: handle.branchName }),
      env: FIXTURE_ENV,
    });
    expect(result.commitIntegrity).toMatchObject({
      baseline_unavailable: true,
      mismatched_total: null,
    });
  });

  it("keeps the provisioned identity across caller environment changes", async () => {
    await manager.createWorktree(HANDOFF_ID);

    const result = await getWorktreeSnapshot(HANDOFF_ID, {
      getWorktree: (id) => manager.getWorktree(id),
      env: {
        ...FIXTURE_ENV,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "user.name",
        GIT_CONFIG_VALUE_0: "Env Override",
      },
    });

    expect(result.commitIntegrity?.identity).toEqual(OWNER);
  });

  it("still probes commit integrity when git status and reflog fail", async () => {
    const baseSha = await git(repoDir, ["rev-parse", "HEAD"]);
    await manager.createWorktree(HANDOFF_ID);
    const failingRunner: WorktreeCommandRunner = (cmd, args, opts) => {
      if (args[0] === "status" || args[0] === "reflog") {
        return Promise.reject(new Error("git status or reflog failed"));
      }
      return fixtureRunner(cmd, args, opts);
    };

    const result = await getWorktreeSnapshot(HANDOFF_ID, {
      getWorktree: (id) => manager.getWorktree(id),
      runner: failingRunner,
      env: FIXTURE_ENV,
    });

    expect(result).toEqual({
      worktreeChanged: false,
      dirty: false,
      committed: false,
      commitIntegrity: {
        base_sha: baseSha,
        head_sha: baseSha,
        base_is_ancestor: true,
        identity: OWNER,
        mismatched_commits: [],
        mismatched_total: 0,
      },
    });
  });

  it("returns unknown fields and no evidence for a handoff without a worktree", async () => {
    expect(await snapshot("88888888-8888-4888-8888-888888888888")).toEqual({
      worktreeChanged: null,
      dirty: null,
      committed: null,
    });
  });
});

// The worker bin has no harness of its own; pin its delegation to this module
// the way shutdown.test.ts pins the bin's signal handlers.
describe("agentchat-worker getWorktreeSnapshot wiring", () => {
  it("hands the dispatcher a snapshot bound to the worker's worktree manager", () => {
    const source = fs.readFileSync(
      path.join(import.meta.dir, "../../bin/agentchat-worker.ts"),
      "utf8",
    );
    const wiring =
      /getWorktreeSnapshot: \(handoffId\) =>\s+getWorktreeSnapshot\(handoffId, \{[^}]*\}\)/.exec(
        source,
      )?.[0];

    expect(
      source.includes('import { getWorktreeSnapshot } from "../src/worker/worktree-snapshot.js";'),
    ).toBe(true);
    expect(wiring).toContain("getWorktree: (id) => worktreeManager.getWorktree(id)");
  });
});
