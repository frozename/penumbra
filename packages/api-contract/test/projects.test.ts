import { describe, expect, test } from "bun:test";

import {
  API_CONTRACT_VERSION,
  CONTRACT_FEATURES,
  EXPECTED_OUTPUTS_MAX,
  PLATFORM_SUBSET,
  platformSubsetManifest,
  PROJECT_ERROR_CODES,
  PROJECT_NOT_DISPATCHABLE_REASONS,
  ProjectErrorCodeSchema,
  ProjectKindSchema,
  ProjectRefusalSchema,
  type ProjectRegistrationRequest,
  ProjectRegistrationRequestSchema,
  type ProjectView,
  ProjectViewSchema,
  RegistrableProjectKindSchema,
  RegistryProjectIdSchema,
  RelativeOutputPathSchema,
  SafeProjectIdSchema,
  WORKSPACE_SEED_LIMITS_DEFAULT,
  type WorkspaceContext,
  type WorkspaceContextPresented,
  WorkspaceContextPresentedSchema,
  WorkspaceContextSchema,
} from "../src/index.js";

const SHA = "a".repeat(64);
const ATTRIBUTION = { v: 1, workspace: "ws_1", session: "sess_1" } as const;

const scratchBody: ProjectRegistrationRequest = {
  project_id: "notes",
  kind: "scratch",
  eligible_agents: ["seat-a"],
};
const directoryBody: ProjectRegistrationRequest = {
  project_id: "q4-timings",
  kind: "directory",
  root_path: "/srv/inputs/q4",
  eligible_agents: ["seat-a", "seat-b"],
};

const context: WorkspaceContext = {
  v: 1,
  kind: "directory",
  project_id: "q4-timings",
  source_root: "/srv/inputs/q4",
  workspaces_root: "/srv/workspaces",
  expected_outputs: ["summary.csv", "report.md"],
  seed_limits: { max_bytes: 1073741824, max_files: 10000 },
  reconcile: "outputs",
  verify_sha256: null,
};

const view: ProjectView = {
  project_id: "q4-timings",
  kind: "directory",
  source: "registered",
  root_path: "/srv/inputs/q4",
  display_name: null,
  reconcile: { mode: "outputs", explicit: false },
  verify_declared: false,
  eligible_agents: ["seat-a"],
  dispatchable: true,
  not_dispatchable_reason: null,
  disabled_at: null,
  created_at: "2027-01-01T00:00:00.000Z",
  attribution: null,
};

function without(obj: object, key: string): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...obj };
  delete copy[key];
  return copy;
}

const CONTEXT_REQUIRED_KEYS = [
  "v",
  "kind",
  "project_id",
  "source_root",
  "workspaces_root",
  "expected_outputs",
  "seed_limits",
  "reconcile",
  "verify_sha256",
] as const;

describe("project kinds", () => {
  test("are git, directory and scratch; only directory and scratch are registrable", () => {
    expect(ProjectKindSchema.options).toEqual(["git", "directory", "scratch"]);
    expect(RegistrableProjectKindSchema.options).toEqual(["directory", "scratch"]);
  });
});

describe("RegistryProjectIdSchema", () => {
  const cases: [string, boolean][] = [
    ["notes", true],
    ["q4-timings", true],
    ["a_b-9", true],
    ["a".repeat(64), true],
    ["a".repeat(65), false],
    ["", false],
    ["9notes", false],
    ["-notes", false],
    ["Notes", false],
    ["no.tes", false],
    ["no/tes", false],
    ["no:tes", false],
    ["..", false],
  ];
  for (const [id, ok] of cases) {
    test(`${ok ? "accepts" : "refuses"} ${JSON.stringify(id)}`, () => {
      expect(RegistryProjectIdSchema.safeParse(id).success).toBe(ok);
    });
  }

  test("is stricter than SafeProjectIdSchema: every id it accepts, the safe schema accepts", () => {
    for (const [id, ok] of cases) {
      if (ok) expect(SafeProjectIdSchema.safeParse(id).success).toBe(true);
    }
    for (const id of ["Notes", "no.tes", "abc:packages/x"]) {
      expect(SafeProjectIdSchema.safeParse(id).success).toBe(true);
      expect(RegistryProjectIdSchema.safeParse(id).success).toBe(false);
    }
  });
});

describe("ProjectRegistrationRequestSchema", () => {
  test("accepts a scratch and a directory registration", () => {
    expect(ProjectRegistrationRequestSchema.parse(scratchBody)).toEqual(scratchBody);
    expect(ProjectRegistrationRequestSchema.parse(directoryBody)).toEqual(directoryBody);
  });

  test("accepts display_name and attribution", () => {
    const body = { ...scratchBody, display_name: "Notes", attribution: ATTRIBUTION };
    expect(ProjectRegistrationRequestSchema.parse(body)).toEqual(body);
  });

  test("requires root_path for directory and forbids it for scratch", () => {
    const { root_path: _root, ...noRoot } = directoryBody;
    expect(ProjectRegistrationRequestSchema.safeParse(noRoot).success).toBe(false);
    expect(
      ProjectRegistrationRequestSchema.safeParse({ ...scratchBody, root_path: "/srv/x" }).success,
    ).toBe(false);
  });

  test("refuses kind git and any unknown kind", () => {
    for (const kind of ["git", "files", ""]) {
      expect(ProjectRegistrationRequestSchema.safeParse({ ...scratchBody, kind }).success).toBe(
        false,
      );
    }
  });

  test("refuses every git-only field", () => {
    const gitOnly: Record<string, unknown> = {
      gh_repo: "owner/repo",
      remote: "origin",
      auto_rebase: true,
      package_manager: "bun",
      reconcile: "full",
      verify: { typecheck: ["bun", "run", "typecheck"] },
    };
    for (const [key, value] of Object.entries(gitOnly)) {
      expect(
        ProjectRegistrationRequestSchema.safeParse({ ...directoryBody, [key]: value }).success,
      ).toBe(false);
    }
  });

  test("refuses unknown keys", () => {
    for (const key of ["inference_scope", "agents", "extra"]) {
      expect(ProjectRegistrationRequestSchema.safeParse({ ...scratchBody, [key]: 1 }).success).toBe(
        false,
      );
    }
  });

  test("requires 1 to 32 eligible agents", () => {
    const agents = (n: number): string[] =>
      Array.from({ length: n }, (_, i) => `seat-${String(i)}`);
    const { eligible_agents: _agents, ...none } = scratchBody;
    expect(ProjectRegistrationRequestSchema.safeParse(none).success).toBe(false);
    for (const [n, ok] of [
      [0, false],
      [1, true],
      [32, true],
      [33, false],
    ] as const) {
      expect(
        ProjectRegistrationRequestSchema.safeParse({ ...scratchBody, eligible_agents: agents(n) })
          .success,
      ).toBe(ok);
    }
    for (const [name, ok] of [
      ["", false],
      ["a".repeat(128), true],
      ["a".repeat(129), false],
    ] as const) {
      expect(
        ProjectRegistrationRequestSchema.safeParse({ ...scratchBody, eligible_agents: [name] })
          .success,
      ).toBe(ok);
    }
  });

  test("refuses a bad project_id, a blank display_name and an oversized root_path", () => {
    for (const patch of [
      { project_id: "Notes" },
      { display_name: "   " },
      { display_name: "x".repeat(121) },
    ]) {
      expect(ProjectRegistrationRequestSchema.safeParse({ ...scratchBody, ...patch }).success).toBe(
        false,
      );
    }
    expect(
      ProjectRegistrationRequestSchema.safeParse({
        ...directoryBody,
        root_path: `/${"x".repeat(1024)}`,
      }).success,
    ).toBe(false);
  });
});

describe("ProjectViewSchema", () => {
  test("parses a registered view and a yaml git view", () => {
    expect(ProjectViewSchema.parse(view)).toEqual(view);
    const git: ProjectView = {
      ...view,
      project_id: "penumbra",
      kind: "git",
      source: "projects_yaml",
      reconcile: { mode: "git-only", explicit: false },
      eligible_agents: null,
      created_at: null,
    };
    expect(ProjectViewSchema.parse(git)).toEqual(git);
  });

  test("keeps fields it does not know, so a later field does not break a reader", () => {
    expect(ProjectViewSchema.parse({ ...view, later: 1 })).toMatchObject({ later: 1 });
  });

  test("refuses a view with a required field missing", () => {
    const required = Object.keys(view).filter((key) => key !== "attribution");
    expect(required).toContain("eligible_agents");
    expect(required).toContain("dispatchable");
    for (const key of required) {
      expect(ProjectViewSchema.safeParse(without(view, key)).success).toBe(false);
    }
    for (const key of ["mode", "explicit"]) {
      expect(
        ProjectViewSchema.safeParse({ ...view, reconcile: without(view.reconcile, key) }).success,
      ).toBe(false);
    }
    expect(ProjectViewSchema.safeParse(without(view, "attribution")).success).toBe(true);
  });

  test("refuses an unknown source, reconcile mode or not-dispatchable reason", () => {
    for (const patch of [
      { source: "api" },
      { reconcile: { mode: "partial", explicit: true } },
      { not_dispatchable_reason: "paused" },
    ]) {
      expect(ProjectViewSchema.safeParse({ ...view, ...patch }).success).toBe(false);
    }
  });

  test("the not-dispatchable reasons are flag_off, disabled, shadowed and root_unavailable", () => {
    expect(PROJECT_NOT_DISPATCHABLE_REASONS).toEqual([
      "flag_off",
      "disabled",
      "shadowed",
      "root_unavailable",
    ]);
  });
});

describe("RelativeOutputPathSchema", () => {
  const cases: [string, boolean][] = [
    ["report.md", true],
    ["out/summary.csv", true],
    ["a".repeat(256), true],
    ["a".repeat(257), false],
    ["", false],
    ["/abs.md", false],
    ["../up.md", false],
    ["a/../b.md", false],
    ["./a.md", false],
    ["a//b.md", false],
    ["a/", false],
    ["a\\b.md", false],
    ["a\0b.md", false],
    ["*.md", false],
    ["out/?.csv", false],
    ["out/[ab].csv", false],
    ["out/{a,b}.csv", false],
    ["report[1].md", false],
  ];
  for (const [path, ok] of cases) {
    test(`${ok ? "accepts" : "refuses"} ${JSON.stringify(path.slice(0, 20))}`, () => {
      expect(RelativeOutputPathSchema.safeParse(path).success).toBe(ok);
    });
  }
});

describe("WorkspaceContextSchema", () => {
  test("parses a directory and a scratch context", () => {
    expect(WorkspaceContextSchema.parse(context)).toEqual(context);
    const scratch: WorkspaceContext = {
      ...context,
      kind: "scratch",
      project_id: "notes",
      source_root: null,
    };
    expect(WorkspaceContextSchema.parse(scratch)).toEqual(scratch);
  });

  test("refuses a context with a required field missing", () => {
    for (const key of CONTEXT_REQUIRED_KEYS) {
      expect(WorkspaceContextSchema.safeParse(without(context, key)).success).toBe(false);
    }
    for (const key of ["max_bytes", "max_files"]) {
      expect(
        WorkspaceContextSchema.safeParse({
          ...context,
          seed_limits: without(context.seed_limits, key),
        }).success,
      ).toBe(false);
    }
  });

  test("refuses unknown fields, at the top and in seed_limits", () => {
    expect(WorkspaceContextSchema.safeParse({ ...context, later: 1 }).success).toBe(false);
    expect(
      WorkspaceContextSchema.safeParse({
        ...context,
        seed_limits: { ...context.seed_limits, max_depth: 3 },
      }).success,
    ).toBe(false);
  });

  test("refuses another version, kind git and an unsafe project id", () => {
    for (const patch of [{ v: 2 }, { kind: "git" }, { project_id: "Q4" }]) {
      expect(WorkspaceContextSchema.safeParse({ ...context, ...patch }).success).toBe(false);
    }
  });

  test("a directory context names its source; a scratch context has none", () => {
    expect(WorkspaceContextSchema.safeParse({ ...context, source_root: null }).success).toBe(false);
    expect(
      WorkspaceContextSchema.safeParse({ ...context, kind: "scratch", source_root: "/srv/x" })
        .success,
    ).toBe(false);
  });

  test("full needs a verify digest; off and outputs take either", () => {
    expect(WorkspaceContextSchema.safeParse({ ...context, reconcile: "full" }).success).toBe(false);
    expect(
      WorkspaceContextSchema.safeParse({ ...context, reconcile: "full", verify_sha256: SHA })
        .success,
    ).toBe(true);
    for (const reconcile of ["off", "outputs"]) {
      expect(WorkspaceContextSchema.safeParse({ ...context, reconcile }).success).toBe(true);
    }
    for (const reconcile of ["git-only", "partial"]) {
      expect(WorkspaceContextSchema.safeParse({ ...context, reconcile }).success).toBe(false);
    }
    for (const verify_sha256 of ["A".repeat(64), "a".repeat(63), "a".repeat(65)]) {
      expect(
        WorkspaceContextSchema.safeParse({ ...context, reconcile: "full", verify_sha256 }).success,
      ).toBe(false);
    }
  });

  test("takes at most 32 exact expected outputs", () => {
    const outputs = (n: number): string[] =>
      Array.from({ length: n }, (_, i) => `out-${String(i)}.md`);
    expect(EXPECTED_OUTPUTS_MAX).toBe(32);
    expect(
      WorkspaceContextSchema.safeParse({ ...context, expected_outputs: outputs(32) }).success,
    ).toBe(true);
    expect(
      WorkspaceContextSchema.safeParse({ ...context, expected_outputs: outputs(33) }).success,
    ).toBe(false);
    expect(
      WorkspaceContextSchema.safeParse({ ...context, expected_outputs: ["*.md"] }).success,
    ).toBe(false);
  });

  test("seed limits are positive integers and default to 1 GiB and 10,000 files", () => {
    expect(WORKSPACE_SEED_LIMITS_DEFAULT).toEqual({ max_bytes: 1073741824, max_files: 10000 });
    for (const seed_limits of [
      { max_bytes: 0, max_files: 1 },
      { max_bytes: 1.5, max_files: 1 },
      { max_bytes: 1, max_files: 0 },
      { max_bytes: 1, max_files: 1.5 },
      { max_bytes: -1, max_files: 1 },
    ]) {
      expect(WorkspaceContextSchema.safeParse({ ...context, seed_limits }).success).toBe(false);
    }
  });
});

describe("WorkspaceContextPresentedSchema", () => {
  const presented: WorkspaceContextPresented = {
    ...context,
    attempt: 1,
    attempt_dir: "/srv/workspaces/q4-timings/h_1/attempt-1",
    ready_at: null,
  };

  test("adds attempt, attempt_dir and ready_at to the context", () => {
    expect(WorkspaceContextPresentedSchema.parse(presented)).toEqual(presented);
    const ready: WorkspaceContextPresented = { ...presented, ready_at: "2027-01-01T00:00:00.000Z" };
    expect(WorkspaceContextPresentedSchema.parse(ready)).toEqual(ready);
  });

  test("requires the three presented fields and a positive attempt", () => {
    for (const key of ["attempt", "attempt_dir", "ready_at"] as const) {
      const { [key]: _dropped, ...rest } = presented;
      expect(WorkspaceContextPresentedSchema.safeParse(rest).success).toBe(false);
    }
    for (const attempt of [0, 1.5, -1]) {
      expect(WorkspaceContextPresentedSchema.safeParse({ ...presented, attempt }).success).toBe(
        false,
      );
    }
  });

  test("refuses a presented context with a stored field missing", () => {
    for (const key of CONTEXT_REQUIRED_KEYS) {
      expect(WorkspaceContextPresentedSchema.safeParse(without(presented, key)).success).toBe(
        false,
      );
    }
  });

  test("is a loose read shape: keeps later fields, at the top and in seed_limits", () => {
    expect(WorkspaceContextPresentedSchema.parse({ ...presented, later: 1 })).toMatchObject({
      later: 1,
    });
    const seed_limits = { ...presented.seed_limits, max_depth: 3 };
    expect(WorkspaceContextPresentedSchema.parse({ ...presented, seed_limits })).toMatchObject({
      seed_limits: { max_depth: 3 },
    });
    expect(
      WorkspaceContextPresentedSchema.safeParse({
        ...presented,
        seed_limits: { ...presented.seed_limits, max_files: 0 },
      }).success,
    ).toBe(false);
  });

  test("keeps the context rules", () => {
    expect(
      WorkspaceContextPresentedSchema.safeParse({ ...presented, reconcile: "full" }).success,
    ).toBe(false);
  });
});

describe("project error codes", () => {
  test("name every typed refusal and worker failure of the design", () => {
    expect<string[]>([...PROJECT_ERROR_CODES].sort()).toEqual(
      [
        "agent_not_eligible_for_project",
        "field_unsupported_for_kind",
        "land_unsupported_for_kind",
        "not_a_git_workspace",
        "project_id_conflict",
        "project_kind_unsupported",
        "project_managed_by_file",
        "project_not_dispatchable",
        "registration_disabled",
        "unknown_agent",
        "workspace_capable_worker_unavailable",
        "workspace_context_missing",
        "workspace_disk_full",
        "workspace_lineage_project_mismatch",
        "workspace_root_mismatch",
        "workspace_root_unavailable",
        "workspace_seed_too_large",
        "workspace_source_changed",
        "workspace_worker_not_capable",
      ].sort(),
    );
    expect(ProjectErrorCodeSchema.safeParse("project_exists").success).toBe(false);
  });

  test("a refusal carries its code, and a not-dispatchable refusal its reason", () => {
    expect(
      ProjectRefusalSchema.parse({
        error: { code: "project_not_dispatchable", message: "m", reason: "flag_off" },
      }),
    ).toEqual({ error: { code: "project_not_dispatchable", message: "m", reason: "flag_off" } });
    expect(
      ProjectRefusalSchema.parse({
        error: { code: "field_unsupported_for_kind", message: "m", field: "branch_base" },
      }).error.field,
    ).toBe("branch_base");
    expect(
      ProjectRefusalSchema.safeParse({ error: { code: "project_exists", message: "m" } }).success,
    ).toBe(false);
    for (const error of [{ code: "project_not_dispatchable" }, { message: "m" }]) {
      expect(ProjectRefusalSchema.safeParse({ error }).success).toBe(false);
    }
    expect(ProjectRefusalSchema.safeParse({}).success).toBe(false);
    expect(
      ProjectRefusalSchema.safeParse({
        error: { code: "project_not_dispatchable", message: "m", reason: "paused" },
      }).success,
    ).toBe(false);
  });
});

describe("contract version and platform subset", () => {
  test("the contract version moves to 0.12.0 with the project and workspace-context types", () => {
    expect(API_CONTRACT_VERSION).toBe("0.12.0");
  });

  test("adds no contract feature: nothing new is served yet", () => {
    expect(CONTRACT_FEATURES).not.toContain("non_git_projects" as never);
  });

  test("the platform subset does not take the new shapes, so its routes and schemas are unchanged", () => {
    expect(PLATFORM_SUBSET.some((route) => route.path.startsWith("/projects"))).toBe(false);
    const defs = JSON.stringify(platformSubsetManifest(API_CONTRACT_VERSION).$defs);
    for (const field of ["workspace_context", "eligible_agents", "non_git_projects"]) {
      expect(defs).not.toContain(field);
    }
  });
});
