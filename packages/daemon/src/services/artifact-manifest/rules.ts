import type { ArtifactManifestEntry, ArtifactManifestSource } from "@penumbra/api-contract";

import { canonicalJson, sha256Hex } from "@penumbra/core/evals/canonical";

/**
 * An attempt's export set: workspace-relative path → the bytes an export
 * delivered there. Penumbra records no export set yet, so every manifest is
 * built against EMPTY_EXPORT_SET and every entry is a workspace entry.
 */
export type ExportSet = ReadonlyMap<string, { readonly sha256: string; readonly size: number }>;

export const EMPTY_EXPORT_SET: ExportSet = new Map();

/**
 * cell_export only for a regular file whose path is in the export set and
 * whose bytes are exactly the exported ones; a file overwritten, rewritten or
 * replaced by a link after the export is a workspace file.
 */
export function entrySource(
  file: { path: string; sha256: string; bytes: number; regular: boolean },
  exportSet: ExportSet,
): ArtifactManifestSource {
  const exported = exportSet.get(file.path);
  if (!file.regular || exported === undefined) return "workspace";
  return exported.sha256 === file.sha256 && exported.size === file.bytes
    ? "cell_export"
    : "workspace";
}

export const DEFAULT_MEDIA_TYPE = "application/octet-stream";

const MEDIA_TYPES: Readonly<Record<string, string>> = {
  csv: "text/csv",
  css: "text/css",
  gif: "image/gif",
  gz: "application/gzip",
  htm: "text/html",
  html: "text/html",
  ipynb: "application/x-ipynb+json",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  js: "text/javascript",
  json: "application/json",
  jsonl: "application/jsonl",
  log: "text/plain",
  markdown: "text/markdown",
  md: "text/markdown",
  mjs: "text/javascript",
  parquet: "application/vnd.apache.parquet",
  pdf: "application/pdf",
  png: "image/png",
  py: "text/x-python",
  sql: "application/sql",
  svg: "image/svg+xml",
  tar: "application/x-tar",
  tsv: "text/tab-separated-values",
  txt: "text/plain",
  webp: "image/webp",
  xml: "application/xml",
  yaml: "application/yaml",
  yml: "application/yaml",
  zip: "application/zip",
};

/** The media type of a path's extension, lower case and without parameters. */
export function mediaTypeFor(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return DEFAULT_MEDIA_TYPE;
  return MEDIA_TYPES[name.slice(dot + 1).toLowerCase()] ?? DEFAULT_MEDIA_TYPE;
}

/**
 * sha256 of the RFC 8785 (JCS) serialisation of the entries, UTF-8. The
 * entries hold only strings, integers, booleans, null and arrays, for which
 * key-sorted JSON.stringify is the JCS form.
 */
export function manifestDigest(entries: readonly ArtifactManifestEntry[]): string {
  return `sha256:${sha256Hex(Buffer.from(canonicalJson(entries), "utf8"))}`;
}
