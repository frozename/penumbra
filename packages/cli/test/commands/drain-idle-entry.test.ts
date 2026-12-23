import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openWorkQueue } from "@src/commands/chain-queue.js";

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});
const heavy =
  /@penumbra\/(?:core|daemon|workflows|agentchat)$|packages\/(?:daemon|agentchat|workflows)\/|core\/src\/index|node_modules|chain-queue|chain-work|penumbra-main/;
const job = {
  agent: "included-first-reviewer-acp",
  project_id: "cell",
  base: "a".repeat(40),
  files: ["lib.ts"],
  instruction: "review",
  maxTurns: 3,
};

async function tick(pending: boolean): Promise<{ out: string; code: number; loaded: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), "drain-entry-"));
  roots.push(dir);
  const q = openWorkQueue(dir);
  const id = q.submit(job, (j) => j.agent.split("-")[1]!);
  if (!pending) q.cancel(id);
  q.close();
  const trace = join(dir, "trace.txt");
  const proc = Bun.spawn(
    [
      "bun",
      "--preload",
      join(import.meta.dir, "support", "import-trace.ts"),
      join(import.meta.dir, "..", "..", "bin", "penumbra.ts"),
      "chain",
      "drain",
      "first",
    ],
    {
      env: { ...process.env, HOME: dir, PENUMBRA_STORAGE_ROOT: dir, CLI_TEST_IMPORT_TRACE: trace },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const out = await new Response(proc.stdout).text();
  const code = await proc.exited;
  const loaded = existsSync(trace) ? readFileSync(trace, "utf8").split("\n").filter(Boolean) : [];
  return { out, code, loaded };
}

test("an idle drain tick exits 0 without loading the CLI, queue or Pi modules", async () => {
  const { out, code, loaded } = await tick(false);
  expect(code).toBe(0);
  expect(out).toBe("[]\n");
  expect(loaded.some((p) => p.includes("drain-idle"))).toBe(true);
  expect(loaded.filter((p) => heavy.test(p))).toEqual([]);
});

test("a pending row takes the full drain path", async () => {
  const { loaded } = await tick(true);
  expect(loaded.some((p) => p.includes("chain-queue"))).toBe(true);
  expect(loaded.some((p) => p.includes("core/src/index"))).toBe(true);
});

test("the package bin entry is committed executable so its shebang runs", () => {
  const pkgDir = join(import.meta.dir, "..", "..");
  const bin = (
    JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as {
      bin: Record<string, string>;
    }
  ).bin.penumbra!;
  const ls = Bun.spawnSync(["git", "ls-files", "-s", "--", bin], { cwd: pkgDir });
  expect(ls.stdout.toString().split(" ")[0]).toBe("100755");
});
