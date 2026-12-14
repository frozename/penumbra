import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { observeHeld } from "@src/commands/chain-delivery.js";
import { excluded } from "@src/commands/delivery-review.js";
import { diff, hash, intact, validateBody } from "@src/commands/delivery-tree.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repo(): { cwd: string; git: (...args: string[]) => string } {
  const storage = realpathSync(mkdtempSync(join(tmpdir(), "delivery-tree-")));
  dirs.push(storage);
  const root = join(storage, "repo");
  mkdirSync(join(root, "src"), { recursive: true });
  const run = (cwd: string, args: string[]): string => {
    const r = Bun.spawnSync(
      ["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
      { cwd, env: { HOME: storage, PATH: process.env.PATH } },
    );
    if (!r.success) throw new Error(String(r.stderr));
    return r.stdout.toString().trim();
  };
  run(root, ["init", "-q", "-b", "main"]);
  writeFileSync(join(root, "src/value.ts"), "export const value = 0;\n");
  run(root, ["add", "."]);
  run(root, ["commit", "-qm", "base"]);
  const cwd = join(storage, "tree");
  run(root, ["worktree", "add", "-q", "--detach", cwd]);
  return { cwd, git: (...args) => run(cwd, args) };
}

test("intact checks the declared parent and defaults it to base", () => {
  const { cwd, git } = repo();
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "src/value.ts"), "export const value = 1;\n");
  git("add", ".");
  expect(() => {
    intact(cwd, base, hash(diff(cwd, base)));
  }).not.toThrow();
  git("commit", "-qm", "failed");
  const failed = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "src/value.ts"), "export const value = 2;\n");
  git("add", ".");
  const digest = hash(diff(cwd, base));
  expect(() => {
    intact(cwd, base, digest);
  }).toThrow();
  expect(() => {
    intact(cwd, base, digest, undefined, failed);
  }).not.toThrow();
  git("commit", "-qm", "fix");
  const child = git("rev-parse", "HEAD");
  expect(() => {
    intact(cwd, base, digest, child);
  }).toThrow();
  expect(() => {
    intact(cwd, base, digest, child, failed);
  }).not.toThrow();
  expect(() => {
    intact(cwd, base, digest, child, base);
  }).toThrow();
  expect(() => {
    intact(cwd, base, hash(diff(cwd, failed, child)), child, failed);
  }).toThrow();
});

test("shared validators and held observation are exported unchanged", () => {
  expect(excluded("needs authorization header")).toBe(true);
  expect(excluded("the value must be clamped to zero")).toBe(false);
  expect(() => {
    validateBody("plain finding text");
  }).not.toThrow();
  expect(() => {
    validateBody("see <b>here</b>");
  }).toThrow();
  expect(() => {
    validateBody("read /Users/me/file");
  }).toThrow();
  const saved: string[] = [];
  const row = { state: "failed", updated: 5 } as {
    state: string;
    updated: number;
    ciFailure?: { at: number; latest: "pending" | "passed" | "failed" | "unavailable" };
  };
  observeHeld(row, "pending", (_, state) => saved.push(state));
  expect(row.ciFailure).toEqual({ at: 5, latest: "pending" });
  observeHeld(row, "pending", (_, state) => saved.push(state));
  observeHeld(row, "closed", (_, state) => saved.push(state));
  expect(saved).toEqual(["failed", "closed"]);
});
