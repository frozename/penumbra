import { describe, expect, test } from "bun:test";

import type { ResolvedProjectEntry } from "@src/projects/schema.js";
import {
  collectMentionedPaths,
  inspectPromptVsProject,
  resolveProjectIdFromAbsolutePath,
} from "@src/services/dispatch-routing-guard.js";

// In memory only: the projects.yaml parser still rejects the kind line, and a
// scratch entry has no root_path, which the entry type does not allow yet.
const registry: ResolvedProjectEntry[] = [
  { project_id: "app", root_path: "/srv/app" },
  { project_id: "docs", kind: "directory", root_path: "/srv/docs" },
  { project_id: "notes", kind: "scratch" } as unknown as ResolvedProjectEntry,
];

function gitSpy(): {
  calls: { root: string; args: string[] }[];
  runGit: (root: string, args: string[]) => Promise<string | null>;
} {
  const calls: { root: string; args: string[] }[] = [];
  return {
    calls,
    runGit: (root, args): Promise<string | null> => {
      calls.push({ root, args });
      return Promise.resolve("abc123");
    },
  };
}

describe("dispatch routing guard with non-git projects", () => {
  test("a non-git target answers from disk alone with zero git calls", async () => {
    const spy = gitSpy();
    for (const project_id of ["docs", "notes"]) {
      const result = await inspectPromptVsProject(
        {
          prompt: "edit packages/widgets please",
          project_id,
          registry,
          branch_base: "main",
        },
        { existsSync: () => false, runGit: spy.runGit },
      );
      expect(result.status).toBe("mismatch");
    }
    expect(spy.calls).toEqual([]);
  });

  test("a directory target whose root holds the token is ok without git", async () => {
    const spy = gitSpy();
    const result = await inspectPromptVsProject(
      { prompt: "edit packages/widgets", project_id: "docs", registry, branch_base: "main" },
      { existsSync: (p) => p === "/srv/docs/packages/widgets", runGit: spy.runGit },
    );
    expect(result.status).toBe("ok");
    expect(spy.calls).toEqual([]);
  });

  test("a git target still consults git, and a non-git entry is never suggested", async () => {
    const spy = gitSpy();
    const result = await inspectPromptVsProject(
      { prompt: "edit packages/widgets", project_id: "app", registry, branch_base: "main" },
      {
        existsSync: (p) => p === "/srv/docs/packages/widgets",
        runGit: () => Promise.resolve(null),
      },
    );
    expect(result).toEqual({
      status: "mismatch",
      mentioned_paths: ["packages/widgets"],
      missing_in_project: ["packages/widgets"],
    });
    const known = await inspectPromptVsProject(
      { prompt: "edit packages/widgets", project_id: "app", registry, branch_base: "main" },
      { existsSync: () => false, runGit: spy.runGit },
    );
    expect(known.status).toBe("ok");
    expect(spy.calls.map((c) => c.root)).toEqual(["/srv/app"]);
  });

  test("an absolute path under a non-git project is a mismatch with no suggestion", async () => {
    const spy = gitSpy();
    const result = await inspectPromptVsProject(
      { prompt: "edit /srv/docs/a.md", project_id: "app", registry, branch_base: "main" },
      { existsSync: () => false, runGit: spy.runGit },
    );
    expect(result).toEqual({
      status: "mismatch",
      mentioned_paths: ["/srv/docs/a.md"],
      missing_in_project: [],
    });
    expect(spy.calls).toEqual([]);
  });

  test("an absolute path under a git project is still suggested", async () => {
    const result = await inspectPromptVsProject(
      { prompt: "edit /srv/app/b.ts", project_id: "docs", registry, branch_base: "main" },
      { existsSync: () => false, runGit: gitSpy().runGit },
    );
    expect(result).toEqual({
      status: "mismatch",
      mentioned_paths: ["/srv/app/b.ts"],
      missing_in_project: [],
      suggested_project_id: "app",
    });
  });

  test("a scratch entry contributes no root to mention matching", () => {
    expect(collectMentionedPaths("see /srv/docs/a.md and /srv/app/b.ts", registry)).toEqual([
      "/srv/app/b.ts",
      "/srv/docs/a.md",
    ]);
    expect(resolveProjectIdFromAbsolutePath("/srv/app/b.ts", registry)).toEqual({
      status: "unique",
      project_id: "app",
    });
  });
});
