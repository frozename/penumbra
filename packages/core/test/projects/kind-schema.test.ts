import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isNonGit, kindOf } from "@src/projects/kind.js";
import { findProjectIdByCwd } from "@src/projects/registry-cwd.js";
import {
  loadProjectRegistry,
  ProjectRegistry,
  ProjectRegistryParseError,
} from "@src/projects/registry.js";
import {
  ProjectEntrySchema,
  ProjectRegistryFileSchema,
  reconcileModeOf,
  type ResolvedProjectEntry,
  verifyArgvOf,
} from "@src/projects/schema.js";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function mkdir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

const verify = { typecheck: ["bun run typecheck"], tests: ["bun test"] };

function issues(input: unknown): string[] {
  const result = ProjectEntrySchema.safeParse(input);
  if (result.success) return [];
  return result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
}

describe("kind-less entries are unchanged", () => {
  const entries = [
    { project_id: "a", root_path: "/tmp/a" },
    { project_id: "b", root_path: "/tmp/b", reconcile: "full" },
    { project_id: "c", root_path: "/tmp/c", verify },
    { project_id: "d", root_path: "/tmp/d", verify, reconcile: "git-only" },
    { project_id: "e", root_path: "/tmp/e", reconcile: "off", auto_rebase: true },
    {
      project_id: "f",
      root_path: "/tmp/f",
      gh_repo: "o/f",
      package_manager: "bun",
      reconcile: "full",
    },
    { project_id: "g", root_path: "/tmp/g", remote: { kind: "github", repo: "o/g" } },
  ];

  test("they parse to exactly their input, with no kind key added", () => {
    for (const entry of entries) {
      const parsed = ProjectEntrySchema.parse(entry);
      expect(parsed).toEqual(entry as never);
      expect(Object.keys(parsed).sort()).toEqual(Object.keys(entry).sort());
    }
  });

  test("reconcileModeOf keeps its defaulting", () => {
    const modes = entries.map((e) => reconcileModeOf(ProjectEntrySchema.parse(e)));
    expect(modes).toEqual(["git-only", "full", "full", "git-only", "off", "full", "git-only"]);
  });

  test("verifyArgvOf keeps its argv split", () => {
    expect(verifyArgvOf(ProjectEntrySchema.parse(entries[2]))).toEqual({
      typecheck: [["bun", "run", "typecheck"]],
      tests: [["bun", "test"]],
    });
    expect(verifyArgvOf(ProjectEntrySchema.parse(entries[0]))).toBeUndefined();
  });

  test("a kind-less entry still needs a root_path", () => {
    expect(issues({ project_id: "a" })).toEqual(["root_path: root_path is required for kind git"]);
  });

  test("an explicit kind git keeps the git rules", () => {
    expect(issues({ project_id: "a", kind: "git", root_path: "/tmp/a", verify })).toEqual([]);
    expect(
      reconcileModeOf(
        ProjectEntrySchema.parse({ project_id: "a", kind: "git", root_path: "/a", verify }),
      ),
    ).toBe("full");
    expect(
      issues({ project_id: "a", kind: "git", root_path: "/tmp/a", reconcile: "full" }),
    ).toEqual([]);
    expect(issues({ project_id: "a", kind: "git", gh_repo: "o/a", root_path: "/a" })).toEqual([]);
  });
});

describe("kindOf and isNonGit", () => {
  test("a missing kind is git", () => {
    expect(kindOf(undefined)).toBe("git");
    expect(kindOf({})).toBe("git");
    expect(isNonGit(undefined)).toBe(false);
    expect(isNonGit({})).toBe(false);
  });

  test("directory and scratch are non-git", () => {
    expect(kindOf({ kind: "git" })).toBe("git");
    expect(kindOf({ kind: "directory" })).toBe("directory");
    expect(kindOf({ kind: "scratch" })).toBe("scratch");
    expect(isNonGit({ kind: "git" })).toBe(false);
    expect(isNonGit({ kind: "directory" })).toBe(true);
    expect(isNonGit({ kind: "scratch" })).toBe(true);
  });
});

describe("non-git entry rules", () => {
  test("an unknown kind is refused", () => {
    expect(issues({ project_id: "a", kind: "files", root_path: "/tmp/a" })).toHaveLength(1);
  });

  test("directory requires root_path; scratch forbids it", () => {
    expect(issues({ project_id: "d", kind: "directory", root_path: "/tmp/d" })).toEqual([]);
    expect(issues({ project_id: "d", kind: "directory" })).toEqual([
      "root_path: root_path is required for kind directory",
    ]);
    expect(issues({ project_id: "s", kind: "scratch" })).toEqual([]);
    expect(issues({ project_id: "s", kind: "scratch", root_path: "/tmp/s" })).toEqual([
      "root_path: root_path is not allowed for kind scratch",
    ]);
  });

  test("reconcile accepts off or full only", () => {
    expect(issues({ project_id: "s", kind: "scratch", reconcile: "off" })).toEqual([]);
    expect(issues({ project_id: "s", kind: "scratch", reconcile: "full", verify })).toEqual([]);
    expect(issues({ project_id: "s", kind: "scratch", reconcile: "git-only" })).toEqual([
      "reconcile: reconcile git-only is not allowed for kind scratch (use off or full)",
    ]);
  });

  test("reconcile full without verify is refused", () => {
    expect(issues({ project_id: "s", kind: "scratch", reconcile: "full" })).toEqual([
      "verify: reconcile full for kind scratch requires verify",
    ]);
  });

  test("verify without an explicit reconcile is refused", () => {
    expect(issues({ project_id: "d", kind: "directory", root_path: "/tmp/d", verify })).toEqual([
      "reconcile: verify for kind directory requires an explicit reconcile",
    ]);
  });

  test("the git-only keys are refused, each named", () => {
    const base = { project_id: "d", kind: "directory", root_path: "/tmp/d" };
    expect(issues({ ...base, gh_repo: "o/d" })).toEqual([
      "gh_repo: gh_repo is not allowed for kind directory",
    ]);
    expect(issues({ ...base, remote: { kind: "github", repo: "o/d" } })).toEqual([
      "remote: remote is not allowed for kind directory",
    ]);
    expect(issues({ ...base, auto_rebase: false })).toEqual([
      "auto_rebase: auto_rebase is not allowed for kind directory",
    ]);
    expect(issues({ ...base, package_manager: "bun" })).toEqual([
      "package_manager: package_manager is not allowed for kind directory",
    ]);
  });

  test("a well-formed non-git entry keeps its fields", () => {
    const entry = { project_id: "d", kind: "directory", root_path: "/tmp/d", reconcile: "off" };
    expect(ProjectEntrySchema.parse(entry)).toEqual(entry as never);
  });
});

describe("the registry cannot load non-git entries yet", () => {
  test("the projects.yaml parser still rejects a kind line", () => {
    const dir = mkdir("penumbra-kind-parser-");
    const path = join(dir, "projects.yaml");
    writeFileSync(
      path,
      [
        "projects:",
        "  - project_id: docs",
        "    kind: directory",
        `    root_path: ${dir}`,
        "",
      ].join("\n"),
    );
    expect(() => loadProjectRegistry(path)).toThrow(ProjectRegistryParseError);
    expect(() => loadProjectRegistry(path)).toThrow(
      "unrecognized registry yaml line:     kind: directory",
    );
  });

  test("the registry file schema refuses an entry without root_path", () => {
    const result = ProjectRegistryFileSchema.safeParse({
      projects: [{ project_id: "s", kind: "scratch" }],
    });
    expect(result.success).toBe(false);
  });
});

describe("findProjectIdByCwd", () => {
  function registry(entries: ResolvedProjectEntry[]): ProjectRegistry {
    return new ProjectRegistry(new Map(entries.map((e) => [e.project_id, e])));
  }

  test("never matches a non-git root", () => {
    const root = mkdir("penumbra-kind-cwd-");
    const sub = join(root, "notes");
    mkdirSync(sub);
    const r = registry([{ project_id: "docs", kind: "directory", root_path: root }]);
    expect(findProjectIdByCwd(r, root)).toBeUndefined();
    expect(findProjectIdByCwd(r, sub)).toBeUndefined();
  });

  test("an explicit kind git root still matches", () => {
    const root = mkdir("penumbra-kind-cwd-git-");
    const r = registry([{ project_id: "app", kind: "git", root_path: root }]);
    expect(findProjectIdByCwd(r, root)).toBe("app");
  });

  test("a git root around a non-git root still matches", () => {
    const outer = mkdir("penumbra-kind-cwd-outer-");
    const inner = join(outer, "inner");
    mkdirSync(inner);
    const r = registry([
      { project_id: "app", root_path: outer },
      { project_id: "docs", kind: "directory", root_path: inner },
    ]);
    expect(findProjectIdByCwd(r, inner)).toBe("app");
  });
});
