import picomatch from "picomatch";

import { colonFormToSdkPattern } from "./mcp-tool-name.js";

export function matchAllowlist(
  yamlList: readonly string[],
  perDispatchCache: ReadonlySet<string>,
  tool_name: string,
  precomputedSdkPatterns?: readonly string[],
): boolean {
  if (perDispatchCache.has(tool_name)) return true;
  const sdkPatterns =
    precomputedSdkPatterns ?? yamlList.map((pattern) => colonFormToSdkPattern(pattern));
  for (const sdkPattern of sdkPatterns) {
    if (picomatch(sdkPattern)(tool_name)) return true;
  }
  return false;
}

/** Canonical delegated fs identities an agentic seat may auto-approve by literal entry. */
export const CANONICAL_DELEGATED_FS_IDENTITIES: ReadonlySet<string> = new Set([
  "fs.read_text_file",
  "fs.write_text_file",
]);

/**
 * Literal allowlist match for the canonical delegated fs identities, scoped to
 * calls the adapter marked as coming from an agentic (deny_sensitive_reads)
 * seat.
 *
 * matchAllowlist rewrites a dotted entry such as "fs.read_text_file" to its SDK
 * form "mcp__fs__read_text_file", so it can never match the canonical identity
 * stdio-acp sends for Pi read/write/edit on agentic seats. This arm closes that
 * gap and nothing else:
 *  - it runs only when the caller set canonicalDelegatedFs, which stdio-acp
 *    sets on deny_sensitive_reads seats only. The executor gate on legacy seats
 *    (fs.write_text_file, terminal.create) never sets it, so dotted entries on
 *    legacy seats keep their existing behaviour (daemon round-trip);
 *  - it applies only to fs.read_text_file and fs.write_text_file, never to
 *    terminal.create or any other dotted name;
 *  - it is exact equality, not a glob, so "fs.*" / "fs:*" do not match.
 */
export function matchCanonicalDelegatedFs(
  yamlList: readonly string[],
  tool_name: string,
  canonicalDelegatedFs: boolean,
): boolean {
  if (!canonicalDelegatedFs) return false;
  if (!CANONICAL_DELEGATED_FS_IDENTITIES.has(tool_name)) return false;
  return yamlList.includes(tool_name);
}
