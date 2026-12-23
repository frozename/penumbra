import { posix } from "node:path";

export type ShardCwdMode = "root" | "package";

export interface PlanTask {
  lane: number;
  index: number;
  /** Repo-relative working directory ("." or "packages/<name>"). */
  cwd: string;
  /** Bun test arguments relative to cwd, each prefixed with "./" so bun treats them as paths. */
  files: string[];
  repoFiles: string[];
  estimatedMs: number;
}

export interface PlanLane {
  index: number;
  tasks: PlanTask[];
  files: number;
  estimatedMs: number;
}

export interface ShardPlan {
  lanes: PlanLane[];
  files: number;
  groups: number;
  timedFiles: number;
  fallbackFiles: number;
  fallbackMs: number;
}

export type ShardPlanOutcome = ShardPlan | { skip: "unsupported_scope"; detail: string };

const TEST_FILE_RE = /[._](?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
const RESOLVE_EXTENSIONS = [".ts", ".tsx", ".js", ".mjs", ".mts", ".cts"];
const SPECIFIER_PATTERNS = [
  /(?:^|[^\w$.])(?:import|export)\s[^;"'`]*?\bfrom\s*["']([^"'\n]+)["']/g,
  /(?:^|[^\w$.])import\s*["']([^"'\n]+)["']/g,
  /(?:^|[^\w$.])(?:require|import)\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
];

export function isBunTestFile(path: string): boolean {
  return TEST_FILE_RE.test(path) && !path.split("/").includes("node_modules");
}

function relativeSpecifiers(source: string): string[] {
  const found: string[] = [];
  for (const pattern of SPECIFIER_PATTERNS) {
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1];
      if (specifier?.startsWith("./") === true || specifier?.startsWith("../") === true) {
        found.push(specifier);
      }
    }
  }
  return found;
}

function resolveSpecifier(
  importer: string,
  specifier: string,
  known: ReadonlySet<string>,
): string | null {
  const base = posix.normalize(posix.join(posix.dirname(importer), specifier));
  const stem = base.replace(/\.(?:js|mjs|cjs|jsx)$/, "");
  const candidates = [
    base,
    ...RESOLVE_EXTENSIONS.map((ext) => `${base}${ext}`),
    ...RESOLVE_EXTENSIONS.map((ext) => `${stem}${ext}`),
    ...RESOLVE_EXTENSIONS.map((ext) => `${base}/index${ext}`),
  ];
  return candidates.find((candidate) => known.has(candidate)) ?? null;
}

/** Edges [importer, importee] between test files, from relative specifiers only. */
export async function testImportEdges(
  files: readonly string[],
  readText: (path: string) => Promise<string | null>,
): Promise<[string, string][]> {
  const known = new Set(files);
  const edges = new Map<string, [string, string]>();
  for (const file of [...known].sort()) {
    const source = await readText(file);
    if (source === null) continue;
    for (const specifier of relativeSpecifiers(source)) {
      const target = resolveSpecifier(file, specifier, known);
      if (target !== null && target !== file) edges.set(`${file}\0${target}`, [file, target]);
    }
  }
  return [...edges.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, e]) => e);
}

export function groupUnits(
  files: readonly string[],
  edges: readonly (readonly [string, string])[],
): string[][] {
  const parent = new Map<string, string>(files.map((file) => [file, file]));
  const find = (file: string): string => {
    let root = file;
    while (parent.get(root) !== root) root = parent.get(root) ?? root;
    parent.set(file, root);
    return root;
  };
  for (const [a, b] of edges) {
    if (!parent.has(a) || !parent.has(b)) continue;
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb);
  }
  const units = new Map<string, string[]>();
  for (const file of parent.keys()) {
    const root = find(file);
    const unit = units.get(root) ?? [];
    unit.push(file);
    units.set(root, unit);
  }
  return [...units.values()]
    .map((unit) => [...new Set(unit)].sort())
    .sort((a, b) => compareText(a[0] ?? "", b[0] ?? ""));
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] ?? 0)
    : Math.round(((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2);
}

export function packageDirOf(path: string): string {
  const parts = path.split("/");
  return parts[0] === "packages" && parts.length > 2 ? `packages/${parts[1] ?? ""}` : ".";
}

function relativeArg(cwd: string, path: string): string {
  return `./${cwd === "." ? path : path.slice(cwd.length + 1)}`;
}

function buildTasks(
  lane: number,
  files: string[],
  estimate: (path: string) => number,
  cwdMode: ShardCwdMode,
): PlanTask[] {
  const byCwd = new Map<string, string[]>();
  for (const file of [...files].sort(compareText)) {
    const cwd = cwdMode === "root" ? "." : packageDirOf(file);
    byCwd.set(cwd, [...(byCwd.get(cwd) ?? []), file]);
  }
  return [...byCwd.keys()].sort(compareText).map((cwd, index) => {
    const repoFiles = byCwd.get(cwd) ?? [];
    return {
      lane,
      index,
      cwd,
      files: repoFiles.map((file) => relativeArg(cwd, file)),
      repoFiles,
      estimatedMs: repoFiles.reduce((sum, file) => sum + estimate(file), 0),
    };
  });
}

export function planLanes(input: {
  units: readonly (readonly string[])[];
  timingsMs: Readonly<Record<string, number>>;
  lanes: number;
  fallbackFileMs: number;
  cwdMode: ShardCwdMode;
}): ShardPlanOutcome {
  const units = input.units
    .map((unit) => [...new Set(unit)].sort(compareText))
    .filter((unit) => unit.length > 0);
  if (input.cwdMode === "package") {
    const spanning = units.find((unit) => new Set(unit.map(packageDirOf)).size > 1);
    if (spanning !== undefined) {
      return {
        skip: "unsupported_scope",
        detail: `import group spans packages: ${spanning.join(", ")}`,
      };
    }
  }
  const allFiles = units.flat();
  const known = allFiles.filter((file) => Object.hasOwn(input.timingsMs, file));
  const fallbackMs =
    known.length > 0
      ? median(known.map((file) => input.timingsMs[file] ?? 0))
      : input.fallbackFileMs;
  const estimate = (file: string): number => input.timingsMs[file] ?? fallbackMs;
  const ordered = units
    .map((unit) => ({ unit, ms: unit.reduce((sum, file) => sum + estimate(file), 0) }))
    .sort((a, b) => b.ms - a.ms || compareText(a.unit[0] ?? "", b.unit[0] ?? ""));
  const laneCount = Math.max(0, Math.min(input.lanes, ordered.length));
  const loads = Array.from({ length: laneCount }, () => ({ ms: 0, files: [] as string[] }));
  for (const { unit, ms } of ordered) {
    let target = 0;
    for (let i = 1; i < loads.length; i++) {
      if ((loads[i]?.ms ?? 0) < (loads[target]?.ms ?? 0)) target = i;
    }
    const lane = loads[target];
    if (lane === undefined) continue;
    lane.ms += ms;
    lane.files.push(...unit);
  }
  const lanes = loads
    .filter((lane) => lane.files.length > 0)
    .map((lane, index) => ({
      index,
      tasks: buildTasks(index, lane.files, estimate, input.cwdMode),
      files: lane.files.length,
      estimatedMs: lane.ms,
    }));
  return {
    lanes,
    files: allFiles.length,
    groups: units.length,
    timedFiles: known.length,
    fallbackFiles: allFiles.length - known.length,
    fallbackMs,
  };
}

/** Parses the operator timings file: {"<repo-relative test file>": seconds}. Null when malformed. */
export function parseShardTimings(text: string): Record<string, number> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const timings: Record<string, number> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
    timings[key.startsWith("./") ? key.slice(2) : key] = Math.round(value * 1000);
  }
  return timings;
}
