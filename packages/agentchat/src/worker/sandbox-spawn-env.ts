/**
 * Sandbox child-environment construction, split out of sandbox-spawn.ts to
 * keep that module under the max-lines cap. buildSandboxEnv and
 * computeSandboxEnvKeys must stay in lockstep: the security-audit event keys
 * cannot silently drift from the real spawn env.
 */

export const BASE_ENV_KEYS = ["PATH", "HOME", "CI", "TERM"] as const;
export const PASS_THROUGH_ENV_KEYS = ["LANG", "LC_ALL"] as const;

export interface SandboxSpawnEnvInput {
  path?: string;
  cwd: string;
  envOverride?: Record<string, string>;
}

export function isExecutableMissingError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const code = (err as { code?: unknown }).code;
  if (code === "ENOENT") return true;
  const message = (err as { message?: unknown }).message;
  if (typeof message !== "string") return false;
  return /Executable not found/i.test(message);
}

export function buildSandboxEnv(opts: SandboxSpawnEnvInput): Record<string, string> {
  const env: Record<string, string> = {
    PATH: opts.path ?? "/usr/bin:/bin",
    HOME: opts.cwd,
    CI: "true",
    TERM: "dumb",
  };
  for (const key of PASS_THROUGH_ENV_KEYS) {
    const v = Bun.env[key];
    if (v !== undefined) env[key] = v;
  }
  for (const [k, v] of Object.entries(opts.envOverride ?? {})) env[k] = v;
  return env;
}

/**
 * Returns the env var names the sandbox will expose to a child, matching
 * buildSandboxEnv's shape without the values.
 */
export function computeSandboxEnvKeys(envOverride?: Record<string, string>): string[] {
  const keys = new Set<string>(BASE_ENV_KEYS);
  for (const key of PASS_THROUGH_ENV_KEYS) {
    if (Bun.env[key] !== undefined) keys.add(key);
  }
  for (const key of Object.keys(envOverride ?? {})) keys.add(key);
  return [...keys];
}
