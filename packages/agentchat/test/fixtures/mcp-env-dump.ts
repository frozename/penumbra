#!/usr/bin/env bun
/**
 * Stands in for the penumbra MCP server: appends the dispatch env it was
 * started with to MCP_ENV_DUMP_FILE as one JSON line, then exits.
 */
import { appendFileSync } from "node:fs";

const dumpFile = process.env.MCP_ENV_DUMP_FILE;
if (dumpFile !== undefined) {
  appendFileSync(
    dumpFile,
    `${JSON.stringify({
      handoff_id: process.env.PENUMBRA_HANDOFF_ID ?? null,
      attribution: process.env.PENUMBRA_ATTRIBUTION ?? null,
    })}\n`,
  );
}
