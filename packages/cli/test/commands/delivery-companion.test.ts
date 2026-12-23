import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { candidate, type Queued } from "@src/commands/delivery-tree.js";

import {
  cleanupFixtures,
  completedJob,
  type Fixture,
  fixture,
  type Published,
} from "./support/delivery-fixture.js";

afterEach(cleanupFixtures);

const title = "test(value): cover the scoped value";
const input = "export const input = 1;\n";
const sha = (s: string): string => Bun.SHA256.hash(s, "hex");

function pickup(f: Fixture, id = f.id, rule = "nightly"): void {
  const db = f.db();
  try {
    db.run("INSERT INTO pickups VALUES(?,?,?,?)", [rule, "r", "fp-" + id, id]);
  } finally {
    db.close();
  }
}

function dir(f: Fixture): string {
  const path = join(f.storage, "scoped-work", "companions");
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return path;
}

function watch(f: Fixture, data: unknown, rule = "nightly"): string {
  const path = join(dir(f), rule + ".json");
  writeFileSync(path, JSON.stringify(data), { mode: 0o600 });
  return path;
}

function queued(f: Fixture, id = f.id): Queued {
  const db = f.db();
  try {
    return db
      .query<
        Queued,
        [string]
      >("SELECT j.*,p.rule FROM jobs j LEFT JOIN pickups p ON p.job=j.id WHERE j.id=?")
      .get(id)!;
  } finally {
    db.close();
  }
}

const edit = (original = sha(input)): unknown => ({
  title,
  target: "src/value.ts",
  files: [{ path: "src/input.ts", original, content: "export const input = 2;\n" }],
});

test("a matching watch companion is applied to the reviewed and published diff", async () => {
  const f = await fixture();
  pickup(f);
  watch(f, edit());
  const publish = f.rt.publish;
  f.rt.publish = (i): Published => {
    expect(i.title).toBe(title);
    return publish(i);
  };
  const row = await f.tick();
  expect(row?.state).toBe("passed");
  expect(f.git("show", String(row?.commit) + ":src/input.ts")).toBe("export const input = 2;");
  expect(candidate(f.storage, queued(f), f.p).hasCompanion).toBe(true);
}, 60000);

test("a stale watch companion holds without review or push until the operator refreshes it", async () => {
  const f = await fixture();
  pickup(f);
  watch(f, edit(sha("export const input = 0;\n")));
  expect((await f.tick())?.state).toBe("companion-stale");
  expect((await f.tick())?.state).toBe("companion-stale");
  expect(f.counts).toMatchObject({ review: 0, push: 0, gates: 0 });
  expect(existsSync(join(f.storage, "scoped-work", "trees", f.id))).toBe(false);
  watch(f, edit());
  expect((await f.tick())?.state).toBe("passed");
  expect(f.counts).toMatchObject({ review: 1, push: 1 });
}, 60000);

test("a watch companion for another target holds instead of applying", async () => {
  const f = await fixture();
  pickup(f);
  watch(f, { ...(edit() as object), target: "src/other.ts" });
  expect((await f.tick())?.state).toBe("companion-stale");
  expect(f.counts.review).toBe(0);
}, 60000);

test("watch companions keep every attachment rule and require the target field", async () => {
  const f = await fixture(),
    q = (pickup(f), queued(f));
  const file = (path: string): unknown => ({ path, original: null, content: "export {};" });
  for (const data of [
    { title, files: [] },
    { title, target: "src/value.ts", files: [], extra: 1 },
    { title, target: "src/value.ts", files: [file("src/value.ts")] },
    { title, target: "src/value.ts", files: [file("lib/value.test.ts")] },
    { title, target: "src/value.ts", files: ["a", "b", "c", "d"].map((n) => file(`src/${n}.ts`)) },
    { title: "bad title", target: "src/value.ts", files: [] },
  ]) {
    watch(f, data);
    expect(() => candidate(f.storage, q, f.p)).toThrow();
  }
  const pkg = await fixture(undefined, "packages/parser/src/lib/value.ts");
  pickup(pkg);
  const target = "packages/parser/src/lib/value.ts";
  watch(pkg, { title, target, files: [file("packages/parser/test/lib/value.test.ts")] });
  expect(candidate(pkg.storage, queued(pkg), pkg.p).b.files).toHaveLength(1);
  watch(pkg, { title, target, files: [file("packages/other/test/value.test.ts")] });
  expect(() => candidate(pkg.storage, queued(pkg), pkg.p)).toThrow();
}, 60000);

test("a job-id companion takes precedence over the watch companion", async () => {
  const f = await fixture();
  pickup(f);
  watch(f, edit());
  const own = { title: "fix(value): use the job companion", files: [] };
  writeFileSync(join(f.storage, "scoped-work", f.id + ".json"), JSON.stringify(own), {
    mode: 0o600,
  });
  expect(candidate(f.storage, queued(f), f.p).b).toEqual(own);
}, 60000);

test("watch companions bind their full contents and are ignored without a rule", async () => {
  const f = await fixture();
  watch(f, edit());
  const plain = candidate(f.storage, queued(f), f.p);
  expect(plain.hasCompanion).toBe(false);
  pickup(f);
  const bound = candidate(f.storage, queued(f), f.p);
  expect(bound.b).toEqual(edit() as typeof bound.b);
  watch(f, { ...(edit() as object), prBody: "Refreshed summary." });
  expect(candidate(f.storage, queued(f), f.p).binding).not.toBe(bound.binding);
  const child = await completedJob(f, "export const value = 3;\n", "a correction child");
  expect(candidate(f.storage, queued(f, child), f.p).hasCompanion).toBe(false);
}, 60000);

test("watch companions require the private trust model on directory and file", async () => {
  const f = await fixture(),
    q = (pickup(f), queued(f));
  const path = watch(f, edit());
  expect(() => candidate(f.storage, q, f.p)).not.toThrow();
  chmodSync(path, 0o644);
  expect(() => candidate(f.storage, q, f.p)).toThrow();
  chmodSync(path, 0o600);
  chmodSync(dir(f), 0o755);
  expect(() => candidate(f.storage, q, f.p)).toThrow();
  chmodSync(dir(f), 0o700);
  linkSync(path, join(f.storage, "extra-link"));
  expect(() => candidate(f.storage, q, f.p)).toThrow();
  const g = await fixture(),
    r = (pickup(g), queued(g));
  const real = join(g.storage, "elsewhere.json");
  writeFileSync(real, JSON.stringify(edit()), { mode: 0o600 });
  symlinkSync(real, join(dir(g), "nightly.json"));
  expect(() => candidate(g.storage, r, g.p)).toThrow();
  const h = await fixture(),
    s = (pickup(h), queued(h));
  const outside = join(h.storage, "outside");
  mkdirSync(outside, { mode: 0o700 });
  writeFileSync(join(outside, "nightly.json"), JSON.stringify(edit()), { mode: 0o600 });
  symlinkSync(outside, join(h.storage, "scoped-work", "companions"));
  expect(() => candidate(h.storage, s, h.p)).toThrow();
}, 60000);
