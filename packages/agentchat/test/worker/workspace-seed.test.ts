import type { WorkspaceContext } from "@penumbra/api-contract";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { type WorkspaceLayout, workspaceLayout } from "@src/worker/workspace-context.js";
import {
  SEED_LISTING_FILE,
  type SeedHooks,
  type SeedListing,
  type SeedResult,
  seedWorkspace,
} from "@src/worker/workspace-seed.js";

const HANDOFF_ID = "h-5eed0001";

let base: string;
let root: string;
let source: string;
let layout: WorkspaceLayout;

function directoryContext(overrides: Partial<WorkspaceContext> = {}): WorkspaceContext {
  return {
    v: 1,
    kind: "directory",
    project_id: "q4-timings",
    source_root: source,
    workspaces_root: root,
    expected_outputs: [],
    seed_limits: { max_bytes: 1024 ** 3, max_files: 10_000 },
    reconcile: "outputs",
    verify_sha256: null,
    ...overrides,
  };
}

function write(rel: string, body: string, mode = 0o644): void {
  const file = path.join(source, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  fs.chmodSync(file, mode);
}

function copied(rel: string): string {
  return fs.readFileSync(path.join(layout.attemptDir, rel), "utf8");
}

function listing(): SeedListing {
  return JSON.parse(
    fs.readFileSync(path.join(layout.stateDir, SEED_LISTING_FILE), "utf8"),
  ) as SeedListing;
}

function changed(message: string): object {
  return { ok: false, code: "workspace_source_changed", message };
}

function seed(context = directoryContext(), hooks?: SeedHooks): Promise<SeedResult> {
  return seedWorkspace({ context, layout, ...(hooks ? { hooks } : {}) });
}

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-wsseed-")));
  root = path.join(base, "workspaces");
  source = path.join(base, "source");
  fs.mkdirSync(root);
  fs.mkdirSync(source);
  layout = workspaceLayout(root, "q4-timings", HANDOFF_ID, 1);
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

describe("seedWorkspace", () => {
  test("creates empty 0700 attempt and state directories for a scratch context", async () => {
    const result = await seed(directoryContext({ kind: "scratch", source_root: null }));
    expect(result.ok).toBe(true);
    expect(fs.readdirSync(layout.attemptDir)).toEqual([]);
    expect(fs.statSync(layout.attemptDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(layout.stateDir).mode & 0o777).toBe(0o700);
    expect(listing().entries).toEqual([]);
    expect(listing().skipped).toEqual([]);
  });

  test("copies directories and regular files and writes an accurate seed.json", async () => {
    write("summary.csv", "a,b\n1,2\n");
    write("data/raw/q4.txt", "raw timings", 0o600);
    fs.utimesSync(path.join(source, "summary.csv"), 1_700_000_000, 1_700_000_000);
    const result = await seed();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(copied("summary.csv")).toBe("a,b\n1,2\n");
    expect(copied("data/raw/q4.txt")).toBe("raw timings");
    expect(result.files).toBe(2);
    expect(result.directories).toBe(2);
    expect(result.bytes).toBe(8 + 11);
    const entries = listing().entries;
    expect(entries.map((e) => [e.path, e.type])).toEqual([
      ["data", "dir"],
      ["data/raw", "dir"],
      ["data/raw/q4.txt", "file"],
      ["summary.csv", "file"],
    ]);
    for (const entry of entries) {
      const info = fs.lstatSync(path.join(layout.attemptDir, entry.path));
      expect(entry.mode).toBe(info.mode & 0o7777);
      if (entry.type === "file") {
        expect(entry.size).toBe(info.size);
        expect(entry.mtime_ms).toBe(info.mtimeMs);
      }
    }
    expect(entries.find((e) => e.path === "summary.csv")?.mtime_ms).toBe(1_700_000_000_000);
    expect(entries.find((e) => e.path === "data/raw/q4.txt")?.mode).toBe(0o600);
  });

  test("skips and counts symlinks without following them", async () => {
    write("real.txt", "real");
    fs.symlinkSync(path.join(source, "real.txt"), path.join(source, "inside-link"));
    fs.symlinkSync("/etc", path.join(source, "outside-link"));
    const result = await seed();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.skipped.symlink).toBe(2);
    expect(fs.existsSync(path.join(layout.attemptDir, "inside-link"))).toBe(false);
    expect(fs.existsSync(path.join(layout.attemptDir, "outside-link"))).toBe(false);
    expect(listing().skipped).toEqual([
      { path: "inside-link", reason: "symlink" },
      { path: "outside-link", reason: "symlink" },
    ]);
  });

  test("skips a FIFO as a special file without blocking on it", async () => {
    const fifo = Bun.spawnSync(["mkfifo", path.join(source, "pipe")]);
    expect(fifo.exitCode).toBe(0);
    const result = await seed();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.skipped.special).toBe(1);
    expect(fs.existsSync(path.join(layout.attemptDir, "pipe"))).toBe(false);
  });

  test("skips every hard-linked name of a file", async () => {
    write("secret.txt", "not yours");
    fs.linkSync(path.join(source, "secret.txt"), path.join(source, "planted.txt"));
    write("plain.txt", "fine");
    const result = await seed();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.skipped.hard_link).toBe(2);
    expect(fs.readdirSync(layout.attemptDir)).toEqual(["plain.txt"]);
  });

  test("skips .git directories and files in any case", async () => {
    write(".git/HEAD", "ref: refs/heads/main\n");
    write("sub/.GIT", "gitdir: elsewhere\n");
    write("sub/keep.txt", "keep");
    const result = await seed();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.skipped.git_metadata).toBe(2);
    expect(fs.readdirSync(layout.attemptDir)).toEqual(["sub"]);
    expect(fs.readdirSync(path.join(layout.attemptDir, "sub"))).toEqual(["keep.txt"]);
  });

  test("skips an entry on another device", async () => {
    write("mounted/file.txt", "other volume");
    write("local.txt", "here");
    const result = await seed(directoryContext(), {
      afterLstat: (rel, info) => {
        if (rel === "mounted") info.dev += 1n;
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.skipped.other_device).toBe(1);
    expect(fs.readdirSync(layout.attemptDir)).toEqual(["local.txt"]);
  });

  test("drops setuid and setgid bits", async () => {
    write("tool", "#!/bin/sh\n", 0o755);
    fs.chmodSync(path.join(source, "tool"), 0o4755);
    const result = await seed();
    expect(result.ok).toBe(true);
    const mode = fs.statSync(path.join(layout.attemptDir, "tool")).mode;
    expect(mode & 0o6000).toBe(0);
    expect(mode & 0o777).toBe(0o755);
    expect(listing().entries[0]?.mode).toBe(0o755);
  });

  test("stops at the file limit with workspace_seed_too_large", async () => {
    for (const n of [1, 2, 3, 4]) write(`f${String(n)}.txt`, "x");
    const result = await seed(directoryContext({ seed_limits: { max_bytes: 1024, max_files: 3 } }));
    expect(result).toMatchObject({ ok: false, code: "workspace_seed_too_large" });
  });

  test("stops at the byte limit with workspace_seed_too_large", async () => {
    write("big.bin", "0123456789");
    write("more.bin", "0123456789");
    const result = await seed(directoryContext({ seed_limits: { max_bytes: 15, max_files: 100 } }));
    expect(result).toMatchObject({ ok: false, code: "workspace_seed_too_large" });
  });

  test("fails with workspace_disk_full on ENOSPC during the copy", async () => {
    write("a.txt", "a");
    const result = await seed(directoryContext(), {
      afterOpen: () => {
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      },
    });
    expect(result).toMatchObject({ ok: false, code: "workspace_disk_full" });
  });

  test("fails when the source root was swapped for a symlink", async () => {
    const moved = path.join(base, "moved");
    write("a.txt", "a");
    fs.renameSync(source, moved);
    fs.symlinkSync(moved, source);
    const result = await seed();
    // Without the realpath check the lstat reports a symlink with a different message.
    expect(result).toMatchObject(
      changed("a source directory no longer resolves to its expected path"),
    );
  });

  test("fails when a directory is swapped for a symlink between its check and its listing", async () => {
    write("sub/a.txt", "a");
    const decoy = path.join(base, "decoy");
    fs.mkdirSync(decoy);
    fs.writeFileSync(path.join(decoy, "stolen.txt"), "outside");
    const result = await seed(directoryContext(), {
      beforeList: (rel) => {
        if (rel !== "sub") return;
        fs.renameSync(path.join(source, "sub"), path.join(base, "sub-away"));
        fs.symlinkSync(decoy, path.join(source, "sub"));
      },
    });
    expect(result).toMatchObject(changed("a source directory was replaced while it was listed"));
    expect(fs.existsSync(path.join(layout.attemptDir, "sub", "stolen.txt"))).toBe(false);
  });

  test("fails when a file is replaced between lstat and open", async () => {
    write("a.txt", "original");
    const result = await seed(directoryContext(), {
      beforeOpen: (rel) => {
        if (rel !== "a.txt") return;
        fs.rmSync(path.join(source, "a.txt"));
        fs.writeFileSync(path.join(source, "a.txt"), "replaced");
      },
    });
    // An equal-size regular file with one link: only the stamp comparison before the copy
    // reports this message; without it the recheck after the copy fires instead.
    expect(result).toMatchObject(changed("a source file changed between its lstat and its open"));
    expect(fs.existsSync(path.join(layout.attemptDir, "a.txt"))).toBe(false);
  });

  test("fails when a file is swapped for a symlink between lstat and open", async () => {
    write("a.txt", "original");
    fs.writeFileSync(path.join(base, "target.txt"), "outside");
    const result = await seed(directoryContext(), {
      beforeOpen: (rel) => {
        if (rel !== "a.txt") return;
        fs.rmSync(path.join(source, "a.txt"));
        fs.symlinkSync(path.join(base, "target.txt"), path.join(source, "a.txt"));
      },
    });
    // O_NOFOLLOW makes the open fail; without it the open follows the link and the stamp
    // check before the copy reports a different message.
    expect(result).toMatchObject(changed("a source path became a symlink during the seed walk"));
  });

  test("a file renamed away after open never yields the new file", async () => {
    write("a.txt", "original");
    const result = await seed(directoryContext(), {
      afterOpen: (rel) => {
        if (rel !== "a.txt") return;
        fs.renameSync(path.join(source, "a.txt"), path.join(base, "a-away.txt"));
        fs.writeFileSync(path.join(source, "a.txt"), "the new file");
      },
    });
    // A rename moves the inode's change time, so the recheck after the copy reports it. The
    // bytes already written to the attempt still come from the open descriptor.
    if (!result.ok) expect(result).toMatchObject(changed("a source file changed during the copy"));
    expect(copied("a.txt")).toBe("original");
  });

  test("fails when a file is edited in place during the copy", async () => {
    write("a.txt", "original");
    fs.utimesSync(path.join(source, "a.txt"), 1_700_000_000, 1_700_000_000);
    const result = await seed(directoryContext(), {
      afterOpen: (rel) => {
        // Same inode, same size: the checks before the copy have already passed.
        if (rel === "a.txt") fs.writeFileSync(path.join(source, "a.txt"), "ORIGINAL");
      },
    });
    expect(result).toMatchObject(changed("a source file changed during the copy"));
  });

  test("fails when a file's directory becomes a symlink to itself before the open", async () => {
    write("sub/a.txt", "original");
    const result = await seed(directoryContext(), {
      beforeOpen: (rel) => {
        if (rel !== "sub/a.txt") return;
        // The file keeps its inode and stamp, so only the parent realpath check sees this.
        fs.renameSync(path.join(source, "sub"), path.join(base, "sub-away"));
        fs.symlinkSync(path.join(base, "sub-away"), path.join(source, "sub"));
      },
    });
    expect(result).toMatchObject(
      changed("a source file's directory no longer resolves to its expected path"),
    );
    expect(fs.existsSync(path.join(layout.attemptDir, "sub", "a.txt"))).toBe(false);
  });

  test("fails when a directory is replaced by another directory while it is listed", async () => {
    write("sub/a.txt", "original");
    const result = await seed(directoryContext(), {
      beforeList: (rel) => {
        if (rel !== "sub") return;
        fs.renameSync(path.join(source, "sub"), path.join(base, "sub-away"));
        write("sub/planted.txt", "planted");
      },
    });
    expect(result).toMatchObject(changed("a source directory was replaced while it was listed"));
    expect(fs.existsSync(path.join(layout.attemptDir, "sub", "planted.txt"))).toBe(false);
  });

  test("fails when a directory is replaced by another directory after its parent's lstat", async () => {
    write("sub/a.txt", "original");
    const result = await seed(directoryContext(), {
      afterLstat: (rel) => {
        if (rel !== "sub") return;
        fs.renameSync(path.join(source, "sub"), path.join(base, "sub-away"));
        write("sub/planted.txt", "planted");
      },
    });
    expect(result).toMatchObject(changed("a source directory was replaced during the seed walk"));
    expect(fs.existsSync(path.join(layout.attemptDir, "sub"))).toBe(false);
  });

  test("names an unreadable source file in the failure message", async () => {
    if (process.getuid?.() === 0) return;
    write("locked.txt", "secret", 0o200);
    const result = await seed();
    expect(result).toMatchObject(changed("a source entry cannot be read (EACCES)"));
  });

  test("blames the attempt directory, not the source, for a destination write fault", async () => {
    if (process.getuid?.() === 0) return;
    write("sub/a.txt", "original");
    const result = await seed(directoryContext(), {
      // The attempt side turns read-only after the copy directory exists.
      beforeOpen: () => {
        fs.chmodSync(path.join(layout.attemptDir, "sub"), 0o500);
      },
    });
    fs.chmodSync(path.join(layout.attemptDir, "sub"), 0o700);
    expect(result).toEqual({
      ok: false,
      code: "workspace_root_unavailable",
      message: "the attempt directory cannot be written (EACCES)",
    });
  });

  test("blames the attempt directory when a copied directory cannot be created", async () => {
    if (process.getuid?.() === 0) return;
    write("sub/a.txt", "original");
    const result = await seed(directoryContext(), {
      afterLstat: (rel) => {
        if (rel === "sub") fs.chmodSync(layout.attemptDir, 0o500);
      },
    });
    fs.chmodSync(layout.attemptDir, 0o700);
    expect(result).toMatchObject({
      ok: false,
      code: "workspace_root_unavailable",
      message: "the attempt directory cannot be written (EACCES)",
    });
  });

  test("names two source names that land on one attempt path", async () => {
    write("a.txt", "original");
    const result = await seed(directoryContext(), {
      // Stands in for "A" and "a" meeting on a case-insensitive attempt volume.
      beforeOpen: (rel) => {
        fs.writeFileSync(path.join(layout.attemptDir, rel), "taken");
      },
    });
    expect(result).toMatchObject(
      changed(
        "two source names map to one attempt path (EEXIST), as on a case-insensitive attempt volume",
      ),
    );
  });

  test("refuses to seed over an existing attempt directory", async () => {
    fs.mkdirSync(layout.attemptDir, { recursive: true });
    const result = await seed();
    expect(result).toMatchObject({ ok: false, code: "workspace_root_unavailable" });
  });
});
