import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

test("removing the model precondition makes an offline run fail instead of skipping with a reason", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "penumbra-embedder-offline-"));
  try {
    const gh = path.join(root, "gh");
    const preload = path.join(root, "offline.cjs");
    await writeFile(gh, "#!/bin/sh\necho 'offline fixture: download blocked' >&2\nexit 1\n");
    await chmod(gh, 0o755);
    await writeFile(
      preload,
      `const https = require("node:https");
const { EventEmitter } = require("node:events");
https.get = () => {
  const request = new EventEmitter();
  queueMicrotask(() => request.emit("error", new Error("offline fixture: fetch blocked")));
  return request;
};\n`,
    );
    const child = Bun.spawn(
      [
        process.execPath,
        "test",
        "--preload",
        preload,
        path.join(import.meta.dir, "bundled.test.ts"),
      ],
      {
        cwd: root,
        env: { ...process.env, PATH: `${root}:${process.env.PATH ?? ""}`, PENUMBRA_SKIP_ONNX: "0" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const output = stdout + stderr;
    expect(code).toBe(0);
    expect(output).toContain("SKIP BundledEmbedder: model unavailable");
    expect(output).toContain("offline fixture: download blocked");
    expect(output).toContain("2 skip");
    expect(output).toContain("0 fail");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
