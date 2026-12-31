import { ArtifactManifestV1Schema } from "@penumbra/api-contract";
import { afterEach, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  bodyOf,
  createManifestFixture,
  HANDOFF_ID,
  type ManifestFixture,
  sha256,
} from "../helpers/artifact-manifest.js";

let fixture: ManifestFixture | undefined;

afterEach(() => {
  fixture?.cleanup();
  fixture = undefined;
});

const TABLE = "region,total\nnorth,12\nsouth,7\n";

function blobPath(digest: string): string {
  return `/handoffs/${HANDOFF_ID}/artifact-blob?sha256=${digest}`;
}

/** A completed attempt that wrote outputs/table.csv and a large outputs/big.bin. */
async function emitted(big = Buffer.alloc(0)): Promise<ManifestFixture> {
  fixture = await createManifestFixture();
  mkdirSync(join(fixture.worktree.path, "outputs"));
  writeFileSync(join(fixture.worktree.path, "outputs/table.csv"), TABLE);
  if (big.length > 0) writeFileSync(join(fixture.worktree.path, "outputs/big.bin"), big);
  expect((await fixture.call("POST", `/handoffs/${HANDOFF_ID}/complete`, {})).status).toBe(200);
  const res = await fixture.call("GET", `/handoffs/${HANDOFF_ID}/artifact-manifest`);
  const manifest = ArtifactManifestV1Schema.parse(await bodyOf(res));
  expect(manifest.entries.map((e) => e.path)).toContain("outputs/table.csv");
  return fixture;
}

async function expectError(res: Response, status: number, code: string): Promise<void> {
  expect({ status: res.status, body: await res.text() }).toEqual({
    status,
    body: JSON.stringify({ error: { code } }),
  });
}

describe("GET /handoffs/:id/artifact-blob", () => {
  test("streams a listed digest's bytes with its length, type and digest headers", async () => {
    const f = await emitted();
    const res = await f.call("GET", blobPath(sha256(TABLE)));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-length")).toBe(String(Buffer.byteLength(TABLE)));
    expect(res.headers.get("x-penumbra-sha256")).toBe(sha256(TABLE));
    expect(await res.text()).toBe(TABLE);
  });

  test("streams a file larger than one read chunk whole", async () => {
    const big = Buffer.alloc(700 * 1024, 7);
    const f = await emitted(big);
    const res = await f.call("GET", blobPath(sha256(big)));
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(big)).toBe(true);
  });

  test("a digest the manifest does not list is blob_not_found", async () => {
    const f = await emitted();
    await expectError(await f.call("GET", blobPath("0".repeat(64))), 404, "blob_not_found");
    await expectError(await f.call("GET", blobPath(sha256("base\n"))), 404, "blob_not_found");
  });

  test("a sha256 that is not 64 lower-case hex digits, or none, is blob_not_found", async () => {
    const f = await emitted();
    for (const query of [sha256(TABLE).toUpperCase(), "../outputs/table.csv", ""]) {
      await expectError(await f.call("GET", blobPath(query)), 404, "blob_not_found");
    }
    const bare = await f.call("GET", `/handoffs/${HANDOFF_ID}/artifact-blob`);
    await expectError(bare, 404, "blob_not_found");
  });

  test("a caller path is never read: only the digest selects the file", async () => {
    const f = await emitted();
    const res = await f.call(
      "GET",
      `/handoffs/${HANDOFF_ID}/artifact-blob?path=outputs/table.csv&sha256=${"1".repeat(64)}`,
    );
    await expectError(res, 404, "blob_not_found");
  });

  test("a handoff with no manifest is blob_not_found; an unknown handoff is handoff_not_found", async () => {
    fixture = await createManifestFixture();
    await expectError(await fixture.call("GET", blobPath(sha256(TABLE))), 404, "blob_not_found");
    const unknown =
      "/handoffs/00000000-0000-4000-8000-000000000000/artifact-blob?sha256=" + "a".repeat(64);
    await expectError(await fixture.call("GET", unknown), 404, "handoff_not_found");
  });

  test("a file changed after emission answers 409 blob_changed with no file bytes", async () => {
    const f = await emitted();
    writeFileSync(join(f.worktree.path, "outputs/table.csv"), "region,total\nnorth,99\n");
    const res = await f.call("GET", blobPath(sha256(TABLE)));
    expect(res.headers.get("x-penumbra-sha256")).toBeNull();
    await expectError(res, 409, "blob_changed");
  });

  test("a file grown after emission answers blob_changed", async () => {
    const f = await emitted();
    writeFileSync(join(f.worktree.path, "outputs/table.csv"), `${TABLE}west,1\n`);
    await expectError(await f.call("GET", blobPath(sha256(TABLE))), 409, "blob_changed");
  });

  test("a listed file replaced by a link to the same bytes is not followed", async () => {
    const f = await emitted();
    const path = join(f.worktree.path, "outputs/table.csv");
    const elsewhere = join(f.harness.root, "elsewhere.csv");
    writeFileSync(elsewhere, TABLE);
    rmSync(path);
    symlinkSync(elsewhere, path);
    await expectError(await f.call("GET", blobPath(sha256(TABLE))), 409, "blob_changed");
  });

  test("a listed file hard-linked after emission is never served", async () => {
    const f = await emitted();
    linkSync(join(f.worktree.path, "outputs/table.csv"), join(f.harness.root, "alias.csv"));
    const res = await f.call("GET", blobPath(sha256(TABLE)));
    expect(res.headers.get("x-penumbra-sha256")).toBeNull();
    await expectError(res, 409, "blob_changed");
  });

  test("a listed file whose directory became a link is not followed out of the workspace", async () => {
    const f = await emitted();
    const outside = join(f.harness.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "table.csv"), TABLE);
    renameSync(join(f.worktree.path, "outputs"), join(f.harness.root, "moved"));
    symlinkSync(outside, join(f.worktree.path, "outputs"));
    await expectError(await f.call("GET", blobPath(sha256(TABLE))), 409, "blob_changed");
  });

  test("a removed file answers blob_changed and a removed workspace blob_not_found", async () => {
    const f = await emitted();
    rmSync(join(f.worktree.path, "outputs/table.csv"));
    await expectError(await f.call("GET", blobPath(sha256(TABLE))), 409, "blob_changed");
    rmSync(f.worktree.path, { recursive: true, force: true });
    await expectError(await f.call("GET", blobPath(sha256(TABLE))), 404, "blob_not_found");
  });

  test("a file rewritten while it streams aborts the stream before its last bytes", async () => {
    const big = Buffer.alloc(700 * 1024, 3);
    const f = await emitted(big);
    const res = await f.call("GET", blobPath(sha256(big)));
    expect(res.status).toBe(200);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    writeFileSync(join(f.worktree.path, "outputs/big.bin"), Buffer.alloc(big.length, 4));
    let received = first.value?.length ?? 0;
    let failed = false;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        received += next.value.length;
      }
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
    expect(received).toBeLessThan(big.length);
  });
});
