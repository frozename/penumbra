import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { hooklessGitEnv } from "../worktree/git-hooks.js";
import { ATTRIBUTION_ADDITIVE_COLUMNS, ensureAttributionIndexes } from "./attribution-columns.js";
import {
  ensureIdempotencyIndexes,
  HANDOFFS_IDEMPOTENCY_COLUMNS,
  TASKS_IDEMPOTENCY_COLUMNS,
} from "./idempotency-columns.js";
import { DbMeta } from "./meta.js";
import { ensureRegisteredProjectsTable } from "./registered-projects.js";
import { addColumnsIfMissing, applySchema, SCHEMA_VERSION } from "./schema.js";
import { ensureShadowPairsTable } from "./shadow-pairs.js";
import { WORKSPACE_CONTEXT_ADDITIVE_COLUMNS } from "./workspace-context-column.js";

export const ALLOW_MIGRATE_ENV = "PENUMBRA_ALLOW_MIGRATE";
export const SCHEMA_CUTOVER_RUNBOOK = "docs/operations/schema-49-cutover.md";

const COMMIT_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

export const DEFAULT_SOURCE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

export interface MigrationGate {
  env: Record<string, string | undefined>;
  resolveBuildCommit?: () => string | null;
}

export interface MigrateOpts {
  embeddingDim: number;
  migrationGate?: MigrationGate;
}

function normalizeCommit(value: string): string {
  return value.trim().toLowerCase();
}

export function resolveBuildCommit(sourceRoot: string = DEFAULT_SOURCE_ROOT): string | null {
  try {
    const stamped = normalizeCommit(readFileSync(resolve(sourceRoot, "BUILD_COMMIT"), "utf8"));
    if (COMMIT_PATTERN.test(stamped)) return stamped;
  } catch {
    // ENOENT or unreadable stamp: fall through to git.
  }
  try {
    const head = normalizeCommit(
      execFileSync("git", ["-C", sourceRoot, "rev-parse", "HEAD"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5000,
        env: hooklessGitEnv(),
      }),
    );
    if (COMMIT_PATTERN.test(head)) return head;
  } catch {
    return null;
  }
  return null;
}

function assertSchemaBumpAllowed(
  from: number,
  gate: MigrationGate,
  to: number,
  runbook: string,
): void {
  const resolveBuild = gate.resolveBuildCommit ?? ((): string | null => resolveBuildCommit());
  const commit = resolveBuild();
  const given = gate.env[ALLOW_MIGRATE_ENV]?.trim().toLowerCase() ?? "";
  const prefix = `refusing schema_version ${String(from)} -> ${String(to)} migration: `;
  const suffix = (named: string): string =>
    ` Schema changes go through ${runbook}; set ${ALLOW_MIGRATE_ENV}=${named} only inside that window.`;
  if (given === "") {
    throw new Error(
      `${prefix}${ALLOW_MIGRATE_ENV} is not set.${suffix(commit ?? "<this build's full commit>")}`,
    );
  }
  if (commit === null) {
    throw new Error(
      `${prefix}this build's commit could not be determined (no BUILD_COMMIT stamp and git rev-parse HEAD failed).${suffix("<this build's full commit>")}`,
    );
  }
  if (given !== commit) {
    throw new Error(
      `${prefix}${ALLOW_MIGRATE_ENV}=${given} does not match this build (${commit}).${suffix("<this build's full commit>")}`,
    );
  }
}

// Runs one step in a transaction. Every statement in `body` must be a no-op on a
// store that already has the step's objects, and the stamp is only ever raised:
// re-running a step on a store at or past its `to` changes nothing.
function applyStep(db: Database, to: number, body: () => void): void {
  db.run("BEGIN");
  try {
    body();
    const stamped = readStampedSchemaVersion(db);
    if (stamped === undefined || stamped < to) new DbMeta(db).set("schema_version", String(to));
    db.run("COMMIT");
  } catch (err) {
    db.run("ROLLBACK");
    throw err;
  }
}

function applySchema49To50(db: Database): void {
  applyStep(db, 50, () => {
    for (const table of ["handoffs", "tasks"]) {
      addColumnsIfMissing(db, table, ATTRIBUTION_ADDITIVE_COLUMNS);
    }
    addColumnsIfMissing(db, "handoffs", HANDOFFS_IDEMPOTENCY_COLUMNS);
    addColumnsIfMissing(db, "tasks", TASKS_IDEMPOTENCY_COLUMNS);
    ensureAttributionIndexes(db);
    ensureIdempotencyIndexes(db);
    ensureShadowPairsTable(db);
  });
}

function applySchema50To51(db: Database): void {
  applyStep(db, 51, () => {
    ensureRegisteredProjectsTable(db);
    addColumnsIfMissing(db, "handoffs", WORKSPACE_CONTEXT_ADDITIVE_COLUMNS);
  });
}

export interface MigrationStep {
  readonly from: number;
  readonly to: number;
  readonly apply: (db: Database) => void;
  readonly runbookAnchor: string;
}

// Every step runs, in order, on every migrate after applySchema, so each apply
// must be idempotent on a store already past its `to`.
export const MIGRATION_STEPS: readonly MigrationStep[] = [
  { from: 49, to: 50, apply: applySchema49To50, runbookAnchor: "schema-49-to-50-cutover" },
  { from: 50, to: 51, apply: applySchema50To51, runbookAnchor: "schema-50-to-51-cutover" },
];

function stepFrom(from: number | undefined): MigrationStep | undefined {
  return MIGRATION_STEPS.find((step) => step.from === from);
}

function runbookFor(from: number | undefined): string {
  const step = stepFrom(from);
  return step === undefined
    ? SCHEMA_CUTOVER_RUNBOOK
    : `${SCHEMA_CUTOVER_RUNBOOK}#${step.runbookAnchor}`;
}

function runStep(db: Database, from: number, to: number, gate: MigrationGate): void {
  const stamped = readStampedSchemaVersion(db);
  const step = stepFrom(from);
  if (step?.to !== to || stamped !== from) {
    throw new Error(
      `refusing schema_version ${String(stamped)} -> ${String(to)} migration: expected schema ${String(from)}`,
    );
  }
  assertSchemaBumpAllowed(from, gate, to, runbookFor(from));
  step.apply(db);
}

export function migrateSchema49To50(db: Database, gate: MigrationGate): void {
  runStep(db, 49, 50, gate);
}

export function migrateSchema50To51(db: Database, gate: MigrationGate): void {
  runStep(db, 50, 51, gate);
}

export function assertEmbedderDim(db: Database, embedderDim: number, embedderName?: string): void {
  const meta = new DbMeta(db);
  const storedDim = meta.getNumber("embedding_dim");
  if (storedDim === undefined || storedDim === embedderDim) return;
  const name = embedderName ?? "unknown";
  throw new Error(
    `embedding dim mismatch: embedder '${name}' produces ${String(embedderDim)}-dim vectors but the store is ${String(storedDim)}-dim. Re-embed the corpus or fix PENUMBRA_EMBEDDINGS_DIM.`,
  );
}

function readStampedSchemaVersion(db: Database): number | undefined {
  const hasMeta = db
    .query<
      { name: string },
      []
    >("SELECT name FROM sqlite_master WHERE type='table' AND name='db_meta'")
    .get();
  if (!hasMeta) return undefined;
  return new DbMeta(db).getNumber("schema_version");
}

// applySchema is forward-only: it can add tables/columns but never removes the
// ones a newer build introduced, and a newer build may depend on constraints
// this one cannot express. Refusing beats silently re-stamping the store to an
// older version and corrupting a database an upgraded daemon still owns.
export function assertSchemaNotNewer(db: Database): void {
  const stamped = readStampedSchemaVersion(db);
  if (stamped === undefined || stamped <= SCHEMA_VERSION) return;
  throw new Error(
    `schema_version ${String(stamped)} is newer than this build supports (${String(SCHEMA_VERSION)}). ` +
      `Upgrade penumbra to a build that knows schema ${String(stamped)}; refusing to migrate.`,
  );
}

export function migrate(db: Database, opts: MigrateOpts): void {
  assertSchemaNotNewer(db);
  const stamped = readStampedSchemaVersion(db);
  if (stamped !== undefined && stamped < SCHEMA_VERSION) {
    const runbook = runbookFor(stamped);
    if (opts.migrationGate === undefined) {
      throw new Error(
        `refusing schema_version ${String(stamped)} -> ${String(SCHEMA_VERSION)} migration: ${ALLOW_MIGRATE_ENV} is not set. ` +
          `Schema changes go through ${runbook}; set ${ALLOW_MIGRATE_ENV}=<this build's full commit> only inside that window.`,
      );
    }
    assertSchemaBumpAllowed(stamped, opts.migrationGate, SCHEMA_VERSION, runbook);
  }
  applySchema(db, { embeddingDim: opts.embeddingDim });
  for (const step of MIGRATION_STEPS) {
    if (step.to <= SCHEMA_VERSION) step.apply(db);
  }
  const meta = new DbMeta(db);
  const storedDim = meta.getNumber("embedding_dim");
  if (storedDim !== undefined && storedDim !== opts.embeddingDim) {
    throw new Error(
      `embedding_dim mismatch: stored=${String(storedDim)} requested=${String(opts.embeddingDim)}. ` +
        `Run 'penumbra reembed' to change.`,
    );
  }
  meta.set("schema_version", String(SCHEMA_VERSION));
  meta.set("embedding_dim", String(opts.embeddingDim));
}
