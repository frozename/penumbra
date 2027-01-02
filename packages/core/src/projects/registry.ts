import { readFileSync, realpathSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";

import { type ProjectKind, ProjectKindSchema } from "./kind.js";
import {
  type ProjectEntry,
  ProjectRegistryFileSchema,
  type ResolvedProjectEntry,
} from "./schema.js";
export { getGithubRepo } from "./schema.js";

const { resolveOperatorConfigPath } = createRequire(import.meta.url)(
  "../../../config/src/files/operator-paths.js",
) as {
  resolveOperatorConfigPath: (filename: string, env: Record<string, string | undefined>) => string;
};

const missingWarnings = new Set<string>();
const canonicalizationWarnings = new Set<string>();

export class ProjectRegistryParseError extends Error {
  constructor(path: string, cause: unknown) {
    super(`project registry ${path}: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "ProjectRegistryParseError";
  }
}

export class ProjectRegistryDuplicateId extends Error {
  readonly id: string;

  constructor(id: string, filePath: string) {
    super(`project registry ${filePath}: duplicate project_id ${id}`);
    this.name = "ProjectRegistryDuplicateId";
    this.id = id;
  }
}

export class ProjectRegistry {
  #entries: Map<string, ResolvedProjectEntry>;

  constructor(entries: Map<string, ResolvedProjectEntry>) {
    this.#entries = entries;
    Object.freeze(this);
  }

  get(project_id: string): ResolvedProjectEntry | undefined {
    return this.#entries.get(project_id);
  }

  has(project_id: string): boolean {
    return this.#entries.has(project_id);
  }

  list(): ResolvedProjectEntry[] {
    return [...this.#entries.values()];
  }

  get size(): number {
    return this.#entries.size;
  }
}

export function defaultProjectRegistryPath(): string {
  return resolveOperatorConfigPath("projects.yaml", process.env);
}

export function loadProjectRegistry(filePath = defaultProjectRegistryPath()): ProjectRegistry {
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = parseProjectRegistryYaml(raw);
    const file = ProjectRegistryFileSchema.parse(parsed);
    const entries = buildResolvedEntries(file.projects, filePath);
    return new ProjectRegistry(Object.freeze(entries));
  } catch (err) {
    if (isMissingFileError(err)) {
      warnMissingRegistry(filePath);
      return new ProjectRegistry(Object.freeze(new Map<string, ResolvedProjectEntry>()));
    }
    if (err instanceof ProjectRegistryDuplicateId) {
      throw err;
    }
    throw new ProjectRegistryParseError(filePath, err);
  }
}

// Unlike loadProjectRegistry, a missing or unreadable file throws (the fs error
// propagates with its `code` intact) — callers decide whether ENOENT is benign.
export async function loadProjectRegistryAsync(
  filePath = defaultProjectRegistryPath(),
): Promise<ProjectRegistry> {
  const raw = await readFile(filePath, "utf8");
  try {
    const parsed = parseProjectRegistryYaml(raw);
    const file = ProjectRegistryFileSchema.parse(parsed);
    const entries = await buildResolvedEntriesAsync(file.projects, filePath);
    return new ProjectRegistry(Object.freeze(entries));
  } catch (err) {
    if (err instanceof ProjectRegistryDuplicateId) {
      throw err;
    }
    throw new ProjectRegistryParseError(filePath, err);
  }
}

function buildResolvedEntries(
  projects: ProjectEntry[],
  filePath: string,
): Map<string, ResolvedProjectEntry> {
  const entries = new Map<string, ResolvedProjectEntry>();
  for (const entry of projects) {
    if (entry.remote && entry.gh_repo) {
      throw new Error(
        `entry ${entry.project_id} declares both legacy gh_repo and remote; pick one`,
      );
    }
    if (entries.has(entry.project_id)) {
      throw new ProjectRegistryDuplicateId(entry.project_id, filePath);
    }
    const resolvedRoot = canonicalizeRoot(entry, filePath);
    entries.set(
      entry.project_id,
      resolvedRoot ? { ...entry, canonical_root_path: resolvedRoot } : entry,
    );
  }
  return entries;
}

async function buildResolvedEntriesAsync(
  projects: ProjectEntry[],
  filePath: string,
): Promise<Map<string, ResolvedProjectEntry>> {
  const resolved = await Promise.all(
    projects.map(async (entry) => {
      if (entry.remote && entry.gh_repo) {
        throw new Error(
          `entry ${entry.project_id} declares both legacy gh_repo and remote; pick one`,
        );
      }
      const resolvedRoot = await canonicalizeRootAsync(entry, filePath);
      return resolvedRoot ? { ...entry, canonical_root_path: resolvedRoot } : entry;
    }),
  );
  const entries = new Map<string, ResolvedProjectEntry>();
  for (const entry of resolved) {
    if (entries.has(entry.project_id)) {
      throw new ProjectRegistryDuplicateId(entry.project_id, filePath);
    }
    entries.set(entry.project_id, entry);
  }
  return entries;
}

async function canonicalizeRootAsync(
  entry: ProjectEntry,
  filePath: string,
): Promise<string | undefined> {
  if (entry.root_path === undefined) return undefined;
  try {
    const resolved = await realpath(entry.root_path);
    return resolved !== entry.root_path ? resolved : undefined;
  } catch (err) {
    warnCanonicalizationFailure(entry, filePath, err);
    return undefined;
  }
}

function canonicalizeRoot(entry: ProjectEntry, filePath: string): string | undefined {
  if (entry.root_path === undefined) return undefined;
  try {
    const resolved = realpathSync(entry.root_path);
    return resolved !== entry.root_path ? resolved : undefined;
  } catch (err) {
    warnCanonicalizationFailure(entry, filePath, err);
    return undefined;
  }
}

function warnCanonicalizationFailure(
  entry: ProjectEntry & { root_path: string },
  filePath: string,
  err: unknown,
): void {
  const warningKey = `${filePath}\0${entry.project_id}\0${entry.root_path}`;
  if (canonicalizationWarnings.has(warningKey)) return;
  if (canonicalizationWarnings.size >= 256) canonicalizationWarnings.clear();
  canonicalizationWarnings.add(warningKey);
  const detail =
    (err as { code?: string } | null)?.code ?? (err instanceof Error ? err.message : String(err));
  console.warn(
    `project registry ${sanitizeLogValue(filePath)}: canonicalization failed for project_id=${sanitizeLogValue(entry.project_id)} root=${sanitizeLogValue(entry.root_path)}: ${sanitizeLogValue(detail)}`,
  );
}

function warnMissingRegistry(filePath: string): void {
  if (missingWarnings.has(filePath)) return;
  missingWarnings.add(filePath);
  console.warn(
    `project registry ${sanitizeLogValue(filePath)} not found; continuing without project registry`,
  );
}

function isMissingFileError(err: unknown): boolean {
  return err instanceof Error && "code" in err && (err as { code?: string }).code === "ENOENT";
}

function sanitizeLogValue(value: string): string {
  const escaped = value.replaceAll("\n", "\\n").replaceAll("\r", "\\r").replaceAll("\t", "\\t");
  if (escaped.length <= 256) return escaped;
  return `${escaped.slice(0, 253)}...`;
}

const ENTRY_RE = /^\s*-\s+project_id:[ \t]*(\S.*)$/;
const PROJECT_ID_RE = /^\s*project_id:[ \t]*(\S.*)$/;
const ROOT_PATH_RE = /^\s*root_path:[ \t]*(\S.*)$/;
const GH_REPO_RE = /^\s*gh_repo:[ \t]*(\S.*)$/;
const KIND_RE = /^\s*kind:[ \t]*(\S.*)$/;
const RECONCILE_RE = /^\s*reconcile:[ \t]*(\S.*)$/;
const AUTO_REBASE_RE = /^\s*auto_rebase:[ \t]*(\S.*)$/;
const PACKAGE_MANAGER_RE = /^\s*package_manager:[ \t]*(\S.*)$/;
const VERIFY_BLOCK_RE = /^\s*verify:\s*$/;
const VERIFY_STAGE_RE = /^\s+(typecheck|tests):\s*$/;
const REMOTE_BLOCK_RE = /^\s*remote:\s*$/;
const DREAMING_BLOCK_RE = /^\s*dreaming:\s*$/;
const REMOTE_KIND_RE = /^\s+kind:[ \t]*(\S.*)$/;
const REMOTE_REPO_RE = /^\s+repo:[ \t]*(\S.*)$/;
const RESEARCH_PROVIDER_RE = /^\s+research_provider:[ \t]*(\S.*)$/;
const ALLOWED_DOMAINS_RE = /^\s+allowed_domains:\s*$/;
const DOMAIN_ITEM_RE = /^\s+-[ \t]*(\S.*)$/;
const COMMENT_RE = /^\s*#/;
const INDENT_RE = /^(\s*)/;

function parseProjectRegistryYaml(raw: string): unknown {
  const lines = raw.replaceAll("\r\n", "\n").split("\n");
  const projectsIndex = lines.findIndex((line) => line.trim() === "projects:");
  if (projectsIndex < 0) throw new Error("missing projects root key");

  const state: ParserState = { entries: [], current: null, sawEntry: false };

  for (let i = projectsIndex + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (!line.trim() || COMMENT_RE.test(line)) continue;
    i = dispatchLine(line, i, lines, state);
  }

  finalizeParserState(state);
  return { projects: state.entries };
}

// The file schema checks each entry, including the root_path rule per kind.
type DraftEntry = Partial<Omit<ProjectEntry, "kind" | "root_path">> & {
  kind?: ProjectKind;
  root_path?: string;
};

interface ParserState {
  entries: DraftEntry[];
  current: DraftEntry | null;
  sawEntry: boolean;
}

function dispatchLine(line: string, i: number, lines: string[], state: ParserState): number {
  if (tryApplyScalarLine(line, state)) return i;

  if (REMOTE_BLOCK_RE.test(line)) {
    const consumed = parseRemoteBlock(line, lines, i + 1, state);
    return i + consumed;
  }

  if (DREAMING_BLOCK_RE.test(line)) {
    const consumed = parseDreamingBlock(line, lines, i + 1, state);
    return i + consumed;
  }

  if (VERIFY_BLOCK_RE.test(line)) {
    const consumed = parseVerifyBlock(line, lines, i + 1, state);
    return i + consumed;
  }

  throw new Error(`unrecognized registry yaml line: ${line}`);
}

function tryApplyScalarLine(line: string, state: ParserState): boolean {
  const entryMatch = ENTRY_RE.exec(line);
  if (entryMatch) {
    flushCurrentEntry(state);
    state.current = { project_id: unquote(entryMatch[1] ?? "") };
    state.sawEntry = true;
    return true;
  }

  const projectIdMatch = PROJECT_ID_RE.exec(line);
  if (projectIdMatch) {
    state.current ??= {};
    state.current.project_id = unquote(projectIdMatch[1] ?? "");
    return true;
  }

  const rootPathMatch = ROOT_PATH_RE.exec(line);
  if (rootPathMatch) {
    state.current ??= {};
    state.current.root_path = unquote(rootPathMatch[1] ?? "");
    return true;
  }

  const ghRepoMatch = GH_REPO_RE.exec(line);
  if (ghRepoMatch) {
    state.current ??= {};
    state.current.gh_repo = unquote(ghRepoMatch[1] ?? "");
    return true;
  }

  const reconcileMatch = RECONCILE_RE.exec(line);
  if (reconcileMatch) {
    state.current ??= {};
    state.current.reconcile = unquote(reconcileMatch[1] ?? "") as ProjectEntry["reconcile"];
    return true;
  }

  return (
    tryApplyAutoRebaseLine(line, state) ||
    tryApplyPackageManagerLine(line, state) ||
    tryApplyKindLine(line, state)
  );
}

// An unknown kind fails the load. Nested `kind:` lines (remote) never get
// here: their block parser consumes them.
function tryApplyKindLine(line: string, state: ParserState): boolean {
  const match = KIND_RE.exec(line);
  if (!match) return false;
  const value = unquote(match[1] ?? "");
  const kind = ProjectKindSchema.safeParse(value);
  if (!kind.success) throw new Error(`unsupported project kind: ${value}`);
  state.current ??= {};
  state.current.kind = kind.data;
  return true;
}

function tryApplyPackageManagerLine(line: string, state: ParserState): boolean {
  const match = PACKAGE_MANAGER_RE.exec(line);
  if (!match) return false;
  state.current ??= {};
  state.current.package_manager = unquote(match[1] ?? "") as ProjectEntry["package_manager"];
  return true;
}

// #233: only a bare true or false is accepted. Any other value, including a
// quoted one, fails the registry load instead of being read as a string.
function tryApplyAutoRebaseLine(line: string, state: ParserState): boolean {
  const match = AUTO_REBASE_RE.exec(line);
  if (!match) return false;
  const value = stripTrailingInlineComment(match[1] ?? "").trim();
  if (value !== "true" && value !== "false") {
    throw new Error(`auto_rebase must be true or false, got: ${value}`);
  }
  state.current ??= {};
  state.current.auto_rebase = value === "true";
  return true;
}

function flushCurrentEntry(state: ParserState): void {
  if (state.current?.project_id) {
    state.entries.push(state.current);
  } else if (state.current) {
    throw new Error("incomplete project entry");
  }
}

type RemoteFields = { kind?: string; repo?: string };

// Applies one remote child line to `fields`; false when the block ends here.
// Once kind and repo are read, a sibling key ends the block, so an entry-level
// kind is not the remote's. Before that, children at any indent (same, less,
// tabs) are read as before kind was accepted.
function applyRemoteChild(line: string, blockIndent: number, fields: RemoteFields): boolean {
  const complete = fields.kind !== undefined && fields.repo !== undefined;
  if (complete && indentOf(line) <= blockIndent) return false;
  const kindMatch = REMOTE_KIND_RE.exec(line);
  if (kindMatch) {
    fields.kind = unquote(kindMatch[1] ?? "");
    return true;
  }
  const repoMatch = REMOTE_REPO_RE.exec(line);
  if (!repoMatch) return false;
  fields.repo = unquote(repoMatch[1] ?? "");
  return true;
}

function parseRemoteBlock(
  blockLine: string,
  lines: string[],
  start: number,
  state: ParserState,
): number {
  const blockIndent = indentOf(blockLine);
  const fields: RemoteFields = {};
  let consumed = 0;
  for (let j = start; j < lines.length; j += 1, consumed += 1) {
    const remoteLine = lines[j] ?? "";
    if (!remoteLine.trim() || COMMENT_RE.test(remoteLine)) continue;
    if (!applyRemoteChild(remoteLine, blockIndent, fields)) break;
  }
  const { kind, repo } = fields;

  if (kind === undefined || repo === undefined) {
    throw new Error("remote block must contain kind and repo");
  }
  if (kind !== "github") throw new Error(`unsupported remote kind: ${kind}`);
  state.current ??= {};
  state.current.remote = { kind: "github", repo };
  return consumed;
}

// A stage that is named but lists nothing is kept as an empty list so the
// schema rejects it, instead of silently reading as "not declared".
function parseVerifyBlock(
  blockLine: string,
  lines: string[],
  start: number,
  state: ParserState,
): number {
  const blockIndent = indentOf(blockLine);
  const verify: Partial<NonNullable<ProjectEntry["verify"]>> = {};
  let consumed = 0;
  let j = start;

  while (j < lines.length) {
    const verifyLine = lines[j] ?? "";
    if (!verifyLine.trim() || COMMENT_RE.test(verifyLine)) {
      j += 1;
      consumed += 1;
      continue;
    }
    if (indentOf(verifyLine) <= blockIndent) break;
    const stage = VERIFY_STAGE_RE.exec(verifyLine)?.[1] as "tests" | "typecheck" | undefined;
    if (stage === undefined) break;
    const result = parseAllowedDomains(verifyLine, lines, j + 1);
    verify[stage] = result.domains;
    consumed += 1 + result.consumed;
    j += 1 + result.consumed;
  }

  state.current ??= {};
  state.current.verify = verify as NonNullable<ProjectEntry["verify"]>;
  return consumed;
}

interface DreamingFields {
  researchProvider?: "firecrawl" | "webfetch" | "off";
  allowedDomains?: string[];
}

function parseDreamingBlock(
  blockLine: string,
  lines: string[],
  start: number,
  state: ParserState,
): number {
  const dreamingIndent = INDENT_RE.exec(blockLine)?.[1]?.length ?? 0;
  const fields: DreamingFields = {};
  let consumed = 0;
  let j = start;

  while (j < lines.length) {
    const dreamingLine = lines[j] ?? "";
    if (!dreamingLine.trim() || COMMENT_RE.test(dreamingLine)) {
      j += 1;
      consumed += 1;
      continue;
    }
    if (indentOf(dreamingLine) <= dreamingIndent) break;
    const advance = applyDreamingLine(dreamingLine, lines, j, fields);
    if (advance === null) break;
    consumed += advance;
    j += advance;
  }

  state.current ??= {};
  applyDreamingFields(state.current, fields);
  return consumed;
}

function applyDreamingLine(
  dreamingLine: string,
  lines: string[],
  j: number,
  fields: DreamingFields,
): number | null {
  const researchProviderMatch = RESEARCH_PROVIDER_RE.exec(dreamingLine);
  if (researchProviderMatch) {
    fields.researchProvider = parseResearchProvider(researchProviderMatch[1] ?? "");
    return 1;
  }
  if (ALLOWED_DOMAINS_RE.test(dreamingLine)) {
    const result = parseAllowedDomains(dreamingLine, lines, j + 1);
    if (result.domains.length > 0) fields.allowedDomains = result.domains;
    return 1 + result.consumed;
  }
  return null;
}

function applyDreamingFields(current: DraftEntry, fields: DreamingFields): void {
  if (fields.researchProvider === undefined && fields.allowedDomains === undefined) return;
  current.dreaming = {
    ...(fields.allowedDomains !== undefined ? { allowed_domains: fields.allowedDomains } : {}),
    ...(fields.researchProvider !== undefined
      ? { research_provider: fields.researchProvider }
      : {}),
  };
}

function parseResearchProvider(raw: string): "firecrawl" | "webfetch" | "off" {
  const parsed = unquote(raw);
  if (parsed !== "firecrawl" && parsed !== "webfetch" && parsed !== "off") {
    throw new Error(`unsupported dreaming research_provider: ${parsed}`);
  }
  return parsed;
}

function parseAllowedDomains(
  headerLine: string,
  lines: string[],
  start: number,
): { domains: string[]; consumed: number } {
  const headerIndent = indentOf(headerLine);
  const domains: string[] = [];
  let consumed = 0;
  let j = start;

  while (j < lines.length) {
    const domainLine = lines[j] ?? "";
    if (!domainLine.trim() || COMMENT_RE.test(domainLine)) {
      j += 1;
      consumed += 1;
      continue;
    }
    if (indentOf(domainLine) <= headerIndent) break;

    const domainMatch = DOMAIN_ITEM_RE.exec(domainLine);
    if (!domainMatch) break;
    domains.push(unquote(domainMatch[1] ?? ""));
    j += 1;
    consumed += 1;
  }
  return { domains, consumed };
}

function indentOf(s: string): number {
  if (!s.trim()) return Number.MAX_SAFE_INTEGER;
  return INDENT_RE.exec(s)?.[1]?.length ?? 0;
}

function finalizeParserState(state: ParserState): void {
  if (state.current) {
    if (!state.current.project_id) throw new Error("incomplete project entry");
    state.entries.push(state.current);
  }
  if (!state.sawEntry && state.entries.length === 0) {
    throw new Error("no project entries found");
  }
}

function unquote(value: string): string {
  const trimmed = stripTrailingInlineComment(value).trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

interface InlineCommentState {
  inSingle: boolean;
  inDouble: boolean;
  escaped: boolean;
}

function stripTrailingInlineComment(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return trimmed;

  const state: InlineCommentState = { inSingle: false, inDouble: false, escaped: false };
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (!ch) break;
    if (advanceQuoteState(state, ch)) continue;
    if (isInlineCommentStart(state, ch, trimmed, i)) {
      return trimmed.slice(0, i).trimEnd();
    }
  }
  return trimmed;
}

function advanceQuoteState(state: InlineCommentState, ch: string): boolean {
  if (state.escaped) {
    state.escaped = false;
    return true;
  }
  if (state.inDouble) return advanceDoubleQuoteState(state, ch);
  if (state.inSingle) return advanceSingleQuoteState(state, ch);
  if (ch === "'") {
    state.inSingle = true;
    return true;
  }
  if (ch === '"') {
    state.inDouble = true;
    return true;
  }
  return false;
}

function advanceDoubleQuoteState(state: InlineCommentState, ch: string): boolean {
  if (ch === "\\") {
    state.escaped = true;
    return true;
  }
  if (ch === '"') {
    state.inDouble = false;
    return true;
  }
  return true;
}

function advanceSingleQuoteState(state: InlineCommentState, ch: string): boolean {
  if (ch === "'") {
    state.inSingle = false;
  }
  return true;
}

function isInlineCommentStart(
  state: InlineCommentState,
  ch: string,
  trimmed: string,
  i: number,
): boolean {
  return (
    ch === "#" && !state.inSingle && !state.inDouble && (i === 0 || /\s/.test(trimmed[i - 1] ?? ""))
  );
}
