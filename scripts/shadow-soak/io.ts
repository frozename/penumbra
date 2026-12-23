import type { z } from "zod";

export const MAX_INPUT_BYTES = 64 * 1024 * 1024;

/** Bad command-line usage; the caller prints the usage line too. */
export class UsageError extends Error {
  override name = "UsageError";
}

/** An input file that cannot be read or does not match its format. */
export class InputError extends Error {
  override name = "InputError";
}

export interface ParsedFlags {
  values: ReadonlyMap<string, string>;
  switches: ReadonlySet<string>;
}

export interface FlagSpec {
  values: readonly string[];
  switches: readonly string[];
}

function claim(seen: Set<string>, flag: string): void {
  if (seen.has(flag)) {
    throw new UsageError(`${flag} given more than once`);
  }
  seen.add(flag);
}

/** Strict flag parsing: known flags only, each at most once, values as separate arguments. */
export function parseFlags(argv: readonly string[], spec: FlagSpec): ParsedFlags {
  const values = new Map<string, string>();
  const switches = new Set<string>();
  const seen = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] ?? "";
    if (spec.switches.includes(flag)) {
      claim(seen, flag);
      switches.add(flag);
      continue;
    }
    if (!spec.values.includes(flag)) {
      throw new UsageError(`unknown argument: ${flag}`);
    }
    claim(seen, flag);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new UsageError(`${flag} needs a value`);
    }
    values.set(flag, value);
    index += 1;
  }
  return { values, switches };
}

export function requireFlag(flags: ParsedFlags, flag: string): string {
  const value = flags.values.get(flag);
  if (value === undefined) {
    throw new UsageError(`${flag} is required`);
  }
  return value;
}

export async function readInputText(path: string, label: string): Promise<string> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    throw new InputError(`${label}: ${path} does not exist`);
  }
  if (file.size > MAX_INPUT_BYTES) {
    throw new InputError(`${label}: ${path} is larger than ${String(MAX_INPUT_BYTES)} bytes`);
  }
  return await file.text();
}

export async function readInputJson(path: string, label: string): Promise<unknown> {
  const text = await readInputText(path, label);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new InputError(`${label}: ${path} is not valid JSON`);
  }
}

export function describeIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (issue === undefined) {
    return "invalid input";
  }
  const path = issue.path.map(String).join(".");
  return path === "" ? issue.message : `${path}: ${issue.message}`;
}

export function parseWith<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new InputError(`${label}: ${describeIssue(result.error)}`);
  }
  return result.data;
}

/** Prints a CLI failure to stderr and returns exit status 2. */
export function reportCliError(command: string, usage: string, error: unknown): number {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${command}: ${message}\n`);
  if (error instanceof UsageError) {
    process.stderr.write(`usage: ${usage}\n`);
  }
  return 2;
}
