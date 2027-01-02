import { loadSqliteVec, migrate, type ProjectEntry, ProjectRegistry } from "@penumbra/core";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runChainImplementation } from "@src/commands/chain-implement.js";
import { watchedWork } from "@src/commands/chain-queue.js";
import { parseWork, runWorkValue } from "@src/commands/chain-work.js";
import { type Policy, validatePolicy } from "@src/commands/delivery-policy.js";
import { runPlanValidate } from "@src/commands/plan.js";
import { createGcWorktreeManager, runWorktreeGc } from "@src/commands/worktree-gc.js";
import { runWorktreeStripNodeModules } from "@src/commands/worktree-strip-node-modules.js";

import { expectAsyncThrow } from "./_helpers.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  /* sqlite already loaded */
}

// The fixture registry is served in memory through the registry's own
// lookups, so a case can also inject an entry the schema would refuse.
let fixture = "";
let entries = new Map<string, ProjectEntry>();
let gitCalls: string[][] = [];
const previousYaml = process.env.PENUMBRA_PROJECTS_YAML;
const spies: { mockRestore(): void }[] = [];

function recordGit(argv: unknown): void {
  const args = Array.isArray(argv) ? argv.map(String) : [];
  if (args[0]?.endsWith("git") === true) gitCalls.push(args);
}

beforeEach(() => {
  fixture = realpathSync(mkdtempSync(join(tmpdir(), "penumbra-non-git-cli-")));
  process.env.PENUMBRA_PROJECTS_YAML = join(fixture, "projects.yaml");
  const app = join(fixture, "app");
  writeFileSync(
    process.env.PENUMBRA_PROJECTS_YAML,
    `projects:\n  - project_id: app\n    root_path: ${app}\n`,
  );
  const docs = join(fixture, "docs");
  mkdirSync(app);
  mkdirSync(docs);
  entries = new Map<string, ProjectEntry>([
    ["app", { project_id: "app", root_path: app }],
    ["docs", { project_id: "docs", kind: "directory", root_path: docs, reconcile: "off" }],
    ["notes", { project_id: "notes", kind: "scratch" } as unknown as ProjectEntry],
  ]);
  gitCalls = [];
  spies.push(
    spyOn(ProjectRegistry.prototype, "get").mockImplementation((id: string) => entries.get(id)),
    spyOn(ProjectRegistry.prototype, "has").mockImplementation((id: string) => entries.has(id)),
    spyOn(ProjectRegistry.prototype, "list").mockImplementation(() => [...entries.values()]),
  );
  const realSpawnSync = Bun.spawnSync.bind(Bun);
  const realSpawn = Bun.spawn.bind(Bun);
  spies.push(
    spyOn(Bun, "spawnSync").mockImplementation(((argv: unknown, opts: unknown) => {
      recordGit(argv);
      return realSpawnSync(argv as string[], opts as never);
    }) as typeof Bun.spawnSync),
    spyOn(Bun, "spawn").mockImplementation(((argv: unknown, opts: unknown) => {
      recordGit(argv);
      return realSpawn(argv as string[], opts as never);
    }) as typeof Bun.spawn),
  );
});

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  if (previousYaml === undefined) delete process.env.PENUMBRA_PROJECTS_YAML;
  else process.env.PENUMBRA_PROJECTS_YAML = previousYaml;
  rmSync(fixture, { recursive: true, force: true });
});

function root(id: string): string {
  return join(fixture, id);
}

// A linked-worktree-shaped directory under a project's -worktrees base.
function seedWorktree(id: string, handoffId: string, withNodeModules = false): string {
  const path = join(`${root(id)}-worktrees`, handoffId);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, ".git"), "gitdir: /nonexistent/modules\n");
  if (withNodeModules) {
    mkdirSync(join(path, "node_modules", "dep"), { recursive: true });
    const old = new Date(Date.now() - 30 * 24 * 60 * 60_000);
    for (const p of [join(path, "node_modules", "dep"), join(path, "node_modules"), path]) {
      utimesSync(p, old, old);
    }
  }
  return path;
}

function gcStorage(handoffIds: string[]): string {
  const storage = join(fixture, "storage");
  mkdirSync(storage);
  const db = new Database(join(storage, "db.sqlite"));
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  for (const id of handoffIds) {
    db.run(
      `INSERT INTO handoffs (
         handoff_id, ts, project_id, conversation_id, from_agent, to_agent,
         message, status, resolved_at, use_worktree, chain_task_type
       ) VALUES (?, '2026-05-01T00:00:00.000Z', NULL, ?, 'maestro', 'worker',
                 'do work', 'completed', '2026-05-01T00:00:00.000Z', 1, 'implement_small')`,
      [id, `c-${id}`],
    );
  }
  db.close();
  return storage;
}

describe("worktree gc", () => {
  test("discovers and resolves only git entries, so a non-git base is never probed", async () => {
    const appId = randomUUID();
    const docsId = randomUUID();
    seedWorktree("app", appId);
    const docsPath = seedWorktree("docs", docsId);
    const storageRoot = gcStorage([appId, docsId]);
    const probed: string[] = [];
    const probe = (path: string): Promise<null> => {
      probed.push(path);
      return Promise.resolve(null);
    };
    const manager = createGcWorktreeManager({
      mainRepoDir: join(fixture, "main"),
      rootDir: join(fixture, "unused-root"),
    });

    expect(manager.worktreeBaseFor("app")).toBe(`${root("app")}-worktrees`);
    expect(manager.getWorktree(docsId, "docs")).toBeNull();
    const result = await runWorktreeGc({
      storageRoot,
      apply: false,
      gracePeriodMs: 60_000,
      liveCwdProbe: () => [],
      dirtyWorktreeProbe: (path) => probe(path).then(() => false),
      unlandedWorkProbe: (path) => probe(path).then(() => false),
      removabilityProbe: probe,
      worktreeManager: manager,
    });

    expect(result.candidates.map((c) => c.handoff_id)).toEqual([appId]);
    expect(probed.filter((p) => p === docsPath)).toEqual([]);
    expect(gitCalls).toEqual([]);
  });
});

describe("worktree strip-node-modules", () => {
  test("scans no base of a non-git entry and keeps its root protected", async () => {
    const appId = randomUUID();
    const docsId = randomUUID();
    seedWorktree("app", appId, true);
    seedWorktree("docs", docsId, true);

    const result = await runWorktreeStripNodeModules({
      apply: false,
      idleDays: 7,
      mainRepoDir: join(fixture, "main"),
      liveCwdProbe: () => [],
    });

    const seen = [...result.targets, ...result.skipped].map((t) => t.handoff_id);
    expect(seen).toContain(appId);
    expect(seen).not.toContain(docsId);
    expect(gitCalls).toEqual([]);
  });
});

const reviewWork = {
  agent: "included-openai-reviewer-acp",
  base: "a".repeat(40),
  instruction: "Review",
  files: ["foo.ts"],
  maxTurns: 3,
};

describe("chain-work, chain-implement and chain-queue", () => {
  test("chain-work refuses a non-git project before any git", async () => {
    for (const project_id of ["docs", "notes"]) {
      await expectAsyncThrow(
        runWorkValue(fixture, parseWork({ ...reviewWork, project_id })),
        "Unknown project",
      );
    }
    expect(gitCalls).toEqual([]);
  });

  test("chain-implement refuses a non-git project before any git", async () => {
    const job = join(fixture, "job.json");
    writeFileSync(
      job,
      JSON.stringify({
        project_id: "docs",
        agent: "included-executor",
        base: "a".repeat(40),
        target: "sum.ts",
        source: null,
        instruction: "Implement sum",
        acceptance: 'import {test} from "bun:test"; test("x",()=>{});',
      }),
    );
    await expectAsyncThrow(runChainImplementation(fixture, job), "Unregistered implementation");
    expect(gitCalls).toEqual([]);
  });

  test("a chain-queue watch on a non-git project resolves no registration", () => {
    const rule = {
      name: "docs-watch",
      root: root("docs"),
      branch: "main",
      work: { ...reviewWork, project_id: "docs" },
    };
    expect(() => watchedWork(fixture, rule)).toThrow("Changed registration");
    expect(gitCalls).toEqual([]);
  });
});

describe("delivery policy and plan validate", () => {
  test("a delivery policy naming a non-git project is refused before any git", () => {
    // Deliberately malformed: the schema forbids gh_repo on a non-git entry, so
    // this proves the kind alone refuses the policy.
    entries.set("docs", {
      project_id: "docs",
      kind: "directory",
      root_path: root("docs"),
      gh_repo: "owner/docs",
      reconcile: "full",
    });
    const policy: Policy = {
      project_id: "docs",
      root: root("docs"),
      repo: "owner/docs",
      baseBranch: "main",
      login: "owner",
      commands: ["bun test"],
      jobs: [],
      rules: [],
    };
    expect(() => {
      validatePolicy(policy);
    }).toThrow("Delivery registration changed");
    expect(gitCalls).toEqual([]);
  });

  test("plan validate treats a non-git project as outside the registry", async () => {
    const planPath = join(fixture, "plan.md");
    const task = (id: string, project: string): string[] => [
      `### Task ${id}`,
      "",
      "```yaml meta",
      `id: '${id}'`,
      `project: ${project}`,
      "files: ['x.ts']",
      "file_scope: new",
      "depends_on: []",
      "parallel_with: []",
      "preferred_agent: maestro-inline",
      "fallback_agent: maestro-inline",
      "task_size: small",
      "risk_class: paste-ready",
      "```",
      "",
    ];
    writeFileSync(
      planPath,
      [
        "---",
        "plan_id: demo",
        "home_project: app",
        "---",
        "",
        "## Phase 1",
        "",
        ...task("1.1", "app"),
        ...task("1.2", "docs"),
      ].join("\n"),
    );
    const errors: string[] = [];
    await runPlanValidate({
      path: planPath,
      repoRoot: fixture,
      knownAgents: new Set(["maestro-inline"]),
      out: () => undefined,
      err: (s) => errors.push(s),
    });
    expect(errors.filter((e) => e.includes("unknown_project"))).toEqual([
      '1.2: unknown_project: unknown project "docs" (not in registry)',
    ]);
  });
});
