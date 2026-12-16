import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStdioAcpAdapter } from "@src/adapters/registry.js";
import type { Adapter, DispatchInput } from "@src/sdk/adapter.js";

/**
 * Included-inference seat concurrency proof (#included-inference). A fake
 * ACP child speaks the newline JSON-RPC wire over stdio and, per prompt
 * turn, records where it wrote: an activity log in the child cwd and a
 * session-state line under $HOME/sessions — the seat-HOME locations a real
 * Pi child mutates. The child then walks its HOME and probes every
 * directory for real write access, reporting the realpaths it can write.
 * Two dispatches on one seat must share both locations (hence
 * max_in_flight: 1 per seat), while two sibling seats with distinct homes
 * must share no writable directory except the documented scoped-jobs
 * directory linked in as $HOME/jobs.
 */

const FAKE_ACP_CHILD = `
import {
  appendFileSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const reportDir = process.env.FAKE_ACP_REPORT_DIR ?? "";
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const reply = createInterface({ input: process.stdin });

// Every directory under HOME this process can really write: probe with a
// per-process temp file so concurrent children never collide on the probe
// itself, then record the resolved realpath.
function writableDirs(dir, found) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  let real = dir;
  try {
    real = realpathSync(dir);
  } catch {}
  const probe = join(dir, ".write-probe-" + process.pid);
  try {
    writeFileSync(probe, "");
    unlinkSync(probe);
    found.add(real);
  } catch {}
  for (const entry of entries) {
    // statSync follows symlinks, so the shared jobs link is walked through.
    try {
      if (statSync(join(dir, entry.name)).isDirectory()) {
        writableDirs(join(dir, entry.name), found);
      }
    } catch {}
  }
}

for await (const line of reply) {
  let msg;
  try { msg = JSON.parse(line); } catch { continue; }
  if (msg.id === undefined || typeof msg.method !== "string") continue;
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [] } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-" + crypto.randomUUID() } });
  } else if (msg.method === "session/prompt") {
    const tag = msg.params?.prompt?.[0]?.text ?? "untagged";
    await new Promise((resolve) => setTimeout(resolve, 200));
    const home = process.env.HOME ?? process.cwd();
    appendFileSync(join(process.cwd(), "activity.log"), tag + "\\n");
    appendFileSync(join(home, "sessions", "session-state.jsonl"), tag + "\\n");
    const dirs = new Set();
    writableDirs(home, dirs);
    writeFileSync(
      join(reportDir, tag + ".json"),
      JSON.stringify({
        cwd: process.cwd(),
        home,
        activity: readFileSync(join(process.cwd(), "activity.log"), "utf8"),
        sessionState: readFileSync(join(home, "sessions", "session-state.jsonl"), "utf8"),
        writableDirs: [...dirs].sort(),
      }),
    );
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  } else {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
}
`;

interface ChildReport {
  cwd: string;
  home: string;
  activity: string;
  sessionState: string;
  writableDirs: string[];
}

interface Seat {
  name: string;
  root: string;
  adapter: Adapter;
}

function provisionSeat(name: string, jobsTarget?: string): Seat {
  const root = mkdtempSync(join(tmpdir(), "seat-" + name + "-"));
  const script = join(root, "fake-acp-child.ts");
  writeFileSync(script, FAKE_ACP_CHILD);
  for (const dir of ["work", "sessions", "profile", "reports"]) {
    mkdirSync(join(root, dir));
  }
  if (jobsTarget !== undefined) {
    // Scoped seats link $HOME/jobs to the host's shared scoped-jobs directory.
    symlinkSync(jobsTarget, join(root, "jobs"));
  }
  const adapter = createStdioAcpAdapter({
    binary: process.execPath,
    args: [script],
    cwd: join(root, "work"),
    env: {
      HOME: root,
      PATH: "/usr/bin:/bin",
      FAKE_ACP_REPORT_DIR: join(root, "reports"),
    },
  });
  return { name, root, adapter };
}

async function runDispatch(seat: Seat, tag: string): Promise<void> {
  const input: DispatchInput = {
    prompt: tag,
    conversation: { id: "conv-" + seat.name + "-" + tag, project_id: null },
    config: {},
    signal: new AbortController().signal,
    handoff_id: seat.name + "-" + tag,
  };
  const output = await seat.adapter.dispatch(input);
  expect(output.text).toBe("");
}

function readReport(seat: Seat, tag: string): ChildReport {
  return JSON.parse(readFileSync(join(seat.root, "reports", tag + ".json"), "utf8")) as ChildReport;
}

describe("stdio-acp seat concurrency (#included-inference)", () => {
  test("one seat: two concurrent sessions share the same seat-home files", async () => {
    const seat = provisionSeat("one");
    try {
      await Promise.all([runDispatch(seat, "alpha"), runDispatch(seat, "beta")]);

      const a = readReport(seat, "alpha");
      const b = readReport(seat, "beta");
      // Both children ran in the same cwd under the same HOME: one shared
      // mutable activity log and one shared session-state file. This is the
      // collision that keeps max_in_flight at 1 per seat.
      expect(a.cwd).toBe(b.cwd);
      expect(a.home).toBe(b.home);
      const activity = readFileSync(join(seat.root, "work", "activity.log"), "utf8")
        .trim()
        .split("\n")
        .sort();
      expect(activity).toEqual(["alpha", "beta"]);
      const sessionState = readFileSync(join(seat.root, "sessions", "session-state.jsonl"), "utf8")
        .trim()
        .split("\n")
        .sort();
      expect(sessionState).toEqual(["alpha", "beta"]);
    } finally {
      rmSync(seat.root, { recursive: true, force: true });
    }
  });

  test("sibling seats: distinct homes share no writable directory except the scoped-jobs link", async () => {
    const sharedJobs = mkdtempSync(join(tmpdir(), "scoped-jobs-"));
    const first = provisionSeat("included-openai-executor-acp", sharedJobs);
    const second = provisionSeat("included-openai-executor-2-acp", sharedJobs);
    try {
      await Promise.all([runDispatch(first, "alpha"), runDispatch(second, "beta")]);

      const a = readReport(first, "alpha");
      const b = readReport(second, "beta");
      // Each seat child ran under its own HOME and its own cwd.
      expect(a.home).toBe(first.root);
      expect(b.home).toBe(second.root);
      expect(a.home).not.toBe(b.home);
      expect(a.cwd).not.toBe(b.cwd);
      expect(a.cwd.startsWith(realpathSync(first.root) + "/")).toBe(true);
      expect(b.cwd.startsWith(realpathSync(second.root) + "/")).toBe(true);
      // Each seat's shared files hold only that seat's writes: no interleaving.
      expect(a.activity.trim()).toBe("alpha");
      expect(b.sessionState.trim()).toBe("beta");
      expect(readFileSync(join(first.root, "sessions", "session-state.jsonl"), "utf8").trim()).toBe(
        "alpha",
      );
      expect(readFileSync(join(second.root, "work", "activity.log"), "utf8").trim()).toBe("beta");
      // The write-probe walks prove the isolation claim beyond the two files
      // above: the seats' writable-directory realpath sets intersect in
      // exactly one directory, the shared scoped-jobs directory linked in as
      // $HOME/jobs. Every other writable directory belongs to one seat only,
      // and neither seat can write into the other's home.
      const shared = realpathSync(sharedJobs);
      const secondDirs = new Set(b.writableDirs);
      const overlap = a.writableDirs.filter((dir) => secondDirs.has(dir));
      expect(overlap).toEqual([shared]);
      expect(a.writableDirs).toContain(realpathSync(first.root));
      expect(b.writableDirs).toContain(realpathSync(second.root));
      expect(a.writableDirs).not.toContain(realpathSync(second.root));
      expect(b.writableDirs).not.toContain(realpathSync(first.root));
    } finally {
      rmSync(first.root, { recursive: true, force: true });
      rmSync(second.root, { recursive: true, force: true });
      rmSync(sharedJobs, { recursive: true, force: true });
    }
  });
});
