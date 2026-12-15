import type { WorktreeCommandRunner, WorktreeCommandRunnerOptions } from "./manager.js";

interface CommandError {
  code?: number | string | null;
  stderr?: unknown;
}

function extractExitCode(err: unknown): number | string | null | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  return (err as CommandError).code;
}

function extractStderr(err: unknown): string {
  if (typeof err !== "object" || err === null) return "";
  const raw = (err as CommandError).stderr;
  if (typeof raw === "string") return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw).toString();
  return "";
}

// A child killed by its own timeout: execFile reports killed/signal and no
// exit code. Callers on a bounded path treat this as "unlanded" so the
// branch survives instead of being lost to a wedged git process.
function isTimeoutKill(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { killed?: boolean; code?: number | string | null; signal?: string | null };
  if (e.killed === true) return true;
  return (e.signal === "SIGTERM" || e.signal === "SIGKILL") && e.code === null;
}

function probeOpts(cwd: string, timeoutMs?: number): WorktreeCommandRunnerOptions {
  return { cwd, ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}) };
}

// Shared land-status probes used by branch cleanup guards. The primitive checks
// stay conservative: unexpected exits rethrow or return "error" so callers can
// preserve branches fail-closed.
export type BranchLandStatus = "landed" | "unlanded" | "error";

export async function isAncestorOf(
  runner: WorktreeCommandRunner,
  repoDir: string,
  candidateRef: string,
  baseRef: string,
  timeoutMs?: number,
): Promise<boolean> {
  try {
    await runner(
      "git",
      ["merge-base", "--is-ancestor", candidateRef, baseRef],
      probeOpts(repoDir, timeoutMs),
    );
    return true;
  } catch (err) {
    if (isTimeoutKill(err)) throw err;
    const code = extractExitCode(err);
    if (code === 1) return false;
    throw new Error(
      `git merge-base --is-ancestor ${candidateRef} ${baseRef} failed (${String(code)}): ${extractStderr(err).slice(0, 500)}`,
    );
  }
}

export async function isThreeDotDiffEmpty(
  runner: WorktreeCommandRunner,
  repoDir: string,
  candidateRef: string,
  baseRef: string,
  timeoutMs?: number,
): Promise<boolean> {
  const { stdout } = await runner(
    "git",
    ["diff", "--stat", `${baseRef}...${candidateRef}`],
    probeOpts(repoDir, timeoutMs),
  );
  return stdout.trim().length === 0;
}

function isUnsupportedMergeTreeWriteTreeError(err: unknown): boolean {
  const code = extractExitCode(err);
  const stderr = extractStderr(err);
  return code === 128 || /(?:unknown (?:option|rev(?:ision)?)|usage:)/i.test(stderr);
}

async function classifyWithLegacyMergeTree(
  runner: WorktreeCommandRunner,
  repoDir: string,
  baseRef: string,
  candidateRef: string,
  timeoutMs?: number,
): Promise<BranchLandStatus> {
  try {
    const { stdout: mergeBase } = await runner(
      "git",
      ["merge-base", baseRef, candidateRef],
      probeOpts(repoDir, timeoutMs),
    );
    const resolvedMergeBase = mergeBase.trim();
    if (resolvedMergeBase.length === 0) return "error";
    const { stdout } = await runner(
      "git",
      ["merge-tree", resolvedMergeBase, baseRef, candidateRef],
      probeOpts(repoDir, timeoutMs),
    );
    return stdout.trim().length === 0 ? "landed" : "unlanded";
  } catch (err) {
    if (isTimeoutKill(err)) throw err;
    return "error";
  }
}

export async function classifyBranchByContent(
  runner: WorktreeCommandRunner,
  repoDir: string,
  baseRef: string,
  candidateRef: string,
  timeoutMs?: number,
): Promise<BranchLandStatus> {
  // Squash lands create a new commit, so the branch tip is not an ancestor of
  // main even when its tree is already present. merge-tree lets us compare the
  // in-memory merge result without touching the working tree.
  let baseTree: string;
  try {
    const { stdout } = await runner(
      "git",
      ["rev-parse", `${baseRef}^{tree}`],
      probeOpts(repoDir, timeoutMs),
    );
    baseTree = stdout.trim();
  } catch (err) {
    if (isTimeoutKill(err)) throw err;
    return "error";
  }

  try {
    const { stdout } = await runner(
      "git",
      ["merge-tree", "--write-tree", baseRef, candidateRef],
      probeOpts(repoDir, timeoutMs),
    );
    return stdout.trim() === baseTree ? "landed" : "unlanded";
  } catch (err) {
    if (isTimeoutKill(err)) throw err;
    const code = extractExitCode(err);
    if (code === 1) return "unlanded";
    if (!isUnsupportedMergeTreeWriteTreeError(err)) return "error";
    return await classifyWithLegacyMergeTree(runner, repoDir, baseRef, candidateRef, timeoutMs);
  }
}

export async function classifyBranchLandStatus(
  runner: WorktreeCommandRunner,
  repoDir: string,
  candidateRef: string,
  baseRef: string,
  timeoutMs?: number,
): Promise<BranchLandStatus> {
  try {
    if (await isAncestorOf(runner, repoDir, candidateRef, baseRef, timeoutMs)) {
      return "landed";
    }
    if (await isThreeDotDiffEmpty(runner, repoDir, candidateRef, baseRef, timeoutMs)) {
      return "landed";
    }
    return await classifyBranchByContent(runner, repoDir, baseRef, candidateRef, timeoutMs);
  } catch (err) {
    // A probe killed by its own timeout means "could not prove it landed":
    // report unlanded so bounded callers preserve the branch fail-closed.
    if (timeoutMs !== undefined && isTimeoutKill(err)) return "unlanded";
    return "error";
  }
}
