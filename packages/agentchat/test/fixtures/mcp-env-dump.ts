#!/usr/bin/env bun
/**
 * Stands in for the penumbra MCP server: appends the dispatch env it was
 * started with to MCP_ENV_DUMP_FILE as one JSON line, then exits. It reads
 * the keys by name because dumping the raw child env is the point.
 */
import { appendFileSync } from "node:fs";

const DUMPED_KEYS = { handoff_id: "PENUMBRA_HANDOFF_ID", attribution: "PENUMBRA_ATTRIBUTION" };

const dumpFile = process.env.MCP_ENV_DUMP_FILE;
if (dumpFile !== undefined) {
  const dump = Object.fromEntries(
    Object.entries(DUMPED_KEYS).map(([field, key]) => [field, process.env[key] ?? null]),
  );
  appendFileSync(dumpFile, `${JSON.stringify(dump)}\n`);
}
