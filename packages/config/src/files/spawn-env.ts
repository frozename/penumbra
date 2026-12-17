/**
 * Spawn-environment merge shared by the stdio-acp adapter and the agentic
 * settle-before-kill rule, so the rule cannot drift from what the child
 * process actually receives.
 *
 * The adapter builds the child environment from these layers, lowest first:
 * the inherited worker environment (host-scrubbed), options.env, then the
 * matching env_by_project overlay. A key named in the unset list is skipped
 * in EVERY layer, so unset wins over options.env and the overlay; it is not
 * applied before them.
 */

/**
 * The unset list the stdio-acp adapter honours. Only the camelCase
 * `unsetEnv` option is read; a snake_case `unset_env` on a stdio-acp seat is
 * accepted by the config schema but ignored by the adapter, so it must have
 * no effect here either.
 */
export function stdioAcpUnsetEnv(options: { readonly unsetEnv?: unknown }): ReadonlySet<string> {
  const value = options.unsetEnv;
  if (!Array.isArray(value)) return new Set();
  return new Set(value.filter((entry): entry is string => typeof entry === "string"));
}

/**
 * Merges the layers into one environment, later layers overriding earlier
 * ones, and skips every key in `unset` whichever layer sets it.
 */
export function mergeSpawnEnvLayers<V>(
  layers: readonly (Readonly<Record<string, V>> | undefined)[],
  unset: ReadonlySet<string>,
): Record<string, V> {
  const merged: Record<string, V> = {};
  for (const layer of layers) {
    if (layer === undefined) continue;
    for (const [key, value] of Object.entries(layer)) {
      if (unset.has(key)) continue;
      merged[key] = value;
    }
  }
  return merged;
}
