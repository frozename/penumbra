import type { WorkspaceContext } from "@penumbra/api-contract";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  checkWorkspaceVolume,
  validateWorkspaceContext,
  type VolumeDeps,
  WORKSPACE_DISK_MARGIN_BYTES,
  workspaceLayout,
} from "@src/worker/workspace-context.js";

const HANDOFF_ID = "h-0b1c2d3e";

function scratchContext(root: string, overrides: Partial<WorkspaceContext> = {}): unknown {
  return {
    v: 1,
    kind: "scratch",
    project_id: "notes",
    source_root: null,
    workspaces_root: root,
    expected_outputs: [],
    seed_limits: { max_bytes: 1073741824, max_files: 10000 },
    reconcile: "off",
    verify_sha256: null,
    ...overrides,
  };
}

describe("validateWorkspaceContext", () => {
  let base: string;
  let root: string;
  let source: string;

  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-wsctx-")));
    root = path.join(base, "workspaces");
    source = path.join(base, "source");
    fs.mkdirSync(root);
    fs.mkdirSync(source);
  });

  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  test("computes attempt and state paths from the worker root and the claimed attempt", async () => {
    const result = await validateWorkspaceContext({
      context: scratchContext(root),
      workerRoot: root,
      handoffId: HANDOFF_ID,
      dispatchAttempts: 2,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.layout.attempt).toBe(2);
    expect(result.layout.attemptDir).toBe(path.join(root, "notes", HANDOFF_ID, "attempt-2"));
    expect(result.layout.stateDir).toBe(path.join(root, "notes", HANDOFF_ID, "state-2"));
    expect(result.context.project_id).toBe("notes");
  });

  test("resolves a worker root given through a symlink", async () => {
    const link = path.join(base, "root-link");
    fs.symlinkSync(root, link);
    const result = await validateWorkspaceContext({
      context: scratchContext(root),
      workerRoot: link,
      handoffId: HANDOFF_ID,
      dispatchAttempts: 1,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.layout.root).toBe(root);
    expect(result.layout.attemptDir.startsWith(`${root}${path.sep}`)).toBe(true);
  });

  test("fails closed with workspace_root_unavailable when no root is set", async () => {
    for (const workerRoot of [undefined, ""]) {
      const result = await validateWorkspaceContext({
        context: scratchContext(root),
        workerRoot,
        handoffId: HANDOFF_ID,
        dispatchAttempts: 1,
      });
      expect(result).toMatchObject({ ok: false, code: "workspace_root_unavailable" });
    }
  });

  test("a missing worker root is workspace_root_unavailable", async () => {
    const result = await validateWorkspaceContext({
      context: scratchContext(root),
      workerRoot: path.join(base, "absent"),
      handoffId: HANDOFF_ID,
      dispatchAttempts: 1,
    });
    expect(result).toMatchObject({ ok: false, code: "workspace_root_unavailable" });
  });

  test("a worker root that is a file is workspace_root_unavailable", async () => {
    const file = path.join(base, "file");
    fs.writeFileSync(file, "x");
    const result = await validateWorkspaceContext({
      context: scratchContext(file),
      workerRoot: file,
      handoffId: HANDOFF_ID,
      dispatchAttempts: 1,
    });
    expect(result).toMatchObject({ ok: false, code: "workspace_root_unavailable" });
  });

  test("a context root different from the worker's realpath is workspace_root_mismatch", async () => {
    const other = path.join(base, "other");
    fs.mkdirSync(other);
    const result = await validateWorkspaceContext({
      context: scratchContext(other),
      workerRoot: root,
      handoffId: HANDOFF_ID,
      dispatchAttempts: 1,
    });
    expect(result).toMatchObject({ ok: false, code: "workspace_root_mismatch" });
  });

  test("a context root spelled through a symlink is a mismatch, not an equal root", async () => {
    const link = path.join(base, "root-link");
    fs.symlinkSync(root, link);
    const result = await validateWorkspaceContext({
      context: scratchContext(link),
      workerRoot: root,
      handoffId: HANDOFF_ID,
      dispatchAttempts: 1,
    });
    expect(result).toMatchObject({ ok: false, code: "workspace_root_mismatch" });
  });

  test("the schema refuses a traversal-shaped project_id", async () => {
    for (const project_id of ["../escape", "a/b", "..", "Notes"]) {
      const result = await validateWorkspaceContext({
        context: scratchContext(root, { project_id }),
        workerRoot: root,
        handoffId: HANDOFF_ID,
        dispatchAttempts: 1,
      });
      expect(result).toMatchObject({ ok: false, code: "workspace_context_missing" });
    }
  });

  test("a context that is absent or fails the schema is workspace_context_missing", async () => {
    for (const context of [
      undefined,
      null,
      {},
      { ...(scratchContext(root) as object), extra: 1 },
    ]) {
      const result = await validateWorkspaceContext({
        context,
        workerRoot: root,
        handoffId: HANDOFF_ID,
        dispatchAttempts: 1,
      });
      expect(result).toMatchObject({
        ok: false,
        code: "workspace_context_missing",
        reason: "invalid_context",
      });
    }
  });

  test("refuses a context carrying a daemon-presented attempt_dir", async () => {
    const presented = {
      ...(scratchContext(root) as object),
      attempt: 9,
      attempt_dir: path.join(base, "elsewhere"),
    };
    const refused = await validateWorkspaceContext({
      context: presented,
      workerRoot: root,
      handoffId: HANDOFF_ID,
      dispatchAttempts: 1,
    });
    expect(refused).toMatchObject({ ok: false, code: "workspace_context_missing" });
  });

  test("an unsafe handoff id or attempt count is refused", async () => {
    const cases: [string, number][] = [
      ["../h", 1],
      ["h/x", 1],
      ["", 1],
      [HANDOFF_ID, 0],
      [HANDOFF_ID, -1],
      [HANDOFF_ID, 1.5],
    ];
    for (const [handoffId, dispatchAttempts] of cases) {
      const result = await validateWorkspaceContext({
        context: scratchContext(root),
        workerRoot: root,
        handoffId,
        dispatchAttempts,
      });
      // The context parsed; only the layout was refused, and the failure says so.
      expect(result).toMatchObject({
        ok: false,
        code: "workspace_context_missing",
        reason: "layout_refused",
      });
      expect((result as { message: string }).message).toStartWith(
        "the workspace layout was refused",
      );
    }
  });

  test("a directory source at its stored realpath passes", async () => {
    const result = await validateWorkspaceContext({
      context: scratchContext(root, { kind: "directory", source_root: source }),
      workerRoot: root,
      handoffId: HANDOFF_ID,
      dispatchAttempts: 1,
    });
    expect(result.ok).toBe(true);
  });

  test("a directory source swapped for a symlink is workspace_source_changed", async () => {
    const real = path.join(base, "real-source");
    fs.mkdirSync(real);
    fs.rmSync(source, { recursive: true });
    fs.symlinkSync(real, source);
    const result = await validateWorkspaceContext({
      context: scratchContext(root, { kind: "directory", source_root: source }),
      workerRoot: root,
      handoffId: HANDOFF_ID,
      dispatchAttempts: 1,
    });
    expect(result).toMatchObject({ ok: false, code: "workspace_source_changed" });
  });

  test("a removed or non-directory source is workspace_source_changed", async () => {
    fs.rmSync(source, { recursive: true });
    const missing = await validateWorkspaceContext({
      context: scratchContext(root, { kind: "directory", source_root: source }),
      workerRoot: root,
      handoffId: HANDOFF_ID,
      dispatchAttempts: 1,
    });
    expect(missing).toMatchObject({ ok: false, code: "workspace_source_changed" });
    fs.writeFileSync(source, "x");
    const file = await validateWorkspaceContext({
      context: scratchContext(root, { kind: "directory", source_root: source }),
      workerRoot: root,
      handoffId: HANDOFF_ID,
      dispatchAttempts: 1,
    });
    expect(file).toMatchObject({ ok: false, code: "workspace_source_changed" });
  });
});

describe("workspaceLayout", () => {
  test("keeps every path under the root", () => {
    const layout = workspaceLayout("/w", "notes", HANDOFF_ID, 3);
    expect(layout).toEqual({
      root: "/w",
      attempt: 3,
      handoffDir: path.join("/w", "notes", HANDOFF_ID),
      attemptDir: path.join("/w", "notes", HANDOFF_ID, "attempt-3"),
      stateDir: path.join("/w", "notes", HANDOFF_ID, "state-3"),
    });
  });

  test("throws on a segment that would leave the root", () => {
    expect(() => workspaceLayout("/w", "..", HANDOFF_ID, 1)).toThrow();
    expect(() => workspaceLayout("/w", "notes", "../x", 1)).toThrow();
    expect(() => workspaceLayout("/w", "notes", HANDOFF_ID, 0)).toThrow();
  });
});

describe("checkWorkspaceVolume", () => {
  let root: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-wsvol-")));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const freeBytes = (bytes: number): VolumeDeps => ({
    statfs: (): Promise<{ bavail: number; bsize: number }> =>
      Promise.resolve({ bavail: bytes / 4096, bsize: 4096 }),
  });

  test("passes with the seed size plus the margin free", async () => {
    const seed = 4096 * 10;
    const result = await checkWorkspaceVolume(
      root,
      seed,
      freeBytes(seed + WORKSPACE_DISK_MARGIN_BYTES),
    );
    expect(result).toEqual({ ok: true });
  });

  test("free space below the seed size plus a 1 GiB margin is workspace_disk_full", async () => {
    expect(WORKSPACE_DISK_MARGIN_BYTES).toBe(1024 ** 3);
    const seed = 4096 * 10;
    const result = await checkWorkspaceVolume(
      root,
      seed,
      freeBytes(seed + WORKSPACE_DISK_MARGIN_BYTES - 4096),
    );
    expect(result).toMatchObject({ ok: false, code: "workspace_disk_full" });
  });

  test("a root statfs cannot read is workspace_root_unavailable", async () => {
    const result = await checkWorkspaceVolume(path.join(root, "absent"), 0);
    expect(result).toMatchObject({ ok: false, code: "workspace_root_unavailable" });
  });

  test("reads the real volume by default", async () => {
    const result = await checkWorkspaceVolume(root, 0);
    expect(result.ok || result.code === "workspace_disk_full").toBe(true);
  });
});
