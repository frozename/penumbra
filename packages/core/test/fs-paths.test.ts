import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import {
  FsPathError,
  isGitAutomationPath,
  resolveInsideWorktree,
  resolveInsideWorktreePath,
  resolveWriteTargetPath,
} from "../src/fs-paths.js";

describe("resolveInsideWorktree", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fs-paths-"));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("resolves an absolute path inside the worktree to its realpath", async () => {
    fs.writeFileSync(path.join(tmp, "a.txt"), "x");
    const real = await resolveInsideWorktree(path.join(tmp, "a.txt"), tmp);
    expect(real).toBe(fs.realpathSync(path.join(tmp, "a.txt")));
  });

  it("rejects an absolute path outside the worktree", async () => {
    try {
      await resolveInsideWorktree("/etc/passwd", tmp);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(FsPathError);
      expect((err as FsPathError).code).toBe("outside_worktree");
      expect((err as FsPathError).message).toBe("path is outside the worktree");
      expect((err as FsPathError).message).not.toContain("/etc/passwd");
    }
  });

  it("rejects a missing relative-with-.. path as outside_worktree (security-first)", async () => {
    // Even when the leaf doesn't exist, a path whose textual form escapes the
    // worktree should be flagged as outside_worktree, not not_found. The helper
    // realpaths the parent dir to keep canonical platform translation working
    // (e.g. macOS /var -> /private/var) without losing escape detection.
    const escape = path.join(tmp, "..", "something.txt");
    try {
      await resolveInsideWorktree(escape, tmp);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(FsPathError);
      expect((err as FsPathError).code).toBe("outside_worktree");
      expect((err as FsPathError).message).toBe("path is outside the worktree");
    }
  });

  it("rejects a symlink whose realpath is outside the worktree", async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-paths-outside-"));
    const outsideTarget = path.join(outsideDir, "target.txt");
    fs.writeFileSync(outsideTarget, "secret");
    fs.symlinkSync(outsideTarget, path.join(tmp, "link"));
    try {
      await resolveInsideWorktree(path.join(tmp, "link"), tmp);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(FsPathError);
      expect((err as FsPathError).code).toBe("outside_worktree");
      expect((err as FsPathError).message).toBe("path is outside the worktree");
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("rejects a missing descendant below a symlink whose realpath is outside the worktree", async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-paths-outside-"));
    fs.symlinkSync(outsideDir, path.join(tmp, "link"));
    try {
      await resolveInsideWorktree(path.join(tmp, "link", "missing", "child"), tmp);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(FsPathError);
      expect((err as FsPathError).code).toBe("outside_worktree");
      expect((err as FsPathError).message).toBe("path is outside the worktree");
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("rejects a symlink cycle inside the worktree as outside_worktree", async () => {
    fs.symlinkSync("cycle", path.join(tmp, "cycle"));

    try {
      await resolveInsideWorktree(path.join(tmp, "cycle", "missing", "child"), tmp);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(FsPathError);
      expect((err as FsPathError).code).toBe("outside_worktree");
      expect((err as FsPathError).message).toBe("path is outside the worktree");
    }
  });

  it("rejects non-ENOENT failures while walking missing-path ancestors", async () => {
    const existing = path.join(tmp, "existing");
    fs.mkdirSync(existing);
    const cycleAncestor = path.join(existing, "cycle");
    const missingAncestor = path.join(cycleAncestor, "missing");
    const candidate = path.join(missingAncestor, "child");
    const tmpReal = fs.realpathSync(tmp);

    function fakeRealpath(input: fs.PathLike): Promise<string>;
    function fakeRealpath(
      input: fs.PathLike,
      options: fs.BufferEncodingOption,
    ): Promise<Buffer<ArrayBuffer>>;
    function fakeRealpath(
      input: fs.PathLike,
      options?: fs.ObjectEncodingOptions | BufferEncoding | null,
    ): Promise<string | Buffer>;
    function fakeRealpath(input: fs.PathLike): Promise<string | Buffer<ArrayBuffer>> {
      const inputPath = String(input);
      if (inputPath === tmp) return Promise.resolve(tmpReal);
      if (inputPath === candidate || inputPath === missingAncestor) {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      }
      if (inputPath === cycleAncestor) {
        throw Object.assign(new Error("too many symbolic links"), { code: "ELOOP" });
      }
      return Promise.resolve(fs.realpathSync(inputPath));
    }
    const realpathSpy = spyOn(fsPromises, "realpath").mockImplementation(fakeRealpath);

    try {
      await resolveInsideWorktree(candidate, tmp);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(FsPathError);
      expect((err as FsPathError).code).toBe("outside_worktree");
      expect((err as FsPathError).message).toBe("path is outside the worktree");
    } finally {
      realpathSpy.mockRestore();
    }
  });

  it("accepts a path already inside a symlinked worktree after realpath resolution", async () => {
    const realRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fs-paths-real-"));
    const symlinkRoot = path.join(tmp, "alias");
    fs.symlinkSync(realRoot, symlinkRoot);
    fs.mkdirSync(path.join(realRoot, "nested"));
    fs.writeFileSync(path.join(realRoot, "nested", "file.txt"), "x");

    const resolved = await resolveInsideWorktree(
      path.join(realRoot, "nested", "file.txt"),
      symlinkRoot,
    );
    expect(resolved).toBe(fs.realpathSync(path.join(realRoot, "nested", "file.txt")));
  });

  it('throws FsPathError with code "worktree_missing" when the worktree itself is gone', async () => {
    const missingWorktree = path.join(tmp, "missing-worktree");
    try {
      await resolveInsideWorktree("file.txt", missingWorktree);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(FsPathError);
      expect((err as FsPathError).code).toBe("worktree_missing");
      expect((err as FsPathError).message).toContain("worktree_missing");
      expect((err as FsPathError).message).toContain(missingWorktree);
    }
  });

  it('throws FsPathError with code "not_found" for missing path', async () => {
    try {
      await resolveInsideWorktree(path.join(tmp, "nope.txt"), tmp);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(FsPathError);
      expect((err as FsPathError).code).toBe("not_found");
    }
  });

  it("keeps normal ENOENT missing chains classified as not_found", async () => {
    fs.mkdirSync(path.join(tmp, "existing"));

    try {
      await resolveInsideWorktree(path.join(tmp, "existing", "missing", "child"), tmp);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(FsPathError);
      expect((err as FsPathError).code).toBe("not_found");
    }
  });

  it("uses the identical generic error for existing and nonexistent outside paths", async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-paths-outside-"));
    const existingOutside = path.join(outsideDir, "secret.txt");
    const missingOutside = path.join(outsideDir, "missing.txt");
    fs.writeFileSync(existingOutside, "secret");

    async function capture(userPath: string): Promise<{ code: string; message: string }> {
      try {
        await resolveInsideWorktree(userPath, tmp);
        throw new Error("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(FsPathError);
        return { code: (err as FsPathError).code, message: (err as FsPathError).message };
      }
    }

    try {
      const existing = await capture(existingOutside);
      const missing = await capture(missingOutside);

      expect(existing).toEqual({
        code: "outside_worktree",
        message: "path is outside the worktree",
      });
      expect(missing).toEqual(existing);
      expect(existing.message).not.toContain(outsideDir);
      expect(missing.message).not.toContain(outsideDir);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe("resolveInsideWorktreePath", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fs-paths-ret-"));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("returns the resolved path alongside the canonical worktree root", async () => {
    const real = await fsPromises.realpath(tmp);
    fs.writeFileSync(path.join(tmp, "f.txt"), "x");
    const result = await resolveInsideWorktreePath("f.txt", tmp);
    expect(result.resolved).toBe(path.join(real, "f.txt"));
    expect(result.worktreeReal).toBe(real);
  });

  it("canonicalizes a symlinked worktree root exactly once for callers", async () => {
    const real = await fsPromises.realpath(tmp);
    const linkRoot = path.join(os.tmpdir(), `fs-paths-link-${String(Date.now())}`);
    await fsPromises.symlink(tmp, linkRoot);
    try {
      fs.writeFileSync(path.join(tmp, "f.txt"), "x");
      const result = await resolveInsideWorktreePath("f.txt", linkRoot);
      expect(result.worktreeReal).toBe(real);
      expect(result.resolved).toBe(path.join(real, "f.txt"));
    } finally {
      fs.rmSync(linkRoot, { force: true });
    }
  });
});

describe("resolveWriteTargetPath", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fs-paths-wr-"));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("resolves an existing target through symlinks", async () => {
    const real = await fsPromises.realpath(tmp);
    fs.mkdirSync(path.join(tmp, ".git"));
    await fsPromises.symlink(path.join(tmp, ".git"), path.join(tmp, "gitalias"), "dir");
    const result = await resolveWriteTargetPath("gitalias/config", tmp);
    expect(result.resolved).toBe(path.join(real, ".git", "config"));
    expect(result.worktreeReal).toBe(real);
  });

  it("resolves a missing leaf through its deepest existing ancestor", async () => {
    const real = await fsPromises.realpath(tmp);
    fs.mkdirSync(path.join(tmp, "src"));
    const result = await resolveWriteTargetPath("src/new-file.ts", tmp);
    expect(result.resolved).toBe(path.join(real, "src", "new-file.ts"));
  });

  it("resolves a missing deep leaf through a symlinked directory", async () => {
    const real = await fsPromises.realpath(tmp);
    fs.mkdirSync(path.join(tmp, ".git"));
    await fsPromises.symlink(path.join(tmp, ".git"), path.join(tmp, "gitalias"), "dir");
    const result = await resolveWriteTargetPath("gitalias/new-hook", tmp);
    expect(result.resolved).toBe(path.join(real, ".git", "new-hook"));
  });

  it("denies a target that escapes the worktree through a symlink", async () => {
    await fsPromises.symlink("/etc", path.join(tmp, "etc-link"), "dir");
    const outside = await resolveWriteTargetPath("etc-link/hosts", tmp).catch(
      (err: unknown) => err,
    );
    expect(outside).toBeInstanceOf(FsPathError);
    expect((outside as FsPathError).code).toBe("outside_worktree");
  });
});

describe("isGitAutomationPath", () => {
  it("denies git metadata and automation-consumed paths", () => {
    for (const p of [
      ".git/config",
      ".git",
      "nested/.git/HEAD",
      ".githooks/pre-commit",
      "hooks/.githooks/post-merge",
      ".gitattributes",
      "sub/.gitattributes",
      ".pre-commit-config.yaml",
      "deep/dir/.pre-commit-config.yaml",
      ".gitmodules",
      "sub/.gitmodules",
    ]) {
      expect(isGitAutomationPath(p)).toBe(true);
    }
  });

  it("allows ordinary paths", () => {
    for (const p of [
      "src/index.ts",
      ".gitignore",
      "docs/git-attributes-guide.md",
      "src/git/hooks.ts",
      "pre-commit-plan.md",
    ]) {
      expect(isGitAutomationPath(p)).toBe(false);
    }
  });

  it("denies hook-runner automation paths (husky, lefthook, lint-staged, simple-git-hooks)", () => {
    for (const p of [
      ".husky",
      ".husky/pre-commit",
      "nested/.husky/pre-commit",
      "lefthook.yml",
      ".lefthook.yml",
      "lefthook-local.yml",
      ".lefthook",
      ".lefthook/pre-commit",
      "lefthook.yaml",
      "lefthook.json",
      "lefthook.jsonc",
      "lefthook.toml",
      ".lefthook.yaml",
      ".lefthook.json",
      ".lefthook.jsonc",
      ".lefthook.toml",
      "lefthook-local.yaml",
      "lefthook-local.json",
      ".lefthook-local.yml",
      ".lefthook-local.yaml",
      ".lefthook-local.json",
      ".lefthook-local.toml",
      "sub/lefthook.json",
      "deep/dir/lefthook-local.yml",
      ".config/lefthook.yml",
      ".config/lefthook",
      ".config/lefthook.yaml",
      "nested/.config/lefthook.toml",
      "deep/dir/.config/lefthook.yml",
      ".huskyrc",
      ".huskyrc.json",
      ".huskyrc.yml",
      "nested/.huskyrc",
      "husky.config.js",
      "husky.config.mjs",
      ".lintstagedrc",
      ".lintstagedrc.json",
      "lint-staged.config.js",
      "lint-staged.config.mjs",
      ".simple-git-hooks",
      ".simple-git-hooks.json",
      "simple-git-hooks.json",
      "simple-git-hooks.js",
      "simple-git-hooks.cjs",
      "simple-git-hooks.mjs",
      "simple-git-hooks.yml",
      "deep/dir/lint-staged.config.ts",
    ]) {
      expect(isGitAutomationPath(p)).toBe(true);
    }
  });

  it("matches fenced names case-insensitively for every fenced name", () => {
    for (const p of [
      ".HUSKY/pre-commit",
      ".GitAttributes",
      ".GITATTRIBUTES",
      ".GitModules",
      ".Pre-Commit-Config.yaml",
      "LEFTHOOK.YML",
      ".LEFTHOOK.YML",
      "Lefthook-Local.yml",
      ".LEFTHOOK",
      "Lefthook.JSONC",
      "Lefthook-Local.Toml",
      ".CONFIG/LEFTHOOK.YML",
      "nested/.Config/lefthook.yaml",
      ".HUSKYRC",
      ".Huskyrc.JSON",
      "HUSKY.CONFIG.JS",
      ".LintStagedrc.JSON",
      "Lint-Staged.Config.JS",
      ".Simple-Git-Hooks.yml",
      "Simple-Git-Hooks.JSON",
    ]) {
      expect(isGitAutomationPath(p)).toBe(true);
    }
  });

  it("allows paths that merely resemble fenced automation names", () => {
    for (const p of [
      "src/husky.ts",
      "src/lefthook.ts",
      "docs/lefthook-guide.md",
      "docs/.config/notes.md",
      "src/lint-staged.ts",
      "src/simple-git-hooks.ts",
      "simple-git-hooks.ts",
      "notes/gitattributes.txt",
      "src/pre-commit.ts",
    ]) {
      expect(isGitAutomationPath(p)).toBe(false);
    }
  });
});
