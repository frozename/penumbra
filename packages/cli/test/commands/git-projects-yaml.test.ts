import { loadProjectRegistry } from "@penumbra/core";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { gitProjectEntries, gitProjectRoot } from "@src/commands/git-projects.js";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

test("CLI git lookups skip directory and scratch entries loaded from projects.yaml", () => {
  const dir = mkdtempSync(join(tmpdir(), "penumbra-cli-git-projects-"));
  dirs.push(dir);
  const path = join(dir, "projects.yaml");
  writeFileSync(
    path,
    [
      "projects:",
      "  - project_id: app",
      `    root_path: ${dir}`,
      "  - project_id: docs",
      "    kind: directory",
      `    root_path: ${dir}`,
      "  - project_id: notes",
      "    kind: scratch",
      "",
    ].join("\n"),
  );
  const registry = loadProjectRegistry(path);
  expect(registry.size).toBe(3);
  expect(gitProjectEntries(registry).map((e) => e.project_id)).toEqual(["app"]);
  expect(gitProjectRoot("app", registry)).toBe(dir);
  expect(gitProjectRoot("docs", registry)).toBeUndefined();
  expect(gitProjectRoot("notes", registry)).toBeUndefined();
});
