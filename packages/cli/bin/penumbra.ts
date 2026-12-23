#!/usr/bin/env bun
import { Branding } from "@penumbra/core/branding";
import { Database } from "bun:sqlite";

import { idleDrainTick } from "../src/commands/drain-idle.js";
import { resolveCliStorageRoot } from "../src/storage-root.js";

// Bootstrap the homebrew-supplied sqlite for sqlite-vec on macOS.
// Must run before any `new Database(...)` call. Idempotent.
try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  /* already loaded or not available */
}

function liveRoot(): string {
  try {
    return resolveCliStorageRoot();
  } catch {
    return process.env.PENUMBRA_STORAGE_ROOT ?? Branding.storageRoot;
  }
}

// Scheduled drains tick every 20 seconds; an idle tick must not load the CLI.
const tick = idleDrainTick(process.argv.slice(2), liveRoot());
if (tick !== "full") {
  process.stdout.write(tick === "idle" ? "[]\n" : JSON.stringify({ deferred: "locked" }) + "\n");
  process.exit(0);
}
await import("./penumbra-main.js");
