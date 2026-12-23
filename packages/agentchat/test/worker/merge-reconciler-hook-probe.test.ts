import { type HandoffRow, type Logger, type VerifyArgv, WorktreeManager } from "@penumbra/core";
import { describe, expect, test } from "bun:test";
import { execFile as execFileCb } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { createMergeReconciler, type MergeResult } from "@src/worker/merge-reconciler.js";

const execFile = promisify(execFileCb);

// Probe: the merge-reconciler auto-rebase path against a real git repo whose
// DEFAULT .git/hooks directory carries marker hooks and whose agent branch
// embeds husky-v4 package.json hook configs. The reconciler runs with no exec
// injection, so every git invocation goes through the production command
// runner, which fences core.hooksPath=/dev/null via the env: the scratch
// worktree add, the branch checkout, the rebase and the force-push must all
// complete without any marker appearing.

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

const HANDOFF_ROW: HandoffRow = {
  handoff_id: "h-probe",
  ts: "2026-05-01T00:00:00.000Z",
  project_id: null,
  conversation_id: "c-probe",
  from_agent: "user",
  to_agent: "codex-probe",
  to_role: null,
  message: "probe dispatch",
  status: "completed",
  resolved_by: null,
  resolved_at: null,
  redirected_to: null,
  resolution_reason: null,
  triggered_by_event_id: null,
  chain_max_hops: null,
  chain_trust_mode: null,
  chain_task_type: null,
  use_worktree: null,
  open_pr_on_review: false,
  error_message: null,
  cancel_requested_at: null,
  worker_id: null,
  parent_handoff_id: null,
  dispatch_attempts: 0,
  max_dispatch_attempts: 3,
};

// Pino's Logger has many methods; the reconciler only calls
// info/warn/debug/error. ONE documented cast keeps the stub Logger-typed.
const stubLog = {
  info: (): void => undefined,
  debug: (): void => undefined,
  warn: (): void => undefined,
  error: (): void => undefined,
} as unknown as Logger;

interface ProbeRepo {
  base: string;
  repoDir: string;
  marker: string;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, { cwd, encoding: "utf8" });
  return stdout;
}

async function setupProbeRepo(): Promise<ProbeRepo> {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "penumbra-reconcile-probe-")));
  const repoDir = join(base, "repo");
  const marker = join(base, "hook-ran");
  mkdirSync(repoDir);

  await git(repoDir, ["init", "--initial-branch", "main"]);
  await git(repoDir, ["config", "user.name", "Reconcile Probe"]);
  await git(repoDir, ["config", "user.email", "probe@example.test"]);
  await git(repoDir, ["init", "--bare", join(base, "origin.git")]);
  await git(repoDir, ["remote", "add", "origin", join(base, "origin.git")]);
  writeFileSync(join(repoDir, "base.txt"), "base\n");
  await git(repoDir, ["add", "base.txt"]);
  await git(repoDir, ["commit", "-m", "base"]);

  // The agent branch diverges from the base commit; main then advances so a
  // successful rebase (and push) is observably different from the untouched
  // branch tip.
  await git(repoDir, ["checkout", "-b", "agent/h-probe-src"]);
  writeFileSync(join(repoDir, "package.json"), `${HUSKY_V4_PACKAGE_JSON}\n`);
  writeFileSync(join(repoDir, "agent-file.txt"), "agent change\n");
  await git(repoDir, ["add", "package.json", "agent-file.txt"]);
  await git(repoDir, ["commit", "-m", "feat: agent work"]);
  await git(repoDir, ["checkout", "main"]);
  writeFileSync(join(repoDir, "main-file.txt"), "main advanced\n");
  await git(repoDir, ["add", "main-file.txt"]);
  await git(repoDir, ["commit", "-m", "chore: main advances"]);

  return { base, repoDir, marker };
}

function installMarkerHooks(repo: ProbeRepo): void {
  // Installed LAST so the setup commits above cannot pollute the marker
  // file. No core.hooksPath is configured: the hooks live at git's default
  // .git/hooks location.
  const hooksDir = join(repo.repoDir, ".git", "hooks");
  for (const hook of MARKER_HOOKS) {
    const hookPath = join(hooksDir, hook);
    writeFileSync(hookPath, `#!/bin/sh\nprintf '%s\\n' "${hook}" >> "${repo.marker}"\n`);
    chmodSync(hookPath, 0o755);
  }
}

// The declared tests stage asserts an owned node_modules layout inside the
// worktree (the same shape the mocked reconciler suite materializes).
function materializeOwnedNodeModules(root: string): void {
  mkdirSync(join(root, "packages", "core"), { recursive: true });
  mkdirSync(join(root, "packages", "config"), { recursive: true });
  mkdirSync(join(root, "node_modules", "@penumbra"), { recursive: true });
  symlinkSync(
    join(root, "packages", "core"),
    join(root, "node_modules", "@penumbra", "core"),
    "dir",
  );
  symlinkSync(
    join(root, "packages", "config"),
    join(root, "node_modules", "@penumbra", "config"),
    "dir",
  );
}

describe("merge-reconciler auto-rebase never runs repository hooks", () => {
  test("diverged branch rebases in a hookless scratch and pushes", async (): Promise<void> => {
    const repo = await setupProbeRepo();
    try {
      const { base, repoDir } = repo;
      const manager = new WorktreeManager({
        mainRepoDir: repoDir,
        rootDir: join(base, "worktrees"),
      });
      const wt = await manager.createWorktree("h-probe", { baseRef: "agent/h-probe-src" });
      expect(wt.branchName).toBe("agent/h-probe");
      materializeOwnedNodeModules(wt.path);

      // Release the branch so the scratch worktree can check it out (git
      // refuses a branch already checked out elsewhere), and establish the
      // origin tracking ref the force-with-lease push needs. Both run before
      // the markers exist.
      await git(wt.path, ["checkout", "--detach"]);
      await git(repoDir, ["push", "-u", "origin", "agent/h-probe"]);

      installMarkerHooks(repo);

      const results: MergeResult[] = [];
      const verify: VerifyArgv = {
        typecheck: [["/usr/bin/true"]],
        tests: [["/usr/bin/true"]],
      };
      const reconciler = createMergeReconciler({
        worktreeManager: manager,
        postProgress: (): Promise<void> => Promise.resolve(),
        notifyResult: (_handoffId: string, result: MergeResult): void => {
          results.push(result);
        },
        log: stubLog,
        mainRepoDir: repoDir,
        reconcileModeFor: (): "full" => "full",
        verifyCommandsFor: (): VerifyArgv => verify,
        rebaseScratchRoot: join(base, "rebase-scratch"),
        getHandoff: (): Promise<HandoffRow | null> => Promise.resolve(HANDOFF_ROW),
        settings: { reconcileTypecheckTimeoutSec: 60, reconcileTestTimeoutSec: 60 },
      });

      const result = await reconciler("h-probe");
      expect(result.status).toBe("verified");
      expect(results).toHaveLength(1);
      expect(existsSync(repo.marker)).toBe(false);

      // The rebase actually ran and was pushed: origin's branch is now based
      // on the advanced main. merge-base runs no hooks, so this read is safe.
      const rebasedOntoMain = await git(repoDir, [
        "merge-base",
        "--is-ancestor",
        "main",
        "origin/agent/h-probe",
      ]).then(
        () => true,
        () => false,
      );
      expect(rebasedOntoMain).toBe(true);
    } finally {
      rmSync(repo.base, { recursive: true, force: true });
    }
  });
});
