import { test, expect } from "bun:test";
import { join } from "node:path";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { sessionGate } from "./work-session.ts";
test("permits bind project, seat and exact prompt and cannot replay", async () => {
  const root = mkdtempSync(join(tmpdir(), "gate-"));
  try {
    const id = crypto.randomUUID(),
      path = join(root, id);
    mkdirSync(path);
    const marker = "PENUMBRA_WORK_" + id;
    const permit = {
      project: "demo",
      seat: "alpha",
      until: Date.now() + 60000,
      prompt: "task one",
      limit: 2,
    };
    const put = (n: number, o: object) =>
      writeFileSync(join(path, "permit-" + n), JSON.stringify(o));
    put(0, permit);
    expect(await sessionGate(root, "other", "alpha").open(marker)).toBe(false);
    expect(await sessionGate(root, "demo", "other").open(marker)).toBe(false);
    const gate = sessionGate(root, "demo", "alpha");
    expect(await gate.open(marker)).toBe(true);
    expect(await sessionGate(root, "demo", "alpha").open(marker)).toBe(false);
    expect(gate.take("not authorized")).toBe(false);
    expect(gate.take("task one")).toBe(true);
    expect(gate.take("task one")).toBe(false);
    put(1, { ...permit, prompt: "next" });
    expect(await gate.complete("approved")).toBe(true);
    expect(existsSync(join(path, "answer-0"))).toBe(true);
    expect(gate.take("next")).toBe(true);
    put(2, { ...permit, prompt: "unapproved" });
    expect(await gate.complete("done")).toBe(false);
    expect(gate.take("unapproved")).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
