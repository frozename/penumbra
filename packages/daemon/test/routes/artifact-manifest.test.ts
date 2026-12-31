import { type ArtifactManifestV1, ArtifactManifestV1Schema } from "@penumbra/api-contract";
import { buildServices } from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { createDaemonFetchHandler } from "@src/serve.js";
import { STORED_MANIFEST_DIR } from "@src/services/artifact-manifest/store.js";

import {
  bodyOf,
  createManifestFixture,
  HANDOFF_ID,
  jcs,
  MANIFEST_TOKEN,
  type ManifestFixture,
  sha256,
} from "../helpers/artifact-manifest.js";
import { gitOutput } from "../helpers/worktree-inspection.js";

let fixture: ManifestFixture | undefined;

afterEach(() => {
  fixture?.cleanup();
  fixture = undefined;
});

const MANIFEST = `/handoffs/${HANDOFF_ID}/artifact-manifest`;

async function setUp(flag = true): Promise<ManifestFixture> {
  fixture = await createManifestFixture({ flag });
  return fixture;
}

async function manifestOf(f: ManifestFixture): Promise<ArtifactManifestV1> {
  const res = await f.call("GET", MANIFEST);
  expect(res.status).toBe(200);
  return ArtifactManifestV1Schema.parse(await bodyOf(res));
}

function manifestEvents(f: ManifestFixture): { source: string; meta_json: string }[] {
  return f.harness.db
    .query<
      { source: string; meta_json: string },
      [string]
    >("SELECT source, meta_json FROM dispatch_events WHERE handoff_id = ? AND kind = 'artifact.manifest'")
    .all(HANDOFF_ID);
}

describe("emission at the attempt's end", () => {
  test("a completed attempt's manifest lists the files it committed, changed or added", async () => {
    const f = await setUp();
    const path = f.worktree.path;
    writeFileSync(join(path, "base.txt"), "base, edited\n");
    mkdirSync(join(path, "outputs"));
    writeFileSync(join(path, "outputs/table.csv"), "a,b\n1,2\n");
    writeFileSync(join(path, "ignored.log"), "noise\n");
    writeFileSync(join(path, ".gitignore"), "*.log\n");

    expect((await f.call("POST", `/handoffs/${HANDOFF_ID}/complete`, {})).status).toBe(200);
    const manifest = await manifestOf(f);

    expect(manifest).toMatchObject({
      schema: "penumbra.artifact-manifest/v1",
      handoff_id: HANDOFF_ID,
      attribution: null,
      attempt_outcome: "completed",
      emitted_at: "2026-09-12T12:00:00.000Z",
      truncated: false,
      excluded: [],
      workspace_ref: {
        kind: "git",
        id: f.worktree.branchName,
        head_rev: gitOutput(f.harness, path, ["rev-parse", "HEAD"]).trim(),
      },
    });
    expect(manifest.entries).toEqual([
      {
        path: ".gitignore",
        kind: "file",
        bytes: 6,
        sha256: sha256("*.log\n"),
        media_type: "application/octet-stream",
        declared_type: null,
        produced_by_step: null,
        source: "workspace",
      },
      {
        path: "base.txt",
        kind: "file",
        bytes: 13,
        sha256: sha256("base, edited\n"),
        media_type: "text/plain",
        declared_type: null,
        produced_by_step: null,
        source: "workspace",
      },
      {
        path: "candidate.txt",
        kind: "file",
        bytes: 47,
        sha256: sha256(`candidate ${HANDOFF_ID}\n`),
        media_type: "text/plain",
        declared_type: null,
        produced_by_step: null,
        source: "workspace",
      },
      {
        path: "outputs/table.csv",
        kind: "file",
        bytes: 8,
        sha256: sha256("a,b\n1,2\n"),
        media_type: "text/csv",
        declared_type: null,
        produced_by_step: null,
        source: "workspace",
      },
    ]);
  });

  test("the report is answered before the workspace is scanned; the manifest follows", async () => {
    const f = await setUp();
    writeFileSync(join(f.worktree.path, "out.csv"), "x\n");
    const res = await f.send("POST", `/handoffs/${HANDOFF_ID}/complete`, {});
    expect(await bodyOf(res)).toEqual({ handoff_id: HANDOFF_ID, status: "completed" });
    expect(await bodyOf(await f.send("GET", MANIFEST))).toEqual({
      error: { code: "no_manifest" },
    });
    await f.settle();
    expect((await manifestOf(f)).entries.map((e) => e.path)).toEqual(["candidate.txt", "out.csv"]);
  });

  test("a scan that finds the handoff requeued keeps the outcome of the reported end", async () => {
    const f = await setUp();
    const res = await f.send("POST", `/handoffs/${HANDOFF_ID}/complete`, {});
    expect(res.status).toBe(200);
    f.harness.db.run("UPDATE handoffs SET status = 'pending' WHERE handoff_id = ?", [HANDOFF_ID]);
    await f.settle();
    expect((await manifestOf(f)).attempt_outcome).toBe("completed");
  });

  test("manifest_digest is the SHA-256 of the JCS serialisation of the entries", async () => {
    const f = await setUp();
    writeFileSync(join(f.worktree.path, "résumé.md"), "# é\n");
    await f.call("POST", `/handoffs/${HANDOFF_ID}/complete`, {});
    const manifest = await manifestOf(f);
    expect(manifest.entries).toHaveLength(2);
    expect(manifest.manifest_digest).toBe(
      `sha256:${sha256(Buffer.from(jcs(manifest.entries), "utf8"))}`,
    );
  });

  test("a failed attempt's manifest is served with attempt_outcome failed", async () => {
    const f = await setUp();
    writeFileSync(join(f.worktree.path, "partial.csv"), "x\n");
    const res = await f.call("POST", `/handoffs/${HANDOFF_ID}/fail`, { reason: "model down" });
    expect(res.status).toBe(200);
    const manifest = await manifestOf(f);
    expect(manifest.attempt_outcome).toBe("failed");
    expect(manifest.entries.map((e) => e.path)).toEqual(["candidate.txt", "partial.csv"]);
  });

  test("a cancelled attempt's manifest is served with attempt_outcome cancelled", async () => {
    const f = await setUp();
    f.harness.services.handoffWriter.requestCancellation(
      `conversation-${HANDOFF_ID}`,
      "2026-09-12T12:00:00.000Z",
    );
    const res = await f.call("POST", `/handoffs/${HANDOFF_ID}/fail`, { reason: "cancelled" });
    expect(res.status).toBe(200);
    expect((await manifestOf(f)).attempt_outcome).toBe("cancelled");
  });

  test("a completion that lands after a cancel request is a cancelled attempt", async () => {
    const f = await setUp();
    f.harness.services.handoffWriter.requestCancellation(
      `conversation-${HANDOFF_ID}`,
      "2026-09-12T12:00:00.000Z",
    );
    const res = await f.call("POST", `/handoffs/${HANDOFF_ID}/complete`, {});
    expect(await bodyOf(res)).toMatchObject({ status: "failed", reason: "cancelled" });
    expect((await manifestOf(f)).attempt_outcome).toBe("cancelled");
  });

  test("emission records the artifact.manifest dispatch event with the entry count", async () => {
    const f = await setUp();
    await f.call("POST", `/handoffs/${HANDOFF_ID}/complete`, {});
    const manifest = await manifestOf(f);
    const events = manifestEvents(f);
    expect(events.map((e) => e.source)).toEqual(["daemon"]);
    expect(JSON.parse(events[0]?.meta_json ?? "null")).toEqual({
      handoff_id: HANDOFF_ID,
      manifest_digest: manifest.manifest_digest,
      attempt_outcome: "completed",
      entries: 1,
      truncated: false,
    });
  });

  test("a symlink and an oversized file are excluded with their reasons", async () => {
    const f = await setUp();
    const path = f.worktree.path;
    writeFileSync(join(path, "target.txt"), "t\n");
    symlinkSync(join(path, "target.txt"), join(path, "link.txt"));
    writeFileSync(join(path, "huge.bin"), "");
    truncateSync(join(path, "huge.bin"), 64 * 1024 * 1024 + 1);
    await f.call("POST", `/handoffs/${HANDOFF_ID}/complete`, {});
    const manifest = await manifestOf(f);
    expect(manifest.excluded).toEqual([
      { path: "huge.bin", reason: "too_large" },
      { path: "link.txt", reason: "symlink" },
    ]);
    expect(manifest.entries.map((e) => e.path)).toEqual(["candidate.txt", "target.txt"]);
  });

  test("a credential file is excluded as credential_content", async () => {
    const f = await setUp();
    writeFileSync(
      join(f.worktree.path, "deploy.cfg"),
      "token = " + "ghp_" + "0123456789abcdefghijklmn" + "\n",
    );
    await f.call("POST", `/handoffs/${HANDOFF_ID}/complete`, {});
    const manifest = await manifestOf(f);
    expect(manifest.excluded).toEqual([{ path: "deploy.cfg", reason: "credential_content" }]);
    expect(manifest.entries.map((e) => e.path)).toEqual(["candidate.txt"]);
  });

  test("a path with a backslash or a control character never appears", async () => {
    const f = await setUp();
    writeFileSync(join(f.worktree.path, "back\\slash.txt"), "b\n");
    writeFileSync(join(f.worktree.path, "bell\u0007.txt"), "c\n");
    await f.call("POST", `/handoffs/${HANDOFF_ID}/complete`, {});
    const res = await f.call("GET", MANIFEST);
    const text = await res.text();
    expect(text).not.toContain("slash");
    expect(text).not.toContain("bell");
    const manifest = ArtifactManifestV1Schema.parse(JSON.parse(text));
    expect(manifest.entries.map((e) => e.path)).toEqual(["candidate.txt"]);
    expect(manifest.excluded).toEqual([]);
  });

  test("the manifest is stored under the storage root, never in the workspace", async () => {
    const f = await setUp();
    await f.call("POST", `/handoffs/${HANDOFF_ID}/complete`, {});
    const dir = join(f.harness.services.storageRoot, STORED_MANIFEST_DIR);
    expect(readdirSync(dir)).toEqual([`${HANDOFF_ID}.json`]);
    expect(
      gitOutput(f.harness, f.worktree.path, [
        "status",
        "--porcelain",
        "--",
        ".",
        ":(exclude).test-storage",
      ]),
    ).toBe("");
  });

  test("a restarted daemon over the same storage root still serves the manifest", async () => {
    const f = await setUp();
    await f.call("POST", `/handoffs/${HANDOFF_ID}/complete`, {});
    const before = await manifestOf(f);
    const restarted = buildServices({
      env: { PENUMBRA_ARTIFACT_MANIFEST: "1" },
      input: {},
      storageRoot: f.harness.services.storageRoot,
      db: f.harness.db,
      embedder: new TestEmbedder({ dim: 384 }),
    });
    const handler = createDaemonFetchHandler({ services: restarted, token: MANIFEST_TOKEN });
    const res = await handler(
      new Request(`http://x${MANIFEST}`, {
        headers: { authorization: `Bearer ${MANIFEST_TOKEN}` },
      }),
    );
    expect(res.status).toBe(200);
    expect(await bodyOf(res)).toEqual(before);
    restarted.supervisor.stopAll();
  });
});

describe("manifest route answers", () => {
  test("an unknown handoff is handoff_not_found", async () => {
    const f = await setUp();
    const res = await f.call(
      "GET",
      "/handoffs/00000000-0000-4000-8000-000000000000/artifact-manifest",
    );
    expect(res.status).toBe(404);
    expect(await bodyOf(res)).toEqual({ error: { code: "handoff_not_found" } });
  });

  test("a known handoff whose attempt emitted nothing is no_manifest", async () => {
    const f = await setUp();
    const res = await f.call("GET", MANIFEST);
    expect(res.status).toBe(404);
    expect(await bodyOf(res)).toEqual({ error: { code: "no_manifest" } });
  });

  test("an end the worker did not report emits nothing", async () => {
    const f = await setUp();
    f.harness.services.handoffWriter.markFailed(HANDOFF_ID, { reason: "stale_force_resolve" });
    const res = await f.call("GET", MANIFEST);
    expect(await bodyOf(res)).toEqual({ error: { code: "no_manifest" } });
  });

  test("a report that loses the terminal transition emits nothing", async () => {
    const f = await setUp();
    f.harness.services.handoffWriter.markCompleted(HANDOFF_ID);
    expect((await f.call("POST", `/handoffs/${HANDOFF_ID}/fail`, { reason: "late" })).status).toBe(
      409,
    );
    expect(await bodyOf(await f.call("GET", MANIFEST))).toEqual({
      error: { code: "no_manifest" },
    });
  });

  test("a worker cannot post the artifact.manifest event", async () => {
    const f = await setUp();
    const res = await f.call("POST", "/dispatch/events", {
      events: [
        {
          handoff_id: HANDOFF_ID,
          source: "worker",
          kind: "artifact.manifest",
          ts: "2026-09-12T12:00:00.000Z",
          meta: {},
        },
      ],
    });
    expect(res.status).toBe(403);
    expect(manifestEvents(f)).toEqual([]);
  });
});

describe("with PENUMBRA_ARTIFACT_MANIFEST off", () => {
  test("both routes answer 409 feature_disabled", async () => {
    const f = await setUp(false);
    for (const path of [
      MANIFEST,
      `/handoffs/${HANDOFF_ID}/artifact-blob?sha256=${"a".repeat(64)}`,
    ]) {
      const res = await f.call("GET", path);
      expect({ path, status: res.status, body: await bodyOf(res) }).toEqual({
        path,
        status: 409,
        body: { error: { code: "feature_disabled" } },
      });
    }
  });

  test("an attempt's end emits nothing and completes as on main", async () => {
    const f = await setUp(false);
    writeFileSync(join(f.worktree.path, "out.csv"), "x\n");
    const res = await f.call("POST", `/handoffs/${HANDOFF_ID}/complete`, {});
    expect(await bodyOf(res)).toEqual({ handoff_id: HANDOFF_ID, status: "completed" });
    expect(existsSync(join(f.harness.services.storageRoot, STORED_MANIFEST_DIR))).toBe(false);
    expect(manifestEvents(f)).toEqual([]);
  });
});
