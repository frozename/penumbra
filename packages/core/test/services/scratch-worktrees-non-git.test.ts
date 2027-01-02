import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFile as execFileCb } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

import { applySchema } from "@src/db/schema.js";
import { loadSqliteVec } from "@src/db/sqlite-vec.js";
import { loadProjectRegistry, type ProjectRegistry } from "@src/projects/registry.js";
import { ScratchWorktreesService } from "@src/services/scratch-worktrees.js";
import { WorktreeManager } from "@src/worktree/manager.js";

const execFile = promisify(execFileCb);

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  // already loaded in this process
}

async function git(repoDir: string, args: string[]): Promise<void> {
  await execFile("git", ["-C", repoDir, ...args], { encoding: "utf8" });
}

const temps: string[] = [];
let db: Database;
let repoDir: string;
let registry: ProjectRegistry;

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

// Non-git entries come first, so a lookup that does not skip them either
// reads a scratch entry's missing root or matches the directory entry.
beforeEach(async () => {
  db = new Database(":memory:");
  loadSqliteVec(db);
  applySchema(db);
  repoDir = tempDir("penumbra-scratch-non-git-repo-");
  temps.push(`${repoDir}-worktrees`);
  await git(repoDir, ["init", "-b", "main"]);
  await git(repoDir, ["config", "user.email", "test@example.com"]);
  await git(repoDir, ["config", "user.name", "test"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# test\n");
  await git(repoDir, ["add", "."]);
  await git(repoDir, ["commit", "-m", "init"]);
  const yamlDir = tempDir("penumbra-scratch-non-git-yaml-");
  const yamlPath = path.join(yamlDir, "projects.yaml");
  fs.writeFileSync(
    yamlPath,
    [
      "projects:",
      "  - project_id: notes",
      "    kind: scratch",
      "  - project_id: docs",
      "    kind: directory",
      `    root_path: ${repoDir}`,
      "  - project_id: app",
      `    root_path: ${repoDir}`,
      "",
    ].join("\n"),
  );
  registry = loadProjectRegistry(yamlPath);
});

afterEach(() => {
  for (const t of temps.splice(0)) fs.rmSync(t, { recursive: true, force: true });
  db.close();
});

function service(): ScratchWorktreesService {
  return new ScratchWorktreesService({
    db,
    worktreeManager: new WorktreeManager({
      rootDir: tempDir("penumbra-scratch-non-git-root-"),
      mainRepoDir: repoDir,
    }),
    mainRepoDir: repoDir,
    storageRoot: tempDir("penumbra-scratch-non-git-storage-"),
    projectRegistry: () => registry,
  });
}

test("a cwd in the repo matches the git entry, never a loaded non-git entry", () => {
  expect(service().scratchCwdProject(repoDir)).toEqual({ status: "matched", project_id: "app" });
});

test("acquire attributes the scratch worktree to the git entry", async () => {
  const handle = await service().acquire({ owner_run_id: "run-1", cwd: repoDir });
  try {
    expect(handle.project_id).toBe("app");
  } finally {
    await handle.release();
  }
});
