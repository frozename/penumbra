import type { Database } from "bun:sqlite";

import { realpathSync } from "node:fs";
import { join } from "node:path";

import type { Policy } from "./delivery-policy.js";

import { checkSources } from "./chain-watch.js";
import { readPrivateJson } from "./delivery-policy.js";
import { excluded } from "./delivery-review.js";
import { hash, validateBody } from "./delivery-tree.js";

export interface CorrectionEntry {
  branch: string;
  check: string;
  expires: number;
  failedCommit: string;
  finding: string;
  job: string;
  nonce: string;
  number: number;
  project_id: string;
  regression: string;
  repo: string;
}

export interface CorrectionContext {
  policy: Policy;
  row: { id: string; repo: string; branch: string; number?: number; commit?: string };
  acceptance: string;
}

const keys =
  "branch,check,expires,failedCommit,finding,job,nonce,number,project_id,regression,repo";
const week = 7 * 86_400_000;

function passes(check: () => void): boolean {
  try {
    check();
    return true;
  } catch {
    return false;
  }
}

export function validFinding(text: unknown): text is string {
  if (typeof text !== "string") return false;
  const size = Buffer.byteLength(text);
  return (
    size >= 24 &&
    size <= 600 &&
    !/[\r\n]/.test(text) &&
    passes(() => {
      validateBody(text);
    }) &&
    !excluded(text) &&
    !/\b(?:approve|revise)\b/i.test(text) &&
    !text.includes("\x1b[") &&
    !/##\[|::error|```|~~~|:\/\//.test(text)
  );
}

function validRegression(text: unknown): text is string {
  if (typeof text !== "string") return false;
  const size = Buffer.byteLength(text);
  return (
    size >= 1 &&
    size <= 12000 &&
    !text.includes("\0") &&
    !text.includes("�") &&
    passes(() => {
      checkSources([["regression.test.ts", text]]);
    })
  );
}

function shaped(value: unknown, now: number): value is CorrectionEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const e = value as CorrectionEntry;
  return (
    Object.keys(e).sort().join(",") === keys &&
    typeof e.nonce === "string" &&
    /^[a-f0-9]{32}$/.test(e.nonce) &&
    typeof e.job === "string" &&
    /^[a-f0-9]{64}$/.test(e.job) &&
    typeof e.project_id === "string" &&
    /^[a-z][a-z0-9_-]*$/.test(e.project_id) &&
    typeof e.repo === "string" &&
    /^[a-z\d][a-z\d-]*\/[a-z\d][a-z\d._-]*$/i.test(e.repo) &&
    !e.repo.endsWith(".git") &&
    Number.isSafeInteger(e.number) &&
    e.number > 0 &&
    typeof e.branch === "string" &&
    /^feat\/scoped-[a-f0-9]{32}$/.test(e.branch) &&
    typeof e.failedCommit === "string" &&
    /^[a-f0-9]{40}$/.test(e.failedCommit) &&
    typeof e.check === "string" &&
    /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._+(),:/-]{0,119}$/u.test(e.check) &&
    e.check.trim() === e.check &&
    validFinding(e.finding) &&
    validRegression(e.regression) &&
    Number.isSafeInteger(e.expires) &&
    e.expires <= now + week
  );
}

function unique(values: string[]): boolean {
  return new Set(values).size === values.length;
}

export function loadCorrections(storageRoot: string, now = Date.now()): CorrectionEntry[] {
  const dir = join(realpathSync(storageRoot), "scoped-work");
  const entries = readPrivateJson(dir, "corrections.json", 65536, true);
  if (entries === undefined) return [];
  if (
    !Array.isArray(entries) ||
    entries.length > 7 ||
    !entries.every((e) => shaped(e, now)) ||
    !unique(entries.map((e) => e.job)) ||
    !unique(entries.map((e) => e.nonce)) ||
    !unique(entries.map((e) => [e.job, e.failedCommit, e.check].join(" ")))
  )
    throw new Error("Invalid correction authorizations");
  return entries.filter((e) => now < e.expires);
}

export function authorizationDigest(entry: CorrectionEntry): string {
  return hash(JSON.stringify(entry, Object.keys(entry).sort()));
}

function hasTable(db: Database, name: string): boolean {
  return !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

export function correctionsTable(db: Database): boolean {
  return hasTable(db, "delivery_corrections");
}

export function correctionChild(db: Database, id: string): string | undefined {
  if (!correctionsTable(db)) return;
  return db
    .query<
      { authorization: string },
      [string]
    >("SELECT authorization FROM delivery_corrections WHERE child=?")
    .get(id)?.authorization;
}

function revisionChild(db: Database, id: string): boolean {
  return (
    hasTable(db, "delivery_revisions") &&
    !!db.query("SELECT 1 FROM delivery_revisions WHERE child=?").get(id)
  );
}

export function validEntry(db: Database, e: CorrectionEntry, c: CorrectionContext): boolean {
  const { policy: p, row } = c;
  return (
    e.job === row.id &&
    e.project_id === p.project_id &&
    e.repo === p.repo &&
    e.repo === row.repo &&
    e.number === row.number &&
    e.branch === row.branch &&
    e.failedCommit === row.commit &&
    !!p.requiredChecks?.length &&
    p.requiredChecks.includes(e.check) &&
    hash(e.regression) !== hash(c.acceptance) &&
    !revisionChild(db, e.job) &&
    !correctionChild(db, e.job)
  );
}

export function liveCorrection(
  db: Database,
  storageRoot: string,
  c: CorrectionContext,
  now = Date.now(),
): CorrectionEntry | undefined {
  const e = loadCorrections(storageRoot, now).find((entry) => entry.job === c.row.id);
  return e && validEntry(db, e, c) ? e : undefined;
}

export function validateCorrection(db: Database, id: string): void {
  if (correctionChild(db, id)) throw new Error("Unvalidated correction child");
}
