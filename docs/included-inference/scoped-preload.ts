import { basename, join } from "node:path";
import { sessionGate, marker } from "./work-session.ts";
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
// Penumbra prepends its retry note. Reviewed source may quote the same literal.
function hasRetryPreamble(value: unknown): boolean {
  if (typeof value === "string")
    return value.trimStart().startsWith("[penumbra] In-worker turn retry:");
  return value !== null && typeof value === "object" && Object.values(value).some(hasRetryPreamble);
}

const gate = sessionGate(join(import.meta.dir, "jobs"), project, basename(import.meta.dir));
Object.defineProperty(globalThis, "__penumbraWorkGate", { value: gate });
const real = fetch;
let sent = false;
globalThis.fetch = Object.assign(async (v: RequestInfo | URL, c?: RequestInit) => {
  const req = new Request(v, c);
  if (
    (sent && !gate.current()) ||
    req.method !== "POST" ||
    !/^http:\/\/127\.0\.0\.1:7947\/included\/v1\/(messages(?:\?beta=true)?|responses)$/.test(
      req.url,
    )
  )
    throw Error("outside scoped dispatch");
  const body = (await req.json()) as Record<string, unknown>;
  const messages = (body.messages ?? body.input) as
    | Array<{ content?: Array<{ text?: string }> }>
    | undefined;
  const text = messages?.at?.(-1)?.content?.[0]?.text ?? "";
  if (
    "project" in body ||
    hasRetryPreamble(body) ||
    text.startsWith(marker) ||
    (gate.current() ? !gate.take(text) : sent)
  )
    throw Error("duplicate or conflicting dispatch");
  sent = true;
  const headers = new Headers(req.headers);
  headers.delete("content-length");
  return real(req.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ ...body, project }),
    redirect: "error",
    signal: req.signal,
  });
}, real);
