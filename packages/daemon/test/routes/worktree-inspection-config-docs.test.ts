import { expect, test } from "bun:test";

import { DIFF_AND_LOG_SETTINGS, STATUS_SETTINGS } from "../helpers/worktree-inspection-config.js";

async function readRepoFile(relativePath: string): Promise<string> {
  return await Bun.file(new URL(relativePath, import.meta.url)).text();
}

// Every setting the output-format tests cover, by name. diff.colorMoved is left
// out: it only picks colours, and is tested as a companion of color.ui.
const COVERED_SETTINGS = [
  ...new Set(
    [...DIFF_AND_LOG_SETTINGS, ...STATUS_SETTINGS].flatMap(([, settings]) => Object.keys(settings)),
  ),
  "diff.orderFile",
  "GIT_DIFF_OPTS",
].filter((setting) => setting !== "diff.colorMoved");

test("the worktree_inspect row of docs/mcp-tools.md says the format is pinned and names every covered setting", async () => {
  const doc = await readRepoFile("../../../../docs/mcp-tools.md");
  const row = doc.split("\n").find((line) => line.startsWith("| `worktree_inspect` |")) ?? "";

  expect(COVERED_SETTINGS.filter((setting) => !row.includes(`\`${setting}\``))).toEqual([]);
  expect(row).toContain("pins the output format of its Git commands to Git's defaults");
  expect(row).not.toContain("neither path prefixes nor colour are pinned");
  expect(row).not.toContain("assume Git's default diff format");
  for (const section of ["Not pinned: ", "Not examined: ", "Git 2.31"]) {
    expect(row).toContain(section);
  }
  for (const unpinned of ["`diff.renameLimit`", "`.gitattributes`", "`submodule.<name>.ignore`"]) {
    expect(row).toContain(unpinned);
  }
});

test("the route comment names every covered setting, what is not pinned and what was not examined", async () => {
  const route = await readRepoFile("../../src/routes/worktree-inspection.ts");

  expect(COVERED_SETTINGS.filter((setting) => !route.includes(setting))).toEqual([]);
  expect(route).toContain("// Not pinned: diff.renameLimit and status.renameLimit;");
  expect(route).toContain("Not examined: ");
  expect(route).not.toContain("neither path prefixes nor colour are pinned");
});
