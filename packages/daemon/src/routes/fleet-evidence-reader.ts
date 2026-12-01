import {
  type FleetPolicySnapshot,
  FleetPolicySnapshotSchema,
  MAX_FLEET_EVIDENCE_BYTES,
} from "@penumbra/core";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

export function readFleetPolicySnapshot(path: string): FleetPolicySnapshot | undefined {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || file.size === 0 || file.size > MAX_FLEET_EVIDENCE_BYTES)
        return undefined;
      const bytes = Buffer.alloc(file.size);
      let read = 0;
      while (read < bytes.length) {
        const count = readSync(fd, bytes, read, bytes.length - read, null);
        if (count === 0) return undefined;
        read += count;
      }
      if (fstatSync(fd).size !== file.size) return undefined;
      const data: unknown = JSON.parse(bytes.toString("utf8"));
      return FleetPolicySnapshotSchema.safeParse(data).data;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}
