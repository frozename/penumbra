import { readFileSync, realpathSync } from "node:fs";

const projects: Record<string, string> = JSON.parse(
  readFileSync(import.meta.dir + "/projects.json", "utf8"),
);
const root = realpathSync(process.env.PENUMBRA_LAUNCH_ROOT!);
function registeredWorktree() {
  for (const [checkout, id] of Object.entries(projects)) {
    const result = Bun.spawnSync(
      ["/usr/bin/git", "-C", checkout, "worktree", "list", "--porcelain", "-z"],
      {
        env: { PATH: "/usr/bin:/bin", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
        stderr: "ignore",
      },
    );
    if (
      result.success &&
      result.stdout
        .toString()
        .split("\0")
        .includes("worktree " + root)
    )
      return id;
  }
  return undefined;
}
const project = projects[root] ?? registeredWorktree();
if (!project) throw Error("unregistered dispatch root");

function boundedEnvInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) throw Error(`${name} must be a positive integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0)
    throw Error(`${name} must be a positive integer`);
  return value;
}
const postCap = boundedEnvInt("PENUMBRA_AGENTIC_POST_CAP", 60);
const postDeadline = Date.now() + boundedEnvInt("PENUMBRA_AGENTIC_POST_WINDOW_MS", 1200000);

// Penumbra prepends its retry note. Reviewed source may quote the same literal.
function hasRetryPreamble(value: unknown): boolean {
  if (typeof value === "string")
    return value.trimStart().startsWith("[penumbra] In-worker turn retry:");
  return value !== null && typeof value === "object" && Object.values(value).some(hasRetryPreamble);
}

const real = fetch;
let sent = 0;
let inFlight = false;
globalThis.fetch = Object.assign(async (v: RequestInfo | URL, c?: RequestInit) => {
  const req = new Request(v, c);
  if (
    req.method !== "POST" ||
    !/^http:\/\/127\.0\.0\.1:7947\/included\/v1\/(messages(?:\?beta=true)?|responses)$/.test(
      req.url,
    )
  )
    throw Error("outside scoped dispatch");
  if (inFlight) throw Error("concurrent scoped dispatch POST");
  inFlight = true;
  try {
    if (sent >= postCap) throw Error(`post cap ${postCap} reached`);
    if (Date.now() >= postDeadline) throw Error("post window expired");
    const parsed: unknown = await req.json().catch(() => {
      throw Error("invalid scoped dispatch body");
    });
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
      throw Error("invalid scoped dispatch body");
    const body = parsed;
    if ("project" in body || hasRetryPreamble(body))
      throw Error("duplicate or conflicting dispatch");
    sent++;
    const headers = new Headers(req.headers);
    headers.delete("content-length");
    return await real(req.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...body, project }),
      redirect: "error",
      signal: req.signal,
    });
  } finally {
    inFlight = false;
  }
}, real);
