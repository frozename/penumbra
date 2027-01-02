import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  composeProjectRegistry,
  gitRootOf,
  isKnownNonGitProject,
} from "@src/projects/composed-registry.js";
import { ProjectRegistry } from "@src/projects/registry.js";
import type { ResolvedProjectEntry } from "@src/projects/schema.js";

// In memory; registry-kind.test.ts covers the same kinds loaded from YAML.
function mixedEntries(): Map<string, ResolvedProjectEntry> {
  const entries: ResolvedProjectEntry[] = [
    { project_id: "app", root_path: "/srv/app" },
    { project_id: "docs", kind: "directory", root_path: "/srv/docs" },
    { project_id: "notes", kind: "scratch" } as unknown as ResolvedProjectEntry,
  ];
  return new Map(entries.map((e) => [e.project_id, e]));
}

function mixedRegistry(): ProjectRegistry {
  return new ProjectRegistry(mixedEntries());
}

describe("composeProjectRegistry (YAML only)", () => {
  test("get, has, list and size mirror the YAML registry", () => {
    const composed = composeProjectRegistry(mixedRegistry());
    expect(composed.size).toBe(3);
    expect(composed.has("docs")).toBe(true);
    expect(composed.has("missing")).toBe(false);
    expect(composed.get("app")?.root_path).toBe("/srv/app");
    expect(composed.get("missing")).toBeUndefined();
    expect(composed.list().map((e) => e.project_id)).toEqual(["app", "docs", "notes"]);
  });

  test("every entry is sourced from projects.yaml; an unknown id has no source", () => {
    const composed = composeProjectRegistry(mixedRegistry());
    expect(composed.source("app")).toBe("projects_yaml");
    expect(composed.source("notes")).toBe("projects_yaml");
    expect(composed.source("missing")).toBeUndefined();
  });

  test("git entries are dispatchable; non-git entries read flag_off", () => {
    const composed = composeProjectRegistry(mixedRegistry());
    expect(composed.dispatchable("app")).toEqual({ dispatchable: true });
    expect(composed.dispatchable("docs")).toEqual({ dispatchable: false, reason: "flag_off" });
    expect(composed.dispatchable("notes")).toEqual({ dispatchable: false, reason: "flag_off" });
    expect(composed.dispatchable("missing")).toBeUndefined();
  });

  test("an absent YAML registry composes to an empty registry", () => {
    const composed = composeProjectRegistry(undefined);
    expect(composed.size).toBe(0);
    expect(composed.list()).toEqual([]);
    expect(composed.has("app")).toBe(false);
  });
});

// A registry whose list() throws, as a registry that fails to load does.
// ProjectRegistry freezes itself, so the call count lives outside it.
function unlistableRegistry(): { yaml: ProjectRegistry; listCalls: () => number } {
  let calls = 0;
  const yaml = new (class extends ProjectRegistry {
    override list(): ReturnType<ProjectRegistry["list"]> {
      calls += 1;
      throw new Error("registry unavailable");
    }
  })(mixedEntries());
  return { yaml, listCalls: () => calls };
}

describe("composeProjectRegistry path checks are lazy", () => {
  // Kills: computing path refusals eagerly (calling list()) at compose time,
  // which made every start guard throw when the registry cannot be listed.
  test("composing and looking up an id never lists the registry without pathChecks", () => {
    const { yaml, listCalls } = unlistableRegistry();
    const composed = composeProjectRegistry(yaml);
    expect(composed.dispatchable("app")).toEqual({ dispatchable: true });
    expect(composed.dispatchable("docs")).toEqual({ dispatchable: false, reason: "flag_off" });
    expect(composed.pathRefusals()).toEqual([]);
    expect(listCalls()).toBe(0);
  });

  // Kills: running the path checks at compose time even when pathChecks is set.
  test("with pathChecks, composing does not list the registry until a verdict is asked", () => {
    const { yaml, listCalls } = unlistableRegistry();
    const composed = composeProjectRegistry(yaml, {
      pathChecks: {
        registrationRoots: [],
        homeDir: "/nonexistent-home",
        storageRoot: "/nonexistent-storage",
        configDir: "/nonexistent-config",
      },
    });
    expect(listCalls()).toBe(0);
    expect(() => composed.dispatchable("app")).toThrow("registry unavailable");
  });
});

describe("composeProjectRegistry path checks with a scratch entry", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  // Kills: passing a scratch entry (no root_path) into the overlap list, which
  // made the checks of every existing directory entry fail on it.
  test("a scratch entry is skipped; a real directory entry passes the checks", () => {
    const docs = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "composed-docs-")));
    dirs.push(docs);
    const entries: ResolvedProjectEntry[] = [
      { project_id: "docs", kind: "directory", root_path: docs },
      { project_id: "pad", kind: "scratch" },
    ];
    const composed = composeProjectRegistry(
      new ProjectRegistry(new Map(entries.map((e) => [e.project_id, e]))),
      {
        pathChecks: {
          registrationRoots: [],
          homeDir: "/nonexistent-home",
          storageRoot: "/nonexistent-storage",
          configDir: "/nonexistent-config",
        },
      },
    );
    expect(composed.pathRefusals()).toEqual([]);
    expect(composed.dispatchable("docs")).toEqual({ dispatchable: false, reason: "flag_off" });
    expect(composed.dispatchable("pad")).toEqual({ dispatchable: false, reason: "flag_off" });
  });
});

describe("git-root helpers", () => {
  test("gitRootOf answers only for git entries", () => {
    const composed = composeProjectRegistry(mixedRegistry());
    expect(gitRootOf(composed, "app")).toBe("/srv/app");
    expect(gitRootOf(composed, "docs")).toBeUndefined();
    expect(gitRootOf(composed, "notes")).toBeUndefined();
    expect(gitRootOf(composed, "missing")).toBeUndefined();
    expect(gitRootOf(undefined, "app")).toBeUndefined();
  });

  test("isKnownNonGitProject is true only for a registered non-git id", () => {
    const registry = mixedRegistry();
    expect(isKnownNonGitProject(registry, "docs")).toBe(true);
    expect(isKnownNonGitProject(registry, "notes")).toBe(true);
    expect(isKnownNonGitProject(registry, "app")).toBe(false);
    expect(isKnownNonGitProject(registry, "missing")).toBe(false);
    expect(isKnownNonGitProject(registry, null)).toBe(false);
    expect(isKnownNonGitProject(registry, undefined)).toBe(false);
    expect(isKnownNonGitProject(undefined, "docs")).toBe(false);
  });
});
