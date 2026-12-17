/**
 * Token counts carried on an ACP `session/update.usage_update`.
 *
 * These rows are the named usage source for the included-agentic seats
 * (#711): the bridge reports occupancy as `used`/`size`, and may carry the
 * per-call input and output token counts either directly on the update or
 * under `_meta` (bare, or nested in a `penumbra`, `piAcp` or `pi_acp`
 * container). On agentic (deny_sensitive_reads) dispatches the stdio-acp
 * adapter forwards whatever it finds to the CapturePort, which records it on
 * the t0 `usage-update` row.
 *
 * Semantics: `used` is a context-occupancy snapshot, but these token counts
 * are per call (one usage_update per model call), so a handoff's total is the
 * SUM over its rows (readHandoffTokenUsage, and the cost rollup for input and
 * cache tokens). Other seats do not forward them: their CLI may also be read
 * by a usage poller, and summing both would count the same calls twice.
 */

type UpdateRecord = Record<string, unknown>;

function finiteTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function metaContainers(update: UpdateRecord): UpdateRecord[] {
  const meta = update["_meta"];
  if (typeof meta !== "object" || meta === null) return [];
  const metaRecord = meta as UpdateRecord;
  return [metaRecord, metaRecord["penumbra"], metaRecord["piAcp"], metaRecord["pi_acp"]].filter(
    (container): container is UpdateRecord => typeof container === "object" && container !== null,
  );
}

function firstTokenCount(update: object, keys: readonly string[]): number | undefined {
  const record = update as UpdateRecord;
  for (const container of [record, ...metaContainers(record)]) {
    for (const key of keys) {
      const value = finiteTokenCount(container[key]);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

const CUMULATIVE_KEYS = [
  "cumulative_used",
  "cumulativeUsed",
  "cumulative_tokens",
  "cumulativeTokens",
];
const INPUT_KEYS = ["input_tokens", "inputTokens", "tokens_input"];
const OUTPUT_KEYS = ["output_tokens", "outputTokens", "tokens_output"];

export function cumulativeUsageTokens(update: object): number | undefined {
  return firstTokenCount(update, CUMULATIVE_KEYS);
}

export function usageTokenCounts(update: object): {
  tokens_input?: number;
  tokens_output?: number;
} {
  const input = firstTokenCount(update, INPUT_KEYS);
  const output = firstTokenCount(update, OUTPUT_KEYS);
  return {
    ...(input === undefined ? {} : { tokens_input: input }),
    ...(output === undefined ? {} : { tokens_output: output }),
  };
}
