import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  composeProjectRegistry,
  gitRootOf,
  isKnownNonGitProject,
} from "@src/projects/composed-registry.js";
import { findProjectIdByCwd } from "@src/projects/registry-cwd.js";
import {
  loadProjectRegistry,
  loadProjectRegistryAsync,
  type ProjectRegistry,
  ProjectRegistryParseError,
} from "@src/projects/registry.js";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function mkdir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function writeRegistry(dir: string, lines: string[]): string {
  const path = join(dir, "projects.yaml");
  writeFileSync(path, ["projects:", ...lines, ""].join("\n"));
  return path;
}

type Fixture = { dir: string; gitRoot: string; docsRoot: string; path: string };

function mixedFixture(): Fixture {
  const dir = mkdir("penumbra-registry-kind-");
  const gitRoot = join(dir, "app");
  const docsRoot = join(dir, "docs");
  mkdirSync(gitRoot);
  mkdirSync(docsRoot);
  const path = writeRegistry(dir, [
    "  - project_id: app",
    `    root_path: ${gitRoot}`,
    "  - project_id: app2",
    "    kind: git",
    `    root_path: ${gitRoot}2`,
    "  - project_id: docs",
    "    kind: directory # read-only input",
    `    root_path: ${docsRoot}`,
    "    reconcile: off",
    "  - project_id: notes",
    '    kind: "scratch"',
  ]);
  return { dir, gitRoot, docsRoot, path };
}

async function loadBoth(path: string): Promise<ProjectRegistry[]> {
  return [loadProjectRegistry(path), await loadProjectRegistryAsync(path)];
}

describe("the kind line parses", () => {
  test("git, directory and scratch entries load, sync and async", async () => {
    const { path, gitRoot, docsRoot } = mixedFixture();
    for (const registry of await loadBoth(path)) {
      expect(registry.size).toBe(4);
      expect(registry.get("app")?.kind).toBeUndefined();
      expect(registry.get("app")?.root_path).toBe(gitRoot);
      expect(registry.get("app2")?.kind).toBe("git");
      expect(registry.get("docs")).toMatchObject({
        kind: "directory",
        root_path: docsRoot,
        reconcile: "off",
      });
      expect(registry.get("notes")).toEqual({ project_id: "notes", kind: "scratch" });
    }
  });

  test("a scratch entry has no root to canonicalize and logs no warning", async () => {
    const dir = mkdir("penumbra-registry-kind-scratch-");
    const path = writeRegistry(dir, ["  - project_id: notes", "    kind: scratch"]);
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      for (const registry of await loadBoth(path)) {
        expect(registry.get("notes")).toEqual({ project_id: "notes", kind: "scratch" });
        expect(registry.get("notes")).not.toHaveProperty("canonical_root_path");
      }
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test("an entry-level kind after a remote block is the entry's kind, not the remote's", () => {
    const dir = mkdir("penumbra-registry-kind-remote-");
    const path = writeRegistry(dir, [
      "  - project_id: app",
      `    root_path: ${dir}`,
      "    remote:",
      "      kind: github",
      "      repo: o/app",
      "    kind: git",
    ]);
    const entry = loadProjectRegistry(path).get("app");
    expect(entry?.kind).toBe("git");
    expect(entry?.remote).toEqual({ kind: "github", repo: "o/app" });
  });

  // These layouts loaded before the kind key was accepted and must still load.
  const remoteLayouts: [string, string[]][] = [
    ["same indent as remote:", ["    remote:", "    kind: github", "    repo: o/a"]],
    ["less indent than remote:", ["    remote:", "   kind: github", "   repo: o/a"]],
    ["tab-indented children", ["    remote:", "\tkind: github", "\trepo: o/a"]],
    ["repo before kind, same indent", ["    remote:", "    repo: o/a", "    kind: github"]],
  ];
  for (const [label, remoteLines] of remoteLayouts) {
    test(`a git-only remote block with ${label} still loads: sync and async`, async () => {
      const dir = mkdir("penumbra-registry-kind-remote-layout-");
      const path = writeRegistry(dir, [
        "  - project_id: app",
        `    root_path: ${dir}`,
        ...remoteLines,
        "  - project_id: other",
        `    root_path: ${dir}/other`,
      ]);
      const sync = loadProjectRegistry(path);
      const asyncRegistry = await loadProjectRegistryAsync(path);
      for (const registry of [sync, asyncRegistry]) {
        const entry = registry.get("app");
        expect(entry?.remote).toEqual({ kind: "github", repo: "o/a" });
        expect(entry?.kind).toBeUndefined();
        expect(registry.get("other")?.root_path).toBe(`${dir}/other`);
      }
    });
  }
});

describe("a bad kind entry fails the whole load", () => {
  const cases: [string, string[], string][] = [
    [
      "an unknown kind",
      ["    kind: files", "    root_path: /tmp/x"],
      "unsupported project kind: files",
    ],
    ["scratch with a root_path", ["    kind: scratch", "    root_path: /tmp/x"], "root_path"],
    ["directory without a root_path", ["    kind: directory"], "root_path"],
    ["reconcile git-only", ["    kind: scratch", "    reconcile: git-only"], "git-only"],
    ["reconcile full without verify", ["    kind: scratch", "    reconcile: full"], "verify"],
    [
      "verify without reconcile",
      [
        "    kind: scratch",
        "    verify:",
        "      typecheck:",
        "        - a",
        "      tests:",
        "        - b",
      ],
      "explicit reconcile",
    ],
    ["gh_repo", ["    kind: scratch", "    gh_repo: o/x"], "gh_repo"],
    [
      "remote",
      ["    kind: scratch", "    remote:", "      kind: github", "      repo: o/x"],
      "remote",
    ],
    ["auto_rebase", ["    kind: scratch", "    auto_rebase: true"], "auto_rebase"],
    ["package_manager", ["    kind: scratch", "    package_manager: bun"], "package_manager"],
  ];

  for (const [label, body, message] of cases) {
    test(`${label}: sync and async`, async () => {
      const dir = mkdir("penumbra-registry-kind-bad-");
      const path = writeRegistry(dir, [
        "  - project_id: app",
        `    root_path: ${dir}`,
        "  - project_id: bad",
        ...body,
      ]);
      expect(() => loadProjectRegistry(path)).toThrow(ProjectRegistryParseError);
      expect(() => loadProjectRegistry(path)).toThrow(message);
      const err = await loadProjectRegistryAsync(path).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProjectRegistryParseError);
      expect(String(err)).toContain(message);
    });
  }
});

describe("git consumers skip a loaded non-git entry", () => {
  test("the composed registry refuses it and gives it no git root", () => {
    const { path, gitRoot } = mixedFixture();
    const registry = loadProjectRegistry(path);
    const composed = composeProjectRegistry(registry);
    expect(composed.dispatchable("app")).toEqual({ dispatchable: true });
    expect(composed.dispatchable("docs")).toEqual({ dispatchable: false, reason: "flag_off" });
    expect(composed.dispatchable("notes")).toEqual({ dispatchable: false, reason: "flag_off" });
    expect(gitRootOf(registry, "app")).toBe(gitRoot);
    expect(gitRootOf(registry, "docs")).toBeUndefined();
    expect(gitRootOf(registry, "notes")).toBeUndefined();
    expect(isKnownNonGitProject(registry, "docs")).toBe(true);
    expect(isKnownNonGitProject(registry, "notes")).toBe(true);
    expect(isKnownNonGitProject(registry, "app")).toBe(false);
  });

  test("a cwd never resolves to a directory root", () => {
    const { path, gitRoot, docsRoot } = mixedFixture();
    const registry = loadProjectRegistry(path);
    expect(findProjectIdByCwd(registry, gitRoot)).toBe("app");
    expect(findProjectIdByCwd(registry, docsRoot)).toBeUndefined();
  });
});
