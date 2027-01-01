import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { composeProjectRegistry } from "@src/projects/composed-registry.js";
import {
  checkRegistrationPath,
  type RegistrationPathContext,
  type RegistrationPathRefusalCode,
} from "@src/projects/registration-checks.js";
import { ProjectRegistry } from "@src/projects/registry.js";
import type { ResolvedProjectEntry } from "@src/projects/schema.js";

let base: string;

// Layout under one temp dir:
//   home/                      the injected home directory
//   home/inputs/               a registration root below home
//   storage/ config/ ws/       the daemon's own paths
//   outside/                   not under any registration root
//   proj/other/                another project's root (+ -worktrees base)
function context(overrides: Partial<RegistrationPathContext> = {}): RegistrationPathContext {
  return {
    registrationRoots: [join(base, "home", "inputs")],
    homeDir: join(base, "home"),
    storageRoot: join(base, "storage"),
    configDir: join(base, "config"),
    workspacesRoot: join(base, "ws"),
    projects: [{ project_id: "other", root_path: join(base, "proj", "other") }],
    ...overrides,
  };
}

function dir(...parts: string[]): string {
  const p = join(base, ...parts);
  mkdirSync(p, { recursive: true });
  return p;
}

beforeEach((): void => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "penumbra-registration-checks-")));
  for (const d of ["home/inputs", "proj/other", "storage", "config", "ws", "outside"]) dir(d);
});

afterEach((): void => {
  rmSync(base, { recursive: true, force: true });
});

function refusalOf(path: string, ctx = context(), self?: string): RegistrationPathRefusalCode {
  const result = checkRegistrationPath(path, ctx, { self_project_id: self });
  if (result.ok) throw new Error(`expected a refusal for ${path}`);
  return result.code;
}

describe("checkRegistrationPath accepts", (): void => {
  test("a plain directory strictly inside a registration root below home", (): void => {
    const p = dir("home", "inputs", "brief");
    const result = checkRegistrationPath(p, context());
    expect(result).toEqual({ ok: true, canonical_root_path: p });
  });

  test("a symlink that resolves inside a registration root, stored as its realpath", (): void => {
    const target = dir("home", "inputs", "real");
    const link = join(base, "outside", "link");
    symlinkSync(target, link);
    expect(checkRegistrationPath(link, context())).toEqual({
      ok: true,
      canonical_root_path: target,
    });
  });

  test("a retry of the same project ignores its own root", (): void => {
    const own = dir("home", "inputs", "mine");
    const ctx = context({ projects: [{ project_id: "mine", root_path: own }] });
    expect(checkRegistrationPath(own, ctx, { self_project_id: "mine" }).ok).toBe(true);
    expect(refusalOf(own, ctx)).toBe("root_path_overlaps_project");
  });
});

describe("checkRegistrationPath refuses", (): void => {
  const cases: [string, () => string, RegistrationPathRefusalCode][] = [
    [
      "a missing path",
      (): string => join(base, "home", "inputs", "nope"),
      "root_path_unresolvable",
    ],
    [
      "a file",
      (): string => {
        const f = join(base, "home", "inputs", "file.txt");
        writeFileSync(f, "x");
        return f;
      },
      "root_path_not_a_directory",
    ],
    [
      "a path outside every root",
      (): string => join(base, "outside"),
      "root_path_outside_registration_roots",
    ],
    [
      "a registration root itself",
      (): string => join(base, "home", "inputs"),
      "root_path_outside_registration_roots",
    ],
    [
      "a symlink that escapes the registration roots",
      (): string => {
        const link = join(base, "home", "inputs", "escape");
        symlinkSync(join(base, "outside"), link);
        return link;
      },
      "root_path_outside_registration_roots",
    ],
    ["exactly /", (): string => "/", "root_path_protected"],
    ["exactly home", (): string => join(base, "home"), "root_path_protected"],
    ["an ancestor of home", (): string => base, "root_path_protected"],
    ["the storage root", (): string => join(base, "storage"), "root_path_overlaps_daemon_path"],
    [
      "a path inside the config dir",
      (): string => dir("config", "sub"),
      "root_path_overlaps_daemon_path",
    ],
    [
      "a path inside the workspaces root",
      (): string => dir("ws", "p", "h"),
      "root_path_overlaps_daemon_path",
    ],
    [
      "another project's root",
      (): string => join(base, "proj", "other"),
      "root_path_overlaps_project",
    ],
    [
      "a path inside another project",
      (): string => dir("proj", "other", "sub"),
      "root_path_overlaps_project",
    ],
    [
      "a path inside another project's worktree base",
      (): string => dir("proj", "other-worktrees", "wt"),
      "root_path_overlaps_project",
    ],
    [
      "another project's worktree base itself",
      (): string => dir("proj", "other-worktrees"),
      "root_path_overlaps_project",
    ],
    [
      "another project's controller worktree base itself",
      (): string => dir("proj", "other-controller-worktrees"),
      "root_path_overlaps_project",
    ],
    [
      "a path inside another project's controller worktree base",
      (): string => dir("proj", "other-controller-worktrees", "wt"),
      "root_path_overlaps_project",
    ],
    [
      "a directory with a .git entry",
      (): string => {
        const p = dir("home", "inputs", "repo");
        writeFileSync(join(p, ".git"), "gitdir: elsewhere\n");
        return p;
      },
      "root_path_in_git_work_tree",
    ],
    [
      "a path with .git in an ancestor",
      (): string => {
        dir("home", "inputs", "checkout", ".git");
        return dir("home", "inputs", "checkout", "docs");
      },
      "root_path_in_git_work_tree",
    ],
  ];

  for (const [name, make, code] of cases) {
    test(`${name} (${code})`, (): void => {
      expect(refusalOf(make())).toBe(code);
    });
  }

  test("a path containing a daemon path, even inside a registration root", (): void => {
    const ctx = context({ storageRoot: join(base, "home", "inputs", "wrap", "storage") });
    expect(refusalOf(dir("home", "inputs", "wrap"), ctx)).toBe("root_path_overlaps_daemon_path");
  });

  test("a path containing the config dir or the workspaces root", (): void => {
    const wrap = join(base, "home", "inputs", "wrap");
    const config = context({ configDir: join(wrap, "config") });
    expect(refusalOf(dir("home", "inputs", "wrap"), config)).toBe("root_path_overlaps_daemon_path");
    const ws = context({ workspacesRoot: join(wrap, "ws") });
    expect(refusalOf(wrap, ws)).toBe("root_path_overlaps_daemon_path");
  });

  test("a path containing another project's worktree base", (): void => {
    const outer = join(base, "home", "inputs", "outer");
    const ctx = context({
      projects: [
        { project_id: "p", root_path: join(base, "proj", "p"), worktree_base: join(outer, "wt") },
      ],
    });
    expect(refusalOf(dir("home", "inputs", "outer"), ctx)).toBe("root_path_overlaps_project");
  });

  test("a path containing another project's root", (): void => {
    const ctx = context({
      projects: [{ project_id: "nested", root_path: join(base, "home", "inputs", "outer", "in") }],
    });
    expect(refusalOf(dir("home", "inputs", "outer"), ctx)).toBe("root_path_overlaps_project");
  });

  test("a daemon path that does not exist yet still matches through its realpath'd parent", (): void => {
    const ctx = context({ workspacesRoot: join(base, "home", "inputs", "later-ws") });
    const p = dir("home", "inputs", "later-ws");
    expect(refusalOf(p, ctx)).toBe("root_path_overlaps_daemon_path");
  });

  test("a storage root given through a symlink matches its real path", (): void => {
    const real = dir("home", "inputs", "real-storage");
    const alias = join(base, "outside", "storage-alias");
    symlinkSync(real, alias);
    expect(refusalOf(real, context({ storageRoot: alias }))).toBe("root_path_overlaps_daemon_path");
    expect(
      refusalOf(dir("home", "inputs", "real-storage", "sub"), context({ storageRoot: alias })),
    ).toBe("root_path_overlaps_daemon_path");
  });

  test("a project root given through a symlink matches its real path", (): void => {
    const real = dir("home", "inputs", "real-proj");
    const alias = join(base, "outside", "proj-alias");
    symlinkSync(real, alias);
    const ctx = context({ projects: [{ project_id: "aliased", root_path: alias }] });
    expect(refusalOf(real, ctx)).toBe("root_path_overlaps_project");
  });

  test("a missing daemon path under a symlinked parent matches through the parent's realpath", (): void => {
    const realParent = dir("home", "inputs", "real-parent");
    const aliasParent = join(base, "outside", "parent-alias");
    symlinkSync(realParent, aliasParent);
    const ctx = context({ workspacesRoot: join(aliasParent, "not-yet", "ws") });
    expect(refusalOf(dir("home", "inputs", "real-parent", "not-yet"), ctx)).toBe(
      "root_path_overlaps_daemon_path",
    );
  });

  test("a home or registration root given through a symlink is resolved", (): void => {
    const alias = join(base, "outside", "home-alias");
    symlinkSync(join(base, "home"), alias);
    expect(refusalOf(join(base, "home"), context({ homeDir: alias }))).toBe("root_path_protected");
    const rootAlias = join(base, "outside", "inputs-alias");
    symlinkSync(join(base, "home", "inputs"), rootAlias);
    const p = dir("home", "inputs", "via-alias");
    expect(checkRegistrationPath(p, context({ registrationRoots: [rootAlias] })).ok).toBe(true);
  });

  test("a path that vanishes between realpath and stat is unresolvable, not a throw", (): void => {
    const p = dir("home", "inputs", "racy");
    const racyFs = {
      realpath: (q: string): string => realpathSync(q),
      isDirectory: (): boolean => {
        throw new Error("ENOENT");
      },
      exists: (): boolean => false,
    };
    expect(checkRegistrationPath(p, context(), {}, racyFs)).toMatchObject({
      ok: false,
      code: "root_path_unresolvable",
    });
  });

  test("every directory when no registration root is configured (D5: scratch only)", (): void => {
    const p = dir("home", "inputs", "brief");
    expect(refusalOf(p, context({ registrationRoots: [] }))).toBe(
      "root_path_outside_registration_roots",
    );
  });

  test("a registration root check can be skipped for operator-written entries", (): void => {
    const p = dir("outside", "plain");
    expect(checkRegistrationPath(p, context(), { requireRegistrationRoot: false }).ok).toBe(true);
    expect(
      checkRegistrationPath(join(base, "storage"), context(), { requireRegistrationRoot: false }),
    ).toMatchObject({ ok: false, code: "root_path_overlaps_daemon_path" });
  });

  test("a refusal carries a message naming the rule", (): void => {
    const result = checkRegistrationPath(join(base, "storage"), context());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("storage root");
  });
});

describe("composed registry path checks on YAML directory entries", (): void => {
  function yaml(entries: ResolvedProjectEntry[]): ProjectRegistry {
    return new ProjectRegistry(new Map(entries.map((e) => [e.project_id, e])));
  }

  function pathChecks(): Omit<RegistrationPathContext, "projects"> {
    const { projects: _projects, ...rest } = context();
    return rest;
  }

  test("a directory entry overlapping the storage root is reported and not dispatchable", (): void => {
    const registry = yaml([
      { project_id: "app", root_path: join(base, "proj", "other") },
      { project_id: "leaky", kind: "directory", root_path: dir("storage", "docs") },
      { project_id: "brief", kind: "directory", root_path: dir("outside", "brief") },
    ]);
    const composed = composeProjectRegistry(registry, { pathChecks: pathChecks() });

    expect(composed.size).toBe(3);
    expect(composed.get("leaky")?.root_path).toBe(join(base, "storage", "docs"));
    expect(composed.dispatchable("leaky")).toEqual({
      dispatchable: false,
      reason: "root_unavailable",
    });
    const refusals = composed.pathRefusals();
    expect(refusals.map((r) => [r.project_id, r.code])).toEqual([
      ["leaky", "root_path_overlaps_daemon_path"],
    ]);
    expect(refusals[0]?.message).toContain("storage root");
    // An operator-written entry is not held to the registration roots.
    expect(composed.dispatchable("brief")).toEqual({ dispatchable: false, reason: "flag_off" });
    expect(composed.dispatchable("app")).toEqual({ dispatchable: true });
  });

  test("a directory entry overlapping another YAML project is refused; git entries are not checked", (): void => {
    const registry = yaml([
      { project_id: "app", root_path: dir("outside", "app") },
      { project_id: "inner", kind: "directory", root_path: dir("outside", "app", "docs") },
      { project_id: "missing-git", root_path: join(base, "nowhere") },
    ]);
    const composed = composeProjectRegistry(registry, { pathChecks: pathChecks() });
    expect(composed.pathRefusals().map((r) => [r.project_id, r.code])).toEqual([
      ["inner", "root_path_overlaps_project"],
    ]);
    expect(composed.dispatchable("missing-git")).toEqual({ dispatchable: true });
  });

  test("without path checks nothing is checked or reported", (): void => {
    const registry = yaml([
      { project_id: "leaky", kind: "directory", root_path: join(base, "storage") },
    ]);
    const composed = composeProjectRegistry(registry);
    expect(composed.pathRefusals()).toEqual([]);
    expect(composed.dispatchable("leaky")).toEqual({ dispatchable: false, reason: "flag_off" });
  });
});
