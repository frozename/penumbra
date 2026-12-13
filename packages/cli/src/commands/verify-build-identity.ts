export function buildMatches(expected: string, archive: string, manifest: unknown): boolean {
  try {
    if (
      typeof expected !== "string" ||
      expected.length !== 40 ||
      !/^[0-9a-f]{40}$/.test(expected) ||
      typeof archive !== "string" ||
      (archive !== expected && archive !== `${expected}\n`) ||
      typeof manifest !== "object" ||
      manifest === null ||
      Array.isArray(manifest) ||
      !Object.prototype.hasOwnProperty.call(manifest, "commit")
    ) {
      return false;
    }

    const commit = (manifest as { commit?: unknown }).commit;
    return typeof commit === "string" && commit === expected;
  } catch {
    return false;
  }
}
