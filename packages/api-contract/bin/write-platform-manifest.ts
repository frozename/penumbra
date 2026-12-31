#!/usr/bin/env bun
// Rewrites fixtures/platform/manifest.json from PLATFORM_SUBSET. Run it after a
// subset change, together with the API_CONTRACT_VERSION bump that change needs.
import { API_CONTRACT_VERSION, platformSubsetManifest } from "@penumbra/api-contract";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const target = join(import.meta.dir, "..", "fixtures", "platform", "manifest.json");
writeFileSync(target, `${JSON.stringify(platformSubsetManifest(API_CONTRACT_VERSION), null, 2)}\n`);
process.stdout.write(`wrote ${target}\n`);
