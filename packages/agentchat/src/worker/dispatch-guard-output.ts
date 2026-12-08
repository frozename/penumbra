function circularOutputReplacer(): (key: string, value: unknown) => unknown {
  const seen = new WeakSet<object>();
  return (_key, value) => {
    if (typeof value === "bigint") return value.toString();
    if (typeof value !== "object" || value === null) return value;
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    return value;
  };
}

function primitiveOutputString(output: unknown): string | null {
  if (typeof output === "string") return output;
  if (typeof output === "number" || typeof output === "boolean" || typeof output === "bigint") {
    return String(output);
  }
  return null;
}

function fallbackOutputString(output: unknown): string {
  if (typeof output === "function" || typeof output === "symbol") return String(output);
  if (typeof output === "object" && output !== null) return Object.prototype.toString.call(output);
  return "";
}

function stringifyOutput(output: unknown): string {
  const primitive = primitiveOutputString(output);
  if (primitive !== null) return primitive;
  try {
    const serialized: unknown = JSON.stringify(output, circularOutputReplacer());
    return typeof serialized === "string" ? serialized : "";
  } catch {
    return fallbackOutputString(output);
  }
}

function outputSize(output: unknown): number {
  if (output === undefined || output === null) return 0;
  return Buffer.byteLength(stringifyOutput(output), "utf8");
}

function extractErrorCode(value: unknown, depth = 0, seen = new Set<object>()): string | null {
  if (typeof value !== "object" || value === null || depth > 4 || seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = extractErrorCode(item, depth + 1, seen);
      if (found !== null) return found;
    }
    return null;
  }
  const record = value as Record<string, unknown>;
  const direct = record.code;
  if (typeof direct === "string" || typeof direct === "number") return String(direct);
  for (const item of Object.values(record)) {
    const found = extractErrorCode(item, depth + 1, seen);
    if (found !== null) return found;
  }
  return null;
}

export function failureSignature(toolName: string | null | undefined, output: unknown): string {
  const tool = toolName && toolName.length > 0 ? toolName : "<unknown>";
  const code = extractErrorCode(output);
  const signature = code === null ? `size:${String(outputSize(output))}` : `code:${code}`;
  return `${tool}\0${signature}`;
}
