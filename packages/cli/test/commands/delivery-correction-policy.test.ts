import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  authorizationDigest,
  correctionChild,
  type CorrectionContext,
  type CorrectionEntry,
  correctionsTable,
  liveCorrection,
  loadCorrections,
  validEntry,
  validFinding,
} from "@src/commands/delivery-correction-policy.js";
import type { Policy } from "@src/commands/delivery-policy.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const now = 1_800_000_000_000;
const day = 86_400_000;
const finding = "The duration helper returns seconds where milliseconds are expected.";
const acceptance = "import { test } from 'bun:test';\ntest('accepts', () => {});\n";

function entry(override: Partial<CorrectionEntry> = {}): CorrectionEntry {
  return {
    branch: "feat/scoped-" + "c".repeat(32),
    check: "unit tests",
    expires: now + day,
    failedCommit: "d".repeat(40),
    finding,
    job: "e".repeat(64),
    nonce: "1".repeat(32),
    number: 42,
    project_id: "demo",
    regression: "import { test } from 'bun:test';\ntest('milliseconds', () => {});\n",
    repo: "example/demo",
    ...override,
  };
}

const policy: Policy = {
  project_id: "demo",
  root: "/srv/demo",
  repo: "example/demo",
  baseBranch: "main",
  login: "tester",
  commands: ["git diff --check"],
  jobs: ["e".repeat(64)],
  rules: [],
  requiredChecks: ["lint", "unit tests"],
};

const row = {
  id: "e".repeat(64),
  repo: "example/demo",
  number: 42,
  branch: "feat/scoped-" + "c".repeat(32),
  commit: "d".repeat(40),
};

function storage(): { root: string; file: string; set: (data: unknown) => void } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "correction-")));
  dirs.push(root);
  mkdirSync(join(root, "scoped-work"), { mode: 0o700 });
  const file = join(root, "scoped-work", "corrections.json");
  return {
    root,
    file,
    set: (data: unknown): void => {
      writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
    },
  };
}

function tables(db: Database): string[] {
  return db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
    .all()
    .map((t) => t.name);
}

test("authorization trust model and schema", () => {
  const s = storage();
  expect(loadCorrections(s.root, now)).toEqual([]);

  s.set([entry()]);
  expect(loadCorrections(s.root, now)).toEqual([entry()]);

  const target = join(s.root, "scoped-work", "target.json");
  writeFileSync(target, JSON.stringify([entry()]), { mode: 0o600 });
  rmSync(s.file);
  symlinkSync(target, s.file);
  expect(() => loadCorrections(s.root, now)).toThrow();
  rmSync(s.file);

  s.set([entry()]);
  chmodSync(s.file, 0o644);
  expect(() => loadCorrections(s.root, now)).toThrow();
  chmodSync(s.file, 0o600);

  const second = join(s.root, "scoped-work", "second.json");
  linkSync(s.file, second);
  expect(() => loadCorrections(s.root, now)).toThrow();
  rmSync(second);

  writeFileSync(s.file, JSON.stringify([entry()]).padEnd(65537, " "), { mode: 0o600 });
  expect(() => loadCorrections(s.root, now)).toThrow();

  const { nonce: _, ...missing } = entry();
  const invalid: unknown[] = [
    {},
    entry(),
    Array.from({ length: 8 }, (_, i) =>
      entry({ job: String(i).repeat(64), nonce: String(i).repeat(32) }),
    ),
    [{ ...entry(), extra: 1 }],
    [missing],
    [entry(), entry({ nonce: "2".repeat(32) })],
    [entry(), entry({ job: "f".repeat(64) })],
    [entry({ expires: now + 7 * day + 1 })],
    [entry({ expires: now + 0.5 })],
    [entry({ nonce: "A".repeat(32) })],
    [entry({ job: "e".repeat(63) })],
    [entry({ project_id: "Demo" })],
    [entry({ number: 0 })],
    [entry({ number: 1.5 })],
    [entry({ branch: "feat/other" })],
    [entry({ failedCommit: "d".repeat(39) })],
    [entry({ check: " unit tests" })],
    [entry({ check: "" })],
    [entry({ finding: "too short" })],
    [entry({ regression: "" })],
    [entry({ regression: "x".repeat(12001) })],
    [entry({ regression: "const a = 1;\0" })],
    [entry({ regression: "const token = 'sk-" + "a".repeat(20) + "';" })],
    [entry({ repo: "example/demo.git" })],
  ];
  for (const data of invalid) {
    s.set(data);
    expect(() => loadCorrections(s.root, now)).toThrow();
  }

  s.set([entry({ expires: now })]);
  expect(loadCorrections(s.root, now)).toEqual([]);
  s.set([entry({ expires: now + 7 * day })]);
  expect(loadCorrections(s.root, now)).toHaveLength(1);
  expect(loadCorrections(s.root, now + 7 * day)).toEqual([]);

  const db = new Database(":memory:");
  try {
    const context: CorrectionContext = { policy, row, acceptance };
    expect(validEntry(db, entry(), context)).toBe(true);
    const rejected: [CorrectionEntry, CorrectionContext][] = [
      [entry({ check: "integration" }), context],
      [entry(), { ...context, policy: { ...policy, requiredChecks: undefined } }],
      [entry({ repo: "example/other" }), context],
      [entry(), { ...context, policy: { ...policy, repo: "example/other" } }],
      [entry({ project_id: "other" }), context],
      [entry({ branch: "feat/scoped-" + "a".repeat(32) }), context],
      [entry({ number: 43 }), context],
      [entry({ failedCommit: "a".repeat(40) }), context],
      [entry({ job: "a".repeat(64) }), context],
      [entry(), { ...context, row: { ...row, commit: undefined } }],
      [entry(), { ...context, row: { ...row, number: undefined } }],
      [entry(), { ...context, acceptance: entry().regression }],
    ];
    for (const [e, c] of rejected) expect(validEntry(db, e, c)).toBe(false);
    expect(tables(db)).toEqual([]);
    expect(correctionsTable(db)).toBe(false);
    expect(correctionChild(db, row.id)).toBeUndefined();
    expect(tables(db)).toEqual([]);

    db.run("CREATE TABLE delivery_revisions(parent TEXT PRIMARY KEY,child TEXT NOT NULL UNIQUE)");
    db.run("INSERT INTO delivery_revisions VALUES(?,?)", ["a".repeat(64), row.id]);
    expect(validEntry(db, entry(), context)).toBe(false);
    db.run("DELETE FROM delivery_revisions");
    expect(validEntry(db, entry(), context)).toBe(true);

    db.run(
      "CREATE TABLE delivery_corrections(authorization TEXT PRIMARY KEY, job TEXT NOT NULL, child TEXT UNIQUE, evidence TEXT NOT NULL)",
    );
    expect(correctionsTable(db)).toBe(true);
    db.run("INSERT INTO delivery_corrections VALUES(?,?,?,?)", [
      "b".repeat(64),
      "a".repeat(64),
      row.id,
      "{}",
    ]);
    expect(correctionChild(db, row.id)).toBe("b".repeat(64));
    expect(validEntry(db, entry(), context)).toBe(false);
    db.run("DELETE FROM delivery_corrections");

    s.set([entry({ job: "a".repeat(64), nonce: "2".repeat(32) }), entry()]);
    expect(liveCorrection(db, s.root, context, now)).toEqual(entry());
    expect(liveCorrection(db, s.root, context, now + day)).toBeUndefined();
    s.set([entry({ failedCommit: "a".repeat(40) })]);
    expect(liveCorrection(db, s.root, context, now)).toBeUndefined();
    rmSync(s.file);
    expect(liveCorrection(db, s.root, context, now)).toBeUndefined();
    expect(tables(db)).toEqual(["delivery_revisions", "delivery_corrections"]);
  } finally {
    db.close();
  }

  const reordered = Object.fromEntries(Object.entries(entry()).reverse()) as CorrectionEntry;
  expect(authorizationDigest(reordered)).toBe(authorizationDigest(entry()));
  expect(authorizationDigest(entry())).toMatch(/^[a-f0-9]{64}$/);
  expect(authorizationDigest(entry({ finding: finding + " Again." }))).not.toBe(
    authorizationDigest(entry()),
  );
});

test("trusted finding validation", () => {
  const plain = "Duration helper returns seconds, not ms.";
  expect(Buffer.byteLength(plain)).toBe(40);
  expect(validFinding(plain)).toBe(true);
  expect(validFinding("x".repeat(24))).toBe(true);
  expect(validFinding("x".repeat(600))).toBe(true);
  for (const bad of [
    plain + "\nsecond line",
    plain + "\rsecond line",
    plain + " <script>",
    "```\n" + plain,
    plain + " see ``` fence",
    plain + " https://example.com",
    plain + " in /Users/someone/file.ts",
    plain + " sk-" + "a".repeat(20),
    plain + " ghp_" + "a".repeat(20),
    plain + " mail dev@example.com",
    plain + " missing authorization header",
    plain + " please approve",
    plain + " then revise",
    plain + " ##[error] failed",
    plain + " \x1b[31mred",
    plain + " ::error file=a",
    plain + " \x07bell",
    plain + " ​zero",
    "x".repeat(23),
    "x".repeat(601),
    "é".repeat(301),
    "",
    7 as unknown as string,
  ])
    expect(validFinding(bad)).toBe(false);
});
