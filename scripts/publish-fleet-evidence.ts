#!/usr/bin/env bun
import { parseArgs } from "node:util";

import { publishFleetEvidence } from "../packages/daemon/src/services/fleet-evidence-publisher.js";

const USAGE = `Usage: bun scripts/publish-fleet-evidence.ts --owner OWNER.json --measurements MEASUREMENTS.json --output SNAPSHOT.json [--max-age-seconds 30]

Join trusted owner observations and matched workload measurements into one local routing snapshot.
This command reads local evidence files and atomically replaces only the named output file.
`;

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: {
        owner: { type: "string" },
        measurements: { type: "string" },
        output: { type: "string" },
        "max-age-seconds": { type: "string", default: "30" },
        help: { type: "boolean" },
      },
    });
    if (values.help) {
      process.stdout.write(USAGE);
    } else {
      const maxAgeSeconds = Number(values["max-age-seconds"]);
      if (!values.owner || !values.measurements || !values.output) throw new Error(USAGE.trim());
      if (!Number.isInteger(maxAgeSeconds) || maxAgeSeconds < 1 || maxAgeSeconds > 600) {
        throw new Error("--max-age-seconds must be an integer between 1 and 600");
      }
      const { snapshot, issues } = await publishFleetEvidence({
        ownerPath: values.owner,
        measurementsPath: values.measurements,
        outputPath: values.output,
        nowMs: Date.now(),
        maxAgeMs: maxAgeSeconds * 1000,
      });
      const candidates = Object.values(snapshot.workloads).flatMap(
        (workload) => workload.candidates,
      );
      process.stdout.write(
        JSON.stringify({
          observedAtMs: snapshot.observedAtMs,
          candidates: candidates.length,
          generationVerified: candidates.filter(({ generationHealthy }) => generationHealthy)
            .length,
          issues,
        }) + "\n",
      );
    }
  } catch (error) {
    process.stderr.write(String(error) + "\n");
    process.exitCode = 1;
  }
}
