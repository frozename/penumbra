import { expect, test } from "bun:test";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BundledEmbedder } from "@src/embedder/bundled.js";

async function modelUnavailableReason(): Promise<string | undefined> {
  if (process.env.PENUMBRA_SKIP_ONNX === "1") return "PENUMBRA_SKIP_ONNX=1";
  const script = fileURLToPath(
    new URL("../../../../scripts/fetch-embedder-model.ts", import.meta.url),
  );
  const child = Bun.spawn([process.execPath, script, "--dest", path.resolve("local_cache")], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code === 0) return undefined;
  return (stderr || stdout).trim() || "model fetch timed out or failed";
}

const reason = await modelUnavailableReason();
if (reason) console.warn(`SKIP BundledEmbedder: model unavailable: ${reason}`);
const maybeTest = test.skipIf(reason !== undefined);

maybeTest("BundledEmbedder loads the model and returns 384-dim vectors", async () => {
  const e = new BundledEmbedder();
  await e.ready();
  const v = await e.embed(["hello world"]);
  expect(e.dim).toBe(384);
  expect(v[0]!.length).toBe(384);
  expect(e.name).toBe("fastembed-minilm-l6-v2");
});

maybeTest("BundledEmbedder vectors are deterministic for the same input", async () => {
  const e = new BundledEmbedder();
  await e.ready();
  const a = await e.embed(["hello"]);
  const b = await e.embed(["hello"]);
  expect(Array.from(a[0]!.slice(0, 8))).toEqual(Array.from(b[0]!.slice(0, 8)));
});
