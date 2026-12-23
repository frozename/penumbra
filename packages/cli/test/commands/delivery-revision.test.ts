import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openWorkQueue } from "@src/commands/chain-queue.js";
import { revise } from "@src/commands/delivery-revision.js";

test("one revision is bound to the original work and cannot authorize another revision", () => {
  const db = new Database(":memory:");
  try {
    const job = {
      agent: "included-openai-executor-acp",
      project_id: "sample",
      base: "a".repeat(40),
      instruction: "implement duration",
      target: "duration.ts",
      acceptance: "local-only",
      files: ["units.ts"],
      maxTurns: 4,
    };
    let count = 0;
    const submit = (request: unknown): string => {
      expect(request).toMatchObject({
        ...job,
        instruction: expect.stringContaining("wrong units") as unknown,
      });
      expect(JSON.stringify(request)).not.toContain("pushBranch");
      count++;
      return "b".repeat(64);
    };
    const id = "a".repeat(64);
    const issue = (): string | undefined =>
      revise(db, id, job, "export const x=1", "wrong units", submit);
    expect(issue()).toBe("b".repeat(64));
    expect(issue()).toBe("b".repeat(64));
    expect(
      revise(db, "b".repeat(64), job, "export const x=0", "wrong units", submit),
    ).toBeUndefined();
    expect(count).toBe(1);
  } finally {
    db.close();
  }
});

test("a revision without its parent's live authorization is never dispatched", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "revision-")));
  const q = openWorkQueue(dir);
  const db = new Database(join(dir, "scoped-work/jobs.sqlite"));
  try {
    const job = {
      agent: "included-openai-executor-acp",
      project_id: "sample",
      base: "a".repeat(40),
      instruction: "implement duration",
      target: "duration.ts",
      acceptance: "local-only",
      files: ["units.ts"],
      maxTurns: 4,
    };
    const lane = (): "included-openai" => "included-openai";
    const id = q.submit(job, lane);
    db.run("CREATE TABLE delivery_revisions(parent TEXT PRIMARY KEY,child TEXT NOT NULL UNIQUE)");
    db.run("INSERT INTO delivery_revisions VALUES(?,?)", ["a".repeat(64), id]);
    let dispatched = false;
    await q.drain(
      lane,
      () => Promise.resolve(new Set([job.agent])),
      () => {
        dispatched = true;
        return Promise.resolve({});
      },
    );
    expect(dispatched).toBe(false);
    expect(q.detail(id).state).toBe("blocked");
  } finally {
    db.close();
    q.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
