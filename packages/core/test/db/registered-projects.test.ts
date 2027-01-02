import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { migrate } from "@src/db/migrations.js";
import {
  ensureRegisteredProjectsTable,
  getRegisteredProject,
  insertRegisteredProject,
  listRegisteredProjects,
  REGISTERED_PROJECTS_MAX,
  type RegisteredProjectInsert,
  type RegisteredProjectRow,
  setRegisteredProjectDisabled,
} from "@src/db/registered-projects.js";
import { loadSqliteVec } from "@src/db/sqlite-vec.js";

if (process.platform === "darwin") {
  try {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  } catch {
    // already loaded by a sibling test file
  }
}

const HASH = "f".repeat(64);
const CREATED = "2027-01-01T00:00:00.000Z";

function store(): Database {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  return db;
}

function directory(projectId: string): RegisteredProjectInsert {
  return {
    project_id: projectId,
    kind: "directory",
    root_path: `/srv/inputs/${projectId}`,
    canonical_root_path: `/private/srv/inputs/${projectId}`,
    display_name: "Inputs",
    eligible_agents: ["seat-b", "seat-a"],
    attribution: { v: 1, workspace: "w-1", session: "s-1" },
    request_hash: HASH,
    created_at: CREATED,
  };
}

test("a directory registration round-trips every column", () => {
  const db = store();
  const result = insertRegisteredProject(db, directory("docs"));
  const expected: RegisteredProjectRow = {
    project_id: "docs",
    kind: "directory",
    root_path: "/srv/inputs/docs",
    canonical_root_path: "/private/srv/inputs/docs",
    display_name: "Inputs",
    eligible_agents: ["seat-b", "seat-a"],
    attribution: { v: 1, workspace: "w-1", session: "s-1" },
    request_hash: HASH,
    created_at: CREATED,
    updated_at: CREATED,
    disabled_at: null,
  };
  expect(result).toEqual({ status: "inserted", row: expected });
  expect(getRegisteredProject(db, "docs")).toEqual(expected);
  expect(listRegisteredProjects(db)).toEqual([expected]);
});

test("a scratch registration stores no root and no attribution", () => {
  const db = store();
  insertRegisteredProject(db, {
    project_id: "notes",
    kind: "scratch",
    root_path: null,
    canonical_root_path: null,
    eligible_agents: ["seat-a"],
    request_hash: HASH,
    created_at: CREATED,
  });
  expect(getRegisteredProject(db, "notes")).toMatchObject({
    kind: "scratch",
    root_path: null,
    canonical_root_path: null,
    display_name: null,
    attribution: null,
  });
});

test("a second insert for the same id keeps the first row and returns it", () => {
  const db = store();
  insertRegisteredProject(db, directory("docs"));
  const again = insertRegisteredProject(db, {
    ...directory("docs"),
    display_name: "Other",
    request_hash: "0".repeat(64),
  });
  expect(again.status).toBe("exists");
  expect(again.status === "exists" ? again.row.display_name : null).toBe("Inputs");
  expect(getRegisteredProject(db, "docs")?.request_hash).toBe(HASH);
});

test("get answers null for an unknown id", () => {
  expect(getRegisteredProject(store(), "absent")).toBeNull();
});

test("list orders rows by project_id", () => {
  const db = store();
  for (const id of ["c", "a", "b"]) insertRegisteredProject(db, directory(id));
  expect(listRegisteredProjects(db).map((row) => row.project_id)).toEqual(["a", "b", "c"]);
});

test("setDisabled stamps and clears disabled_at and bumps updated_at", () => {
  const db = store();
  insertRegisteredProject(db, directory("docs"));
  const disabled = setRegisteredProjectDisabled(db, "docs", {
    disabled_at: "2027-01-02T00:00:00.000Z",
    updated_at: "2027-01-02T00:00:00.000Z",
  });
  expect(disabled).toMatchObject({
    disabled_at: "2027-01-02T00:00:00.000Z",
    updated_at: "2027-01-02T00:00:00.000Z",
    created_at: CREATED,
  });
  const enabled = setRegisteredProjectDisabled(db, "docs", {
    disabled_at: null,
    updated_at: "2027-01-03T00:00:00.000Z",
  });
  expect(enabled).toMatchObject({ disabled_at: null, updated_at: "2027-01-03T00:00:00.000Z" });
  expect(
    setRegisteredProjectDisabled(db, "absent", { disabled_at: null, updated_at: CREATED }),
  ).toBeNull();
});

test("the table holds at most 256 rows and refuses only new ids past the cap", () => {
  expect(REGISTERED_PROJECTS_MAX).toBe(256);
  const db = store();
  for (let i = 0; i < REGISTERED_PROJECTS_MAX; i += 1) {
    expect(insertRegisteredProject(db, directory(`p${String(i)}`)).status).toBe("inserted");
  }
  expect(insertRegisteredProject(db, directory("one-more"))).toEqual({ status: "cap_reached" });
  expect(getRegisteredProject(db, "one-more")).toBeNull();
  expect(insertRegisteredProject(db, directory("p0")).status).toBe("exists");
  expect(listRegisteredProjects(db)).toHaveLength(REGISTERED_PROJECTS_MAX);
});

test("a stored row with corrupt eligible_agents_json fails the read", () => {
  const db = store();
  insertRegisteredProject(db, directory("docs"));
  db.run("UPDATE registered_projects SET eligible_agents_json='not json' WHERE project_id='docs'");
  expect(() => getRegisteredProject(db, "docs")).toThrow(/registered project docs/);
});

test("ensureRegisteredProjectsTable is idempotent and leaves rows alone", () => {
  const db = store();
  insertRegisteredProject(db, directory("docs"));
  ensureRegisteredProjectsTable(db);
  ensureRegisteredProjectsTable(db);
  expect(listRegisteredProjects(db)).toHaveLength(1);
});
