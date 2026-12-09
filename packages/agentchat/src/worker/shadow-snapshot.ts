import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readlink, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { RemoteHeavyRunRequest } from "./testhost-executor.js";

import { signalSubprocessGroup } from "./subprocess-io.js";

export interface ShadowSnapshot {
  root: string;
  dispose: () => Promise<void>;
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function git(
  cwd: string,
  signal: AbortSignal,
  argv: string[],
  stdin?: Uint8Array,
): Promise<Uint8Array> {
  signal.throwIfAborted();
  const proc = Bun.spawn(["git", ...argv], {
    cwd,
    detached: true,
    stdin: stdin === undefined ? "ignore" : new Blob([Uint8Array.from(stdin)]),
    stderr: "ignore",
    stdout: "pipe",
  });
  const abort = (): void => {
    signalSubprocessGroup(proc, "SIGKILL");
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    const [stdout, rc] = await Promise.all([new Response(proc.stdout).bytes(), proc.exited]);
    signal.throwIfAborted();
    if (rc !== 0) throw new Error(`git ${argv[0] ?? ""} exited ${String(rc)}`);
    return stdout;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

function missingFile(error: unknown): null {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
  throw error;
}

function staysInsideSnapshot(root: string, parent: string, target: string): boolean {
  if (isAbsolute(target) || !inside(root, resolve(parent, target))) return false;
  let descends = false;
  for (const part of target.split(sep)) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      // A preceding component can be another symlink, so lexical resolution is insufficient.
      if (descends) return false;
    } else descends = true;
  }
  return true;
}

async function copyEntry(
  source: string,
  root: string,
  key: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const from = resolve(source, key);
  const to = resolve(root, key);
  if (!inside(source, from) || key.split(sep).includes(".git"))
    throw new Error("invalid shadow file path");
  const fromParent = dirname(from);
  const toParent = dirname(to);
  const physicalParent = await realpath(fromParent).catch(missingFile);
  if (physicalParent === null) return;
  if (physicalParent !== fromParent) throw new Error("shadow path crosses a symlink");
  const info = await lstat(from).catch(missingFile);
  if (!info) return;
  await mkdir(toParent, { recursive: true });
  if (info.isSymbolicLink()) {
    const target = await readlink(from);
    if (!staysInsideSnapshot(root, toParent, target)) {
      throw new Error("shadow symlink leaves the snapshot");
    }
    await symlink(target, to);
  } else if (info.isFile()) {
    await copyFile(from, to, constants.COPYFILE_FICLONE);
  } else {
    throw new Error("unsupported shadow file kind");
  }
}

async function copyEntries(
  source: string,
  root: string,
  signal: AbortSignal,
  inventory: Uint8Array,
): Promise<void> {
  const keys = [...new Set(decode(inventory).split("\0").filter(Boolean))];
  for (let i = 0; i < keys.length; i += 16) {
    const copied = await Promise.allSettled(
      keys.slice(i, i + 16).map((key) => copyEntry(source, root, key, signal)),
    );
    for (const result of copied) {
      if (result.status === "rejected") throw result.reason;
    }
  }
}

export async function captureShadowSnapshot(
  req: RemoteHeavyRunRequest,
  signal: AbortSignal,
): Promise<ShadowSnapshot> {
  const cwd = relative(req.worktreeRoot, req.cwd);
  if (!inside(req.worktreeRoot, req.cwd)) throw new Error("shadow cwd is outside its worktree");
  signal.throwIfAborted();
  const source = await realpath(req.worktreeRoot);
  const root = await mkdtemp(join(await realpath(tmpdir()), "penumbra-shadow-"));
  const dispose = (): Promise<void> => rm(root, { recursive: true, force: true });

  try {
    // Borrow only immutable Git objects, never the live worktree or index.
    await git(root, signal, ["clone", "--quiet", "--shared", "--no-checkout", "--", source, root]);
    const origin = await git(source, signal, ["config", "--get", "remote.origin.url"]).catch(
      () => undefined,
    );
    await git(
      root,
      signal,
      origin === undefined
        ? ["remote", "remove", "origin"]
        : ["remote", "set-url", "origin", decode(origin).trimEnd()],
    );
    const index = await git(source, signal, ["ls-files", "--stage", "-z"]);
    await git(root, signal, ["update-index", "-z", "--index-info"], index);
    const inventory = await git(source, signal, [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "-z",
    ]);
    await copyEntries(source, root, signal, inventory);
    signal.throwIfAborted();
    const snapshotCwd = resolve(root, cwd);
    if (!inside(root, await realpath(snapshotCwd)))
      throw new Error("shadow cwd escapes the snapshot");
    return { root, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
